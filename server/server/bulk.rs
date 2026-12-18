//! Per-session bulk admission. Producers run on synchronous world and terrain
//! threads, so waiting for one socket there would stall *every* client.

use std::{
    collections::VecDeque,
    io::Read,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::Instant,
};

use hashbrown::HashMap;
use tokio::sync::{mpsc::error::SendError, Notify};

use super::RuntimeMetrics;
use crate::{
    decode_message, encode_message, protocols::Update, BulkFrame, Message, MessageType,
    EDITS_PER_FRAME,
};

// Stop building snapshots well before the hard limit. Allow room for
// batches already encoding, a large single chunk, and transition bursts.
const HIGH_WATER_BYTES: usize = 512 * 1024;
const HIGH_WATER_FRAMES: usize = 128;

const MAX_BYTES: usize = 16 * 1024 * 1024;
const MAX_FRAMES: usize = 4096;
const EDIT_COST: usize = 128; // coordinate, value, timestamp and collection overhead

fn at_high_water(bytes: usize, frames: usize) -> bool {
    bytes >= HIGH_WATER_BYTES || frames >= HIGH_WATER_FRAMES
}

type Coord = (i32, i32, i32);

// Runs end at *any* other message, including a mesh-only UPDATE, or a
// change of world/tick. Within a run the latest voxel AND light win.
// First-in key order lets a continuously edited voxel make progress.
struct Edits {
    header: Message,
    order: VecDeque<Coord>,
    values: HashMap<Coord, (Update, Instant)>,
}

impl Edits {
    fn frames(&self) -> usize {
        self.order.len().div_ceil(EDITS_PER_FRAME)
    }

    fn append(&mut self, updates: Vec<Update>, now: Instant) {
        for update in updates {
            let key = (update.vx, update.vy, update.vz);
            if self.values.insert(key, (update, now)).is_none() {
                self.order.push_back(key);
            }
        }
    }

    fn take(&mut self) -> (Message, Instant) {
        let mut message = self.header.clone();
        let mut queued = Instant::now();
        for key in self.order.drain(..self.order.len().min(EDITS_PER_FRAME)) {
            let (update, time) = self.values.remove(&key).unwrap();
            queued = queued.min(time);
            message.updates.push(update);
        }
        (message, queued)
    }
}

// Adapters can submit an already encoded batch via WsSender::send_bulk.
// Normal engine broadcasts split before compression and skip this path.
// Limit expansion here and leave opaque payloads intact.
pub(super) fn multipart(data: &[u8]) -> Option<Message> {
    if data.len() <= crate::BULK_TARGET_BYTES || data.len() > MAX_BYTES {
        return None;
    }
    let mut raw = Vec::new();
    let payload = if data.starts_with(&[0x04, 0x22, 0x4d, 0x18]) {
        lz4_flex::frame::FrameDecoder::new(data)
            .take(MAX_BYTES as u64 + 1)
            .read_to_end(&mut raw)
            .ok()?;
        if raw.len() > MAX_BYTES {
            return None;
        }
        &raw[..]
    } else {
        data
    };
    let message = decode_message(payload).ok()?;
    if matches!(
        MessageType::try_from(message.r#type),
        Ok(MessageType::Load | MessageType::Update)
    ) && (message.chunks.len() > 1 || message.updates.len() > EDITS_PER_FRAME)
    {
        Some(message)
    } else {
        None
    }
}

// The engine splits plain edits before encoding. Never try to parse a
// compressed chunk or merge an envelope with other fields.
fn plain_edits(data: &[u8]) -> Option<(Message, Vec<Update>)> {
    if !data.starts_with(&[8, MessageType::Update as u8]) || data.len() > 4096 {
        return None;
    }
    let mut message = decode_message(data).ok()?;
    let edits = std::mem::take(&mut message.updates);
    if edits.is_empty()
        || message
            != (Message {
                r#type: MessageType::Update as i32,
                world_name: message.world_name.clone(),
                tick: message.tick,
                ..Default::default()
            })
    {
        return None;
    }
    Some((message, edits))
}

enum Entry {
    Frame(BulkFrame),
    Run(Box<Edits>),
}

#[derive(Default)]
struct State {
    entries: VecDeque<Entry>,
    closed: bool,
}

#[derive(Default)]
pub(super) struct BulkQueue {
    state: Mutex<State>,
    // Mutated under the existing state guard, sampled without taking it.
    // Queued edits are charged at their storage cost until encoded.
    bytes: AtomicUsize,
    in_flight: AtomicUsize,
    ready: Notify,
    pub(super) overflow: Notify,
}

impl BulkQueue {
    pub(super) fn pressured(&self, depth: usize) -> bool {
        at_high_water(self.bytes.load(Ordering::Relaxed), depth)
    }

    pub(super) fn queued_bytes(&self) -> usize {
        self.bytes.load(Ordering::Relaxed) + self.in_flight.load(Ordering::Relaxed)
    }

    pub(super) fn written(&self) {
        self.in_flight.store(0, Ordering::Relaxed);
    }

    pub(super) fn push(
        &self,
        frame: BulkFrame,
        depth: &AtomicUsize,
        metrics: Option<&RuntimeMetrics>,
    ) -> Result<(), SendError<Vec<u8>>> {
        let edits = if frame.completes_join.is_none() {
            plain_edits(&frame.data)
        } else {
            None
        };
        let mut state = self.state.lock().unwrap();
        if state.closed {
            return Err(SendError(frame.data));
        }

        let is_edit = edits.is_some();
        let (bytes, frames, merged) = if let Some((header, updates)) = edits {
            let mut overhead = 0;
            if !matches!(state.entries.back(), Some(Entry::Run(run)) if run.header == header) {
                overhead = header.world_name.len();
                state.entries.push_back(Entry::Run(Box::new(Edits {
                    header,
                    order: VecDeque::new(),
                    values: HashMap::new(),
                })));
            }
            let Some(Entry::Run(run)) = state.entries.back_mut() else {
                unreachable!()
            };
            let before = (run.order.len(), run.frames());
            let count = updates.len();
            run.append(updates, frame.queued_at);
            let added = run.order.len() - before.0;
            (
                overhead + EDIT_COST * added,
                run.frames() - before.1,
                count - added,
            )
        } else {
            (frame.data.len(), 1, 0)
        };

        let previous = self.bytes.load(Ordering::Relaxed);
        if previous + bytes > MAX_BYTES || depth.load(Ordering::Relaxed) + frames > MAX_FRAMES {
            // A reliable transition cannot be discarded. Fail the session
            // explicitly so reconnect fetches a fresh authoritative view.
            state.closed = true;
            if let Some(metrics) = metrics {
                metrics.dropped.fetch_add(1, Ordering::Relaxed);
            }
            self.overflow.notify_one();
            return Err(SendError(frame.data));
        }
        self.bytes.store(previous + bytes, Ordering::Relaxed);
        let old_depth = depth.fetch_add(frames, Ordering::Relaxed);
        if let Some(metrics) = metrics {
            if merged > 0 {
                metrics
                    .coalesced
                    .fetch_add(merged as u64, Ordering::Relaxed);
            }
            // Count crossings once, regardless of how many systems poll
            // the same congested session or how often diagnostics run.
            if !at_high_water(previous, old_depth)
                && at_high_water(previous + bytes, old_depth + frames)
            {
                metrics.backpressure.fetch_add(1, Ordering::Relaxed);
            }
        }
        if !is_edit {
            state.entries.push_back(Entry::Frame(frame));
        }
        drop(state);
        self.ready.notify_one();
        Ok(())
    }

    fn pop(&self) -> Option<BulkFrame> {
        let mut state = self.state.lock().unwrap();
        if state.closed {
            return None;
        }
        match state.entries.front_mut()? {
            Entry::Frame(_) => {
                let Some(Entry::Frame(frame)) = state.entries.pop_front() else {
                    unreachable!()
                };
                self.bytes.fetch_sub(frame.data.len(), Ordering::Relaxed);
                Some(frame)
            }
            Entry::Run(run) => {
                let (message, queued_at) = run.take();
                let mut charge = message.updates.len() * EDIT_COST;
                if run.order.is_empty() {
                    state.entries.pop_front();
                    charge += message.world_name.len();
                }
                self.bytes.fetch_sub(charge, Ordering::Relaxed);
                drop(state);
                Some(BulkFrame {
                    queued_at,
                    data: encode_message(&message),
                    completes_join: None,
                })
            }
        }
    }
}

pub(crate) struct BulkReceiver(pub(super) Arc<BulkQueue>);

impl BulkReceiver {
    pub(crate) async fn recv(&mut self) -> BulkFrame {
        loop {
            if let Some(frame) = self.0.pop() {
                self.0.in_flight.store(frame.data.len(), Ordering::Relaxed);
                return frame;
            }
            self.0.ready.notified().await;
        }
    }
}

impl Drop for BulkReceiver {
    fn drop(&mut self) {
        let mut state = self.0.state.lock().unwrap();
        state.closed = true;
        self.0.bytes.store(0, Ordering::Relaxed);
        self.0.written();
        let entries = std::mem::take(&mut state.entries);
        drop(state);
        drop(entries);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::WsSender;

    fn edit(world: &str, vx: i32, voxel: u32) -> Vec<u8> {
        let mut msg = Message::new(&MessageType::Update).world_name(world).build();
        msg.updates.push(Update {
            vx,
            voxel,
            light: voxel + 1,
            ..Default::default()
        });
        encode_message(&msg)
    }

    #[tokio::test]
    async fn latest_edits_survive_backlog_without_crossing_load_unload_or_world() {
        let (tx, _control, mut rx) = WsSender::session();
        let metrics = tx.metrics.get_or_init(Default::default);
        let load = encode_message(&Message::new(&MessageType::Load).build());
        let unload = encode_message(&Message::new(&MessageType::Unload).build());
        tx.send_first_load(load.clone(), 7).unwrap();
        for n in 0..30 {
            for x in -50..50 {
                tx.send_bulk(edit("one", x, n)).unwrap();
            }
        }
        tx.send_bulk(unload.clone()).unwrap();
        tx.send_bulk(load.clone()).unwrap();
        tx.send_bulk(edit("one", 0, 31)).unwrap();
        tx.send_bulk(edit("two", 0, 32)).unwrap();

        assert_eq!(tx.bulk_len(), 7);
        assert_eq!(tx.control_len(), 0);
        assert_eq!(metrics.coalesced.load(Ordering::Relaxed), 2900);
        let first = rx.recv().await;
        assert_eq!(first.data, load);
        assert_eq!(first.completes_join, Some(7));
        assert_eq!(tx.bulk_len(), 7);
        tx.mark_bulk_written();
        let mut seen = vec![];
        for _ in 0..2 {
            let frame = rx.recv().await;
            let msg = decode_message(&frame.data).unwrap();
            assert_eq!(msg.world_name, "one");
            for update in msg.updates {
                assert_eq!((update.voxel, update.light), (29, 30));
                seen.push(update.vx);
            }
            tx.mark_bulk_written();
        }
        assert_eq!(seen, (-50..50).collect::<Vec<_>>());
        for expected in [unload, load, edit("one", 0, 31), edit("two", 0, 32)] {
            assert_eq!(rx.recv().await.data, expected);
            tx.mark_bulk_written();
        }
        assert_eq!(tx.bulk_len(), 0);
    }

    #[tokio::test]
    async fn encoded_adapter_load_splits_on_the_canonical_lane() {
        let (tx, _control, mut rx) = WsSender::session();
        let mut rng = fastrand::Rng::with_seed(134);
        let mut load = Message::new(&MessageType::Load).build();
        for x in 0..10 {
            let mut voxels = vec![0; 3000];
            rng.fill(&mut voxels);
            load.chunks.push(crate::protocols::Chunk {
                x,
                voxels,
                ..Default::default()
            });
        }
        tx.send_bulk(encode_message(&load)).unwrap();
        assert_eq!(tx.bulk_len(), load.chunks.len());
        for chunk in load.chunks {
            let frame = rx.recv().await;
            assert!(frame.data.len() <= crate::BULK_TARGET_BYTES);
            assert_eq!(decode_message(&frame.data).unwrap().chunks, vec![chunk]);
            tx.mark_bulk_written();
        }
        assert_eq!(tx.bulk_len(), 0);
    }

    #[tokio::test]
    async fn pressure_clears_on_drain_and_overflow_requires_resync() {
        let (tx, _control, mut rx) = WsSender::session();
        let metrics = tx.metrics.get_or_init(Default::default);
        tx.send_bulk(vec![0; HIGH_WATER_BYTES]).unwrap();
        assert!(tx.bulk_pressured());
        assert_eq!(tx.bulk_bytes(), HIGH_WATER_BYTES);
        rx.recv().await;
        assert_eq!(tx.bulk_bytes(), HIGH_WATER_BYTES, "pending hand-off");
        tx.mark_bulk_written();
        assert_eq!(tx.bulk_bytes(), 0);
        assert!(!tx.bulk_pressured());
        assert_eq!(metrics.backpressure.load(Ordering::Relaxed), 1);
        for _ in 0..MAX_FRAMES {
            tx.send_bulk(vec![1]).unwrap();
        }
        assert!(tx.send_bulk(vec![2]).is_err());
        assert_eq!(tx.bulk_len(), MAX_FRAMES);
        assert_eq!(metrics.backpressure.load(Ordering::Relaxed), 2);
        assert_eq!(metrics.dropped.load(Ordering::Relaxed), 1);
        tx.bulk_overflow().await;

        let (tx, _control, _rx) = WsSender::session();
        for _ in 0..MAX_BYTES / HIGH_WATER_BYTES {
            tx.send_bulk(vec![1; HIGH_WATER_BYTES]).unwrap();
        }
        assert!(tx.send_bulk(vec![1]).is_err());
        tx.bulk_overflow().await;
    }
}
