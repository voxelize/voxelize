use base64::{engine::general_purpose::STANDARD, Engine};
use byteorder::{ByteOrder, LittleEndian};
use hashbrown::{HashMap, HashSet};
use libflate::zlib::{Decoder, Encoder};
use log::{debug, error, info, warn};
use serde::{Deserialize, Serialize};
use specs::Entity;
use std::sync::Arc;
use std::{
    cmp::Reverse,
    collections::{BinaryHeap, VecDeque},
    fs::{self, File},
    io::{BufReader, Read, Write},
    path::PathBuf,
};

use crate::{
    BlockUtils, ChunkOptions, ChunkStatus, ChunkUtils, LightUtils, MessageType, Registry, Vec2,
    Vec3, VoxelUpdate, WaterloggingRules, WorldConfig,
};

use super::{
    access::VoxelAccess,
    background_chunk_saver::{ChunkSaveData, ChunkSaveOutcome, CHUNK_FILE_VERSION},
    chunk::{Chunk, ChunkRenewal},
    space::{SpaceBuilder, SpaceOptions},
    watch::VoxelWatch,
    wide::{WideBlock, WideBlocks},
};

#[derive(Eq, PartialEq, Clone)]
pub struct ActiveVoxel {
    pub tick: u64,
    pub voxel: Vec3<i32>,
}

impl Ord for ActiveVoxel {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.tick.cmp(&other.tick)
    }
}

impl PartialOrd for ActiveVoxel {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

/// One chunk's voxels, open for a bulk rewrite ([`Chunks::rewrite_chunk`]).
/// Coordinates are world voxels; reading or writing outside the chunk
/// panics, as an index out of bounds does.
pub struct ChunkVoxels<'a> {
    data: &'a mut [u32],
    min: Vec3<i32>,
    size: i32,
    max_height: i32,
    stride: [usize; 3],
    changed: usize,
    lowest: i32,
    highest: i32,
    highest_filled: i32,
}

impl ChunkVoxels<'_> {
    #[inline]
    fn index(&self, vx: i32, vy: i32, vz: i32) -> usize {
        let (lx, lz) = (vx - self.min.0, vz - self.min.2);
        assert!(
            lx >= 0
                && lx < self.size
                && lz >= 0
                && lz < self.size
                && vy >= 0
                && vy < self.max_height,
            "voxel ({vx}, {vy}, {vz}) is outside the chunk being rewritten"
        );
        lx as usize * self.stride[0] + vy as usize * self.stride[1] + lz as usize * self.stride[2]
    }

    /// The chunk's lowest corner, in world voxels.
    pub fn min(&self) -> (i32, i32) {
        (self.min.0, self.min.2)
    }

    /// Voxels along each horizontal side.
    pub fn size(&self) -> i32 {
        self.size
    }

    /// The raw voxel (id, rotation, stage and state bits) at a position.
    #[inline]
    pub fn get(&self, vx: i32, vy: i32, vz: i32) -> u32 {
        self.data[self.index(vx, vy, vz)]
    }

    /// Write a raw voxel. Writing what is already there changes nothing.
    #[inline]
    pub fn set(&mut self, vx: i32, vy: i32, vz: i32, raw: u32) {
        let index = self.index(vx, vy, vz);
        if self.data[index] == raw {
            return;
        }
        self.data[index] = raw;
        self.changed += 1;
        self.lowest = self.lowest.min(vy);
        self.highest = self.highest.max(vy);
        if raw != 0 {
            self.highest_filled = self.highest_filled.max(vy);
        }
    }

    /// Voxels changed so far.
    pub fn changed(&self) -> usize {
        self.changed
    }
}

/// A chunk waiting to be handed to the background saver, and how many ticks it
/// has spent unreadable so far. Entries only ever leave this queue by being
/// saved or by exhausting `max_save_retries`, which is reported as an error.
pub(crate) struct PendingChunkSave {
    pub(crate) coords: Vec2<i32>,
    attempts: usize,
}

/// Prototype for chunk's internal data used to send to client
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChunkFileData {
    id: String,
    voxels: String,
    height_map: String,
    #[serde(default)]
    version: u32,
}

/// Backfill the waterlogged bit on a chunk saved before waterlogging existed.
///
/// Those files recorded submerged plants as plain blocks that had displaced
/// their water, which now reads as a block-shaped air pocket in every ocean.
/// A waterloggable voxel touching the fluid inside this chunk was underwater
/// when it was written, so it is restored as waterlogged. Cross-chunk
/// neighbours are deliberately not consulted — the neighbouring chunk may not
/// be loaded — and the fluid simulation covers the seams it misses.
///
/// Returns whether anything changed, so an untouched chunk is not rewritten.
fn backfill_waterlogged_voxels(chunk: &mut Chunk, registry: &Registry) -> bool {
    const ORTHOGONAL_NEIGHBORS: [[i32; 3]; 6] = [
        [1, 0, 0],
        [-1, 0, 0],
        [0, 1, 0],
        [0, -1, 0],
        [0, 0, 1],
        [0, 0, -1],
    ];

    let Some(fluid_id) = registry.waterlogging_fluid_id() else {
        return false;
    };

    let Vec3(min_x, min_y, min_z) = chunk.min;
    let Vec3(max_x, max_y, max_z) = chunk.max;

    let mut submerged = Vec::new();
    let mut overfull = Vec::new();
    for vx in min_x..max_x {
        for vz in min_z..max_z {
            for vy in min_y..max_y {
                let raw = chunk.get_raw_voxel(vx, vy, vz);
                if registry.is_overfull_waterlog(raw) {
                    overfull.push(Vec3(vx, vy, vz));
                    continue;
                }
                if BlockUtils::extract_waterlogged(raw) {
                    continue;
                }
                if !registry.is_waterloggable_voxel(raw) {
                    continue;
                }
                let touches_fluid = ORTHOGONAL_NEIGHBORS.iter().any(|[ox, oy, oz]| {
                    let (nx, ny, nz) = (vx + ox, vy + oy, vz + oz);
                    chunk.contains(nx, ny, nz) && chunk.get_voxel(nx, ny, nz) == fluid_id
                });
                if touches_fluid {
                    submerged.push(Vec3(vx, vy, vz));
                }
            }
        }
    }

    for Vec3(vx, vy, vz) in &submerged {
        chunk.set_voxel_waterlogged(*vx, *vy, *vz, true);
    }
    // A branch saved waterlogged at a stage that fills its voxel is invalid:
    // it loads dry, and the water it held is reported lost.
    for voxel in &overfull {
        let Vec3(vx, vy, vz) = *voxel;
        let raw = chunk.get_raw_voxel(vx, vy, vz);
        error!(
            "{} at {:?} was saved waterlogged at stage {}, which leaves it no room for water: \
             loaded it dry, losing water at level {}",
            registry.get_block_by_id(BlockUtils::extract_id(raw)).name,
            voxel,
            BlockUtils::extract_stage(raw),
            BlockUtils::extract_waterlog_level(raw),
        );
        chunk.set_raw_voxel(
            vx,
            vy,
            vz,
            BlockUtils::insert_waterlog_level(BlockUtils::insert_waterlogged(raw, false), 0),
        );
    }

    !submerged.is_empty() || !overfull.is_empty()
}

/// Work carried past a tick's budget, from the tick it first was.
#[derive(Clone, Debug)]
pub(crate) struct CarriedBacklog {
    pub since_tick: u64,
    pub peak: usize,
}

/// One chunk's share of pending writes, see
/// `Chunks::pending_update_head_report`.
#[derive(Clone, Debug)]
pub struct PendingUpdateHeadEntry {
    pub lane: UpdateLane,
    /// Waiting in `Chunks::parked_updates` for the chunk's light footprint,
    /// rather than queued on the lane itself.
    pub is_parked: bool,
    pub coords: Vec2<i32>,
    pub count: usize,
    /// `Debug` form of the chunk status, or `unloaded` when the chunk is not
    /// in the map at all.
    pub status: String,
    /// Chunks in the light footprint that are not `Ready`; the updating pass
    /// waits on all of them, not only the target.
    pub unready_neighbors: usize,
}

/// A write popped off its lane whose chunk was not ready, waiting in
/// `Chunks::parked_updates` with the lane it goes back to.
pub type ParkedUpdate = (Vec3<i32>, u32, UpdateLane);

/// Which queue a pending voxel update drains from. See `Chunks::active_updates`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum UpdateLane {
    /// Writes from outside the simulation: player edits, methods, commands.
    External,
    /// Writes the simulation produced: fluid steps, growth, active tickers.
    Active,
}

/// Immutable terrain from an authored save. Decode once before serving, then
/// clone on demand. Instances share the initial voxel and height arrays by
/// Arc until the first edit. Live meshes, entities and work queues are local.
/// The source is never opened for writing, even if corrupt. No path survives
/// in the snapshot. Missing coordinates use the world's fallback pipeline.
#[derive(Clone)]
pub struct WorldTemplate {
    chunks: Arc<HashMap<Vec2<i32>, Chunk>>,
    shape: [usize; 3],
}

impl WorldTemplate {
    fn shape(config: &WorldConfig) -> [usize; 3] {
        [config.chunk_size, config.max_height, config.sub_chunks]
    }

    pub fn open(
        directory: impl AsRef<std::path::Path>,
        config: &WorldConfig,
        registry: &Registry,
    ) -> std::io::Result<Self> {
        use std::io::{Error, ErrorKind};
        let folder = directory.as_ref().join("chunks");
        let reader = Chunks {
            config: config.clone(),
            ..Default::default()
        };
        let mut chunks = HashMap::new();
        for entry in fs::read_dir(&folder)? {
            let path = entry?.path();
            if path.extension().and_then(|s| s.to_str()) != Some("json") {
                continue;
            }
            let invalid = |reason: &str| {
                Error::new(
                    ErrorKind::InvalidData,
                    format!("{}: {reason}", path.display()),
                )
            };
            let (x, z) = path
                .file_stem()
                .and_then(|s| s.to_str())
                .and_then(|name| name.split_once(['|', '_']))
                .and_then(|(x, z)| Some((x.parse::<i32>().ok()?, z.parse::<i32>().ok()?)))
                .ok_or_else(|| invalid("expected chunk coordinates"))?;
            let coords = Vec2(x, z);
            if !reader.is_within_world(&coords) {
                return Err(invalid("outside template bounds"));
            }
            let chunk = reader
                .decode_chunk(&coords, registry, File::open(&path)?, &path)
                .map_err(|reason| invalid(&reason))?;
            if chunks.insert(coords, chunk).is_some() {
                return Err(invalid("duplicate coordinates"));
            }
        }
        if chunks.is_empty() {
            return Err(Error::new(
                ErrorKind::InvalidData,
                format!("{}: empty template", folder.display()),
            ));
        }
        Ok(Self {
            chunks: Arc::new(chunks),
            shape: Self::shape(config),
        })
    }

    pub fn chunks(&self) -> impl Iterator<Item = &Chunk> {
        self.chunks.values()
    }

    /// Attach before any preload or tick, to a fresh, non-saving world.
    pub fn mount(&self, chunks: &mut Chunks) -> Result<(), &'static str> {
        if chunks.config.saving || !chunks.map.is_empty() || chunks.template.is_some() {
            return Err("a template needs an empty, in-memory world");
        }
        if Self::shape(&chunks.config) != self.shape
            || !self
                .chunks
                .keys()
                .all(|coords| chunks.is_within_world(coords))
        {
            return Err("template shape or bounds mismatch");
        }
        chunks.template = Some(self.clone());
        Ok(())
    }
}

/// A read-only preview of the two write lanes before a chunk update pass.
/// See [`Chunks::update_reservations`]. Counts include duplicate writes,
/// while the map gives the projected value at each distinct position.
#[derive(Debug)]
pub struct UpdateReservations {
    /// Upper bound on external lane slots already spoken for.
    pub external: usize,
    /// Upper bound on simulation lane slots already spoken for.
    pub active: usize,
    /// External writes win over simulation writes to the same position.
    pub projected: HashMap<Vec3<i32>, u32>,
}

/// A manager for all chunks in the Voxelize world.
#[derive(Default)]
pub struct Chunks {
    template: Option<WorldTemplate>,
    discard_on_load: Option<fn(u32) -> bool>,
    /// A map of all the chunks, coords -> Chunk.
    pub map: HashMap<Vec2<i32>, Chunk>,

    /// Voxel updates waiting to be processed.
    pub(crate) updates: VecDeque<VoxelUpdate>,

    /// Staging area for new voxel updates (deduplicates before flushing to queue).
    pub(crate) updates_staging: HashMap<Vec3<i32>, u32>,

    /// Voxel updates the world's own simulation produced — fluid steps,
    /// growth, active-block tickers — waiting to be processed. A separate
    /// lane from `updates` so a spreading lake and a bulk player build each
    /// drain under their own per-tick budget (`max_updates_per_tick` vs
    /// `max_active_updates_per_tick`) instead of queueing behind one another:
    /// on a world budgeted at 100 external writes a tick, one large fill used
    /// to freeze every fluid in the world for seconds.
    pub(crate) active_updates: VecDeque<VoxelUpdate>,

    /// Staging area for `active_updates`, deduplicated before flushing.
    pub(crate) active_updates_staging: HashMap<Vec3<i32>, u32>,

    /// Simulation writes an external write to the same voxel superseded,
    /// since the world started (`superseded_active_updates`).
    superseded_active_updates: u64,

    /// Writes popped for a chunk whose light footprint was not ready, keyed
    /// by that chunk. They wait here instead of back at the head of their
    /// lane: handed back to the head, a stuck set larger than the per-tick
    /// budget is all a tick ever pops, and every write behind it starves for
    /// as long as the chunk stays unloaded (a 13k-voxel fill straddling one
    /// unloaded neighbor froze a 4000-a-tick lane outright). Re-admitted to
    /// the front of their lane, in order, the tick the footprint is ready.
    /// Counted by `pending_updates_count` and named by
    /// `pending_update_head_report`, so a park that never empties is visible.
    pub(crate) parked_updates: HashMap<Vec2<i32>, Vec<ParkedUpdate>>,

    /// Where the wide blocks these chunks hold reach, for the sweep
    /// (`wide.rs`). Derived from the chunks by [`Self::refresh_wide_blocks`].
    wide: WideBlocks,

    /// A list of chunks that are done meshing and ready to be sent.
    pub(crate) to_send: VecDeque<(Vec2<i32>, MessageType)>,

    /// A list of chunks that are done meshing and ready to be saved, if `config.save` is true.
    pub(crate) to_save: VecDeque<PendingChunkSave>,

    /// Saves handed to the background saver and not yet reported back, with
    /// the `write_epoch` each carried. Their bytes are not on disk yet, so a
    /// chunk listed here is never evicted.
    pub(crate) saves_in_flight: HashMap<Vec2<i32>, u64>,

    /// The `write_epoch` of each resident chunk's newest save that reached
    /// disk. A dirty chunk whose live epoch still matches holds nothing its
    /// file lacks, so it can be evicted and read back.
    pub(crate) persisted_epochs: HashMap<Vec2<i32>, u64>,

    /// Generator output headed for chunks that were already ready (a
    /// neighbor's later stage reaching over the border), queued on the
    /// external lane so it is lit and sent like an edit. In a world that does
    /// not save it is not one: a revisit regenerates it, so committing it
    /// leaves the chunk as clean as it was and free to be evicted.
    pub(crate) generated_writes: HashMap<Vec3<i32>, u32>,

    pub(crate) active_voxel_heap: BinaryHeap<Reverse<ActiveVoxel>>,
    pub(crate) active_voxel_set: HashMap<Vec3<i32>, u64>,

    /// Due voxels a tick's planning budget (`max_active_plan_ms_per_tick`)
    /// did not reach, oldest first; they plan ahead of the next tick's own.
    /// Popped off the schedule as if they had run on time, so a mark meanwhile
    /// schedules a later run just as it would after one.
    pub(crate) overdue_active_voxels: VecDeque<Vec3<i32>>,

    /// Exactly the voxels in `overdue_active_voxels`: a voxel that comes due
    /// again while it waits there runs once, not twice.
    pub(crate) overdue_active_set: HashSet<Vec3<i32>>,

    /// Due wakes of blocks that hand them to the game
    /// (`Block::hands_off_wakes`), oldest first, until a game system takes
    /// them ([`Self::take_handed_wakes`]). Exactly the voxels in
    /// `handed_wake_set`: a voxel due twice before it is taken waits once.
    pub(crate) handed_wakes: Vec<Vec3<i32>>,
    pub(crate) handed_wake_set: HashSet<Vec3<i32>>,

    /// Voxels a write touched (the written voxel and its neighbors) whose
    /// active tickers are still to be asked when they next want to run, in
    /// the order their ticks queued them. Drained under
    /// `max_ticker_consult_ms_per_tick`; what a tick does not reach waits
    /// here, ahead of the next tick's own.
    pub(crate) ticker_consults: VecDeque<Vec3<i32>>,

    /// Whether each queued consult is for a written voxel, which consults
    /// whatever it became, rather than a neighbor, which only consults real
    /// blocks and fluids. Holds exactly the voxels in `ticker_consults`.
    pub(crate) ticker_consult_written: HashMap<Vec3<i32>, bool>,

    /// Since when wake work (`overdue_active_voxels`, `ticker_consults`) has
    /// been carried past a tick's budget, and the most that waited at once:
    /// reported once the backlog clears.
    pub(crate) wake_backlog: Option<CarriedBacklog>,

    /// Since when external writes have been carried past a tick's write
    /// budget (`max_update_ms_per_tick`), and the most that waited at once:
    /// reported once the lane empties.
    pub(crate) write_backlog: Option<CarriedBacklog>,

    /// Ready chunks waiting to be lit again from scratch and sent whole
    /// ([`Self::request_relight`]), oldest first. `relight_set` holds exactly
    /// the coords queued here, so a chunk asked for twice waits once.
    pub(crate) relights: VecDeque<Vec2<i32>>,
    pub(crate) relight_set: HashSet<Vec2<i32>>,

    /// Chunks a bulk rewrite changed that have not been lit again and sent
    /// since: their relight is sent whatever became of their light.
    pub(crate) rewritten: HashSet<Vec2<i32>>,

    /// Relights that changed nothing and so sent nothing, since the world
    /// started ([`Self::silent_relights`]).
    pub(crate) silent_relights: u64,

    /// A listener for when a chunk is done generating or meshing.
    pub(crate) listeners: HashMap<Vec2<i32>, Vec<Vec2<i32>>>,

    /// A cache of what chunks has been borrowed mutable.
    pub(crate) cache: HashSet<Vec2<i32>>,

    pub block_entities: HashMap<Vec3<i32>, Entity>,

    pub(crate) freshly_created: HashSet<Vec2<i32>>,

    /// Optional application work before an unobserved chunk becomes visible.
    /// Kept separate from voxel readiness: physics can read a ready chunk while
    /// its residents or other application state are still being initialized.
    pub activation: ChunkActivation,

    /// Writes and random-tick samples of the block ids a game system follows.
    pub watch: VoxelWatch,

    config: WorldConfig,

    /// The folder to store the chunks.
    folder: Option<PathBuf>,

    waterlogging_rules: Option<Arc<WaterloggingRules>>,
}

/// A delivery barrier shared by generated, disk-loaded and cached chunks.
/// Applications opt in and acknowledge each activation after their state is
/// replicated. Worlds without activation hooks retain ordinary streaming.
#[derive(Default)]
pub struct ChunkActivation {
    pub enabled: bool,
    pending: Vec<Vec2<i32>>,
    delivery: HashMap<Vec2<i32>, u64>,
}
impl ChunkActivation {
    pub fn request(&mut self, coords: &Vec2<i32>) {
        if self.enabled && !self.delivery.contains_key(coords) {
            self.delivery.insert(coords.clone(), u64::MAX);
            self.pending.push(coords.clone());
        }
    }
    pub fn take_pending(&mut self) -> Vec<Vec2<i32>> {
        std::mem::take(&mut self.pending)
    }
    pub fn complete(&mut self, coords: &Vec2<i32>, ready_dispatch: u64) {
        if let Some(ready) = self.delivery.get_mut(coords) {
            *ready = ready_dispatch;
        }
    }
    pub fn blocks_delivery(&self, coords: &Vec2<i32>, dispatch: u64) -> bool {
        self.enabled
            && self
                .delivery
                .get(coords)
                .is_some_and(|ready| dispatch < *ready)
    }
    pub fn release_completed(&mut self, dispatch: u64) {
        self.delivery.retain(|_, ready| *ready > dispatch);
    }
    pub fn cancel(&mut self, coords: &Vec2<i32>) {
        self.delivery.remove(coords);
    }
    /// Whether an activation for these coords is pending or not yet released.
    pub fn is_tracking(&self, coords: &Vec2<i32>) -> bool {
        self.delivery.contains_key(coords)
    }
    pub fn clear(&mut self) {
        self.pending.clear();
        self.delivery.clear();
    }
}

impl Chunks {
    /// Forget temporary packed voxel states when loading a saved chunk.
    /// Install before the first request. No scan runs unless opted in.
    /// Only use with solid, single-cell blocks without attached entities.
    /// A changed column invalidates the saved height map before meshing.
    pub fn set_discard_on_load(&mut self, predicate: Option<fn(u32) -> bool>) {
        self.discard_on_load = predicate;
    }

    fn discard_temporary(&self, voxels: &mut [u32]) -> bool {
        let Some(discard) = self.discard_on_load else {
            return false;
        };
        let mut dirty = false;
        for raw in voxels {
            if *raw != 0 && discard(*raw) {
                *raw = 0;
                dirty = true;
            }
        }
        dirty
    }

    pub fn folder(&self) -> Option<&PathBuf> {
        self.folder.as_ref()
    }

    pub fn waterlogging_rules(&self) -> Option<&WaterloggingRules> {
        self.waterlogging_rules.as_deref()
    }

    pub fn set_waterlogging_rules(&mut self, rules: Option<Arc<WaterloggingRules>>) {
        self.waterlogging_rules = rules;
        for chunk in self.map.values_mut() {
            chunk.waterlogging_rules = self.waterlogging_rules.clone();
        }
    }

    /// Create a new instance of a chunk manager.
    pub fn new(config: &WorldConfig) -> Self {
        let folder = if config.saving {
            let mut folder = PathBuf::from(&config.save_dir);
            if folder.is_relative() {
                if let Ok(cwd) = std::env::current_dir() {
                    folder = cwd.join(folder);
                }
            }
            folder.push("chunks");

            fs::create_dir_all(&folder).expect("Unable to create chunks directory...");

            Some(folder)
        } else {
            None
        };

        Self {
            folder,
            config: config.to_owned(),
            ..Default::default()
        }
    }

    /// Drops every chunk this world holds, in memory and on disk, and returns
    /// the coords that were resident. Nothing is regenerated here: the terrain
    /// comes back through the ordinary cold path the next time a client asks
    /// for a chunk that neither the map nor the save folder has.
    pub fn wipe(&mut self) -> Vec<Vec2<i32>> {
        let resident: Vec<Vec2<i32>> = self.map.keys().cloned().collect();

        self.map.clear();
        self.updates.clear();
        self.updates_staging.clear();
        self.to_send.clear();
        self.to_save.clear();
        self.saves_in_flight.clear();
        self.persisted_epochs.clear();
        self.generated_writes.clear();
        self.active_voxel_heap.clear();
        self.active_voxel_set.clear();
        self.overdue_active_voxels.clear();
        self.overdue_active_set.clear();
        self.handed_wakes.clear();
        self.handed_wake_set.clear();
        self.ticker_consults.clear();
        self.ticker_consult_written.clear();
        self.wake_backlog = None;
        self.write_backlog = None;
        self.listeners.clear();
        self.cache.clear();
        self.freshly_created.clear();
        self.activation.clear();
        self.block_entities.clear();
        self.watch.clear();

        if let Some(folder) = &self.folder {
            match fs::read_dir(folder) {
                Ok(entries) => {
                    for entry in entries.flatten() {
                        let path = entry.path();
                        if path.is_file() {
                            let _ = fs::remove_file(path);
                        }
                    }
                }
                Err(err) => warn!("Could not read chunk folder to wipe it: {err}"),
            }
        }

        resident
    }

    pub fn test_load(&self, coords: &Vec2<i32>) -> bool {
        if let Some(template) = &self.template {
            return template.chunks.contains_key(coords);
        }
        if self.folder.is_none() {
            return false;
        }
        let path = self.get_chunk_file_path(&ChunkUtils::get_chunk_name(coords.0, coords.1));
        let meta = match fs::metadata(&path) {
            Ok(meta) => meta,
            Err(_) => return false,
        };
        // Empty/truncated saves must not count as loadable — otherwise generation
        // loops forever (test_load true -> try_load None -> re-queue) and never
        // regenerates terrain.
        meta.is_file() && meta.len() > 0
    }

    fn remove_corrupt_chunk_file(&self, path: &PathBuf, reason: &str) {
        warn!(
            "Removing corrupt chunk save at {}: {}",
            path.display(),
            reason
        );
        if let Err(err) = fs::remove_file(path) {
            warn!(
                "Failed to remove corrupt chunk save at {}: {}",
                path.display(),
                err
            );
        }
    }

    // Try to load the data of a chunk, returns whether successful or not.
    // On corrupt/empty/invalid saves, removes the file so the chunk can regenerate.
    pub fn try_load(&self, coords: &Vec2<i32>, registry: &Registry) -> Option<Chunk> {
        if let Some(template) = &self.template {
            let mut chunk = template.chunks.get(coords)?.clone();
            chunk.waterlogging_rules = self.waterlogging_rules.clone();
            return Some(chunk);
        }
        if !self.config.saving {
            return None;
        }

        let path = self.get_chunk_file_path(&ChunkUtils::get_chunk_name(coords.0, coords.1));
        let meta = match fs::metadata(&path) {
            Ok(meta) if meta.is_file() && meta.len() > 0 => meta,
            Ok(_) => {
                self.remove_corrupt_chunk_file(&path, "empty or non-file");
                return None;
            }
            Err(_) => return None,
        };
        let _ = meta;

        let file = match File::open(&path) {
            Ok(file) => file,
            Err(_) => return None,
        };
        self.decode_chunk(coords, registry, file, &path)
            .map_err(|err| {
                self.remove_corrupt_chunk_file(&path, &err);
            })
            .ok()
    }

    // Pure decoder. The writable save loader owns its repair policy.
    fn decode_chunk(
        &self,
        coords: &Vec2<i32>,
        registry: &Registry,
        file: File,
        path: &std::path::Path,
    ) -> Result<Chunk, String> {
        let data: ChunkFileData = serde_json::from_reader(BufReader::new(file))
            .map_err(|err| format!("invalid JSON ({err})"))?;

        let decode_base64 = |base: &str| -> Result<Vec<u32>, String> {
            if base.is_empty() {
                return Ok(vec![]);
            }

            let decoded = STANDARD
                .decode(base)
                .map_err(|err| format!("base64 decode failed: {err}"))?;
            let mut decoder =
                Decoder::new(&decoded[..]).map_err(|err| format!("zlib decoder failed: {err}"))?;
            let mut buf = Vec::new();
            decoder
                .read_to_end(&mut buf)
                .map_err(|err| format!("zlib decompress failed: {err}"))?;
            if buf.len() % 4 != 0 {
                return Err(format!(
                    "decoded byte length {} is not a multiple of 4",
                    buf.len()
                ));
            }
            let mut data = vec![0; buf.len() / 4];
            LittleEndian::read_u32_into(&buf, &mut data);
            Ok(data)
        };

        // Sequential: the height map is a few KB, so splitting it off saved
        // nothing, and from the world thread a `rayon::join` waited on the
        // global pool.
        let mut voxels = decode_base64(&data.voxels).map_err(|err| format!("voxels: {err}"))?;
        let height_map =
            decode_base64(&data.height_map).map_err(|err| format!("height_map: {err}"))?;
        let size = self.config.chunk_size;
        let max_height = self.config.max_height;
        let expected_voxels = size * max_height * size;
        let expected_height_map = size * size;
        if voxels.is_empty() || voxels.len() != expected_voxels {
            return Err(format!(
                "voxels length {} does not match chunk_size={} max_height={} (expected {})",
                voxels.len(),
                size,
                max_height,
                expected_voxels
            ));
        }

        let mut chunk = Chunk::new(
            &data.id,
            coords.0,
            coords.1,
            &ChunkOptions {
                max_height,
                sub_chunks: self.config.sub_chunks,
                size,
            },
        );

        let discarded = self.discard_temporary(&mut voxels);
        Arc::make_mut(&mut chunk.voxels).data = voxels;
        chunk.top_filled_y = None;

        let mut is_save_dirty = discarded;
        if discarded {
            chunk.calculate_max_height(registry);
        } else if height_map.len() == expected_height_map {
            Arc::make_mut(&mut chunk.height_map).data = height_map;
        } else {
            if !height_map.is_empty() {
                warn!(
                    "Chunk save at {} has height_map length {} (expected {}); recalculating from voxels",
                    path.display(),
                    height_map.len(),
                    expected_height_map
                );
                is_save_dirty = true;
            }
            chunk.calculate_max_height(registry);
        }

        chunk.waterlogging_rules = self.waterlogging_rules.clone();
        chunk.status = ChunkStatus::Meshing;
        chunk.is_save_dirty = is_save_dirty;

        if data.version < CHUNK_FILE_VERSION && backfill_waterlogged_voxels(&mut chunk, registry) {
            chunk.is_save_dirty = true;
        }

        Ok(chunk)
    }

    pub fn save(&self, coords: &Vec2<i32>) -> bool {
        if !self.config.saving {
            panic!("Calling `chunks.save` when saving mode is not on.");
        }

        let chunk = if let Some(chunk) = self.get(coords) {
            chunk
        } else {
            return false;
        };

        let path = self.get_chunk_file_path(&chunk.name);
        let tmp_path = path.with_extension("json.tmp");

        let to_base_64 = |data: &Vec<u32>| {
            let mut bytes = vec![0; data.len() * 4];
            LittleEndian::write_u32_into(data, &mut bytes);

            let mut encoder = Encoder::new(vec![]).unwrap();
            encoder.write_all(bytes.as_slice()).unwrap();
            let encoded = encoder.finish().into_result().unwrap();
            base64::encode(&encoded)
        };

        let data = ChunkFileData {
            id: chunk.id.to_owned(),
            voxels: to_base_64(&chunk.voxels.data),
            height_map: to_base_64(&chunk.height_map.data),
            version: CHUNK_FILE_VERSION,
        };

        let j = match serde_json::to_string(&data) {
            Ok(j) => j,
            Err(_) => return false,
        };

        let mut file = match File::create(&tmp_path) {
            Ok(f) => f,
            Err(_) => return false,
        };

        if file.write_all(j.as_bytes()).is_err() {
            let _ = fs::remove_file(&tmp_path);
            return false;
        }

        if file.sync_all().is_err() {
            let _ = fs::remove_file(&tmp_path);
            return false;
        }

        drop(file);

        if fs::rename(&tmp_path, &path).is_err() {
            let _ = fs::remove_file(&tmp_path);
            return false;
        }

        true
    }

    pub fn prepare_save_data(&self, coords: &Vec2<i32>) -> Option<ChunkSaveData> {
        let chunk = self.get(coords)?;
        Some(ChunkSaveData {
            coords: coords.to_owned(),
            chunk_name: chunk.name.clone(),
            chunk_id: chunk.id.clone(),
            voxels: chunk.voxels.data.clone(),
            height_map: chunk.height_map.data.clone(),
            epoch: chunk.write_epoch,
        })
    }

    /// A save of `coords` taken at `epoch` was handed to the background saver.
    pub(crate) fn note_save_in_flight(&mut self, coords: &Vec2<i32>, epoch: u64) {
        self.saves_in_flight.insert(coords.to_owned(), epoch);
    }

    /// The background saver finished a save. A newer save of the same chunk
    /// still in flight keeps the chunk listed; a written one records its epoch.
    pub(crate) fn note_save_outcome(&mut self, outcome: &ChunkSaveOutcome) {
        let ChunkSaveOutcome {
            coords,
            epoch,
            is_written,
        } = outcome;
        if self
            .saves_in_flight
            .get(coords)
            .is_some_and(|in_flight| in_flight <= epoch)
        {
            self.saves_in_flight.remove(coords);
        }
        if *is_written && self.map.contains_key(coords) {
            let persisted = self
                .persisted_epochs
                .entry(coords.to_owned())
                .or_insert(*epoch);
            *persisted = (*persisted).max(*epoch);
        }
    }

    /// Whether the newest save of this chunk on disk holds everything the
    /// live chunk does.
    pub(crate) fn is_persisted(&self, coords: &Vec2<i32>) -> bool {
        self.raw(coords).is_some_and(|chunk| {
            !chunk.is_save_dirty || self.persisted_epochs.get(coords) == Some(&chunk.write_epoch)
        })
    }

    /// Drop a resident chunk and every entry this map keeps for it. The caller
    /// has checked nothing still needs it (`systems::chunk::evicting`); the
    /// next request for these coords reads the save or generates again.
    pub(crate) fn evict(&mut self, coords: &Vec2<i32>) -> Option<Chunk> {
        let chunk = self.map.remove(coords)?;
        self.wide.forget(coords);
        self.freshly_created.remove(coords);
        self.persisted_epochs.remove(coords);
        self.cache.remove(coords);
        Some(chunk)
    }

    /// Take up to `max_saves` chunks off the save queue, prepared for the
    /// background saver.
    ///
    /// A queued chunk that cannot be read yet — it went back through the
    /// pipeline after being queued — is put back rather than skipped over, so a
    /// coordinate can only leave this queue two ways: prepared here, or dropped
    /// after `max_retries` ticks of failure with an error naming the chunk.
    /// Neither path is silent, and a stuck entry at the head cannot hold up the
    /// chunks behind it.
    pub fn take_pending_saves(
        &mut self,
        max_saves: usize,
        max_retries: usize,
    ) -> Vec<ChunkSaveData> {
        let mut prepared = Vec::new();
        let mut deferred = Vec::new();
        let mut unvisited = self.to_save.len();

        while prepared.len() < max_saves && unvisited > 0 {
            unvisited -= 1;

            let Some(mut pending) = self.to_save.pop_front() else {
                break;
            };

            if let Some(data) = self.prepare_save_data(&pending.coords) {
                prepared.push(data);
                continue;
            }

            pending.attempts += 1;

            if pending.attempts >= max_retries {
                error!(
                    "Dropping the queued save for chunk {:?}: unreadable for {} ticks, so it never reached disk. Any edits it holds are lost on restart.",
                    pending.coords, pending.attempts
                );
                continue;
            }

            deferred.push(pending);
        }

        self.to_save.extend(deferred);

        prepared
    }

    /// Update a chunk with the outcome of an asynchronous pass. The renewal
    /// mode names exactly which parts of the incoming chunk are newer than
    /// the live one — the async worker operated on a clone, so anything not
    /// taken from the result is deliberately kept from the live chunk.
    pub fn renew(&mut self, mut chunk: Chunk, renewal: ChunkRenewal) {
        if !matches!(renewal, ChunkRenewal::Full) {
            if let Some(mut old_chunk) = self.map.remove(&chunk.coords) {
                old_chunk.meshes = chunk.meshes;
                old_chunk.status = chunk.status;
                if matches!(renewal, ChunkRenewal::MeshAndLights) {
                    old_chunk.lights = chunk.lights;
                }
                self.map.insert(chunk.coords.to_owned(), old_chunk);
                return;
            }
            // No live chunk to merge into: fall through and insert whole.
        }

        chunk.waterlogging_rules = self.waterlogging_rules.clone();
        self.wide.forget(&chunk.coords);
        self.map.remove(&chunk.coords);
        self.map.insert(chunk.coords.to_owned(), chunk);
    }

    /// Bring the wide-block index up to the chunks as they stand now; once
    /// a tick is enough. Returns how many chunks it had to scan.
    pub fn refresh_wide_blocks(&mut self, registry: &Registry) -> usize {
        self.wide.refresh(&self.map, registry)
    }

    /// Add a new chunk, synonym for `chunks.renew`
    pub fn add(&mut self, chunk: Chunk) {
        self.renew(chunk, ChunkRenewal::Full);
    }

    /// Get raw chunk data.
    pub fn raw(&self, coords: &Vec2<i32>) -> Option<&Chunk> {
        if !self.is_within_world(coords) {
            return None;
        }

        self.map.get(coords)
    }

    /// Get raw mutable chunk data.
    pub fn raw_mut(&mut self, coords: &Vec2<i32>) -> Option<&mut Chunk> {
        if !self.is_within_world(coords) {
            return None;
        }

        self.cache.insert(coords.to_owned());
        self.map.get_mut(coords)
    }

    /// Get a chunk at a chunk coordinate. Keep in mind that this function only returns a chunk if the chunk
    /// has been fully instantiated and meshed. None is returned if not.
    pub fn get(&self, coords: &Vec2<i32>) -> Option<&Chunk> {
        if !self.is_within_world(coords) || !self.is_chunk_ready(coords) {
            return None;
        }

        self.map.get(coords)
    }

    /// Get a mutable chunk reference at a chunk coordinate. Keep in mind that this function only returns a chunk
    /// if the chunk has been fully instantiated and meshed. None is returned if not.
    pub fn get_mut(&mut self, coords: &Vec2<i32>) -> Option<&mut Chunk> {
        if !self.is_within_world(coords) || !self.is_chunk_ready(coords) {
            return None;
        }

        self.cache.insert(coords.to_owned());
        self.map.get_mut(coords)
    }

    // Get a chunk by voxel coordinates. Returns a chunk even if chunk isn't fully instantiated.
    pub fn raw_chunk_by_voxel(&self, vx: i32, vy: i32, vz: i32) -> Option<&Chunk> {
        let coords = ChunkUtils::map_voxel_to_chunk(vx, vy, vz, self.config.chunk_size as usize);
        self.raw(&coords)
    }

    /// Get a mutable chunk by voxel coordinates. Returns a chunk even if chunk isn't fully instantiated.
    pub fn raw_chunk_by_voxel_mut(&mut self, vx: i32, vy: i32, vz: i32) -> Option<&mut Chunk> {
        let coords = ChunkUtils::map_voxel_to_chunk(vx, vy, vz, self.config.chunk_size as usize);
        self.raw_mut(&coords)
    }

    /// Get neighboring coords of a voxel coordinate.
    pub fn voxel_affected_chunks(&self, vx: i32, vy: i32, vz: i32) -> Vec<Vec2<i32>> {
        let mut neighbors = vec![];
        let chunk_size = self.config.chunk_size;

        let Vec2(cx, cz) = ChunkUtils::map_voxel_to_chunk(vx, vy, vz, chunk_size);
        let Vec3(lx, _, lz) = ChunkUtils::map_voxel_to_chunk_local(vx, vy, vz, chunk_size);

        neighbors.push(Vec2(cx, cz));

        let a = lx == 0;
        let b = lz == 0;
        let c = lx == chunk_size - 1;
        let d = lz == chunk_size - 1;

        if a {
            neighbors.push(Vec2(cx - 1, cz))
        }
        if b {
            neighbors.push(Vec2(cx, cz - 1));
        }
        if c {
            neighbors.push(Vec2(cx + 1, cz));
        }
        if d {
            neighbors.push(Vec2(cx, cz + 1));
        }

        if a && b {
            neighbors.push(Vec2(cx - 1, cz - 1));
        }
        if a && d {
            neighbors.push(Vec2(cx - 1, cz + 1));
        }
        if b && c {
            neighbors.push(Vec2(cx + 1, cz - 1));
        }
        if c && d {
            neighbors.push(Vec2(cx + 1, cz + 1));
        }

        neighbors
            .into_iter()
            .filter(|coords| self.is_within_world(coords))
            .collect()
    }

    /// Get a list of chunks that light could traverse within.
    pub fn light_traversed_chunks(&self, coords: &Vec2<i32>) -> Vec<Vec2<i32>> {
        let mut list = vec![];
        let extended =
            (self.config.max_light_level as f32 / self.config.chunk_size as f32).ceil() as i32;

        for x in -extended..=extended {
            for z in -extended..=extended {
                let n_coords = Vec2(coords.0 + x, coords.1 + z);

                if self.is_within_world(&n_coords) {
                    list.push(n_coords);
                }
            }
        }

        list
    }

    /// Create a voxel querying space around a chunk coordinate.
    pub fn make_space<'a>(&'a self, coords: &Vec2<i32>, margin: usize) -> SpaceBuilder<'a> {
        SpaceBuilder {
            chunks: self,
            coords: coords.to_owned(),
            options: SpaceOptions {
                margin,
                chunk_size: self.config.chunk_size,
                sub_chunks: self.config.sub_chunks,
                max_height: self.config.max_height,
                max_light_level: self.config.max_light_level,
            },
            needs_voxels: false,
            needs_lights: false,
            needs_height_maps: false,
            strict: false,
        }
    }

    /// Check to see if chunk is within the world's min/max chunk.
    pub fn is_within_world(&self, coords: &Vec2<i32>) -> bool {
        coords.0 >= self.config.min_chunk[0]
            && coords.0 <= self.config.max_chunk[0]
            && coords.1 >= self.config.min_chunk[1]
            && coords.1 <= self.config.max_chunk[1]
    }

    /// Guard to getting a chunk, only allowing chunks to be accessed when they're ready.
    pub fn is_chunk_ready(&self, coords: &Vec2<i32>) -> bool {
        if let Some(chunk) = self.raw(coords) {
            return chunk.status == ChunkStatus::Ready;
        }

        false
    }

    /// Clear the mutable chunk borrowing list.
    pub fn clear_cache(&mut self) {
        self.cache.clear();
    }

    /// Whether the chunk has persisted data — voxels or height map — that has
    /// been written since it was loaded or generated.
    ///
    /// A mutable borrow is not the same question: light flooding borrows every
    /// chunk a cascade reaches, and light is never written to disk. Saving on
    /// the borrow instead writes a file for a chunk nobody changed, and a file
    /// that exists short-circuits worldgen for that chunk from then on.
    pub fn is_chunk_save_dirty(&self, coords: &Vec2<i32>) -> bool {
        self.raw(coords).is_some_and(|chunk| chunk.is_save_dirty)
    }

    /// Update a voxel in the chunk map. This includes recalculating the light and height maps
    /// and sending the chunk to the interested clients. This process is not instant, and will
    /// be done in the background.
    pub fn update_voxel(&mut self, voxel: &Vec3<i32>, val: u32) {
        self.updates_staging.insert(voxel.to_owned(), val);
    }

    /// Flush staged updates into the processing queue. Called before processing updates.
    ///
    /// Staged updates commit in (y, x, z) order rather than HashMap order:
    /// multi-voxel structures are written bottom-up, so when a batch is cut by
    /// the per-tick budget, a door bottom (or tall-plant base) is always
    /// committed before the half that depends on it. Random order let the
    /// dependent half commit first and watch its support "missing" for a tick.
    pub fn flush_staged_updates(&mut self) {
        if !self.updates_staging.is_empty() {
            self.updates
                .retain(|(v, _)| !self.updates_staging.contains_key(v));
            // An external write to a voxel supersedes whatever the simulation
            // still has queued for it: player intent wins, and the fluid or
            // growth ticker that produced the stale write re-plans from the
            // committed state on its next tick anyway. Each one counts, and
            // names its voxel at debug, so a write that never landed (a block
            // a felled tree left standing) can be traced to the one that won.
            let staging = &self.updates_staging;
            let mut superseded = 0u64;
            let mut supersede = |voxel: &Vec3<i32>, raw: u32| {
                let is_superseded = staging.contains_key(voxel);
                if is_superseded {
                    superseded += 1;
                    debug!(
                        "[chunk-updating] an external write to {voxel:?} supersedes the simulation's queued {raw:#x} there"
                    );
                }
                !is_superseded
            };
            self.active_updates.retain(|(v, raw)| supersede(v, *raw));
            self.active_updates_staging
                .retain(|v, raw| supersede(v, *raw));
            for updates in self.parked_updates.values_mut() {
                updates.retain(|(v, raw, lane)| match lane {
                    UpdateLane::Active => supersede(v, *raw),
                    UpdateLane::External => !staging.contains_key(v),
                });
            }
            self.parked_updates.retain(|_, updates| !updates.is_empty());
            self.superseded_active_updates += superseded;

            let mut staged: Vec<(Vec3<i32>, u32)> = self.updates_staging.drain().collect();
            staged.sort_by_key(|(voxel, _)| (voxel.1, voxel.0, voxel.2));
            self.updates.extend(staged);
        }

        if !self.active_updates_staging.is_empty() {
            self.active_updates
                .retain(|(v, _)| !self.active_updates_staging.contains_key(v));
            Self::retain_parked(&mut self.parked_updates, |(v, _, lane)| {
                *lane != UpdateLane::Active || !self.active_updates_staging.contains_key(v)
            });

            let mut staged: Vec<(Vec3<i32>, u32)> = self.active_updates_staging.drain().collect();
            staged.sort_by_key(|(voxel, _)| (voxel.1, voxel.0, voxel.2));
            self.active_updates.extend(staged);
        }
    }

    /// Drop the simulation's queued and parked writes to `voxels`, each of
    /// which an external write has just committed over: planned from the
    /// world before it, they are stale, and the player's word is kept, as
    /// for an external write staged after them (`flush_staged_updates`).
    /// Each counts in `superseded_active_updates` and names its voxel at
    /// debug. Returns how many went.
    pub(crate) fn supersede_active_updates(&mut self, voxels: &HashSet<Vec3<i32>>) -> u64 {
        let mut superseded = 0u64;
        let mut supersede = |voxel: &Vec3<i32>, raw: u32| {
            let is_superseded = voxels.contains(voxel);
            if is_superseded {
                superseded += 1;
                debug!(
                    "[chunk-updating] an external write committed at {voxel:?} supersedes the simulation's carried {raw:#x} there"
                );
            }
            !is_superseded
        };
        self.active_updates
            .retain(|(voxel, raw)| supersede(voxel, *raw));
        for updates in self.parked_updates.values_mut() {
            updates
                .retain(|(voxel, raw, lane)| *lane != UpdateLane::Active || supersede(voxel, *raw));
        }
        self.parked_updates.retain(|_, updates| !updates.is_empty());
        self.superseded_active_updates += superseded;
        superseded
    }

    /// How many of the simulation's writes an external write to the same
    /// voxel has superseded since the world started, staged after them or
    /// committed while they were carried.
    pub fn superseded_active_updates(&self) -> u64 {
        self.superseded_active_updates
    }

    fn retain_parked(
        parked: &mut HashMap<Vec2<i32>, Vec<ParkedUpdate>>,
        mut keep: impl FnMut(&ParkedUpdate) -> bool,
    ) {
        for updates in parked.values_mut() {
            updates.retain(|update| keep(update));
        }
        parked.retain(|_, updates| !updates.is_empty());
    }

    /// Whether writes into `coords` can commit now: the chunk and every chunk
    /// its light can spill into are `Ready`.
    pub fn is_update_footprint_ready(&self, coords: &Vec2<i32>) -> bool {
        self.is_chunk_ready(coords)
            && self
                .light_traversed_chunks(coords)
                .iter()
                .all(|n| self.is_chunk_ready(n))
    }

    /// Set aside writes popped for a chunk whose footprint is not ready. See
    /// `parked_updates`.
    pub(crate) fn park_updates(&mut self, coords: Vec2<i32>, updates: Vec<ParkedUpdate>) {
        self.parked_updates
            .entry(coords)
            .or_default()
            .extend(updates);
    }

    /// Hand parked writes whose chunk footprint has become ready back to the
    /// front of their lanes, in their original order. Returns how many moved.
    pub(crate) fn readmit_parked_updates(&mut self) -> usize {
        let ready: Vec<Vec2<i32>> = self
            .parked_updates
            .keys()
            .filter(|coords| self.is_update_footprint_ready(coords))
            .cloned()
            .collect();
        let mut readmitted = 0;
        for coords in ready {
            let Some(updates) = self.parked_updates.remove(&coords) else {
                continue;
            };
            readmitted += updates.len();
            for (voxel, raw, lane) in updates.into_iter().rev() {
                self.lane_queue(lane).push_front((voxel, raw));
            }
        }
        readmitted
    }

    pub fn update_voxels(&mut self, voxels: &[(Vec3<i32>, u32)]) {
        for (voxel, val) in voxels {
            self.update_voxel(voxel, *val);
        }
    }

    /// Queue generator output for chunks that are already ready. See
    /// `generated_writes`.
    pub(crate) fn update_generated_voxels(&mut self, voxels: &[(Vec3<i32>, u32)]) {
        for (voxel, val) in voxels {
            if !self.config.saving {
                self.generated_writes.insert(voxel.to_owned(), *val);
            }
            self.update_voxel(voxel, *val);
        }
    }

    /// Queue writes the world need not keep: marks a game lays and takes
    /// back on its own, where losing one to a regenerated chunk costs
    /// nothing (a print in soft ground that fades in minutes, a trodden
    /// path). They are lit, sent and woken like any write. In a world that
    /// does not save, a batch of nothing but these and generator output
    /// leaves a clean chunk clean, as `update_generated_voxels` does, so a
    /// chunk nobody is near can still be evicted, and a revisit regenerates
    /// it without them; through `update_voxels` every chunk they touched
    /// would be held in memory for the life of the world. In a world that
    /// saves they are saved like any write. A chunk already holding a kept
    /// edit stays dirty.
    pub fn update_passing_voxels(&mut self, voxels: &[(Vec3<i32>, u32)]) {
        self.update_generated_voxels(voxels);
    }

    /// Whether this committed write is the generator's: the value queued by
    /// `update_generated_voxels` and not replaced by another write since.
    pub(crate) fn take_generated_write(&mut self, voxel: &Vec3<i32>, raw: u32) -> bool {
        self.generated_writes.remove(voxel) == Some(raw)
    }

    /// Queue a write produced by the world's own simulation (an active
    /// updater or random tick) on the simulation lane. See `active_updates`.
    pub fn update_active_voxel(&mut self, voxel: &Vec3<i32>, val: u32) {
        self.active_updates_staging.insert(voxel.to_owned(), val);
    }

    pub fn update_active_voxels(&mut self, voxels: &[(Vec3<i32>, u32)]) {
        for (voxel, val) in voxels {
            self.update_active_voxel(voxel, *val);
        }
    }

    /// Rewrite many voxels of one ready chunk in a single borrow: the edit
    /// too large for the per-voxel lanes (a crater, a landslide, a pasted
    /// region), where queueing a write per voxel would light and replicate
    /// each one. `write` gets the chunk's voxels and changes what it likes;
    /// the height map, the save state and the levels to remesh follow from
    /// what it changed.
    ///
    /// Nothing is lit, sent or woken here, and that is the caller's to
    /// finish once the whole edit is in:
    /// - [`Self::request_relight`] for every chunk rewritten and every chunk
    ///   beside one (light crosses a border by up to `max_light_level`);
    /// - [`Self::wake_voxel`] for each fluid or active block left standing
    ///   against the edit, which no write told that its neighbor changed.
    ///
    /// A voxel holding a block entity must be left as it is: replacing one
    /// is `update_voxel`'s work, which owns the entity's lifecycle.
    ///
    /// Returns what `write` returned, or `None` for a chunk that is not
    /// ready (its writes belong to the generator, or it is not resident).
    pub fn rewrite_chunk<R>(
        &mut self,
        coords: &Vec2<i32>,
        registry: &Registry,
        write: impl FnOnce(&mut ChunkVoxels) -> R,
    ) -> Option<R> {
        if !self.is_chunk_ready(coords) {
            return None;
        }
        let chunk = self.map.get_mut(coords)?;
        let (size, max_height) = (chunk.options.size, chunk.options.max_height);
        let min = chunk.min.clone();
        let voxels = Arc::make_mut(&mut chunk.voxels);
        let stride = [voxels.stride[0], voxels.stride[1], voxels.stride[2]];
        let mut view = ChunkVoxels {
            data: &mut voxels.data,
            min,
            size: size as i32,
            max_height: max_height as i32,
            stride,
            changed: 0,
            lowest: i32::MAX,
            highest: i32::MIN,
            highest_filled: i32::MIN,
        };
        let result = write(&mut view);
        let (changed, lowest, highest, highest_filled) =
            (view.changed, view.lowest, view.highest, view.highest_filled);
        if changed == 0 {
            return Some(result);
        }

        chunk.is_save_dirty = true;
        chunk.write_epoch = chunk.write_epoch.wrapping_add(1);
        // Still an upper bound on the filled rows: removals leave it as it
        // was, and a block written above it raises it.
        chunk.top_filled_y = chunk.top_filled_y.map(|top| top.max(highest_filled));
        chunk.calculate_max_height(registry);
        let partition = (max_height / chunk.options.sub_chunks.max(1)).max(1) as i32;
        for level in (lowest / partition)..=(highest / partition) {
            chunk.add_updated_level(level * partition);
            chunk.add_updated_level(level * partition + partition - 1);
        }
        self.rewritten.insert(coords.to_owned());
        self.add_chunk_to_save(coords, false);
        Some(result)
    }

    /// Have a ready chunk lit again from scratch, from the voxels it and its
    /// neighbors hold now, and sent whole to every client that has it. For
    /// the chunks of a bulk rewrite ([`Self::rewrite_chunk`]) and the ones
    /// beside them; a per-voxel write lights itself and never needs this.
    ///
    /// The pass runs on the meshing pool, a bounded number of chunks at a
    /// time, so a large edit's chunks arrive over the ticks after it. A
    /// chunk that is not ready when its turn comes is skipped: the pass that
    /// readies it reads its voxels as they stand. One nobody rewrote, whose
    /// light comes out as it was, is not sent at all.
    pub fn request_relight(&mut self, coords: &Vec2<i32>) {
        if self.relight_set.insert(coords.to_owned()) {
            self.relights.push_back(coords.to_owned());
        }
    }

    /// Chunks asked to be lit again that have not been handed to the
    /// lighting pass yet.
    pub fn pending_relights(&self) -> usize {
        self.relights.len()
    }

    /// Relights since the world started that found the chunk's light as it
    /// was, in a chunk nobody rewrote, and so sent nothing.
    pub fn silent_relights(&self) -> u64 {
        self.silent_relights
    }

    /// Have the fluid or active block at `voxel` asked when it next wants to
    /// run, as a write beside it would have: for the blocks a bulk rewrite
    /// ([`Self::rewrite_chunk`]) left standing against the hole it made.
    /// Drains with every other ticker consult, under the same budget.
    pub fn wake_voxel(&mut self, voxel: &Vec3<i32>) {
        self.queue_ticker_consult(voxel.to_owned(), false);
    }

    /// The flushed queue of one lane.
    pub(crate) fn lane_queue(&mut self, lane: UpdateLane) -> &mut VecDeque<VoxelUpdate> {
        match lane {
            UpdateLane::External => &mut self.updates,
            UpdateLane::Active => &mut self.active_updates,
        }
    }

    pub fn cancel_pending_updates_in_bounds(&mut self, min: &Vec3<i32>, max: &Vec3<i32>) -> usize {
        let is_inside = |voxel: &Vec3<i32>| {
            voxel.0 >= min.0
                && voxel.0 <= max.0
                && voxel.1 >= min.1
                && voxel.1 <= max.1
                && voxel.2 >= min.2
                && voxel.2 <= max.2
        };
        let previous_count = self.pending_updates_count();
        self.updates_staging.retain(|voxel, _| !is_inside(voxel));
        self.updates.retain(|(voxel, _)| !is_inside(voxel));
        self.active_updates_staging
            .retain(|voxel, _| !is_inside(voxel));
        self.active_updates.retain(|(voxel, _)| !is_inside(voxel));
        Self::retain_parked(&mut self.parked_updates, |(voxel, _, _)| !is_inside(voxel));
        previous_count - self.pending_updates_count()
    }

    /// Project pending raw values in the inclusive box from `min` to `max`.
    /// For scattered probes use [Self::pending_updates_matching].
    pub fn pending_updates_in_bounds(
        &self,
        min: &Vec3<i32>,
        max: &Vec3<i32>,
    ) -> HashMap<Vec3<i32>, u32> {
        self.pending_updates_matching(|voxel| {
            voxel.0 >= min.0
                && voxel.0 <= max.0
                && voxel.1 >= min.1
                && voxel.1 <= max.1
                && voxel.2 >= min.2
                && voxel.2 <= max.2
        })
    }

    /// Project pending raw values at a sparse set of positions. This is a
    /// read-only snapshot of the same queues as [Self::pending_updates_in_bounds].
    /// A staged external edit wins over a conflicting simulation update.
    /// The predicate may see a position more than once. Only matching
    /// positions are copied. Prefer one call for a batch of probes.
    ///
    /// ```
    /// use voxelize::{Chunks, Vec3, WorldConfig};
    /// let mut chunks = Chunks::new(&WorldConfig::new().build());
    /// let probes = [Vec3(3, 6, 9), Vec3(-9, 6, 3)];
    /// chunks.update_voxel(&probes[0], 0);
    /// let pending = chunks.pending_updates_matching(|p| probes.contains(p));
    /// assert_eq!(pending.get(&probes[0]), Some(&0));
    /// assert!(!pending.contains_key(&probes[1]));
    /// ```
    pub fn pending_updates_matching(
        &self,
        matches: impl Fn(&Vec3<i32>) -> bool,
    ) -> HashMap<Vec3<i32>, u32> {
        self.project_updates(self.parked_updates.values().flatten(), matches)
    }

    /// Preview competing writes immediately before the next updating pass.
    /// Use this to budget an atomic group of edits on **ready** footprints.
    /// All staged and queued writes count, even if some will be superseded
    /// or parked when popped. Already parked writes count only if their
    /// entire light footprint is ready for readmission. For persistence or
    /// queries on unloaded chunks use [`Self::pending_updates_matching`].
    ///
    /// Returns `None` rather than a partial map above `max_writes` across
    /// both lanes. Tests readiness once per parked column without visiting
    /// its individual edits while blocked. Does not flush or reorder either
    /// queue. A change in chunk readiness or new edits invalidate the result.
    pub fn update_reservations(&self, max_writes: usize) -> Option<UpdateReservations> {
        let external = self.updates.len() + self.updates_staging.len();
        let mut active = self.active_updates.len() + self.active_updates_staging.len();
        let mut count = external + active;
        if count > max_writes {
            return None;
        }
        let mut ready = Vec::new();
        for (coords, writes) in &self.parked_updates {
            if !self.is_update_footprint_ready(coords) {
                continue;
            }
            count += writes.len();
            if count > max_writes {
                return None;
            }
            ready.push(writes);
        }
        let parked = ready.into_iter().flatten();
        active += parked
            .clone()
            .filter(|(_, _, lane)| *lane == UpdateLane::Active)
            .count();
        Some(UpdateReservations {
            external: count - active,
            active,
            projected: self.project_updates(parked, |_| true),
        })
    }

    fn project_updates<'a>(
        &self,
        parked: impl Iterator<Item = &'a ParkedUpdate> + Clone,
        matches: impl Fn(&Vec3<i32>) -> bool,
    ) -> HashMap<Vec3<i32>, u32> {
        let mut pending = HashMap::new();
        // Simulation lane first so an external write to the same voxel is the
        // one reported, matching the precedence `flush_staged_updates` applies.
        // Parked writes precede their lane's queue for the same reason: a
        // later write to the voxel is what would have displaced them.
        for (voxel, value, lane) in parked.clone() {
            if *lane == UpdateLane::Active && matches(voxel) {
                pending.insert(voxel.clone(), *value);
            }
        }
        for (voxel, value) in &self.active_updates {
            if matches(voxel) {
                pending.insert(voxel.clone(), *value);
            }
        }
        for (voxel, value) in &self.active_updates_staging {
            if matches(voxel) {
                pending.insert(voxel.clone(), *value);
            }
        }
        for (voxel, value, lane) in parked {
            if *lane == UpdateLane::External && matches(voxel) {
                pending.insert(voxel.clone(), *value);
            }
        }
        for (voxel, value) in &self.updates {
            if matches(voxel) {
                pending.insert(voxel.clone(), *value);
            }
        }
        for (voxel, value) in &self.updates_staging {
            if matches(voxel) {
                pending.insert(voxel.clone(), *value);
            }
        }
        pending
    }

    /// Schedule `voxel` to become active at absolute tick `active_at`.
    ///
    /// Earliest-deadline upsert:
    /// - if the voxel is not queued, insert it
    /// - if already queued and `active_at` is **earlier** than the stored
    ///   deadline, reschedule to the earlier tick (stale later heap entries
    ///   are lazily discarded when popped -- see ChunkUpdatingSystem)
    /// - if already queued and `active_at` is later-or-equal, this is a no-op
    pub fn mark_voxel_active(&mut self, voxel: &Vec3<i32>, active_at: u64) {
        if let Some(&existing) = self.active_voxel_set.get(voxel) {
            if active_at >= existing {
                return;
            }
            // Earlier deadline wins. Leave the stale later heap entry; the
            // pop path only fires when the heap tick matches the set.
            self.active_voxel_set.insert(voxel.clone(), active_at);
            self.active_voxel_heap.push(Reverse(ActiveVoxel {
                tick: active_at,
                voxel: voxel.clone(),
            }));
            return;
        }
        self.active_voxel_set.insert(voxel.clone(), active_at);
        self.active_voxel_heap.push(Reverse(ActiveVoxel {
            tick: active_at,
            voxel: voxel.clone(),
        }));
    }

    /// Absolute tick currently scheduled for `voxel`, if any.
    pub fn active_voxel_deadline(&self, voxel: &Vec3<i32>) -> Option<u64> {
        self.active_voxel_set.get(voxel).copied()
    }

    /// Number of voxels currently scheduled to run their active updater.
    pub fn active_voxel_count(&self) -> usize {
        self.active_voxel_set.len()
    }

    /// Due voxels still to plan, carried from ticks that spent their
    /// planning budget before reaching them. Not in `active_voxel_count`:
    /// they are off the schedule, waiting to run.
    pub fn overdue_active_voxel_count(&self) -> usize {
        self.overdue_active_voxels.len()
    }

    /// Queue a due voxel to plan, unless it is already waiting to.
    pub(crate) fn queue_overdue_active_voxel(&mut self, voxel: Vec3<i32>) {
        if self.overdue_active_set.insert(voxel.clone()) {
            self.overdue_active_voxels.push_back(voxel);
        }
    }

    /// Hand a due wake to the game, once however often it comes due before
    /// the game takes it.
    pub(crate) fn hand_off_wake(&mut self, voxel: Vec3<i32>) {
        if self.handed_wake_set.insert(voxel.clone()) {
            self.handed_wakes.push(voxel);
        }
    }

    /// Every wake handed to the game since the last take, oldest first: the
    /// due voxels of blocks declared with `BlockBuilder::hand_off_wakes`.
    /// Each is what the voxel was when it came due; the game reads the world
    /// as it stands when it acts on one.
    pub fn take_handed_wakes(&mut self) -> Vec<Vec3<i32>> {
        self.handed_wake_set.clear();
        std::mem::take(&mut self.handed_wakes)
    }

    /// The oldest due voxel still to plan.
    pub(crate) fn pop_overdue_active_voxel(&mut self) -> Option<Vec3<i32>> {
        let voxel = self.overdue_active_voxels.pop_front()?;
        self.overdue_active_set.remove(&voxel);
        Some(voxel)
    }

    /// Queue `voxel`'s active ticker to be consulted after the writes that
    /// touched it have committed. A written voxel consults whatever it
    /// became; a neighbor, only a real block or a fluid. A voxel is queued
    /// once however many writes touch it, as written if any did.
    pub(crate) fn queue_ticker_consult(&mut self, voxel: Vec3<i32>, is_written: bool) {
        if let Some(written) = self.ticker_consult_written.get_mut(&voxel) {
            *written |= is_written;
            return;
        }
        self.ticker_consult_written
            .insert(voxel.clone(), is_written);
        self.ticker_consults.push_back(voxel);
    }

    /// The oldest queued consult, and whether it is for a written voxel.
    pub(crate) fn pop_ticker_consult(&mut self) -> Option<(Vec3<i32>, bool)> {
        let voxel = self.ticker_consults.pop_front()?;
        let is_written = match self.ticker_consult_written.remove(&voxel) {
            Some(is_written) => is_written,
            None => {
                error!(
                    "ticker consult for {:?} was queued without its kind; consulting it as a written voxel",
                    voxel
                );
                true
            }
        };
        Some((voxel, is_written))
    }

    /// Ticker consults still owed, carried from ticks that spent their
    /// consult budget before reaching them.
    pub fn pending_ticker_consults(&self) -> usize {
        self.ticker_consults.len()
    }

    /// Note the wake work still carried as `tick` ends. Once a backlog
    /// clears, returns for how many ticks it was carried and the most that
    /// waited at once.
    pub(crate) fn note_wake_backlog(&mut self, tick: u64) -> Option<(u64, usize)> {
        let carried = self.overdue_active_voxels.len() + self.ticker_consults.len();
        if carried == 0 {
            return self
                .wake_backlog
                .take()
                .map(|backlog| (tick.saturating_sub(backlog.since_tick), backlog.peak));
        }
        let backlog = self.wake_backlog.get_or_insert(CarriedBacklog {
            since_tick: tick,
            peak: 0,
        });
        backlog.peak = backlog.peak.max(carried);
        None
    }

    /// Note the external writes still queued as `tick` ends; `is_cut` when
    /// the tick's write budget, rather than its count, stopped the lane. A
    /// backlog starts on a cut tick and lasts until the lane empties; then
    /// this returns for how many ticks it was carried and the most that
    /// waited at once.
    pub(crate) fn note_write_backlog(&mut self, tick: u64, is_cut: bool) -> Option<(u64, usize)> {
        let waiting = self.updates.len();
        if waiting == 0 {
            return self
                .write_backlog
                .take()
                .map(|backlog| (tick.saturating_sub(backlog.since_tick), backlog.peak));
        }
        if is_cut || self.write_backlog.is_some() {
            let backlog = self.write_backlog.get_or_insert(CarriedBacklog {
                since_tick: tick,
                peak: 0,
            });
            backlog.peak = backlog.peak.max(waiting);
        }
        None
    }

    /// Number of voxel updates staged or queued but not yet committed, on
    /// both the external and the simulation lane.
    pub fn pending_updates_count(&self) -> usize {
        self.updates.len()
            + self.updates_staging.len()
            + self.active_updates.len()
            + self.active_updates_staging.len()
            + self.parked_updates_count()
    }

    /// Simulation-lane share of `pending_updates_count`.
    pub fn pending_active_updates_count(&self) -> usize {
        self.active_updates.len()
            + self.active_updates_staging.len()
            + self
                .parked_updates
                .values()
                .flatten()
                .filter(|(_, _, lane)| *lane == UpdateLane::Active)
                .count()
    }

    /// Writes waiting in `parked_updates` for a chunk footprint to load.
    pub fn parked_updates_count(&self) -> usize {
        self.parked_updates.values().map(Vec::len).sum()
    }

    /// Where the head of each lane is waiting. The updating pass pops the
    /// first `budget` entries per tick and hands back any whose chunk (or
    /// light footprint) is not ready, so a queue whose depth never falls has
    /// a reason at its head; this names it, per chunk, for the operator.
    pub fn pending_update_head_report(&self, limit: usize) -> Vec<PendingUpdateHeadEntry> {
        let mut groups: HashMap<(UpdateLane, bool, Vec2<i32>), usize> = HashMap::new();
        for (lane, queue) in [
            (UpdateLane::External, &self.updates),
            (UpdateLane::Active, &self.active_updates),
        ] {
            for (voxel, _) in queue.iter().take(limit) {
                let coords = ChunkUtils::map_voxel_to_chunk(
                    voxel.0,
                    voxel.1,
                    voxel.2,
                    self.config.chunk_size,
                );
                *groups.entry((lane, false, coords)).or_insert(0) += 1;
            }
        }
        for (coords, updates) in &self.parked_updates {
            for (_, _, lane) in updates {
                *groups.entry((*lane, true, coords.clone())).or_insert(0) += 1;
            }
        }

        let mut report: Vec<PendingUpdateHeadEntry> = groups
            .into_iter()
            .map(|((lane, is_parked, coords), count)| {
                let status = match self.raw(&coords) {
                    None => "unloaded".to_owned(),
                    Some(chunk) => format!("{:?}", chunk.status),
                };
                let unready_neighbors = self
                    .light_traversed_chunks(&coords)
                    .into_iter()
                    .filter(|n| !self.is_chunk_ready(n))
                    .count();
                PendingUpdateHeadEntry {
                    lane,
                    is_parked,
                    coords,
                    count,
                    status,
                    unready_neighbors,
                }
            })
            .collect();
        report.sort_by(|a, b| b.count.cmp(&a.count));
        report
    }

    /// Add a chunk to be saved. A world that does not save discards the request
    /// here, so the queue cannot accumulate work nothing will ever drain.
    pub fn add_chunk_to_save(&mut self, coords: &Vec2<i32>, prioritized: bool) {
        if !self.config.saving {
            return;
        }

        if self.to_save.iter().any(|pending| &pending.coords == coords) {
            return;
        }

        let pending = PendingChunkSave {
            coords: coords.to_owned(),
            attempts: 0,
        };

        if prioritized {
            self.to_save.push_front(pending);
        } else {
            self.to_save.push_back(pending);
        }
    }

    /// Add a chunk to be sent. One pending entry per chunk, but the entry's
    /// message type is an upgrade lattice, not first-writer-wins: a `Load`
    /// (full snapshot) subsumes an `Update` (incremental levels), so a queued
    /// `Update` is upgraded in place when a `Load` arrives — dropping the
    /// `Load` instead would deliver a partial message to a client that was
    /// promised a whole chunk.
    pub fn add_chunk_to_send(
        &mut self,
        coords: &Vec2<i32>,
        r#type: &MessageType,
        prioritized: bool,
    ) {
        if let Some(entry) = self.to_send.iter_mut().find(|(c, _)| c == coords) {
            if entry.1 == MessageType::Update && *r#type == MessageType::Load {
                entry.1 = MessageType::Load;
            }
            return;
        }
        if prioritized {
            self.to_send.push_front((coords.to_owned(), r#type.clone()));
        } else {
            self.to_send.push_back((coords.to_owned(), r#type.clone()));
        }
    }

    /// Add a listener to a chunk.
    pub fn add_listener(&mut self, coords: &Vec2<i32>, listener: &Vec2<i32>) {
        let mut listeners = self.listeners.remove(coords).unwrap_or_default();
        listeners.push(listener.to_owned());
        self.listeners.insert(coords.to_owned(), listeners);
    }

    fn get_chunk_file_path(&self, chunk_name: &str) -> PathBuf {
        if self.folder.is_none() {
            return PathBuf::new();
        }

        let mut path = self.folder.clone().unwrap();
        path.push(format!("{}.json", chunk_name));
        path
    }

    fn add_updated_level_at(&mut self, vx: i32, vy: i32, vz: i32) {
        self.voxel_affected_chunks(vx, vy, vz)
            .into_iter()
            .for_each(|coords| {
                if let Some(neighbor) = self.raw_mut(&coords) {
                    neighbor.add_updated_level(vy);
                }
            });
    }
}

impl VoxelAccess for Chunks {
    fn has_wide_blocks(&self) -> bool {
        !self.wide.is_empty()
    }

    fn wide_blocks_reaching(&self, vx: i32, vy: i32, vz: i32) -> &[WideBlock] {
        self.wide.reaching(vx, vy, vz)
    }

    fn wide_blocks_covering(&self, vx: i32, vy: i32, vz: i32) -> &[WideBlock] {
        self.wide.covering(vx, vy, vz)
    }

    fn waterlogging_rules(&self) -> Option<&WaterloggingRules> {
        self.waterlogging_rules.as_deref()
    }

    /// Get the raw voxel value at a voxel coordinate. If chunk not found, 0 is returned.
    fn get_raw_voxel(&self, vx: i32, vy: i32, vz: i32) -> u32 {
        if let Some(chunk) = self.raw_chunk_by_voxel(vx, vy, vz) {
            chunk.get_raw_voxel(vx, vy, vz)
        } else {
            0
        }
    }

    /// Set the raw voxel value at a voxel coordinate. Returns false couldn't set.
    fn set_raw_voxel(&mut self, vx: i32, vy: i32, vz: i32, id: u32) -> bool {
        if let Some(chunk) = self.raw_chunk_by_voxel_mut(vx, vy, vz) {
            chunk.set_raw_voxel(vx, vy, vz, id);
            chunk.write_epoch = chunk.write_epoch.wrapping_add(1);
            self.add_updated_level_at(vx, vy, vz);

            return true;
        }

        false
    }

    /// Get the raw light value at a voxel coordinate. If chunk not found, 0 is returned.
    fn get_raw_light(&self, vx: i32, vy: i32, vz: i32) -> u32 {
        if vy as usize >= self.config.max_height {
            return LightUtils::insert_sunlight(0, self.config.max_light_level);
        }

        if let Some(chunk) = self.raw_chunk_by_voxel(vx, vy, vz) {
            chunk.get_raw_light(vx, vy, vz)
        } else {
            0
        }
    }

    /// Set the raw light level at a voxel coordinate. Returns false couldn't set.
    fn set_raw_light(&mut self, vx: i32, vy: i32, vz: i32, level: u32) -> bool {
        if let Some(chunk) = self.raw_chunk_by_voxel_mut(vx, vy, vz) {
            let written = chunk.set_raw_light(vx, vy, vz, level);
            chunk.write_epoch = chunk.write_epoch.wrapping_add(1);
            // The borrow already cached this chunk, and the write marked
            // its levels (including both sides of a vertical seam). Only
            // a horizontal border can affect another chunk's mesh.
            if !written
                || vx == chunk.min.0
                || vx == chunk.max.0 - 1
                || vz == chunk.min.2
                || vz == chunk.max.2 - 1
            {
                self.add_updated_level_at(vx, vy, vz);
            }

            return true;
        }

        false
    }

    /// Get the sunlight level at a voxel position. Returns 0 if chunk does not exist.
    fn get_sunlight(&self, vx: i32, vy: i32, vz: i32) -> u32 {
        if vy >= self.config.max_height as i32 {
            return self.config.max_light_level;
        }

        if let Some(chunk) = self.raw_chunk_by_voxel(vx, vy, vz) {
            chunk.get_sunlight(vx, vy, vz)
        } else {
            return if vy < 0 {
                0
            } else {
                self.config.max_light_level
            };
        }
    }

    /// Get the max height at a voxel column. Returns 0 if column does not exist.
    fn get_max_height(&self, vx: i32, vz: i32) -> u32 {
        if let Some(chunk) = self.raw_chunk_by_voxel(vx, 0, vz) {
            chunk.get_max_height(vx, vz)
        } else {
            0
        }
    }

    /// Set the max height at a voxel column. Does nothing if column does not exist.
    fn set_max_height(&mut self, vx: i32, vz: i32, height: u32) -> bool {
        if let Some(chunk) = self.raw_chunk_by_voxel_mut(vx, 0, vz) {
            chunk.set_max_height(vx, vz, height);
            return true;
        }

        false
    }

    fn contains(&self, vx: i32, vy: i32, vz: i32) -> bool {
        self.raw_chunk_by_voxel(vx, vy, vz).is_some()
    }
}

#[cfg(test)]
mod pending_save_queue_tests {
    use super::*;

    #[test]
    fn temporary_states_are_opt_in_and_keep_placed_blocks_of_the_same_type() {
        let mut chunks = Chunks::default();
        let staged = BlockUtils::insert_stage(18, 1);
        let mut cells = [0, 18, staged, 19];
        assert!(!chunks.discard_temporary(&mut cells));
        chunks.set_discard_on_load(Some(|raw| {
            BlockUtils::extract_id(raw) == 18 && BlockUtils::extract_stage(raw) == 1
        }));
        assert!(chunks.discard_temporary(&mut cells));
        assert_eq!(cells, [0, 18, 0, 19]);
        assert!(!chunks.discard_temporary(&mut cells));
    }

    fn saving_chunks(label: &str) -> Chunks {
        let dir = std::env::temp_dir().join(format!(
            "voxelize-save-queue-{}-{}-{:?}",
            label,
            std::process::id(),
            std::thread::current().id()
        ));

        Chunks::new(
            &WorldConfig::new()
                .saving(true)
                .save_dir(dir.to_str().expect("utf-8 temp path"))
                .build(),
        )
    }

    fn put_chunk(chunks: &mut Chunks, coords: &Vec2<i32>, status: ChunkStatus) {
        let mut chunk = Chunk::new(
            "pending-save-test",
            coords.0,
            coords.1,
            &ChunkOptions {
                max_height: chunks.config.max_height,
                sub_chunks: chunks.config.sub_chunks,
                size: chunks.config.chunk_size,
            },
        );
        chunk.status = status;
        chunks.renew(chunk, ChunkRenewal::Full);
    }

    #[test]
    fn a_queued_update_send_upgrades_to_load_instead_of_shadowing_it() {
        let mut chunks = saving_chunks("send-dedupe");
        let coords = Vec2(1, 2);

        chunks.add_chunk_to_send(&coords, &MessageType::Update, false);
        chunks.add_chunk_to_send(&coords, &MessageType::Load, false);

        assert_eq!(chunks.to_send.len(), 1, "one pending entry per chunk");
        assert_eq!(
            chunks.to_send[0].1,
            MessageType::Load,
            "a Load send must not be swallowed by a queued Update: the \
             client was promised a whole chunk and would get partial levels"
        );

        // The reverse never downgrades.
        let other = Vec2(3, 4);
        chunks.add_chunk_to_send(&other, &MessageType::Load, false);
        chunks.add_chunk_to_send(&other, &MessageType::Update, false);
        assert_eq!(chunks.to_send[1].1, MessageType::Load);
    }

    #[test]
    fn a_save_queued_before_the_chunk_is_ready_is_kept_and_retried() {
        let mut chunks = saving_chunks("retry");
        let coords = Vec2(3, 7);
        let max_retries = 4;

        put_chunk(&mut chunks, &coords, ChunkStatus::Meshing);
        chunks.add_chunk_to_save(&coords, false);

        assert!(chunks.take_pending_saves(8, max_retries).is_empty());
        assert_eq!(
            chunks.to_save.len(),
            1,
            "a chunk that is not readable yet must stay queued, not be discarded"
        );

        put_chunk(&mut chunks, &coords, ChunkStatus::Ready);

        let prepared = chunks.take_pending_saves(8, max_retries);
        assert_eq!(prepared.len(), 1);
        assert_eq!(prepared[0].coords, coords);
        assert!(chunks.to_save.is_empty());
    }

    #[test]
    fn a_save_leaves_the_queue_only_once_the_retry_budget_is_spent() {
        let mut chunks = saving_chunks("budget");
        let coords = Vec2(-2, 5);
        let max_retries = 3;

        put_chunk(&mut chunks, &coords, ChunkStatus::Generating(0));
        chunks.add_chunk_to_save(&coords, false);

        for tick in 1..max_retries {
            assert!(chunks.take_pending_saves(8, max_retries).is_empty());
            assert_eq!(
                chunks.to_save.len(),
                1,
                "the entry must survive tick {tick} of {max_retries}"
            );
        }

        assert!(chunks.take_pending_saves(8, max_retries).is_empty());
        assert!(
            chunks.to_save.is_empty(),
            "the entry is dropped once the budget is spent, and only then"
        );
    }

    #[test]
    fn an_unreadable_chunk_does_not_hold_up_the_chunks_behind_it() {
        let mut chunks = saving_chunks("head-of-line");
        let stuck = Vec2(0, 0);
        let ready = Vec2(1, 0);

        put_chunk(&mut chunks, &stuck, ChunkStatus::Meshing);
        put_chunk(&mut chunks, &ready, ChunkStatus::Ready);
        chunks.add_chunk_to_save(&stuck, false);
        chunks.add_chunk_to_save(&ready, false);

        let prepared = chunks.take_pending_saves(8, 8);

        assert_eq!(prepared.len(), 1);
        assert_eq!(prepared[0].coords, ready);
        assert_eq!(
            chunks.to_save.len(),
            1,
            "the unreadable chunk is still waiting its turn"
        );
    }

    #[test]
    fn no_more_than_the_per_tick_cap_is_prepared() {
        let mut chunks = saving_chunks("cap");

        for x in 0..5 {
            let coords = Vec2(x, 0);
            put_chunk(&mut chunks, &coords, ChunkStatus::Ready);
            chunks.add_chunk_to_save(&coords, false);
        }

        assert_eq!(chunks.take_pending_saves(2, 8).len(), 2);
        assert_eq!(chunks.to_save.len(), 3);
    }

    #[test]
    fn a_world_that_does_not_save_never_queues_chunks() {
        let mut chunks = Chunks::new(&WorldConfig::new().build());
        let coords = Vec2(4, 4);

        put_chunk(&mut chunks, &coords, ChunkStatus::Ready);
        chunks.add_chunk_to_save(&coords, true);

        assert!(
            chunks.to_save.is_empty(),
            "a queue nothing drains must never be filled"
        );
    }
}

#[cfg(test)]
mod pending_update_projection_tests {
    use super::*;
    use crate::WorldConfig;

    fn empty_chunks() -> Chunks {
        Chunks::new(&WorldConfig::new().build())
    }

    #[test]
    fn cancel_pending_updates_in_bounds_removes_queued_and_staged_work() {
        let mut chunks = empty_chunks();
        chunks.update_voxel(&Vec3(1, 1, 1), 2);
        chunks.update_voxel(&Vec3(10, 1, 1), 2);
        chunks.flush_staged_updates();
        chunks.update_voxel(&Vec3(2, 2, 2), 3);
        chunks.update_voxel(&Vec3(11, 2, 2), 3);

        let removed = chunks.cancel_pending_updates_in_bounds(&Vec3(0, 0, 0), &Vec3(5, 5, 5));

        assert_eq!(removed, 2);
        assert_eq!(chunks.pending_updates_count(), 2);
        assert_eq!(chunks.updates.front(), Some(&(Vec3(10, 1, 1), 2)));
        assert_eq!(chunks.updates_staging.get(&Vec3(11, 2, 2)), Some(&3));
    }

    #[test]
    fn pending_updates_in_bounds_reports_the_latest_projected_values() {
        let mut chunks = empty_chunks();
        chunks.update_voxel(&Vec3(1, 1, 1), 2);
        chunks.update_voxel(&Vec3(10, 1, 1), 2);
        chunks.flush_staged_updates();
        chunks.update_voxel(&Vec3(1, 1, 1), 0);
        chunks.update_voxel(&Vec3(2, 2, 2), 3);

        let pending = chunks.pending_updates_in_bounds(&Vec3(0, 0, 0), &Vec3(5, 5, 5));

        assert_eq!(pending.len(), 2);
        assert_eq!(pending.get(&Vec3(1, 1, 1)), Some(&0));
        assert_eq!(pending.get(&Vec3(2, 2, 2)), Some(&3));
    }
}

#[cfg(test)]
mod update_lane_tests {
    use super::*;
    use crate::WorldConfig;

    fn empty_chunks() -> Chunks {
        Chunks::new(&WorldConfig::new().build())
    }

    #[test]
    fn simulation_writes_flush_onto_their_own_lane() {
        let mut chunks = empty_chunks();
        chunks.update_voxel(&Vec3(1, 1, 1), 2);
        chunks.update_active_voxel(&Vec3(5, 1, 1), 7);
        chunks.update_active_voxel(&Vec3(5, 0, 1), 7);
        chunks.flush_staged_updates();

        assert_eq!(chunks.updates.len(), 1);
        assert_eq!(chunks.active_updates.len(), 2);
        // Bottom-up like the external lane, so a cut batch never commits a
        // dependent half before its support.
        assert_eq!(chunks.active_updates.front(), Some(&(Vec3(5, 0, 1), 7)));
        assert_eq!(chunks.pending_updates_count(), 3);
        assert_eq!(chunks.pending_active_updates_count(), 2);
    }

    #[test]
    fn an_external_write_supersedes_queued_simulation_writes_to_the_same_voxel() {
        let mut chunks = empty_chunks();
        chunks.update_active_voxel(&Vec3(1, 1, 1), 7);
        chunks.flush_staged_updates();
        chunks.update_active_voxel(&Vec3(2, 1, 1), 7);
        chunks.update_voxel(&Vec3(1, 1, 1), 3);
        chunks.update_voxel(&Vec3(2, 1, 1), 3);
        chunks.flush_staged_updates();

        assert!(chunks.active_updates.is_empty());
        assert_eq!(chunks.updates.len(), 2);
        let pending = chunks.pending_updates_in_bounds(&Vec3(0, 0, 0), &Vec3(5, 5, 5));
        assert_eq!(pending.get(&Vec3(1, 1, 1)), Some(&3));
        assert_eq!(pending.get(&Vec3(2, 1, 1)), Some(&3));
    }

    #[test]
    fn a_newer_simulation_write_replaces_its_own_queued_predecessor_only() {
        let mut chunks = empty_chunks();
        chunks.update_voxel(&Vec3(1, 1, 1), 3);
        chunks.update_active_voxel(&Vec3(1, 1, 1), 7);
        chunks.flush_staged_updates();
        chunks.update_active_voxel(&Vec3(1, 1, 1), 8);
        chunks.flush_staged_updates();

        assert_eq!(chunks.updates.front(), Some(&(Vec3(1, 1, 1), 3)));
        assert_eq!(chunks.active_updates.len(), 1);
        assert_eq!(chunks.active_updates.front(), Some(&(Vec3(1, 1, 1), 8)));
        // The external word is the one reported: it commits last.
        let pending = chunks.pending_updates_in_bounds(&Vec3(0, 0, 0), &Vec3(5, 5, 5));
        assert_eq!(pending.get(&Vec3(1, 1, 1)), Some(&3));
    }

    #[test]
    fn cancelling_a_region_clears_both_lanes() {
        let mut chunks = empty_chunks();
        chunks.update_active_voxel(&Vec3(1, 1, 1), 7);
        chunks.update_active_voxel(&Vec3(10, 1, 1), 7);
        chunks.flush_staged_updates();
        chunks.update_active_voxel(&Vec3(2, 2, 2), 7);
        chunks.update_voxel(&Vec3(3, 3, 3), 3);

        let removed = chunks.cancel_pending_updates_in_bounds(&Vec3(0, 0, 0), &Vec3(5, 5, 5));

        assert_eq!(removed, 3);
        assert_eq!(chunks.pending_updates_count(), 1);
        assert_eq!(chunks.active_updates.front(), Some(&(Vec3(10, 1, 1), 7)));
    }

    fn insert_ready_chunk(chunks: &mut Chunks, cx: i32, cz: i32) {
        let config = chunks.config.clone();
        let mut chunk = crate::Chunk::new(
            "test",
            cx,
            cz,
            &crate::ChunkOptions {
                size: config.chunk_size,
                max_height: config.max_height,
                sub_chunks: config.sub_chunks,
            },
        );
        chunk.status = ChunkStatus::Ready;
        chunks.map.insert(Vec2(cx, cz), chunk);
    }

    #[test]
    fn light_writes_mark_every_mesh_that_samples_the_cell() {
        for size in [1, 2, 3, 16] {
            let mut chunks = Chunks::new(
                &WorldConfig::new()
                    .chunk_size(size)
                    .max_height(16)
                    .sub_chunks(2)
                    .build(),
            );
            for cx in -2..=0 {
                for cz in -2..=0 {
                    insert_ready_chunk(&mut chunks, cx, cz);
                }
            }
            let size = size as i32;
            for x in -size..0 {
                for z in -size..0 {
                    chunks.clear_cache();
                    for chunk in chunks.map.values_mut() {
                        chunk.updated_levels.clear();
                    }
                    // On the vertical seam both levels read the cell,
                    // including in every affected horizontal neighbour.
                    let expected = chunks.voxel_affected_chunks(x, 8, z);
                    let epoch = chunks.raw(&Vec2(-1, -1)).unwrap().write_epoch;
                    assert!(chunks.set_raw_light(x, 8, z, 1));
                    assert_eq!(chunks.raw(&Vec2(-1, -1)).unwrap().write_epoch, epoch + 1);
                    for (coords, chunk) in &chunks.map {
                        let touched = expected.contains(coords);
                        assert_eq!(chunks.cache.contains(coords), touched);
                        assert_eq!(chunk.updated_levels.contains(&0), touched);
                        assert_eq!(chunk.updated_levels.contains(&1), touched);
                    }
                }
            }
        }
    }

    #[test]
    fn only_readmittable_parked_writes_reserve_the_next_pass() {
        let mut chunks = empty_chunks();
        let a = Vec3(1, 1, 1);
        let b = Vec3(2, 1, 1);
        chunks.park_updates(
            Vec2(0, 0),
            vec![
                (a.clone(), 1, UpdateLane::External),
                (b.clone(), 2, UpdateLane::Active),
            ],
        );
        chunks.update_active_voxel(&a, 3);
        chunks.flush_staged_updates();
        chunks.update_voxel(&b, 4);
        insert_ready_chunk(&mut chunks, 0, 0);

        // The centre is loaded, but its light would still spill into a hole.
        assert!(chunks.update_reservations(1).is_none());
        let preview = chunks.update_reservations(2).unwrap();
        assert_eq!((preview.active, preview.external), (1, 1));
        assert_eq!((preview.projected[&a], preview.projected[&b]), (3, 4));
        assert_eq!(chunks.pending_updates_count(), 4);

        for coord in chunks.light_traversed_chunks(&Vec2(0, 0)) {
            insert_ready_chunk(&mut chunks, coord.0, coord.1);
        }
        assert!(chunks.update_reservations(3).is_none());
        let preview = chunks.update_reservations(4).unwrap();
        assert_eq!((preview.active, preview.external), (2, 2));
        assert_eq!(preview.projected, chunks.pending_updates_matching(|_| true));
        assert_eq!((preview.projected[&a], preview.projected[&b]), (1, 4));
        assert_eq!(chunks.parked_updates_count(), 2);
        chunks.flush_staged_updates();
        assert_eq!(chunks.readmit_parked_updates(), 1);
        let admitted = chunks.update_reservations(3).unwrap();
        assert_eq!(admitted.projected, preview.projected);
        assert_eq!((admitted.active, admitted.external), (1, 2));
    }

    #[test]
    fn parked_writes_stay_counted_and_return_in_order_once_the_footprint_is_ready() {
        let mut chunks = empty_chunks();
        let parked = vec![
            (Vec3(1, 0, 1), 2, UpdateLane::External),
            (Vec3(1, 1, 1), 3, UpdateLane::External),
            (Vec3(2, 0, 1), 7, UpdateLane::Active),
        ];
        chunks.park_updates(Vec2(0, 0), parked);
        chunks.update_voxel(&Vec3(40, 1, 1), 5);
        chunks.flush_staged_updates();

        // Nothing in the lanes for chunk (0,0), so its writes cannot occupy
        // a tick's budget; they are still pending and still visible.
        assert_eq!(chunks.updates.len(), 1);
        assert_eq!(chunks.pending_updates_count(), 4);
        assert_eq!(chunks.pending_active_updates_count(), 1);
        assert_eq!(chunks.parked_updates_count(), 3);
        assert_eq!(chunks.readmit_parked_updates(), 0);
        let report = chunks.pending_update_head_report(100);
        let parked_entry = report
            .iter()
            .find(|entry| entry.is_parked && entry.lane == UpdateLane::External)
            .expect("parked external writes are reported");
        assert_eq!(parked_entry.count, 2);
        assert_eq!(parked_entry.status, "unloaded");

        // A newer external write to a parked voxel supersedes it, on either
        // lane, exactly as it would a queued one.
        chunks.update_voxel(&Vec3(2, 0, 1), 9);
        chunks.flush_staged_updates();
        assert_eq!(chunks.parked_updates_count(), 2);

        let extended =
            (chunks.config.max_light_level as f32 / chunks.config.chunk_size as f32).ceil() as i32;
        for cx in -extended..=extended {
            for cz in -extended..=extended {
                insert_ready_chunk(&mut chunks, cx, cz);
            }
        }
        assert!(chunks.is_update_footprint_ready(&Vec2(0, 0)));
        assert_eq!(chunks.readmit_parked_updates(), 2);
        assert_eq!(chunks.parked_updates_count(), 0);
        // Ahead of the write that was already queued, in their original order.
        let queued: Vec<_> = chunks.updates.iter().cloned().collect();
        assert_eq!(
            queued,
            vec![
                (Vec3(1, 0, 1), 2),
                (Vec3(1, 1, 1), 3),
                (Vec3(40, 1, 1), 5),
                (Vec3(2, 0, 1), 9)
            ]
        );
    }

    #[test]
    fn sparse_projection_matches_individual_probes_without_consuming_writes() {
        let mut chunks = empty_chunks();
        let probes = [Vec3(1, 1, 1), Vec3(9, 1, 1), Vec3(12, 2, 2), Vec3(2, 1, 3)];
        chunks.park_updates(
            Vec2(0, 0),
            vec![
                (probes[0].clone(), 2, UpdateLane::Active),
                (probes[1].clone(), 3, UpdateLane::External),
            ],
        );
        chunks.update_voxel(&probes[0], 7);
        chunks.update_active_voxel(&probes[1], 6);
        chunks.update_voxel(&Vec3(4, 1, 2), 5);
        chunks.flush_staged_updates();
        chunks.update_voxel(&probes[0], 0);
        chunks.update_active_voxel(&probes[2], 8);
        let count = chunks.pending_updates_count();
        let sparse = chunks.pending_updates_matching(|p| probes.contains(p));
        assert_eq!(sparse.len(), 3);
        assert_eq!(sparse.get(&probes[0]), Some(&0));
        assert_eq!(sparse.get(&probes[1]), Some(&3));
        for p in &probes {
            assert_eq!(sparse.get(p), chunks.pending_updates_in_bounds(p, p).get(p));
        }
        assert_eq!(chunks.pending_updates_count(), count);
    }

    #[test]
    fn sparse_batch_visits_a_long_queue_once() {
        let mut chunks = empty_chunks();
        for x in 0..4_096 {
            chunks.update_voxel(&Vec3(x, 1, 1), 7);
        }
        let probes: HashSet<_> = (0..64).map(|i| Vec3(i * 64, 1, 1)).collect();
        let calls = std::cell::Cell::new(0usize);
        let hits = chunks.pending_updates_matching(|p| {
            calls.set(calls.get() + 1);
            probes.contains(p)
        });
        assert_eq!(calls.get(), 4_096);
        assert_eq!(hits.len(), probes.len());
    }

    #[test]
    fn cancelling_a_region_clears_parked_writes_too() {
        let mut chunks = empty_chunks();
        chunks.park_updates(
            Vec2(0, 0),
            vec![
                (Vec3(1, 1, 1), 2, UpdateLane::External),
                (Vec3(9, 1, 1), 2, UpdateLane::External),
            ],
        );

        let removed = chunks.cancel_pending_updates_in_bounds(&Vec3(0, 0, 0), &Vec3(5, 5, 5));

        assert_eq!(removed, 1);
        assert_eq!(chunks.parked_updates_count(), 1);
        let pending = chunks.pending_updates_in_bounds(&Vec3(0, 0, 0), &Vec3(20, 5, 5));
        assert_eq!(pending.get(&Vec3(9, 1, 1)), Some(&2));
        assert_eq!(pending.get(&Vec3(1, 1, 1)), None);
    }
}

#[cfg(test)]
mod active_voxel_upsert_tests {
    use super::*;
    use crate::WorldConfig;

    fn empty_chunks() -> Chunks {
        Chunks::new(&WorldConfig::new().build())
    }

    #[test]
    fn mark_voxel_active_earlier_deadline_wins() {
        let mut chunks = empty_chunks();
        let voxel = Vec3(1, 2, 3);
        chunks.mark_voxel_active(&voxel, 100);
        assert_eq!(chunks.active_voxel_deadline(&voxel), Some(100));

        chunks.mark_voxel_active(&voxel, 10);
        assert_eq!(chunks.active_voxel_deadline(&voxel), Some(10));

        // Later-or-equal is a no-op.
        chunks.mark_voxel_active(&voxel, 10);
        assert_eq!(chunks.active_voxel_deadline(&voxel), Some(10));
        chunks.mark_voxel_active(&voxel, 50);
        assert_eq!(chunks.active_voxel_deadline(&voxel), Some(10));
    }

    #[test]
    fn mark_voxel_active_lazy_discards_stale_later_heap_entry() {
        let mut chunks = empty_chunks();
        let voxel = Vec3(4, 5, 6);
        chunks.mark_voxel_active(&voxel, 100);
        chunks.mark_voxel_active(&voxel, 10);

        // Simulate the ChunkUpdatingSystem pop loop at tick 10.
        let current_tick = 10u64;
        let mut due = Vec::new();
        while let Some(Reverse(active)) = chunks.active_voxel_heap.peek() {
            if active.tick > current_tick {
                break;
            }
            let Reverse(active) = chunks.active_voxel_heap.pop().unwrap();
            match chunks.active_voxel_set.get(&active.voxel).copied() {
                Some(scheduled) if scheduled == active.tick => {
                    chunks.active_voxel_set.remove(&active.voxel);
                    due.push(active.voxel);
                }
                _ => {}
            }
        }
        assert_eq!(due, vec![voxel.clone()]);
        assert!(chunks.active_voxel_deadline(&voxel).is_none());

        // Stale T+100 entry must not fire later.
        let current_tick = 100u64;
        let mut due2 = Vec::new();
        while let Some(Reverse(active)) = chunks.active_voxel_heap.peek() {
            if active.tick > current_tick {
                break;
            }
            let Reverse(active) = chunks.active_voxel_heap.pop().unwrap();
            match chunks.active_voxel_set.get(&active.voxel).copied() {
                Some(scheduled) if scheduled == active.tick => {
                    chunks.active_voxel_set.remove(&active.voxel);
                    due2.push(active.voxel);
                }
                _ => {}
            }
        }
        assert!(due2.is_empty());
    }
}
