use std::path::Path;

use serde::Serialize;

use crate::presets::{self, MIN_AMD_DRIVER_STR};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hardware {
    pub gpu: Option<String>,
    pub vendor_id: Option<u32>,
    /// Adapter name selected for this executable, when it can be identified.
    pub game_gpu: Option<String>,
    pub game_vendor_id: Option<u32>,
    /// `game_vendor_id` is the high-performance adapter's vendor, assumed because the adapters
    /// disagree and the game has no explicit Windows GPU preference.
    pub game_gpu_assumed: bool,
    pub amd_adapter_present: bool,
    pub nvidia_adapter_present: bool,
    pub intel_adapter_present: bool,
    /// An AMD Radeon RX 9000 (RDNA 4) card ([`is_rdna4`]).
    pub rdna4: bool,
    pub vram_bytes: Option<usize>,
    pub ram_bytes: Option<u64>,
    pub amd_driver: Option<String>,
    pub amd_driver_ok: bool,
    pub min_amd_driver: &'static str,
    pub max_preset: &'static str,
    pub logical_cores: usize,
    pub cpu: Cpu,
    pub os: String,
}

impl Hardware {
    pub fn amd_driver_blocked(&self) -> bool {
        should_block_amd_driver(
            self.game_vendor_id,
            self.vendor_id,
            self.amd_adapter_present,
            self.amd_driver_ok,
        )
    }
}

/// The CPU as the game sizes its pipeline and shader compile workers by
/// (`larp_core::cpu`): name, core design, cores and compute class.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Cpu {
    /// The marketing name, `None` when the CPU reports none.
    pub name: Option<String>,
    /// The core design (`Zen4`, `AlderLake`, `Unknown`).
    pub arch: String,
    pub p_cores: usize,
    pub e_cores: usize,
    pub threads: usize,
    /// Throughput in Zen 3 core equivalents, one decimal.
    pub compute: f32,
    /// `low`, `mid`, `high` or `enthusiast`.
    pub tier: &'static str,
}

pub fn cpu() -> Cpu {
    use larp_core::cpu::Tier;
    let p = larp_core::cpu::profile();
    let compute = p.compute();
    let t = &p.topology;
    Cpu {
        name: (!p.brand.is_empty()).then(|| p.brand.clone()),
        arch: format!("{:?}", p.arch),
        p_cores: t.p_cores,
        e_cores: t.e_cores,
        threads: t.logical,
        compute: (compute.total() * 10.0).round() / 10.0,
        tier: match compute.tier() {
            Tier::Low => "low",
            Tier::Mid => "mid",
            Tier::High => "high",
            Tier::Enthusiast => "enthusiast",
        },
    }
}

/// The game's memory tuning turned on by default on an RDNA 4 card: the
/// kept mip textures trimmed in steps with small ones last
/// (`LARP_SMART_TRIM`), and fine ones unseen for a second dropped early
/// (`LARP_VIEW_RESIDENCY`). From the jaxe fork, which turns them on for
/// RDNA 4 only. A value the player set (their environment or the custom
/// environment variables) wins.
pub const RDNA4_MEMORY_ENV: &[(&str, &str)] = &[("LARP_SMART_TRIM", "1"), ("LARP_VIEW_RESIDENCY", "1")];

/// Whether the adapter is an AMD RDNA 4 card: AMD's vendor ID and a name of
/// the RX 9000 series ("Radeon RX 9070 XT", "RX 9060 XT") or of the
/// workstation R9000 series ("Radeon AI PRO R9700").
pub fn is_rdna4(vendor_id: Option<u32>, gpu: Option<&str>) -> bool {
    if vendor_id != Some(0x1002) {
        return false;
    }
    let Some(gpu) = gpu else { return false };
    let upper = gpu.to_ascii_uppercase();
    // "RX" or "R" then optional spaces, then 9 and three more digits.
    let series = |prefix: &str| {
        upper.match_indices(prefix).any(|(at, _)| {
            let before_ok = upper[..at].chars().next_back().is_none_or(|c| !c.is_ascii_alphanumeric());
            let rest = upper[at + prefix.len()..].trim_start();
            let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
            before_ok && digits.len() == 4 && digits.starts_with('9')
        })
    };
    series("RX") || series("R")
}

#[cfg(windows)]
fn query_reg_output(args: &[&str]) -> Option<String> {
    let out = crate::process::command("reg.exe").args(args).output().ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).into_owned())
}

#[cfg(windows)]
fn extract_reg_value(section: &str, name: &str) -> Option<String> {
    section.lines().find_map(|line| {
        let line = line.trim();
        // Windows paths are case-insensitive: a preference saved with other casing still matches.
        let (head, rest) = (line.get(..name.len())?, line.get(name.len()..)?);
        if !head.eq_ignore_ascii_case(name) || !rest.starts_with(char::is_whitespace) {
            return None;
        }
        let rest = rest.trim_start();
        let (_kind, data) = rest.split_once(char::is_whitespace)?;
        let val = data.trim();
        (!val.is_empty()).then(|| val.to_owned())
    })
}

#[cfg(any(windows, test))]
type DriverVersion = ((u32, u32, u32), String);

#[cfg(any(windows, test))]
fn newest(current: Option<DriverVersion>, candidate: DriverVersion) -> DriverVersion {
    match current {
        Some(previous) if previous.0 >= candidate.0 => previous,
        _ => candidate,
    }
}

/// Reads the installed AMD Adrenalin software version (e.g. `"26.11.2"`) from Windows registry.
/// Prefers the display adapter subkey matching `gpu_name`, then any AMD display adapter subkey
/// (highest version), then `HKLM\SOFTWARE\AMD\CN`.
#[cfg(windows)]
pub fn detect_amd_driver(gpu_name: Option<&str>) -> Option<String> {
    const DISPLAY_CLASS: &str =
        r"HKLM\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}";

    let mut matched = None;
    let mut best_any = None;

    if let Some(output) = query_reg_output(&["query", DISPLAY_CLASS, "/s", "/v", "RadeonSoftwareVersion"]) {
        let mut current_key = String::new();
        for line in output.lines() {
            let trimmed = line.trim();
            if trimmed.starts_with("HKEY_") {
                current_key = trimmed.to_owned();
                continue;
            }
            if let Some(ver) = extract_reg_value(trimmed, "RadeonSoftwareVersion") {
                if let Some(parsed) = presets::parse_amd_driver_version(&ver) {
                    if let Some(target_gpu) = gpu_name
                        && !current_key.is_empty()
                        && let Some(desc_out) =
                            query_reg_output(&["query", &current_key, "/v", "DriverDesc"])
                        && let Some(desc) = extract_reg_value(&desc_out, "DriverDesc")
                        && desc.eq_ignore_ascii_case(target_gpu)
                    {
                        matched = Some(newest(matched, (parsed, ver.clone())));
                    }
                    best_any = Some(newest(best_any, (parsed, ver)));
                }
            }
        }
    }

    if let Some((_, ver)) = matched.or(best_any) {
        return Some(ver);
    }

    query_reg_output(&["query", r"HKLM\SOFTWARE\AMD\CN", "/v", "RadeonSoftwareVersion"])
        .and_then(|out| extract_reg_value(&out, "RadeonSoftwareVersion"))
}

#[cfg(not(windows))]
pub fn detect_amd_driver(_gpu_name: Option<&str>) -> Option<String> {
    None
}

#[cfg(any(windows, test))]
fn parse_gpu_preference(value: &str) -> Option<u32> {
    value.split(';').find_map(|part| {
        let preference = part.trim().strip_prefix("GpuPreference=")?.parse().ok()?;
        matches!(preference, 1 | 2).then_some(preference)
    })
}

/// The configured per-executable Windows GPU preference (1: power saving, 2: high performance).
#[cfg(windows)]
pub fn gpu_preference(game_exe: &Path) -> Option<u32> {
    const GPU_PREFS_KEY: &str = r"HKCU\Software\Microsoft\DirectX\UserGpuPreferences";
    let value_name = game_exe.to_string_lossy();
    // No game executable is configured yet: there is no per-exe preference to read.
    if value_name.is_empty() {
        return None;
    }
    query_reg_output(&["query", GPU_PREFS_KEY, "/v", value_name.as_ref()])
        .and_then(|out| extract_reg_value(&out, value_name.as_ref()))
        .and_then(|value| parse_gpu_preference(&value))
}

#[cfg(not(windows))]
pub fn gpu_preference(_game_exe: &Path) -> Option<u32> {
    None
}

#[cfg(any(windows, test))]
fn common_adapter_vendor(vendors: &[u32]) -> Option<u32> {
    let first = *vendors.first()?;
    vendors.iter().all(|vendor| *vendor == first).then_some(first)
}

/// Index of the adapter with the most dedicated memory among those of `vendor`, given
/// `(vendor id, dedicated memory)` pairs. `None` when the vendor is unknown or has no adapter.
#[cfg(any(windows, test))]
fn largest_adapter_of_vendor(adapters: &[(u32, usize)], vendor: Option<u32>) -> Option<usize> {
    let vendor = vendor?;
    adapters
        .iter()
        .enumerate()
        .filter(|(_, (adapter_vendor, _))| *adapter_vendor == vendor)
        .max_by_key(|(_, (_, memory))| *memory)
        .map(|(index, _)| index)
}

#[cfg(any(windows, test))]
fn resolve_game_vendor(vendors: &[u32], preferred_vendor: Option<u32>) -> Option<u32> {
    preferred_vendor
        .filter(|vendor| vendors.contains(vendor))
        .or_else(|| common_adapter_vendor(vendors))
}

/// The game vendor, and whether it was assumed. An explicit preference or one common vendor
/// is certain; otherwise (mixed adapters, no preference) the high-performance adapter's vendor is
/// assumed, as Windows and D3D12 pick it on hybrid laptops, so an RTX + iGPU laptop is not
/// treated as having no usable NVIDIA GPU.
#[cfg(any(windows, test))]
fn resolve_game_vendor_or_assume(
    vendors: &[u32],
    preferred_vendor: Option<u32>,
    high_performance_vendor: Option<u32>,
) -> (Option<u32>, bool) {
    if let Some(vendor) = resolve_game_vendor(vendors, preferred_vendor) {
        return (Some(vendor), false);
    }
    match high_performance_vendor.filter(|vendor| vendors.contains(vendor)) {
        Some(vendor) => (Some(vendor), true),
        None => (None, false),
    }
}

/// Whether the AMD driver gate applies. It follows the GPU the game is expected to use: AMD
/// (explicit, common or assumed high-performance vendor), or an unresolved vendor with an AMD
/// adapter present. An RTX + Radeon-iGPU laptop is not held back by the iGPU's driver.
fn should_block_amd_driver(
    game_vendor_id: Option<u32>,
    primary_vendor_id: Option<u32>,
    amd_adapter_present: bool,
    amd_driver_ok: bool,
) -> bool {
    let may_use_amd = game_vendor_id == Some(0x1002)
        || (game_vendor_id.is_none()
            && (amd_adapter_present || primary_vendor_id == Some(0x1002)));
    may_use_amd && !amd_driver_ok
}

#[cfg(windows)]
struct GameGpuDetection {
    gpu: Option<String>,
    vendor_id: Option<u32>,
    assumed: bool,
    vram_bytes: Option<usize>,
    amd_adapter_present: bool,
    nvidia_adapter_present: bool,
    intel_adapter_present: bool,
}

#[cfg(windows)]
fn detect_game_gpu(game_exe: &Path) -> Option<GameGpuDetection> {
    use windows::{
        Win32::Graphics::Dxgi::{
            CreateDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE, DXGI_ERROR_NOT_FOUND,
            DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE, DXGI_GPU_PREFERENCE_MINIMUM_POWER, IDXGIAdapter1,
            IDXGIFactory1, IDXGIFactory6,
        },
        core::Interface,
    };

    let preference = gpu_preference(game_exe);
    // SAFETY: DXGI returns owned COM interfaces and adapter descriptors; no raw pointers escape
    // this block, and each interface stays alive for the duration of its query.
    let (adapters, preferred_adapter, high_performance_adapter) = unsafe {
        let factory: IDXGIFactory1 = CreateDXGIFactory1().ok()?;
        let mut adapters = Vec::new();
        for index in 0.. {
            let adapter = match factory.EnumAdapters1(index) {
                Ok(adapter) => adapter,
                Err(error) if error.code() == DXGI_ERROR_NOT_FOUND => break,
                Err(_) => return None,
            };
            let desc = adapter.GetDesc1().ok()?;
            if desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 == 0
                && (desc.DedicatedVideoMemory > 0
                    || matches!(desc.VendorId, 0x10de | 0x1002 | 0x8086))
            {
                adapters.push(desc);
            }
        }
        let factory6: Option<IDXGIFactory6> = factory.cast().ok();
        let first_real = |preference| {
            let factory6 = factory6.as_ref()?;
            (0..)
                .map_while(|index| {
                    factory6
                        .EnumAdapterByGpuPreference::<IDXGIAdapter1>(index, preference)
                        .ok()
                })
                .filter_map(|adapter| adapter.GetDesc1().ok())
                .find(|desc| {
                    desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 == 0
                        && (desc.DedicatedVideoMemory > 0
                            || matches!(desc.VendorId, 0x10de | 0x1002 | 0x8086))
                })
        };
        let preferred = preference.and_then(|preference| match preference {
            1 => first_real(DXGI_GPU_PREFERENCE_MINIMUM_POWER),
            2 => first_real(DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE),
            _ => None,
        });
        let high_performance = first_real(DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE);
        (adapters, preferred, high_performance)
    };
    let vendors: Vec<_> = adapters.iter().map(|adapter| adapter.VendorId).collect();
    let (vendor_id, assumed) = resolve_game_vendor_or_assume(
        &vendors,
        preference.and_then(|_| preferred_adapter.as_ref().map(|adapter| adapter.VendorId)),
        high_performance_adapter.as_ref().map(|adapter| adapter.VendorId),
    );
    // Explicit preference first. Otherwise, with one vendor across every adapter (for example an
    // AMD iGPU plus an AMD dGPU), report the adapter with the most dedicated memory so the name,
    // VRAM and preset tier describe a real game GPU. With mixed vendors, use the assumed
    // high-performance adapter.
    let selected = preferred_adapter.as_ref().or_else(|| {
        if assumed {
            return high_performance_adapter.as_ref();
        }
        let memory: Vec<_> = adapters
            .iter()
            .map(|adapter| (adapter.VendorId, adapter.DedicatedVideoMemory))
            .collect();
        largest_adapter_of_vendor(&memory, vendor_id).map(|index| &adapters[index])
    });
    let gpu = selected.map(|adapter| {
        String::from_utf16_lossy(&adapter.Description)
            .trim_end_matches('\0')
            .to_owned()
    });
    let vram_bytes = selected.map(|adapter| adapter.DedicatedVideoMemory);
    Some(GameGpuDetection {
        gpu,
        vendor_id,
        assumed,
        vram_bytes,
        amd_adapter_present: vendors.contains(&0x1002),
        nvidia_adapter_present: vendors.contains(&0x10de),
        intel_adapter_present: vendors.contains(&0x8086),
    })
}

/// Resolves the game GPU from its explicit Windows preference, or identifies a vendor
/// only when all available adapters agree.
#[cfg(windows)]
pub fn detect_for_game(game_exe: &Path) -> Hardware {
    let mut hardware = detect();
    if let Some(detection) = detect_game_gpu(game_exe) {
        hardware.game_gpu = detection.gpu.clone();
        hardware.game_vendor_id = detection.vendor_id;
        hardware.game_gpu_assumed = detection.assumed;
        hardware.amd_adapter_present = detection.amd_adapter_present;
        hardware.nvidia_adapter_present = detection.nvidia_adapter_present;
        hardware.intel_adapter_present = detection.intel_adapter_present;
        if let (Some(gpu), Some(vendor_id), Some(vram_bytes)) =
            (detection.gpu, detection.vendor_id, detection.vram_bytes)
        {
            hardware.gpu = Some(gpu.clone());
            hardware.vendor_id = Some(vendor_id);
            hardware.vram_bytes = Some(vram_bytes);
            hardware.rdna4 = is_rdna4(Some(vendor_id), Some(&gpu));
            let vram_gb = vram_bytes as f64 / (1u64 << 30) as f64;
            let ram_gb = hardware.ram_bytes.unwrap_or(0) as f64 / (1u64 << 30) as f64;
            hardware.max_preset = presets::max_unlocked_tier(vram_gb, ram_gb).id();
        }
        if detection.amd_adapter_present {
            // `detect()` already read the driver when the primary adapter is AMD.
            if hardware.amd_driver.is_none() {
                hardware.amd_driver = detect_amd_driver(None);
            }
            hardware.amd_driver_ok = hardware
                .amd_driver
                .as_deref()
                .is_some_and(presets::amd_driver_meets_minimum);
        } else {
            hardware.amd_driver = None;
            hardware.amd_driver_ok = true;
        }
    } else if hardware.vendor_id.is_some() {
        // DXGI failed for the per-game query: fall back to the primary adapter `detect()` read, as
        // the launcher did before, so a single-GPU NVIDIA PC still gets its shader profile.
        hardware.game_gpu = hardware.gpu.clone();
        hardware.game_vendor_id = hardware.vendor_id;
        hardware.game_gpu_assumed = true;
    }
    hardware
}

#[cfg(not(windows))]
pub fn detect_for_game(_game_exe: &Path) -> Hardware {
    detect()
}

#[cfg(windows)]
pub fn detect() -> Hardware {
    use windows::{
        Wdk::System::SystemServices::RtlGetVersion,
        Win32::{
            Graphics::Dxgi::{
                CreateDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE,
                DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE, IDXGIAdapter1, IDXGIFactory1, IDXGIFactory6,
            },
            System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX, OSVERSIONINFOW},
        },
        core::Interface,
    };

    let mut version = OSVERSIONINFOW {
        dwOSVersionInfoSize: std::mem::size_of::<OSVERSIONINFOW>() as u32,
        ..Default::default()
    };
    // SAFETY: DXGI returns owned COM interfaces and descriptors; no raw pointers escape
    // this block, and each interface stays alive for the duration of its query.
    let adapter = unsafe {
        CreateDXGIFactory1::<IDXGIFactory1>()
            .ok()
            .and_then(|factory| {
                let preferred = factory.cast::<IDXGIFactory6>().ok();
                (0..)
                    .map_while(|index| {
                        preferred
                            .as_ref()
                            .map_or_else(
                                || factory.EnumAdapters1(index),
                                |factory| {
                                    factory.EnumAdapterByGpuPreference::<IDXGIAdapter1>(
                                        index,
                                        DXGI_GPU_PREFERENCE_HIGH_PERFORMANCE,
                                    )
                                },
                            )
                            .ok()
                    })
                    .filter_map(|adapter| adapter.GetDesc1().ok())
                    .find(|desc| desc.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 == 0)
            })
    };
    // SAFETY: the initialized MEMORYSTATUSEX is writable for the duration of the API call.
    let ram_bytes = unsafe {
        let mut memory = MEMORYSTATUSEX {
            dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
            ..Default::default()
        };
        GlobalMemoryStatusEx(&mut memory)
            .ok()
            .map(|()| memory.ullTotalPhys)
    };
    // SAFETY: `version` points to a valid, initialized OSVERSIONINFOW.
    let os = if unsafe { RtlGetVersion(&mut version) }.is_ok() {
        let name = if version.dwBuildNumber >= 22000 {
            "Windows 11"
        } else {
            "Windows"
        };
        format!(
            "{name} · {}.{}.{}",
            version.dwMajorVersion, version.dwMinorVersion, version.dwBuildNumber
        )
    } else {
        "Windows".into()
    };
    let gpu = adapter.as_ref().map(|desc| {
        String::from_utf16_lossy(&desc.Description)
            .trim_end_matches('\0')
            .to_owned()
    });
    let vendor_id = adapter.as_ref().map(|desc| desc.VendorId);
    let rdna4 = is_rdna4(vendor_id, gpu.as_deref());
    let vram_bytes = adapter.map(|desc| desc.DedicatedVideoMemory);
    let amd_driver = if vendor_id == Some(0x1002) {
        detect_amd_driver(gpu.as_deref())
    } else {
        None
    };
    let amd_driver_ok = if vendor_id == Some(0x1002) {
        amd_driver
            .as_deref()
            .is_some_and(presets::amd_driver_meets_minimum)
    } else {
        true
    };
    let vram_gb = vram_bytes.unwrap_or(0) as f64 / (1u64 << 30) as f64;
    let ram_gb = ram_bytes.unwrap_or(0) as f64 / (1u64 << 30) as f64;
    let max_preset = presets::max_unlocked_tier(vram_gb, ram_gb).id();

    Hardware {
        gpu,
        vendor_id,
        game_gpu: None,
        game_vendor_id: None,
        game_gpu_assumed: false,
        amd_adapter_present: vendor_id == Some(0x1002),
        nvidia_adapter_present: vendor_id == Some(0x10de),
        intel_adapter_present: vendor_id == Some(0x8086),
        rdna4,
        vram_bytes,
        ram_bytes,
        amd_driver,
        amd_driver_ok,
        min_amd_driver: MIN_AMD_DRIVER_STR,
        max_preset,
        logical_cores: std::thread::available_parallelism().map_or(1, usize::from),
        cpu: cpu(),
        os,
    }
}

#[cfg(not(windows))]
pub fn detect() -> Hardware {
    Hardware {
        gpu: None,
        vendor_id: None,
        game_gpu: None,
        game_vendor_id: None,
        game_gpu_assumed: false,
        amd_adapter_present: false,
        nvidia_adapter_present: false,
        intel_adapter_present: false,
        rdna4: false,
        vram_bytes: None,
        ram_bytes: None,
        amd_driver: None,
        amd_driver_ok: true,
        min_amd_driver: MIN_AMD_DRIVER_STR,
        max_preset: presets::Tier::Low.id(),
        logical_cores: std::thread::available_parallelism().map_or(1, usize::from),
        cpu: cpu(),
        os: std::env::consts::OS.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        common_adapter_vendor, is_rdna4, largest_adapter_of_vendor, parse_gpu_preference,
        resolve_game_vendor, resolve_game_vendor_or_assume, should_block_amd_driver,
    };

    #[test]
    fn adapter_vendor_is_unknown_for_mixed_or_missing_adapters() {
        assert_eq!(common_adapter_vendor(&[]), None);
        assert_eq!(common_adapter_vendor(&[0x1002]), Some(0x1002));
        assert_eq!(common_adapter_vendor(&[0x1002, 0x1002]), Some(0x1002));
        assert_eq!(common_adapter_vendor(&[0x1002, 0x10de]), None);
    }

    #[test]
    fn explicit_game_preference_resolves_a_mixed_adapter_vendor() {
        assert_eq!(resolve_game_vendor(&[0x1002, 0x10de], None), None);
        assert_eq!(
            resolve_game_vendor(&[0x1002, 0x10de], Some(0x10de)),
            Some(0x10de)
        );
        assert_eq!(resolve_game_vendor(&[0x1002, 0x10de], Some(0x8086)), None);
        assert_eq!(
            resolve_game_vendor(&[0x1002, 0x1002], None),
            Some(0x1002)
        );
    }

    #[test]
    fn amd_driver_gate_covers_unverified_mixed_adapter_systems() {
        assert!(should_block_amd_driver(None, Some(0x10de), true, false));
        assert!(should_block_amd_driver(None, Some(0x1002), false, false));
        assert!(!should_block_amd_driver(Some(0x10de), Some(0x1002), true, false));
        assert!(!should_block_amd_driver(None, Some(0x10de), true, true));
    }

    #[test]
    fn same_vendor_multi_gpu_picks_the_adapter_with_the_most_memory() {
        let igpu_then_dgpu = [(0x1002, 512 << 20), (0x1002, 16 << 30)];
        assert_eq!(largest_adapter_of_vendor(&igpu_then_dgpu, Some(0x1002)), Some(1));
        let dgpu_then_igpu = [(0x1002, 16 << 30), (0x1002, 512 << 20)];
        assert_eq!(largest_adapter_of_vendor(&dgpu_then_igpu, Some(0x1002)), Some(0));
        // Mixed vendors resolve to no vendor, so nothing is selected.
        let mixed = [(0x1002, 16 << 30), (0x10de, 8 << 30)];
        assert_eq!(largest_adapter_of_vendor(&mixed, None), None);
        // An explicit vendor ignores larger adapters from other vendors.
        assert_eq!(largest_adapter_of_vendor(&mixed, Some(0x10de)), Some(1));
        assert_eq!(largest_adapter_of_vendor(&[], Some(0x1002)), None);
    }

    #[test]
    fn mixed_adapters_without_a_preference_assume_the_high_performance_vendor() {
        let mixed = [0x8086, 0x10de];
        assert_eq!(
            resolve_game_vendor_or_assume(&mixed, None, Some(0x10de)),
            (Some(0x10de), true)
        );
        // An explicit preference is certain, not assumed.
        assert_eq!(
            resolve_game_vendor_or_assume(&mixed, Some(0x8086), Some(0x10de)),
            (Some(0x8086), false)
        );
        // One common vendor is certain, not assumed.
        assert_eq!(
            resolve_game_vendor_or_assume(&[0x1002, 0x1002], None, Some(0x1002)),
            (Some(0x1002), false)
        );
        // No usable high-performance adapter leaves the vendor unknown.
        assert_eq!(resolve_game_vendor_or_assume(&mixed, None, None), (None, false));
        assert_eq!(resolve_game_vendor_or_assume(&mixed, None, Some(0x1002)), (None, false));
    }

    #[test]
    fn assumed_gpu_gates_the_amd_driver_only_when_the_assumed_vendor_is_amd() {
        // Ryzen iGPU + RTX laptop, high-performance adapter assumed to be NVIDIA: not blocked.
        assert!(!should_block_amd_driver(Some(0x10de), Some(0x10de), true, false));
        // Intel iGPU + Radeon dGPU, high-performance adapter assumed to be AMD: blocked.
        assert!(should_block_amd_driver(Some(0x1002), Some(0x8086), true, false));
        assert!(!should_block_amd_driver(Some(0x1002), Some(0x8086), true, true));
    }

    #[cfg(windows)]
    #[test]
    fn registry_value_names_match_case_insensitively() {
        let out = "    F:\\Games\\Vodka.exe    REG_SZ    GpuPreference=2;\r\n";
        assert_eq!(
            super::extract_reg_value(out, "f:\\games\\vodka.exe").as_deref(),
            Some("GpuPreference=2;")
        );
        assert_eq!(super::extract_reg_value(out, "f:\\games\\other.exe"), None);
    }

    #[test]
    fn gpu_preference_only_accepts_supported_values() {
        assert_eq!(parse_gpu_preference("GpuPreference=1;"), Some(1));
        assert_eq!(parse_gpu_preference("GpuPreference=2;"), Some(2));
        assert_eq!(parse_gpu_preference("GpuPreference=0;"), None);
        assert_eq!(parse_gpu_preference("GpuPreference=3;"), None);
    }

    #[test]
    fn newest_driver_is_independent_of_registry_order() {
        let newer = ((26, 11, 2), String::from("26.11.2"));
        let older = ((26, 8, 1), String::from("26.8.1"));
        assert_eq!(super::newest(Some(newer.clone()), older.clone()), newer);
        assert_eq!(super::newest(Some(older), newer.clone()), newer);
    }

    #[test]
    fn rdna4_is_the_rx_9000_and_r9000_series_of_amd_only() {
        for name in [
            "AMD Radeon RX 9070 XT",
            "AMD Radeon RX 9070",
            "AMD Radeon RX 9070 GRE",
            "AMD Radeon RX 9060 XT",
            "AMD Radeon RX9070XT",
            "AMD Radeon AI PRO R9700",
        ] {
            assert!(is_rdna4(Some(0x1002), Some(name)), "{name}");
        }
        for name in [
            "AMD Radeon RX 7900 XTX",
            "AMD Radeon RX 6800 XT",
            "AMD Radeon RX 580",
            "AMD Radeon(TM) 890M Graphics",
            "AMD Radeon RX 90",
            "AMD Radeon PRO W7900",
        ] {
            assert!(!is_rdna4(Some(0x1002), Some(name)), "{name}");
        }
        assert!(!is_rdna4(Some(0x10de), Some("NVIDIA GeForce RTX 9070")));
        assert!(!is_rdna4(None, Some("AMD Radeon RX 9070 XT")));
        assert!(!is_rdna4(Some(0x1002), None));
    }
}
