use hashbrown::HashMap;
use lazy_static::lazy_static;
use serde::Serialize;
use specs::{DispatcherBuilder, ReadExpect, System, SystemData, World};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex, RwLock};
use std::time::Instant;

const MAX_SAMPLES: usize = 100;

/// A timed sample as it used to be stored. Kept for API compatibility; the
/// profiler now stores bare durations (no per-sample wall-clock read).
#[derive(Clone, Serialize)]
pub struct SystemSample {
    pub duration_ms: f64,
    pub timestamp: u64,
}

// TODO(server-tick doc §6.2): replace the last-100-samples window with
// per-system log-bucket histograms over 10 s / 60 s windows (p95/p99/max).
#[derive(Default)]
pub struct SystemTimings {
    samples: HashMap<String, VecDeque<f64>>,
    registrations: usize,
}

impl SystemTimings {
    pub fn record(&mut self, name: &str, duration_ms: f64) {
        // Hot path: every system of every world lands here every tick, so a
        // hit must not allocate; `entry_ref` only builds the key `String`
        // on the first sample of each system name.
        let samples = self
            .samples
            .entry_ref(name)
            .or_insert_with(|| VecDeque::with_capacity(MAX_SAMPLES));
        if samples.len() >= MAX_SAMPLES {
            samples.pop_front();
        }
        samples.push_back(duration_ms);
    }

    pub fn get_summary(&self) -> HashMap<String, SystemStats> {
        self.samples
            .iter()
            .map(|(name, samples)| {
                let durations: Vec<f64> = samples.iter().copied().collect();
                let avg = durations.iter().sum::<f64>() / durations.len() as f64;
                let max = durations.iter().cloned().fold(0.0, f64::max);
                let min = durations.iter().cloned().fold(f64::MAX, f64::min);
                (
                    name.clone(),
                    SystemStats {
                        avg,
                        max,
                        min,
                        samples: durations.len(),
                    },
                )
            })
            .collect()
    }

    pub fn clear(&mut self) {
        self.samples.clear();
    }
}

#[derive(Serialize)]
pub struct SystemStats {
    pub avg: f64,
    pub max: f64,
    pub min: f64,
    pub samples: usize,
}

type WorldTimingsMap = HashMap<String, Arc<Mutex<SystemTimings>>>;

lazy_static! {
    pub static ref WORLD_TIMINGS: Arc<RwLock<WorldTimingsMap>> =
        Arc::new(RwLock::new(HashMap::new()));
}

fn world_timings(world_name: &str) -> Arc<Mutex<SystemTimings>> {
    if let Some(timings) = WORLD_TIMINGS
        .read()
        .ok()
        .and_then(|map| map.get(world_name).cloned())
    {
        return timings;
    }
    let mut map = WORLD_TIMINGS.write().unwrap_or_else(|e| e.into_inner());
    map.entry(world_name.to_string()).or_default().clone()
}

pub fn record_timing(world_name: &str, system_name: &str, duration_ms: f64) {
    // One lock per world, found through a read lock that all worlds share
    // without contention. The old single write lock serialized every system
    // of every world tick (tens of thousands of acquisitions a second) and
    // the contended handoffs burned cores at idle.
    let timings = world_timings(world_name);
    let mut timings = timings.lock().unwrap_or_else(|e| e.into_inner());
    timings.record(system_name, duration_ms);
}

#[derive(Clone)]
pub struct WorldTimingContext {
    pub world_name: Arc<String>,
    registration: Arc<Registration>,
}

// Readers, in-flight timers and clones of the public name can outlive a
// world. Only actual registrations keep a slot in the global table.
struct Registration {
    name: Arc<String>,
    timings: Arc<Mutex<SystemTimings>>,
}

impl Drop for Registration {
    fn drop(&mut self) {
        let mut map = WORLD_TIMINGS.write().unwrap_or_else(|e| e.into_inner());
        let mut data = self.timings.lock().unwrap_or_else(|e| e.into_inner());
        data.registrations -= 1;
        if data.registrations == 0
            && map
                .get(self.name.as_str())
                .is_some_and(|slot| Arc::ptr_eq(slot, &self.timings))
        {
            map.remove(self.name.as_str());
        }
    }
}

impl WorldTimingContext {
    pub fn new(world_name: &str) -> Self {
        let mut map = WORLD_TIMINGS.write().unwrap_or_else(|e| e.into_inner());
        let timings = map.entry(world_name.to_owned()).or_default().clone();
        timings
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .registrations += 1;
        let name = Arc::new(world_name.to_owned());
        Self {
            world_name: name.clone(),
            registration: Arc::new(Registration { name, timings }),
        }
    }

    pub fn timer(&self, name: &'static str) -> WorldSystemTimer {
        WorldSystemTimer {
            name,
            timings: self.registration.timings.clone(),
            start: Instant::now(),
        }
    }
}

pub struct WorldSystemTimer {
    name: &'static str,
    timings: Arc<Mutex<SystemTimings>>,
    start: Instant,
}

impl WorldSystemTimer {
    pub fn elapsed_ms(&self) -> f64 {
        self.start.elapsed().as_secs_f64() * 1000.0
    }
}

impl Drop for WorldSystemTimer {
    fn drop(&mut self) {
        let elapsed = self.start.elapsed();
        // Feeds the slow-tick flight recorder's "costliest systems this tick".
        super::tick_stats::note_system_time(self.name, elapsed);
        self.timings
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .record(self.name, elapsed.as_secs_f64() * 1000.0);
    }
}

pub struct SystemTimer {
    name: &'static str,
    start: Instant,
}

impl SystemTimer {
    pub fn new(name: &'static str) -> Self {
        Self {
            name,
            start: Instant::now(),
        }
    }

    pub fn elapsed_ms(&self) -> f64 {
        self.start.elapsed().as_secs_f64() * 1000.0
    }

    pub fn name(&self) -> &'static str {
        self.name
    }
}

pub fn get_timing_summary_for_world(world_name: &str) -> HashMap<String, SystemStats> {
    WORLD_TIMINGS
        .read()
        .ok()
        .and_then(|wt| wt.get(world_name).cloned())
        .map(|t| t.lock().unwrap_or_else(|e| e.into_inner()).get_summary())
        .unwrap_or_default()
}

pub fn get_all_world_names() -> Vec<String> {
    WORLD_TIMINGS
        .read()
        .map(|wt| wt.keys().cloned().collect())
        .unwrap_or_default()
}

pub fn clear_timing_data_for_world(world_name: &str) {
    let timings = WORLD_TIMINGS
        .read()
        .ok()
        .and_then(|wt| wt.get(world_name).cloned());
    if let Some(timings) = timings {
        timings.lock().unwrap_or_else(|e| e.into_inner()).clear();
    }
}

/// Wraps a system so its `run` duration is recorded under `name` every tick.
///
/// Applied automatically by [`TimedDispatcherBuilder`], so individual systems
/// never need to fetch [`WorldTimingContext`] or start their own timer.
pub struct TimedSystem<T> {
    inner: T,
    name: &'static str,
}

impl<T> TimedSystem<T> {
    pub fn new(inner: T, name: &'static str) -> Self {
        Self { inner, name }
    }
}

impl<'a, T> System<'a> for TimedSystem<T>
where
    T: System<'a>,
    T::SystemData: SystemData<'a>,
{
    type SystemData = (ReadExpect<'a, WorldTimingContext>, T::SystemData);

    fn run(&mut self, (timing, data): Self::SystemData) {
        let _timer = timing.timer(self.name);
        self.inner.run(data);
    }

    fn setup(&mut self, world: &mut World) {
        self.inner.setup(world);
    }
}

/// Drop-in replacement for specs' [`DispatcherBuilder`] that times every system.
///
/// Registration only happens through [`with`](Self::with), which wraps the
/// system in a [`TimedSystem`]. There is no path to register an unwrapped
/// system, so no system can be left out of the profiler.
pub struct TimedDispatcherBuilder<'a, 'b> {
    inner: DispatcherBuilder<'a, 'b>,
}

impl<'a, 'b> Default for TimedDispatcherBuilder<'a, 'b> {
    fn default() -> Self {
        Self::new()
    }
}

impl<'a, 'b> TimedDispatcherBuilder<'a, 'b> {
    pub fn new() -> Self {
        Self {
            inner: DispatcherBuilder::new(),
        }
    }

    pub fn with<T>(mut self, system: T, name: &'static str, dep: &[&str]) -> Self
    where
        T: for<'c> System<'c> + Send + 'a,
        for<'c> <T as System<'c>>::SystemData: SystemData<'c>,
    {
        self.inner = self.inner.with(TimedSystem::new(system, name), name, dep);
        self
    }

    pub fn into_inner(self) -> DispatcherBuilder<'a, 'b> {
        self.inner
    }
}
