//! End-to-end tests for the canonical HTTP/WS transport runtime:
//! bind-before-preload boot lifecycle, `/health` semantics, actor-failure
//! handling, WS slow-ack session policy, and Actix app composability.

use std::io::{Read, Write};
use std::net::SocketAddr;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};

use actix::{Actor, Arbiter};
use actix_web::{middleware, test, web, App, HttpResponse};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use voxelize::{
    decode_message, encode_message, Chunk, ChunkStage, Message, MessageType, Resources, Server,
    Space, Voxelize, VoxelizeHandle, World, WorldConfig, WsSessionPolicy,
};

/// Serializes the tests that spawn real HTTP servers (each brings its own
/// worker pool and, for the WS test, wall-clock timing assertions): running
/// them concurrently on a saturated machine starves response deadlines
/// without testing anything extra. Lock poisoning is ignored — a failed
/// test must not cascade.
static REAL_SERVER_TESTS: Mutex<()> = Mutex::new(());

fn real_server_lock() -> std::sync::MutexGuard<'static, ()> {
    REAL_SERVER_TESTS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

// Keep real servers on loopback. A shared development host can reserve
// a port for this serialized suite. CI retains OS-assigned ports.
fn test_port() -> u16 {
    std::env::var("VOXELIZE_TEST_PORT")
        .map(|port| port.parse().expect("numeric VOXELIZE_TEST_PORT"))
        .unwrap_or(0)
}

/// A chunk stage that blocks until the test opens its gate, holding world
/// preload deliberately incomplete without faking any progress numbers.
///
/// Stages run on the global rayon pool, so gated worlds are kept to a single
/// chunk: the gate then pins exactly one rayon thread, leaving the rest of
/// the pool free (a clogged global pool would wedge unrelated work and
/// starve the suite under load).
struct GatedStage {
    gate: Arc<AtomicBool>,
}

impl ChunkStage for GatedStage {
    fn name(&self) -> String {
        "Gated".to_owned()
    }

    fn process(&self, chunk: Chunk, _: Resources, _: Option<Space>) -> Chunk {
        while !self.gate.load(Ordering::Relaxed) {
            std::thread::sleep(Duration::from_millis(5));
        }
        chunk
    }
}

/// One GET with a fresh client per attempt: connection pooling must never
/// couple an attempt's outcome to a previous attempt, and a saturated
/// machine (parallel suite binaries under artificial load) must only slow
/// an attempt down, not poison the next one.
async fn get_json(url: &str) -> Result<(u16, Value), String> {
    let client = awc::Client::builder()
        .timeout(Duration::from_secs(10))
        .finish();
    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|error| format!("send: {}", error))?;
    let status = response.status().as_u16();
    let body = response
        .json::<Value>()
        .await
        .map_err(|error| format!("body: {}", error))?;
    Ok((status, body))
}

/// Poll `url` until `accept` returns true for a response, panicking with
/// `context` on timeout. Returns the accepted (status, body).
async fn poll_until(
    url: &str,
    timeout: Duration,
    context: &str,
    accept: impl Fn(u16, &Value) -> bool,
) -> (u16, Value) {
    let deadline = Instant::now() + timeout;
    let mut last = None;
    while Instant::now() < deadline {
        match get_json(url).await {
            Ok((status, body)) => {
                if accept(status, &body) {
                    return (status, body);
                }
                last = Some(format!("{} {}", status, body));
            }
            Err(error) => last = Some(error),
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!(
        "timed out waiting for {}; last response: {:?}",
        context, last
    );
}

/// The full boot lifecycle against a real deliberately-delayed preload:
/// the socket binds and `/health` answers structured 503s with real per-world
/// preload progress while preload cannot complete, then flips to 200/ready
/// only after preload finishes and world ticks flow.
#[actix_web::test]
async fn health_serves_during_delayed_preload_then_flips_ready() {
    let _serial = real_server_lock();
    let gate = Arc::new(AtomicBool::new(false));

    let mut server = Server::new()
        .debug(false)
        .addr("127.0.0.1")
        .port(test_port())
        .build();
    let config = WorldConfig::new()
        .min_chunk([0, 0])
        .max_chunk([0, 0])
        .preload(true)
        .preload_radius(1)
        .build();
    let mut world = World::new("gated", &config);
    world
        .pipeline_mut()
        .add_stage(GatedStage { gate: gate.clone() });
    server.add_world(world).expect("world should register");

    let bound = Voxelize::bind(server).await.expect("bind should succeed");
    let addr = bound.addr();
    assert_ne!(addr.port(), 0, "ephemeral port resolved at bind time");
    actix_web::rt::spawn(bound.wait_until_stopped());

    let url = format!("http://127.0.0.1:{}/health", addr.port());

    // The socket is reachable while preload is gated shut: the very first
    // response must be a structured 503, never a connection refusal or panic.
    let (status, body) = poll_until(
        &url,
        Duration::from_secs(60),
        "first /health response",
        |_, _| true,
    )
    .await;
    assert_eq!(status, 503, "not ready while preload is incomplete");
    assert_eq!(body["ok"], json!(false));
    assert_eq!(body["ready"], json!(false));

    // Preload is underway but gated: health reports preloading with real
    // (zero) per-world progress, still 503.
    let (status, body) = poll_until(
        &url,
        Duration::from_secs(60),
        "preloading=true on /health",
        |_, body| body["preloading"] == json!(true),
    )
    .await;
    assert_eq!(status, 503);
    assert_eq!(body["ready"], json!(false));
    assert_eq!(body["worlds"][0]["name"], json!("gated"));
    assert_eq!(
        body["worlds"][0]["preloadProgress"],
        json!(0.0),
        "no chunk can complete while the stage is gated"
    );

    // Open the gate: preload completes, the server is marked started, ticks
    // flow, and health flips to 200/ready.
    gate.store(true, Ordering::Relaxed);
    let (status, body) = poll_until(
        &url,
        Duration::from_secs(120),
        "/health to flip ready",
        |status, _| status == 200,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body["ok"], json!(true));
    assert_eq!(body["ready"], json!(true));
    assert_eq!(body["started"], json!(true));
    assert_eq!(body["preloading"], json!(false));
    let tick_age = body["lastTickAgeMs"]
        .as_u64()
        .expect("ready health reports tick liveness");
    let threshold = body["tickStallThresholdMs"].as_u64().unwrap();
    assert!(tick_age <= threshold, "ready implies ticks flow");
}

/// A chunk stage whose only job is to probe `/health` over a raw blocking
/// TCP connection the moment it first runs. Chunk stages are the first
/// preload work that executes game code, so a successful HTTP response
/// captured *from inside* that side effect proves the accept loop was
/// serving before preload ran — with no scheduler assumption in the test.
struct HealthProbeStage {
    target: Arc<Mutex<Option<SocketAddr>>>,
    response: Arc<Mutex<Option<String>>>,
}

impl HealthProbeStage {
    /// One blocking HTTP round trip. Retried within a deadline: on a
    /// saturated machine a single attempt can hit a socket timeout, and a
    /// retry does not weaken the invariant under test — preload's first side
    /// effect stays blocked in this stage until /health actually answers.
    fn probe(&self, addr: SocketAddr) -> String {
        let attempt = || -> std::io::Result<String> {
            let mut stream = std::net::TcpStream::connect_timeout(&addr, Duration::from_secs(10))?;
            stream.set_read_timeout(Some(Duration::from_secs(10)))?;
            stream.write_all(
                b"GET /health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
            )?;
            let mut response = String::new();
            stream.read_to_string(&mut response)?;
            Ok(response)
        };
        let deadline = Instant::now() + Duration::from_secs(45);
        loop {
            match attempt() {
                Ok(response) => return response,
                Err(error) => {
                    if Instant::now() >= deadline {
                        return format!("probe error: {}", error);
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
        }
    }
}

impl ChunkStage for HealthProbeStage {
    fn name(&self) -> String {
        "HealthProbe".to_owned()
    }

    fn process(&self, chunk: Chunk, _: Resources, _: Option<Space>) -> Chunk {
        if self.response.lock().unwrap().is_some() {
            return chunk;
        }
        // The bound address is only known after bind_with returns; block
        // (on this rayon thread) until the test publishes it rather than
        // assuming who got scheduled first.
        let addr = loop {
            if let Some(addr) = *self.target.lock().unwrap() {
                break addr;
            }
            std::thread::sleep(Duration::from_millis(2));
        };
        let response = self.probe(addr);
        *self.response.lock().unwrap() = Some(response);
        chunk
    }
}

/// Strict serve-before-preload by construction: the very first preload side
/// effect (the first chunk stage invocation) synchronously performs an HTTP
/// request against the bound address and must receive a well-formed
/// not-ready `/health` response — proving the accept loop was established
/// before preload work ran, not merely that `/health` answered eventually.
#[actix_web::test]
async fn first_preload_side_effect_observes_serving_health_endpoint() {
    let _serial = real_server_lock();
    let target: Arc<Mutex<Option<SocketAddr>>> = Arc::new(Mutex::new(None));
    let response: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));

    let mut server = Server::new()
        .debug(false)
        .addr("127.0.0.1")
        .port(test_port())
        .build();
    let config = WorldConfig::new()
        .min_chunk([0, 0])
        .max_chunk([0, 0])
        .preload(true)
        .preload_radius(1)
        .build();
    let mut world = World::new("probed", &config);
    world.pipeline_mut().add_stage(HealthProbeStage {
        target: target.clone(),
        response: response.clone(),
    });
    server.add_world(world).expect("world should register");

    let bound = Voxelize::bind(server).await.expect("bind should succeed");
    let port = bound.addr().port();
    *target.lock().unwrap() = Some(SocketAddr::from(([127, 0, 0, 1], port)));
    actix_web::rt::spawn(bound.wait_until_stopped());

    let deadline = Instant::now() + Duration::from_secs(60);
    let probed = loop {
        if let Some(probed) = response.lock().unwrap().take() {
            break probed;
        }
        assert!(
            Instant::now() < deadline,
            "preload never reached its first chunk stage"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    };

    assert!(
        probed.starts_with("HTTP/1.1 503"),
        "the first preload side effect must observe a serving, not-ready /health; got: {}",
        probed
    );
    assert!(
        probed.contains("\"ready\":false"),
        "structured not-ready body expected; got: {}",
        probed
    );
}

/// Start a `Server` actor on a dedicated arbiter (its own thread) so tests
/// can wedge or kill it without blocking the test thread, and return its
/// address.
async fn start_server_on_arbiter(
    arbiter: &Arbiter,
    build: impl FnOnce() -> Server + Send + 'static,
) -> actix::Addr<Server> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    arbiter.spawn_fn(move || {
        let _ = tx.send(build().start());
    });
    rx.await.expect("server actor should start")
}

/// A dead server actor mailbox must yield structured 503 JSON from `/health`
/// and `/info`, never an `unwrap()` panic in the HTTP worker.
#[actix_web::test]
async fn dead_server_actor_yields_structured_503_not_panic() {
    let arbiter = Arbiter::new();
    let addr = start_server_on_arbiter(&arbiter, || Server::new().debug(false).build()).await;

    arbiter.stop();
    let deadline = Instant::now() + Duration::from_secs(5);
    while addr.connected() && Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(!addr.connected(), "actor mailbox should be closed");

    let handle = VoxelizeHandle::new(addr);
    let app = test::init_service(App::new().configure(handle.configure())).await;

    let response =
        test::call_service(&app, test::TestRequest::get().uri("/health").to_request()).await;
    assert_eq!(response.status().as_u16(), 503);
    let body: Value = test::read_body_json(response).await;
    assert_eq!(body["ok"], json!(false));
    assert_eq!(body["ready"], json!(false));
    assert!(
        body["error"]
            .as_str()
            .expect("structured error message")
            .contains("server actor unreachable"),
        "error should describe the mailbox failure: {:?}",
        body
    );

    let response =
        test::call_service(&app, test::TestRequest::get().uri("/info").to_request()).await;
    assert_eq!(response.status().as_u16(), 503);
    let body: Value = test::read_body_json(response).await;
    assert_eq!(body["ok"], json!(false));
    assert!(body["error"].as_str().is_some());

    let response = test::call_service(
        &app,
        test::TestRequest::get().uri("/debug/runtime").to_request(),
    )
    .await;
    assert_eq!(response.status().as_u16(), 503);
    assert_eq!(
        test::read_body_json::<Value, _>(response).await,
        json!({"ok": false, "error": "server actor unreachable"})
    );
}

/// The engine routes compose with game-owned middleware and custom routes on
/// the same `App`, without the game reimplementing any transport policy.
#[actix_web::test]
async fn engine_routes_compose_with_custom_middleware_and_routes() {
    let server = Server::new().debug(false).build();
    let handle = VoxelizeHandle::new(server.start());

    // An unusable session policy is rejected at the public API, not at
    // session time.
    let invalid = WsSessionPolicy {
        slow_ack_warn_interval: Duration::ZERO,
        ..WsSessionPolicy::default()
    };
    assert!(
        handle.clone().with_session_policy(invalid).is_err(),
        "zero warn interval must be rejected"
    );

    let app = test::init_service(
        App::new()
            .wrap(middleware::DefaultHeaders::new().add(("x-host-middleware", "on")))
            .configure(handle.configure())
            .route(
                "/host/profile",
                web::get().to(|| async { HttpResponse::Ok().json(json!({ "profiling": true })) }),
            ),
    )
    .await;

    // The custom route works and passes through the custom middleware.
    let response = test::call_service(
        &app,
        test::TestRequest::get().uri("/host/profile").to_request(),
    )
    .await;
    assert_eq!(response.status().as_u16(), 200);
    assert_eq!(
        response.headers().get("x-host-middleware").unwrap(),
        "on",
        "custom middleware wraps custom routes"
    );
    let body: Value = test::read_body_json(response).await;
    assert_eq!(body["profiling"], json!(true));

    // The canonical engine route works on the same app, through the same
    // middleware (503: the runner has not marked the server started).
    let response =
        test::call_service(&app, test::TestRequest::get().uri("/health").to_request()).await;
    assert_eq!(response.status().as_u16(), 503);
    assert_eq!(
        response.headers().get("x-host-middleware").unwrap(),
        "on",
        "custom middleware wraps engine routes"
    );
    let body: Value = test::read_body_json(response).await;
    assert_eq!(body["ready"], json!(false));
    assert_eq!(body["started"], json!(false));
}

/// The routing surface every composed app must answer: engine route, adapter
/// route, static asset, SPA index, and an unmatched path falling through to
/// the static fallback — all through custom middleware.
const COMPOSED_SURFACE: [(&str, u16, Option<&str>); 6] = [
    ("/host/profile", 200, Some("profiling")),
    ("/health", 503, Some("\"ready\":false")),
    ("/debug/runtime", 200, Some("tickStallThresholdMs")),
    ("/assets/app.js", 200, Some("console.log")),
    ("/", 200, Some("host spa")),
    // Unmatched non-file paths fall through to the static fallback and 404
    // (the SPA entry is served at "/"; no history-API fallback).
    ("/no/such/route", 404, None),
];

/// With a real static folder configured, the static tree is a fallback
/// (default service), so it can never shadow engine or adapter routes — in
/// either documented registration order — while static assets and the SPA
/// index keep working through custom middleware. No route allowlist exists.
#[actix_web::test]
async fn static_fallback_never_shadows_engine_or_adapter_routes() {
    let dir = std::env::temp_dir().join(format!(
        "voxelize-static-{}-{:?}",
        std::process::id(),
        std::thread::current().id()
    ));
    std::fs::create_dir_all(dir.join("assets")).expect("temp static dir");
    std::fs::write(dir.join("index.html"), "<html>host spa</html>").unwrap();
    std::fs::write(dir.join("assets").join("app.js"), "console.log(\"host\");").unwrap();

    let server = Server::new().debug(false).build();
    let handle =
        VoxelizeHandle::new(server.start()).with_serve(dir.to_str().expect("utf-8 temp path"));

    let host_profile = || async { HttpResponse::Ok().json(json!({ "profiling": true })) };

    // Documented order: adapter route registered AFTER configure — the exact
    // arrangement a root-mounted static service would have shadowed. Then
    // the opposite order: the contract holds both ways.
    let route_after = test::init_service(
        App::new()
            .wrap(middleware::DefaultHeaders::new().add(("x-host-middleware", "on")))
            .configure(handle.configure())
            .route("/host/profile", web::get().to(host_profile)),
    )
    .await;
    let route_before = test::init_service(
        App::new()
            .wrap(middleware::DefaultHeaders::new().add(("x-host-middleware", "on")))
            .route("/host/profile", web::get().to(host_profile))
            .configure(handle.configure()),
    )
    .await;

    for (order, app) in [("after", &route_after), ("before", &route_before)] {
        for (uri, expected_status, expected_body) in COMPOSED_SURFACE {
            let request = test::TestRequest::get().uri(uri).to_request();
            let response = test::call_service(app, request).await;
            assert_eq!(
                response.status().as_u16(),
                expected_status,
                "unexpected status for {} (route registered {} configure)",
                uri,
                order
            );
            assert_eq!(
                response.headers().get("x-host-middleware").unwrap(),
                "on",
                "custom middleware must wrap {} (route registered {} configure)",
                uri,
                order
            );
            if let Some(needle) = expected_body {
                let body = test::read_body(response).await;
                let body = String::from_utf8_lossy(&body);
                assert!(
                    body.contains(needle),
                    "body of {} should contain {:?}; got: {}",
                    uri,
                    needle,
                    body
                );
            }
        }
    }

    std::fs::remove_dir_all(&dir).ok();
}

fn action_message(action: &str, data: Value) -> Vec<u8> {
    encode_message(
        &Message::new(&MessageType::Action)
            .json(&json!({ "action": action, "data": data }).to_string())
            .build(),
    )
}

fn join_message(world: &str) -> Vec<u8> {
    encode_message(
        &Message::new(&MessageType::Join)
            .json(&json!({ "world": world, "username": "tester" }).to_string())
            .build(),
    )
}

/// The canonical WS slow-ack policy end-to-end, with test-scaled durations
/// and a genuinely wedged server actor (a blocking action handler on the
/// actor's own thread):
///
/// - an ack pending for several warn intervals keeps the session alive, and
///   the next frame is not processed while the ack is in flight (ordering /
///   backpressure);
/// - an ack pending past the hard timeout drops the session promptly, long
///   before the wedge clears.
#[actix_web::test]
async fn ws_slow_ack_preserves_ordering_and_hard_timeout_drops_wedged_session() {
    let _serial = real_server_lock();
    let arbiter = Arbiter::new();
    let addr = start_server_on_arbiter(&arbiter, || {
        let mut server = Server::new().debug(false).build();
        // Blocks the Server actor's arbiter thread, so every subsequent
        // ClientMessage ack is genuinely delayed — no mocked slowness.
        server.set_action_handle("wedge", |value, _| {
            let ms = value.as_u64().unwrap_or(0);
            std::thread::sleep(Duration::from_millis(ms));
        });
        server
    })
    .await;

    let warn_interval = Duration::from_millis(100);
    let hard_timeout = Duration::from_millis(600);
    let handle = VoxelizeHandle::new(addr)
        .with_session_policy(WsSessionPolicy {
            slow_ack_warn_interval: warn_interval,
            ack_hard_timeout: hard_timeout,
            ..WsSessionPolicy::default()
        })
        .expect("test policy is valid");

    let app_handle = handle.clone();
    let http = actix_web::HttpServer::new(move || App::new().configure(app_handle.configure()))
        .workers(1)
        .bind(("127.0.0.1", test_port()))
        .expect("ws test server should bind");
    let url = format!("http://127.0.0.1:{}", http.addrs()[0].port());
    let ws_url = format!("{url}/ws/");
    actix_web::rt::spawn(http.run());

    // Session 1: a 350ms wedge spans three warn intervals but stays under the
    // hard timeout. The JOIN for a nonexistent world queued right behind it
    // must only be processed after the wedge ack resolves, and its ERROR
    // response proves the session survived the slow ack.
    let wedge_ms = 350u64;
    let (_, mut connection) = awc::Client::new()
        .ws(&ws_url)
        .connect()
        .await
        .expect("ws connect");
    let started = Instant::now();
    connection
        .send(awc::ws::Message::Binary(
            action_message("wedge", json!(wedge_ms)).into(),
        ))
        .await
        .unwrap();
    connection
        .send(awc::ws::Message::Binary(join_message("nowhere").into()))
        .await
        .unwrap();

    let error = loop {
        match connection.next().await {
            Some(Ok(awc::ws::Frame::Binary(bytes))) => {
                break decode_message(&bytes).expect("server frames decode");
            }
            Some(Ok(_)) => continue,
            other => panic!(
                "session dropped before answering the queued frame: {:?}",
                other
            ),
        }
    };
    let elapsed = started.elapsed();
    assert_eq!(error.r#type, MessageType::Error as i32);
    assert!(
        error.text.contains("non-existent world"),
        "unexpected error payload: {}",
        error.text
    );
    assert!(
        elapsed >= Duration::from_millis(wedge_ms - 50),
        "the queued frame must not be read/processed while the wedge ack is in flight \
         (answered after {:?})",
        elapsed
    );
    assert!(
        elapsed >= warn_interval * 3,
        "the slow ack spanned repeated warn intervals without dropping the session"
    );

    let (status, snapshot) = get_json(&format!("{url}/debug/runtime")).await.unwrap();
    assert_eq!(status, 200);
    let inbound = &snapshot["ws"]["inbound"];
    assert!(inbound["slowDispatchCount"].as_u64().unwrap() >= 1);
    assert!(inbound["maxDispatchMs"].as_u64().unwrap() >= wedge_ms - 50);

    // Session 2: a 3s wedge exceeds the hard timeout. The session must be
    // dropped at ~hard_timeout, well before the wedge clears — a wedged actor
    // cannot pin socket resources for the full 30s production bound.
    let (_, mut connection) = awc::Client::new()
        .ws(&ws_url)
        .connect()
        .await
        .expect("ws connect");
    let started = Instant::now();
    connection
        .send(awc::ws::Message::Binary(
            action_message("wedge", json!(3_000)).into(),
        ))
        .await
        .unwrap();

    loop {
        match connection.next().await {
            Some(Ok(awc::ws::Frame::Close(_))) | None => break,
            Some(Ok(_)) => continue,
            Some(Err(_)) => break,
        }
    }
    let elapsed = started.elapsed();
    assert!(
        elapsed >= hard_timeout - Duration::from_millis(50),
        "session must survive up to the hard timeout, dropped after {:?}",
        elapsed
    );
    assert!(
        elapsed < Duration::from_millis(2_500),
        "session must be dropped at the hard timeout, not after the wedge clears \
         (dropped after {:?})",
        elapsed
    );
}

async fn next_binary<E: std::fmt::Debug>(
    socket: &mut (impl StreamExt<Item = Result<awc::ws::Frame, E>> + Unpin),
) -> Message {
    loop {
        match socket.next().await {
            Some(Ok(awc::ws::Frame::Binary(data))) => {
                if data.starts_with(&[4, 34, 77, 24]) {
                    let mut raw = Vec::new();
                    lz4_flex::frame::FrameDecoder::new(&data[..])
                        .read_to_end(&mut raw)
                        .unwrap();
                    return decode_message(&raw).unwrap();
                }
                return decode_message(&data).unwrap();
            }
            // Intentionally withhold Pongs, including bulk credit.
            Some(Ok(awc::ws::Frame::Ping(_) | awc::ws::Frame::Pong(_))) => {}
            other => panic!("expected a live session, got {other:?}"),
        }
    }
}

fn method(name: &str) -> Message {
    Message::new(&MessageType::Method)
        .method(voxelize::MethodProtocol {
            name: name.into(),
            payload: "{}".into(),
        })
        .build()
}

#[actix_web::test]
async fn unread_chunk_stream_does_not_block_chat_or_method_on_either_client() {
    use awc::ws::Message::Binary;
    use tokio::time::timeout;
    use voxelize::{protocols, ClientFilter};

    let _serial = real_server_lock();
    let mut server = Server::new()
        .debug(false)
        .addr("127.0.0.1")
        .port(test_port())
        .build();
    let config = WorldConfig::new().saving(false).preload(false).build();
    let mut world = World::new("stream", &config);
    let (sender, mut observer) = tokio::sync::mpsc::unbounded_channel();

    // About 10 MiB of incompressible chunk payloads. Use the real broadcast,
    // encoder and session. The test never depends on the OS buffer size.
    let mut rng = fastrand::Rng::with_seed(1234);
    let mut data = vec![0; 6 * 1024];
    rng.fill(&mut data);
    let voxels = lz4_flex::compress_prepend_size(&data);
    world.set_method_handle("stream", move |world, id, _| {
        let mut load = Message::new(&MessageType::Load).build();
        load.chunks = (0..1600)
            .map(|x| protocols::Chunk {
                x,
                voxels: voxels.clone(),
                ..Default::default()
            })
            .collect();
        sender.send(world.clients()[id].sender.clone()).unwrap();
        world.broadcast(load, ClientFilter::Direct(id.to_owned()));
    });
    world.set_method_handle("interact", |world, _, _| {
        world.broadcast(method("result"), ClientFilter::All);
    });
    server.add_world(world).unwrap();
    let bound = Voxelize::bind(server).await.unwrap();
    let url = format!("http://127.0.0.1:{}", bound.addr().port());
    actix_web::rt::spawn(bound.wait_until_stopped());
    poll_until(
        &format!("{url}/health"),
        Duration::from_secs(60),
        "ready",
        |status, _| status == 200,
    )
    .await;

    let client = awc::Client::new();
    let (_, mut slow) = client.ws(format!("{url}/ws/")).connect().await.unwrap();
    let (_, mut normal) = client.ws(format!("{url}/ws/")).connect().await.unwrap();
    for socket in [&mut slow, &mut normal] {
        socket
            .send(Binary(join_message("stream").into()))
            .await
            .unwrap();
        timeout(Duration::from_secs(10), async {
            while next_binary(socket).await.r#type != MessageType::Init as i32 {}
        })
        .await
        .expect("JOIN should receive INIT");
    }

    // Stop reading the first socket. Synchronize on actual queued work,
    // outside the response deadline to allow for cold workers on CI.
    slow.send(Binary(encode_message(&method("stream")).into()))
        .await
        .unwrap();
    let tx = timeout(Duration::from_secs(30), async {
        let tx = observer.recv().await.unwrap();
        while tx.bulk_len() < 1500 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        tx
    })
    .await
    .expect("streaming client should have a large outstanding backlog");

    let mut chat = Message::new(&MessageType::Chat).build();
    chat.chat = Some(protocols::ChatMessage {
        sender: "tester".into(),
        body: "still here".into(),
        ..Default::default()
    });
    timeout(Duration::from_secs(3), async {
        slow.send(Binary(encode_message(&chat).into()))
            .await
            .unwrap();
        slow.send(Binary(encode_message(&method("interact")).into()))
            .await
            .unwrap();
        // The other client must observe both without slow reading a byte.
        // Then slow must see both behind at most one initial window.
        for socket in [&mut normal, &mut slow] {
            let (mut saw_chat, mut saw_result, mut loads) = (false, false, 0);
            while !saw_chat || !saw_result {
                let msg = next_binary(socket).await;
                saw_chat |= msg.chat.is_some_and(|line| line.body == "still here");
                saw_result |= msg.method.is_some_and(|method| method.name == "result");
                loads += msg.chunks.len();
                assert!(loads <= 1, "bulk got ahead without credit");
            }
            assert!(tx.bulk_len() >= 1500);
        }
    })
    .await
    .expect("Chat and Method must bypass the stopped bulk stream");
    let (status, snapshot) = get_json(&format!("{url}/debug/runtime")).await.unwrap();
    assert_eq!(status, 200);
    assert_eq!(
        snapshot["sessions"],
        json!({
            "active": 2, "congested": 1, "byWorld": {"stream": 2}
        })
    );
    let bulk = &snapshot["ws"]["bulk"];
    assert_eq!(bulk["depthTotal"], bulk["depthMax"]);
    assert_eq!(bulk["bytesTotal"], bulk["bytesMax"]);
    assert!(bulk["depthMax"].as_u64().unwrap() >= 1500);
    assert!(bulk["bytesMax"].as_u64().unwrap() >= 9_000_000);
    assert_eq!(bulk["backpressureTotal"], 1);
    assert_eq!(bulk["droppedTotal"], 0);
    slow.close().await.unwrap();
    normal.close().await.unwrap();
}

#[actix_web::test]
async fn runtime_snapshot_tracks_live_sockets_and_retains_totals_after_disconnect() {
    use awc::ws::Message::{Binary, Close, Ping};
    let _serial = real_server_lock();
    let mut server = Server::new()
        .debug(false)
        .addr("127.0.0.1")
        .port(test_port())
        .build();
    let config = WorldConfig::new().saving(false).preload(false).build();
    server.add_world(World::new("lobby", &config)).unwrap();
    let bound = Voxelize::bind(server).await.unwrap();
    let url = format!("http://127.0.0.1:{}", bound.addr().port());
    let endpoint = format!("{url}/debug/runtime");
    actix_web::rt::spawn(bound.wait_until_stopped());
    let (_, health) = poll_until(
        &format!("{url}/health"),
        Duration::from_secs(60),
        "world ticking",
        |status, _| status == 200,
    )
    .await;

    let (status, initial) = get_json(&endpoint).await.unwrap();
    assert_eq!(status, 200);
    assert_eq!(
        initial["sessions"],
        json!({"active":0,"congested":0,"byWorld":{}})
    );
    assert_eq!(
        initial["tickStallThresholdMs"],
        health["tickStallThresholdMs"]
    );
    assert_eq!(initial["ws"]["inbound"]["messagesTotal"], 0);

    let (_, mut socket) = awc::Client::new()
        .ws(format!("{url}/ws/?client_id=private-observer"))
        .connect()
        .await
        .unwrap();
    socket
        .send(Binary(join_message("lobby").into()))
        .await
        .unwrap();
    socket.send(Ping("ping".into())).await.unwrap();
    socket
        .send(Binary(encode_message(&method("vox-builtin:ping")).into()))
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if next_binary(&mut socket)
                .await
                .method
                .is_some_and(|m| m.name == "vox-builtin:pong")
            {
                break;
            }
        }
    })
    .await
    .expect("joined client receives a method reply");

    let (status, live) = get_json(&endpoint).await.unwrap();
    assert_eq!(status, 200);
    // Check the complete allowlist with a live session. The only strings
    // permitted in the payload are field names and world names.
    assert_eq!(live.as_object().unwrap().len(), 6);
    assert_eq!(live["ok"], true);
    for name in ["uptimeMs", "lastTickAgeMs", "tickStallThresholdMs"] {
        assert!(live[name].is_u64(), "missing numeric {name}");
    }
    assert_eq!(
        live["sessions"],
        json!({"active":1,"congested":0,"byWorld":{"lobby":1}})
    );
    let ws = &live["ws"];
    assert_eq!(ws.as_object().unwrap().len(), 3);
    for (lane, fields) in [
        (
            "control",
            &[
                "queuedTotal",
                "writtenTotal",
                "depthTotal",
                "depthMax",
                "slowWaitCount",
                "slowWriteCount",
                "maxWaitMs",
                "maxWriteMs",
            ][..],
        ),
        (
            "bulk",
            &[
                "depthTotal",
                "depthMax",
                "bytesTotal",
                "bytesMax",
                "coalescedTotal",
                "droppedTotal",
                "backpressureTotal",
            ][..],
        ),
        (
            "inbound",
            &["messagesTotal", "slowDispatchCount", "maxDispatchMs"][..],
        ),
    ] {
        assert_eq!(ws[lane].as_object().unwrap().len(), fields.len());
        for &field in fields {
            assert!(ws[lane][field].is_u64(), "missing numeric {lane}.{field}");
        }
    }
    assert!(ws["inbound"]["messagesTotal"].as_u64().unwrap() >= 3);
    for field in ["queuedTotal", "writtenTotal"] {
        assert!(ws["control"][field].as_u64().unwrap() >= 2);
    }
    socket.send(Close(None)).await.unwrap();
    let (_, ended) = poll_until(
        &endpoint,
        Duration::from_secs(10),
        "Disconnect",
        |status, body| status == 200 && body["sessions"]["active"] == 0,
    )
    .await;
    assert_eq!(ended["sessions"], initial["sessions"]);
    for lane in ["control", "bulk"] {
        assert_eq!(ended["ws"][lane]["depthTotal"], 0);
        assert_eq!(ended["ws"][lane]["depthMax"], 0);
    }
    assert!(ended["ws"]["inbound"]["messagesTotal"].as_u64().unwrap() >= 4);
    for field in ["queuedTotal", "writtenTotal"] {
        assert!(ended["ws"]["control"][field].as_u64() >= ws["control"][field].as_u64());
    }
}
