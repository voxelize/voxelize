use std::time::{Duration, Instant};

use bytes::Bytes;
use log::{debug, info, log_enabled, warn, Level};
use tokio::sync::{mpsc, watch};
use tokio::time::Instant as Clock;

use crate::{BulkFrame, BulkReceiver, ControlFrame, LogRateLimiter, WsSender, WsSessionPolicy};

pub(super) enum Write {
    Binary(Bytes),
    Ping(Bytes),
    Pong(Bytes),
}

// A pending write has not handed the message to actix-ws yet. Dropping
// that send cancels its wait for channel capacity. No partial socket
// writes are retried here.
pub(super) trait Sink {
    async fn write(&mut self, frame: Write) -> bool;
}

impl Sink for actix_ws::Session {
    async fn write(&mut self, frame: Write) -> bool {
        match frame {
            Write::Binary(data) => self.binary(data).await.is_ok(),
            Write::Ping(data) => self.ping(&data).await.is_ok(),
            Write::Pong(data) => self.pong(&data).await.is_ok(),
        }
    }
}

struct Pending {
    data: Bytes,
    queued_at: Instant,
    started: Option<Instant>,
    completes_join: Option<u32>,
}

impl From<BulkFrame> for Pending {
    fn from(frame: BulkFrame) -> Self {
        Self {
            data: frame.data.into(),
            queued_at: frame.queued_at,
            started: None,
            completes_join: frame.completes_join,
        }
    }
}

// actix-ws accepts into a channel, so even an immediate binary().await
// says nothing about the TCP queue. A Pong echoes a Ping sent *after* a
// window of bulk, proving the peer read through that window. Keep only
// one such probe outstanding. Heartbeats repeat it so a peer coalescing
// Pongs can never skip the marker. Control never consumes credit.
const MIN_WINDOW: usize = crate::BULK_TARGET_BYTES;
const MAX_WINDOW: usize = 64 * 1024;

struct Window {
    limit: usize,
    used: usize,
    sequence: u64,
    probe: Option<Clock>,
    idle_ping: Option<Clock>,
    idle_rtt: Option<Duration>,
}

impl Window {
    fn new() -> Self {
        Self {
            limit: MIN_WINDOW,
            used: 0,
            sequence: 0,
            probe: None,
            idle_ping: None,
            idle_rtt: None,
        }
    }

    fn full(&self, next: usize) -> bool {
        // An indivisible chunk may exceed the window. Send it alone.
        self.used > 0 && self.used + next > self.limit
    }

    fn ping(&mut self) -> Write {
        if self.probe.is_none() {
            if self.used == 0 {
                // Sequence zero measures the unloaded round trip. A long
                // path need not be a low-bandwidth path.
                self.idle_ping = Some(Clock::now());
                return Write::Ping(Bytes::from_static(&[0; 8]));
            }
            self.sequence += 1;
            self.probe = Some(Clock::now());
        }
        Write::Ping(Bytes::copy_from_slice(&self.sequence.to_be_bytes()))
    }

    fn acknowledge(&mut self, sequence: u64) {
        if sequence == 0 {
            if let Some(sent) = self.idle_ping.take() {
                let sample = sent.elapsed();
                self.idle_rtt = Some(self.idle_rtt.unwrap_or(sample).min(sample));
            }
            return;
        }
        if self.sequence != sequence {
            return;
        }
        if let Some(sent) = self.probe.take() {
            let elapsed = sent
                .elapsed()
                .saturating_sub(self.idle_rtt.unwrap_or_default());
            if elapsed > Duration::from_millis(40) {
                self.limit = MIN_WINDOW.max(self.limit / 2);
            } else if elapsed < Duration::from_millis(20) && self.used >= self.limit / 2 {
                self.limit = MAX_WINDOW.min(self.limit * 2);
            }
            self.used = 0;
        }
    }
}

pub(super) async fn write_session(
    mut sink: impl Sink,
    id: &str,
    tx: &WsSender,
    policy: WsSessionPolicy,
    mut control: mpsc::UnboundedReceiver<ControlFrame>,
    mut bulk: BulkReceiver,
    mut pong: watch::Receiver<Bytes>,
    mut ack: watch::Receiver<u64>,
) {
    let mut heartbeat = tokio::time::interval(policy.heartbeat_interval);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut window = Window::new();
    let mut pending: Option<Pending> = None;
    loop {
        // Recheck control even after taking a bulk frame, and preempt a
        // bulk hand-off that is still waiting for capacity.
        let (write, queued) = tokio::select! {
            biased;
            Ok(()) = pong.changed() => (Write::Pong(pong.borrow_and_update().clone()), None),
            Ok(()) = ack.changed() => {
                window.acknowledge(*ack.borrow_and_update());
                continue;
            }
            _ = heartbeat.tick() => {
                if window.probe.is_some_and(|time| time.elapsed() >= policy.client_timeout) {
                    warn!("[WS] Bulk Ping unanswered for {id}; dropping connection");
                    return;
                }
                (window.ping(), None)
            }
            Some(frame) = control.recv() => (Write::Binary(frame.data.into()), Some(frame.queued_at)),
            () = std::future::ready(()), if window.probe.is_none() &&
                pending.as_ref().is_some_and(|p| window.full(p.data.len())) => (window.ping(), None),
            result = async {
                let frame = pending.as_mut().unwrap();
                let started = *frame.started.get_or_insert_with(Instant::now);
                tokio::time::timeout_at(
                    Clock::from_std(started) + policy.write_timeout,
                    sink.write(Write::Binary(frame.data.clone())),
                ).await
            }, if pending.is_some() && window.probe.is_none() => {
                match result {
                    Ok(true) => {
                        let frame = pending.take().unwrap();
                        window.used += frame.data.len();
                        tx.mark_bulk_written();
                        if let Some(join) = frame.completes_join {
                            tx.join_trace().first_load_written(join);
                        }
                        log_bulk(id, &frame);
                        tokio::task::yield_now().await;
                        continue;
                    }
                    Ok(false) => return,
                    Err(_) => {
                        warn!("[WS] Bulk write stalled for {id}; dropping connection");
                        return;
                    }
                }
            }
            frame = bulk.recv(), if pending.is_none() && window.probe.is_none() => {
                pending = Some(frame.into());
                continue;
            }
        };
        let started = Instant::now();
        if let (Some(queued), Some(metrics)) = (queued, tx.metrics()) {
            metrics
                .wait
                .record(started.saturating_duration_since(queued));
        }
        let result = tokio::time::timeout(policy.write_timeout, sink.write(write)).await;
        if let (Some(_), Some(metrics)) = (queued, tx.metrics()) {
            metrics.write.record(started.elapsed());
        }
        match result {
            Ok(true) => {}
            Ok(false) => return,
            Err(_) => {
                warn!("[WS] Control write stalled for {id}; dropping connection");
                return;
            }
        }
        if let Some(queued) = queued {
            tx.mark_control_written();
            let elapsed = queued.elapsed();
            if elapsed > Duration::from_millis(50) {
                static CONTROL_LOG: LogRateLimiter = LogRateLimiter::new();
                if let Some(suppressed) = CONTROL_LOG.allow(500) {
                    warn!("[WS] control message to {id} took {}ms from queue to actix-ws hand-off (+{suppressed} similar line(s) suppressed)", elapsed.as_millis());
                }
            }
        }
    }
}

fn log_bulk(id: &str, frame: &Pending) {
    let started = frame.started.expect("written frame");
    let waited = started.saturating_duration_since(frame.queued_at);
    let write = started.elapsed();
    let bytes = frame.data.len();
    static WAIT_LOG: LogRateLimiter = LogRateLimiter::new();
    static WRITE_LOG: LogRateLimiter = LogRateLimiter::new();
    if waited > Duration::from_millis(100) {
        if let Some(suppressed) = WAIT_LOG.allow(500) {
            info!("[WS] bulk message ({bytes}B) to {id} waited {}ms on the lane before its {}ms actix-ws hand-off (+{suppressed} similar line(s) suppressed)", waited.as_millis(), write.as_millis());
        }
    } else if log_enabled!(Level::Debug) {
        if let Some(suppressed) = WRITE_LOG.allow(250) {
            debug!("[WS] bulk message ({bytes}B) to {id} waited {waited:?}, hand-off {write:?} (+{suppressed} similar line(s) suppressed)");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{encode_message, Message, MessageType};

    struct SlowSink {
        events: mpsc::UnboundedSender<Write>,
        started: mpsc::UnboundedSender<()>,
    }

    impl Sink for SlowSink {
        async fn write(&mut self, frame: Write) -> bool {
            if matches!(&frame, Write::Binary(b) if b.len() >= MIN_WINDOW) {
                self.started.send(()).unwrap();
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
            self.events.send(frame).is_ok()
        }
    }

    #[tokio::test(start_paused = true)]
    async fn window_tracks_added_queue_delay_on_a_long_path() {
        let mut window = Window::new();
        window.ping();
        tokio::time::advance(Duration::from_millis(100)).await;
        window.acknowledge(0);

        // Five milliseconds above baseline opens the window. Fifty
        // above baseline tightens it without losing outstanding credit.
        for (rtt, expected) in [(105, 2 * MIN_WINDOW), (150, MIN_WINDOW)] {
            window.used = window.limit;
            assert!(window.full(1));
            window.ping();
            let marker = window.sequence;
            tokio::time::advance(Duration::from_millis(rtt)).await;
            window.ping();
            assert_eq!(window.sequence, marker);
            window.acknowledge(marker);
            assert_eq!(window.limit, expected);
            assert!(!window.full(10 * MAX_WINDOW));
        }
    }

    #[tokio::test(start_paused = true)]
    async fn chat_method_and_pong_preempt_blocked_bulk_and_bypass_peer_credit() {
        let (tx, control, bulk) = WsSender::session();
        let (pong, pong_rx) = watch::channel(Bytes::new());
        let (ack, ack_rx) = watch::channel(0);
        let (events, mut written) = mpsc::unbounded_channel();
        let (started, mut attempts) = mpsc::unbounded_channel();
        let sender = tx.clone();
        let writer = tokio::spawn(async move {
            write_session(
                SlowSink { events, started },
                "slow",
                &sender,
                WsSessionPolicy::default(),
                control,
                bulk,
                pong_rx,
                ack_rx,
            )
            .await
        });
        for i in 1..=8 {
            tx.send_bulk(vec![i; MIN_WINDOW]).unwrap();
        }
        assert!(matches!(written.recv().await, Some(Write::Ping(_))));
        attempts.recv().await.unwrap();
        let check_control = || async {
            let sent = Clock::now();
            let chat = encode_message(&Message::new(&MessageType::Chat).build());
            let method = encode_message(&Message::new(&MessageType::Method).build());
            tx.send(chat.clone()).unwrap();
            tx.send(method.clone()).unwrap();
            (sent, chat, method)
        };
        for round in 0..2 {
            let (sent, chat, method) = check_control().await;
            for expected in [chat, method] {
                assert!(matches!(written.recv().await, Some(Write::Binary(b)) if b == expected));
            }
            pong.send_replace(Bytes::from_static(b"probe"));
            assert!(matches!(written.recv().await, Some(Write::Pong(b)) if b == b"probe"[..]));
            assert!(sent.elapsed() < Duration::from_millis(50));
            assert_eq!(tx.control_len(), 0);
            if round == 0 {
                assert_eq!(tx.bulk_len(), 8);
                assert!(matches!(written.recv().await, Some(Write::Binary(b)) if b[0] == 1));
                let Some(Write::Ping(marker)) = written.recv().await else {
                    panic!("no marker")
                };
                assert_eq!(marker[..], 1u64.to_be_bytes());
                ack.send_replace(99);
                tokio::time::advance(Duration::from_secs(3)).await;
                assert!(written.is_empty());
            }
        }
        ack.send_replace(1);
        assert!(matches!(written.recv().await, Some(Write::Binary(b)) if b[0] == 2));
        assert_eq!(tx.bulk_len(), 6);
        writer.abort();
    }
}
