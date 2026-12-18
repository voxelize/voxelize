//! Server-lifetime totals survive session replacement and disconnect. Only
//! gauges walk the live session maps. The snapshot never queries a world,
//! acquires a lane lock, or serializes a session or adapter's info payload.
//! Individual counters are atomic. Traffic may advance between samples.

use std::{
    sync::atomic::{AtomicU64, Ordering::Relaxed},
    time::Duration,
};

use actix::{Context, Handler, Message, MessageResult};
use hashbrown::HashMap;
use serde_json::{json, Value};

use super::{health::tick_stall_threshold_ms, Server, WsSender};

const SLOW: Duration = Duration::from_millis(50);

#[derive(Default)]
pub(crate) struct Latency {
    slow: AtomicU64,
    max_ms: AtomicU64,
}

impl Latency {
    pub(crate) fn record(&self, elapsed: Duration) {
        if elapsed > SLOW {
            self.slow.fetch_add(1, Relaxed);
        }
        let ms = elapsed.as_millis() as u64;
        if ms > self.max_ms.load(Relaxed) {
            self.max_ms.fetch_max(ms, Relaxed);
        }
    }
}

#[derive(Default)]
pub(crate) struct RuntimeMetrics {
    pub(super) queued: AtomicU64,
    pub(super) written: AtomicU64,
    pub(crate) wait: Latency,
    pub(crate) write: Latency,
    pub(super) coalesced: AtomicU64,
    pub(super) dropped: AtomicU64,
    pub(super) backpressure: AtomicU64,
    pub(crate) inbound: AtomicU64,
    pub(crate) dispatch: Latency,
}

#[derive(Default)]
struct Gauges {
    congested: usize,
    control_depth: usize,
    max_control_depth: usize,
    bulk_depth: usize,
    max_bulk_depth: usize,
    bulk_bytes: usize,
    max_bulk_bytes: usize,
}

impl Gauges {
    fn add(&mut self, tx: &WsSender) {
        let control = tx.control_len();
        let bulk = tx.bulk_len();
        let bytes = tx.bulk_bytes();
        self.congested += usize::from(tx.bulk_pressured());
        self.control_depth += control;
        self.max_control_depth = self.max_control_depth.max(control);
        self.bulk_depth += bulk;
        self.max_bulk_depth = self.max_bulk_depth.max(bulk);
        self.bulk_bytes += bytes;
        self.max_bulk_bytes = self.max_bulk_bytes.max(bytes);
    }
}

#[derive(Message)]
#[rtype(result = "Value")]
pub(crate) struct RuntimeSnapshot;

impl Handler<RuntimeSnapshot> for Server {
    type Result = MessageResult<RuntimeSnapshot>;

    fn handle(&mut self, _: RuntimeSnapshot, _: &mut Context<Self>) -> Self::Result {
        let mut gauges = Gauges::default();
        let mut by_world = HashMap::<&str, usize>::new();
        for session in self.sessions.values() {
            gauges.add(&session.sender);
            if let Some(world) = session.world.as_deref() {
                *by_world.entry(world).or_default() += 1;
            }
        }
        for tx in self.transport_sessions.values() {
            gauges.add(tx);
        }
        let uptime = self
            .actor_started_at
            .expect("actor started")
            .elapsed()
            .as_millis() as u64;
        let metrics = &self.runtime_metrics;
        MessageResult(json!({
            "ok": true,
            "uptimeMs": uptime,
            "lastTickAgeMs": self.last_tick_age_ms().unwrap_or(uptime),
            "tickStallThresholdMs": tick_stall_threshold_ms(),
            "sessions": {
                "active": self.sessions.len() + self.transport_sessions.len(),
                "congested": gauges.congested,
                "byWorld": by_world,
            },
            "ws": {
                "control": {
                    "queuedTotal": metrics.queued.load(Relaxed),
                    "writtenTotal": metrics.written.load(Relaxed),
                    "depthTotal": gauges.control_depth,
                    "depthMax": gauges.max_control_depth,
                    "slowWaitCount": metrics.wait.slow.load(Relaxed),
                    "slowWriteCount": metrics.write.slow.load(Relaxed),
                    "maxWaitMs": metrics.wait.max_ms.load(Relaxed),
                    "maxWriteMs": metrics.write.max_ms.load(Relaxed),
                },
                "bulk": {
                    "depthTotal": gauges.bulk_depth,
                    "depthMax": gauges.max_bulk_depth,
                    "bytesTotal": gauges.bulk_bytes,
                    "bytesMax": gauges.max_bulk_bytes,
                    "coalescedTotal": metrics.coalesced.load(Relaxed),
                    "droppedTotal": metrics.dropped.load(Relaxed),
                    "backpressureTotal": metrics.backpressure.load(Relaxed),
                },
                "inbound": {
                    "messagesTotal": metrics.inbound.load(Relaxed),
                    "slowDispatchCount": metrics.dispatch.slow.load(Relaxed),
                    "maxDispatchMs": metrics.dispatch.max_ms.load(Relaxed),
                },
            },
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn latency_threshold_is_strict_and_maxima_are_independent() {
        let metrics = RuntimeMetrics::default();
        metrics.wait.record(Duration::from_millis(50));
        metrics.write.record(Duration::from_millis(82));
        metrics.write.record(Duration::from_millis(51));
        assert_eq!(metrics.wait.slow.load(Relaxed), 0);
        assert_eq!(metrics.wait.max_ms.load(Relaxed), 50);
        assert_eq!(metrics.write.slow.load(Relaxed), 2);
        assert_eq!(metrics.write.max_ms.load(Relaxed), 82);
    }
}
