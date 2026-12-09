//! The 2.5D lit compositor (01 §3–5, §8, §10, §15): every visible node becomes a card in real
//! perspective (parallax is the projection, not a setting), lit in luminance, locked to the
//! palette by its material; footage and the matted subject are screen cards; the glue pass binds
//! the frame. Preview and export run this same code; only the output size differs (invariant 2).

use std::collections::HashMap;
use std::path::Path;

use bytemuck::{Pod, Zeroable};
use cue_contracts::cfg::style::{Material, TextureKind};
use cue_contracts::codes::Diagnostic;
use cue_contracts::doc::node::{Axis, MaskEdge};
use cue_contracts::doc::values::Side;
use cue_contracts::ids::{ContentHash, MediaRef, ResRef};
use cue_contracts::media::{BusKind, CpuFrame, FrameDesc, PixelFormat};
use cue_contracts::time::Ticks;
use cue_doc::ir::{Ir, IrBeat, IrFill, IrKind, IrMotion, IrNode, KitDraw, Rgba, TextKit};
use cue_doc::library::{Library, LightPreset};

use crate::fonts::{FontLibrary, shape_line};
use crate::gpu::{BufKey, BufLease, Gpu, GpuError, GpuPool, Lease, PoolKey};
use crate::raster;
use crate::solver::{CameraState, DEPTH_WARP, NodeState, Solver, Tracks, camera_distance};
use crate::tiles::{FrameKey, InputIdentity, TileCache, TileFormat, frame_key};

/// The title-safe width a text block wraps within, as a fraction of the frame width.
const SAFE_W: f64 = 0.84;

/// Footage, mattes and part textures: provided by `cue-media` and `cue-index`. Every media has
/// an identity (`InputIdentity`) so the tile cache can key frames by their inputs.
pub trait Media: InputIdentity {
    /// The source frame shown at source time `src_t`, RGBA8 straight alpha, sRGB.
    fn footage(&self, media: &MediaRef, src_t: Ticks) -> Option<CpuFrame>;
    /// The subject matte at `src_t`, R8 (02 stage 6).
    fn matte(&self, media: &MediaRef, src_t: Ticks) -> Option<CpuFrame>;
    /// One texture of a part set, RGBA8 straight alpha, sRGB.
    fn part_texture(&self, set: &ResRef, file: &str) -> Option<CpuFrame>;
}

/// Engine failures.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum EngineError {
    #[error(transparent)]
    Gpu(#[from] GpuError),
    #[error("vello: {0}")]
    Vello(String),
    #[error("asset: {0}")]
    Asset(String),
    #[error("text: {0}")]
    Text(String),
    #[error("library: {0}")]
    Library(String),
}

/// The determinism record of a frame: BLAKE3-256 of the exact RGBA pixels. Frame hashes are
/// computed every frame, so they use BLAKE3 (SIMD, several GB/s); content addressing of files
/// and resources stays SHA-256 (`ContentHash`). The two never share a type.
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct FrameHash(pub String);

impl FrameHash {
    #[must_use]
    pub fn of(pixels: &[u8]) -> FrameHash {
        FrameHash(blake3::hash(pixels).to_hex().to_string())
    }
}

impl std::fmt::Display for FrameHash {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

/// A rendered frame.
#[derive(Debug, Clone)]
pub struct Frame {
    pub index: i64,
    pub pixels: CpuFrame,
    pub hash: FrameHash,
    /// Text warnings raised while shaping this frame (font fallback).
    pub warnings: Vec<Diagnostic>,
}

/// A frame whose GPU work is submitted and whose readback is in flight (01 §10: the export
/// loop renders frame N+1 while frame N maps and encodes). `Engine::collect` finishes it.
#[derive(Debug)]
pub struct Pending {
    index: i64,
    w: u32,
    h: u32,
    pts: Ticks,
    nv12: bool,
    row: u32,
    size: u64,
    readback: Readback,
    key: FrameKey,
    warnings: Vec<Diagnostic>,
    started: std::time::Instant,
    t_collect: std::time::Duration,
    t_record: std::time::Duration,
}

impl Pending {
    #[must_use]
    pub fn index(&self) -> i64 {
        self.index
    }
}

/// Where a pending frame's pixels come from.
#[derive(Debug)]
enum Readback {
    /// A GPU readback in flight.
    Gpu { buf: BufLease, submission: wgpu::SubmissionIndex },
    /// A RAM/disk tile: no GPU work at all.
    Ready(Vec<u8>),
}

/// Uniform slots are aligned to the device minimum (256 on every backend we run).
const USTRIDE: u64 = 512;

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct CardU {
    clip: [[f32; 4]; 4],
    world: [[f32; 4]; 4],
    v: [[f32; 4]; 14],
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct GlueU {
    /// size/seed/grain, optics, extra, LUT domain min (w = on), LUT domain max (w = grid size).
    v: [[f32; 4]; 5],
}

/// A template LUT resident on the GPU: an `Rgba32Float` 3D texture read with manual trilinear
/// interpolation (hardware filtering weights are 8-bit on common GPUs, a visible step on a grade).
struct GpuLut {
    lease: Lease,
    size: u32,
    domain_min: [f32; 3],
    domain_max: [f32; 3],
}

fn lut_texture(gpu: &Gpu, pool: &mut GpuPool, lut: &crate::lut::Lut3d) -> GpuLut {
    let n = lut.size;
    let lease = pool.lease(
        &gpu.device,
        PoolKey {
            format: wgpu::TextureFormat::Rgba32Float,
            w: n,
            h: n,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            mips: 1,
            depth: n,
        },
    );
    gpu.queue.write_texture(
        wgpu::TexelCopyTextureInfo {
            texture: &lease.texture,
            mip_level: 0,
            origin: wgpu::Origin3d::ZERO,
            aspect: wgpu::TextureAspect::All,
        },
        &lut.texels(),
        wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(n * 16), rows_per_image: Some(n) },
        wgpu::Extent3d { width: n, height: n, depth_or_array_layers: n },
    );
    GpuLut { lease, size: n, domain_min: lut.domain_min, domain_max: lut.domain_max }
}

#[derive(Clone)]
enum Tex {
    Cached(ContentHash),
    Temp(usize),
}

#[derive(Clone)]
struct CardDraw {
    tex: Tex,
    /// Screen-aligned footage card (no projection): zoom, roll.
    screen: Option<(f64, f64)>,
    center: [f64; 3],
    size: [f64; 2],
    rotation: f64,
    tilt: f64,
    opacity: f64,
    /// Extra blur in 0..1 (rack-focus presets, `blur`), on top of the thin-lens CoC.
    blur: f64,
    /// Screen velocity of each corner across the shutter, output pixels (motion blur).
    vel: [[f64; 2]; 4],
    premult: bool,
    shadow: bool,
    tint: Option<Rgba>,
    material: Option<Material>,
    light: Option<LightPreset>,
    glow: f64,
    seed: u32,
    boil: f64,
    order: (f64, String),
}

/// The engine: device, pipelines, Vello, fonts, caches.
pub struct Engine {
    pub gpu: Gpu,
    pub pool: GpuPool,
    pub lib: std::sync::Arc<Library>,
    pub fonts: FontLibrary,
    rasters: HashMap<ContentHash, (ContentHash, u32, u32)>,
    /// Where a kit raster's card sits around its node (centre, size in frame heights), by key.
    placed: HashMap<ContentHash, ([f64; 2], [f64; 2])>,
    /// Parsed illustrations by content hash (`shape import=`).
    vectors: HashMap<ContentHash, std::sync::Arc<crate::kit::VectorArt>>,
    card_pipe: wgpu::RenderPipeline,
    glue_pipe: wgpu::RenderPipeline,
    nv12_pipe: wgpu::ComputePipeline,
    nv12_bgl: wgpu::BindGroupLayout,
    yuv_pipe: wgpu::ComputePipeline,
    yuv_bgl: wgpu::BindGroupLayout,
    card_bgl: wgpu::BindGroupLayout,
    glue_bgl: wgpu::BindGroupLayout,
    sampler: wgpu::Sampler,
    images: HashMap<ContentHash, (Lease, u32, u32)>,
    /// Template LUTs by content hash, and the identity bound when a template has none.
    luts: HashMap<ContentHash, GpuLut>,
    identity_lut: GpuLut,
    /// Guided-filter matte refinement (01 §15).
    matte_refine: crate::matte::MatteRefine,
    /// The GPU memory budget and the pressure ladder (01 §13).
    pub budget: crate::vram::VramBudget,
    /// Whether an index job (ONNX, out of process) currently holds its class's share.
    pub index_active: bool,
    /// Frames submitted (the layer-texture LRU clock).
    clock: u64,
    /// When each cached layer texture (plate, prop, part, raster) was last used.
    image_used: HashMap<ContentHash, u64>,
    /// GPU allocation failures caught by the out-of-memory scope (a bug if ever non-zero).
    pub alloc_failures: u64,
    /// The frame tile cache (01 §10).
    pub tiles: TileCache,
    /// Hash of everything in the engine that changes pixels: shaders, library, fonts, version.
    pub fingerprint: ContentHash,
}

impl std::fmt::Debug for Engine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Engine")
            .field("adapter", &self.gpu.info.name)
            .field("images", &self.images.len())
            .finish_non_exhaustive()
    }
}

const HDR: wgpu::TextureFormat = wgpu::TextureFormat::Rgba16Float;
const OUT: wgpu::TextureFormat = wgpu::TextureFormat::Rgba8Unorm;

fn bgl(device: &wgpu::Device, label: &str) -> wgpu::BindGroupLayout {
    device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some(label),
        entries: &[
            wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: 1,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Float { filterable: true },
                    view_dimension: wgpu::TextureViewDimension::D2,
                    multisampled: false,
                },
                count: None,
            },
            wgpu::BindGroupLayoutEntry {
                binding: 2,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                count: None,
            },
        ],
    })
}

/// The glue pass layout: uniforms, the HDR frame, its sampler, and the template's 3D LUT
/// (unfilterable: read with `textureLoad`).
fn glue_layout(device: &wgpu::Device) -> wgpu::BindGroupLayout {
    let tex = |binding, dim, filterable| wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::FRAGMENT,
        ty: wgpu::BindingType::Texture {
            sample_type: wgpu::TextureSampleType::Float { filterable },
            view_dimension: dim,
            multisampled: false,
        },
        count: None,
    };
    device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some("glue"),
        entries: &[
            wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::VERTEX_FRAGMENT,
                ty: wgpu::BindingType::Buffer {
                    ty: wgpu::BufferBindingType::Uniform,
                    has_dynamic_offset: false,
                    min_binding_size: None,
                },
                count: None,
            },
            tex(1, wgpu::TextureViewDimension::D2, true),
            wgpu::BindGroupLayoutEntry {
                binding: 2,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                count: None,
            },
            tex(3, wgpu::TextureViewDimension::D3, false),
        ],
    })
}

fn pipeline(
    device: &wgpu::Device,
    src: &str,
    layout: &wgpu::BindGroupLayout,
    format: wgpu::TextureFormat,
    blend: Option<wgpu::BlendState>,
    strip: bool,
) -> wgpu::RenderPipeline {
    let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: None,
        source: wgpu::ShaderSource::Wgsl(src.into()),
    });
    let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: None,
        bind_group_layouts: &[Some(layout)],
        immediate_size: 0,
    });
    device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: None,
        layout: Some(&pl),
        vertex: wgpu::VertexState {
            module: &module,
            entry_point: Some("vs"),
            compilation_options: Default::default(),
            buffers: &[],
        },
        primitive: wgpu::PrimitiveState {
            topology: if strip {
                wgpu::PrimitiveTopology::TriangleStrip
            } else {
                wgpu::PrimitiveTopology::TriangleList
            },
            ..Default::default()
        },
        depth_stencil: None,
        multisample: wgpu::MultisampleState::default(),
        fragment: Some(wgpu::FragmentState {
            module: &module,
            entry_point: Some("fs"),
            compilation_options: Default::default(),
            targets: &[Some(wgpu::ColorTargetState { format, blend, write_mask: wgpu::ColorWrites::ALL })],
        }),
        multiview_mask: None,
        cache: None,
    })
}

/// Decode a PNG into RGBA8 straight alpha.
pub fn load_png(path: &Path) -> Result<CpuFrame, EngineError> {
    let f = std::fs::File::open(path).map_err(|e| EngineError::Asset(format!("{}: {e}", path.display())))?;
    let mut dec = png::Decoder::new(std::io::BufReader::new(f));
    dec.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = dec.read_info().map_err(|e| EngineError::Asset(format!("{}: {e}", path.display())))?;
    let mut buf = vec![0; reader.output_buffer_size().unwrap_or(0)];
    let info = reader.next_frame(&mut buf).map_err(|e| EngineError::Asset(format!("{}: {e}", path.display())))?;
    let (w, h) = (info.width, info.height);
    let px = &buf[..info.buffer_size()];
    let rgba: Vec<u8> = match info.color_type {
        png::ColorType::Rgba => px.to_vec(),
        png::ColorType::Rgb => px.as_chunks::<3>().0.iter().flat_map(|c| [c[0], c[1], c[2], 255]).collect(),
        png::ColorType::GrayscaleAlpha => px.as_chunks::<2>().0.iter().flat_map(|c| [c[0], c[0], c[0], c[1]]).collect(),
        png::ColorType::Grayscale => px.iter().flat_map(|&g| [g, g, g, 255]).collect(),
        png::ColorType::Indexed => {
            return Err(EngineError::Asset(format!("{}: palette PNG not expanded", path.display())));
        }
    };
    Ok(CpuFrame { desc: FrameDesc { w, h, format: PixelFormat::Rgba8 }, stride: w * 4, pts: Ticks::ZERO, data: rgba })
}

fn kelvin(k: f64) -> [f64; 3] {
    // Tanner Helland's fit, normalised so 6500 K ≈ white
    let t = k / 100.0;
    let r = if t <= 66.0 { 255.0 } else { 329.698_727_446 * (t - 60.0).powf(-0.133_204_759_2) };
    let g = if t <= 66.0 {
        99.470_802_586_1 * t.ln() - 161.119_568_166_1
    } else {
        288.122_169_528_3 * (t - 60.0).powf(-0.075_514_849_2)
    };
    let b = if t >= 66.0 {
        255.0
    } else if t <= 19.0 {
        0.0
    } else {
        138.517_731_223_1 * (t - 10.0).ln() - 305.044_792_730_7
    };
    [(r / 255.0).clamp(0.0, 1.0), (g / 255.0).clamp(0.0, 1.0), (b / 255.0).clamp(0.0, 1.0)]
}

fn rot(v: [f64; 3], rx: f64, ry: f64, rz: f64) -> [f64; 3] {
    let (sx, cx) = rx.to_radians().sin_cos();
    let (sy, cy) = ry.to_radians().sin_cos();
    let (sz, cz) = rz.to_radians().sin_cos();
    let [x, y, z] = v;
    let (x, z) = (x * cy + z * sy, -x * sy + z * cy);
    let (y, z) = (y * cx - z * sx, y * sx + z * cx);
    [x * cz - y * sz, x * sz + y * cz, z]
}

impl Engine {
    /// Drop every cached frame tile from VRAM and RAM (a determinism re-render, a device
    /// rebuild).
    pub fn clear_tiles(&mut self) {
        self.tiles.clear_gpu(&mut self.pool);
        self.tiles.clear_ram();
    }

    /// Create the engine. `library_dir` holds `curves/`, `fonts/` …
    pub fn new(library_dir: &Path) -> Result<Engine, EngineError> {
        let gpu = Gpu::new()?;
        let lib = Library::load(library_dir).map_err(|e| EngineError::Library(e.to_string()))?;
        let fonts = FontLibrary::load(&library_dir.join("fonts")).map_err(|e| EngineError::Library(e.to_string()))?;
        let card_bgl = bgl(&gpu.device, "card");
        let glue_bgl = glue_layout(&gpu.device);
        let premult_over = wgpu::BlendState {
            color: wgpu::BlendComponent {
                src_factor: wgpu::BlendFactor::One,
                dst_factor: wgpu::BlendFactor::OneMinusSrcAlpha,
                operation: wgpu::BlendOperation::Add,
            },
            alpha: wgpu::BlendComponent {
                src_factor: wgpu::BlendFactor::One,
                dst_factor: wgpu::BlendFactor::OneMinusSrcAlpha,
                operation: wgpu::BlendOperation::Add,
            },
        };
        let card_pipe =
            pipeline(&gpu.device, include_str!("shaders/card.wgsl"), &card_bgl, HDR, Some(premult_over), true);
        let glue_pipe = pipeline(&gpu.device, include_str!("shaders/glue.wgsl"), &glue_bgl, OUT, None, false);
        let nv12_bgl = gpu.device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("nv12"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: false },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Storage { read_only: false },
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
            ],
        });
        let nv12_module = gpu.device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("nv12"),
            source: wgpu::ShaderSource::Wgsl(include_str!("shaders/nv12.wgsl").into()),
        });
        let nv12_layout = gpu.device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: None,
            bind_group_layouts: &[Some(&nv12_bgl)],
            immediate_size: 0,
        });
        let nv12_pipe = gpu.device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("nv12"),
            layout: Some(&nv12_layout),
            module: &nv12_module,
            entry_point: Some("main"),
            compilation_options: Default::default(),
            cache: None,
        });
        let yuv_bgl = gpu.device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("yuv"),
            entries: &[
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: false },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                wgpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::StorageTexture {
                        access: wgpu::StorageTextureAccess::WriteOnly,
                        format: wgpu::TextureFormat::Rgba16Float,
                        view_dimension: wgpu::TextureViewDimension::D2,
                    },
                    count: None,
                },
            ],
        });
        let yuv_module = gpu.device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("yuv"),
            source: wgpu::ShaderSource::Wgsl(include_str!("shaders/yuv.wgsl").into()),
        });
        let yuv_layout = gpu.device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: None,
            bind_group_layouts: &[Some(&yuv_bgl)],
            immediate_size: 0,
        });
        let yuv_pipe = gpu.device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("yuv"),
            layout: Some(&yuv_layout),
            module: &yuv_module,
            entry_point: Some("main"),
            compilation_options: Default::default(),
            cache: None,
        });
        let sampler = gpu.device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("cue.linear"),
            address_mode_u: wgpu::AddressMode::ClampToEdge,
            address_mode_v: wgpu::AddressMode::ClampToEdge,
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            mipmap_filter: wgpu::MipmapFilterMode::Linear,
            ..Default::default()
        });
        let mut pool = GpuPool::default();
        let fingerprint = engine_fingerprint(library_dir);
        let identity_lut = lut_texture(&gpu, &mut pool, &crate::lut::Lut3d::identity(2));
        let matte_refine = crate::matte::MatteRefine::new(&gpu.device);
        let budget = crate::vram::VramBudget::discover(gpu.info.vendor, gpu.info.device);
        Ok(Engine {
            tiles: TileCache::default(),
            fingerprint,
            gpu,
            pool,
            lib: std::sync::Arc::new(lib),
            fonts,
            rasters: HashMap::new(),
            placed: HashMap::new(),
            vectors: HashMap::new(),
            card_pipe,
            glue_pipe,
            nv12_pipe,
            nv12_bgl,
            yuv_pipe,
            yuv_bgl,
            card_bgl,
            glue_bgl,
            sampler,
            images: HashMap::new(),
            luts: HashMap::new(),
            identity_lut,
            matte_refine,
            budget,
            index_active: false,
            clock: 0,
            image_used: HashMap::new(),
            alloc_failures: 0,
        })
    }

    fn upload(&mut self, f: &CpuFrame, srgb: bool) -> Lease {
        self.upload_mips(f, srgb, true)
    }

    /// Upload a frame; `with_mips` builds the box-filtered chain blur samples (footage does not
    /// blur through mips, so per-frame footage skips it).
    fn upload_mips(&mut self, f: &CpuFrame, srgb: bool, with_mips: bool) -> Lease {
        let mips = if with_mips { f.desc.w.max(f.desc.h).max(1).ilog2() + 1 } else { 1 };
        let key = PoolKey {
            format: if srgb { wgpu::TextureFormat::Rgba8UnormSrgb } else { wgpu::TextureFormat::Rgba8Unorm },
            w: f.desc.w,
            h: f.desc.h,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            mips,
            depth: 1,
        };
        let lease = self.pool.lease(&self.gpu.device, key);
        // a CPU box-filtered mip chain: blur (depth of field, rack focus) samples coarser levels
        let mut level = f.data.clone();
        let (mut w, mut h) = (f.desc.w, f.desc.h);
        for m in 0..mips {
            self.gpu.queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &lease.texture,
                    mip_level: m,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                &level,
                wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(w * 4), rows_per_image: Some(h) },
                wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 },
            );
            if w == 1 && h == 1 {
                break;
            }
            let (nw, nh) = ((w / 2).max(1), (h / 2).max(1));
            let mut next = vec![0u8; (nw * nh * 4) as usize];
            for y in 0..nh {
                for x in 0..nw {
                    for c in 0..4 {
                        let mut s = 0u32;
                        for (dx, dy) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
                            let sx = (x * 2 + dx).min(w - 1);
                            let sy = (y * 2 + dy).min(h - 1);
                            s += u32::from(level[((sy * w + sx) * 4 + c) as usize]);
                        }
                        next[((y * nw + x) * 4 + c) as usize] = ((s + 2) / 4) as u8;
                    }
                }
            }
            level = next;
            w = nw;
            h = nh;
        }
        lease
    }

    fn image(&mut self, hash: &ContentHash, path: &str) -> Result<(u32, u32), EngineError> {
        if let Some((_, w, h)) = self.images.get(hash) {
            self.image_used.insert(hash.clone(), self.clock);
            return Ok((*w, *h));
        }
        let f = load_png(Path::new(path))?;
        let (w, h) = (f.desc.w, f.desc.h);
        let lease = self.upload(&f, true);
        self.images.insert(hash.clone(), (lease, w, h));
        self.image_used.insert(hash.clone(), self.clock);
        Ok((w, h))
    }

    /// Load the template LUT of `ir` once per content hash. A malformed `.cube` is an asset
    /// error, never a silent identity grade.
    fn ensure_lut(&mut self, ir: &Ir) -> Result<(), EngineError> {
        let Some(r) = &ir.lut else { return Ok(()) };
        if self.luts.contains_key(&r.hash) {
            return Ok(());
        }
        let src = std::fs::read_to_string(&r.path).map_err(|e| EngineError::Asset(format!("{}: {e}", r.path)))?;
        let lut = crate::lut::parse_cube(&src).map_err(|e| EngineError::Asset(format!("{}: {e}", r.path)))?;
        let g = lut_texture(&self.gpu, &mut self.pool, &lut);
        self.luts.insert(r.hash.clone(), g);
        Ok(())
    }

    fn cached(&mut self, f: &CpuFrame) -> (ContentHash, u32, u32) {
        let hash = ContentHash::of(&f.data);
        if !self.images.contains_key(&hash) {
            let lease = self.upload(f, true);
            self.images.insert(hash.clone(), (lease, f.desc.w, f.desc.h));
        }
        self.image_used.insert(hash.clone(), self.clock);
        (hash, f.desc.w, f.desc.h)
    }

    /// Render one output frame of a compiled IR at `w × h` as RGBA8 (exact stills, tests).
    pub fn render(
        &mut self,
        ir: &Ir,
        frame: i64,
        w: u32,
        h: u32,
        media: &dyn Media,
        tracks: &dyn Tracks,
    ) -> Result<Frame, EngineError> {
        let p = self.submit_impl(ir, frame, w, h, media, tracks, false)?;
        self.collect(p)
    }

    /// Submit a frame (RGBA8 readback) without waiting for the GPU.
    pub fn submit(
        &mut self,
        ir: &Ir,
        frame: i64,
        w: u32,
        h: u32,
        media: &dyn Media,
        tracks: &dyn Tracks,
    ) -> Result<Pending, EngineError> {
        self.submit_impl(ir, frame, w, h, media, tracks, false)
    }

    /// Render one output frame as NV12 (BT.709 limited range) for the encoders: the output
    /// transform runs on the GPU and the readback is 1.5 bytes a pixel (01 §10).
    pub fn render_nv12(
        &mut self,
        ir: &Ir,
        frame: i64,
        w: u32,
        h: u32,
        media: &dyn Media,
        tracks: &dyn Tracks,
    ) -> Result<Frame, EngineError> {
        let p = self.submit_nv12(ir, frame, w, h, media, tracks)?;
        self.collect(p)
    }

    /// Submit a frame for NV12 readback without waiting for the GPU (the pipelined export path).
    pub fn submit_nv12(
        &mut self,
        ir: &Ir,
        frame: i64,
        w: u32,
        h: u32,
        media: &dyn Media,
        tracks: &dyn Tracks,
    ) -> Result<Pending, EngineError> {
        if !w.is_multiple_of(2) || !h.is_multiple_of(2) || (u64::from(w) * u64::from(h)) % 8 != 0 {
            return Err(EngineError::Asset(format!(
                "NV12 output needs even dimensions with w·h divisible by 8, got {w}x{h}"
            )));
        }
        self.submit_impl(ir, frame, w, h, media, tracks, true)
    }

    #[allow(clippy::too_many_lines, clippy::too_many_arguments)]
    fn submit_impl(
        &mut self,
        ir: &Ir,
        frame: i64,
        w: u32,
        h: u32,
        media: &dyn Media,
        tracks: &dyn Tracks,
        nv12: bool,
    ) -> Result<Pending, EngineError> {
        self.clock += 1;
        self.enforce_budget();
        // every allocation of the frame happens inside an out-of-memory scope: a failure is
        // counted (the soak asserts zero), the ladder climbs and idle memory is released
        let scope = self.gpu.device.push_error_scope(wgpu::ErrorFilter::OutOfMemory);
        let r = self.submit_frame(ir, frame, w, h, media, tracks, nv12);
        if pollster::block_on(scope.pop()).is_some() {
            self.alloc_failures += 1;
            self.budget.settle(u64::MAX);
            self.tiles.shrink_gpu(0, &mut self.pool);
            self.pool.trim();
        } else {
            // the frame's working set peaks now (its targets are still leased or pooled): the
            // ladder sees the real footprint, not the lull between frames
            self.budget.settle(self.pool.resident_bytes());
        }
        r
    }

    /// Hold the engine inside its budget (01 §13), once per frame: re-read the OS budget on its
    /// clock, apply the class caps (tile cache, layer textures), release idle pool memory, then
    /// climb or descend the pressure ladder. Steps 2–5 are read by the preview, the decode rings
    /// and the index through [`Engine::pressure`].
    pub fn enforce_budget(&mut self) {
        use crate::vram::Pressure;
        self.budget.poll();
        let caps = self.budget.split(self.index_active, true);
        let cap = self.budget.cap();
        // (1) cold tiles out of VRAM: under pressure the GPU tier holds nothing; frames already
        // collected stay in the RAM tier
        self.tiles.gpu_cap = if self.budget.pressure >= Pressure::TilesOut { 0 } else { caps.tiles };
        self.tiles.shrink_gpu(self.tiles.gpu_cap, &mut self.pool);
        // layer textures: least-recently-used plates, props, parts and rasters leave VRAM; they
        // re-upload (or re-rasterise) on their next use
        let mut layer_bytes: u64 = self.images.values().map(|(l, _, _)| l.key.bytes()).sum();
        if layer_bytes > caps.layers {
            let mut cold: Vec<(u64, ContentHash)> = self
                .images
                .keys()
                .map(|k| (self.image_used.get(k).copied().unwrap_or(0), k.clone()))
                .filter(|(at, _)| *at < self.clock)
                .collect();
            cold.sort();
            for (_, k) in cold {
                if layer_bytes <= caps.layers {
                    break;
                }
                if let Some((l, _, _)) = self.images.remove(&k) {
                    layer_bytes = layer_bytes.saturating_sub(l.key.bytes());
                    self.image_used.remove(&k);
                    self.pool.give_back(l);
                }
            }
        }
        // idle pooled memory beyond 5 % of the cap is released to the driver
        self.pool.trim_to(cap / 20);
        if self.pool.resident_bytes() > cap {
            self.tiles.shrink_gpu(0, &mut self.pool);
            self.pool.trim();
        }
        self.budget.settle(self.pool.resident_bytes());
    }

    /// The ladder step the preview, decode rings and index obey.
    #[must_use]
    pub fn pressure(&self) -> crate::vram::Pressure {
        self.budget.pressure
    }

    #[allow(clippy::too_many_arguments)]
    fn submit_frame(
        &mut self,
        ir: &Ir,
        frame: i64,
        w: u32,
        h: u32,
        media: &dyn Media,
        tracks: &dyn Tracks,
        nv12: bool,
    ) -> Result<Pending, EngineError> {
        set_palette(ir);
        let t_start = std::time::Instant::now();
        let tpf = ir.fps.ticks_per_frame();
        let t = Ticks(frame * tpf);
        self.ensure_lut(ir)?;
        let key = frame_key(ir, frame, w, h, &self.fingerprint, media, &tracks.fingerprint());
        let fmt = if nv12 { TileFormat::Nv12 } else { TileFormat::Rgba8 };
        if let Some(out) = self.tiles.take_gpu(&key) {
            let mut enc =
                self.gpu.device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("cue.tile") });
            let (rb, row, size, bufs) = self.record_readback(&mut enc, &out, w, h, nv12);
            let submission = self.gpu.queue.submit([enc.finish()]);
            rb.buffer.slice(..size).map_async(wgpu::MapMode::Read, |_| {});
            for b in bufs {
                self.pool.give_back_buffer(b);
            }
            self.tiles.put_gpu(key.clone(), out, &mut self.pool);
            return Ok(Pending {
                index: frame,
                w,
                h,
                pts: t,
                nv12,
                row,
                size,
                readback: Readback::Gpu { buf: rb, submission },
                key,
                warnings: Vec::new(),
                started: t_start,
                t_collect: t_start.elapsed(),
                t_record: t_start.elapsed(),
            });
        }
        if let Some(data) = self.tiles.get_ram(&key, fmt) {
            let size = data.len() as u64;
            return Ok(Pending {
                index: frame,
                w,
                h,
                pts: t,
                nv12,
                row: w * 4,
                size,
                readback: Readback::Ready(data),
                key,
                warnings: Vec::new(),
                started: t_start,
                t_collect: t_start.elapsed(),
                t_record: t_start.elapsed(),
            });
        }
        self.tiles.miss();
        let aspect = f64::from(w) / f64::from(h);
        let lib = std::sync::Arc::clone(&self.lib);
        let solver = Solver { lib: &lib, aspect };
        let beat: Option<&IrBeat> = ir.beats.iter().find(|b| b.span.contains(t)).or(ir.beats.last());
        let z_of = |id: &str| ir.walk().into_iter().find(|n| n.id.as_str() == id).map(|n| n.z);
        let cam = beat.map_or_else(CameraState::default, |b| solver.camera(b, t, &z_of));
        let cam_open = beat.map_or_else(CameraState::default, |b| solver.camera(b, Ticks(t.0 - tpf / 4), &z_of));
        let cam_close = beat.map_or_else(CameraState::default, |b| solver.camera(b, Ticks(t.0 + tpf / 4), &z_of));
        let mut warnings = Vec::new();

        // ── collect cards ────────────────────────────────────────────────────────────────
        let mut draws: Vec<CardDraw> = Vec::new();
        let mut temps: Vec<(Lease, u32, u32)> = Vec::new();
        let beat_nodes: Vec<&IrNode> = ir.walk().into_iter().filter(|n| beat.is_some_and(|b| n.beat == b.id)).collect();
        let beat_light = beat_nodes.iter().find_map(|n| match &n.kind {
            IrKind::Light { preset, .. } => preset.clone(),
            _ => None,
        });
        let has_plate = beat_nodes.iter().any(|n| matches!(n.kind, IrKind::Plate { .. }) && n.span.contains(t));
        let has_matte = beat_nodes.iter().any(|n| matches!(n.kind, IrKind::Matte { .. }));
        let behind = beat_nodes.iter().any(|n| n.side == Some(Side::Behind) && n.span.contains(t));
        let zoom = 1.0 / (1.0 - cam.dolly).max(0.2);
        let palette = |n: &str| ir.palette.get(n).copied();
        let source = ir.audio.iter().find(|a| a.id.is_none()).map(|a| a.media.clone());
        let src_t = beat.map_or(t, |b| b.src.start + (t - b.span.start));
        let mut fx_halation = 0.0;

        // footage: the base frame unless a plate replaces the background
        let mut conv =
            self.gpu.device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("cue.inputs") });
        let mut seen: Vec<(MediaRef, Ticks, usize)> = Vec::new();
        let mut fbufs: Vec<BufLease> = Vec::new();
        if let (Some(m), false) = (&source, has_plate)
            && let Some(i) = self.footage_temp(media, m, src_t, &mut temps, &mut seen, &mut conv, &mut fbufs)
        {
            draws.push(footage_card(Tex::Temp(i), zoom, cam.rz, None, f64::NEG_INFINITY));
        }
        // the matted subject: explicit matte nodes, or implicit when text sits behind
        let mut subject_needed = behind && !has_matte;
        for n in &beat_nodes {
            if let IrKind::Matte { media: m, .. } = &n.kind
                && n.span.contains(t)
            {
                subject_needed = false;
                let mat = n.material.as_ref().map(|x| x.1.clone());
                let foot = self.footage_temp(media, m, src_t, &mut temps, &mut seen, &mut conv, &mut fbufs);
                if let Some(c) = foot.and_then(|fi| {
                    self.subject(media, m, src_t, fi, zoom, cam.rz, mat, n.z, &mut temps, &mut conv, &mut fbufs)
                }) {
                    draws.push(c);
                }
            }
        }
        let t_footage = t_start.elapsed();
        if subject_needed
            && let Some(m) = &source
            && let Some(fi) = self.footage_temp(media, m, src_t, &mut temps, &mut seen, &mut conv, &mut fbufs)
            && let Some(c) =
                self.subject(media, m, src_t, fi, zoom, cam.rz, None, 0.0, &mut temps, &mut conv, &mut fbufs)
        {
            draws.push(c);
        }

        let t_subject = t_start.elapsed();
        for n in &beat_nodes {
            if !n.span.contains(t) {
                continue;
            }
            let st: NodeState = solver.node(n, t, beat, tracks);
            if st.opacity <= 0.0 {
                continue;
            }
            // the shutter: 180° = half a frame, centred on t (01 §6 motion blur)
            let st_open = solver.node(n, Ticks(t.0 - tpf / 4), beat, tracks);
            let st_close = solver.node(n, Ticks(t.0 + tpf / 4), beat, tracks);
            let first_draw = draws.len();
            let blur = st.blur;
            let mat = n.material.as_ref().map(|m| m.1.clone());
            let seed =
                (crate::noise::mix(u64::from_le_bytes(n.hash.as_str().as_bytes()[..8].try_into().unwrap_or([0; 8])))
                    & 0xffff_ffff) as u32;
            let boil = mat.as_ref().and_then(|m| m.boil.as_ref()).map_or(0.0, |b| b.strength);
            let boil_seed =
                mat.as_ref().and_then(|m| m.boil.as_ref()).map_or(0, |b| (t.as_secs_f64() * b.fps).floor() as u32);
            let base = CardDraw {
                tex: Tex::Temp(0),
                screen: None,
                center: [st.pos[0], st.pos[1], n.z],
                size: [0.3, 0.3],
                rotation: st.rotation + st.hinge_deg,
                tilt: st.tilt,
                opacity: st.opacity,
                blur,
                vel: [[0.0; 2]; 4],
                premult: false,
                shadow: false,
                tint: n.tint,
                material: mat,
                light: beat_light.clone(),
                glow: st.glow,
                seed: seed ^ boil_seed,
                boil,
                order: (n.z, n.id.to_string()),
            };
            match &n.kind {
                IrKind::Text { font, fallbacks, text, kit: Some(tk), .. } => {
                    let size = st.size.unwrap_or(0.045);
                    let px = (size * f64::from(h)).max(4.0) as f32;
                    let id = n.id.as_str();
                    let lt = (t - n.span.start).as_secs_f64();
                    let (key, raster) = match tk {
                        TextKit::Odometer { from, turns } => {
                            let mut shaped: HashMap<String, crate::fonts::ShapedLine> = HashMap::new();
                            for c in ('0'..='9').chain(text.chars()) {
                                let s = c.to_string();
                                if !shaped.contains_key(&s)
                                    && let Ok((l, warns)) = shape_line(&self.fonts, font, fallbacks, &s, px, id)
                                {
                                    warnings.extend(warns);
                                    shaped.insert(s, l);
                                }
                            }
                            let reveal = (st.reveal * 4096.0).round() / 4096.0;
                            let key = ContentHash::of(
                                format!("odometer|{text}|{from}|{turns}|{}|{px}|{reveal}", font.family).as_bytes(),
                            );
                            let r = move || {
                                crate::kit::odometer(text, from, reveal, *turns, &mut |c| shaped.get(c).cloned())
                            };
                            (key, Box::new(r) as Box<dyn FnOnce() -> raster::Raster>)
                        }
                        TextKit::Cursor { select, typed } => {
                            let (line, warns) = shape_line(&self.fonts, font, fallbacks, text, px, id)
                                .map_err(|d| EngineError::Text(d.to_string()))?;
                            warnings.extend(warns);
                            let span = match select.as_deref().and_then(|w| text.find(w).map(|i| (i, w.len()))) {
                                Some((i, l)) => {
                                    let width = |s: &str| {
                                        if s.is_empty() {
                                            return Ok(0.0);
                                        }
                                        shape_line(&self.fonts, font, fallbacks, s, px, id)
                                            .map(|(l, _)| f64::from(l.width))
                                    };
                                    let a = width(&text[..i]).map_err(|d| EngineError::Text(d.to_string()))?;
                                    let b = width(&text[..i + l]).map_err(|d| EngineError::Text(d.to_string()))?;
                                    Some((a, b))
                                }
                                None => None,
                            };
                            // the caret is solid while typing, then blinks at the OS rate (530 ms)
                            let caret = st.reveal < 1.0 || ((lt - typed) / 0.53).floor() as i64 % 2 == 0;
                            let p = ((lt - typed - 0.35) / 0.5).clamp(0.0, 1.0);
                            let sel = ((p * p * (3.0 - 2.0 * p)) * 512.0).round() / 512.0;
                            let reveal = (st.reveal * 4096.0).round() / 4096.0;
                            let key = ContentHash::of(
                                format!("cursor|{text}|{select:?}|{}|{px}|{reveal}|{caret}|{sel}", font.family)
                                    .as_bytes(),
                            );
                            let r = move || crate::kit::cursor(&line, reveal, caret, span, sel);
                            (key, Box::new(r) as Box<dyn FnOnce() -> raster::Raster>)
                        }
                    };
                    let (hash, rw, rh) = self.raster_cached(key, raster);
                    let k = 1.0 / f64::from(h);
                    draws.push(CardDraw {
                        tex: Tex::Cached(hash),
                        size: [f64::from(rw) * k * st.scale, f64::from(rh) * k * st.scale],
                        premult: true,
                        tint: n.tint.or_else(|| palette("ink")),
                        light: None,
                        ..base
                    });
                }
                IrKind::Shape { generator: None, import: None, start, segments, stroke, fill, vector, head }
                    if !segments.is_empty() =>
                {
                    let fpx = f64::from(h);
                    let key = ContentHash::of(
                        format!(
                            "path|{start:?}|{segments:?}|{vector:?}|{}|{}|{head}|{:.4}|{:.4}|{:.4}|{h}",
                            fill.is_some(),
                            stroke.is_some(),
                            st.trim.0,
                            st.trim.1,
                            st.dash_offset
                        )
                        .as_bytes(),
                    );
                    let (has_fill, has_stroke) = (fill.is_some(), stroke.is_some() || fill.is_none());
                    let (hash, c, s) = self.placed_cached(key, || {
                        crate::kit::path_shape(
                            *start,
                            segments,
                            vector,
                            has_fill,
                            has_stroke,
                            st.trim,
                            st.dash_offset,
                            *head,
                            fpx,
                        )
                    });
                    draws.push(CardDraw {
                        tex: Tex::Cached(hash),
                        center: placed_center(&st, c, n.z),
                        size: [s[0] * st.scale, s[1] * st.scale],
                        premult: true,
                        tint: stroke.or(*fill).or(n.tint),
                        ..base
                    });
                }
                IrKind::Shape { generator: None, import: Some(r), stroke, fill, vector, .. } => {
                    let fpx = f64::from(h);
                    // line art draws itself on: `reveal` is the drawn fraction of the trim window
                    let rv = (st.reveal.clamp(0.0, 1.0) * 1024.0).round() / 1024.0;
                    let tr = (st.trim.0, st.trim.0 + (st.trim.1 - st.trim.0) * rv);
                    let key = ContentHash::of(
                        format!(
                            "import|{}|{vector:?}|{}|{}|{:.4}|{:.4}|{:.4}|{h}",
                            r.hash.as_str(),
                            fill.is_some(),
                            stroke.is_some(),
                            tr.0,
                            tr.1,
                            st.dash_offset
                        )
                        .as_bytes(),
                    );
                    let art = match self.vectors.get(&r.hash) {
                        Some(a) => a.clone(),
                        None => {
                            let src = std::fs::read_to_string(&r.path)
                                .map_err(|e| EngineError::Asset(format!("{}: {e}", r.path)))?;
                            let a = std::sync::Arc::new(
                                crate::kit::parse_svg(&src)
                                    .map_err(|e| EngineError::Asset(format!("{}: {e}", r.path)))?,
                            );
                            self.vectors.insert(r.hash.clone(), a.clone());
                            a
                        }
                    };
                    let (has_fill, has_stroke) = (fill.is_some(), stroke.is_some() || fill.is_none());
                    let (hash, c, s) = self.placed_cached(key, || {
                        crate::kit::import_shape(&art, vector, has_fill, has_stroke, tr, st.dash_offset, fpx)
                    });
                    draws.push(CardDraw {
                        tex: Tex::Cached(hash),
                        center: placed_center(&st, c, n.z),
                        size: [s[0] * st.scale, s[1] * st.scale],
                        premult: true,
                        tint: stroke.or(*fill).or(n.tint),
                        ..base
                    });
                }
                IrKind::Kit(kd) => {
                    let fpx = f64::from(h);
                    let lt = (t - n.span.start).as_secs_f64();
                    let shadow = matches!(kd, KitDraw::Tape { .. } | KitDraw::Moulding { .. });
                    let (key, make): (String, Box<dyn FnOnce() -> crate::kit::Placed>) = match kd.clone() {
                        KitDraw::Tape { w, h: th, seed } => {
                            (format!("tape|{w}|{th}|{seed}|{h}"), Box::new(move || crate::kit::tape(w, th, seed, fpx)))
                        }
                        KitDraw::Moulding { w, h: mh, border, gold, seed } => (
                            format!("moulding|{w}|{mh}|{border}|{gold}|{seed}|{h}"),
                            Box::new(move || crate::kit::moulding(w, mh, border, gold, seed, fpx)),
                        ),
                        KitDraw::Sheen { w, h: sh } => {
                            let r = (st.reveal * 1024.0).round() / 1024.0;
                            (format!("sheen|{w}|{sh}|{r}|{h}"), Box::new(move || crate::kit::sheen(w, sh, r, fpx)))
                        }
                        KitDraw::Particles { kind, count, drift, w, h: ph, seed } => {
                            // the air is drawn at half density: soft by nature, and redrawn every frame
                            let q = (lt * 240.0).round() / 240.0;
                            (
                                format!("air|{kind:?}|{count}|{drift}|{w}|{ph}|{seed}|{q}|{h}"),
                                Box::new(move || crate::kit::particles(kind, count, drift, w, ph, seed, q, fpx * 0.5)),
                            )
                        }
                    };
                    let (hash, c, s) = self.placed_cached(ContentHash::of(key.as_bytes()), make);
                    let center = placed_center(&st, c, n.z);
                    if shadow {
                        // a contact shadow, like a prop's: offset down-right, softened (01 §5)
                        draws.push(CardDraw {
                            tex: Tex::Cached(hash.clone()),
                            center: [center[0] + 0.006, center[1] - 0.01, n.z - 0.001],
                            size: [s[0] * st.scale, s[1] * st.scale],
                            shadow: true,
                            blur: 0.25,
                            premult: true,
                            order: (n.z - 0.001, format!("{}~shadow", n.id)),
                            material: None,
                            tint: None,
                            light: None,
                            glow: 0.0,
                            boil: 0.0,
                            ..base.clone()
                        });
                    }
                    draws.push(CardDraw {
                        tex: Tex::Cached(hash),
                        center,
                        size: [s[0] * st.scale, s[1] * st.scale],
                        premult: true,
                        tint: n.tint.or_else(|| palette("ink")),
                        ..base
                    });
                }
                IrKind::Text { font, fallbacks, text, highlight, accent, .. } => {
                    use crate::textblock::{self as tb, Part};
                    let size = st.size.unwrap_or(0.045);
                    let px = (size * f64::from(h)).max(4.0) as f32;
                    // wrap against the title-safe width at the node's rest scale, so line breaks
                    // never jump while an in/out preset animates the scale (07 §3 clamping)
                    let rest = n.scale.max(0.05);
                    let safe_w = aspect * SAFE_W;
                    let max_w = (safe_w / rest * f64::from(h)) as f32;
                    let max_lines = if matches!(n.side, Some(Side::Behind)) { 2 } else { 3 };
                    let acc = accent.as_ref().map(|a| tb::Accent {
                        font: &a.font,
                        fallbacks: &a.fallbacks,
                        scale: a.scale as f32,
                    });
                    let spec = tb::Spec {
                        font,
                        fallbacks,
                        text,
                        highlight: highlight.as_deref(),
                        accent: acc,
                        size_px: px,
                        max_w,
                        max_lines,
                        node: n.id.as_str(),
                    };
                    let (block, warns) =
                        tb::layout(&self.fonts, &spec).map_err(|d| EngineError::Text(d.to_string()))?;
                    warnings.extend(warns);
                    let reveal = (st.reveal * 4096.0).round() / 4096.0;
                    let key = format!(
                        "block|{text}|{highlight:?}|{:?}|{:?}|{:?}|{px}|{max_w:.1}|{max_lines}|{reveal}|{h}",
                        font,
                        fallbacks,
                        accent.as_ref().map(|a| (&a.font, a.scale))
                    );
                    let k = 1.0 / f64::from(h);
                    let mut card = |part: Part, layer: raster::TextLayer, tag: &str| {
                        let ck = ContentHash::of(format!("{key}|{tag}").as_bytes());
                        let b = &block;
                        self.raster_cached(ck, move || tb::raster(b, part, layer, reveal))
                    };
                    let (hash, rw, rh) = card(Part::Base, raster::TextLayer::Type, "base");
                    let size = [f64::from(rw) * k * st.scale, f64::from(rh) * k * st.scale];
                    // the block stays inside the title-safe width (it may bleed only when it
                    // could not shrink to fit, which the safe-area check then reports)
                    let half = (safe_w - size[0]).max(0.0) / 2.0;
                    let center = [st.pos[0].clamp(-half, half), st.pos[1], n.z];
                    let hl = block.has_hl.then(|| card(Part::Highlight, raster::TextLayer::Type, "hl").0);
                    let colour = tb::has_colour(&block, Part::Base)
                        .then(|| card(Part::Base, raster::TextLayer::Colour, "colour").0);
                    let behind = matches!(n.side, Some(Side::Behind));
                    if !behind {
                        // a soft shadow under type that sits over footage keeps it legible on a
                        // busy background without a box (the palette's shadow token)
                        for (t, tag) in std::iter::once((hash.clone(), "base")).chain(hl.clone().map(|x| (x, "hl"))) {
                            draws.push(CardDraw {
                                tex: Tex::Cached(t),
                                center: [center[0] + 0.0015, center[1] - 0.003, n.z - 0.001],
                                size,
                                shadow: true,
                                blur: 0.18,
                                premult: true,
                                order: (n.z - 0.001, format!("{}~shadow~{tag}", n.id)),
                                material: None,
                                tint: None,
                                light: None,
                                glow: 0.0,
                                boil: 0.0,
                                ..base.clone()
                            });
                        }
                    }
                    let ty = CardDraw {
                        tex: Tex::Cached(hash),
                        center,
                        size,
                        premult: true,
                        tint: n.tint.or_else(|| palette("ink")),
                        light: None,
                        ..base
                    };
                    // highlight and emoji layers share the block's size and origin: equal order
                    // keys keep insertion order, so they draw over the base type
                    let hlc =
                        hl.map(|t| CardDraw { tex: Tex::Cached(t), tint: palette("accent").or(ty.tint), ..ty.clone() });
                    let co = colour.map(|t| CardDraw { tex: Tex::Cached(t), tint: None, ..ty.clone() });
                    draws.push(ty);
                    draws.extend(hlc);
                    draws.extend(co);
                }
                IrKind::Shape { generator: Some((g, dials)), stroke, fill, vector, .. } => {
                    let px = ((f64::from(h) * 0.6) as u32).clamp(64, 2048);
                    let key = ContentHash::of(
                        format!(
                            "shape|{g:?}|{dials:?}|{vector:?}|{:.4}|{:.4}|{:.4}|{px}",
                            st.trim.0, st.trim.1, st.dash_offset
                        )
                        .as_bytes(),
                    );
                    let (hash, _, _) =
                        self.raster_cached(key, || raster::shape(*g, dials, vector, st.trim, st.dash_offset, px));
                    draws.push(CardDraw {
                        tex: Tex::Cached(hash),
                        size: [0.6 * st.scale, 0.6 * st.scale],
                        premult: true,
                        tint: stroke.or(*fill).or(n.tint),
                        ..base
                    });
                }
                IrKind::Shape { .. } => {}
                IrKind::Plate { image, light } => {
                    let (iw, ih) = self.image(&image.hash, &image.path)?;
                    let ia = f64::from(iw) / f64::from(ih);
                    let cover = if ia > aspect { [ia, 1.0] } else { [aspect, aspect / ia] };
                    draws.push(CardDraw {
                        tex: Tex::Cached(image.hash.clone()),
                        center: [st.pos[0], st.pos[1], n.z],
                        size: [cover[0] * 1.08 * st.scale, cover[1] * 1.08 * st.scale],
                        light: light.as_ref().map(|l| l.1.clone()),
                        ..base
                    });
                }
                IrKind::Prop { image, shadow } => {
                    let (iw, ih) = self.image(&image.hash, &image.path)?;
                    let s = st.size.unwrap_or(0.35) * st.scale;
                    let size = [s * f64::from(iw) / f64::from(ih), s];
                    if matches!(shadow, cue_contracts::doc::values::Shadow::Auto) {
                        // contact shadow: the alpha, offset along the light, softened (01 §5)
                        let dir = base.light.as_ref().map_or([0.0, -1.0], |l| {
                            let d = [l.aim[0] - l.pos[0], l.aim[1] - l.pos[1]];
                            let m = (d[0] * d[0] + d[1] * d[1]).sqrt().max(1e-6);
                            [d[0] / m, d[1] / m]
                        });
                        draws.push(CardDraw {
                            tex: Tex::Cached(image.hash.clone()),
                            center: [st.pos[0] + dir[0] * 0.012, st.pos[1] + dir[1] * 0.012, n.z - 0.001],
                            size,
                            shadow: true,
                            blur: 0.2,
                            vel: [[0.0; 2]; 4],
                            order: (n.z - 0.001, format!("{}~shadow", n.id)),
                            material: None,
                            tint: None,
                            light: None,
                            rotation: base.rotation,
                            tilt: base.tilt,
                            opacity: base.opacity,
                            screen: None,
                            premult: false,
                            glow: 0.0,
                            seed: base.seed,
                            boil: 0.0,
                        });
                    }
                    draws.push(CardDraw { tex: Tex::Cached(image.hash.clone()), size, ..base });
                }
                IrKind::Part { set, texture, z_in_set, .. } => {
                    let Some(f) = media.part_texture(set, texture) else {
                        return Err(EngineError::Asset(format!("{set}/{texture}")));
                    };
                    // mask_fill and split_wipe repaint the part inside its own silhouette (01 §6)
                    let mut f = f;
                    for m in &n.motions {
                        match m {
                            IrMotion::MaskFill { gradient, edge, seed, .. } if st.mask_level > 0.0 => {
                                let (g0, g1) = (fill_rgb(&gradient[0], ir), fill_rgb(&gradient[1], ir));
                                let cloud = matches!(edge, MaskEdge::Cloud);
                                f = mask_fill(&f, st.mask_level, g0, g1, cloud.then_some((*seed, t.as_secs_f64())));
                            }
                            IrMotion::SplitWipe { axis, at, a, b, .. } if st.split > 0.0 => {
                                f = split_wipe(&f, *axis, *at, st.split, fill_rgb(a, ir), fill_rgb(b, ir));
                            }
                            _ => {}
                        }
                    }
                    let (hash, iw, ih) = self.cached(&f);
                    let s = st.size.unwrap_or(0.5) * st.scale;
                    let size = [s * f64::from(iw) / f64::from(ih), s];
                    // hinge about the pivot, snap toward the socket; both in part coordinates
                    // (0..1, y down) turned into scene units with the card's own rotation
                    let (sr, cr) = st.rotation.to_radians().sin_cos();
                    let turn = |v: [f64; 2], s: f64, c: f64| [v[0] * c - v[1] * s, v[0] * s + v[1] * c];
                    let mut center = base.center;
                    if st.hinge_deg != 0.0 {
                        let d = [(st.hinge_pivot[0] - 0.5) * size[0], (0.5 - st.hinge_pivot[1]) * size[1]];
                        let v = turn(d, sr, cr);
                        let (hs, hc) = st.hinge_deg.to_radians().sin_cos();
                        let rv = turn(v, hs, hc);
                        center[0] += v[0] - rv[0];
                        center[1] += v[1] - rv[1];
                    }
                    if st.snap != 0.0 {
                        let d =
                            [(st.snap_to[0] - st.snap_from[0]) * size[0], -(st.snap_to[1] - st.snap_from[1]) * size[1]];
                        let v = turn(d, sr, cr);
                        center[0] += v[0] * st.snap;
                        center[1] += v[1] * st.snap;
                    }
                    draws.push(CardDraw {
                        tex: Tex::Cached(hash),
                        center,
                        size,
                        order: (n.z + f64::from(*z_in_set) * 1e-4, n.id.to_string()),
                        ..base
                    });
                }
                IrKind::Fx { fx, amount } if fx == "halation" => fx_halation += amount,
                _ => {}
            }
            for d in &mut draws[first_draw..] {
                if d.screen.is_none() {
                    d.vel = velocity(d, &st, &st_open, &st_close, &cam_open, &cam_close, aspect, w, h);
                }
            }
        }
        let t_collect = t_start.elapsed();
        if std::env::var_os("CUE_PROFILE").is_some() {
            eprintln!(
                "cue.collect f{frame}: footage {:?} · subject {:?} · nodes {:?}",
                t_footage,
                t_subject - t_footage,
                t_collect - t_subject
            );
        }
        draws.sort_by(|a, b| a.order.0.total_cmp(&b.order.0).then_with(|| a.order.1.cmp(&b.order.1)));

        // ── draw ────────────────────────────────────────────────────────────────────────
        let hdr = self.pool.lease(
            &self.gpu.device,
            PoolKey {
                format: HDR,
                w,
                h,
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING,
                mips: 1,
                depth: 1,
            },
        );
        let out = self.pool.lease(
            &self.gpu.device,
            PoolKey {
                format: OUT,
                w,
                h,
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT
                    | wgpu::TextureUsages::COPY_SRC
                    | wgpu::TextureUsages::TEXTURE_BINDING,
                mips: 1,
                depth: 1,
            },
        );
        let mut enc =
            self.gpu.device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("cue.frame") });
        // one pooled uniform buffer per frame: card slots, then glue, then the NV12 dims
        let slots = draws.len() as u64 + 1;
        let ubuf = self.pool.lease_buffer(
            &self.gpu.device,
            BufKey::new(slots * USTRIDE, wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST),
        );
        let mut ubytes = vec![0u8; (slots * USTRIDE) as usize];
        let mut slot = 0u64;
        let mut groups = Vec::new();
        for d in &draws {
            let Some(u) = card_uniform(d, &cam, aspect, w, h) else { continue };
            let view = match &d.tex {
                Tex::Cached(hsh) => self.images.get(hsh).map(|x| &x.0.view),
                Tex::Temp(i) => temps.get(*i).map(|x| &x.0.view),
            };
            let Some(view) = view else { continue };
            let off = slot * USTRIDE;
            let ub = bytemuck::bytes_of(&u);
            ubytes[off as usize..off as usize + ub.len()].copy_from_slice(ub);
            slot += 1;
            let bg = self.gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: None,
                layout: &self.card_bgl,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                            buffer: &ubuf.buffer,
                            offset: off,
                            size: wgpu::BufferSize::new(ub.len() as u64),
                        }),
                    },
                    wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::TextureView(view) },
                    wgpu::BindGroupEntry { binding: 2, resource: wgpu::BindingResource::Sampler(&self.sampler) },
                ],
            });
            groups.push(bg);
        }
        {
            let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("cue.cards"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &hdr.view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::BLACK),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            pass.set_pipeline(&self.card_pipe);
            for bg in &groups {
                pass.set_bind_group(0, bg, &[]);
                pass.draw(0..4, 0..1);
            }
        }
        // glue
        let hit = ir
            .events
            .iter()
            .any(|e| matches!(e.kind, BusKind::Hit | BusKind::Transition) && (e.t.0 - t.0).abs() <= 2 * tpf);
        let o = &ir.optics;
        let lut_on = ir.lut.is_some();
        let lut = ir.lut.as_ref().and_then(|r| self.luts.get(&r.hash)).unwrap_or(&self.identity_lut);
        // zero-ish at rest, blooming on hits and with camera angular speed (01 §8.2 stage 3)
        let motion = (cam.angular_speed / 120.0).clamp(0.0, 1.0);
        let ab = o.aberration.as_ref().map_or(0.0, |a| a.at_rest + a.on_hit * if hit { 1.0 } else { motion });
        let frame_seed = (crate::noise::mix(frame as u64 ^ 0xC0E) & 0x00ff_ffff) as f32;
        let gu = GlueU {
            v: [
                [w as f32, h as f32, frame_seed, o.grain.as_ref().map_or(0.0, |g| g.amount) as f32],
                [(o.halation.unwrap_or(0.0) + fx_halation) as f32, 0.8, ab as f32, o.vignette.unwrap_or(0.0) as f32],
                [
                    o.grain.as_ref().map_or(0.0, |g| match g.kind {
                        cue_contracts::cfg::style::GrainKind::Scanlines => 1.0,
                        cue_contracts::cfg::style::GrainKind::Paper => 2.0,
                        _ => 0.0,
                    }),
                    (o.gate_weave.unwrap_or(0.0) * crate::noise::noise1(7, t.as_secs_f64() * 3.0)) as f32,
                    (o.gate_weave.unwrap_or(0.0) * crate::noise::noise1(11, t.as_secs_f64() * 3.0)) as f32,
                    0.0,
                ],
                [lut.domain_min[0], lut.domain_min[1], lut.domain_min[2], if lut_on { 1.0 } else { 0.0 }],
                [lut.domain_max[0], lut.domain_max[1], lut.domain_max[2], lut.size as f32],
            ],
        };
        let goff = slot * USTRIDE;
        let gb = bytemuck::bytes_of(&gu);
        ubytes[goff as usize..goff as usize + gb.len()].copy_from_slice(gb);
        let gbg = self.gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: None,
            layout: &self.glue_bgl,
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                        buffer: &ubuf.buffer,
                        offset: goff,
                        size: wgpu::BufferSize::new(gb.len() as u64),
                    }),
                },
                wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::TextureView(&hdr.view) },
                wgpu::BindGroupEntry { binding: 2, resource: wgpu::BindingResource::Sampler(&self.sampler) },
                wgpu::BindGroupEntry { binding: 3, resource: wgpu::BindingResource::TextureView(&lut.lease.view) },
            ],
        });
        {
            let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("cue.glue"),
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &out.view,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations {
                        load: wgpu::LoadOp::Clear(wgpu::Color::BLACK),
                        store: wgpu::StoreOp::Store,
                    },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            pass.set_pipeline(&self.glue_pipe);
            pass.set_bind_group(0, &gbg, &[]);
            pass.draw(0..3, 0..1);
        }
        let (rb, row, size, rbufs) = self.record_readback(&mut enc, &out, w, h, nv12);
        let t_record = t_start.elapsed();
        self.gpu.queue.write_buffer(&ubuf.buffer, 0, &ubytes);
        let submission = self.gpu.queue.submit([conv.finish(), enc.finish()]);
        rb.buffer.slice(..size).map_async(wgpu::MapMode::Read, |_| {});
        // every resource below is only touched again through the queue, which orders it after
        // this submission, so the leases go back now and the next frame can reuse them
        for (l, _, _) in temps {
            self.pool.give_back(l);
        }
        self.pool.give_back(hdr);
        self.tiles.put_gpu(key.clone(), out, &mut self.pool);
        self.pool.give_back_buffer(ubuf);
        for b in fbufs.into_iter().chain(rbufs) {
            self.pool.give_back_buffer(b);
        }
        Ok(Pending {
            index: frame,
            w,
            h,
            pts: t,
            nv12,
            row,
            size,
            readback: Readback::Gpu { buf: rb, submission },
            key,
            warnings,
            started: t_start,
            t_collect,
            t_record,
        })
    }

    /// Record the readback of a glued output texture: RGBA8 rows, or the packed NV12 planes of
    /// the output transform. Returns the readback buffer, its row pitch and size, and the
    /// buffers to return to the pool after submission.
    fn record_readback(
        &mut self,
        enc: &mut wgpu::CommandEncoder,
        out: &Lease,
        w: u32,
        h: u32,
        nv12: bool,
    ) -> (BufLease, u32, u64, Vec<BufLease>) {
        if nv12 {
            let total = u64::from(w) * u64::from(h) * 3 / 2;
            let y_words = (u64::from(w) * u64::from(h) / 4) as u32;
            let total_words = (total / 4) as u32;
            let dims: [u32; 4] = [w, h, y_words, total_words];
            let ubuf = self.pool.lease_buffer(
                &self.gpu.device,
                BufKey::new(256, wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST),
            );
            self.gpu.queue.write_buffer(&ubuf.buffer, 0, bytemuck::bytes_of(&dims));
            let sbuf = self.pool.lease_buffer(
                &self.gpu.device,
                BufKey::new(total, wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_SRC),
            );
            let bg = self.gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: None,
                layout: &self.nv12_bgl,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                            buffer: &ubuf.buffer,
                            offset: 0,
                            size: wgpu::BufferSize::new(16),
                        }),
                    },
                    wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::TextureView(&out.view) },
                    wgpu::BindGroupEntry {
                        binding: 2,
                        resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                            buffer: &sbuf.buffer,
                            offset: 0,
                            size: wgpu::BufferSize::new(total),
                        }),
                    },
                ],
            });
            {
                let mut cp = enc.begin_compute_pass(&wgpu::ComputePassDescriptor {
                    label: Some("cue.nv12"),
                    timestamp_writes: None,
                });
                cp.set_pipeline(&self.nv12_pipe);
                cp.set_bind_group(0, &bg, &[]);
                cp.dispatch_workgroups(total_words.div_ceil(64), 1, 1);
            }
            let rb = self.pool.lease_buffer(
                &self.gpu.device,
                BufKey::new(total, wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ),
            );
            enc.copy_buffer_to_buffer(&sbuf.buffer, 0, &rb.buffer, 0, total);
            (rb, 0, total, vec![ubuf, sbuf])
        } else {
            let row = (w * 4).div_ceil(256) * 256;
            let size = u64::from(row) * u64::from(h);
            let rb = self.pool.lease_buffer(
                &self.gpu.device,
                BufKey::new(size, wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ),
            );
            enc.copy_texture_to_buffer(
                wgpu::TexelCopyTextureInfo {
                    texture: &out.texture,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                wgpu::TexelCopyBufferInfo {
                    buffer: &rb.buffer,
                    layout: wgpu::TexelCopyBufferLayout {
                        offset: 0,
                        bytes_per_row: Some(row),
                        rows_per_image: Some(h),
                    },
                },
                wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 },
            );
            (rb, row, size, Vec::new())
        }
    }

    /// Wait for a submitted frame, read it back and hash it.
    pub fn collect(&mut self, p: Pending) -> Result<Frame, EngineError> {
        let prof = std::env::var_os("CUE_PROFILE").is_some();
        let t_wait = std::time::Instant::now();
        let (w, h, row, size) = (p.w, p.h, p.row, p.size);
        let fmt = if p.nv12 { TileFormat::Nv12 } else { TileFormat::Rgba8 };
        let (data, waited) = match p.readback {
            Readback::Ready(data) => (data, t_wait.elapsed()),
            Readback::Gpu { buf, submission } => {
                self.gpu
                    .device
                    .poll(wgpu::PollType::Wait { submission_index: Some(submission), timeout: None })
                    .map_err(|e| EngineError::Gpu(GpuError::Readback(e.to_string())))?;
                let waited = t_wait.elapsed();
                let mut data = Vec::with_capacity(size as usize);
                {
                    let slice = buf.buffer.slice(..size);
                    let mapped =
                        slice.get_mapped_range().map_err(|e| EngineError::Gpu(GpuError::Readback(e.to_string())))?;
                    if p.nv12 {
                        data.extend_from_slice(&mapped[..size as usize]);
                    } else {
                        for y in 0..h {
                            let s = (y * row) as usize;
                            data.extend_from_slice(&mapped[s..s + (w * 4) as usize]);
                        }
                    }
                }
                buf.buffer.unmap();
                self.pool.give_back_buffer(buf);
                if self.tiles.keep_ram {
                    self.tiles.put_ram(p.key.clone(), fmt, &data);
                }
                (data, waited)
            }
        };
        let copied = t_wait.elapsed();
        let hash = FrameHash::of(&data);
        if prof {
            eprintln!(
                "cue.render f{}: collect {:?} · record {:?} · wait {:?} · copy {:?} · hash {:?} · latency {:?}",
                p.index,
                p.t_collect,
                p.t_record - p.t_collect,
                waited,
                copied - waited,
                t_wait.elapsed() - copied,
                p.started.elapsed()
            );
        }
        Ok(Frame {
            index: p.index,
            pixels: if p.nv12 {
                // packed NV12: Y rows of `w` bytes, then interleaved UV rows of `w` bytes
                CpuFrame { desc: FrameDesc { w, h, format: PixelFormat::Nv12 }, stride: w, pts: p.pts, data }
            } else {
                CpuFrame { desc: FrameDesc { w, h, format: PixelFormat::Rgba8 }, stride: w * 4, pts: p.pts, data }
            },
            hash,
            warnings: p.warnings,
        })
    }

    /// A decoded footage frame (NV12 or RGBA8) as an exact RGBA8 sRGB still, through the same
    /// input transform the compositor samples (thumbnails, critic stills, the transform's test).
    pub fn footage_still(&mut self, f: &CpuFrame) -> Result<CpuFrame, EngineError> {
        if f.desc.format == PixelFormat::Rgba8 {
            return Ok(f.clone());
        }
        let (w, h) = (f.desc.w, f.desc.h);
        let mut conv =
            self.gpu.device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("cue.still") });
        let mut temps = Vec::new();
        let mut seen = Vec::new();
        let mut bufs = Vec::new();
        let one = OneFrame(f.clone());
        let key = MediaRef::parse("media:still").map_err(|e| EngineError::Asset(e.to_string()))?;
        let idx = self
            .footage_temp(&one, &key, f.pts, &mut temps, &mut seen, &mut conv, &mut bufs)
            .ok_or_else(|| EngineError::Asset("footage frame is not a convertible NV12 frame".into()))?;
        let row = (w * 8).div_ceil(256) * 256;
        let rb = self.pool.lease_buffer(
            &self.gpu.device,
            BufKey::new(u64::from(row) * u64::from(h), wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ),
        );
        let tex = &temps.get(idx).ok_or_else(|| EngineError::Asset("lost footage texture".into()))?.0.texture;
        conv.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture: tex,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: &rb.buffer,
                layout: wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(row), rows_per_image: Some(h) },
            },
            wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 },
        );
        let sub = self.gpu.queue.submit([conv.finish()]);
        let size = u64::from(row) * u64::from(h);
        rb.buffer.slice(..size).map_async(wgpu::MapMode::Read, |_| {});
        self.gpu
            .device
            .poll(wgpu::PollType::Wait { submission_index: Some(sub), timeout: None })
            .map_err(|e| EngineError::Gpu(GpuError::Readback(e.to_string())))?;
        let mut data = Vec::with_capacity((w * h * 4) as usize);
        {
            let mapped = rb
                .buffer
                .slice(..size)
                .get_mapped_range()
                .map_err(|e| EngineError::Gpu(GpuError::Readback(e.to_string())))?;
            for y in 0..h as usize {
                let r = &mapped[y * row as usize..y * row as usize + w as usize * 8];
                for px in r.as_chunks::<8>().0 {
                    for c in 0..3 {
                        let v = f16_to_f32(u16::from_le_bytes([px[c * 2], px[c * 2 + 1]]));
                        data.push((srgb_encode(v) * 255.0).round().clamp(0.0, 255.0) as u8);
                    }
                    data.push(255);
                }
            }
        }
        rb.buffer.unmap();
        self.pool.give_back_buffer(rb);
        for b in bufs {
            self.pool.give_back_buffer(b);
        }
        for (l, _, _) in temps {
            self.pool.give_back(l);
        }
        Ok(CpuFrame { desc: FrameDesc { w, h, format: PixelFormat::Rgba8 }, stride: w * 4, pts: f.pts, data })
    }

    /// A footage frame as a sampleable temp texture, once per `(media, time)` per frame. NV12
    /// (the decoders' BT.709 native output) is converted to linear RGBA16F by a compute pass
    /// recorded into `conv`; RGBA8 uploads as sRGB.
    #[allow(clippy::too_many_arguments)]
    fn footage_temp(
        &mut self,
        media: &dyn Media,
        m: &MediaRef,
        src_t: Ticks,
        temps: &mut Vec<(Lease, u32, u32)>,
        seen: &mut Vec<(MediaRef, Ticks, usize)>,
        conv: &mut wgpu::CommandEncoder,
        bufs: &mut Vec<BufLease>,
    ) -> Option<usize> {
        if let Some((_, _, i)) = seen.iter().find(|(sm, st, _)| sm == m && *st == src_t) {
            return Some(*i);
        }
        let f = media.footage(m, src_t)?;
        let (w, h) = (f.desc.w, f.desc.h);
        let idx = match f.desc.format {
            PixelFormat::Nv12 => {
                if !w.is_multiple_of(2) || !h.is_multiple_of(2) || f.data.len() < (w * h * 3 / 2) as usize {
                    return None;
                }
                let src = self.pool.lease(
                    &self.gpu.device,
                    PoolKey {
                        format: wgpu::TextureFormat::R8Unorm,
                        w,
                        h: h * 3 / 2,
                        usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                        mips: 1,
                        depth: 1,
                    },
                );
                self.gpu.queue.write_texture(
                    wgpu::TexelCopyTextureInfo {
                        texture: &src.texture,
                        mip_level: 0,
                        origin: wgpu::Origin3d::ZERO,
                        aspect: wgpu::TextureAspect::All,
                    },
                    &f.data[..(w * h * 3 / 2) as usize],
                    wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(w), rows_per_image: Some(h * 3 / 2) },
                    wgpu::Extent3d { width: w, height: h * 3 / 2, depth_or_array_layers: 1 },
                );
                let dst = self.pool.lease(
                    &self.gpu.device,
                    PoolKey {
                        format: wgpu::TextureFormat::Rgba16Float,
                        w,
                        h,
                        usage: wgpu::TextureUsages::TEXTURE_BINDING
                            | wgpu::TextureUsages::STORAGE_BINDING
                            | wgpu::TextureUsages::COPY_SRC,
                        mips: 1,
                        depth: 1,
                    },
                );
                let ub = self.pool.lease_buffer(
                    &self.gpu.device,
                    BufKey::new(256, wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST),
                );
                self.gpu.queue.write_buffer(&ub.buffer, 0, bytemuck::bytes_of(&[w, h, 0u32, 0u32]));
                let bg = self.gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: None,
                    layout: &self.yuv_bgl,
                    entries: &[
                        wgpu::BindGroupEntry {
                            binding: 0,
                            resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                buffer: &ub.buffer,
                                offset: 0,
                                size: wgpu::BufferSize::new(16),
                            }),
                        },
                        wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::TextureView(&src.view) },
                        wgpu::BindGroupEntry { binding: 2, resource: wgpu::BindingResource::TextureView(&dst.view) },
                    ],
                });
                {
                    let mut cp = conv.begin_compute_pass(&wgpu::ComputePassDescriptor {
                        label: Some("cue.yuv"),
                        timestamp_writes: None,
                    });
                    cp.set_pipeline(&self.yuv_pipe);
                    cp.set_bind_group(0, &bg, &[]);
                    cp.dispatch_workgroups(w.div_ceil(8), h.div_ceil(8), 1);
                }
                bufs.push(ub);
                temps.push((src, w, h * 3 / 2));
                temps.push((dst, w, h));
                temps.len() - 1
            }
            _ => {
                temps.push((self.upload_mips(&f, true, false), w, h));
                temps.len() - 1
            }
        };
        seen.push((m.clone(), src_t, idx));
        Some(idx)
    }

    /// A kit raster with its placement, memoised by content like every raster.
    fn placed_cached(
        &mut self,
        key: ContentHash,
        make: impl FnOnce() -> crate::kit::Placed,
    ) -> (ContentHash, [f64; 2], [f64; 2]) {
        if let Some(g) = self.placed.get(&key).copied()
            && let Some(v) = self.rasters.get(&key)
            && self.images.contains_key(&v.0)
        {
            let hash = v.0.clone();
            self.image_used.insert(hash.clone(), self.clock);
            return (hash, g.0, g.1);
        }
        let crate::kit::Placed { raster, center, size } = make();
        self.placed.insert(key.clone(), (center, size));
        let (hash, _, _) = self.raster_cached(key, move || raster);
        (hash, center, size)
    }

    /// Rasterise on the CPU (deterministic) once per content key; upload with its mip chain.
    fn raster_cached(&mut self, key: ContentHash, make: impl FnOnce() -> raster::Raster) -> (ContentHash, u32, u32) {
        // a raster whose texture the budget evicted is rasterised again (deterministic, so the
        // same pixels come back)
        if let Some(v) = self.rasters.get(&key)
            && self.images.contains_key(&v.0)
        {
            self.image_used.insert(v.0.clone(), self.clock);
            return v.clone();
        }
        let r = make();
        let f = CpuFrame {
            desc: FrameDesc { w: r.w, h: r.h, format: PixelFormat::Rgba8 },
            stride: r.w * 4,
            pts: Ticks::ZERO,
            data: r.rgba,
        };
        let hash = ContentHash::of(&f.data);
        if !self.images.contains_key(&hash) {
            let lease = self.upload(&f, false);
            self.images.insert(hash.clone(), (lease, f.desc.w, f.desc.h));
        }
        self.image_used.insert(hash.clone(), self.clock);
        let v = (hash, r.w, r.h);
        self.rasters.insert(key, v.clone());
        v
    }

    #[allow(clippy::too_many_arguments)]
    fn subject(
        &mut self,
        media: &dyn Media,
        m: &MediaRef,
        src_t: Ticks,
        footage: usize,
        zoom: f64,
        roll: f64,
        material: Option<Material>,
        z: f64,
        temps: &mut Vec<(Lease, u32, u32)>,
        conv: &mut wgpu::CommandEncoder,
        bufs: &mut Vec<BufLease>,
    ) -> Option<CardDraw> {
        let a = media.matte(m, src_t)?;
        let matte_idx = self.matte_temp(&a, temps)?;
        // the half-resolution matte becomes a full-resolution alpha guided by the frame, with the
        // edge band decontaminated (01 §15); the subject card samples that texture directly
        let refined = self.matte_refine.record(
            &self.gpu,
            &mut self.pool,
            conv,
            &self.sampler,
            temps,
            footage,
            matte_idx,
            bufs,
        )?;
        let mut c = footage_card(Tex::Temp(refined), zoom, roll, material, z);
        c.order = (z, "~subject".into());
        Some(c)
    }

    /// Upload a matte frame (R8) as a temp texture.
    fn matte_temp(&mut self, a: &CpuFrame, temps: &mut Vec<(Lease, u32, u32)>) -> Option<usize> {
        if a.desc.w == 0 || a.desc.h == 0 || a.desc.format != PixelFormat::R8 {
            return None;
        }
        let mkey = PoolKey {
            format: wgpu::TextureFormat::R8Unorm,
            w: a.desc.w,
            h: a.desc.h,
            usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
            mips: 1,
            depth: 1,
        };
        let ml = self.pool.lease(&self.gpu.device, mkey);
        self.gpu.queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &ml.texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            &a.data,
            wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(a.stride), rows_per_image: Some(a.desc.h) },
            wgpu::Extent3d { width: a.desc.w, height: a.desc.h, depth_or_array_layers: 1 },
        );
        temps.push((ml, a.desc.w, a.desc.h));
        Some(temps.len() - 1)
    }

    /// The refined subject of one footage frame and its half-resolution matte (01 §15), read
    /// back as linear straight-alpha RGBA: decontaminated colour and full-resolution alpha.
    /// The same passes the compositor records for a subject card (tests, Developer Mode).
    pub fn refine_matte(&mut self, footage: &CpuFrame, matte: &CpuFrame) -> Result<Vec<[f32; 4]>, EngineError> {
        let (w, h) = (footage.desc.w, footage.desc.h);
        let mut conv =
            self.gpu.device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("cue.refine") });
        let mut temps = Vec::new();
        let mut seen = Vec::new();
        let mut bufs = Vec::new();
        let one = OneFrame(footage.clone());
        let key = MediaRef::parse("media:still").map_err(|e| EngineError::Asset(e.to_string()))?;
        let fi = self
            .footage_temp(&one, &key, footage.pts, &mut temps, &mut seen, &mut conv, &mut bufs)
            .ok_or_else(|| EngineError::Asset("footage frame is not convertible".into()))?;
        let mi = self.matte_temp(matte, &mut temps).ok_or_else(|| EngineError::Asset("matte is not R8".into()))?;
        let oi = self
            .matte_refine
            .record(&self.gpu, &mut self.pool, &mut conv, &self.sampler, &mut temps, fi, mi, &mut bufs)
            .ok_or_else(|| EngineError::Asset("matte refinement".into()))?;
        let row = (w * 8).div_ceil(256) * 256;
        let size = u64::from(row) * u64::from(h);
        let rb = self.pool.lease_buffer(
            &self.gpu.device,
            BufKey::new(size, wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ),
        );
        conv.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture: &temps[oi].0.texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: &rb.buffer,
                layout: wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(row), rows_per_image: Some(h) },
            },
            wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 },
        );
        let sub = self.gpu.queue.submit([conv.finish()]);
        rb.buffer.slice(..size).map_async(wgpu::MapMode::Read, |_| {});
        self.gpu
            .device
            .poll(wgpu::PollType::Wait { submission_index: Some(sub), timeout: None })
            .map_err(|e| EngineError::Gpu(GpuError::Readback(e.to_string())))?;
        let mut out = Vec::with_capacity((w * h) as usize);
        {
            let mapped = rb
                .buffer
                .slice(..size)
                .get_mapped_range()
                .map_err(|e| EngineError::Gpu(GpuError::Readback(e.to_string())))?;
            for y in 0..h as usize {
                for px in mapped[y * row as usize..y * row as usize + w as usize * 8].as_chunks::<8>().0 {
                    out.push(std::array::from_fn(|c| f16_to_f32(u16::from_le_bytes([px[c * 2], px[c * 2 + 1]]))));
                }
            }
        }
        rb.buffer.unmap();
        self.pool.give_back_buffer(rb);
        for b in bufs {
            self.pool.give_back_buffer(b);
        }
        for (l, _, _) in temps {
            self.pool.give_back(l);
        }
        Ok(out)
    }
}

/// A `Media` that holds one footage frame (stills).
struct OneFrame(CpuFrame);

impl InputIdentity for OneFrame {
    fn media_identity(&self, _m: &MediaRef) -> Option<ContentHash> {
        Some(ContentHash::of(&self.0.data))
    }
}

impl Media for OneFrame {
    fn footage(&self, _m: &MediaRef, _t: Ticks) -> Option<CpuFrame> {
        Some(self.0.clone())
    }
    fn matte(&self, _m: &MediaRef, _t: Ticks) -> Option<CpuFrame> {
        None
    }
    fn part_texture(&self, _s: &ResRef, _f: &str) -> Option<CpuFrame> {
        None
    }
}

/// IEEE 754 binary16 → f32.
#[must_use]
pub fn f16_to_f32(h: u16) -> f32 {
    let sign = if h & 0x8000 != 0 { -1.0 } else { 1.0 };
    let exp = i32::from((h >> 10) & 0x1f);
    let man = f32::from(h & 0x3ff);
    match exp {
        0 => sign * man * 2f32.powi(-24),
        31 => {
            if man == 0.0 {
                sign * f32::INFINITY
            } else {
                f32::NAN
            }
        }
        e => sign * (1.0 + man / 1024.0) * 2f32.powi(e - 15),
    }
}

/// Linear → sRGB-encoded (the piecewise sRGB OETF).
#[must_use]
pub fn srgb_encode(v: f32) -> f32 {
    let v = v.clamp(0.0, 1.0);
    if v <= 0.003_130_8 { v * 12.92 } else { 1.055 * v.powf(1.0 / 2.4) - 0.055 }
}

fn footage_card(tex: Tex, zoom: f64, roll: f64, material: Option<Material>, z: f64) -> CardDraw {
    CardDraw {
        tex,
        screen: Some((zoom, roll)),
        center: [0.0, 0.0, z],
        size: [1.0, 1.0],
        rotation: 0.0,
        tilt: 0.0,
        opacity: 1.0,
        blur: 0.0,
        vel: [[0.0; 2]; 4],
        premult: false,
        shadow: false,
        tint: None,
        material,
        light: None,
        glow: 0.0,
        seed: 0,
        boil: 0.0,
        order: (z, "~footage".into()),
    }
}

/// Projected corners of a card (TL, TR, BL, BR): clip positions, world positions, output
/// pixel positions (y down), and the camera-space depth of its centre. `grow` enlarges the card
/// in its own plane by that fraction of its size on each side (blur margins). `None` when the
/// card is behind the camera.
#[allow(clippy::type_complexity)]
fn project(
    d: &CardDraw,
    cam: &CameraState,
    aspect: f64,
    w: u32,
    h: u32,
    grow: [f64; 2],
) -> Option<([[f32; 4]; 4], [[f32; 4]; 4], [[f64; 2]; 4], f64)> {
    let corners = [[-0.5, 0.5], [0.5, 0.5], [-0.5, -0.5], [0.5, -0.5]];
    let mut clip = [[0.0f32; 4]; 4];
    let mut world = [[0.0f32; 4]; 4];
    let mut px = [[0.0f64; 2]; 4];
    let dist = camera_distance(cam.fov);
    let s0 = (-DEPTH_WARP * d.center[2]).exp();
    let centre_depth = dist * s0 - cam.dolly * dist;
    for (i, c) in corners.iter().enumerate() {
        let c = [c[0] * (1.0 + 2.0 * grow[0]), c[1] * (1.0 + 2.0 * grow[1])];
        if let Some((zoom, roll)) = d.screen {
            // footage fills the frame (a push on a talking head is a zoom into the footage)
            let (s, co) = roll.to_radians().sin_cos();
            let x = c[0] * 2.0 * zoom;
            let y = c[1] * 2.0 * zoom;
            let (nx, ny) = (x * co - y * s, x * s + y * co);
            clip[i] = [nx as f32, ny as f32, 0.5, 1.0];
            world[i] = [(c[0] * aspect) as f32, c[1] as f32, d.center[2] as f32, 1.0];
            px[i] = [(nx + 1.0) * 0.5 * f64::from(w), (1.0 - ny) * 0.5 * f64::from(h)];
            continue;
        }
        // authored positions and sizes are screen units at rest; depth scales them so the card
        // projects where it was placed, and parallax emerges from camera motion (01 §3)
        let (sr, cr) = d.rotation.to_radians().sin_cos();
        let lx = c[0] * d.size[0];
        let ly = c[1] * d.size[1];
        let (rx, ry) = (lx * cr - ly * sr, lx * sr + ly * cr);
        let lz = ry * d.tilt.to_radians().sin();
        let ry = ry * d.tilt.to_radians().cos();
        let wx = (d.center[0] + rx) * s0;
        let wy = (d.center[1] + ry) * s0;
        let depth = dist * s0 - lz * s0 - cam.dolly * dist;
        let v = rot([wx - cam.x, wy - cam.y, -depth], cam.rx, cam.ry, cam.rz);
        let wz = -v[2];
        if wz < 0.02 {
            return None;
        }
        let ndc_x = v[0] * dist / wz * 2.0 / aspect;
        let ndc_y = v[1] * dist / wz * 2.0;
        clip[i] = [(ndc_x * wz) as f32, (ndc_y * wz) as f32, (0.5 * wz) as f32, wz as f32];
        world[i] = [(d.center[0] + rx) as f32, (d.center[1] + ry) as f32, d.center[2] as f32, 1.0];
        px[i] = [(ndc_x + 1.0) * 0.5 * f64::from(w), (1.0 - ndc_y) * 0.5 * f64::from(h)];
    }
    Some((clip, world, px, centre_depth))
}

/// The screen velocity of a card's corners across the shutter: the card re-posed with the
/// node's state at shutter open and close, projected through the camera at those instants.
/// Analytic (01 §6): computed from the motion, never from frame differences.
#[allow(clippy::too_many_arguments)]
fn velocity(
    d: &CardDraw,
    st: &NodeState,
    open: &NodeState,
    close: &NodeState,
    cam_open: &CameraState,
    cam_close: &CameraState,
    aspect: f64,
    w: u32,
    h: u32,
) -> [[f64; 2]; 4] {
    let pose = |s: &NodeState| -> CardDraw {
        let k = if st.scale.abs() > 1e-9 { s.scale / st.scale } else { 1.0 };
        CardDraw {
            tex: Tex::Temp(0),
            screen: None,
            center: [d.center[0] + s.pos[0] - st.pos[0], d.center[1] + s.pos[1] - st.pos[1], d.center[2]],
            size: [d.size[0] * k, d.size[1] * k],
            rotation: d.rotation + (s.rotation + s.hinge_deg) - (st.rotation + st.hinge_deg),
            tilt: d.tilt + s.tilt - st.tilt,
            opacity: d.opacity,
            blur: 0.0,
            vel: [[0.0; 2]; 4],
            premult: d.premult,
            shadow: d.shadow,
            tint: None,
            material: None,
            light: None,
            glow: 0.0,
            seed: 0,
            boil: 0.0,
            order: (0.0, String::new()),
        }
    };
    let (Some(a), Some(b)) = (
        project(&pose(open), cam_open, aspect, w, h, [0.0; 2]),
        project(&pose(close), cam_close, aspect, w, h, [0.0; 2]),
    ) else {
        return [[0.0; 2]; 4];
    };
    std::array::from_fn(|i| [b.2[i][0] - a.2[i][0], b.2[i][1] - a.2[i][1]])
}

/// Blur radius of a card in output pixels: the thin-lens circle of confusion from the camera's
/// focus and aperture (01 §4), plus the node's own `blur` (rack-focus presets).
fn blur_radius_px(d: &CardDraw, cam: &CameraState, centre_depth: f64, h: u32) -> f64 {
    let coc = match cam.focus_z {
        Some(fz) if cam.aperture > 0.0 && d.screen.is_none() => {
            let dist = camera_distance(cam.fov);
            let df = dist * (-DEPTH_WARP * fz).exp() - cam.dolly * dist;
            // CoC as a fraction of frame height: aperture · |d − d_f| / d, scaled so aperture 2
            // blurs the far plate of a rack by ≈ 1.5 % of the frame
            0.01 * cam.aperture * (centre_depth - df).abs() / centre_depth.max(1e-6)
        }
        _ => 0.0,
    };
    (coc * 0.5 + d.blur * 0.03) * f64::from(h)
}

/// Project a card and fill its uniforms. `None` when the card is behind the camera.
fn card_uniform(d: &CardDraw, cam: &CameraState, aspect: f64, w: u32, h: u32) -> Option<CardU> {
    let (_, _, base_px, depth) = project(d, cam, aspect, w, h, [0.0; 2])?;
    let radius = blur_radius_px(d, cam, depth, h);
    let speed = d.vel.iter().map(|v| (v[0] * v[0] + v[1] * v[1]).sqrt()).fold(0.0, f64::max);
    // blurred cards grow by the blur's reach so their silhouettes soften outward too
    let margin_px = if radius > 0.25 || speed > 0.5 { radius + 0.5 * speed + 1.0 } else { 0.0 };
    let len = |a: [f64; 2], b: [f64; 2]| ((a[0] - b[0]).powi(2) + (a[1] - b[1]).powi(2)).sqrt().max(1.0);
    let grow = if d.screen.is_none() && margin_px > 0.0 {
        [margin_px / len(base_px[0], base_px[1]), margin_px / len(base_px[0], base_px[2])]
    } else {
        [0.0; 2]
    };
    let (clip, world, _, _) = project(d, cam, aspect, w, h, grow)?;
    let mut v = [[0.0f32; 4]; 14];
    v[0] = [-grow[0] as f32, -grow[1] as f32, (1.0 + grow[0]) as f32, (1.0 + grow[1]) as f32];
    v[1] = [d.opacity as f32, radius as f32, if d.premult { 1.0 } else { 0.0 }, if d.shadow { 1.0 } else { 0.0 }];
    v[2] = match d.tint {
        Some(Rgba(c)) => [c[0], c[1], c[2], 1.0],
        None => [0.0; 4],
    };
    if let Some(m) = &d.material {
        let stops: Vec<[f32; 3]> =
            m.remap.iter().filter_map(|t| PALETTE.with(|p| p.borrow().get(t.as_str()).copied())).collect();
        let n = stops.len().min(3);
        for (k, s) in stops.iter().take(3).enumerate() {
            v[3 + k] = [s[0], s[1], s[2], 0.0];
        }
        v[3][3] = n as f32;
        v[4][3] = m.levels as f32;
        v[5][3] = match m.texture.kind {
            TextureKind::Flat => 0.0,
            TextureKind::Stipple => 1.0,
            TextureKind::Halftone => 2.0,
            TextureKind::Chalk => 3.0,
            TextureKind::Riso => 4.0,
        };
        v[9] = [
            m.texture.density.unwrap_or(0.6) as f32,
            m.texture.dot.unwrap_or(1.0) as f32,
            0.25,
            m.edge.as_ref().map_or(0.0, |e| e.tooth) as f32,
        ];
    } else {
        v[9] = [0.0, 0.0, 0.25, 0.0];
    }
    if let Some(l) = &d.light {
        let dir = [l.aim[0] - l.pos[0], l.aim[1] - l.pos[1], l.aim[2] - l.pos[2]];
        let m = (dir[0] * dir[0] + dir[1] * dir[1] + dir[2] * dir[2]).sqrt().max(1e-6);
        let col = kelvin(l.warmth);
        let half = (l.angle / 2.0).to_radians();
        v[6] = [l.pos[0] as f32, l.pos[1] as f32, l.pos[2] as f32, 1.0];
        v[7] = [(dir[0] / m) as f32, (dir[1] / m) as f32, (dir[2] / m) as f32, half.cos() as f32];
        v[8] = [
            (col[0] * l.intensity) as f32,
            (col[1] * l.intensity) as f32,
            (col[2] * l.intensity) as f32,
            (half * (1.0 - l.softness)).cos() as f32,
        ];
        v[9][2] = l.ambient as f32;
    }
    v[10] = [d.boil as f32, d.seed as f32, 0.0, 0.0];
    v[11] = [w as f32, h as f32, (d.seed & 0xffff) as f32, d.glow as f32];
    v[12] = [d.vel[0][0] as f32, d.vel[0][1] as f32, d.vel[1][0] as f32, d.vel[1][1] as f32];
    v[13] = [d.vel[2][0] as f32, d.vel[2][1] as f32, d.vel[3][0] as f32, d.vel[3][1] as f32];
    Some(CardU { clip, world, v })
}

/// Hash of everything in the engine that changes pixels: the crate version, the shaders and
/// every file of the library (curves, looks, lights, fonts).
fn engine_fingerprint(library_dir: &Path) -> ContentHash {
    fn walk(dir: &Path, out: &mut Vec<(String, Vec<u8>)>) {
        let Ok(rd) = std::fs::read_dir(dir) else { return };
        let mut es: Vec<_> = rd.filter_map(Result::ok).map(|e| e.path()).collect();
        es.sort();
        for p in es {
            if p.is_dir() {
                walk(&p, out);
            } else if let Ok(b) = std::fs::read(&p) {
                out.push((p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(), b));
            }
        }
    }
    let mut files = Vec::new();
    walk(library_dir, &mut files);
    let mut h = blake3::Hasher::new();
    h.update(env!("CARGO_PKG_VERSION").as_bytes());
    for src in [
        include_str!("shaders/card.wgsl"),
        include_str!("shaders/glue.wgsl"),
        include_str!("shaders/nv12.wgsl"),
        include_str!("shaders/matte.wgsl"),
        include_str!("shaders/yuv.wgsl"),
    ] {
        h.update(src.as_bytes());
    }
    for (name, bytes) in files {
        h.update(name.as_bytes());
        h.update(&(bytes.len() as u64).to_le_bytes());
        h.update(&bytes);
    }
    ContentHash::of(h.finalize().as_bytes())
}

thread_local! {
    /// The palette of the frame being rendered (material remap stops), linear RGB.
    static PALETTE: std::cell::RefCell<HashMap<String, [f32; 3]>> = std::cell::RefCell::new(HashMap::new());
}

/// Set the palette used by material remaps for the current thread's frames.
pub fn set_palette(ir: &Ir) {
    PALETTE.with(|p| {
        let mut p = p.borrow_mut();
        p.clear();
        for (k, c) in &ir.palette {
            p.insert(k.clone(), [c.0[0], c.0[1], c.0[2]]);
        }
    });
}

/// A kit card's centre: the node position plus the raster's offset, turned and scaled with the
/// node (frame heights, y up).
fn placed_center(st: &NodeState, c: [f64; 2], z: f64) -> [f64; 3] {
    let (s, co) = st.rotation.to_radians().sin_cos();
    let (x, y) = (c[0] * st.scale, c[1] * st.scale);
    [st.pos[0] + x * co - y * s, st.pos[1] + x * s + y * co, z]
}

/// A rig fill as sRGB8: a palette colour, or a material's darkest remap token.
fn fill_rgb(f: &IrFill, ir: &Ir) -> [u8; 3] {
    let lin = match f {
        IrFill::Colour(c) => *c,
        IrFill::Material(_, m) => {
            m.remap.last().and_then(|t| ir.palette.get(t.as_str()).copied()).unwrap_or(Rgba([0.0, 0.0, 0.0, 1.0]))
        }
    };
    let q = |v: f32| (srgb_encode(v) * 255.0).round() as u8;
    [q(lin.0[0]), q(lin.0[1]), q(lin.0[2])]
}

/// `mask_fill`: the part's silhouette fills from the bottom up to `level` (0..1) with a
/// vertical gradient `g0 → g1`; a cloud edge billows with seeded noise in time.
fn mask_fill(f: &CpuFrame, level: f64, g0: [u8; 3], g1: [u8; 3], cloud: Option<(u64, f64)>) -> CpuFrame {
    let (w, h) = (f.desc.w as usize, f.desc.h as usize);
    let mut out = f.clone();
    for x in 0..w {
        let edge =
            cloud.map_or(0.0, |(seed, t)| 0.035 * crate::noise::fbm1(seed, x as f64 / w as f64 * 6.0 + t * 0.6, 3));
        let top = (level + edge).clamp(0.0, 1.0);
        for y in 0..h {
            let up = 1.0 - (y as f64 + 0.5) / h as f64;
            if up > top {
                continue;
            }
            let i = y * f.stride as usize + x * 4;
            let k = if top > 0.0 { (up / top).clamp(0.0, 1.0) } else { 0.0 };
            for c in 0..3 {
                let g = f64::from(g0[c]) + (f64::from(g1[c]) - f64::from(g0[c])) * k;
                out.data[i + c] = (g * 0.92 + f64::from(f.data[i + c]) * 0.08).round() as u8;
            }
        }
    }
    out
}

/// `split_wipe`: two fills meet at `at` across `axis`, each wiping in from its own edge as
/// `p` goes 0 → 1, inside the part's silhouette.
fn split_wipe(f: &CpuFrame, axis: Axis, at: f64, p: f64, a: [u8; 3], b: [u8; 3]) -> CpuFrame {
    let (w, h) = (f.desc.w as usize, f.desc.h as usize);
    let mut out = f.clone();
    let p = p.clamp(0.0, 1.0);
    for y in 0..h {
        for x in 0..w {
            let u = match axis {
                Axis::X => (x as f64 + 0.5) / w as f64,
                Axis::Y => (y as f64 + 0.5) / h as f64,
            };
            let col = if u < at * p {
                a
            } else if u > 1.0 - (1.0 - at) * p {
                b
            } else {
                continue;
            };
            let i = y * f.stride as usize + x * 4;
            out.data[i..i + 3].copy_from_slice(&col);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]
    use super::*;

    fn card(z: f64) -> CardDraw {
        CardDraw {
            tex: Tex::Temp(0),
            screen: None,
            center: [0.0, 0.0, z],
            size: [0.4, 0.2],
            rotation: 0.0,
            tilt: 0.0,
            opacity: 1.0,
            blur: 0.0,
            vel: [[0.0; 2]; 4],
            premult: true,
            shadow: false,
            tint: None,
            material: None,
            light: None,
            glow: 0.0,
            seed: 0,
            boil: 0.0,
            order: (z, String::new()),
        }
    }

    /// Thin-lens DoF: a card on the focal plane is sharp; off it the circle of confusion grows
    /// with defocus and with aperture; no aperture means everything sharp.
    #[test]
    fn circle_of_confusion_follows_focus_and_aperture() {
        let cam = CameraState { focus_z: Some(0.0), aperture: 2.0, ..CameraState::default() };
        let depth = |d: &CardDraw| project(d, &cam, 0.5625, 1080, 1920, [0.0; 2]).unwrap().3;
        let (near, focal, far) = (card(2.0), card(0.0), card(-8.0)); // a foreground card, the subject, a plate
        assert!(blur_radius_px(&focal, &cam, depth(&focal), 1920) < 1e-9);
        let r_far = blur_radius_px(&far, &cam, depth(&far), 1920);
        let r_near = blur_radius_px(&near, &cam, depth(&near), 1920);
        assert!(r_far > 10.0 && r_near > 3.0, "defocused cards blur ({r_near}, {r_far})");
        assert!((r_far / 1920.0 - 0.0068).abs() < 0.002, "a plate at z=-8 blurs ≈ 1.4 % CoC: {r_far}");
        let wide = CameraState { aperture: 4.0, ..cam };
        assert!(blur_radius_px(&far, &wide, depth(&far), 1920) > r_far * 1.9);
        let pinhole = CameraState { aperture: 0.0, ..cam };
        assert!(blur_radius_px(&far, &pinhole, depth(&far), 1920) < 1e-9);
    }

    /// Analytic motion blur: a still card has zero shutter velocity; a card moving right moves
    /// every corner right by its projected displacement; a camera pan moves it the other way.
    #[test]
    fn shutter_velocity_is_the_projected_motion() {
        let d = card(0.0);
        let cam = CameraState::default();
        let st = NodeState::default();
        let still = velocity(&d, &st, &st, &st, &cam, &cam, 0.5625, 1080, 1920);
        assert!(still.iter().flatten().all(|v| v.abs() < 1e-9));
        let open = NodeState { pos: [-0.01, 0.0], ..st };
        let close = NodeState { pos: [0.01, 0.0], ..st };
        let moving = velocity(&d, &st, &open, &close, &cam, &cam, 0.5625, 1080, 1920);
        for c in moving {
            assert!(c[0] > 10.0 && c[1].abs() < 1e-6, "rightward motion projects rightward: {c:?}");
        }
        let pan_open = CameraState { x: -0.01, ..cam };
        let pan_close = CameraState { x: 0.01, ..cam };
        let panned = velocity(&d, &st, &st, &st, &pan_open, &pan_close, 0.5625, 1080, 1920);
        for c in panned {
            assert!(c[0] < -10.0, "a pan right moves the card left on screen: {c:?}");
        }
    }
}
