use serde::Serialize;

use super::far_terrain::FarTerrainDescriptor;
use super::fixed_step::FixedStepConfig;
use super::generators::NoiseOptions;
use super::lag_comp::LagCompConfig;

/// World configuration, storing information of how a world is constructed.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldConfig {
    /// Per-world hard cap on joined clients. Default is unbounded
    /// (`usize::MAX`), matching historical behavior where no join cap was
    /// enforced. Set a finite value (e.g. `6`) to reject joins past the cap
    /// through the clean rejection channel (see `Server` join resolution).
    pub max_clients: usize,

    /// The horizontal dimension of the chunks in this world. Default is 16 blocks wide.
    pub chunk_size: usize,

    /// The number of sub chunks a chunk is divided into to mesh more efficiently. Defaults to 8.
    pub sub_chunks: usize,

    /// The minimum inclusive chunk on this world. Default is [i32::MIN, i32::MIN].
    pub min_chunk: [i32; 2],

    /// The maximum inclusive chunk on this world. Default is [i32::MAX, i32::MAX].
    pub max_chunk: [i32; 2],

    /// Whether or not should the world preload.
    pub preload: bool,

    /// The radius at which the world should preload.
    pub preload_radius: usize,

    /// Optional hard cap on [`Self::preload_radius`]. When set, larger radii are
    /// clamped at build time (with a warning). Use this so a mis-set radius on a
    /// small box cannot schedule hundreds of chunks before the process is ready.
    /// `None` (default) means no clamp — games that intentionally preload large
    /// radii on big hosts leave this unset.
    pub max_preload_radius: Option<usize>,

    /// Max height of the world. Default is 256 blocks high.
    pub max_height: usize,

    /// Max light level that light can propagate. Default is 15 blocks.
    pub max_light_level: u32,

    /// Maximum chunks to be processed per tick. Default is 24 chunks.
    pub max_chunks_per_tick: usize,

    /// Maximum external voxel updates (edits, methods, commands) to commit
    /// per tick, whatever `max_update_ms_per_tick` would allow. Default is
    /// 50000, i.e. effectively unbounded.
    pub max_updates_per_tick: usize,

    /// Milliseconds a tick may spend committing voxel updates and lighting
    /// them, on both lanes: the simulation's first, then the external ones.
    /// They commit in batches of at most `max_active_updates_per_batch` and
    /// `max_updates_per_batch`, each lit in full before the next starts, and
    /// the tick takes no further batch once it has spent this, but each lane
    /// commits at least one batch a tick.
    /// The updates it does not reach wait, in order, at the head of their
    /// lane for the next tick, and none is dropped: a bulk edit that floods a
    /// pit with sunlight, or a felled tree taken to air, lands over a few
    /// ticks instead of in one long one. Default is 6.
    pub max_update_ms_per_tick: f64,

    /// The most external updates committed and lit as one batch: what
    /// `max_update_ms_per_tick` can be overrun by is one batch's cost on that
    /// lane. Default is 256.
    pub max_updates_per_batch: usize,

    /// The most simulation-produced updates committed and lit as one batch.
    /// Smaller than an external batch: the simulation takes a felled tree's
    /// crown to air, where one write can open a column of sky, so a batch's
    /// light costs far more per write than a fill's. Default is 64.
    pub max_active_updates_per_batch: usize,

    /// Maximum simulation-produced voxel updates (fluid steps, growth,
    /// active-block tickers) to commit per tick, whatever
    /// `max_update_ms_per_tick` would allow. These drain on their own lane,
    /// so a world that budgets external edits tightly (a shared world
    /// throttling bulk builds) still lets its water flow at full cadence.
    /// Default is 50000, i.e. effectively unbounded.
    pub max_active_updates_per_tick: usize,

    /// Milliseconds a tick may spend asking active tickers when they next
    /// want to run, for the voxels its writes touched (each written voxel
    /// and its neighbors). The consults a tick does not reach carry into the
    /// next one, ahead of that tick's own, and none is dropped: a bulk edit
    /// beside costly tickers wakes its neighbors over a few ticks instead of
    /// in one long one. At least one consult runs a tick. Default is 4.
    pub max_ticker_consult_ms_per_tick: f64,

    /// Milliseconds a tick may spend planning due active voxels (running
    /// their updaters). The due voxels it does not reach keep the deadline
    /// they missed and plan first the next tick; none is dropped. At least
    /// one plans a tick. Default is 4.
    pub max_active_plan_ms_per_tick: f64,

    /// Subchunk random-tick sampler rate: each loaded/interested
    /// 16x16x(section) subchunk samples this many random positions per world
    /// tick and, if the block is `is_random_tickable`, schedules its
    /// `active_updater` at the current tick. Default is 3.
    /// Set to 0 to disable the sampler entirely.
    pub random_tick_speed: usize,

    /// Hard cap on how many random-tick samples may be taken across all
    /// interested subchunks in a single world tick. Keeps the sampler from
    /// starving the neighbor/scheduled active queue (copper). Default 2048.
    /// Priority: scheduled `active_voxel_heap` work always runs first in
    /// `ChunkUpdatingSystem`; the sampler only *queues* work for later pops.
    pub max_random_ticks_per_tick: usize,

    /// Maximum already-ready chunks answered to a client per tick, to keep one
    /// client's burst from monopolising a tick. Default is 16 chunks.
    pub max_response_per_tick: usize,

    /// Maximum chunks saved per tick.
    pub max_saves_per_tick: usize,

    /// How many ticks a queued chunk save may keep finding its chunk unreadable
    /// before the entry is dropped and the failure reported as an error. A chunk
    /// that re-enters the pipeline is unreadable for a few ticks, so the queue
    /// waits it out instead of losing the save. Only applies if `saving` is true.
    pub max_save_retries: usize,

    /// How long a chunk must sit outside every client's interest (plus its
    /// light ring) before the server lets it go, in milliseconds. A chunk that
    /// comes back is read from disk or generated again, so this trades memory
    /// for the cost of a revisit. `0` keeps every chunk for the life of the
    /// world. Default is 60 seconds.
    pub chunk_eviction_idle_ms: u64,

    /// Resident chunks past which idle chunks are let go oldest first without
    /// waiting out `chunk_eviction_idle_ms`. Chunks a client can see, edits not
    /// yet on disk and work in flight are never evicted, so this is a backstop,
    /// not a hard limit. `0` disables it. Default is 4096 (about 2 GB).
    pub max_resident_chunks: usize,

    /// The amount of ticks per day. Default is 24000 ticks.
    pub time_per_day: u64,

    /// Water level of the voxelize world.
    pub water_level: usize,

    /// Gravity of the voxelize world.
    pub gravity: [f32; 3],

    /// Minimum impulse to start bouncing.
    pub min_bounce_impulse: f32,

    /// Drag of the air in the voxelize world.
    pub air_drag: f32,

    pub does_tick_time: bool,

    /// While no client is in the world, it dispatches its systems once per
    /// this many milliseconds instead of every tick, and the day clock
    /// catches up by the real time that passed. `0` never hibernates.
    /// Deterministic (fixed-step) worlds and preloading worlds never
    /// hibernate. Default is 500 (2 Hz).
    pub hibernation_interval_ms: u64,

    /// The length of one world step in milliseconds: how much world time one
    /// `stats.tick` stands for. A dispatch advances `tick` by the steps the
    /// real time since the last one covers, so tick-counted timers keep real
    /// time however often the world dispatches. Default is 16 (the Server's
    /// tick period).
    pub world_step_ms: u64,

    /// The most steps one dispatch advances; the rest carries to the next
    /// dispatches, so recovering from a stall never spikes. Default is 64.
    pub max_catch_up_steps: u64,

    /// The most real time a world carries as unpaid steps, in seconds. Past
    /// it (a machine that slept for hours) the world resumes rather than
    /// racing to catch up. Default is 600.
    pub max_catch_up_debt_secs: u64,

    /// How many ticks of random-tick sampling a chunk is owed when players
    /// come back to it, at most (crops and saplings that grew while nobody
    /// watched). Default is 75000, 20 minutes of steps.
    pub max_random_tick_catch_up_ticks: u64,

    /// Random-tick samples per dispatch spent paying chunks back, on top of
    /// `max_random_ticks_per_tick`. Default is 1024.
    pub max_random_tick_catch_up_per_tick: usize,

    pub default_time: f32,

    /// Drag of the fluid in the voxelize world.
    pub fluid_drag: f32,

    /// Fluid density of the voxelize world.
    /// TODO: move this to registry.
    pub fluid_density: f32,

    /// The repulsion factor when a collision is detected between entities.
    pub collision_repulsion: f32,

    /// The repulsion factor when a collision is detected between clients and clients.
    pub client_collision_repulsion: f32,

    /// Seed of the world. Default is "Voxelize".
    pub seed: u32,

    /// Terrain options
    pub terrain: NoiseOptions,

    /// Whether this world is saved.
    pub saving: bool,

    /// Path to save all the saved chunks. Needs `save` to be true to be used.
    pub save_dir: String,

    /// Saving interval.
    pub save_interval: usize,

    /// Prefix for all commands.
    pub command_symbol: String,

    /// Public chat lines the world remembers and replays to every client that
    /// joins (see [`ChatLog`](super::ChatLog)). `0` keeps no history. Default
    /// is 2000.
    pub chat_history_capacity: usize,

    /// Directory the chat history persists to. `None` (default) uses
    /// `<save_dir>/chat` on a saved world and keeps an unsaved world's history
    /// in memory only; set it to keep chat across restarts of a world whose
    /// terrain is not saved.
    #[serde(skip)]
    pub chat_log_dir: Option<String>,

    /// Whether entities should be saved. Only applies if `saving` is true.
    pub save_entities: bool,

    /// Whether chunks that came straight out of the pipeline, unmodified since,
    /// are written to disk. Only applies if `saving` is true. Default is false:
    /// generation is a pure function of the world seed, so a pristine chunk is
    /// cheaper to regenerate than to store, and leaving it off disk is what lets
    /// a later worldgen change reach terrain a player has already visited — a
    /// saved chunk short-circuits generation permanently. Worlds whose
    /// generation is expensive, or not reproducible from the seed, opt in.
    pub save_pristine_chunks: bool,

    /// Whether chunk geometry should only be built by clients. Default is true.
    pub client_only_meshing: bool,

    /// Stream block entities only to clients subscribed to their chunk.
    /// Off by default, so clients see all block entities from join onwards.
    /// When enabled, clients get a full CREATE on entering a chunk and a
    /// local DELETE on leaving it. A DELETE then means "release this view"
    /// and is not evidence that the server removed the block. A block with
    /// no voxel address waits until its metadata supplies one. Persistence,
    /// simulation and full-world transport snapshots are unaffected.
    #[serde(skip)]
    pub chunk_scoped_block_entities: bool,

    /// Reconcile the spatial index against live ECS handles before moving
    /// points. Useful when an index can be recycled between two ticks, even
    /// at the exact same position. No per-tick set of numeric IDs is built.
    /// Off by default. This is a server-side option only.
    #[serde(skip)]
    pub incremental_entity_index: bool,

    /// Borrow the surrounding columns by index during initial lighting.
    /// Off by default. This server-only option leaves edits and saved
    /// light data alone. See [`WorldConfigBuilder::indexed_light_propagation`].
    #[serde(skip)]
    pub indexed_light_propagation: bool,

    /// Radius in blocks within which an entity enters a client's interest set
    /// and starts streaming to that client. Default is 24 chunks worth of blocks.
    pub entity_visible_radius: f32,

    /// Radius in blocks beyond which a tracked entity leaves a client's interest
    /// set. Kept larger than `entity_visible_radius` so entities hovering at the
    /// boundary do not churn between entering and leaving.
    pub entity_release_radius: f32,

    /// Ticks between keep-alive updates for tracked entities whose metadata has
    /// not changed, letting clients treat prolonged silence as a lost entity.
    pub entity_keep_alive_interval: u64,

    /// Entity metadata keys replicated only to clients that ask for them
    /// (the `vox-builtin:on-request-metadata` method): views a game keeps for
    /// debugging that change every tick. Left in the shared metadata lane,
    /// one would resend an entity's whole metadata, static keys included, to
    /// every client every tick. CREATE snapshots still carry them.
    pub on_request_metadata_keys: Vec<String>,

    /// Wall-clock bound (milliseconds) on how stale a pending MOTION update
    /// for a visible entity may get before it is flushed regardless of the
    /// byte budget. This is the perceptual freshness guarantee: every moving
    /// entity a client tracks refreshes within this window (nearer entities
    /// within half of it — see `replication::motion_max_age_for`), no matter
    /// how many entities changed and no matter how far the tick rate sags.
    pub entity_motion_max_age_ms: u64,

    /// Base per-tick entity-state payload budget per client, in approximate
    /// payload bytes (id + type + metadata + motion payload, not the encoded
    /// protobuf frame size). The live budget is derived from it dynamically:
    /// it expands (up to 4x) while the client's socket is drained, clamps
    /// proportionally as the socket backlog grows, and scales with the
    /// wall-clock tick duration — see `replication::state_flush_budget`.
    /// Overdue motion (past `entity_motion_max_age_ms`) always ships outside
    /// this budget. Measure actual frame sizes with the
    /// `entity_batch_send.byteSize` perf field.
    pub entity_flush_base_bytes_per_tick: usize,

    /// Radius in blocks within which another player's (peer's) state
    /// replicates to a client. `None` (default) replicates every peer to every
    /// client, matching historical behavior. Unlike entities, peers have no
    /// wire-level out-of-range signal — an out-of-range player simply stops
    /// receiving updates and freezes at the last known position client-side —
    /// so games opt into this knowingly.
    pub peer_visible_radius: Option<f32>,

    /// How far, in blocks, a player's voice carries: where a listener's
    /// distance falloff reaches silence. The world relays a speaker's frames
    /// to the clients standing within this distance plus a small margin (see
    /// `world::voice`). `None` (default) turns voice off: no frame is
    /// relayed and every client's voice state stays off. Clients read it
    /// from the INIT options (`voiceRange`) to know whether to offer voice
    /// and where their falloff must end.
    pub voice_range: Option<f32>,

    /// Opt-in deterministic fixed-step simulation. `None` (default) keeps the
    /// world on today's exact wall-clock cadence — the `Server` run_interval
    /// delivers ticks and each drives one dispatch, unchanged. `Some(..)` runs
    /// the world's tick under a fixed-timestep accumulator with a seeded PRNG
    /// and the determinism rules (see [`FixedStepConfig`]), making it eligible
    /// for golden desync tests. Only the opted-in world pays for determinism.
    pub fixed_timestep: Option<FixedStepConfig>,

    /// Opt-in server-side lag-compensation. `None` (default) keeps no
    /// position-history ring and no rewound hit queries — existing worlds pay
    /// nothing. `Some(..)` records rewind-eligible entities' poses at each tick
    /// start and answers rewound spatial queries (see [`LagCompConfig`]).
    /// Requires [`Self::fixed_timestep`] to be set, since rewind is
    /// tick-anchored; a `Some` here without a fixed step is rejected at build
    /// time.
    pub lag_comp: Option<LagCompConfig>,

    /// The far-terrain layer this world serves, as every client learns it
    /// from the INIT options; `None` (the default) is a world with no far
    /// layer. Set through `World::set_far_terrain`, not the builder, because
    /// it comes with the sampler that answers the tiles.
    pub far_terrain: Option<FarTerrainDescriptor>,
}

impl Default for WorldConfig {
    fn default() -> Self {
        Self::new().build()
    }
}

impl WorldConfig {
    /// Create a new world config using the Builder pattern.
    pub fn new() -> WorldConfigBuilder {
        WorldConfigBuilder::new()
    }

    pub fn make_copy(&self) -> WorldConfig {
        self.clone()
    }
}

/// Unbounded by default: no join cap is enforced unless a world opts in.
/// Names a directory every relative save directory is moved under. A second
/// server process on the same checkout (a private test instance beside the
/// one people play on) sets it, so the two never write into each other's
/// worlds. Unset, save directories are used exactly as configured.
pub const SAVE_ROOT_ENV: &str = "VOXELIZE_SAVE_ROOT";

/// `dir` under `root`, unless there is no root, no directory, or the
/// directory is absolute already.
fn rooted_save_dir(dir: String, root: Option<&std::ffi::OsStr>) -> String {
    let Some(root) = root.filter(|root| !root.is_empty()) else {
        return dir;
    };
    if dir.is_empty() || std::path::Path::new(&dir).is_absolute() {
        return dir;
    }
    std::path::Path::new(root)
        .join(&dir)
        .to_string_lossy()
        .into_owned()
}

const DEFAULT_MAX_CLIENT: usize = usize::MAX;
const DEFAULT_CHUNK_SIZE: usize = 16;
const DEFAULT_SUB_CHUNKS: usize = 8;
const DEFAULT_MIN_CHUNK: [i32; 2] = [i32::MIN + 1, i32::MIN + 1];
const DEFAULT_MAX_CHUNK: [i32; 2] = [i32::MAX - 1, i32::MAX - 1];
const DEFAULT_PRELOAD: bool = false;
const DEFAULT_PRELOAD_RADIUS: usize = 8;
const DEFAULT_MAX_HEIGHT: usize = 256;
const DEFAULT_MAX_LIGHT_LEVEL: u32 = 15;
// 64 pops * 60 ticks = ~3.8k chunks/s of pipeline intake, comfortably above
// what a joining client bursts (a radius-12 join wants ~450), while bounding
// the per-tick space-assembly and disk-load work the drain pays inline. The
// old value of 4 predates the drain honoring this config at all — it was
// written when the drain was unbounded, so nothing ever ran at 4.
const DEFAULT_MAX_CHUNKS_PER_TICK: usize = 64;
const DEFAULT_MAX_UPDATES_PER_TICK: usize = 50000;
const DEFAULT_MAX_ACTIVE_UPDATES_PER_TICK: usize = 50000;
// The wake work a tick does for its writes, held to a few milliseconds each
// so a bulk edit beside costly tickers stays inside a 60 Hz tick.
const DEFAULT_MAX_TICKER_CONSULT_MS_PER_TICK: f64 = 4.0;
const DEFAULT_MAX_ACTIVE_PLAN_MS_PER_TICK: f64 = 4.0;
// The writes themselves and their light, held the same way: a bulk edit
// opening a pit to the sky floods it a few batches a tick.
const DEFAULT_MAX_UPDATE_MS_PER_TICK: f64 = 6.0;
const DEFAULT_MAX_UPDATES_PER_BATCH: usize = 256;
const DEFAULT_MAX_ACTIVE_UPDATES_PER_BATCH: usize = 64;
/// Three random-tick samples per 16^3 subchunk section per world tick.
const DEFAULT_RANDOM_TICK_SPEED: usize = 3;
const DEFAULT_MAX_RANDOM_TICKS_PER_TICK: usize = 2048;
// Ready chunks answered straight from memory, per client per tick. A
// joining client asks for its 3x3 spawn window plus a few more in one packet;
// at 4 the ninth chunk of that window went out on the third tick and a
// twenty-chunk burst took five, each a separate ~1KB bulk message. 16 clears
// the burst in two ticks and is what a production world already ran.
const DEFAULT_MAX_RESPONSE_PER_TICK: usize = 16;
const DEFAULT_MAX_SAVES_PER_TICK: usize = 2;
/// A chunk pushed back through the pipeline is readable again within a handful
/// of ticks, so a save that still cannot read its chunk a full second later
/// (at the nominal 60Hz tick) is wedged rather than merely waiting.
const DEFAULT_MAX_SAVE_RETRIES: usize = 60;
const DEFAULT_CHUNK_EVICTION_IDLE_MS: u64 = 60_000;
const DEFAULT_MAX_RESIDENT_CHUNKS: usize = 4096;
const DEFAULT_TICKS_PER_DAY: u64 = 24000;
const DEFAULT_WATER_LEVEL: usize = 86;
const DEFAULT_SEED: u32 = 123123123;
const DEFAULT_GRAVITY: [f32; 3] = [0.0, -24.8, 0.0];
const DEFAULT_MIN_BOUNCE_IMPULSE: f32 = 0.5;
const DEFAULT_AIR_DRAG: f32 = 0.1;
const DEFAULT_FLUID_DRAG: f32 = 1.4;
const DEFAULT_FLUID_DENSITY: f32 = 0.8;
const DEFAULT_COLLISION_REPULSION: f32 = 2.3;
const DEFAULT_CLIENT_COLLISION_REPULSION: f32 = 0.0;
const DEFAULT_DOES_TICK_TIME: bool = true;
/// 2 Hz: an empty world still drains its queues, saves, and moves its clocks,
/// at a thirtieth of the cost of ticking at 60 Hz.
const DEFAULT_HIBERNATION_INTERVAL_MS: u64 = 500;
const DEFAULT_WORLD_STEP_MS: u64 = 16;
const DEFAULT_MAX_CATCH_UP_STEPS: u64 = 64;
const DEFAULT_MAX_CATCH_UP_DEBT_SECS: u64 = 600;
const DEFAULT_MAX_RANDOM_TICK_CATCH_UP_TICKS: u64 = 75_000;
const DEFAULT_MAX_RANDOM_TICK_CATCH_UP_PER_TICK: usize = 1024;
const DEFAULT_TIME: f32 = 0.0;
const DEFAULT_SAVING: bool = false;
const DEFAULT_SAVE_DIR: &str = "";
const DEFAULT_SAVE_INTERVAL: usize = 300;
const DEFAULT_SAVE_PRISTINE_CHUNKS: bool = false;
const DEFAULT_COMMAND_SYMBOL: &str = "/";
const DEFAULT_CHAT_HISTORY_CAPACITY: usize = 2000;
const DEFAULT_CLIENT_ONLY_MESHING: bool = true;
const DEFAULT_ENTITY_VISIBLE_RADIUS_CHUNKS: f32 = 24.0;
const DEFAULT_ENTITY_RELEASE_RADIUS_RATIO: f32 = 1.125;
const DEFAULT_ENTITY_KEEP_ALIVE_INTERVAL: u64 = 60;
const DEFAULT_ENTITY_MOTION_MAX_AGE_MS: u64 = 100;
const DEFAULT_ENTITY_FLUSH_BASE_BYTES_PER_TICK: usize = 24 * 1024;

/// Builder for a world configuration.
pub struct WorldConfigBuilder {
    max_clients: usize,
    chunk_size: usize,
    sub_chunks: usize,
    min_chunk: [i32; 2],
    max_chunk: [i32; 2],
    preload: bool,
    preload_radius: usize,
    max_preload_radius: Option<usize>,
    max_height: usize,
    max_light_level: u32,
    max_chunks_per_tick: usize,
    max_updates_per_tick: usize,
    max_update_ms_per_tick: f64,
    max_updates_per_batch: usize,
    max_active_updates_per_batch: usize,
    max_active_updates_per_tick: usize,
    max_ticker_consult_ms_per_tick: f64,
    max_active_plan_ms_per_tick: f64,
    random_tick_speed: usize,
    max_random_ticks_per_tick: usize,
    max_response_per_tick: usize,
    max_saves_per_tick: usize,
    max_save_retries: usize,
    chunk_eviction_idle_ms: u64,
    max_resident_chunks: usize,
    time_per_day: u64,
    water_level: usize,
    seed: u32,
    gravity: [f32; 3],
    min_bounce_impulse: f32,
    does_tick_time: bool,
    hibernation_interval_ms: u64,
    world_step_ms: u64,
    max_catch_up_steps: u64,
    max_catch_up_debt_secs: u64,
    max_random_tick_catch_up_ticks: u64,
    max_random_tick_catch_up_per_tick: usize,
    default_time: f32,
    air_drag: f32,
    fluid_drag: f32,
    fluid_density: f32,
    collision_repulsion: f32,
    client_collision_repulsion: f32,
    terrain: NoiseOptions,
    saving: bool,
    save_dir: String,
    save_interval: usize,
    command_symbol: String,
    chat_history_capacity: usize,
    chat_log_dir: Option<String>,
    save_entities: bool,
    save_pristine_chunks: bool,
    client_only_meshing: bool,
    chunk_scoped_block_entities: bool,
    incremental_entity_index: bool,
    indexed_light_propagation: bool,
    entity_visible_radius: f32,
    entity_release_radius: f32,
    entity_keep_alive_interval: u64,
    on_request_metadata_keys: Vec<String>,
    entity_motion_max_age_ms: u64,
    entity_flush_base_bytes_per_tick: usize,
    peer_visible_radius: Option<f32>,
    voice_range: Option<f32>,
    fixed_timestep: Option<FixedStepConfig>,
    lag_comp: Option<LagCompConfig>,
}

impl WorldConfigBuilder {
    /// Create a new WorldConfigBuilder with default values.
    pub fn new() -> Self {
        Self {
            max_clients: DEFAULT_MAX_CLIENT,
            chunk_size: DEFAULT_CHUNK_SIZE,
            sub_chunks: DEFAULT_SUB_CHUNKS,
            min_chunk: DEFAULT_MIN_CHUNK,
            max_chunk: DEFAULT_MAX_CHUNK,
            does_tick_time: DEFAULT_DOES_TICK_TIME,
            hibernation_interval_ms: DEFAULT_HIBERNATION_INTERVAL_MS,
            world_step_ms: DEFAULT_WORLD_STEP_MS,
            max_catch_up_steps: DEFAULT_MAX_CATCH_UP_STEPS,
            max_catch_up_debt_secs: DEFAULT_MAX_CATCH_UP_DEBT_SECS,
            max_random_tick_catch_up_ticks: DEFAULT_MAX_RANDOM_TICK_CATCH_UP_TICKS,
            max_random_tick_catch_up_per_tick: DEFAULT_MAX_RANDOM_TICK_CATCH_UP_PER_TICK,
            default_time: DEFAULT_TIME,
            preload: DEFAULT_PRELOAD,
            preload_radius: DEFAULT_PRELOAD_RADIUS,
            max_preload_radius: None,
            max_height: DEFAULT_MAX_HEIGHT,
            max_light_level: DEFAULT_MAX_LIGHT_LEVEL,
            max_chunks_per_tick: DEFAULT_MAX_CHUNKS_PER_TICK,
            max_updates_per_tick: DEFAULT_MAX_UPDATES_PER_TICK,
            max_update_ms_per_tick: DEFAULT_MAX_UPDATE_MS_PER_TICK,
            max_updates_per_batch: DEFAULT_MAX_UPDATES_PER_BATCH,
            max_active_updates_per_batch: DEFAULT_MAX_ACTIVE_UPDATES_PER_BATCH,
            max_active_updates_per_tick: DEFAULT_MAX_ACTIVE_UPDATES_PER_TICK,
            max_ticker_consult_ms_per_tick: DEFAULT_MAX_TICKER_CONSULT_MS_PER_TICK,
            max_active_plan_ms_per_tick: DEFAULT_MAX_ACTIVE_PLAN_MS_PER_TICK,
            random_tick_speed: DEFAULT_RANDOM_TICK_SPEED,
            max_random_ticks_per_tick: DEFAULT_MAX_RANDOM_TICKS_PER_TICK,
            max_response_per_tick: DEFAULT_MAX_RESPONSE_PER_TICK,
            max_saves_per_tick: DEFAULT_MAX_SAVES_PER_TICK,
            max_save_retries: DEFAULT_MAX_SAVE_RETRIES,
            chunk_eviction_idle_ms: DEFAULT_CHUNK_EVICTION_IDLE_MS,
            max_resident_chunks: DEFAULT_MAX_RESIDENT_CHUNKS,
            time_per_day: DEFAULT_TICKS_PER_DAY,
            water_level: DEFAULT_WATER_LEVEL,
            seed: DEFAULT_SEED,
            air_drag: DEFAULT_AIR_DRAG,
            fluid_drag: DEFAULT_FLUID_DRAG,
            fluid_density: DEFAULT_FLUID_DENSITY,
            gravity: DEFAULT_GRAVITY,
            min_bounce_impulse: DEFAULT_MIN_BOUNCE_IMPULSE,
            collision_repulsion: DEFAULT_COLLISION_REPULSION,
            client_collision_repulsion: DEFAULT_CLIENT_COLLISION_REPULSION,
            saving: DEFAULT_SAVING,
            save_dir: DEFAULT_SAVE_DIR.to_owned(),
            save_interval: DEFAULT_SAVE_INTERVAL,
            terrain: NoiseOptions::default(),
            command_symbol: DEFAULT_COMMAND_SYMBOL.to_owned(),
            chat_history_capacity: DEFAULT_CHAT_HISTORY_CAPACITY,
            chat_log_dir: None,
            save_entities: true,
            save_pristine_chunks: DEFAULT_SAVE_PRISTINE_CHUNKS,
            client_only_meshing: DEFAULT_CLIENT_ONLY_MESHING,
            chunk_scoped_block_entities: false,
            incremental_entity_index: false,
            indexed_light_propagation: false,
            entity_visible_radius: 0.0,
            entity_release_radius: 0.0,
            entity_keep_alive_interval: DEFAULT_ENTITY_KEEP_ALIVE_INTERVAL,
            on_request_metadata_keys: Vec::new(),
            entity_motion_max_age_ms: DEFAULT_ENTITY_MOTION_MAX_AGE_MS,
            entity_flush_base_bytes_per_tick: DEFAULT_ENTITY_FLUSH_BASE_BYTES_PER_TICK,
            peer_visible_radius: None,
            voice_range: None,
            fixed_timestep: None,
            lag_comp: None,
        }
    }

    /// Configure the per-world hard cap on joined clients. Default is
    /// unbounded. A finite value rejects joins past the cap.
    pub fn max_clients(mut self, max_clients: usize) -> Self {
        self.max_clients = max_clients;
        self
    }

    /// Configure the horizontal dimension of chunks in this world. Default is 16 blocks wide.
    pub fn chunk_size(mut self, chunk_size: usize) -> Self {
        self.chunk_size = chunk_size;
        self
    }

    /// Configure the number of sub chunks a chunk is divided into. Default is 8 sub-chunks.
    pub fn sub_chunks(mut self, sub_chunks: usize) -> Self {
        self.sub_chunks = sub_chunks;
        self
    }

    /// Configure the minimum inclusive chunk of the world. Default is [i32::MIN, i32::MIN].
    pub fn min_chunk(mut self, min_chunk: [i32; 2]) -> Self {
        self.min_chunk = min_chunk;
        self
    }

    /// Configure the maximum inclusive chunk of the world. Default is [i32::MAX, i32::MAX].
    pub fn max_chunk(mut self, max_chunk: [i32; 2]) -> Self {
        self.max_chunk = max_chunk;
        self
    }

    /// Configure whether or not should the world preload chunks. Default is false.
    pub fn preload(mut self, preload: bool) -> Self {
        if self.preload_radius == 0 && preload {
            self.preload_radius = DEFAULT_PRELOAD_RADIUS;
        }

        self.preload = preload;
        self
    }

    /// Configure the preload radius of the world. Default is 8 chunks.
    pub fn preload_radius(mut self, preload_radius: usize) -> Self {
        self.preload_radius = preload_radius;
        self
    }

    /// Optional hard cap on preload radius. Larger values are clamped at build
    /// time. Default is `None` (no clamp).
    pub fn max_preload_radius(mut self, max_preload_radius: Option<usize>) -> Self {
        self.max_preload_radius = max_preload_radius;
        self
    }

    /// Configure the maximum height of the world. Default is 256 blocks high.
    pub fn max_height(mut self, max_height: usize) -> Self {
        self.max_height = max_height;
        self
    }

    /// Configure the maximum light level that propagates the world. Default is 15 blocks.
    pub fn max_light_level(mut self, max_light_level: u32) -> Self {
        assert!(max_light_level < 16, "Max light level cannot be >= 16.");
        self.max_light_level = max_light_level;
        self
    }

    /// Configure the maximum amount of chunks to be processed per tick. Default is 24 chunks.
    pub fn max_chunks_per_tick(mut self, max_chunks_per_tick: usize) -> Self {
        self.max_chunks_per_tick = max_chunks_per_tick;
        self
    }

    /// Configure the most external voxel updates committed per tick. Default
    /// is 50000.
    pub fn max_updates_per_tick(mut self, max_updates_per_tick: usize) -> Self {
        self.max_updates_per_tick = max_updates_per_tick;
        self
    }

    /// Configure the milliseconds a tick may spend committing external
    /// updates and lighting them; the rest wait, in order, for later ticks.
    /// At least one batch commits a tick. Default is 6.
    pub fn max_update_ms_per_tick(mut self, max_update_ms_per_tick: f64) -> Self {
        self.max_update_ms_per_tick = max_update_ms_per_tick;
        self
    }

    /// Configure the most external updates committed and lit as one batch.
    /// Default is 256.
    pub fn max_updates_per_batch(mut self, max_updates_per_batch: usize) -> Self {
        self.max_updates_per_batch = max_updates_per_batch;
        self
    }

    /// Configure the most simulation-produced updates committed and lit as
    /// one batch. Default is 64.
    pub fn max_active_updates_per_batch(mut self, max_active_updates_per_batch: usize) -> Self {
        self.max_active_updates_per_batch = max_active_updates_per_batch;
        self
    }

    /// Configure the per-tick budget for simulation-produced voxel updates
    /// (fluids, growth, active tickers), which drain on their own lane.
    /// Default is 50000.
    pub fn max_active_updates_per_tick(mut self, max_active_updates_per_tick: usize) -> Self {
        self.max_active_updates_per_tick = max_active_updates_per_tick;
        self
    }

    /// Configure the milliseconds a tick may spend consulting the active
    /// tickers its writes touched; the rest carry into later ticks. At least
    /// one consult runs a tick. Default is 4.
    pub fn max_ticker_consult_ms_per_tick(mut self, max_ticker_consult_ms_per_tick: f64) -> Self {
        self.max_ticker_consult_ms_per_tick = max_ticker_consult_ms_per_tick;
        self
    }

    /// Configure the milliseconds a tick may spend planning due active
    /// voxels; the rest keep their deadline and plan first the next tick.
    /// At least one plans a tick. Default is 4.
    pub fn max_active_plan_ms_per_tick(mut self, max_active_plan_ms_per_tick: f64) -> Self {
        self.max_active_plan_ms_per_tick = max_active_plan_ms_per_tick;
        self
    }

    /// Subchunk random-tick sampler rate (samples per loaded subchunk section
    /// per world tick). Default 3. Set 0 to disable.
    pub fn random_tick_speed(mut self, random_tick_speed: usize) -> Self {
        self.random_tick_speed = random_tick_speed;
        self
    }

    /// Cap on total random-tick samples across all interested subchunks per
    /// world tick. Default 2048. Scheduled active-queue work is not counted
    /// against this budget and always runs first.
    pub fn max_random_ticks_per_tick(mut self, max_random_ticks_per_tick: usize) -> Self {
        self.max_random_ticks_per_tick = max_random_ticks_per_tick;
        self
    }

    pub fn does_tick_time(mut self, does_tick_time: bool) -> Self {
        self.does_tick_time = does_tick_time;
        self
    }

    /// How often a world with no clients dispatches, in milliseconds. `0`
    /// keeps it ticking at full rate. Default is 500.
    pub fn hibernation_interval_ms(mut self, hibernation_interval_ms: u64) -> Self {
        self.hibernation_interval_ms = hibernation_interval_ms;
        self
    }

    /// World time one tick stands for, in milliseconds. Default is 16.
    pub fn world_step_ms(mut self, world_step_ms: u64) -> Self {
        self.world_step_ms = world_step_ms;
        self
    }

    pub fn max_catch_up_steps(mut self, max_catch_up_steps: u64) -> Self {
        self.max_catch_up_steps = max_catch_up_steps;
        self
    }

    pub fn max_catch_up_debt_secs(mut self, max_catch_up_debt_secs: u64) -> Self {
        self.max_catch_up_debt_secs = max_catch_up_debt_secs;
        self
    }

    pub fn max_random_tick_catch_up_ticks(mut self, max_random_tick_catch_up_ticks: u64) -> Self {
        self.max_random_tick_catch_up_ticks = max_random_tick_catch_up_ticks;
        self
    }

    pub fn max_random_tick_catch_up_per_tick(
        mut self,
        max_random_tick_catch_up_per_tick: usize,
    ) -> Self {
        self.max_random_tick_catch_up_per_tick = max_random_tick_catch_up_per_tick;
        self
    }

    pub fn default_time(mut self, default_time: f32) -> Self {
        self.default_time = default_time;
        self
    }

    /// Configure the maximum amount of chunks to be sent to the client per tick. Default is 3 chunks.
    pub fn max_response_per_tick(mut self, max_response_per_tick: usize) -> Self {
        self.max_response_per_tick = max_response_per_tick;
        self
    }

    /// Configure the maximum amount of chunks to be saved.
    pub fn max_saves_per_tick(mut self, max_saves_per_tick: usize) -> Self {
        self.max_saves_per_tick = max_saves_per_tick;
        self
    }

    /// Configure how many ticks a queued chunk save may keep finding its chunk
    /// unreadable before the entry is dropped and reported as an error.
    pub fn max_save_retries(mut self, max_save_retries: usize) -> Self {
        self.max_save_retries = max_save_retries;
        self
    }

    /// Configure how long a chunk nobody is near stays resident before it is
    /// evicted, in milliseconds. `0` never evicts. Default is 60 seconds.
    pub fn chunk_eviction_idle_ms(mut self, chunk_eviction_idle_ms: u64) -> Self {
        self.chunk_eviction_idle_ms = chunk_eviction_idle_ms;
        self
    }

    /// Configure the resident chunk count past which idle chunks are evicted
    /// without waiting out the idle time. `0` disables it. Default is 4096.
    pub fn max_resident_chunks(mut self, max_resident_chunks: usize) -> Self {
        self.max_resident_chunks = max_resident_chunks;
        self
    }

    /// Configure the amount of ticks per day. Default is 24000 ticks.
    pub fn time_per_day(mut self, time_per_day: u64) -> Self {
        self.time_per_day = time_per_day;
        self
    }

    /// Configure the water level of the voxelize world.
    pub fn water_level(mut self, water_level: usize) -> Self {
        self.water_level = water_level;
        self
    }

    /// Configure the seed of the world. Default is `123123123`.
    pub fn seed(mut self, seed: u32) -> Self {
        self.seed = seed;
        self
    }

    /// Configure the terrain of the world. Default, check out NoiseOptions.
    pub fn terrain(mut self, terrain: &NoiseOptions) -> Self {
        self.terrain = terrain.to_owned();
        self
    }

    /// Configure the collision repulsion between entities. Defaults to `0.3`.
    pub fn collision_repulsion(mut self, collision_repulsion: f32) -> Self {
        self.collision_repulsion = collision_repulsion;
        self
    }

    /// Configure the repulsion factor when a collision is detected between clients and entities.
    pub fn client_collision_repulsion(mut self, client_collision_repulsion: f32) -> Self {
        self.client_collision_repulsion = client_collision_repulsion;
        self
    }

    /// Configure whether or not this world should have the chunk data saved.
    pub fn saving(mut self, saving: bool) -> Self {
        self.saving = saving;
        self
    }

    /// Configure the directory to save the world.
    pub fn save_dir(mut self, save_dir: &str) -> Self {
        if cfg!(target_os = "windows") {
            self.save_dir = save_dir.replace("/", "\\");
        } else {
            self.save_dir = save_dir.to_owned();
        }
        self
    }

    /// Configure the saving interval of the world.
    pub fn save_interval(mut self, save_interval: usize) -> Self {
        self.save_interval = save_interval.to_owned();
        self
    }

    /// Configure the prefix of command messages.
    pub fn command_symbol(mut self, command_symbol: &str) -> Self {
        self.command_symbol = command_symbol.to_owned();
        self
    }

    /// Configure how many public chat lines the world remembers and replays
    /// to joining clients. `0` keeps no history. Default is 2000.
    pub fn chat_history_capacity(mut self, capacity: usize) -> Self {
        self.chat_history_capacity = capacity;
        self
    }

    /// Persist the chat history to `dir` even when the world itself is not
    /// saved. By default a saved world keeps it in `<save_dir>/chat`.
    pub fn chat_log_dir(mut self, dir: &str) -> Self {
        self.chat_log_dir = Some(dir.to_owned());
        self
    }

    /// Configure whether entities should be saved. Only applies if `saving` is true.
    pub fn save_entities(mut self, save_entities: bool) -> Self {
        self.save_entities = save_entities;
        self
    }

    /// Configure whether unmodified, freshly generated chunks are written to
    /// disk. Only applies if `saving` is true. Leave off unless generation is
    /// expensive or not reproducible from the seed — a chunk on disk never
    /// regenerates, so it can never pick up a later worldgen change.
    pub fn save_pristine_chunks(mut self, save_pristine_chunks: bool) -> Self {
        self.save_pristine_chunks = save_pristine_chunks;
        self
    }

    /// Configure whether chunk geometry should only be built by clients. Default is true.
    pub fn client_only_meshing(mut self, client_only_meshing: bool) -> Self {
        self.client_only_meshing = client_only_meshing;
        self
    }

    /// Follow chunk subscriptions for block entity replication. See
    /// [`WorldConfig::chunk_scoped_block_entities`] for the client lifecycle.
    ///
    /// ```
    /// let config = voxelize::WorldConfig::new().chunk_scoped_block_entities(true).build();
    /// assert!(config.chunk_scoped_block_entities);
    /// ```
    pub fn chunk_scoped_block_entities(mut self, enabled: bool) -> Self {
        self.chunk_scoped_block_entities = enabled;
        self
    }

    /// Track slot generations in the spatial index. See
    /// [`WorldConfig::incremental_entity_index`].
    ///
    /// ```
    /// let config = voxelize::WorldConfig::new().incremental_entity_index(true).build();
    /// assert!(config.incremental_entity_index);
    /// ```
    pub fn incremental_entity_index(mut self, enabled: bool) -> Self {
        self.incremental_entity_index = enabled;
        self
    }

    /// Skip repeated coordinate conversions and map lookups while lighting
    /// fresh chunks. Uses a complete 3×3 neighbourhood with power-of-two
    /// chunk size. Skips neighbours already at or above the strongest
    /// possible incoming channel. Other layouts and incremental edits use
    /// the usual propagation path. Defaults to false.
    ///
    /// ```
    /// let config = voxelize::WorldConfig::new().indexed_light_propagation(true).build();
    /// assert!(config.indexed_light_propagation);
    /// ```
    pub fn indexed_light_propagation(mut self, enabled: bool) -> Self {
        self.indexed_light_propagation = enabled;
        self
    }

    pub fn entity_visible_radius(mut self, entity_visible_radius: f32) -> Self {
        self.entity_visible_radius = entity_visible_radius;
        self
    }

    pub fn entity_release_radius(mut self, entity_release_radius: f32) -> Self {
        self.entity_release_radius = entity_release_radius;
        self
    }

    pub fn entity_keep_alive_interval(mut self, entity_keep_alive_interval: u64) -> Self {
        self.entity_keep_alive_interval = entity_keep_alive_interval;
        self
    }

    /// Entity metadata keys replicated only to clients that ask for them;
    /// see [`WorldConfig::on_request_metadata_keys`].
    pub fn on_request_metadata_keys(mut self, keys: &[&str]) -> Self {
        self.on_request_metadata_keys = keys.iter().map(|key| (*key).to_owned()).collect();
        self
    }

    /// Wall-clock freshness bound (ms) for pending entity motion. Must be
    /// positive.
    pub fn entity_motion_max_age_ms(mut self, entity_motion_max_age_ms: u64) -> Self {
        self.entity_motion_max_age_ms = entity_motion_max_age_ms;
        self
    }

    /// Base per-tick entity-state payload budget per client (approximate
    /// payload bytes, dynamically scaled at flush time). Must be positive.
    pub fn entity_flush_base_bytes_per_tick(
        mut self,
        entity_flush_base_bytes_per_tick: usize,
    ) -> Self {
        self.entity_flush_base_bytes_per_tick = entity_flush_base_bytes_per_tick;
        self
    }

    /// Optional radius (in blocks) limiting which peers replicate to a client.
    /// `None` (default) replicates all peers to all clients.
    pub fn peer_visible_radius(mut self, peer_visible_radius: Option<f32>) -> Self {
        self.peer_visible_radius = peer_visible_radius;
        self
    }

    /// Turns proximity voice on with a range in blocks, or off with `None`
    /// (the default). See [`WorldConfig::voice_range`].
    pub fn voice_range(mut self, voice_range: Option<f32>) -> Self {
        self.voice_range = voice_range;
        self
    }

    /// Opt into (or out of) the deterministic fixed-step tick. `None` (default)
    /// leaves the world on today's wall-clock cadence; `Some(..)` runs the
    /// accumulator + determinism rules. Validated at [`Self::build`].
    pub fn fixed_timestep(mut self, fixed_timestep: Option<FixedStepConfig>) -> Self {
        self.fixed_timestep = fixed_timestep;
        self
    }

    /// Opt into (or out of) server-side lag-compensation. `None` (default)
    /// keeps no history ring; `Some(..)` records poses and answers rewound
    /// queries. Requires [`Self::fixed_timestep`]; validated at [`Self::build`].
    pub fn lag_comp(mut self, lag_comp: Option<LagCompConfig>) -> Self {
        self.lag_comp = lag_comp;
        self
    }

    /// Create a world configuration.
    pub fn build(self) -> WorldConfig {
        // Make sure there are still chunks in the world.
        if self.max_chunk[0] < self.min_chunk[0] || self.max_chunk[1] < self.min_chunk[1] {
            panic!("Min/max chunk options do not make sense.");
        }

        if self.max_height % self.sub_chunks != 0 {
            panic!("Max height should be divisible by sub-chunks.");
        }

        if !self.saving && !self.save_dir.is_empty() {
            panic!("Save directory shouldn't be used unless `config.save` is set to true!");
        }

        let save_root = std::env::var_os(SAVE_ROOT_ENV);
        let save_dir = rooted_save_dir(self.save_dir, save_root.as_deref());
        let chat_log_dir = self
            .chat_log_dir
            .map(|dir| rooted_save_dir(dir, save_root.as_deref()));

        let entity_visible_radius = if self.entity_visible_radius > 0.0 {
            self.entity_visible_radius
        } else {
            DEFAULT_ENTITY_VISIBLE_RADIUS_CHUNKS * self.chunk_size as f32
        };
        let entity_release_radius = if self.entity_release_radius > 0.0 {
            self.entity_release_radius
        } else {
            entity_visible_radius * DEFAULT_ENTITY_RELEASE_RADIUS_RATIO
        };

        if entity_release_radius <= entity_visible_radius {
            panic!("Entity release radius must exceed the entity visible radius.");
        }

        if let Some(peer_visible_radius) = self.peer_visible_radius {
            if peer_visible_radius <= 0.0 {
                panic!("Peer visible radius must be positive (or None for unlimited).");
            }
        }

        if let Some(voice_range) = self.voice_range {
            if !voice_range.is_finite() || voice_range <= 0.0 {
                panic!("Voice range must be positive and finite (or None for no voice).");
            }
            // A peer the client is never told about has no position to hear
            // the voice from.
            if self
                .peer_visible_radius
                .is_some_and(|peer_visible_radius| voice_range > peer_visible_radius)
            {
                panic!("Voice range must not exceed the peer visible radius.");
            }
        }

        if self.entity_motion_max_age_ms == 0 {
            panic!("Entity motion max age must be positive.");
        }

        for (name, ms) in [
            (
                "max_ticker_consult_ms_per_tick",
                self.max_ticker_consult_ms_per_tick,
            ),
            (
                "max_active_plan_ms_per_tick",
                self.max_active_plan_ms_per_tick,
            ),
            ("max_update_ms_per_tick", self.max_update_ms_per_tick),
        ] {
            if !ms.is_finite() || ms < 0.0 {
                panic!("{name} must be a finite, non-negative number of milliseconds, not {ms}.");
            }
        }

        if self.max_updates_per_batch == 0 {
            panic!("Max updates per batch must be positive.");
        }

        if self.max_active_updates_per_batch == 0 {
            panic!("Max active updates per batch must be positive.");
        }

        if self.entity_flush_base_bytes_per_tick == 0 {
            panic!("Entity flush base bytes per tick must be positive.");
        }

        if let Some(fixed_timestep) = &self.fixed_timestep {
            if let Err(error) = fixed_timestep.validate() {
                panic!("Invalid fixed_timestep config: {}", error);
            }
        }

        if let Some(lag_comp) = &self.lag_comp {
            if let Err(error) = lag_comp.validate() {
                panic!("Invalid lag_comp config: {}", error);
            }
            // Rewind is tick-anchored: without the deterministic fixed step the
            // ring's tick stamps are meaningless and "tick T" is ambiguous
            // across record and query. Reject the combination loudly.
            if self.fixed_timestep.is_none() {
                panic!("lag_comp requires fixed_timestep to be set (rewind is tick-anchored)");
            }
        }

        WorldConfig {
            max_clients: self.max_clients,
            chunk_size: self.chunk_size,
            sub_chunks: self.sub_chunks,
            max_height: self.max_height,
            max_light_level: self.max_light_level,
            max_chunks_per_tick: self.max_chunks_per_tick,
            max_updates_per_tick: self.max_updates_per_tick,
            max_update_ms_per_tick: self.max_update_ms_per_tick,
            max_updates_per_batch: self.max_updates_per_batch,
            max_active_updates_per_batch: self.max_active_updates_per_batch,
            max_active_updates_per_tick: self.max_active_updates_per_tick,
            max_ticker_consult_ms_per_tick: self.max_ticker_consult_ms_per_tick,
            max_active_plan_ms_per_tick: self.max_active_plan_ms_per_tick,
            random_tick_speed: self.random_tick_speed,
            max_random_ticks_per_tick: self.max_random_ticks_per_tick,
            max_response_per_tick: self.max_response_per_tick,
            max_saves_per_tick: self.max_saves_per_tick,
            max_save_retries: self.max_save_retries,
            chunk_eviction_idle_ms: self.chunk_eviction_idle_ms,
            max_resident_chunks: self.max_resident_chunks,
            time_per_day: self.time_per_day,
            water_level: self.water_level,
            seed: self.seed,
            min_chunk: self.min_chunk,
            max_chunk: self.max_chunk,
            default_time: self.default_time.max(0.0).min(self.time_per_day as f32),
            preload: self.preload,
            preload_radius: {
                let mut radius = self.preload_radius;
                if let Some(max) = self.max_preload_radius {
                    if radius > max {
                        log::warn!(
                            "Clamping preload_radius {} → {} (max_preload_radius); \
                             large preloads before/while HTTP is accepting can wedge \
                             small hosts — prefer bind-before-preload + a bounded radius",
                            radius,
                            max
                        );
                        radius = max;
                    }
                }
                radius
            },
            max_preload_radius: self.max_preload_radius,
            air_drag: self.air_drag,
            fluid_drag: self.fluid_drag,
            fluid_density: self.fluid_density,
            gravity: self.gravity,
            min_bounce_impulse: self.min_bounce_impulse,
            collision_repulsion: self.collision_repulsion,
            does_tick_time: self.does_tick_time,
            hibernation_interval_ms: self.hibernation_interval_ms,
            world_step_ms: self.world_step_ms,
            max_catch_up_steps: self.max_catch_up_steps,
            max_catch_up_debt_secs: self.max_catch_up_debt_secs,
            max_random_tick_catch_up_ticks: self.max_random_tick_catch_up_ticks,
            max_random_tick_catch_up_per_tick: self.max_random_tick_catch_up_per_tick,
            client_collision_repulsion: self.client_collision_repulsion,
            terrain: self.terrain,
            saving: self.saving,
            save_dir,
            save_interval: self.save_interval,
            command_symbol: self.command_symbol,
            chat_history_capacity: self.chat_history_capacity,
            chat_log_dir,
            save_entities: self.save_entities,
            save_pristine_chunks: self.save_pristine_chunks,
            client_only_meshing: self.client_only_meshing,
            chunk_scoped_block_entities: self.chunk_scoped_block_entities,
            incremental_entity_index: self.incremental_entity_index,
            indexed_light_propagation: self.indexed_light_propagation,
            entity_visible_radius,
            entity_release_radius,
            entity_keep_alive_interval: self.entity_keep_alive_interval,
            on_request_metadata_keys: self.on_request_metadata_keys,
            entity_motion_max_age_ms: self.entity_motion_max_age_ms,
            entity_flush_base_bytes_per_tick: self.entity_flush_base_bytes_per_tick,
            peer_visible_radius: self.peer_visible_radius,
            voice_range: self.voice_range,
            fixed_timestep: self.fixed_timestep,
            lag_comp: self.lag_comp,
            far_terrain: None,
        }
    }
}

#[cfg(test)]
mod save_root_tests {
    use super::rooted_save_dir;
    use std::ffi::OsStr;

    #[test]
    fn without_a_root_a_save_dir_is_left_as_configured() {
        assert_eq!(rooted_save_dir("worlds/hub".to_owned(), None), "worlds/hub");
        assert_eq!(
            rooted_save_dir("worlds/hub".to_owned(), Some(OsStr::new(""))),
            "worlds/hub"
        );
    }

    #[test]
    fn a_root_moves_relative_save_dirs_and_nothing_else() {
        let root = Some(OsStr::new("/tmp/instance-7"));
        assert_eq!(
            rooted_save_dir("worlds/hub".to_owned(), root),
            "/tmp/instance-7/worlds/hub"
        );
        // An unsaved world has no directory to move.
        assert_eq!(rooted_save_dir(String::new(), root), "");
        // A test's own temp directory is absolute and stays where it is.
        assert_eq!(
            rooted_save_dir("/var/tmp/case".to_owned(), root),
            "/var/tmp/case"
        );
    }
}

#[cfg(test)]
mod preload_budget_tests {
    use super::*;

    #[test]
    fn max_preload_radius_clamps_configured_radius() {
        let config = WorldConfig::new()
            .preload(true)
            .preload_radius(8)
            .max_preload_radius(Some(2))
            .build();
        assert_eq!(config.preload_radius, 2);
        assert_eq!(config.max_preload_radius, Some(2));
    }

    #[test]
    fn max_preload_radius_none_keeps_large_radius() {
        let config = WorldConfig::new()
            .preload(true)
            .preload_radius(8)
            .max_preload_radius(None)
            .build();
        assert_eq!(config.preload_radius, 8);
        assert_eq!(config.max_preload_radius, None);
    }
}

#[cfg(test)]
mod lag_comp_config_tests {
    use super::{FixedStepConfig, LagCompConfig, WorldConfig};

    fn fixed() -> FixedStepConfig {
        FixedStepConfig {
            hz: 60,
            max_catchup_steps: 5,
            seed: 1,
        }
    }

    fn lag() -> LagCompConfig {
        LagCompConfig {
            window_ms: 300,
            max_ticks: 18,
            dly_floor_ms: 0,
            dly_ceil_ms: 250,
        }
    }

    // Opt-in: None (default) is today's behavior — no ring.
    #[test]
    fn default_is_none_no_ring() {
        let config = WorldConfig::new().build();
        assert!(config.lag_comp.is_none());
    }

    // lag_comp requires the fixed step (tick-anchored rewind).
    #[test]
    #[should_panic(expected = "lag_comp requires fixed_timestep")]
    fn lag_comp_without_fixed_timestep_is_rejected() {
        WorldConfig::new().lag_comp(Some(lag())).build();
    }

    #[test]
    fn lag_comp_with_fixed_timestep_builds() {
        let config = WorldConfig::new()
            .fixed_timestep(Some(fixed()))
            .lag_comp(Some(lag()))
            .build();
        assert_eq!(config.lag_comp, Some(lag()));
    }

    #[test]
    #[should_panic(expected = "Invalid lag_comp config")]
    fn invalid_lag_comp_is_rejected() {
        WorldConfig::new()
            .fixed_timestep(Some(fixed()))
            .lag_comp(Some(LagCompConfig {
                window_ms: 0,
                max_ticks: 18,
                dly_floor_ms: 0,
                dly_ceil_ms: 250,
            }))
            .build();
    }
}
