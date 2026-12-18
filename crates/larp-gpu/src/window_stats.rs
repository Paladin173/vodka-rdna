use std::time::Instant;

use windows_sys::Win32::{
    Foundation::FILETIME,
    System::{
        Performance::{
            PDH_CSTATUS_NEW_DATA, PDH_CSTATUS_VALID_DATA, PDH_FMT_COUNTERVALUE_ITEM_W,
            PDH_FMT_DOUBLE, PDH_HCOUNTER, PDH_HQUERY, PDH_MORE_DATA, PdhAddEnglishCounterW,
            PdhCloseQuery, PdhCollectQueryData, PdhGetFormattedCounterArrayW, PdhOpenQueryW,
        },
        ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS},
        SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX},
        Threading::{
            ALL_PROCESSOR_GROUPS, GetActiveProcessorCount, GetCurrentProcess, GetCurrentProcessId,
            GetProcessTimes,
        },

    },
};

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(crate) struct Readings {
    pub(crate) cpu_percent: Option<f64>,
    pub(crate) ram: Option<(u64, u64)>,
    pub(crate) gpu_percent: Option<f64>,
    pub(crate) vram: Option<(u64, u64)>,
    pub(crate) resolution: Option<(u32, u32)>,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct FrameStats {
    pub(crate) fps: f64,
    pub(crate) frame_ms: f64,
    pub(crate) draws: f64,
    pub(crate) readings: Readings,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct MetricSelection {
    pub(crate) cpu: bool,
    pub(crate) ram: bool,
    pub(crate) gpu: bool,
    pub(crate) vram: bool,
    pub(crate) fps: bool,
    pub(crate) frame_time: bool,
    pub(crate) draws: bool,
    pub(crate) resolution: bool,
}

/// Everything but the GPU engine counter, which is opt-in: it is the costly
/// reading (a system-wide performance-counter query each second).
impl Default for MetricSelection {
    fn default() -> Self {
        Self {
            cpu: true,
            ram: true,
            gpu: false,
            vram: true,
            fps: true,
            frame_time: true,
            draws: true,
            resolution: true,
        }
    }
}

impl MetricSelection {
    pub(crate) fn from_env() -> Self {
        let selected = std::env::var("LARP_WINDOW_STATS_METRICS").ok();
        Self::from_metrics(selected.as_deref())
    }

    fn from_metrics(selected: Option<&str>) -> Self {
        let Some(selected) = selected else {
            return Self::default();
        };
        let enabled = |name: &str| {
            selected.split(',').any(|metric| metric.trim() == name)
        };
        Self {
            cpu: enabled("cpu"),
            ram: enabled("ram"),
            gpu: enabled("gpu"),
            vram: enabled("vram"),
            fps: enabled("fps"),
            frame_time: enabled("frame_time"),
            draws: enabled("draws"),
            resolution: enabled("resolution"),
        }
    }

    fn is_empty(self) -> bool {
        !self.cpu
            && !self.ram
            && !self.gpu
            && !self.vram
            && !self.fps
            && !self.frame_time
            && !self.draws
            && !self.resolution
    }
}

pub(crate) fn format_title(
    title: &str,
    show_stats: bool,
    metrics: MetricSelection,
    frame: FrameStats,
) -> String {
    if !show_stats {
        return title.to_owned();
    }
    if metrics.is_empty() {
        return title.to_owned();
    }

    let readings = frame.readings;
    let cpu = readings
        .cpu_percent
        .map_or_else(|| "--".to_owned(), |v| format!("{v:.0}%"));
    let gpu = readings
        .gpu_percent
        .map_or_else(|| "--".to_owned(), |v| format!("{v:.0}%"));
    let ram = format_memory(readings.ram);
    let vram = format_memory(readings.vram);
    let resolution = readings.resolution.map_or_else(
        || "--".to_owned(),
        |(width, height)| format!("{width}x{height}"),
    );

    let mut sections = Vec::new();
    let mut render = Vec::new();
    if metrics.fps {
        render.push(format!("{:.0} fps", frame.fps));
    }
    if metrics.frame_time {
        render.push(format!("{:.1} ms/frame", frame.frame_ms));
    }
    if metrics.draws {
        render.push(format!("{:.0} draws/frame", frame.draws));
    }
    if !render.is_empty() {
        sections.push(format!("VODKA {}", render.join(" ")));
    }

    let mut cpu_metrics = Vec::new();
    if metrics.cpu {
        cpu_metrics.push(format!("CPU {cpu}"));
    }
    if metrics.ram {
        cpu_metrics.push(format!("RAM {ram}"));
    }
    if !cpu_metrics.is_empty() {
        sections.push(cpu_metrics.join(" "));
    }

    let mut gpu_metrics = Vec::new();
    if metrics.gpu {
        gpu_metrics.push(format!("GPU {gpu}"));
    }
    if metrics.vram {
        gpu_metrics.push(format!("VRAM {vram}"));
    }
    if !gpu_metrics.is_empty() {
        sections.push(gpu_metrics.join(" "));
    }
    if metrics.resolution {
        sections.push(resolution);
    }

    format!("{title} | {}", sections.join(" | "))
}

fn format_memory(memory: Option<(u64, u64)>) -> String {
    const GIB: f64 = (1u64 << 30) as f64;
    memory.map_or_else(
        || "--".to_owned(),
        |(used, total)| {
            if total == 0 {
                return "--".to_owned();
            }
            format!(
                "{:.1}/{:.1} GB ({:.0}%)",
                used as f64 / GIB,
                total as f64 / GIB,
                used as f64 * 100.0 / total as f64
            )
        },
    )
}

type SampleRequest = (MetricSelection, Option<String>);

pub(crate) struct Worker {
    send: std::sync::mpsc::SyncSender<SampleRequest>,
    latest: std::sync::Arc<std::sync::Mutex<Readings>>,
    cached: Readings,
    disconnected: bool,
}

impl Worker {
    pub(crate) fn new() -> Option<Self> {
        Self::start(|| {
            let mut sampler = Sampler::new();
            move |metrics, luid: Option<&str>| sampler.sample(metrics, luid, None, None)
        })
    }

    fn start<F, S>(factory: F) -> Option<Self>
    where
        F: FnOnce() -> S + Send + 'static,
        S: FnMut(MetricSelection, Option<&str>) -> Readings,
    {
        let (send, receive) = std::sync::mpsc::sync_channel::<SampleRequest>(1);
        let latest = std::sync::Arc::new(std::sync::Mutex::new(Readings::default()));
        let result = latest.clone();
        if let Err(error) = std::thread::Builder::new()
            .name("larp-window-telemetry".into())
            .spawn(move || {
                let mut sample = factory();
                while let Ok((metrics, luid)) = receive.recv() {
                    let readings = sample(metrics, luid.as_deref());
                    *result.lock().unwrap_or_else(|error| error.into_inner()) = readings;
                }
            })
        {
            tracing::warn!(%error, "Could not start window telemetry worker");
            return None;
        }
        Some(Self { send, latest, cached: Readings::default(), disconnected: false })
    }

    pub(crate) fn sample(&mut self, metrics: MetricSelection, luid: Option<String>) -> Readings {
        if self.disconnected {
            return Readings::default();
        }
        if let Err(std::sync::mpsc::TrySendError::Disconnected(_)) = self.send.try_send((metrics, luid)) {
            tracing::warn!("Window telemetry worker stopped");
            self.disconnected = true;
            return Readings::default();
        }
        match self.latest.try_lock() {
            Ok(latest) => self.cached = *latest,
            Err(std::sync::TryLockError::Poisoned(error)) => self.cached = *error.into_inner(),
            Err(std::sync::TryLockError::WouldBlock) => {}
        }
        self.cached
    }
}

pub(crate) struct Sampler {
    previous_cpu: Option<(u64, Instant)>,
    gpu_luid: Option<String>,
    gpu_counter: Option<GpuCounter>,
}

impl Sampler {
    pub(crate) fn new() -> Self {
        Self {
            previous_cpu: None,
            gpu_luid: None,
            gpu_counter: None,
        }
    }

    pub(crate) fn sample(
        &mut self,
        metrics: MetricSelection,
        adapter_luid: Option<&str>,
        vram: Option<(u64, u64)>,
        resolution: Option<(u32, u32)>,
    ) -> Readings {
        if metrics.gpu && self.gpu_luid.as_deref() != adapter_luid {
            self.gpu_luid = adapter_luid.map(str::to_ascii_lowercase);
            self.gpu_counter = self.gpu_luid.as_deref().and_then(GpuCounter::new);
        } else if !metrics.gpu {
            self.gpu_luid = None;
            self.gpu_counter = None;
        }

        Readings {
            cpu_percent: metrics.cpu.then(|| self.process_cpu_percent()).flatten(),
            ram: metrics.ram.then(process_ram).flatten(),
            gpu_percent: metrics
                .gpu
                .then(|| self.gpu_counter.as_mut().and_then(GpuCounter::sample))
                .flatten(),
            vram: metrics.vram.then_some(vram).flatten(),
            resolution: metrics.resolution.then_some(resolution).flatten(),
        }
    }

    fn process_cpu_percent(&mut self) -> Option<f64> {
        let mut creation = FILETIME::default();
        let mut exit = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        // SAFETY: the pseudo-handle is valid and each FILETIME is writable.
        if unsafe {
            GetProcessTimes(
                GetCurrentProcess(),
                &mut creation,
                &mut exit,
                &mut kernel,
                &mut user,
            )
        } == 0
        {
            return None;
        }

        let cpu_time = filetime(kernel) + filetime(user);
        let now = Instant::now();
        let previous = self.previous_cpu.replace((cpu_time, now));
        previous.and_then(|(before, at)| {
            let elapsed = now.duration_since(at).as_secs_f64();
            let cores = logical_processors();
            (elapsed > 0.0).then(|| {
                (((cpu_time.saturating_sub(before) as f64 / 10_000_000.0) / elapsed / cores as f64)
                    * 100.0)
                    .clamp(0.0, 100.0)
            })
        })
    }
}

/// Every logical processor on the system, across processor groups, so the
/// reading matches Task Manager even when the process's affinity is narrower.
fn logical_processors() -> usize {
    // SAFETY: takes only a group number; ALL_PROCESSOR_GROUPS asks for the total.
    let count = unsafe { GetActiveProcessorCount(ALL_PROCESSOR_GROUPS) };
    if count > 0 {
        count as usize
    } else {
        std::thread::available_parallelism().map_or(1, |n| n.get())
    }
}

fn filetime(time: FILETIME) -> u64 {
    (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime)
}

fn process_ram() -> Option<(u64, u64)> {
    let mut usage = PROCESS_MEMORY_COUNTERS::default();
    usage.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
    // SAFETY: the pseudo-handle is valid and `usage` has the documented size.
    if unsafe { K32GetProcessMemoryInfo(GetCurrentProcess(), &mut usage, usage.cb) } == 0 {
        return None;
    }

    let mut memory = MEMORYSTATUSEX::default();
    memory.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
    // SAFETY: `memory` has the documented size and is writable.
    if unsafe { GlobalMemoryStatusEx(&mut memory) } == 0 || memory.ullTotalPhys == 0 {
        return None;
    }

    Some((usage.WorkingSetSize as u64, memory.ullTotalPhys))
}

struct GpuCounter {
    query: PDH_HQUERY,
    counter: PDH_HCOUNTER,
    process_id: u32,
    adapter_luid: String,
}

impl GpuCounter {
    fn new(adapter_luid: &str) -> Option<Self> {
        let mut query = std::ptr::null_mut();
        // SAFETY: PDH initializes the query handle through this out pointer.
        let status = unsafe { PdhOpenQueryW(std::ptr::null(), 0, &mut query) };
        if status != 0 || query.is_null() {
            tracing::debug!(status, "Could not open GPU performance counter query");
            return None;
        }

        let path: Vec<u16> = "\\GPU Engine(*)\\Utilization Percentage"
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        let mut counter = std::ptr::null_mut();
        // SAFETY: `path` is NUL-terminated and the output counter is writable.
        let status = unsafe { PdhAddEnglishCounterW(query, path.as_ptr(), 0, &mut counter) };
        if status != 0 || counter.is_null() {
            // SAFETY: `query` was successfully opened above.
            unsafe {
                PdhCloseQuery(query);
            }
            tracing::debug!(status, "Could not add GPU engine utilization counter");
            return None;
        }
        // SAFETY: primes the rate counter; the next read has an interval to measure.
        let status = unsafe { PdhCollectQueryData(query) };
        if status != 0 {
            // SAFETY: `query` was successfully opened above.
            unsafe {
                PdhCloseQuery(query);
            }
            tracing::debug!(status, "Could not prime GPU engine utilization counter");
            return None;
        }

        Some(Self {
            query,
            counter,
            process_id: unsafe { GetCurrentProcessId() },
            adapter_luid: adapter_luid.to_owned(),
        })
    }

    fn sample(&mut self) -> Option<f64> {
        // SAFETY: the query and counter remain valid until this object is dropped.
        if unsafe { PdhCollectQueryData(self.query) } != 0 {
            return None;
        }

        let mut bytes = 0;
        let mut count = 0;
        // SAFETY: a null buffer asks PDH for the required size.
        let status = unsafe {
            PdhGetFormattedCounterArrayW(
                self.counter,
                PDH_FMT_DOUBLE,
                &mut bytes,
                &mut count,
                std::ptr::null_mut(),
            )
        };
        if status != PDH_MORE_DATA || bytes == 0 {
            return None;
        }

        for _ in 0..2 {
            if bytes > 4 * 1024 * 1024 {
                tracing::debug!(bytes, "GPU engine counter result is unexpectedly large");
                return None;
            }
            let item_size = std::mem::size_of::<PDH_FMT_COUNTERVALUE_ITEM_W>();
            let mut items =
                vec![PDH_FMT_COUNTERVALUE_ITEM_W::default(); (bytes as usize).div_ceil(item_size)];
            let mut actual_bytes = bytes;
            let mut actual_count = count;
            // SAFETY: `items` is aligned and at least `bytes` long.
            let status = unsafe {
                PdhGetFormattedCounterArrayW(
                    self.counter,
                    PDH_FMT_DOUBLE,
                    &mut actual_bytes,
                    &mut actual_count,
                    items.as_mut_ptr(),
                )
            };
            if status == PDH_MORE_DATA {
                bytes = actual_bytes;
                count = actual_count;
                continue;
            }
            if status != 0 {
                return None;
            }

            let pid = format!("pid_{}_", self.process_id);
            let luid = self.adapter_luid.to_ascii_lowercase();
            let mut max = None::<f64>;
            for item in items.iter().take(actual_count as usize) {
                if item.szName.is_null()
                    || !matches!(
                        item.FmtValue.CStatus,
                        PDH_CSTATUS_VALID_DATA | PDH_CSTATUS_NEW_DATA
                    )
                {
                    continue;
                }
                // SAFETY: PDH returns a NUL-terminated instance name in the supplied buffer.
                let name = match unsafe { windows::core::PCWSTR(item.szName).to_string() } {
                    Ok(name) => name.to_ascii_lowercase(),
                    Err(_) => continue,
                };
                if !name.contains(&pid)
                    || !name.contains(&luid)
                    || !(name.contains("engtype_3d") || name.contains("engtype_compute"))
                {
                    continue;
                }
                // SAFETY: `CStatus` is valid and PDH was asked for a double value.
                let value = unsafe { item.FmtValue.Anonymous.doubleValue };
                if value.is_finite() {
                    max = Some(max.map_or(value, |current| current.max(value)));
                }
            }
            return max.map(|value| value.clamp(0.0, 100.0));
        }
        None
    }
}

impl Drop for GpuCounter {
    fn drop(&mut self) {
        // SAFETY: this object owns the successfully opened PDH query.
        unsafe {
            PdhCloseQuery(self.query);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slow_sampler_does_not_block_the_presenter() {
        let (entered_tx, entered_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let mut worker = Worker::start(move || {
            let mut release = Some(release_rx);
            move |_, _| {
                if let Some(release) = release.take() {
                    entered_tx.send(()).unwrap();
                    release.recv().unwrap();
                }
                Readings { gpu_percent: Some(42.0), ..Readings::default() }
            }
        }).unwrap();
        worker.sample(MetricSelection::default(), None);
        entered_rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap();

        let (returned_tx, returned_rx) = std::sync::mpsc::channel();
        let presenter = std::thread::spawn(move || {
            let result = worker.sample(MetricSelection::default(), None);
            returned_tx.send((result, worker)).unwrap();
        });
        let result = returned_rx.recv_timeout(std::time::Duration::from_secs(2));
        release_tx.send(()).unwrap();
        presenter.join().unwrap();
        let (initial, mut worker) = result.unwrap();
        assert_eq!(initial.gpu_percent, None);
        let deadline = Instant::now() + std::time::Duration::from_secs(5);
        while worker.sample(MetricSelection::default(), None).gpu_percent != Some(42.0) {
            assert!(Instant::now() < deadline, "completed sample was not published");
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }

    #[test]
    fn gpu_sampling_is_opt_in() {
        assert!(!MetricSelection::default().gpu);
        assert!(!MetricSelection::from_metrics(None).gpu);
        assert!(MetricSelection::from_metrics(Some("gpu")).gpu);
    }

    #[test]
    fn process_ram_reports_a_working_set_inside_physical_memory() {
        let (used, total) = process_ram().expect("the process can read its own memory");
        assert!(used > 0 && used <= total, "used {used} of {total}");
    }

    #[test]
    fn sampler_reads_cpu_after_a_first_interval_and_respects_the_selection() {
        let mut sampler = Sampler::new();
        let only_cpu = MetricSelection {
            cpu: true,
            ram: false,
            gpu: false,
            vram: false,
            fps: false,
            frame_time: false,
            draws: false,
            resolution: false,
        };
        // The first reading has no interval to measure yet.
        let first = sampler.sample(only_cpu, None, Some((1, 2)), Some((3, 4)));
        assert_eq!(first, Readings::default());

        let spin = Instant::now();
        while spin.elapsed() < std::time::Duration::from_millis(60) {
            std::hint::black_box(spin.elapsed());
        }
        let second = sampler.sample(only_cpu, None, Some((1, 2)), Some((3, 4)));
        let cpu = second.cpu_percent.expect("a second reading has an interval");
        assert!((0.0..=100.0).contains(&cpu), "cpu {cpu}");
        assert_eq!((second.ram, second.gpu_percent, second.vram, second.resolution), (None, None, None, None));
    }

    #[test]
    fn gpu_counter_is_absent_or_in_range() {
        // PDH may be unavailable (no GPU engine counters, a service-less
        // session); either outcome is fine, but a value must be a percentage.
        let Some(mut counter) = GpuCounter::new("luid_0x00000000_0x00000000") else {
            return;
        };
        std::thread::sleep(std::time::Duration::from_millis(50));
        // No engine of this process belongs to that adapter, so there is no reading.
        assert_eq!(counter.sample(), None);
    }

    #[test]
    fn caption_contains_requested_stats_and_game_name() {
        let gib = 1u64 << 30;
        let frame = FrameStats {
            fps: 60.0,
            frame_ms: 16.67,
            draws: 1074.0,
            readings: Readings {
                cpu_percent: Some(40.0),
                ram: Some((8 * gib, 32 * gib)),
                gpu_percent: Some(92.0),
                vram: Some((12 * gib, 24 * gib)),
                resolution: Some((2560, 1440)),
            },
        };

        assert_eq!(
            format_title(
                "GTA6-testing",
                true,
                MetricSelection { gpu: true, ..MetricSelection::default() },
                frame
            ),
            "GTA6-testing | VODKA 60 fps 16.7 ms/frame 1074 draws/frame | CPU 40% RAM 8.0/32.0 GB (25%) | GPU 92% VRAM 12.0/24.0 GB (50%) | 2560x1440"
        );
    }

    #[test]
    fn caption_includes_only_selected_metrics() {
        let frame = FrameStats {
            fps: 60.0,
            frame_ms: 16.67,
            draws: 1074.0,
            readings: Readings::default(),
        };
        let metrics = MetricSelection {
            fps: true,
            frame_time: false,
            draws: true,
            resolution: false,
            cpu: false,
            ram: false,
            gpu: false,
            vram: false,
        };

        assert_eq!(
            format_title("GTA6-testing", true, metrics, frame),
            "GTA6-testing | VODKA 60 fps 1074 draws/frame"
        );
    }

    #[test]
    fn parses_the_launcher_metric_selection() {
        assert_eq!(
            MetricSelection::from_metrics(Some("ram,vram,frame_time,resolution")),
            MetricSelection {
                cpu: false,
                ram: true,
                gpu: false,
                vram: true,
                fps: false,
                frame_time: true,
                draws: false,
                resolution: true,
            }
        );
        assert_eq!(MetricSelection::from_metrics(None), MetricSelection::default());
        assert!(MetricSelection::from_metrics(Some("")).is_empty());
    }

    #[test]
    fn selecting_no_metrics_leaves_only_the_custom_title() {
        let frame = FrameStats {
            fps: 60.0,
            frame_ms: 16.67,
            draws: 1074.0,
            readings: Readings::default(),
        };
        let metrics = MetricSelection {
            cpu: false,
            ram: false,
            gpu: false,
            vram: false,
            fps: false,
            frame_time: false,
            draws: false,
            resolution: false,
        };

        assert_eq!(
            format_title("GTA6-testing", true, metrics, frame),
            "GTA6-testing"
        );
    }

    #[test]
    fn disabling_stats_leaves_only_the_custom_title() {
        let frame = FrameStats {
            fps: 60.0,
            frame_ms: 16.67,
            draws: 1074.0,
            readings: Readings::default(),
        };

        assert_eq!(
            format_title("GTA VI", false, MetricSelection::default(), frame),
            "GTA VI"
        );
    }
}
