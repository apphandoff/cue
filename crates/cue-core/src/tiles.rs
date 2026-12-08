//! The frame tile cache (01 §10, §13): content-addressed by `hash(node IR + inputs + t)`, so
//! editing `b07` keeps every frame of `b01–b06` and `b08+` and re-renders only `b07`'s.
//!
//! Three tiers, each LRU:
//! 1. **GPU**: the glued output texture of a frame (the tile class of the VRAM split). A hit
//!    skips every card, the glue and all input uploads; only the readback runs.
//! 2. **RAM**: lz4-compressed readback bytes (RGBA8 or NV12), filled as frames are collected.
//! 3. **Disk**: `.cue/cache/tiles/<key>.<fmt>.lz4`, written when the RAM tier evicts and read
//!    back on a miss, so a reopened project scrubs its cached frames without re-rendering.
//!
//! A tile here is a whole frame at one size: the dependency of a frame is every node of its
//! beat (bands, lights and mattes interact across the frame), so a smaller tile would share the
//! same key.

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;

use cue_contracts::ids::ContentHash;
use cue_contracts::media::BusKind;
use cue_contracts::time::Ticks;
use cue_doc::ir::{Ir, IrKind};
use serde::Serialize;

use crate::gpu::{GpuPool, Lease};

/// A frame's content key.
pub type FrameKey = ContentHash;

/// Identity of an input outside the IR (footage, mattes, tracks): a content hash or a stable
/// fingerprint; `None` when the input does not exist.
pub trait InputIdentity {
    fn media_identity(&self, media: &cue_contracts::ids::MediaRef) -> Option<ContentHash>;
}

/// The content key of frame `frame` of `ir` rendered at `w × h`: every input that can change a
/// pixel of that frame, and nothing else.
#[must_use]
pub fn frame_key(
    ir: &Ir,
    frame: i64,
    w: u32,
    h: u32,
    engine_fp: &ContentHash,
    inputs: &dyn InputIdentity,
    tracks_fp: &ContentHash,
) -> FrameKey {
    #[derive(Serialize)]
    struct Key<'a> {
        engine: &'a ContentHash,
        size: [u32; 2],
        frame: i64,
        fps: String,
        beat: Option<&'a cue_doc::ir::IrBeat>,
        nodes: Vec<&'a ContentHash>,
        hit: bool,
        palette: &'a BTreeMap<String, cue_doc::ir::Rgba>,
        optics: &'a cue_contracts::cfg::style::Optics,
        lut: Option<&'a ContentHash>,
        source: Option<(String, Option<ContentHash>, Ticks)>,
        mattes: Vec<(String, Option<ContentHash>)>,
        tracks: &'a ContentHash,
    }
    let tpf = ir.fps.ticks_per_frame();
    let t = Ticks(frame * tpf);
    let beat = ir.beats.iter().find(|b| b.span.contains(t)).or(ir.beats.last());
    let nodes: Vec<_> = ir.walk().into_iter().filter(|n| beat.is_some_and(|b| n.beat == b.id)).collect();
    let src_t = beat.map_or(t, |b| b.src.start + (t - b.span.start));
    let source =
        ir.audio.iter().find(|a| a.id.is_none()).map(|a| (a.media.to_string(), inputs.media_identity(&a.media), src_t));
    let mattes = nodes
        .iter()
        .filter_map(|n| match &n.kind {
            IrKind::Matte { media, .. } => Some((media.to_string(), inputs.media_identity(media))),
            _ => None,
        })
        .collect();
    let hit = ir
        .events
        .iter()
        .any(|e| matches!(e.kind, BusKind::Hit | BusKind::Transition) && (e.t.0 - t.0).abs() <= 2 * tpf);
    let k = Key {
        engine: engine_fp,
        size: [w, h],
        frame,
        fps: format!("{:?}", ir.fps),
        beat,
        nodes: nodes.iter().map(|n| &n.hash).collect(),
        hit,
        palette: &ir.palette,
        optics: &ir.optics,
        lut: ir.lut.as_ref().map(|r| &r.hash),
        source,
        mattes,
        tracks: tracks_fp,
    };
    ContentHash::of(serde_json::to_vec(&k).unwrap_or_default().as_slice())
}

/// Readback format of a RAM/disk tile.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TileFormat {
    Rgba8,
    Nv12,
}

impl TileFormat {
    fn ext(self) -> &'static str {
        match self {
            TileFormat::Rgba8 => "rgba",
            TileFormat::Nv12 => "nv12",
        }
    }
}

/// Hit/miss accounting (Developer Mode, the soak).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct TileStats {
    pub gpu_hits: u64,
    pub ram_hits: u64,
    pub disk_hits: u64,
    pub misses: u64,
    pub gpu_evictions: u64,
    pub ram_evictions: u64,
}

/// The three-tier frame cache.
#[derive(Debug)]
pub struct TileCache {
    clock: u64,
    gpu: HashMap<FrameKey, (Lease, u64)>,
    gpu_bytes: u64,
    /// The tile class's share of the VRAM cap (01 §13: 35 %), set by the budget.
    pub gpu_cap: u64,
    ram: HashMap<(FrameKey, TileFormat), (Vec<u8>, usize, u64)>,
    ram_bytes: u64,
    pub ram_cap: u64,
    /// Whether collected frames are kept in RAM (preview and scrubbing; export relies on the
    /// encoded-GOP cache instead).
    pub keep_ram: bool,
    pub disk: Option<PathBuf>,
    pub stats: TileStats,
}

impl Default for TileCache {
    fn default() -> Self {
        TileCache {
            clock: 0,
            gpu: HashMap::new(),
            gpu_bytes: 0,
            gpu_cap: 512 << 20,
            ram: HashMap::new(),
            ram_bytes: 0,
            ram_cap: 1 << 30,
            keep_ram: false,
            disk: None,
            stats: TileStats::default(),
        }
    }
}

impl TileCache {
    fn tick(&mut self) -> u64 {
        self.clock += 1;
        self.clock
    }

    /// Bytes held in the GPU tier.
    #[must_use]
    pub fn gpu_bytes(&self) -> u64 {
        self.gpu_bytes
    }

    #[must_use]
    pub fn ram_bytes(&self) -> u64 {
        self.ram_bytes
    }

    /// Take a GPU tile for reading (returned with [`TileCache::put_gpu`]).
    pub fn take_gpu(&mut self, key: &FrameKey) -> Option<Lease> {
        let (l, _) = self.gpu.remove(key)?;
        self.gpu_bytes = self.gpu_bytes.saturating_sub(l.key.bytes());
        self.stats.gpu_hits += 1;
        Some(l)
    }

    /// Keep a frame's output texture; evicts least-recently-used tiles over the cap back to
    /// the pool.
    pub fn put_gpu(&mut self, key: FrameKey, lease: Lease, pool: &mut GpuPool) {
        let now = self.tick();
        self.gpu_bytes += lease.key.bytes();
        if let Some((old, _)) = self.gpu.insert(key, (lease, now)) {
            self.gpu_bytes = self.gpu_bytes.saturating_sub(old.key.bytes());
            pool.give_back(old);
        }
        self.shrink_gpu(self.gpu_cap, pool);
    }

    /// Evict GPU tiles (LRU first) until at most `keep` bytes remain: the pressure ladder's
    /// first step moves cold tiles out of VRAM (their RAM copies stay).
    pub fn shrink_gpu(&mut self, keep: u64, pool: &mut GpuPool) {
        while self.gpu_bytes > keep {
            let Some(k) = self.gpu.iter().min_by_key(|(_, (_, at))| *at).map(|(k, _)| k.clone()) else { break };
            if let Some((l, _)) = self.gpu.remove(&k) {
                self.gpu_bytes = self.gpu_bytes.saturating_sub(l.key.bytes());
                pool.give_back(l);
                self.stats.gpu_evictions += 1;
            }
        }
    }

    /// A RAM (then disk) tile.
    pub fn get_ram(&mut self, key: &FrameKey, fmt: TileFormat) -> Option<Vec<u8>> {
        let now = self.tick();
        if let Some((z, n, at)) = self.ram.get_mut(&(key.clone(), fmt)) {
            *at = now;
            self.stats.ram_hits += 1;
            return lz4_flex::block::decompress(z, *n).ok();
        }
        let path = self.disk.as_ref()?.join(format!("{key}.{}.lz4", fmt.ext()));
        let z = std::fs::read(&path).ok()?;
        let data = lz4_flex::block::decompress_size_prepended(&z).ok()?;
        self.stats.disk_hits += 1;
        Some(data)
    }

    /// Keep a collected frame in RAM (compressed); evicted tiles spill to disk.
    pub fn put_ram(&mut self, key: FrameKey, fmt: TileFormat, data: &[u8]) {
        let now = self.tick();
        let z = lz4_flex::block::compress(data);
        self.ram_bytes += z.len() as u64;
        if let Some((old, _, _)) = self.ram.insert((key, fmt), (z, data.len(), now)) {
            self.ram_bytes = self.ram_bytes.saturating_sub(old.len() as u64);
        }
        self.shrink_ram(self.ram_cap);
    }

    /// Evict RAM tiles (LRU first) to disk until at most `keep` bytes remain.
    pub fn shrink_ram(&mut self, keep: u64) {
        while self.ram_bytes > keep {
            let Some(k) = self.ram.iter().min_by_key(|(_, (_, _, at))| *at).map(|(k, _)| k.clone()) else { break };
            if let Some((z, n, _)) = self.ram.remove(&k) {
                self.ram_bytes = self.ram_bytes.saturating_sub(z.len() as u64);
                self.stats.ram_evictions += 1;
                if let Some(dir) = &self.disk
                    && std::fs::create_dir_all(dir).is_ok()
                    && let Ok(data) = lz4_flex::block::decompress(&z, n)
                {
                    let _ = std::fs::write(
                        dir.join(format!("{}.{}.lz4", k.0, k.1.ext())),
                        lz4_flex::block::compress_prepend_size(&data),
                    );
                }
            }
        }
    }

    /// Drop the RAM tier without spilling.
    pub fn clear_ram(&mut self) {
        self.ram.clear();
        self.ram_bytes = 0;
    }

    /// Note a miss.
    pub fn miss(&mut self) {
        self.stats.misses += 1;
    }

    /// Return every GPU tile to the pool (device rebuild, shutdown).
    pub fn clear_gpu(&mut self, pool: &mut GpuPool) {
        for (_, (l, _)) in self.gpu.drain() {
            pool.give_back(l);
        }
        self.gpu_bytes = 0;
    }
}
