//! The GPU memory budget (01 §13): the real budget from the OS, cue's cap inside it, the split
//! of that cap between memory classes, and the pressure ladder.
//!
//! - **Discovery.** On Windows the budget is DXGI `QueryVideoMemoryInfo` on the adapter wgpu
//!   runs on (matched by PCI vendor and device id), re-read every 2 s and whenever the OS signals
//!   a budget change (`RegisterVideoMemoryBudgetChangeNotificationEvent`). Elsewhere, until the
//!   Metal and `VK_EXT_memory_budget` readers land with those platforms, the budget is
//!   `CUE_VRAM_BUDGET_MB` or a conservative 2 GiB.
//! - **Cap.** 70 % of the budget minus a 512 MiB reserve for the webview and the system.
//! - **Classes.** decode rings 15 %, tiles 35 %, layer textures 30 %, Vello scratch 5 %, ONNX
//!   15 %; an idle class's share goes to the tile cache (the class that turns memory into speed).
//! - **Ladder.** Each step only if the previous was not enough: (1) cold tiles out of VRAM,
//!   (2) decode rings to 3, (3) cards to proxy resolution, (4) pause index jobs and unload ONNX,
//!   (5) halve preview resolution. Export never degrades: it gets slower instead.

use std::time::{Duration, Instant};

/// The OS view of this process's GPU memory.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OsBudget {
    /// Bytes the OS lets this process use before it starts demoting its allocations.
    pub budget: u64,
    /// Bytes the process uses on the adapter (all of cue, plus the driver's own).
    pub usage: u64,
}

/// Where the budget came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BudgetSource {
    Dxgi,
    /// `CUE_VRAM_BUDGET_MB` or the conservative default: no OS reader on this platform/adapter.
    Fixed,
}

const MIB: u64 = 1 << 20;
const RESERVE: u64 = 512 * MIB;
/// The smallest cap: a budget that leaves less than this to cue is treated as this much.
pub const FLOOR: u64 = 4 * MIB;
const REREAD: Duration = Duration::from_secs(2);

/// The cap of each memory class (bytes).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ClassCaps {
    pub decode: u64,
    pub tiles: u64,
    pub layers: u64,
    pub vello: u64,
    pub onnx: u64,
}

/// The pressure ladder's current step (0 = no pressure).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Default)]
pub enum Pressure {
    #[default]
    None,
    /// (1) cold tiles moved out of VRAM (to the RAM tier).
    TilesOut,
    /// (2) decode rings shrink to 3 frames.
    ShortRings,
    /// (3) cards preview from proxies.
    Proxies,
    /// (4) index jobs paused, ONNX sessions unloaded.
    IndexPaused,
    /// (5) preview at half resolution.
    HalfPreview,
}

impl Pressure {
    /// Frames a decode ring holds ahead: preview 8 (export 4) at rest, 3 from step 2; export
    /// never degrades.
    #[must_use]
    pub fn decode_ring(self, export: bool) -> usize {
        match (export, self >= Pressure::ShortRings) {
            (true, _) => 4,
            (false, false) => 8,
            (false, true) => 3,
        }
    }
    /// Whether cards preview from the 540×960 proxy.
    #[must_use]
    pub fn proxies(self) -> bool {
        self >= Pressure::Proxies
    }
    /// Whether index jobs pause and ONNX sessions unload.
    #[must_use]
    pub fn index_paused(self) -> bool {
        self >= Pressure::IndexPaused
    }
    /// Preview resolution scale.
    #[must_use]
    pub fn preview_scale(self) -> f64 {
        if self >= Pressure::HalfPreview { 0.5 } else { 1.0 }
    }
    fn up(self) -> Pressure {
        match self {
            Pressure::None => Pressure::TilesOut,
            Pressure::TilesOut => Pressure::ShortRings,
            Pressure::ShortRings => Pressure::Proxies,
            Pressure::Proxies => Pressure::IndexPaused,
            Pressure::IndexPaused | Pressure::HalfPreview => Pressure::HalfPreview,
        }
    }
    fn down(self) -> Pressure {
        match self {
            Pressure::None | Pressure::TilesOut => Pressure::None,
            Pressure::ShortRings => Pressure::TilesOut,
            Pressure::Proxies => Pressure::ShortRings,
            Pressure::IndexPaused => Pressure::Proxies,
            Pressure::HalfPreview => Pressure::IndexPaused,
        }
    }
}

/// The budget, re-read on a clock and on OS notifications.
#[derive(Debug)]
pub struct VramBudget {
    #[cfg(windows)]
    dxgi: Option<dxgi::Reader>,
    fixed: u64,
    pub source: BudgetSource,
    pub os: OsBudget,
    /// The owner's GPU memory limit (Settings → Performance), applied over the OS budget: for a
    /// GPU shared with other heavy apps. `None` = the OS budget alone.
    pub limit: Option<u64>,
    /// The OS budget before the owner's limit: OS overcommit is measured against this (the
    /// process's usage also counts allocator blocks the driver keeps after cue frees textures,
    /// so it says nothing about cue's own cap).
    pub os_budget: u64,
    /// The next periodic re-read, on a fixed 2 s grid (frame jitter never accumulates).
    due: Instant,
    /// How many times the budget was read (the soak asserts it is live).
    pub reads: u64,
    /// The ladder step, and when it last changed.
    pub pressure: Pressure,
    changed_at: Instant,
    /// Steps up the ladder over the engine's life.
    pub escalations: u64,
}

impl VramBudget {
    /// Discover the budget of the adapter with PCI ids `vendor:device` (wgpu's `AdapterInfo`).
    #[must_use]
    pub fn discover(vendor: u32, device: u32) -> VramBudget {
        let fixed = std::env::var("CUE_VRAM_BUDGET_MB")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .map_or(2048 * MIB, |mb| mb * MIB);
        #[cfg(windows)]
        let dxgi = dxgi::Reader::open(vendor, device);
        #[cfg(not(windows))]
        let _ = (vendor, device);
        let now = Instant::now();
        let mut b = VramBudget {
            #[cfg(windows)]
            dxgi,
            fixed,
            source: BudgetSource::Fixed,
            os: OsBudget { budget: fixed, usage: 0 },
            limit: None,
            os_budget: fixed,
            due: now + REREAD,
            reads: 0,
            pressure: Pressure::None,
            changed_at: now,
            escalations: 0,
        };
        b.read();
        b
    }

    fn read(&mut self) {
        self.reads += 1;
        #[cfg(windows)]
        if let Some(os) = self.dxgi.as_ref().and_then(dxgi::Reader::query) {
            self.os_budget = os.budget;
            self.os = OsBudget { budget: self.limit.map_or(os.budget, |l| os.budget.min(l)), usage: os.usage };
            self.source = BudgetSource::Dxgi;
            return;
        }
        self.os_budget = self.fixed;
        self.os = OsBudget { budget: self.limit.map_or(self.fixed, |l| self.fixed.min(l)), usage: self.os.usage };
        self.source = BudgetSource::Fixed;
    }

    /// Set (or clear) the owner's limit; takes effect immediately.
    pub fn set_limit(&mut self, limit: Option<u64>) {
        self.limit = limit;
        self.read();
    }

    /// Re-read the OS budget when 2 s have passed or the OS signalled a change. Cheap otherwise.
    pub fn poll(&mut self) -> bool {
        #[cfg(windows)]
        let signalled = self.dxgi.as_ref().is_some_and(dxgi::Reader::signalled);
        #[cfg(not(windows))]
        let signalled = false;
        let now = Instant::now();
        if signalled || now >= self.due {
            self.read();
            if now >= self.due {
                // stay on the grid unless a whole period was missed (a stalled frame)
                self.due = if now - self.due < REREAD { self.due + REREAD } else { now + REREAD };
            }
            return true;
        }
        false
    }

    /// cue's cap: 70 % of the OS budget minus the 512 MiB reserve, never below [`FLOOR`]. A cap
    /// under a frame's working set is honest: the ladder then sits at its top and the engine
    /// renders from the leanest state it has, instead of pretending there is room.
    #[must_use]
    pub fn cap(&self) -> u64 {
        (self.os.budget / 10 * 7).saturating_sub(RESERVE).max(FLOOR)
    }

    /// The split of the cap. An idle class (no index job: ONNX; no footage: decode) lends its
    /// share to the tile cache.
    #[must_use]
    pub fn split(&self, onnx_active: bool, decode_active: bool) -> ClassCaps {
        let cap = self.cap();
        let pct = |p: u64| cap / 100 * p;
        let mut c = ClassCaps { decode: pct(15), tiles: pct(35), layers: pct(30), vello: pct(5), onnx: pct(15) };
        if !onnx_active {
            c.tiles += c.onnx;
            c.onnx = 0;
        }
        if !decode_active {
            c.tiles += c.decode;
            c.decode = 0;
        }
        c
    }

    /// Move the ladder after enforcement: one step up while still over the cap (or the OS
    /// budget), one step down after 2 s comfortably under it.
    pub fn settle(&mut self, resident: u64) {
        let cap = self.cap();
        let over = resident > cap || (self.source == BudgetSource::Dxgi && self.os.usage > self.os_budget);
        if over {
            let next = self.pressure.up();
            if next != self.pressure {
                self.pressure = next;
                self.escalations += 1;
                self.changed_at = Instant::now();
            }
        } else if resident < cap / 100 * 85 && self.pressure != Pressure::None && self.changed_at.elapsed() >= REREAD {
            self.pressure = self.pressure.down();
            self.changed_at = Instant::now();
        }
    }
}

#[cfg(windows)]
mod dxgi {
    //! DXGI budget reads. The one unsafe surface of cue-core: COM calls through the `windows`
    //! crate, each on interfaces it owns, with the invariant stated at the call.
    #![allow(unsafe_code)]

    use windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0};
    use windows::Win32::Graphics::Dxgi::{
        CreateDXGIFactory1, DXGI_MEMORY_SEGMENT_GROUP_LOCAL, DXGI_QUERY_VIDEO_MEMORY_INFO, IDXGIAdapter3, IDXGIFactory1,
    };
    use windows::Win32::System::Threading::{CreateEventW, WaitForSingleObject};
    use windows::core::{Interface, PCWSTR};

    use super::OsBudget;

    pub struct Reader {
        adapter: IDXGIAdapter3,
        event: Option<(HANDLE, u32)>,
    }

    // SAFETY: DXGI adapters are free-threaded COM objects, and the budget event is a kernel
    // handle valid in every thread of the process. A Reader is owned and used by one thread at a
    // time (it is moved with its Engine to a render worker, never shared), so sending it is sound.
    unsafe impl Send for Reader {}

    impl std::fmt::Debug for Reader {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.debug_struct("dxgi::Reader").field("notify", &self.event.is_some()).finish_non_exhaustive()
        }
    }

    impl Reader {
        /// The DXGI adapter with these PCI ids, or `None` (no DXGI 1.4, or no such adapter).
        pub fn open(vendor: u32, device: u32) -> Option<Reader> {
            // SAFETY: plain factory creation; the returned interface is reference-counted.
            let factory: IDXGIFactory1 = unsafe { CreateDXGIFactory1() }.ok()?;
            let mut i = 0;
            loop {
                // SAFETY: enumerating adapters of a live factory; an out-of-range index errors.
                let a = unsafe { factory.EnumAdapters1(i) }.ok()?;
                i += 1;
                // SAFETY: reading the description of a live adapter into an owned struct.
                let Ok(desc) = (unsafe { a.GetDesc1() }) else { continue };
                if desc.VendorId != vendor || desc.DeviceId != device {
                    continue;
                }
                let adapter: IDXGIAdapter3 = a.cast().ok()?;
                // SAFETY: an unnamed auto-reset event owned by the reader (closed on drop),
                // registered with the adapter, which signals it on budget changes.
                let event = unsafe { CreateEventW(None, false, false, PCWSTR::null()) }.ok().and_then(|h| {
                    match unsafe { adapter.RegisterVideoMemoryBudgetChangeNotificationEvent(h) } {
                        Ok(cookie) => Some((h, cookie)),
                        Err(_) => {
                            // SAFETY: `h` was created above and is not registered anywhere.
                            let _ = unsafe { CloseHandle(h) };
                            None
                        }
                    }
                });
                return Some(Reader { adapter, event });
            }
        }

        /// The local (on-board) segment's budget and this process's usage.
        pub fn query(&self) -> Option<OsBudget> {
            let mut info = DXGI_QUERY_VIDEO_MEMORY_INFO::default();
            // SAFETY: node 0 of a live adapter; `info` is a valid out-pointer for the call.
            unsafe { self.adapter.QueryVideoMemoryInfo(0, DXGI_MEMORY_SEGMENT_GROUP_LOCAL, &raw mut info) }.ok()?;
            Some(OsBudget { budget: info.Budget, usage: info.CurrentUsage })
        }

        /// Whether the OS signalled a budget change since the last call (non-blocking).
        pub fn signalled(&self) -> bool {
            // SAFETY: waiting with a zero timeout on the reader's own live event handle.
            self.event.is_some_and(|(h, _)| unsafe { WaitForSingleObject(h, 0) } == WAIT_OBJECT_0)
        }
    }

    impl Drop for Reader {
        fn drop(&mut self) {
            if let Some((h, cookie)) = self.event.take() {
                // SAFETY: unregistering our own cookie, then closing our own handle, once.
                unsafe {
                    self.adapter.UnregisterVideoMemoryBudgetChangeNotification(cookie);
                    let _ = CloseHandle(h);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cap_split_and_ladder() {
        let mut b = VramBudget::discover(0, 0); // no such adapter: the fixed budget
        b.os.budget = 6 * 1024 * MIB;
        let cap = b.cap();
        assert_eq!(cap, 6 * 1024 * MIB / 10 * 7 - 512 * MIB);
        let s = b.split(true, true);
        assert_eq!(s.decode + s.tiles + s.layers + s.vello + s.onnx, cap / 100 * 100);
        let idle = b.split(false, true);
        assert_eq!(idle.onnx, 0);
        assert_eq!(idle.tiles, s.tiles + s.onnx, "an idle ONNX share goes to the tiles");
        assert_eq!(b.pressure, Pressure::None);
        for want in
            [Pressure::TilesOut, Pressure::ShortRings, Pressure::Proxies, Pressure::IndexPaused, Pressure::HalfPreview]
        {
            b.settle(cap + 1);
            assert_eq!(b.pressure, want);
        }
        b.settle(cap + 1);
        assert_eq!(b.pressure, Pressure::HalfPreview, "the top step holds");
        assert_eq!(Pressure::HalfPreview.decode_ring(true), 4, "export never degrades");
        assert_eq!(Pressure::ShortRings.decode_ring(false), 3);
        assert!(Pressure::Proxies.proxies() && !Pressure::ShortRings.proxies());
        assert!((Pressure::HalfPreview.preview_scale() - 0.5).abs() < 1e-12);
    }

    #[cfg(windows)]
    #[test]
    fn dxgi_reads_a_real_budget_for_the_wgpu_adapter() {
        let Ok(gpu) = crate::gpu::Gpu::new() else { return };
        let b = VramBudget::discover(gpu.info.vendor, gpu.info.device);
        eprintln!(
            "{:?}: budget {} MiB, usage {} MiB, cap {} MiB",
            b.source,
            b.os.budget / MIB,
            b.os.usage / MIB,
            b.cap() / MIB
        );
        assert_eq!(b.source, BudgetSource::Dxgi, "the wgpu adapter is found through DXGI");
        assert!(b.os.budget > 512 * MIB && b.os.usage > 0);
    }
}
