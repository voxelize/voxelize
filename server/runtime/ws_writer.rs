use std::time::{Duration, Instant};

use bytes::Bytes;
use log::{debug, info, log_enabled, warn, Level};
use tokio::sync::{mpsc, watch};

use crate::{BulkFrame, ControlFrame, LogRateLimiter, WsSender, WsSessionPolicy};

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
    started: Instant,
    completes_join: Option<u32>,
}

impl From<BulkFrame> for Pending {
    fn from(frame: BulkFrame) -> Self {
        Self {
            data: frame.data.into(),
            queued_at: frame.queued_at,
            started: Instant::now(),
            completes_join: frame.completes_join,
        }
    }
}

pub(super) async fn write_session(
    mut sink: impl Sink,
    id: &str,
    tx: &WsSender,
    policy: WsSessionPolicy,
    mut control: mpsc::UnboundedReceiver<ControlFrame>,
    mut bulk: mpsc::UnboundedReceiver<BulkFrame>,
    mut pong: watch::Receiver<Bytes>,
) {
    let mut heartbeat = tokio::time::interval(policy.heartbeat_interval);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let mut pending: Option<Pending> = None;
    loop {
        // Recheck control even after taking a bulk frame, and preempt a
        // bulk hand-off that is still waiting for capacity.
        let (write, queued) = tokio::select! {
            biased;
            Ok(()) = pong.changed() => (Write::Pong(pong.borrow_and_update().clone()), None),
            _ = heartbeat.tick() => (Write::Ping(Bytes::new()), None),
            Some(frame) = control.recv() => (Write::Binary(frame.data.into()), Some(frame.queued_at)),
            result = async {
                let frame = pending.as_ref().unwrap();
                tokio::time::timeout(policy.write_timeout, sink.write(Write::Binary(frame.data.clone()))).await
            }, if pending.is_some() => {
                match result {
                    Ok(true) => {
                        let frame = pending.take().unwrap();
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
            Some(frame) = bulk.recv(), if pending.is_none() => {
                pending = Some(frame.into());
                continue;
            }
        };
        match tokio::time::timeout(policy.write_timeout, sink.write(write)).await {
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
    let waited = frame.started.saturating_duration_since(frame.queued_at);
    let write = frame.started.elapsed();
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
