//! The GPU device and `GpuPool` (01 §13): one allocator; textures are leased by size class
//! `(format, w, h, usage)` and returned, never created in a hot path.

use std::collections::HashMap;

/// GPU setup failures.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum GpuError {
    #[error("no GPU adapter is available: {0}")]
    NoAdapter(String),
    #[error("device request failed: {0}")]
    Device(String),
    #[error("readback failed: {0}")]
    Readback(String),
}

/// A headless device.
#[derive(Debug)]
pub struct Gpu {
    pub instance: wgpu::Instance,
    pub adapter: wgpu::Adapter,
    pub device: wgpu::Device,
    pub queue: wgpu::Queue,
    pub info: wgpu::AdapterInfo,
}

impl Gpu {
    /// Create the device on the best adapter (discrete first).
    pub fn new() -> Result<Gpu, GpuError> {
        let instance = wgpu::Instance::new(wgpu::InstanceDescriptor {
            display: None,
            backends: wgpu::Backends::from_env().unwrap_or(wgpu::Backends::PRIMARY),
            flags: wgpu::InstanceFlags::from_build_config().with_env(),
            memory_budget_thresholds: wgpu::MemoryBudgetThresholds::default(),
            backend_options: wgpu::BackendOptions::from_env_or_default(),
        });
        let adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            force_fallback_adapter: false,
            compatible_surface: None,
            apply_limit_buckets: false,
        }))
        .map_err(|e| GpuError::NoAdapter(e.to_string()))?;
        let info = adapter.get_info();
        let wanted = wgpu::Features::CLEAR_TEXTURE | wgpu::Features::PIPELINE_CACHE;
        let (device, queue) = pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some("cue"),
            required_features: adapter.features() & wanted,
            required_limits: wgpu::Limits::default(),
            ..Default::default()
        }))
        .map_err(|e| GpuError::Device(e.to_string()))?;
        Ok(Gpu { instance, adapter, device, queue, info })
    }

    /// Block until submitted work is done.
    pub fn wait(&self) -> Result<(), GpuError> {
        self.device.poll(wgpu::PollType::wait_indefinitely()).map(|_| ()).map_err(|e| GpuError::Readback(e.to_string()))
    }
}

/// A pooled texture lease.
#[derive(Debug)]
pub struct Lease {
    pub key: PoolKey,
    pub texture: wgpu::Texture,
    pub view: wgpu::TextureView,
}

/// A size class.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct PoolKey {
    pub format: wgpu::TextureFormat,
    pub w: u32,
    pub h: u32,
    pub usage: wgpu::TextureUsages,
    pub mips: u32,
    /// 1 for 2D textures; the depth of a 3D texture (LUTs) otherwise.
    pub depth: u32,
}

impl PoolKey {
    #[must_use]
    pub fn bytes(&self) -> u64 {
        let bpp = self.format.block_copy_size(None).unwrap_or(4);
        let base = u64::from(self.w) * u64::from(self.h) * u64::from(self.depth.max(1)) * u64::from(bpp);
        if self.mips > 1 { base * 4 / 3 } else { base }
    }
}

/// A buffer size class: `(size, usage)`. Sizes are rounded up to 64 KiB steps so per-frame
/// buffers of slightly different sizes share a class.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct BufKey {
    pub size: u64,
    pub usage: wgpu::BufferUsages,
}

impl BufKey {
    #[must_use]
    pub fn new(size: u64, usage: wgpu::BufferUsages) -> BufKey {
        BufKey { size: size.max(1).div_ceil(65_536) * 65_536, usage }
    }
}

/// A pooled buffer lease.
#[derive(Debug)]
pub struct BufLease {
    pub key: BufKey,
    pub buffer: wgpu::Buffer,
}

/// The one allocator.
#[derive(Debug, Default)]
pub struct GpuPool {
    free: HashMap<PoolKey, Vec<(wgpu::Texture, wgpu::TextureView)>>,
    free_bufs: HashMap<BufKey, Vec<wgpu::Buffer>>,
    pub leased_bytes: u64,
    pub pooled_bytes: u64,
    pub created: u64,
    /// Allocation failures (the soak's acceptance is zero, 01 §13).
    pub failures: u64,
}

impl GpuPool {
    /// Lease a texture of a size class (reusing a returned one when possible).
    pub fn lease(&mut self, device: &wgpu::Device, key: PoolKey) -> Lease {
        let (texture, view) = match self.free.get_mut(&key).and_then(Vec::pop) {
            Some(t) => {
                self.pooled_bytes -= key.bytes();
                t
            }
            None => {
                self.created += 1;
                let texture = device.create_texture(&wgpu::TextureDescriptor {
                    label: Some("cue.pool"),
                    size: wgpu::Extent3d {
                        width: key.w.max(1),
                        height: key.h.max(1),
                        depth_or_array_layers: key.depth.max(1),
                    },
                    mip_level_count: key.mips.max(1),
                    sample_count: 1,
                    dimension: if key.depth > 1 { wgpu::TextureDimension::D3 } else { wgpu::TextureDimension::D2 },
                    format: key.format,
                    usage: key.usage,
                    view_formats: &[],
                });
                let view = texture.create_view(&wgpu::TextureViewDescriptor::default());
                (texture, view)
            }
        };
        self.leased_bytes += key.bytes();
        Lease { key, texture, view }
    }

    /// Return a lease to the pool.
    pub fn give_back(&mut self, l: Lease) {
        self.leased_bytes = self.leased_bytes.saturating_sub(l.key.bytes());
        self.pooled_bytes += l.key.bytes();
        self.free.entry(l.key).or_default().push((l.texture, l.view));
    }

    /// Lease a buffer of a size class.
    pub fn lease_buffer(&mut self, device: &wgpu::Device, key: BufKey) -> BufLease {
        let buffer = match self.free_bufs.get_mut(&key).and_then(Vec::pop) {
            Some(b) => {
                self.pooled_bytes -= key.size;
                b
            }
            None => {
                self.created += 1;
                device.create_buffer(&wgpu::BufferDescriptor {
                    label: Some("cue.pool.buf"),
                    size: key.size,
                    usage: key.usage,
                    mapped_at_creation: false,
                })
            }
        };
        self.leased_bytes += key.size;
        BufLease { key, buffer }
    }

    /// Return a buffer lease (it must be unmapped).
    pub fn give_back_buffer(&mut self, l: BufLease) {
        self.leased_bytes = self.leased_bytes.saturating_sub(l.key.size);
        self.pooled_bytes += l.key.size;
        self.free_bufs.entry(l.key).or_default().push(l.buffer);
    }

    /// Bytes resident on the device through this pool (leased + idle).
    #[must_use]
    pub fn resident_bytes(&self) -> u64 {
        self.leased_bytes + self.pooled_bytes
    }

    /// Drop pooled (idle) textures and buffers: the first step of the pressure ladder (01 §13).
    pub fn trim(&mut self) {
        self.free.clear();
        self.free_bufs.clear();
        self.pooled_bytes = 0;
    }

    /// Drop idle entries until at most `keep` pooled bytes remain (largest classes first).
    pub fn trim_to(&mut self, keep: u64) {
        while self.pooled_bytes > keep {
            let tex = self
                .free
                .iter()
                .filter(|(_, v)| !v.is_empty())
                .map(|(k, _)| (k.bytes(), Some(*k), None))
                .max_by_key(|x| x.0);
            let buf = self
                .free_bufs
                .iter()
                .filter(|(_, v)| !v.is_empty())
                .map(|(k, _)| (k.size, None, Some(*k)))
                .max_by_key(|x| x.0);
            let pick = match (tex, buf) {
                (Some(a), Some(b)) => {
                    if a.0 >= b.0 {
                        a
                    } else {
                        b
                    }
                }
                (Some(a), None) => a,
                (None, Some(b)) => b,
                (None, None) => break,
            };
            match pick {
                (n, Some(k), _) => {
                    if let Some(v) = self.free.get_mut(&k) {
                        v.pop();
                    }
                    self.pooled_bytes = self.pooled_bytes.saturating_sub(n);
                }
                (n, None, Some(k)) => {
                    if let Some(v) = self.free_bufs.get_mut(&k) {
                        v.pop();
                    }
                    self.pooled_bytes = self.pooled_bytes.saturating_sub(n);
                }
                _ => break,
            }
        }
    }
}
