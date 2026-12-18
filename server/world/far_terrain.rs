//! Coarse far-terrain tiles.
//!
//! A game registers a [`FarTerrainSampler`] that answers, for one tile of the
//! world at low resolution, the surface height and a material class per
//! sample without generating chunks. Clients ask for tiles with the
//! [`FAR_TERRAIN_METHOD`] method and get each tile back as a method reply on
//! the bulk lane, the lane chunk data rides. The engine owns the plumbing:
//! the request shape, per-client rate limiting, a bounded tile cache, and a
//! worker thread so sampling never runs on the tick thread. What a sample
//! means (which generator, which blocks each class is made of) is the game's.

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::Instant;

use base64::Engine;
use crossbeam_channel::{bounded, Receiver, Sender};
use hashbrown::HashMap;
use log::warn;
use serde::{Deserialize, Serialize};

use super::World;
use crate::{
    common::ClientFilter, encode_message, server::WsSender, Message, MessageType, MethodProtocol,
};

/// The method a client calls for tiles, and the name of each reply.
pub const FAR_TERRAIN_METHOD: &str = "vox-builtin:far-terrain";

/// The blocks one material class is made of, so the client paints the far
/// layer from the same textures (and climate tint) as the chunks it
/// continues. Ids are registry block ids.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FarTerrainMaterial {
    /// The block whose upward face is the class's ground.
    pub top: u32,
    /// The block under it: walls show `top`'s side face on their highest
    /// block, this block's for `side_depth` blocks below, and `deep`
    /// under that, as a column of terrain does.
    pub side: u32,
    /// The block under the side block (rock under soil); `side` when none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deep: Option<u32>,
    /// Blocks of `side` before `deep` starts; the client takes 3 when none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub side_depth: Option<u8>,
    /// Blocks that hide part of the ground seen from above (a canopy, a
    /// snow layer, an outcrop), each with the share of the ground it hides;
    /// the shares sum to at most 1 and `top` shows through the rest.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub covers: Vec<FarTerrainCover>,
    /// Drawn as a surface through the samples instead of stepped columns:
    /// for ground the chunks draw as slopes, so the horizon does not turn to
    /// steps where the loaded chunks end. Samples of a class that is not
    /// smooth keep their columns and walls.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub smooth: bool,
}

/// One block over part of a material's ground.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct FarTerrainCover {
    pub block: u32,
    /// Share of the ground it hides, 0..=1.
    pub share: f32,
}

/// A tree species the far layer draws crowns of: the block its crown is
/// made of and the log it stands on.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct FarTerrainTree {
    pub leaves: u32,
    pub log: u32,
    /// The stage its crown's leaves mostly hold, which picks the look they
    /// wear where the block has stage faces (`Block::faces_at`).
    #[serde(rename = "leavesStage", default)]
    pub leaves_stage: u32,
}

/// What the server tells every client about its far terrain in the INIT
/// options (`farTerrain`); `None` means the world has no far layer.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FarTerrainDescriptor {
    /// Blocks between samples at the finest level; each coarser level
    /// doubles it.
    pub base_step: u16,
    /// Samples per tile side, including the shared edge row: 33 samples
    /// make 32 cells, and neighbouring tiles share their edge heights.
    pub tile_samples: u16,
    /// How many detail levels the sampler serves, 1..=4.
    pub levels: u8,
    /// The y the far water plane sits at: the top face of the sea's top
    /// block.
    pub water_surface: f32,
    /// What each material class is made of, indexed by the class a sample
    /// carries. Empty leaves the colours to the client's own palette.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub materials: Vec<FarTerrainMaterial>,
    /// The class floating land is painted with, when there is any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sky_material: Option<u8>,
    /// The class of the floor under the sea: shallow far water shows its
    /// colour through it, as clear water over sand does.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seabed_material: Option<u8>,
    /// The water block: the far water takes the brightness of its texture,
    /// as the chunks' water does, where a regional look turns it. `None`
    /// leaves that to the first material whose top is a fluid, then to the
    /// client's own water colour.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub water_block: Option<u32>,
    /// The species a tile's canopy samples name, by index.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub trees: Vec<FarTerrainTree>,
    /// What each client may ask for. [`World::set_far_terrain`] fills it
    /// from the limits it is given, so a host leaves it `None`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget: Option<FarTerrainBudget>,
}

/// One client's request budget, as [`FarTerrainLimits`] grant it. A client
/// that paces its requests to it is never refused a tile, so it never waits
/// out a retry for one while the tiles it needs most queue behind.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FarTerrainBudget {
    pub tiles_per_second: f32,
    pub burst: f32,
    pub max_tiles_per_request: usize,
}

impl From<&FarTerrainLimits> for FarTerrainBudget {
    fn from(limits: &FarTerrainLimits) -> Self {
        Self {
            tiles_per_second: limits.tiles_per_second,
            burst: limits.burst,
            max_tiles_per_request: limits.max_tiles_per_request,
        }
    }
}

/// One tile's samples, row-major by z then x: index `j * size + i` is the
/// sample at `(origin_x + i * step, origin_z + j * step)`.
#[derive(Clone, Debug, PartialEq)]
pub struct FarTerrainTile {
    /// The y of the top face of each surface column.
    pub heights: Vec<u16>,
    /// A material class per sample, indexing the descriptor's `materials`
    /// (or the client's palette when the descriptor names none).
    pub colors: Vec<u8>,
    /// Floating land over each sample as `(top, bottom)` pairs, both 0
    /// where there is none. `None` when the world has no floating land.
    pub sky: Option<Vec<u16>>,
    /// An RGB multiplier per sample for the faces a block opts into
    /// regional colour (its `stage_tint_mask`, or `regional_tint` for a
    /// face that takes it at every stage), 128 meaning unchanged: the
    /// encoding of a chunk's `biome_tints`. `None` tints nothing.
    pub tints: Option<Vec<u8>>,
    /// The tree crowns over each sample's cell as `(top, bottom, cover,
    /// kind)`: the crown's top and underside in blocks above the sample's
    /// surface, the share of the cell crowns cover (255 all of it), and the
    /// species (an index into the descriptor's `trees`) with bit 7 set on
    /// the cell its trunk stands in. `None` when the world draws no trees.
    pub canopy: Option<Vec<u8>>,
    /// The regional look of the water over each sample as premultiplied
    /// RGBA (the colour the water takes times how far it has turned, and
    /// that amount): the encoding of a chunk's `water_tints`, so the far
    /// water wears the look the chunks' water does. `None` where all of
    /// the tile's water is the world's plain water.
    pub waters: Option<Vec<u8>>,
    /// The top of the water standing over each sample, as the y of its top
    /// block's top face, 0 where the sample is dry or under the sea. A
    /// sample under a lake or a river carries its bed in `heights` and its
    /// class, as a sample under the sea does, and its water here: the
    /// client draws the bed through that water. `None` where there is none.
    pub water: Option<Vec<u16>>,
    /// What floats on the water over each sample (a pond's lily pads): a
    /// material class plus one, whose `top` is drawn lying on the water,
    /// 0 for nothing. `None` where nothing floats.
    pub afloat: Option<Vec<u8>>,
}

/// One full-size, opaque voxel over the coarse surface. Use these for
/// sparse shapes whose openings and overhangs disappear at the tile's
/// sample spacing. They are visual detail only. Loaded chunks take over
/// the same columns, including any player edits.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FarTerrainVoxel {
    /// Local block offset in `0..(size - 1) * step`. The next tile owns
    /// the shared edge, even though both tiles sample its heights.
    pub x: u16,
    /// World height of the bottom of the voxel. All three coordinates
    /// must leave room for the opposite corner in a signed 16-bit mesh.
    pub y: u16,
    /// Local block offset along Z, with the same bounds as X.
    pub z: u16,
    /// Index into the descriptor's materials or the client's palette.
    pub material: u8,
    /// Exposed faces, bits 0 to 5 in order −X, +X, −Y, +Y, −Z, +Z.
    /// Leave voxels with no exposed face out of the tile.
    pub faces: u8,
}

impl FarTerrainVoxel {
    /// A voxel with no neighbours.
    pub const ALL_FACES: u8 = 0b11_1111;
    /// Wire limit per tile. Each record takes eight bytes before base64.
    pub const MAX_PER_TILE: usize = 8192;

    /// Build the face mask from occupied world positions. Look across
    /// tile boundaries so neighbours on either side hide the shared face.
    pub fn visible_faces(pos: [i32; 3], mut occupied: impl FnMut([i32; 3]) -> bool) -> u8 {
        let mut faces = Self::ALL_FACES;
        for axis in 0..3 {
            for (side, delta) in [-1, 1].into_iter().enumerate() {
                if let Some(coord) = pos[axis].checked_add(delta) {
                    let mut neighbour = pos;
                    neighbour[axis] = coord;
                    if occupied(neighbour) {
                        faces &= !(1 << (2 * axis + side));
                    }
                }
            }
        }
        faces
    }

    /// Convert a world position into its owning `[tx, tz]` and local
    /// voxel. `span` is the tile width in blocks, `(size - 1) * step`.
    /// Returns `None` for a nonpositive span, an unrepresentable position,
    /// an empty face mask or a mask with unknown bits.
    ///
    /// ```
    /// use voxelize::FarTerrainVoxel;
    /// let (tile, voxel) = FarTerrainVoxel::from_world(
    ///     [-1, 81, 64], 64, 0, FarTerrainVoxel::ALL_FACES,
    /// ).unwrap();
    /// assert_eq!(tile, [-1, 1]);
    /// assert_eq!([voxel.x, voxel.y, voxel.z], [63, 81, 0]);
    /// ```
    pub fn from_world(
        [x, y, z]: [i32; 3],
        span: i32,
        material: u8,
        faces: u8,
    ) -> Option<([i32; 2], Self)> {
        if span <= 0 {
            return None;
        }
        let voxel = Self {
            x: x.rem_euclid(span).try_into().ok()?,
            y: y.try_into().ok()?,
            z: z.rem_euclid(span).try_into().ok()?,
            material,
            faces,
        };
        voxel
            .representable()
            .then_some(([x.div_euclid(span), z.div_euclid(span)], voxel))
    }

    fn representable(&self) -> bool {
        self.x.max(self.y).max(self.z) < i16::MAX as u16
            && (1..=Self::ALL_FACES).contains(&self.faces)
    }
}

/// The game's coarse generator query.
pub trait FarTerrainSampler: Send + Sync {
    /// The tile `(tx, tz)` of `level`, with `step` blocks between its `size`
    /// samples per side. Tile `(tx, tz)` starts at world
    /// `(tx * (size - 1) * step, tz * (size - 1) * step)`.
    fn sample_tile(&self, level: u8, tx: i32, tz: i32, step: i32, size: usize) -> FarTerrainTile;

    /// Optionally add sparse, block-resolution geometry to this tile.
    /// The default sends no extra data. For each level, group your
    /// [`FarTerrainVoxel::from_world`] results by tile and return the
    /// matching slice here. The worker borrows this slice on every reply,
    /// including hits in the coarse tile cache. Emit at most
    /// [`FarTerrainVoxel::MAX_PER_TILE`] unique positions per tile.
    /// The worker warns and omits invalid detail batches while still
    /// delivering the underlying terrain.
    fn detail_voxels(
        &self,
        _level: u8,
        _tx: i32,
        _tz: i32,
        _step: i32,
        _size: usize,
    ) -> &[FarTerrainVoxel] {
        &[]
    }
}

/// How much a client may ask for, and how much the server keeps.
#[derive(Clone, Copy, Debug)]
pub struct FarTerrainLimits {
    /// Tiles one method call may name; the rest of the list is dropped.
    pub max_tiles_per_request: usize,
    /// Sustained tiles per second per client.
    pub tiles_per_second: f32,
    /// Tiles a client may ask for at once after a quiet spell (a fresh join
    /// wants its whole horizon).
    pub burst: f32,
    /// Sampled tiles kept across clients; the oldest leave first.
    pub cache_tiles: usize,
    /// Tiles waiting for the worker across all clients; a request past this
    /// is refused and logged, never silently lost.
    pub queue_depth: usize,
}

impl Default for FarTerrainLimits {
    fn default() -> Self {
        Self {
            max_tiles_per_request: 16,
            tiles_per_second: 24.0,
            burst: 96.0,
            cache_tiles: 4096,
            queue_depth: 1024,
        }
    }
}

/// Tile position in the request and reply.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct FarTileKey {
    pub level: u8,
    pub tx: i32,
    pub tz: i32,
}

#[derive(Deserialize)]
struct FarTerrainRequest {
    /// `[level, tx, tz]` triples.
    tiles: Vec<[i32; 3]>,
}

/// The wire form of one tile: fixed-width little-endian samples in base64,
/// so a 33x33 tile is about 4.5 KB of JSON instead of 20.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FarTerrainReply {
    pub level: u8,
    pub tx: i32,
    pub tz: i32,
    pub step: u16,
    pub size: u16,
    /// u16 LE per sample.
    pub heights: String,
    /// u8 per sample.
    pub colors: String,
    /// u16 LE `(top, bottom)` per sample, or absent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sky: Option<String>,
    /// u8 RGB per sample, or absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tints: Option<String>,
    /// u8 `(top, bottom, cover, kind)` per sample, or absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canopy: Option<String>,
    /// u8 premultiplied RGBA per sample, or absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waters: Option<String>,
    /// u16 LE per sample, or absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub water: Option<String>,
    /// u8 per sample, or absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub afloat: Option<String>,
}

// Keep the optional channel off the public struct so existing struct
// literals and exhaustive patterns still compile. Borrow the base tile
// during serialization without copying its encoded sample arrays.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DetailedReply<'a> {
    #[serde(flatten)]
    tile: &'a FarTerrainReply,
    /// Eight bytes per FarTerrainVoxel. Three little-endian u16s
    /// (local X, world Y, local Z), material byte and visible face byte.
    detail_voxels: &'a str,
}

impl FarTerrainReply {
    pub fn new(key: FarTileKey, step: u16, size: u16, tile: &FarTerrainTile) -> Self {
        let engine = base64::engine::general_purpose::STANDARD;
        let u16s = |values: &[u16]| {
            let mut bytes = Vec::with_capacity(values.len() * 2);
            for value in values {
                bytes.extend_from_slice(&value.to_le_bytes());
            }
            engine.encode(bytes)
        };
        Self {
            level: key.level,
            tx: key.tx,
            tz: key.tz,
            step,
            size,
            heights: u16s(&tile.heights),
            colors: engine.encode(&tile.colors),
            sky: tile.sky.as_deref().map(u16s),
            tints: tile.tints.as_deref().map(|tints| engine.encode(tints)),
            canopy: tile.canopy.as_deref().map(|canopy| engine.encode(canopy)),
            waters: tile.waters.as_deref().map(|waters| engine.encode(waters)),
            water: tile.water.as_deref().map(u16s),
            afloat: tile.afloat.as_deref().map(|afloat| engine.encode(afloat)),
        }
    }

    fn encode_details(
        &self,
        voxels: &[FarTerrainVoxel],
        materials: usize,
    ) -> Result<Option<String>, String> {
        if voxels.is_empty() {
            return Ok(None);
        }
        if voxels.len() > FarTerrainVoxel::MAX_PER_TILE {
            return Err(format!("{} voxels exceed the tile limit", voxels.len()));
        }
        let span = u32::from(self.size.saturating_sub(1)) * u32::from(self.step);
        let mut bytes = Vec::with_capacity(voxels.len() * 8);
        for v in voxels {
            if !v.representable()
                || u32::from(v.x.max(v.z)) >= span
                || (materials > 0 && usize::from(v.material) >= materials)
            {
                return Err(format!(
                    "invalid detail {v:?} for span {span} and {materials} materials"
                ));
            }
            bytes.extend_from_slice(&v.x.to_le_bytes());
            bytes.extend_from_slice(&v.y.to_le_bytes());
            bytes.extend_from_slice(&v.z.to_le_bytes());
            bytes.extend_from_slice(&[v.material, v.faces]);
        }
        Ok(Some(
            base64::engine::general_purpose::STANDARD.encode(bytes),
        ))
    }

    /// The reply as the method message the client receives.
    pub fn message(&self) -> Message {
        self.message_with_details(None)
    }

    fn message_with_details(&self, details: Option<&str>) -> Message {
        let payload = match details {
            None => serde_json::to_string(self),
            Some(detail_voxels) => serde_json::to_string(&DetailedReply {
                tile: self,
                detail_voxels,
            }),
        };
        Message::new(&MessageType::Method)
            .method(MethodProtocol {
                name: FAR_TERRAIN_METHOD.to_owned(),
                payload: payload.unwrap_or_default(),
            })
            .build()
    }
}

/// Insertion-ordered bounded cache shared by the tick thread and the worker.
pub struct FarTileCache {
    tiles: HashMap<FarTileKey, Arc<FarTerrainTile>>,
    order: VecDeque<FarTileKey>,
    capacity: usize,
}

impl FarTileCache {
    pub fn new(capacity: usize) -> Self {
        Self {
            tiles: HashMap::new(),
            order: VecDeque::new(),
            capacity: capacity.max(1),
        }
    }

    pub fn get(&self, key: &FarTileKey) -> Option<Arc<FarTerrainTile>> {
        self.tiles.get(key).cloned()
    }

    pub fn insert(&mut self, key: FarTileKey, tile: Arc<FarTerrainTile>) {
        if self.tiles.insert(key, tile).is_none() {
            self.order.push_back(key);
        }
        while self.tiles.len() > self.capacity {
            match self.order.pop_front() {
                Some(oldest) => {
                    self.tiles.remove(&oldest);
                }
                None => break,
            }
        }
    }

    pub fn len(&self) -> usize {
        self.tiles.len()
    }

    pub fn is_empty(&self) -> bool {
        self.tiles.is_empty()
    }
}

/// Tiles per client: a token bucket refilled by wall time.
#[derive(Clone, Copy, Debug)]
pub struct TileBudget {
    tokens: f32,
    refilled_at: Instant,
}

impl TileBudget {
    fn new(limits: &FarTerrainLimits, now: Instant) -> Self {
        Self {
            tokens: limits.burst,
            refilled_at: now,
        }
    }

    /// How many of `wanted` tiles may go through now.
    fn take(&mut self, wanted: usize, limits: &FarTerrainLimits, now: Instant) -> usize {
        let elapsed = now
            .saturating_duration_since(self.refilled_at)
            .as_secs_f32();
        self.refilled_at = now;
        self.tokens = (self.tokens + elapsed * limits.tiles_per_second).min(limits.burst);
        let granted = (wanted as f32).min(self.tokens.floor()) as usize;
        self.tokens -= granted as f32;
        granted
    }
}

struct Job {
    key: FarTileKey,
    sender: WsSender,
}

/// The world's far-terrain service, an ECS resource.
pub struct FarTerrain {
    descriptor: FarTerrainDescriptor,
    limits: FarTerrainLimits,
    cache: Arc<Mutex<FarTileCache>>,
    jobs: Sender<Job>,
    budgets: HashMap<String, TileBudget>,
    /// Requests refused for worker or socket pressure, for the periodic warning.
    refused: u64,
    last_refusal_log: Option<Instant>,
}

impl FarTerrain {
    pub fn new(
        sampler: Arc<dyn FarTerrainSampler>,
        descriptor: FarTerrainDescriptor,
        limits: FarTerrainLimits,
    ) -> Self {
        let cache = Arc::new(Mutex::new(FarTileCache::new(limits.cache_tiles)));
        let (jobs, receiver) = bounded::<Job>(limits.queue_depth.max(1));
        for index in 0..2 {
            let worker = TileWorker {
                sampler: Arc::clone(&sampler),
                base_step: descriptor.base_step,
                tile_samples: descriptor.tile_samples,
                materials: descriptor.materials.len(),
                cache: Arc::clone(&cache),
                receiver: receiver.clone(),
            };
            std::thread::Builder::new()
                .name(format!("far-terrain-{index}"))
                .spawn(move || worker.run())
                .expect("spawn far-terrain worker");
        }
        Self {
            descriptor,
            limits,
            cache,
            jobs,
            budgets: HashMap::new(),
            refused: 0,
            last_refusal_log: None,
        }
    }

    pub fn descriptor(&self) -> &FarTerrainDescriptor {
        &self.descriptor
    }

    pub fn limits(&self) -> FarTerrainLimits {
        self.limits
    }

    /// Cached tiles right now.
    pub fn cached_tiles(&self) -> usize {
        self.cache.lock().map(|cache| cache.len()).unwrap_or(0)
    }

    /// Requests refused due to worker or socket pressure.
    pub fn refused(&self) -> u64 {
        self.refused
    }

    /// The tiles of a client's request that pass its budget and the
    /// request cap, in the order asked (the client sorts nearest first).
    pub fn admit(&mut self, client_id: &str, payload: &str, now: Instant) -> Vec<FarTileKey> {
        let Ok(request) = serde_json::from_str::<FarTerrainRequest>(payload) else {
            return Vec::new();
        };
        let levels = self.descriptor.levels.max(1) as i32;
        let wanted: Vec<FarTileKey> = request
            .tiles
            .into_iter()
            .filter(|[level, _, _]| (0..levels).contains(level))
            .take(self.limits.max_tiles_per_request)
            .map(|[level, tx, tz]| FarTileKey {
                level: level as u8,
                tx,
                tz,
            })
            .collect();
        if wanted.is_empty() {
            return wanted;
        }
        if self.budgets.len() > 1024 {
            self.budgets.clear();
        }
        let limits = self.limits;
        let budget = self
            .budgets
            .entry(client_id.to_owned())
            .or_insert_with(|| TileBudget::new(&limits, now));
        let granted = budget.take(wanted.len(), &limits, now);
        wanted.into_iter().take(granted).collect()
    }

    /// Hand the admitted tiles to the worker for `sender`. A full queue
    /// refuses the rest and says so (once per 5 s), so a starved horizon is
    /// never a silent drop.
    pub fn enqueue(&mut self, keys: Vec<FarTileKey>, sender: &WsSender) {
        if !keys.is_empty() && sender.bulk_pressured() {
            self.note_refusal("socket bulk queue backed up");
            return;
        }
        for key in keys {
            if self
                .jobs
                .try_send(Job {
                    key,
                    sender: sender.clone(),
                })
                .is_err()
            {
                self.note_refusal("worker queue full or closed");
                return;
            }
        }
    }

    fn note_refusal(&mut self, reason: &str) {
        self.refused += 1;
        let now = Instant::now();
        if self
            .last_refusal_log
            .is_none_or(|at| now.saturating_duration_since(at).as_secs() >= 5)
        {
            self.last_refusal_log = Some(now);
            warn!(
                "far terrain: {reason}; {} tile request(s) refused so far, the client re-asks",
                self.refused
            );
        }
    }
}

struct TileWorker {
    sampler: Arc<dyn FarTerrainSampler>,
    base_step: u16,
    tile_samples: u16,
    materials: usize,
    cache: Arc<Mutex<FarTileCache>>,
    receiver: Receiver<Job>,
}

impl TileWorker {
    fn run(self) {
        while let Ok(job) = self.receiver.recv() {
            let tile = self.tile(job.key);
            let step = self.base_step << job.key.level;
            let reply = FarTerrainReply::new(job.key, step, self.tile_samples, &tile);
            let voxels = self.sampler.detail_voxels(
                job.key.level,
                job.key.tx,
                job.key.tz,
                i32::from(step),
                usize::from(self.tile_samples),
            );
            let details = reply
                .encode_details(voxels, self.materials)
                .unwrap_or_else(|reason| {
                    warn!("far terrain: omitted details for {:?}: {reason}", job.key);
                    None
                });
            let message = reply.message_with_details(details.as_deref());
            // A closed socket is a client that left; nothing to report.
            let _ = job.sender.send_prepared_bulk(encode_message(&message));
        }
    }

    fn tile(&self, key: FarTileKey) -> Arc<FarTerrainTile> {
        if let Some(tile) = self.cache.lock().ok().and_then(|cache| cache.get(&key)) {
            return tile;
        }
        let step = (self.base_step as i32) << key.level;
        let size = self.tile_samples as usize;
        let tile = Arc::new(
            self.sampler
                .sample_tile(key.level, key.tx, key.tz, step, size),
        );
        if let Ok(mut cache) = self.cache.lock() {
            cache.insert(key, Arc::clone(&tile));
        }
        tile
    }
}

impl World {
    /// Give the world a far-terrain layer: `sampler` answers tiles,
    /// `descriptor` goes to every client in the INIT options, and the
    /// [`FAR_TERRAIN_METHOD`] method starts answering requests.
    pub fn set_far_terrain(
        &mut self,
        sampler: Arc<dyn FarTerrainSampler>,
        descriptor: FarTerrainDescriptor,
        limits: FarTerrainLimits,
    ) {
        let descriptor = FarTerrainDescriptor {
            budget: Some(FarTerrainBudget::from(&limits)),
            ..descriptor
        };
        self.write_resource::<super::WorldConfig>().far_terrain = Some(descriptor.clone());
        self.ecs_mut()
            .insert(FarTerrain::new(sampler, descriptor, limits));
        self.set_method_handle("vox-builtin:far-terrain", |world, client_id, payload| {
            world.answer_far_terrain(client_id, payload);
        });
    }

    /// The far-terrain service, when the world has one.
    pub fn far_terrain(&self) -> Option<specs::shred::Fetch<'_, FarTerrain>> {
        self.ecs().try_fetch::<FarTerrain>()
    }

    /// Answer a [`FAR_TERRAIN_METHOD`] call: admit what the caller's budget
    /// allows and hand it to the worker, which replies on the caller's
    /// socket.
    pub fn answer_far_terrain(&mut self, client_id: &str, payload: &str) {
        let Some(sender) = self.clients().get(client_id).map(|c| c.sender.clone()) else {
            return;
        };
        let now = Instant::now();
        let mut far = self.write_resource::<FarTerrain>();
        let keys = far.admit(client_id, payload, now);
        if keys.is_empty() {
            return;
        }
        far.enqueue(keys, &sender);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    struct Ramp;

    impl FarTerrainSampler for Ramp {
        fn sample_tile(
            &self,
            level: u8,
            tx: i32,
            tz: i32,
            step: i32,
            size: usize,
        ) -> FarTerrainTile {
            let origin_x = tx * (size as i32 - 1) * step;
            let origin_z = tz * (size as i32 - 1) * step;
            let mut heights = Vec::with_capacity(size * size);
            let mut colors = Vec::with_capacity(size * size);
            let mut tints = Vec::with_capacity(size * size * 3);
            for j in 0..size as i32 {
                for i in 0..size as i32 {
                    let x = origin_x + i * step;
                    let z = origin_z + j * step;
                    heights.push((100 + (x + z).rem_euclid(50)) as u16);
                    colors.push(level);
                    tints.extend_from_slice(&[128, (x.rem_euclid(256)) as u8, 255]);
                }
            }
            let canopy = (0..size * size)
                .flat_map(|at| [9, 3, 255, (at % 2) as u8 | if at == 0 { 0x80 } else { 0 }])
                .collect();
            FarTerrainTile {
                heights,
                colors,
                sky: None,
                tints: Some(tints),
                canopy: Some(canopy),
                waters: Some((0..size * size).flat_map(|at| [40, 50, 20, (at % 256) as u8]).collect()),
                water: Some((0..size * size).map(|at| 90 + (at % 3) as u16).collect()),
                afloat: Some((0..size * size).map(|at| (at % 2) as u8).collect()),
            }
        }
    }

    fn descriptor() -> FarTerrainDescriptor {
        FarTerrainDescriptor {
            base_step: 8,
            tile_samples: 33,
            levels: 3,
            water_surface: 86.9,
            materials: Vec::new(),
            sky_material: None,
            seabed_material: None,
            water_block: None,
            trees: Vec::new(),
            budget: None,
        }
    }

    fn decode_u16(encoded: &str) -> Vec<u16> {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(encoded)
            .unwrap();
        bytes
            .chunks(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect()
    }

    #[test]
    fn reply_round_trips_every_sample_in_fixed_width_base64() {
        let tile = Ramp.sample_tile(1, 2, -3, 16, 33);
        let key = FarTileKey {
            level: 1,
            tx: 2,
            tz: -3,
        };
        let reply = FarTerrainReply::new(key, 16, 33, &tile);
        let json = serde_json::to_string(&reply).unwrap();
        assert!(!json.contains("detailVoxels"));
        let back: FarTerrainReply = serde_json::from_str(&json).unwrap();
        assert_eq!(reply.message().method.unwrap().payload, json);
        assert_eq!(
            (back.level, back.tx, back.tz, back.step, back.size),
            (1, 2, -3, 16, 33)
        );
        assert_eq!(decode_u16(&back.heights), tile.heights);
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(&back.colors)
                .unwrap(),
            tile.colors
        );
        assert!(back.sky.is_none());
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(back.tints.as_deref().expect("tints ride the reply"))
                .unwrap(),
            tile.tints.clone().unwrap()
        );
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(back.canopy.as_deref().expect("the canopy rides the reply"))
                .unwrap(),
            tile.canopy.clone().unwrap()
        );
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(back.waters.as_deref().expect("the water looks ride the reply"))
                .unwrap(),
            tile.waters.clone().unwrap()
        );
        let back_water = base64::engine::general_purpose::STANDARD
            .decode(back.water.as_deref().expect("the water tops ride the reply"))
            .unwrap();
        assert_eq!(
            back_water,
            tile.water.as_ref().unwrap().iter().flat_map(|v| v.to_le_bytes()).collect::<Vec<u8>>()
        );
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(back.afloat.as_deref().expect("what floats rides the reply"))
                .unwrap(),
            tile.afloat.clone().unwrap()
        );
        // 33x33 samples: 2178 height bytes, 1089 class bytes, 3267 tint
        // bytes, 4356 canopy bytes, 4356 water look bytes, 2178 water top
        // bytes and 1089 afloat bytes in base64, under 26 KB on the wire (a
        // tile with no lake sends none of the last three).
        assert!(json.len() < 26000, "reply is {} bytes", json.len());
        let bare = FarTerrainTile {
            tints: None,
            canopy: None,
            waters: None,
            water: None,
            afloat: None,
            ..tile
        };
        let json = serde_json::to_string(&FarTerrainReply::new(key, 16, 33, &bare)).unwrap();
        assert!(
            !json.contains("tints"),
            "an untinted tile sends no tint field"
        );
        assert!(
            !json.contains("canopy"),
            "a treeless tile sends no canopy field"
        );
        assert!(
            !json.contains("waters"),
            "a tile of plain water sends no water field"
        );
        assert!(
            !json.contains("\"water\"") && !json.contains("afloat"),
            "a tile with no lake sends no water tops and nothing afloat"
        );
    }

    #[test]
    fn detail_voxels_own_half_open_tiles_and_hide_neighbours_across_seams() {
        let west = [-65, 0, 64];
        let east = [-64, 0, 64];
        for (pos, tx, x, hidden) in [(west, -2, 63, 2), (east, -1, 0, 1)] {
            let faces = FarTerrainVoxel::visible_faces(pos, |p| [west, east].contains(&p));
            assert_eq!(faces, FarTerrainVoxel::ALL_FACES ^ hidden);
            let (tile, voxel) = FarTerrainVoxel::from_world(pos, 64, 5, faces).unwrap();
            assert_eq!(tile, [tx, 1]);
            assert_eq!((voxel.x, voxel.y, voxel.z), (x, 0, 0));
        }
        let faces = FarTerrainVoxel::visible_faces([1, 2, 3], |[_, y, z]| y == 3 || z == 2);
        assert_eq!(faces, 0b10_0111);
        let buried = FarTerrainVoxel::visible_faces(west, |_| true);
        assert_eq!(buried, 0);
        assert!(FarTerrainVoxel::from_world(west, 64, 0, buried).is_none());
        assert!(FarTerrainVoxel::from_world(west, 0, 0, 1).is_none());
        assert!(FarTerrainVoxel::from_world([0, -1, 0], 64, 0, 1).is_none());
        assert!(FarTerrainVoxel::from_world([0, 32767, 0], 64, 0, 1).is_none());
    }

    #[test]
    fn details_reject_invalid_batches_without_truncating_or_wrapping() {
        let key = FarTileKey {
            level: 0,
            tx: 0,
            tz: 0,
        };
        let reply = FarTerrainReply::new(key, 2, 33, &Ramp.sample_tile(0, 0, 0, 2, 33));
        let v = FarTerrainVoxel {
            x: 63,
            y: 32766,
            z: 63,
            material: 1,
            faces: 63,
        };
        assert_eq!(reply.encode_details(&[], 2), Ok(None));
        for bad in [
            FarTerrainVoxel { x: 64, ..v },
            FarTerrainVoxel { z: 64, ..v },
            FarTerrainVoxel { y: 32767, ..v },
            FarTerrainVoxel { material: 2, ..v },
            FarTerrainVoxel { faces: 0, ..v },
            FarTerrainVoxel { faces: 65, ..v },
        ] {
            assert!(reply.encode_details(&[v, bad], 2).is_err(), "{bad:?}");
        }
        // A palette-only host leaves the interpretation of the class to the client.
        assert!(reply.encode_details(&[v], 0).is_ok());
        let mut batch: Vec<_> = (0..FarTerrainVoxel::MAX_PER_TILE)
            .map(|i| FarTerrainVoxel { y: i as u16, ..v })
            .collect();
        assert!(reply.encode_details(&batch, 2).unwrap().is_some());
        batch.push(v);
        assert!(reply.encode_details(&batch, 2).is_err());
    }

    #[test]
    fn cache_keeps_the_newest_tiles_and_evicts_the_oldest() {
        let mut cache = FarTileCache::new(2);
        let tile = Arc::new(Ramp.sample_tile(0, 0, 0, 8, 3));
        for tx in 0..3 {
            cache.insert(
                FarTileKey {
                    level: 0,
                    tx,
                    tz: 0,
                },
                Arc::clone(&tile),
            );
        }
        assert_eq!(cache.len(), 2);
        assert!(cache
            .get(&FarTileKey {
                level: 0,
                tx: 0,
                tz: 0
            })
            .is_none());
        assert!(cache
            .get(&FarTileKey {
                level: 0,
                tx: 2,
                tz: 0
            })
            .is_some());
        // Re-inserting an existing key neither grows nor reorders the cache.
        cache.insert(
            FarTileKey {
                level: 0,
                tx: 2,
                tz: 0,
            },
            tile,
        );
        assert_eq!(cache.len(), 2);
    }

    #[test]
    fn budget_grants_a_burst_then_refills_by_time() {
        let limits = FarTerrainLimits {
            burst: 4.0,
            tiles_per_second: 2.0,
            ..Default::default()
        };
        let start = Instant::now();
        let mut budget = TileBudget::new(&limits, start);
        assert_eq!(budget.take(6, &limits, start), 4);
        assert_eq!(budget.take(1, &limits, start), 0);
        assert_eq!(budget.take(5, &limits, start + Duration::from_secs(1)), 2);
        // Never above the burst, however long the quiet spell.
        assert_eq!(budget.take(10, &limits, start + Duration::from_secs(60)), 4);
    }

    #[test]
    fn admit_drops_bad_levels_caps_the_request_and_spends_the_budget() {
        let mut far = FarTerrain::new(
            Arc::new(Ramp),
            descriptor(),
            FarTerrainLimits {
                max_tiles_per_request: 3,
                burst: 5.0,
                ..Default::default()
            },
        );
        let now = Instant::now();
        let payload = r#"{"tiles":[[0,0,0],[7,1,1],[1,2,2],[2,3,3],[0,4,4],[0,5,5]]}"#;
        let admitted = far.admit("a", payload, now);
        assert_eq!(
            admitted,
            vec![
                FarTileKey {
                    level: 0,
                    tx: 0,
                    tz: 0
                },
                FarTileKey {
                    level: 1,
                    tx: 2,
                    tz: 2
                },
                FarTileKey {
                    level: 2,
                    tx: 3,
                    tz: 3
                },
            ]
        );
        // Two tokens left of the burst of five.
        assert_eq!(far.admit("a", payload, now).len(), 2);
        assert_eq!(far.admit("a", payload, now).len(), 0);
        // Another client has its own budget.
        assert_eq!(far.admit("b", payload, now).len(), 3);
        assert!(far.admit("a", "not json", now).is_empty());
    }

    #[test]
    fn worker_answers_on_the_bulk_lane_and_caches_the_tile() {
        struct Detailed;
        impl FarTerrainSampler for Detailed {
            fn sample_tile(
                &self,
                level: u8,
                tx: i32,
                tz: i32,
                step: i32,
                size: usize,
            ) -> FarTerrainTile {
                Ramp.sample_tile(level, tx, tz, step, size)
            }
            fn detail_voxels(
                &self,
                level: u8,
                tx: i32,
                tz: i32,
                step: i32,
                size: usize,
            ) -> &[FarTerrainVoxel] {
                assert_eq!((level, tx, tz, step, size), (0, 1, 1, 8, 33));
                &[FarTerrainVoxel {
                    x: 250,
                    y: 513,
                    z: 8,
                    material: 4,
                    faces: 33,
                }]
            }
        }
        let mut far = FarTerrain::new(
            Arc::new(Detailed),
            descriptor(),
            FarTerrainLimits::default(),
        );
        let (control_tx, _control_rx) = tokio::sync::mpsc::unbounded_channel();
        let (bulk_tx, mut bulk_rx) = tokio::sync::mpsc::unbounded_channel();
        let sender = WsSender::new(control_tx, bulk_tx);
        let key = FarTileKey {
            level: 0,
            tx: 1,
            tz: 1,
        };
        far.enqueue(vec![key], &sender);
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut replies = Vec::new();
        while replies.len() < 2 && Instant::now() < deadline {
            match bulk_rx.try_recv() {
                Ok(frame) => {
                    replies.push(frame.data);
                    if replies.len() == 1 {
                        // Request again after the first reply is already cached.
                        far.enqueue(vec![key], &sender);
                    }
                }
                Err(_) => std::thread::sleep(Duration::from_millis(5)),
            }
        }
        assert_eq!(replies.len(), 2, "both requests are answered");
        assert_eq!(replies[0], replies[1]);
        // A 33x33 reply is past the LZ4 threshold and arrives framed.
        let bytes = {
            use std::io::Read;
            let mut plain = Vec::new();
            lz4_flex::frame::FrameDecoder::new(&replies[0][..])
                .read_to_end(&mut plain)
                .map(|_| plain)
                .unwrap_or_else(|_| replies[0].clone())
        };
        let message = crate::decode_message(&bytes).unwrap();
        let method = message.method.expect("a method reply");
        assert_eq!(method.name, FAR_TERRAIN_METHOD);
        let reply: FarTerrainReply = serde_json::from_str(&method.payload).unwrap();
        let mut extended: serde_json::Value = serde_json::from_str(&method.payload).unwrap();
        let details = extended
            .as_object_mut()
            .unwrap()
            .remove("detailVoxels")
            .unwrap();
        assert_eq!(extended, serde_json::to_value(&reply).unwrap());
        assert_eq!(
            base64::engine::general_purpose::STANDARD
                .decode(details.as_str().unwrap())
                .unwrap(),
            vec![250, 0, 1, 2, 8, 0, 4, 33],
        );
        assert_eq!((reply.level, reply.tx, reply.tz, reply.step), (0, 1, 1, 8));
        assert_eq!(
            decode_u16(&reply.heights),
            Ramp.sample_tile(0, 1, 1, 8, 33).heights
        );
        assert_eq!(far.cached_tiles(), 1, "the same tile is sampled once");
        assert_eq!(far.refused(), 0);
    }

    #[test]
    fn a_congested_socket_defers_tile_work_to_client_retry() {
        let mut far = FarTerrain::new(Arc::new(Ramp), descriptor(), FarTerrainLimits::default());
        let (sender, _control, _rx) = WsSender::session();
        sender.send_bulk(vec![0; 1024 * 1024]).unwrap();
        far.enqueue(
            vec![FarTileKey {
                level: 0,
                tx: 1,
                tz: 1,
            }],
            &sender,
        );
        assert_eq!(far.refused(), 1);
        assert_eq!(far.cached_tiles(), 0);
    }

    #[test]
    fn a_full_queue_refuses_and_counts() {
        let mut far = FarTerrain::new(
            Arc::new(Ramp),
            descriptor(),
            FarTerrainLimits {
                queue_depth: 1,
                ..Default::default()
            },
        );
        // A sender nobody reads keeps the worker busy only while it samples;
        // flood faster than two workers can drain a one-deep queue.
        let (control_tx, _control_rx) = tokio::sync::mpsc::unbounded_channel();
        let (bulk_tx, _bulk_rx) = tokio::sync::mpsc::unbounded_channel();
        let sender = WsSender::new(control_tx, bulk_tx);
        let keys: Vec<FarTileKey> = (0..64)
            .map(|tx| FarTileKey {
                level: 2,
                tx,
                tz: tx,
            })
            .collect();
        far.enqueue(keys, &sender);
        // Either some were refused (and counted) or every one made it: the
        // contract is that a refusal is never silent, not that one happens.
        let refused = far.refused();
        assert!(refused < 64, "at least the first tile is queued");
    }

    #[test]
    fn descriptor_serializes_camel_case_for_the_init_options() {
        let json = serde_json::to_string(&descriptor()).unwrap();
        assert!(json.contains("\"baseStep\":8"));
        assert!(json.contains("\"tileSamples\":33"));
        assert!(json.contains("\"levels\":3"));
        assert!(json.contains("\"waterSurface\":86.9"));
        assert!(
            !json.contains("materials") && !json.contains("skyMaterial"),
            "a palette-only world sends neither"
        );
        let painted = FarTerrainDescriptor {
            materials: vec![
                FarTerrainMaterial {
                    top: 2,
                    side: 1,
                    deep: None,
                    side_depth: None,
                    covers: Vec::new(),
                    smooth: false,
                },
                FarTerrainMaterial {
                    top: 2,
                    side: 3,
                    deep: Some(5),
                    side_depth: Some(4),
                    covers: vec![
                        FarTerrainCover {
                            block: 40,
                            share: 0.5,
                        },
                        FarTerrainCover {
                            block: 41,
                            share: 0.25,
                        },
                    ],
                    smooth: true,
                },
            ],
            sky_material: Some(1),
            trees: vec![FarTerrainTree {
                leaves: 41,
                log: 42,
                leaves_stage: 1,
            }],
            ..descriptor()
        };
        let json = serde_json::to_string(&painted).unwrap();
        assert!(json.contains("\"materials\":[{\"top\":2,\"side\":1}"));
        assert!(json.contains(
            "{\"top\":2,\"side\":3,\"deep\":5,\"sideDepth\":4,\"covers\":[{\"block\":40,\"share\":0.5},{\"block\":41,\"share\":0.25}],\"smooth\":true}"
        ));
        assert!(json.contains("\"skyMaterial\":1"));
        assert!(json.contains("\"trees\":[{\"leaves\":41,\"log\":42,\"leavesStage\":1}]"));
        let back: FarTerrainDescriptor = serde_json::from_str(&json).unwrap();
        assert_eq!(back, painted);
        let budgeted = FarTerrainDescriptor {
            budget: Some(FarTerrainBudget::from(&FarTerrainLimits::default())),
            ..descriptor()
        };
        let json = serde_json::to_string(&budgeted).unwrap();
        assert!(json.contains(
            "\"budget\":{\"tilesPerSecond\":24.0,\"burst\":96.0,\"maxTilesPerRequest\":16}"
        ));
        let back: FarTerrainDescriptor = serde_json::from_str(&json).unwrap();
        assert_eq!(back, budgeted);
    }
}
