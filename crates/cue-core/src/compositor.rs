//! The 2.5D lit compositor (01 §3–5, §8, §10, §15): every visible node becomes a card in real
//! perspective (parallax is the projection, not a setting), lit in luminance, locked to the
//! palette by its material; footage and the matted subject are screen cards; the glue pass binds
//! the frame. Preview and export run this same code; only the output size differs (invariant 2).

use std::collections::HashMap;
use std::path::Path;

use bytemuck::{Pod, Zeroable};
use cue_contracts::cfg::style::{Material, TextureKind};
use cue_contracts::codes::Diagnostic;
use cue_contracts::doc::node::{Axis, BlendMode, MaskEdge, TrackMatte};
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
use crate::textblock::SAFE_W;
/// Seconds an ink-bleed transition takes each side of its cut.
const TRANSITION_INK: f64 = 0.45;
/// Seconds a smear transition takes each side of its cut.
const TRANSITION_SMEAR: f64 = 0.16;
/// Half-window of the radial zoom-blur transition, seconds each side of the cut.
const TRANSITION_ZOOM: f64 = 0.14;
/// Half-window of the whip pan, seconds each side of the cut.
const TRANSITION_WHIP: f64 = 0.12;
/// Half-window of the bloom flash, seconds each side of the cut.
const TRANSITION_FLASH: f64 = 0.15;

/// Footage, mattes and part textures: provided by `cue-media` and `cue-index`. Every media has
/// an identity (`InputIdentity`) so the tile cache can key frames by their inputs.
pub trait Media: InputIdentity {
    /// The source frame shown at source time `src_t`, RGBA8 straight alpha, sRGB.
    fn footage(&self, media: &MediaRef, src_t: Ticks) -> Option<CpuFrame>;
    /// The subject matte at `src_t`, R8 (02 stage 6).
    fn matte(&self, media: &MediaRef, src_t: Ticks) -> Option<CpuFrame>;
    /// One texture of a part set, RGBA8 straight alpha, sRGB.
    fn part_texture(&self, set: &ResRef, file: &str) -> Option<CpuFrame>;
    /// Relative inverse depth at `src_t` (near = 255), R8, the index's depth plane (02 stage 6);
    /// `None` where the media has none.
    fn depth(&self, media: &MediaRef, src_t: Ticks) -> Option<CpuFrame>;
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
    #[error("shader {0}")]
    Shader(String),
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
    v: [[f32; 4]; 23],
}

/// One vertex of a deformed card (`vs_mesh`): clip position, card-local uv, world position with
/// the vertex's shade in `w`, screen velocity across the shutter.
#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct MeshVertex {
    clip: [f32; 4],
    luv: [f32; 2],
    world: [f32; 4],
    vel: [f32; 2],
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
    screen: Option<(f64, f64, f64)>,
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
    /// A shadow pass drawn as a feathered rectangle (a borderless crop's drop shadow): the quad
    /// is grown by the feather and the alpha falls off to its edge, instead of the card's alpha.
    soft_rect: bool,
    tint: Option<Rgba>,
    material: Option<Material>,
    light: Option<LightPreset>,
    glow: f64,
    seed: u32,
    boil: f64,
    order: (f64, String),
    /// The v1 surface stack.
    surf: Surf,
}

/// A card's v1 surface: yaw, mesh deform, texture sub-rect, mask, frame and back stock.
#[derive(Clone, Default)]
struct Surf {
    /// Yaw, degrees.
    spin: f64,
    deform: Option<(cue_contracts::doc::node::Deform, f64)>,
    /// Seconds into the node (travelling waves).
    phase: f64,
    /// The texture rect the card shows (a view's crop), `None` = the whole texture.
    uv: Option<[f64; 4]>,
    /// kind, amount, angle (rad), feather (card.wgsl `mask`).
    mask: [f32; 4],
    /// A map mask's image (a cached image).
    mask_map: Option<ContentHash>,
    /// Corner radius and border width, card heights.
    radius: f64,
    border_w: f64,
    border: Option<[f32; 3]>,
    /// The border is a specular glass rim (lit along the top edge, translucent), not card stock.
    rim: bool,
    /// A traveling diagonal light sweep across the type as it lands (strength, 0 = none).
    sheen: f64,
    back: Option<[f32; 3]>,
    /// The texture holds premultiplied linear colour (a layer shader's output).
    lin: bool,
    /// A layer-stage shader the card's texture runs through first (`shader=`).
    layer: Option<LayerFx>,
    /// Geometry a text finish adds round the type (a selection box, a pill): the node's own
    /// `shader=` styles the type, not this.
    decor: bool,
    // Screen-aligned RGBA already projected by the browser.
    viewport_overlay: bool,
    /// How the card composites over what is below it.
    blend: BlendMode,
    /// The colour its glow blooms in (linear), else its own colour.
    glow_tint: Option<[f32; 3]>,
    /// A track matte: the source node's id and how it gates this card.
    track: Option<(String, TrackMatte)>,
    /// This card belongs to a track-matte source: drawn only into that matte, never the frame.
    matte_src: Option<String>,
}

/// A layer-stage shader bound to a card.
#[derive(Clone)]
struct LayerFx {
    compiled: std::sync::Arc<crate::plugin::Compiled>,
    params: [[f32; 4]; 4],
    seed: f32,
}

/// A frame-stage shader pass (`fx` node): drawn at its depth over everything below it.
struct FxPass {
    order: (f64, String),
    compiled: std::sync::Arc<crate::plugin::Compiled>,
    amount: f32,
    region: f32,
    params: [[f32; 4]; 4],
    seed: f32,
}

/// Shader params (up to 16) packed into the uniform's four vec4s.
fn pack_params(p: &[f64]) -> [[f32; 4]; 4] {
    let mut out = [[0.0f32; 4]; 4];
    for (i, v) in p.iter().take(16).enumerate() {
        out[i / 4][i % 4] = *v as f32;
    }
    out
}

/// A card's bind group, its mesh vertex range (deformed cards), its depth order and its blend.
type CardGroup = (wgpu::BindGroup, Option<std::ops::Range<u32>>, (f64, String), BlendMode);

/// The card pipelines for each hardware blend (overlay draws with `normal`, reading a backdrop).
struct CardPipes {
    flat: [wgpu::RenderPipeline; 4],
    mesh: [wgpu::RenderPipeline; 4],
}

fn blend_slot(b: BlendMode) -> usize {
    match b {
        BlendMode::Normal | BlendMode::Overlay => 0,
        BlendMode::Add => 1,
        BlendMode::Screen => 2,
        BlendMode::Multiply => 3,
    }
}

/// Premultiplied blend states: over, add, screen, multiply.
fn blend_states() -> [wgpu::BlendState; 4] {
    use wgpu::{BlendComponent as C, BlendFactor as F, BlendOperation as O};
    let alpha = C { src_factor: F::One, dst_factor: F::OneMinusSrcAlpha, operation: O::Add };
    let col = |src_factor, dst_factor| C { src_factor, dst_factor, operation: O::Add };
    [
        wgpu::BlendState { color: col(F::One, F::OneMinusSrcAlpha), alpha },
        wgpu::BlendState { color: col(F::One, F::One), alpha },
        wgpu::BlendState { color: col(F::One, F::OneMinusSrc), alpha },
        wgpu::BlendState { color: col(F::Dst, F::OneMinusSrcAlpha), alpha },
    ]
}

/// Draw `groups` in order, snapshotting the frame where a card needs what is below it: the
/// subject card (light wrap reads the plates behind it) and overlay cards (their backdrop).
#[allow(clippy::too_many_arguments)]
fn draw_range(
    enc: &mut wgpu::CommandEncoder,
    hdr: &Lease,
    mut clear: bool,
    groups: &[CardGroup],
    wrap: Option<&Lease>,
    backdrop: Option<&Lease>,
    pipes: &CardPipes,
    vbuf: Option<&wgpu::Buffer>,
    size: (u32, u32),
) {
    let mut wrapped = false;
    let mut s = 0usize;
    let extent = wgpu::Extent3d { width: size.0, height: size.1, depth_or_array_layers: 1 };
    for (i, g) in groups.iter().enumerate() {
        let snap = if g.2.1 == "~subject" && !wrapped {
            wrapped = true;
            wrap
        } else if g.3 == BlendMode::Overlay {
            backdrop
        } else {
            None
        };
        if let Some(dst) = snap {
            draw_cards(enc, &hdr.view, clear.then_some(wgpu::Color::BLACK), &groups[s..i], pipes, vbuf);
            clear = false;
            enc.copy_texture_to_texture(hdr.texture.as_image_copy(), dst.texture.as_image_copy(), extent);
            s = i;
        }
    }
    if s < groups.len() || clear {
        draw_cards(enc, &hdr.view, clear.then_some(wgpu::Color::BLACK), &groups[s..], pipes, vbuf);
    }
}

/// Record one card pass over `groups` into `view`.
fn draw_cards(
    enc: &mut wgpu::CommandEncoder,
    view: &wgpu::TextureView,
    clear: Option<wgpu::Color>,
    groups: &[CardGroup],
    pipes: &CardPipes,
    vbuf: Option<&wgpu::Buffer>,
) {
    let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
        label: Some("cue.cards"),
        color_attachments: &[Some(wgpu::RenderPassColorAttachment {
            view,
            depth_slice: None,
            resolve_target: None,
            ops: wgpu::Operations {
                load: clear.map_or(wgpu::LoadOp::Load, wgpu::LoadOp::Clear),
                store: wgpu::StoreOp::Store,
            },
        })],
        depth_stencil_attachment: None,
        timestamp_writes: None,
        occlusion_query_set: None,
        multiview_mask: None,
    });
    // (mesh?, blend slot) of the bound pipeline
    let mut bound: Option<(bool, usize)> = None;
    let mut vb_set = false;
    for (bg, range, _, blend) in groups {
        pass.set_bind_group(0, bg, &[]);
        let slot = blend_slot(*blend);
        match (range, vbuf) {
            (Some(r), Some(vb)) => {
                if bound != Some((true, slot)) {
                    pass.set_pipeline(&pipes.mesh[slot]);
                    bound = Some((true, slot));
                }
                if !vb_set {
                    pass.set_vertex_buffer(0, vb.slice(..));
                    vb_set = true;
                }
                pass.draw(r.clone(), 0..1);
            }
            _ => {
                if bound != Some((false, slot)) {
                    pass.set_pipeline(&pipes.flat[slot]);
                    bound = Some((false, slot));
                }
                pass.draw(0..4, 0..1);
            }
        }
    }
}

/// Record a full-frame shader pass writing `target`.
fn draw_shader(enc: &mut wgpu::CommandEncoder, target: &wgpu::TextureView, pipe: &wgpu::RenderPipeline, bg: &wgpu::BindGroup) {
    let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
        label: Some("cue.shader"),
        color_attachments: &[Some(wgpu::RenderPassColorAttachment {
            view: target,
            depth_slice: None,
            resolve_target: None,
            ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT), store: wgpu::StoreOp::Store },
        })],
        depth_stencil_attachment: None,
        timestamp_writes: None,
        occlusion_query_set: None,
        multiview_mask: None,
    });
    pass.set_pipeline(pipe);
    pass.set_bind_group(0, bg, &[]);
    pass.draw(0..3, 0..1);
}

/// The engine: device, pipelines, Vello, fonts, caches.
pub struct Engine {
    web: cue_webrender::Session,
    /// Number of nonempty web passes submitted since the last proof checkpoint.
    pub web_passes: u64,
    pub gpu: Gpu,
    pub pool: GpuPool,
    pub lib: std::sync::Arc<Library>,
    pub fonts: FontLibrary,
    rasters: HashMap<ContentHash, (ContentHash, u32, u32)>,
    /// Where a kit raster's card sits around its node (centre, size in frame heights), by key.
    placed: HashMap<ContentHash, ([f64; 2], [f64; 2])>,
    /// Parsed illustrations by content hash (`shape import=`).
    vectors: HashMap<ContentHash, std::sync::Arc<crate::kit::VectorArt>>,
    pipes: CardPipes,
    bloom: BloomPipes,
    /// Bound as the matte on frames without one (masks then see no subject).
    no_matte: Lease,
    glue_pipe: wgpu::RenderPipeline,
    nv12_pipe: wgpu::ComputePipeline,
    nv12_bgl: wgpu::BindGroupLayout,
    yuv_pipe: wgpu::ComputePipeline,
    yuv_bgl: wgpu::BindGroupLayout,
    card_bgl: wgpu::BindGroupLayout,
    glue_bgl: wgpu::BindGroupLayout,
    sampler: wgpu::Sampler,
    images: HashMap<ContentHash, (Lease, u32, u32)>,
    /// Images with every corner opaque: photo cards, drawn with rounded corners and a rim.
    photo: std::collections::HashSet<ContentHash>,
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
    /// Compiled WGSL shaders, core and `@plugin:` (v1 §2.3).
    plugins: crate::plugin::Plugins,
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
            wgpu::BindGroupLayoutEntry {
                binding: 3,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Float { filterable: true },
                    view_dimension: wgpu::TextureViewDimension::D2,
                    multisampled: false,
                },
                count: None,
            },
            // a `map` mask's image
            wgpu::BindGroupLayoutEntry {
                binding: 4,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Float { filterable: true },
                    view_dimension: wgpu::TextureViewDimension::D2,
                    multisampled: false,
                },
                count: None,
            },
            // a track matte's picture
            wgpu::BindGroupLayoutEntry {
                binding: 5,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Float { filterable: true },
                    view_dimension: wgpu::TextureViewDimension::D2,
                    multisampled: false,
                },
                count: None,
            },
            // the frame below an overlay card
            wgpu::BindGroupLayoutEntry {
                binding: 6,
                visibility: wgpu::ShaderStages::FRAGMENT,
                ty: wgpu::BindingType::Texture {
                    sample_type: wgpu::TextureSampleType::Float { filterable: true },
                    view_dimension: wgpu::TextureViewDimension::D2,
                    multisampled: false,
                },
                count: None,
            },
        ],
    })
}

/// The deformed-card pipeline: `card.wgsl`'s `vs_mesh` over a triangle list of [`MeshVertex`].
fn mesh_pipeline(
    device: &wgpu::Device,
    layout: &wgpu::BindGroupLayout,
    blend: wgpu::BlendState,
) -> wgpu::RenderPipeline {
    let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("card.mesh"),
        source: wgpu::ShaderSource::Wgsl(include_str!("shaders/card.wgsl").into()),
    });
    let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: None,
        bind_group_layouts: &[Some(layout)],
        immediate_size: 0,
    });
    let attrs = wgpu::vertex_attr_array![0 => Float32x4, 1 => Float32x2, 2 => Float32x4, 3 => Float32x2];
    device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: Some("card.mesh"),
        layout: Some(&pl),
        vertex: wgpu::VertexState {
            module: &module,
            entry_point: Some("vs_mesh"),
            compilation_options: Default::default(),
            buffers: &[Some(wgpu::VertexBufferLayout {
                array_stride: std::mem::size_of::<MeshVertex>() as u64,
                step_mode: wgpu::VertexStepMode::Vertex,
                attributes: &attrs,
            })],
        },
        primitive: wgpu::PrimitiveState { topology: wgpu::PrimitiveTopology::TriangleList, ..Default::default() },
        depth_stencil: None,
        multisample: wgpu::MultisampleState::default(),
        fragment: Some(wgpu::FragmentState {
            module: &module,
            entry_point: Some("fs"),
            compilation_options: Default::default(),
            targets: &[Some(wgpu::ColorTargetState {
                format: HDR,
                blend: Some(blend),
                write_mask: wgpu::ColorWrites::ALL,
            })],
        }),
        multiview_mask: None,
        cache: None,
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
            tex(4, wgpu::TextureViewDimension::D2, true),
        ],
    })
}

/// Bloom pyramid levels below the frame (half, quarter … 1/32 resolution).
const BLOOM_LEVELS: usize = 5;

/// One bloom pass: `bloom.wgsl` with the fragment `entry`, writing HDR.
fn bloom_pipeline(
    device: &wgpu::Device,
    layout: &wgpu::BindGroupLayout,
    entry: &str,
    blend: Option<wgpu::BlendState>,
) -> wgpu::RenderPipeline {
    let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: Some("bloom"),
        source: wgpu::ShaderSource::Wgsl(include_str!("shaders/bloom.wgsl").into()),
    });
    let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
        label: None,
        bind_group_layouts: &[Some(layout)],
        immediate_size: 0,
    });
    device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
        label: Some("bloom"),
        layout: Some(&pl),
        vertex: wgpu::VertexState {
            module: &module,
            entry_point: Some("vs"),
            compilation_options: Default::default(),
            buffers: &[],
        },
        primitive: wgpu::PrimitiveState::default(),
        depth_stencil: None,
        multisample: wgpu::MultisampleState::default(),
        fragment: Some(wgpu::FragmentState {
            module: &module,
            entry_point: Some(entry),
            compilation_options: Default::default(),
            targets: &[Some(wgpu::ColorTargetState { format: HDR, blend, write_mask: wgpu::ColorWrites::ALL })],
        }),
        multiview_mask: None,
        cache: None,
    })
}

/// The bloom passes' layout: uniforms, the source level and its sampler.
fn bloom_layout(device: &wgpu::Device) -> wgpu::BindGroupLayout {
    device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
        label: Some("bloom"),
        entries: &[
            wgpu::BindGroupLayoutEntry {
                binding: 0,
                visibility: wgpu::ShaderStages::FRAGMENT,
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

/// The bloom pipelines: threshold-and-halve, halve, and add-back-up.
struct BloomPipes {
    bgl: wgpu::BindGroupLayout,
    pick: wgpu::RenderPipeline,
    down: wgpu::RenderPipeline,
    up: wgpu::RenderPipeline,
}

impl BloomPipes {
    fn new(device: &wgpu::Device) -> BloomPipes {
        let bgl = bloom_layout(device);
        let add = wgpu::BlendState {
            color: wgpu::BlendComponent {
                src_factor: wgpu::BlendFactor::One,
                dst_factor: wgpu::BlendFactor::One,
                operation: wgpu::BlendOperation::Add,
            },
            alpha: wgpu::BlendComponent::REPLACE,
        };
        BloomPipes {
            pick: bloom_pipeline(device, &bgl, "fs_pick", None),
            down: bloom_pipeline(device, &bgl, "fs_down", None),
            up: bloom_pipeline(device, &bgl, "fs_up", Some(add)),
            bgl,
        }
    }
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
struct BloomU {
    v: [[f32; 4]; 2],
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
    /// Restart the browser and discard rendered tiles for a fresh determinism proof.
    pub fn clear_web_cache(&mut self) {
        self.web.reset();
        self.clear_tiles();
    }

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
        let bloom = BloomPipes::new(&gpu.device);
        let states = blend_states();
        debug_assert_eq!(states[0], premult_over);
        let pipes = CardPipes {
            flat: states.map(|b| pipeline(&gpu.device, include_str!("shaders/card.wgsl"), &card_bgl, HDR, Some(b), true)),
            mesh: states.map(|b| mesh_pipeline(&gpu.device, &card_bgl, b)),
        };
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
        let no_matte = pool.lease(
            &gpu.device,
            PoolKey {
                format: wgpu::TextureFormat::R8Unorm,
                w: 1,
                h: 1,
                usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                mips: 1,
                depth: 1,
            },
        );
        gpu.queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &no_matte.texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            &[0u8],
            wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(1), rows_per_image: Some(1) },
            wgpu::Extent3d { width: 1, height: 1, depth_or_array_layers: 1 },
        );
        let budget = crate::vram::VramBudget::discover(gpu.info.vendor, gpu.info.device);
        let plugins = crate::plugin::Plugins::new(&gpu.device);
        Ok(Engine {
            web: cue_webrender::Session::new(library_dir),
            web_passes: 0,
            plugins,
            tiles: TileCache::default(),
            fingerprint,
            gpu,
            pool,
            lib: std::sync::Arc::new(lib),
            fonts,
            rasters: HashMap::new(),
            placed: HashMap::new(),
            vectors: HashMap::new(),
            pipes,
            bloom,
            no_matte,
            glue_pipe,
            nv12_pipe,
            nv12_bgl,
            yuv_pipe,
            yuv_bgl,
            card_bgl,
            glue_bgl,
            sampler,
            images: HashMap::new(),
            photo: std::collections::HashSet::new(),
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
        // a photo (every corner opaque) is card stock; a cutout keeps its own silhouette
        let corner = |x: u32, y: u32| f.data.get(((y * f.stride + x * 4) + 3) as usize).copied().unwrap_or(0);
        if w > 2 && h > 2 && [corner(0, 0), corner(w - 1, 0), corner(0, h - 1), corner(w - 1, h - 1)].iter().all(|&a| a > 250) {
            self.photo.insert(hash.clone());
        }
        let lease = self.upload(&f, true);
        self.images.insert(hash.clone(), (lease, w, h));
        self.image_used.insert(hash.clone(), self.clock);
        Ok((w, h))
    }

    /// Load the template LUT of `ir` once per content hash. A malformed `.cube` is an asset
    /// error, never a silent identity grade.
    /// Validate a shader end to end (naga, then a 64×64 GPU dry run): the Toolsmith's
    /// `create_shader` check.
    #[must_use]
    pub fn validate_shader(&self, src: &str) -> crate::plugin::Report {
        self.plugins.dry_run(&self.gpu.device, &self.gpu.queue, src)
    }

    fn shader(&mut self, s: &cue_doc::ir::IrShader) -> Result<std::sync::Arc<crate::plugin::Compiled>, EngineError> {
        self.plugins.get(&self.gpu.device, &s.hash, &s.path).map_err(|d| {
            EngineError::Shader(
                d.iter().map(|x| format!("{}:{}:{}: {}", s.name, x.line, x.col, x.message)).collect::<Vec<_>>().join("; "),
            )
        })
    }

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
        let cam = beat.map_or_else(CameraState::default, |b| solver.camera(b, t, &z_of, tracks));
        let cam_open =
            beat.map_or_else(CameraState::default, |b| solver.camera(b, Ticks(t.0 - tpf / 4), &z_of, tracks));
        let cam_close =
            beat.map_or_else(CameraState::default, |b| solver.camera(b, Ticks(t.0 + tpf / 4), &z_of, tracks));
        // the source plate's roll: the camera's own plus a headlock's levelling
        let plate_roll = cam.rz + cam.plate[2];
        let mut warnings = Vec::new();

        // ── collect cards ────────────────────────────────────────────────────────────────
        let mut draws: Vec<CardDraw> = Vec::new();
        let mut temps: Vec<(Lease, u32, u32)> = Vec::new();
        let beat_nodes: Vec<&IrNode> = ir.walk().into_iter().filter(|n| beat.is_some_and(|b| n.beat == b.id)).collect();
        let beat_light = beat_nodes.iter().find_map(|n| match &n.kind {
            IrKind::Light { preset, .. } => preset.clone(),
            _ => None,
        });
        // nodes another node uses as a track matte: drawn only into their matte, never the frame
        let matte_srcs: Vec<String> =
            beat_nodes.iter().filter_map(|n| n.comp.matte.as_ref().map(|m| m.0.to_string())).collect();
        let has_plate = beat_nodes.iter().any(|n| matches!(n.kind, IrKind::Plate { .. }) && n.span.contains(t));
        let has_matte = beat_nodes.iter().any(|n| matches!(n.kind, IrKind::Matte { .. }));
        let behind = beat_nodes.iter().any(|n| {
            (n.side == Some(Side::Behind) || matches!(n.kind, IrKind::Web { behind: true, .. })) && n.span.contains(t)
        });
        // the footage's magnification: the camera's push times the plate's cover of the frame
        let zoom = cam.plate[3] / (1.0 - cam.dolly).max(0.2);
        let src_aspect = crate::solver::source_aspect(tracks, aspect);
        let palette = |n: &str| ir.palette.get(n).copied();
        let source = ir.audio.iter().find(|a| a.id.is_none()).map(|a| a.media.clone());
        let (src_t, ramp_speed) = beat.map_or((t, 1.0), |b| ramp_src(b, t));
        let mut fx_halation = 0.0;
        let mut passes: Vec<FxPass> = Vec::new();
        let t_secs = t.as_secs_f64() as f32;
        let beat_progress = beat.map_or(0.0, |b| {
            ((t.0 - b.span.start.0) as f64 / (b.span.end.0 - b.span.start.0).max(1) as f64).clamp(0.0, 1.0)
        }) as f32;
        // audio energy: every hit and every transient of the source's audio rings and decays
        // (a 0.22 s release), a transient as loud as it was
        let ring = |at: Ticks| (-(t.0 - at.0) as f64 / tpf as f64 / (0.22 * ir.fps.as_f64())).exp();
        let energy = ir
            .events
            .iter()
            .filter(|e| matches!(e.kind, BusKind::Hit) && e.t.0 <= t.0)
            .map(|e| ring(e.t))
            .chain(ir.beats.iter().flat_map(|b| &b.hits).filter(|h| h.0.0 <= t.0).map(|h| ring(h.0) * f64::from(h.1)))
            .fold(0.0, f64::max) as f32;

        // footage: the base frame unless a plate replaces the background
        let mut conv =
            self.gpu.device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("cue.inputs") });
        let mut seen: Vec<(MediaRef, Ticks, usize)> = Vec::new();
        let mut fbufs: Vec<BufLease> = Vec::new();
        if let (Some(m), false) = (&source, has_plate)
            && let Some(i) = self.footage_temp(media, m, src_t, &mut temps, &mut seen, &mut conv, &mut fbufs)
        {
            draws.push(footage_card(Tex::Temp(i), zoom, plate_roll, src_aspect, None, f64::NEG_INFINITY));
            // a fast speed-ramp blends the source frames the shutter sweeps over (frame-blend smear)
            if ramp_speed > 1.3 {
                let half = Ticks::from_secs_f64((ramp_speed - 1.0) * 0.5 / ir.fps.as_f64().max(1.0));
                for (k, (dt, a)) in [(half, 0.5f64), (Ticks(-half.0), 1.0 / 3.0)].into_iter().enumerate() {
                    if let Some(j) =
                        self.footage_temp(media, m, src_t + dt, &mut temps, &mut seen, &mut conv, &mut fbufs)
                    {
                        let mut c = footage_card(Tex::Temp(j), zoom, plate_roll, src_aspect, None, f64::NEG_INFINITY);
                        c.opacity = a;
                        c.order = (f64::NEG_INFINITY, format!("~footage{}", k + 1));
                        draws.push(c);
                    }
                }
            }
        }
        // the matted subject: explicit matte nodes, or implicit when text sits behind
        let mut subject_needed = behind && !has_matte;
        // the matte alone (no subject card): shaders and masks that read it
        let mut matte_needed = false;
        let mut depth_needed = false;
        for n in beat_nodes.iter().filter(|n| n.span.contains(t)) {
            if let IrKind::Fx { shader: Some(s), on, .. } = &n.kind {
                let c = self.shader(s)?;
                matte_needed |= *on != cue_contracts::doc::node::Region::All || c.uses_matte;
                depth_needed |= c.uses_depth;
            }
            if let Some(s) = &n.surface.shader {
                matte_needed |= self.shader(s)?.uses_matte;
            }
            // an orbit passes behind the subject: the subject card must sit between its halves
            if let IrKind::Text { glyphs: Some(g), .. } = &n.kind
                && matches!(g.path, cue_contracts::doc::node::GlyphPath::Orbit)
                && !has_matte
            {
                subject_needed = true;
            }
            matte_needed |= n.surface.mask.as_ref().is_some_and(|m| {
                matches!(m.kind, cue_contracts::doc::node::MaskKind::Subject | cue_contracts::doc::node::MaskKind::Background)
            });
        }
        // the matte bound for masks and shader regions (the subject card's, when there is one)
        let mut frame_matte: Option<usize> = None;
        for n in &beat_nodes {
            if let IrKind::Matte { media: m, .. } = &n.kind
                && n.span.contains(t)
            {
                subject_needed = false;
                let mat = n.material.as_ref().map(|x| x.1.clone());
                let foot = self.footage_temp(media, m, src_t, &mut temps, &mut seen, &mut conv, &mut fbufs);
                if let Some((c, mi)) = foot.and_then(|fi| {
                    self.subject(media, m, src_t, fi, zoom, plate_roll, src_aspect, mat, n.z, &mut temps, &mut conv, &mut fbufs)
                }) {
                    draws.push(c);
                    frame_matte = Some(mi);
                }
            }
        }
        let t_footage = t_start.elapsed();
        if subject_needed
            && let Some(m) = &source
            && let Some(fi) = self.footage_temp(media, m, src_t, &mut temps, &mut seen, &mut conv, &mut fbufs)
            && let Some((c, mi)) =
                self.subject(media, m, src_t, fi, zoom, plate_roll, src_aspect, None, 0.0, &mut temps, &mut conv, &mut fbufs)
        {
            draws.push(c);
            frame_matte = Some(mi);
        }
        if matte_needed
            && frame_matte.is_none()
            && let Some(m) = &source
            && let Some(fi) = self.footage_temp(media, m, src_t, &mut temps, &mut seen, &mut conv, &mut fbufs)
            && let Some((_, mi)) =
                self.subject(media, m, src_t, fi, zoom, plate_roll, src_aspect, None, 0.0, &mut temps, &mut conv, &mut fbufs)
        {
            frame_matte = Some(mi);
        }

        // the depth plane, for shaders that read it (the same footage frame space as the matte)
        let frame_depth = if depth_needed {
            source.as_ref().and_then(|m| media.depth(m, src_t)).and_then(|d| self.matte_temp(&d, &mut temps))
        } else {
            None
        };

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
            // per-unit shutter travel of glyph-path units, added to the node's own motion blur
            let mut unit_vels: Vec<(usize, [f64; 2])> = Vec::new();
            let blur = st.blur;
            let mat = n.material.as_ref().map(|m| m.1.clone());
            let seed =
                (crate::noise::mix(u64::from_le_bytes(n.hash.as_str().as_bytes()[..8].try_into().unwrap_or([0; 8])))
                    & 0xffff_ffff) as u32;
            let boil = mat.as_ref().and_then(|m| m.boil.as_ref()).map_or(0.0, |b| b.strength);
            let boil_seed =
                mat.as_ref().and_then(|m| m.boil.as_ref()).map_or(0, |b| (t.as_secs_f64() * b.fps).floor() as u32);
            // the free zone a node is anchored to, as (width, height) in frame heights
            let zone_box = |n: &cue_doc::ir::IrNode| {
                n.anchor.as_ref().and_then(|a| a.zone).map(|z| {
                    let s = solver.rest_plate(tracks)[3];
                    [(z[2] * src_aspect * s).min(aspect * SAFE_W), z[3] * s]
                })
            };
            let mask_map = match n.surface.mask.as_ref().and_then(|m| m.map.as_ref()) {
                Some(r) => {
                    self.image(&r.hash, &r.path)?;
                    Some(r.hash.clone())
                }
                None => None,
            };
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
                soft_rect: false,
                tint: n.tint,
                material: mat,
                light: beat_light.clone(),
                glow: st.glow,
                seed: seed ^ boil_seed,
                boil,
                order: (n.z, n.id.to_string()),
                surf: Surf {
                    spin: st.spin,
                    deform: n.surface.deform.map(|(k, _)| (k, st.deform)),
                    phase: (t - n.span.start).as_secs_f64(),
                    mask: n.surface.mask.as_ref().map_or([0.0; 4], |m| {
                        // a map mask whose image did not resolve cuts nothing
                        let code = if m.kind == cue_contracts::doc::node::MaskKind::Map && mask_map.is_none() {
                            0.0
                        } else {
                            mask_code(m.kind)
                        };
                        [code, st.mask as f32, m.angle.to_radians() as f32, m.feather as f32]
                    }),
                    mask_map,
                    // the back of a turned page is card stock: the template's `stock` token, else a
                    // warm uncoated white (a dark `paper` ground is a background, not a page)
                    back: n.surface.deform.map(|_| palette("stock").map_or([0.80, 0.77, 0.71], |c| [c.0[0], c.0[1], c.0[2]])),
                    blend: n.comp.blend.unwrap_or_default(),
                    glow_tint: n.comp.bloom_tint.map(|c| [c.0[0], c.0[1], c.0[2]]),
                    // glowing type catches a specular sweep as it lands (it feeds the bloom)
                    sheen: if matches!(n.kind, IrKind::Text { .. }) && (st.glow > 0.05 || n.comp.bloom_tint.is_some()) {
                        1.0
                    } else {
                        0.0
                    },
                    track: n.comp.matte.as_ref().map(|(id, m)| (id.to_string(), *m)),
                    matte_src: matte_srcs
                        .iter()
                        .find(|m| n.id.as_str() == m.as_str() || n.id.as_str().starts_with(&format!("{m}.")))
                        .cloned(),
                    ..Surf::default()
                },
            };
            match &n.kind {
                IrKind::Web { dir, config, digest, behind, front } => {
                    use serde_json::json;
                    if *behind && frame_matte.is_none() {
                        return Err(EngineError::Asset(format!("{} requires an indexed subject matte", n.id)));
                    }
                    let mut cfg = config.clone();
                    cfg["width"] = json!(w);
                    cfg["height"] = json!(h);
                    cfg["fps"] = json!(ir.fps.as_f64());
                    cfg["tokens"] = json!(ir.palette);
                    cfg["id"] = json!(n.id);
                    cfg["speed"] = json!(n.speed);
                    cfg["digest"] = json!(digest);
                    let mut boxes = json!({"source.text":[],"free_zones":[]});
                    boxes["free_zones"] = cfg["zones"].clone();
                    for name in tracks.names() {
                        if let Some([x, y, bw, bh]) = tracks.rect(&name, src_t) {
                            let rect = json!({"x":x,"y":y,"w":bw,"h":bh});
                            if name.starts_with("source.text") {
                                if let Some(list) = boxes["source.text"].as_array_mut() {
                                    list.push(rect);
                                }
                            } else {
                                boxes[name] = rect;
                            }
                        }
                    }
                    let images = if let Some(src) = source.as_ref().and_then(|m| media.footage(m, src_t)) {
                        let rgb = self.footage_still(&src)?;
                        cue_webrender::live(rgb.desc.w, rgb.desc.h, rgb.data, &boxes)
                            .map_err(|e| EngineError::Asset(e.to_string()))?
                    } else {
                        json!({})
                    };
                    for (pass, z) in match (*behind, *front) {
                        (true, true) => vec![("behind", -0.05), ("front", n.z.max(0.05))],
                        (true, false) => vec![("behind", n.z.min(-0.05))],
                        _ => vec![("full", n.z.max(0.05))],
                    } {
                        let info = json!({"t":t.as_secs_f64(),"frame_index":frame,"fps":ir.fps.as_f64(),
                            "beat_progress":beat_progress,"audio_energy":energy,"is_hit":ir.events.iter().any(|e|matches!(e.kind,BusKind::Hit)&&e.t.0.abs_diff(t.0)<(tpf/2) as u64),
                            "tracks":boxes,"pass":pass});
                        let data = self
                            .web
                            .render(dir, &cfg, &info, &images)
                            .map_err(|e| EngineError::Asset(e.to_string()))?;
                        if data.as_chunks::<4>().0.iter().any(|p| p[3] > 0) {
                            self.web_passes += 1;
                        }
                        let cpu = CpuFrame {
                            desc: FrameDesc { w, h, format: PixelFormat::Rgba8 },
                            stride: w * 4,
                            pts: t,
                            data,
                        };
                        let mut card = footage_card(Tex::Temp(temps.len()), 1., 0., aspect, None, z);
                        card.premult = true;
                        card.surf.viewport_overlay = true;
                        card.opacity = st.opacity;
                        card.order.1 = n.id.to_string();
                        temps.push((self.upload(&cpu, false), w, h));
                        draws.push(card);
                    }
                }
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
                    // `size` is the art's height in frame heights; in a free zone it shrinks to
                    // fit the zone, as a text block does. The art is drawn at its shown size.
                    let [vw, vh] = [art.view[2], art.view[3]];
                    let natural = [vw, vh].map(|x| x * crate::kit::ART_SPAN / vw.max(vh).max(1e-9));
                    let mut k = st.size.map_or(1.0, |sz| sz / natural[1].max(1e-6));
                    if let Some(z) = zone_box(n) {
                        k *= (z[0] / (natural[0] * k * st.scale).max(1e-6)).min(z[1] / (natural[1] * k * st.scale).max(1e-6)).min(1.0);
                    }
                    let k = (k * 256.0).round().max(1.0) / 256.0;
                    let key = ContentHash::of(format!("{}|{k}", key.as_str()).as_bytes());
                    let (hash, c, s) = self.placed_cached(key, || {
                        crate::kit::import_shape(&art, vector, has_fill, has_stroke, tr, st.dash_offset, fpx * k)
                    });
                    let size = [s[0] * k * st.scale, s[1] * k * st.scale];
                    let mut center = placed_center(&st, [c[0] * k, c[1] * k], n.z);
                    if zone_box(n).is_some() {
                        // art set in a zone stays inside the title-safe width, as a text block does
                        let half = (aspect * SAFE_W - size[0]).max(0.0) / 2.0;
                        center[0] = center[0].clamp(-half, half);
                    }
                    draws.push(CardDraw {
                        tex: Tex::Cached(hash),
                        center,
                        size,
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
                IrKind::Text { font, fallbacks, text, highlight, glyphs: Some(g), .. } => {
                    use cue_contracts::doc::node::{GlyphFinish, GlyphUnit};
                    let size = st.size.unwrap_or(0.045);
                    let px = (size * f64::from(h)).max(4.0) as f32;
                    let id = n.id.as_str();
                    let lt = (t - n.span.start).as_secs_f64();
                    // display tracking, as on a block (tight condensed caps, open script)
                    let track = n.comp.tracking.unwrap_or(0.0) as f32;
                    let (mut line, warns) =
                        shape_line(&self.fonts, font, fallbacks, text, px, id).map_err(|d| EngineError::Text(d.to_string()))?;
                    crate::fonts::track_line(&mut line, track);
                    warnings.extend(warns);
                    let lk = ContentHash::of(format!("glyphline|{text}|{font:?}|{fallbacks:?}|{px}|{track}").as_bytes());
                    let l2 = line.clone();
                    let (hash, rw, rh) =
                        self.raster_cached(lk, move || raster::text(&l2, 1.0, raster::TextLayer::Type));
                    // a straight run stays inside the title-safe width (07 §3 clamping)
                    let fit = if matches!(g.path, cue_contracts::doc::node::GlyphPath::Line | cue_contracts::doc::node::GlyphPath::Plane) {
                        let w0 = f64::from(line.width) / f64::from(h) * st.scale;
                        (aspect * SAFE_W / w0.max(1e-6)).min(1.0)
                    } else {
                        1.0
                    };
                    let k = 1.0 / f64::from(h) * st.scale * fit;
                    // each unit's slice of the one line raster (the font's own kerning and spacing)
                    let spans = crate::glyphs::units(text, g.per);
                    let mut extents = Vec::with_capacity(spans.len());
                    let mut uvs = Vec::with_capacity(spans.len());
                    let width_of = |s: &str| -> Result<f32, EngineError> {
                        if s.is_empty() {
                            return Ok(0.0);
                        }
                        shape_line(&self.fonts, font, fallbacks, s, px, id)
                            .map(|(mut l, _)| {
                                crate::fonts::track_line(&mut l, track);
                                l.width
                            })
                            .map_err(|d| EngineError::Text(d.to_string()))
                    };
                    for u in &spans {
                        let x0 = (width_of(&text[..u.start])? - 1.0).max(0.0);
                        let x1 = (width_of(&text[..u.end])? + 1.0).min(line.width + 4.0);
                        extents.push((f64::from(x0 + x1) / 2.0 * k, f64::from(x1 - x0) * k));
                        let (fw, pad) = (rw as f32, 4.0);
                        uvs.push([f64::from((pad + x0) / fw), 0.0, f64::from((pad + x1) / fw), 1.0]);
                    }
                    let width = f64::from(line.width) * k;
                    let line_h = f64::from(rh) * k;
                    // a selection hugs the ink, not the line box: the rows the glyphs actually
                    // cover (caps sit high in a line box sized for ascenders and descenders)
                    let ink_band = if g.finish == GlyphFinish::Selection {
                        let r = raster::text(&line, 1.0, raster::TextLayer::Type);
                        let row_inked = |y: u32| {
                            (0..r.w).any(|x| r.rgba.get(((y * r.w + x) * 4 + 3) as usize).is_some_and(|a| *a > 24))
                        };
                        let top = (0..r.h).find(|y| row_inked(*y));
                        let bot = (0..r.h).rev().find(|y| row_inked(*y));
                        match (top, bot) {
                            (Some(t0), Some(t1)) if t1 > t0 => {
                                let (t0, t1) = (f64::from(t0), f64::from(t1) + 1.0);
                                // (offset of the ink centre above the unit centre, ink height)
                                Some(((f64::from(r.h) / 2.0 - (t0 + t1) / 2.0) * k, (t1 - t0) * k))
                            }
                            _ => None,
                        }
                    } else {
                        None
                    };
                    let on_plate = |p: [f64; 2]| crate::solver::plate_point(cam.plate, p);
                    let scene_rect = |r: [f64; 4]| {
                        let c = on_plate(crate::solver::to_scene([r[0] + r[2] / 2.0, r[1] + r[3] / 2.0], src_aspect));
                        [c[0], c[1], r[2] * src_aspect * cam.plate[3], r[3] * cam.plate[3]]
                    };
                    let around = g.around.as_ref().and_then(|a| a.zone.or_else(|| tracks.rect(a.name.as_str(), src_t))).map(scene_rect);
                    let shoulders = match (tracks.at("subject.shoulder.l", src_t), tracks.at("subject.shoulder.r", src_t)) {
                        (Some(a), Some(b)) => {
                            let (a, b) =
                                (on_plate(crate::solver::to_scene(a, src_aspect)), on_plate(crate::solver::to_scene(b, src_aspect)));
                            Some(if a[0] <= b[0] { (a, b) } else { (b, a) })
                        }
                        _ => None,
                    };
                    let spec = crate::glyphs::PathSpec {
                        path: g.path,
                        centre: st.pos,
                        z: n.z,
                        around,
                        shoulders,
                        radius: g.radius,
                        sweep: g.sweep,
                        lean: g.lean,
                        line_h,
                        t: lt,
                        half: [aspect / 2.0, 0.5],
                    };
                    let placed = crate::glyphs::place(&spec, &extents, width, g.stagger);
                    // each unit's own travel across the shutter (a quarter frame either side): a
                    // unit dropping or sweeping along its path streaks in its own direction
                    let quarter = Ticks(tpf / 4).as_secs_f64();
                    let shutter = |dt: f64| {
                        crate::glyphs::place(&crate::glyphs::PathSpec { t: lt + dt, ..spec }, &extents, width, g.stagger)
                    };
                    let (p_open, p_close) = (shutter(-quarter), shutter(quarter));
                    let unit_vel = |j: usize| -> [f64; 2] {
                        match (p_open.get(j), p_close.get(j)) {
                            (Some(a), Some(b)) if a.unit == b.unit => {
                                let s = f64::from(h) / (1.0 - cam.dolly).max(0.2);
                                [(b.pos[0] - a.pos[0]) * s, -(b.pos[1] - a.pos[1]) * s]
                            }
                            _ => [0.0; 2],
                        }
                    };
                    // the soft drop shadow, as on a block: `shadow-*` sets a contact and an ambient
                    // sample, else a small default one under type over footage
                    let shadow_samples: Vec<(f64, f64, [f64; 2])> = match n.comp.shadow {
                        Some(sh) if sh.alpha > 0.0 => vec![
                            (sh.blur * 0.35, sh.alpha * 0.55, [sh.offset[0] * 0.4, sh.offset[1] * 0.4]),
                            (sh.blur, sh.alpha * 0.7, sh.offset),
                        ],
                        Some(_) => vec![],
                        None => vec![(0.0054, 0.55, [0.0015, -0.003])],
                    };
                    // highlighted words take the accent
                    let words = crate::glyphs::units(text, GlyphUnit::Word);
                    let wtext: Vec<&str> = words.iter().map(|u| &text[u.start..u.end]).collect();
                    let hl_words = crate::textblock::highlighted(&wtext, highlight.as_deref());
                    let hl = |u: &crate::glyphs::UnitSpan| {
                        words.iter().zip(&hl_words).any(|(w, on)| *on && u.start < w.end && u.end > w.start)
                    };
                    // the finish: a core layer shader on every unit, or geometry round the text
                    let finish = match g.finish {
                        GlyphFinish::Neon => Some("glyph-neon"),
                        GlyphFinish::Chrome => Some("glyph-chrome"),
                        GlyphFinish::Puffy => Some("glyph-puffy"),
                        GlyphFinish::Extrude => Some("glyph-extrude"),
                        _ => None,
                    };
                    let ink = n.tint.or_else(|| palette("ink"));
                    let srgb = |c: Rgba| [c.0[0], c.0[1], c.0[2]].map(|v| f64::from(crate::compositor::srgb_encode(v)));
                    let layer_fx = match finish {
                        Some(name) => {
                            let Some((path, sh)) = self.lib.shaders.get(name).cloned() else {
                                return Err(EngineError::Shader(format!("{name}: not in the library")));
                            };
                            let params: Vec<f64> = match (g.finish, ink) {
                                (GlyphFinish::Neon, Some(c)) => srgb(c).to_vec(),
                                _ => Vec::new(),
                            };
                            let s = cue_doc::ir::IrShader { name: name.into(), path, hash: sh, params };
                            Some(LayerFx { compiled: self.shader(&s)?, params: pack_params(&s.params), seed: (seed & 0xffff) as f32 })
                        }
                        None => None,
                    };
                    let pill = g.finish == GlyphFinish::Pill;
                    let tint_of = |u: &crate::glyphs::UnitSpan| match g.finish {
                        GlyphFinish::Neon | GlyphFinish::Chrome => None,
                        // type on a chrome pill is dark
                        GlyphFinish::Pill => palette("paper").or(Some(Rgba([0.02, 0.02, 0.02, 1.0]))),
                        _ if hl(u) => palette("accent").or(ink),
                        _ => ink,
                    };
                    let behind = matches!(n.side, Some(Side::Behind));
                    let mut bbox = [f64::MAX, f64::MAX, f64::MIN, f64::MIN];
                    // per-word pills are badges of their own: one under every word, riding it
                    let mut badges: Vec<([f64; 2], [f64; 2], f64, f64)> = Vec::new();
                    for (j, p) in placed.iter().enumerate() {
                        let Some(span) = spans.get(p.unit) else { continue };
                        let (_, uw) = extents[p.unit];
                        let size = [uw * p.scale, line_h * p.scale];
                        if pill && g.per == GlyphUnit::Word && p.opacity > 0.0 {
                            badges.push(([p.pos[0], p.pos[1]], size, p.opacity, p.rotation));
                        }
                        let (cy, bh) = ink_band.map_or((p.pos[1], size[1]), |(dy, ih)| (p.pos[1] + dy * p.scale, ih * p.scale));
                        bbox = [
                            bbox[0].min(p.pos[0] - size[0] / 2.0),
                            bbox[1].min(cy - bh / 2.0),
                            bbox[2].max(p.pos[0] + size[0] / 2.0),
                            bbox[3].max(cy + bh / 2.0),
                        ];
                        if p.opacity <= 0.0 {
                            continue;
                        }
                        let unit = CardDraw {
                            tex: Tex::Cached(hash.clone()),
                            center: p.pos,
                            size,
                            rotation: base.rotation + p.rotation,
                            tilt: base.tilt + p.tilt,
                            opacity: base.opacity * p.opacity,
                            blur: base.blur + p.blur,
                            premult: true,
                            tint: tint_of(span),
                            light: None,
                            order: (p.pos[2], format!("{}~g{j:04}", n.id)),
                            surf: Surf {
                                spin: base.surf.spin + p.spin,
                                uv: Some(uvs[p.unit]),
                                layer: layer_fx.clone(),
                                ..base.surf.clone()
                            },
                            ..base.clone()
                        };
                        if finish.is_none() && !pill && !behind {
                            for (k, (sb, sa, so)) in shadow_samples.iter().enumerate() {
                                let dz = 0.001 + 0.0001 * k as f64;
                                unit_vels.push((draws.len(), unit_vel(j)));
                                draws.push(CardDraw {
                                    center: [p.pos[0] + so[0], p.pos[1] + so[1], p.pos[2] - dz],
                                    shadow: true,
                                    blur: sb / 0.03 + p.blur,
                                    opacity: unit.opacity * sa / 0.55,
                                    tint: None,
                                    glow: 0.0,
                                    order: (p.pos[2] - dz, format!("{}~g{j:04}~shadow{k}", n.id)),
                                    surf: Surf { layer: None, ..unit.surf.clone() },
                                    ..unit.clone()
                                });
                            }
                        }
                        unit_vels.push((draws.len(), unit_vel(j)));
                        draws.push(unit);
                    }
                    let (bw, bh) = (bbox[2] - bbox[0], bbox[3] - bbox[1]);
                    if bw > 0.0 && bh > 0.0 && (pill || g.finish == GlyphFinish::Selection) {
                        let centre = [(bbox[0] + bbox[2]) / 2.0, (bbox[1] + bbox[3]) / 2.0];
                        let s1080 = f64::from(h) / 1080.0;
                        if pill {
                            // a chrome pill badge under the type: one round the block, or one per
                            // word when the words travel apart
                            if g.per != GlyphUnit::Word {
                                badges = vec![(centre, [bw, bh], 1.0, 0.0)];
                            }
                            let chrome = match self.lib.shaders.get("glyph-chrome").cloned() {
                                Some((path, sh)) => {
                                    let s = cue_doc::ir::IrShader { name: "glyph-chrome".into(), path, hash: sh, params: vec![0.12, 0.0, -0.55] };
                                    Some(LayerFx { compiled: self.shader(&s)?, params: pack_params(&s.params), seed: 0.0 })
                                }
                                None => None,
                            };
                            for (k, (c, [bw, bh], op, rot)) in badges.into_iter().enumerate() {
                                let (pw, ph) = (bw + line_h * 0.7, bh + line_h * 0.15);
                                let (wpx, hpx) = ((pw * f64::from(h)) as u32, (ph * f64::from(h)) as u32);
                                let pk = ContentHash::of(format!("pill|{wpx}|{hpx}").as_bytes());
                                let (ph_hash, _, _) = self.raster_cached(pk, move || raster::pill(wpx, hpx));
                                draws.push(CardDraw {
                                    tex: Tex::Cached(ph_hash),
                                    center: [c[0], c[1], n.z - 0.002],
                                    size: [pw, ph],
                                    rotation: base.rotation + rot,
                                    opacity: base.opacity * op,
                                    premult: true,
                                    tint: None,
                                    light: None,
                                    order: (n.z - 0.002, format!("{}~pill{k:03}", n.id)),
                                    surf: Surf { layer: chrome.clone(), decor: true, ..base.surf.clone() },
                                    ..base.clone()
                                });
                            }
                        } else {
                            // a design-tool selection: frame and four handles in the second accent
                            let m = line_h * 0.12;
                            let (sw, sh) = (bw + 2.0 * m, bh + 2.0 * m);
                            let (wpx, hpx) = ((sw * f64::from(h)) as u32, (sh * f64::from(h)) as u32);
                            let col = palette("accent-2").or_else(|| palette("accent")).map_or([61, 123, 242], |c| {
                                srgb(c).map(|v| (v * 255.0).round().clamp(0.0, 255.0) as u8)
                            });
                            // a razor hairline (1.8 px on a 1920-high frame) with tiny crisp handles
                            let (stroke, handle) = (1.8 * s1080 * 1080.0 / 1920.0, 7.0 * s1080 * 1080.0 / 1920.0);
                            let sk = ContentHash::of(format!("selection|{wpx}|{hpx}|{col:?}|{stroke}|{handle}").as_bytes());
                            let reach = (handle / 2.0 + stroke).ceil();
                            let (sel_hash, _, _) =
                                self.raster_cached(sk, move || raster::selection(wpx, hpx, stroke, handle, col).0);
                            let grow = 2.0 * reach / f64::from(h);
                            // drawn on as the type lands: the frame closes in from a hair wide
                            // and fades up, with a faint glow so the hairline reads on footage
                            let e = ((base.surf.phase - 0.12) / 0.3).clamp(0.0, 1.0);
                            let e = 1.0 - (1.0 - e).powi(3);
                            let open = 1.0 + 0.08 * (1.0 - e);
                            draws.push(CardDraw {
                                tex: Tex::Cached(sel_hash),
                                center: [centre[0], centre[1], n.z + 0.002],
                                size: [(sw + grow) * open, (sh + grow) * open],
                                opacity: base.opacity * e,
                                glow: 0.6,
                                premult: true,
                                tint: None,
                                light: None,
                                order: (n.z + 0.002, format!("{}~selection", n.id)),
                                surf: Surf { layer: None, decor: true, ..base.surf.clone() },
                                ..base.clone()
                            });
                        }
                    }
                }
                IrKind::Text { font, fallbacks, text, highlight, accent, .. } => {
                    use crate::textblock::{self as tb, Part};
                    let size = st.size.unwrap_or(0.045);
                    // one placement shared with the critic (textblock::place)
                    let acc = accent.as_ref().map(|a| tb::Accent {
                        font: &a.font,
                        fallbacks: &a.fallbacks,
                        scale: a.scale as f32,
                    });
                    let placed = tb::place(
                        &self.fonts,
                        font,
                        fallbacks,
                        text,
                        highlight.as_deref(),
                        acc,
                        n.id.as_str(),
                        size,
                        n.scale,
                        zone_box(n),
                        matches!(n.side, Some(Side::Behind)),
                        aspect,
                        h,
                        n.comp.tracking,
                    )
                    .map_err(|d| EngineError::Text(d.to_string()))?;
                    let (px, max_w, max_lines) = (placed.px, placed.max_w, placed.max_lines);
                    warnings.extend(placed.warnings.iter().cloned());
                    let block = &placed.block;
                    let reveal = (st.reveal * 4096.0).round() / 4096.0;
                    let key = format!(
                        "block|{text}|{highlight:?}|{:?}|{:?}|{:?}|{px}|{max_w:.1}|{max_lines}|{reveal}|{h}|{:?}",
                        font,
                        fallbacks,
                        accent.as_ref().map(|a| (&a.font, a.scale)),
                        n.comp.tracking
                    );
                    let mut card = |part: Part, layer: raster::TextLayer, tag: &str| {
                        let ck = ContentHash::of(format!("{key}|{tag}").as_bytes());
                        let b = block;
                        self.raster_cached(ck, move || tb::raster(b, part, layer, reveal))
                    };
                    let (hash, rw, rh) = card(Part::Base, raster::TextLayer::Type, "base");
                    debug_assert!(rw > 0 && rh > 0);
                    let size = placed.size(st.scale);
                    // the block stays inside the title-safe width (it may bleed only when it
                    // could not shrink to fit, which the safe-area check then reports)
                    let c = placed.centre(st.pos, st.scale, aspect);
                    let center = [c[0], c[1], n.z];
                    let hl = block.has_hl.then(|| card(Part::Highlight, raster::TextLayer::Type, "hl").0);
                    let colour = tb::has_colour(block, Part::Base)
                        .then(|| card(Part::Base, raster::TextLayer::Colour, "colour").0);
                    let behind = matches!(n.side, Some(Side::Behind));
                    // a soft shadow under type keeps it legible on a busy background without a box:
                    // by default a small one for type over footage; `shadow-*` sets a soft drop
                    // shadow as two samples, a tight contact shadow and a wide ambient one
                    let samples: Vec<(f64, f64, [f64; 2])> = match n.comp.shadow {
                        Some(sh) if sh.alpha > 0.0 => vec![
                            (sh.blur * 0.35, sh.alpha * 0.55, [sh.offset[0] * 0.4, sh.offset[1] * 0.4]),
                            (sh.blur, sh.alpha * 0.7, sh.offset),
                        ],
                        Some(_) => vec![],
                        None if !behind => vec![(0.0054, 0.55, [0.0015, -0.003])],
                        None => vec![],
                    };
                    for (k, (sb, sa, so)) in samples.iter().enumerate() {
                        for (t, tag) in std::iter::once((hash.clone(), "base")).chain(hl.clone().map(|x| (x, "hl"))) {
                            let dz = 0.001 + 0.0001 * k as f64;
                            draws.push(CardDraw {
                                tex: Tex::Cached(t),
                                center: [center[0] + so[0], center[1] + so[1], n.z - dz],
                                size,
                                shadow: true,
                                blur: sb / 0.03,
                                opacity: base.opacity * sa / 0.55,
                                premult: true,
                                order: (n.z - dz, format!("{}~shadow{k}~{tag}", n.id)),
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
                    // `size` is the card's side in frame heights (0.6 by default), fitted to a
                    // free zone like a text block
                    let mut side = st.size.unwrap_or(0.6);
                    if let Some(z) = zone_box(n) {
                        side = side.min(z[0].min(z[1]) / st.scale.max(1e-6));
                    }
                    let px = ((f64::from(h) * side) as u32).clamp(64, 4096);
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
                        size: [side * st.scale, side * st.scale],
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
                    let photo = self.photo.contains(&image.hash);
                    if photo && matches!(shadow, cue_contracts::doc::values::Shadow::Auto) {
                        // a photo card: a deep feathered drop shadow under rounded stock, offset
                        // down-right as a soft key light throws it
                        let mut sh = base.clone();
                        sh.center = [st.pos[0] + 0.006, st.pos[1] - 0.014, n.z - 0.001];
                        sh.size = [size[0] * 1.08, size[1] * 1.08];
                        sh.shadow = true;
                        sh.soft_rect = true;
                        sh.blur = 0.0;
                        sh.material = None;
                        sh.tint = None;
                        sh.light = None;
                        sh.glow = 0.0;
                        sh.premult = false;
                        sh.order = (n.z - 0.001, format!("{}~shadow", n.id));
                        sh.surf.radius = 0.0;
                        sh.surf.border_w = 0.0;
                        sh.surf.border = None;
                        sh.surf.rim = false;
                        draws.push(CardDraw { tex: Tex::Cached(image.hash.clone()), ..sh });
                    } else if matches!(shadow, cue_contracts::doc::values::Shadow::Auto) {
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
                            soft_rect: false,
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
                            surf: base.surf.clone(),
                        });
                    }
                    let mut card = CardDraw { tex: Tex::Cached(image.hash.clone()), size, ..base };
                    if photo {
                        // rounded stock (an antialiased SDF corner) and a 1.5 px glass rim
                        // (radius and rim width in frame heights: 7% of the card's height, 1.8 px)
                        card.surf.radius = card.surf.radius.max(size[1] * 0.07);
                        card.surf.border_w = 1.8 / f64::from(h);
                        card.surf.border = Some([1.0, 1.0, 1.0]);
                        card.surf.rim = true;
                    }
                    draws.push(card);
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
                IrKind::Fx { fx, amount, .. } if fx == "halation" => fx_halation += amount,
                IrKind::Fx { shader: Some(s), amount, on, .. } => {
                    let compiled = self.shader(s)?;
                    passes.push(FxPass {
                        order: (n.z, n.id.to_string()),
                        compiled,
                        amount: (amount * st.opacity) as f32,
                        region: match on {
                            cue_contracts::doc::node::Region::All => 0.0,
                            cue_contracts::doc::node::Region::Subject => 1.0,
                            cue_contracts::doc::node::Region::Background => 2.0,
                        },
                        params: pack_params(&s.params),
                        seed: (seed & 0xffff) as f32,
                    });
                }
                IrKind::View { of, zoom: vz, radius, border, border_width } => {
                    let Some(m) = &source else { continue };
                    let Some(fi) = self.footage_temp(media, m, src_t, &mut temps, &mut seen, &mut conv, &mut fbufs)
                    else {
                        continue;
                    };
                    let (fw, fh) = temps.get(fi).map_or((16, 9), |x| (x.1, x.2));
                    let crop = view_crop(
                        of.zone.or_else(|| tracks.rect(of.name.as_str(), src_t)),
                        tracks.at(of.name.as_str(), src_t),
                        f64::from(fw) / f64::from(fh),
                        *vz,
                    );
                    let hgt = st.size.unwrap_or(0.16) * st.scale;
                    let size = [hgt * crop.1, hgt];
                    let surf = Surf {
                        uv: Some(crop.0),
                        radius: *radius,
                        border_w: *border_width,
                        border: (*border_width > 0.0)
                            .then(|| border.or_else(|| palette("paper")).map_or([0.95, 0.94, 0.91], |c| [c.0[0], c.0[1], c.0[2]])),
                        ..base.surf.clone()
                    };
                    // a framed picture lifts off the frame: a soft drop shadow under it; a
                    // borderless crop gets a wide feathered one, so it floats without an outline
                    let raw = *radius <= 0.0 && *border_width <= 0.0;
                    let feather = if raw { hgt * 0.16 } else { 0.0 };
                    draws.push(CardDraw {
                        tex: Tex::Temp(fi),
                        center: [st.pos[0] + if raw { 0.006 } else { 0.004 }, st.pos[1] - if raw { 0.014 } else { 0.008 }, n.z - 0.001],
                        size: [size[0] + 2.0 * feather, size[1] + 2.0 * feather],
                        shadow: true,
                        soft_rect: raw,
                        blur: if raw { 0.0 } else { 0.45 },
                        order: (n.z - 0.001, format!("{}~shadow", n.id)),
                        material: None,
                        tint: None,
                        light: None,
                        glow: 0.0,
                        boil: 0.0,
                        surf: surf.clone(),
                        ..base.clone()
                    });
                    draws.push(CardDraw { tex: Tex::Temp(fi), size, light: None, surf, ..base });
                }
                _ => {}
            }
            if let Some(s) = &n.surface.shader {
                let fx = LayerFx { compiled: self.shader(s)?, params: pack_params(&s.params), seed: (seed & 0xffff) as f32 };
                for d in &mut draws[first_draw..] {
                    if !d.shadow && !d.surf.decor {
                        d.surf.layer = Some(fx.clone());
                    }
                }
            }
            for d in &mut draws[first_draw..] {
                if d.screen.is_none() {
                    d.vel = velocity(d, &st, &st_open, &st_close, &cam_open, &cam_close, aspect, w, h);
                }
            }
            for (i, v) in unit_vels {
                if let Some(d) = draws.get_mut(i) {
                    for c in &mut d.vel {
                        c[0] += v[0];
                        c[1] += v[1];
                    }
                }
            }
        }
        // shader transitions carry the cut over the whole frame: ink blooms over the outgoing beat,
        // covers the cut and recedes off the incoming one; a smear streaks hardest on the cut
        for tr in &ir.transitions {
            use cue_contracts::doc::node::{Dir, TransitionKind};
            let (name, win) = match tr.kind {
                TransitionKind::InkBleed => ("ink-bleed", TRANSITION_INK),
                TransitionKind::Smear => ("speed-smear", TRANSITION_SMEAR),
                TransitionKind::ZoomBlur => ("zoom-blur", TRANSITION_ZOOM),
                TransitionKind::Whip => ("whip-pan", TRANSITION_WHIP),
                TransitionKind::BloomFlash => ("bloom-flash", TRANSITION_FLASH),
                _ => continue,
            };
            let d = (t.0 - tr.at.0) as f64 / Ticks::from_secs_f64(1.0).0 as f64;
            if d.abs() >= win {
                continue;
            }
            let p = 1.0 - d.abs() / win;
            let Some((path, sh)) = self.lib.shaders.get(name).cloned() else {
                return Err(EngineError::Shader(format!("{name}: not in the library")));
            };
            let angle = match tr.dir {
                Some(Dir::Left) => 180.0,
                Some(Dir::Up) => 90.0,
                Some(Dir::Down) => 270.0,
                _ => 0.0,
            };
            let (amount, params) = match tr.kind {
                // past the midpoint the reveal runs backwards off the incoming beat
                TransitionKind::InkBleed => ((p * p * (3.0 - 2.0 * p)) as f32, vec![0.5, 0.55, 0.0]),
                // the rush peaks on the cut and is gone by the window's edges
                TransitionKind::ZoomBlur => ((p * p) as f32, vec![0.5, 0.42, 0.22]),
                // the whip travels through the cut: outgoing slides out, incoming slides in
                TransitionKind::Whip => {
                    let dirx = if matches!(tr.dir, Some(Dir::Left)) { -1.0 } else { 1.0 };
                    ((p * p * (3.0 - 2.0 * p)) as f32, vec![dirx, if d < 0.0 { 0.35 } else { -0.35 }])
                }
                TransitionKind::BloomFlash => ((p * p * p) as f32, vec![2.5, 0.35]),
                _ => ((p * p) as f32, vec![angle, 140.0]),
            };
            let s = cue_doc::ir::IrShader { name: name.into(), path, hash: sh, params };
            passes.push(FxPass {
                order: (f64::MAX, format!("~transition~{}", tr.id)),
                compiled: self.shader(&s)?,
                amount,
                region: 0.0,
                params: pack_params(&s.params),
                seed: (crate::noise::mix(tr.at.0 as u64) & 0xffff) as f32,
            });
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
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT
                    | wgpu::TextureUsages::TEXTURE_BINDING
                    | wgpu::TextureUsages::COPY_SRC,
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
        let layered = draws.iter().filter(|d| d.surf.layer.is_some()).count();
        let slots = (draws.len() + layered + passes.len() + 2 * BLOOM_LEVELS) as u64 + 1;
        let ubuf = self.pool.lease_buffer(
            &self.gpu.device,
            BufKey::new(slots * USTRIDE, wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST),
        );
        let mut ubytes = vec![0u8; (slots * USTRIDE) as usize];
        let mut slot = 0u64;
        let mut groups = Vec::new();
        let mut verts: Vec<MeshVertex> = Vec::new();
        // layer stage: a card's texture runs through its shader into a padded linear temp
        for d in &mut draws {
            let Some(fx) = d.surf.layer.clone() else { continue };
            let dims = match &d.tex {
                Tex::Cached(hs) => self.images.get(hs).map(|x| (x.1, x.2)),
                Tex::Temp(k) => temps.get(*k).map(|x| (x.1, x.2)),
            };
            let Some((sw, sh)) = dims else { continue };
            let [u0, v0, u1, v1] = d.surf.uv.unwrap_or([0.0, 0.0, 1.0, 1.0]);
            let grow = 1.0 + 2.0 * f64::from(fx.compiled.pad);
            let ow = ((f64::from(sw) * (u1 - u0).abs() * grow).round() as u32).clamp(1, 4096);
            let oh = ((f64::from(sh) * (v1 - v0).abs() * grow).round() as u32).clamp(1, 4096);
            let input = if d.surf.lin {
                2.0
            } else if d.premult {
                1.0
            } else {
                0.0
            };
            let u = crate::plugin::CueU {
                t: [t_secs, beat_progress, energy, fx.seed],
                res: [ow as f32, oh as f32, 1.0, 0.0],
                footage: [1.0, 0.0, 0.0, 0.0],
                layer: [1.0, fx.compiled.pad, input, if fx.compiled.own_amount { 1.0 } else { 0.0 }],
                rect: [u0 as f32, v0 as f32, u1 as f32, v1 as f32],
                plate: [0.0, 0.0, 1.0, 0.0],
                params: fx.params,
            };
            let lt = self.pool.lease(
                &self.gpu.device,
                PoolKey {
                    format: HDR,
                    w: ow,
                    h: oh,
                    usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING,
                    mips: 1,
                    depth: 1,
                },
            );
            let off = slot * USTRIDE;
            let ub = bytemuck::bytes_of(&u);
            ubytes[off as usize..off as usize + ub.len()].copy_from_slice(ub);
            slot += 1;
            let src = match &d.tex {
                Tex::Cached(hs) => self.images.get(hs).map(|x| &x.0.view),
                Tex::Temp(k) => temps.get(*k).map(|x| &x.0.view),
            };
            let Some(src) = src else {
                self.pool.give_back(lt);
                continue;
            };
            let bg = self.gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: None,
                layout: &self.plugins.bgl,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                            buffer: &ubuf.buffer,
                            offset: off,
                            size: wgpu::BufferSize::new(ub.len() as u64),
                        }),
                    },
                    wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::TextureView(src) },
                    wgpu::BindGroupEntry { binding: 2, resource: wgpu::BindingResource::TextureView(src) },
                    wgpu::BindGroupEntry { binding: 3, resource: wgpu::BindingResource::TextureView(&self.no_matte.view) },
                    wgpu::BindGroupEntry { binding: 4, resource: wgpu::BindingResource::TextureView(&self.no_matte.view) },
                    wgpu::BindGroupEntry { binding: 5, resource: wgpu::BindingResource::Sampler(&self.sampler) },
                ],
            });
            draw_shader(&mut enc, &lt.view, &fx.compiled.pipe, &bg);
            temps.push((lt, ow, oh));
            d.tex = Tex::Temp(temps.len() - 1);
            d.surf.uv = None;
            d.surf.lin = true;
            d.size = [d.size[0] * grow, d.size[1] * grow];
        }
        // Snapshot only at the subject boundary. Never sample from the active render target.
        let wrap_strength = ir.optics.light_wrap.unwrap_or(0.34) as f32;
        let wrap = (behind && frame_matte.is_some() && wrap_strength > 0.).then(|| {
            self.pool.lease(
                &self.gpu.device,
                PoolKey {
                    format: HDR,
                    w,
                    h,
                    usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                    mips: 1,
                    depth: 1,
                },
            )
        });
        let matte_view = frame_matte.and_then(|i| temps.get(i)).map_or(&self.no_matte.view, |x| &x.0.view);
        // track mattes: each source node drawn alone into its own transparent frame
        let mut track_srcs: Vec<(String, Lease)> = Vec::new();
        for d in &draws {
            if let Some((src, _)) = &d.surf.track
                && !track_srcs.iter().any(|x| &x.0 == src)
            {
                let l = self.pool.lease(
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
                track_srcs.push((src.clone(), l));
            }
        }
        let backdrop = draws.iter().any(|d| d.surf.blend == BlendMode::Overlay && !d.shadow).then(|| {
            self.pool.lease(
                &self.gpu.device,
                PoolKey {
                    format: HDR,
                    w,
                    h,
                    usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                    mips: 1,
                    depth: 1,
                },
            )
        });
        let mut src_groups: Vec<Vec<CardGroup>> = track_srcs.iter().map(|_| Vec::new()).collect();
        for d in &draws {
            let Some(mut u) = card_uniform(d, &cam, aspect, src_aspect, w, h, frame_matte.is_some()) else { continue };
            let view = match &d.tex {
                Tex::Cached(hsh) => self.images.get(hsh).map(|x| &x.0.view),
                Tex::Temp(i) => temps.get(*i).map(|x| &x.0.view),
            };
            let Some(view) = view else { continue };
            let mask_view = if let Some(sc) = wrap.as_ref().filter(|_| d.order.1 == "~subject") {
                u.v[20][3] = wrap_strength;
                &sc.view
            } else {
                d.surf.mask_map.as_ref().and_then(|h| self.images.get(h)).map_or(matte_view, |x| &x.0.view)
            };
            let range = if d.surf.deform.is_some() {
                let grow = [-f64::from(u.v[19][0]), -f64::from(u.v[19][1])];
                let Some(mv) = mesh_vertices(d, &cam, aspect, w, h, grow) else { continue };
                let first = verts.len() as u32;
                verts.extend(mv);
                Some(first..verts.len() as u32)
            } else {
                None
            };
            let track_view = d
                .surf
                .track
                .as_ref()
                .and_then(|t| track_srcs.iter().find(|x| x.0 == t.0))
                .map_or(&self.no_matte.view, |x| &x.1.view);
            let back_view = backdrop
                .as_ref()
                .filter(|_| d.surf.blend == BlendMode::Overlay && !d.shadow)
                .map_or(&self.no_matte.view, |b| &b.view);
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
                    wgpu::BindGroupEntry { binding: 3, resource: wgpu::BindingResource::TextureView(matte_view) },
                    wgpu::BindGroupEntry { binding: 4, resource: wgpu::BindingResource::TextureView(mask_view) },
                    wgpu::BindGroupEntry { binding: 5, resource: wgpu::BindingResource::TextureView(track_view) },
                    wgpu::BindGroupEntry { binding: 6, resource: wgpu::BindingResource::TextureView(back_view) },
                ],
            });
            let g = (bg, range, d.order.clone(), if d.shadow { BlendMode::Normal } else { d.surf.blend });
            if let Some(src) = &d.surf.matte_src {
                // a matte source never reaches the frame; with no visible target it draws nowhere
                if let Some(i) = track_srcs.iter().position(|x| &x.0 == src) {
                    src_groups[i].push(g);
                }
                continue;
            }
            groups.push(g);
        }
        let vbuf = (!verts.is_empty()).then(|| {
            let bytes: &[u8] = bytemuck::cast_slice(&verts);
            let b = self.pool.lease_buffer(
                &self.gpu.device,
                BufKey::new(
                    (bytes.len() as u64).next_power_of_two().max(256),
                    wgpu::BufferUsages::VERTEX | wgpu::BufferUsages::COPY_DST,
                ),
            );
            self.gpu.queue.write_buffer(&b.buffer, 0, bytes);
            b
        });
        // frame stage: each fx pass sits between the cards below and above it
        passes.sort_by(|a, b| a.order.0.total_cmp(&b.order.0).then_with(|| a.order.1.cmp(&b.order.1)));
        let depth_view = frame_depth.and_then(|i| temps.get(i)).map_or(&self.no_matte.view, |x| &x.0.view);
        let scene_copy = (!passes.is_empty()).then(|| {
            self.pool.lease(
                &self.gpu.device,
                PoolKey {
                    format: HDR,
                    w,
                    h,
                    usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                    mips: 1,
                    depth: 1,
                },
            )
        });
        let mut steps: Vec<(usize, wgpu::BindGroup, &crate::plugin::Compiled)> = Vec::new();
        if let Some(sc) = &scene_copy {
            for p in &passes {
                let before = groups.partition_point(|g| {
                    g.2.0.total_cmp(&p.order.0).then_with(|| g.2.1.cmp(&p.order.1)) == std::cmp::Ordering::Less
                });
                let u = crate::plugin::CueU {
                    t: [t_secs, beat_progress, energy, p.seed],
                    res: [w as f32, h as f32, p.amount, p.region],
                    footage: [
                        zoom as f32,
                        plate_roll.to_radians() as f32,
                        if frame_matte.is_some() { 1.0 } else { 0.0 },
                        if frame_depth.is_some() { 1.0 } else { 0.0 },
                    ],
                    layer: [0.0, 0.0, 2.0, if p.compiled.own_amount { 1.0 } else { 0.0 }],
                    rect: [0.0, 0.0, 1.0, 1.0],
                    plate: [cam.plate[0] as f32, cam.plate[1] as f32, aspect as f32, src_aspect as f32],
                    params: p.params,
                };
                let off = slot * USTRIDE;
                let ub = bytemuck::bytes_of(&u);
                ubytes[off as usize..off as usize + ub.len()].copy_from_slice(ub);
                slot += 1;
                let bg = self.gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: None,
                    layout: &self.plugins.bgl,
                    entries: &[
                        wgpu::BindGroupEntry {
                            binding: 0,
                            resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                buffer: &ubuf.buffer,
                                offset: off,
                                size: wgpu::BufferSize::new(ub.len() as u64),
                            }),
                        },
                        wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::TextureView(&sc.view) },
                        wgpu::BindGroupEntry { binding: 2, resource: wgpu::BindingResource::TextureView(&sc.view) },
                        wgpu::BindGroupEntry { binding: 3, resource: wgpu::BindingResource::TextureView(matte_view) },
                        wgpu::BindGroupEntry { binding: 4, resource: wgpu::BindingResource::TextureView(depth_view) },
                        wgpu::BindGroupEntry { binding: 5, resource: wgpu::BindingResource::Sampler(&self.sampler) },
                    ],
                });
                steps.push((before, bg, &p.compiled));
            }
        }
        {
            let vb = vbuf.as_ref().map(|b| &b.buffer);
            for (gs, (_, l)) in src_groups.iter().zip(&track_srcs) {
                draw_cards(&mut enc, &l.view, Some(wgpu::Color::TRANSPARENT), gs, &self.pipes, vb);
            }
            let mut start = 0usize;
            for k in 0..=steps.len() {
                let end = steps.get(k).map_or(groups.len(), |s| s.0).max(start);
                if end > start || k == 0 {
                    draw_range(
                        &mut enc,
                        &hdr,
                        k == 0,
                        &groups[start..end],
                        wrap.as_ref(),
                        backdrop.as_ref(),
                        &self.pipes,
                        vb,
                        (w, h),
                    );
                }
                start = end;
                if let (Some((_, bg, c)), Some(sc)) = (steps.get(k), &scene_copy) {
                    enc.copy_texture_to_texture(
                        hdr.texture.as_image_copy(),
                        sc.texture.as_image_copy(),
                        wgpu::Extent3d { width: w, height: h, depth_or_array_layers: 1 },
                    );
                    draw_shader(&mut enc, &hdr.view, &c.pipe, bg);
                }
            }
        }
        drop(steps);
        // glue
        let hit = ir
            .events
            .iter()
            .any(|e| matches!(e.kind, BusKind::Hit | BusKind::Transition) && (e.t.0 - t.0).abs() <= 2 * tpf);
        let o = &ir.optics;
        let lut_on = ir.lut.is_some();
        let lut = ir.lut.as_ref().and_then(|r| self.luts.get(&r.hash)).unwrap_or(&self.identity_lut);
        // bloom: light above the threshold through the pyramid (glowing type, flashes, hits)
        let bloom_k = (o.bloom.or(o.halation).unwrap_or(0.0) + fx_halation).max(0.0);
        let mut levels: Vec<(Lease, u32, u32)> = Vec::new();
        if bloom_k > 0.0 {
            let th = o.bloom_threshold.unwrap_or(0.95) as f32;
            let (mut lw, mut lh) = (w, h);
            for _ in 0..BLOOM_LEVELS {
                lw = (lw / 2).max(1);
                lh = (lh / 2).max(1);
                let l = self.pool.lease(
                    &self.gpu.device,
                    PoolKey {
                        format: HDR,
                        w: lw,
                        h: lh,
                        usage: wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::TEXTURE_BINDING,
                        mips: 1,
                        depth: 1,
                    },
                );
                levels.push((l, lw, lh));
            }
            let pass = |enc: &mut wgpu::CommandEncoder,
                            ubytes: &mut Vec<u8>,
                            slot: &mut u64,
                            src: &wgpu::TextureView,
                            texel: [f32; 2],
                            dst: &wgpu::TextureView,
                            pipe: &wgpu::RenderPipeline,
                            load: bool| {
                let u = BloomU { v: [[texel[0], texel[1], th, th * 0.35], [0.0; 4]] };
                let off = *slot * USTRIDE;
                let ub = bytemuck::bytes_of(&u);
                ubytes[off as usize..off as usize + ub.len()].copy_from_slice(ub);
                *slot += 1;
                let bg = self.gpu.device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: None,
                    layout: &self.bloom.bgl,
                    entries: &[
                        wgpu::BindGroupEntry {
                            binding: 0,
                            resource: wgpu::BindingResource::Buffer(wgpu::BufferBinding {
                                buffer: &ubuf.buffer,
                                offset: off,
                                size: wgpu::BufferSize::new(ub.len() as u64),
                            }),
                        },
                        wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::TextureView(src) },
                        wgpu::BindGroupEntry { binding: 2, resource: wgpu::BindingResource::Sampler(&self.sampler) },
                    ],
                });
                let mut p = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("cue.bloom"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: dst,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            load: if load { wgpu::LoadOp::Load } else { wgpu::LoadOp::Clear(wgpu::Color::BLACK) },
                            store: wgpu::StoreOp::Store,
                        },
                    })],
                    depth_stencil_attachment: None,
                    timestamp_writes: None,
                    occlusion_query_set: None,
                    multiview_mask: None,
                });
                p.set_pipeline(pipe);
                p.set_bind_group(0, &bg, &[]);
                p.draw(0..3, 0..1);
            };
            // down: threshold into half resolution, then halve four more times
            let texel = |a: u32, b: u32| [1.0 / a as f32, 1.0 / b as f32];
            pass(&mut enc, &mut ubytes, &mut slot, &hdr.view, texel(w, h), &levels[0].0.view, &self.bloom.pick, false);
            for i in 1..levels.len() {
                let (a, b) = (&levels[i - 1], &levels[i]);
                pass(&mut enc, &mut ubytes, &mut slot, &a.0.view, texel(a.1, a.2), &b.0.view, &self.bloom.down, false);
            }
            // up: each level, filtered, added into the one above
            for i in (1..levels.len()).rev() {
                let (a, b) = (&levels[i], &levels[i - 1]);
                pass(&mut enc, &mut ubytes, &mut slot, &a.0.view, texel(a.1, a.2), &b.0.view, &self.bloom.up, true);
            }
        }
        let bloom_view = levels.first().map_or(&self.no_matte.view, |l| &l.0.view);
        // zero-ish at rest, blooming on hits and with camera angular speed (01 §8.2 stage 3)
        let motion = (cam.angular_speed / 120.0).clamp(0.0, 1.0);
        let ab = o.aberration.as_ref().map_or(0.0, |a| a.at_rest + a.on_hit * if hit { 1.0 } else { motion });
        let frame_seed = (crate::noise::mix(frame as u64 ^ 0xC0E) & 0x00ff_ffff) as f32;
        let gu = GlueU {
            v: [
                [w as f32, h as f32, frame_seed, o.grain.as_ref().map_or(0.0, |g| g.amount) as f32],
                [(bloom_k / BLOOM_LEVELS as f64) as f32, 0.0, ab as f32, o.vignette.unwrap_or(0.0) as f32],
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
                wgpu::BindGroupEntry { binding: 4, resource: wgpu::BindingResource::TextureView(bloom_view) },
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
        if let Some(sc) = scene_copy {
            self.pool.give_back(sc);
        }
        for l in wrap.into_iter().chain(backdrop).chain(levels.into_iter().map(|x| x.0)).chain(track_srcs.into_iter().map(|x| x.1)) {
            self.pool.give_back(l);
        }
        drop(src_groups);
        self.tiles.put_gpu(key.clone(), out, &mut self.pool);
        self.pool.give_back_buffer(ubuf);
        if let Some(vb) = vbuf {
            self.pool.give_back_buffer(vb);
        }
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
        src_aspect: f64,
        material: Option<Material>,
        z: f64,
        temps: &mut Vec<(Lease, u32, u32)>,
        conv: &mut wgpu::CommandEncoder,
        bufs: &mut Vec<BufLease>,
    ) -> Option<(CardDraw, usize)> {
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
        let mut c = footage_card(Tex::Temp(refined), zoom, roll, src_aspect, material, z);
        c.order = (z, "~subject".into());
        Some((c, matte_idx))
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
    fn depth(&self, _m: &MediaRef, _t: Ticks) -> Option<CpuFrame> {
        // a single still was never indexed: it has no depth
        None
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

/// Source time for output time `t` in beat `b`, and the instantaneous source speed: 1× until
/// the camera's `ramp` window, then an exponential ease-in `v = 1 + (peak - 1)·x³` up to the cut.
fn ramp_src(b: &IrBeat, t: Ticks) -> (Ticks, f64) {
    let d = (t - b.span.start).as_secs_f64();
    let base = b.src.start + (t - b.span.start);
    let Some(c) = b.camera.authored.as_ref() else { return (base, 1.0) };
    let Some(peak) = c.ramp.filter(|p| *p > 1.0) else { return (base, 1.0) };
    let len_beat = (b.span.end - b.span.start).as_secs_f64();
    let len = c.ramp_len.unwrap_or(0.35).min(len_beat).max(1e-3);
    let x = ((d - (len_beat - len)) / len).clamp(0.0, 1.0);
    let extra = len * (peak - 1.0) * x.powi(4) / 4.0;
    (base + Ticks::from_secs_f64(extra), 1.0 + (peak - 1.0) * x.powi(3))
}

fn footage_card(tex: Tex, zoom: f64, roll: f64, src_aspect: f64, material: Option<Material>, z: f64) -> CardDraw {
    CardDraw {
        tex,
        screen: Some((zoom, roll, src_aspect)),
        center: [0.0, 0.0, z],
        size: [1.0, 1.0],
        rotation: 0.0,
        tilt: 0.0,
        opacity: 1.0,
        blur: 0.0,
        vel: [[0.0; 2]; 4],
        premult: false,
        shadow: false,
        soft_rect: false,
        tint: None,
        material,
        light: None,
        glow: 0.0,
        seed: 0,
        boil: 0.0,
        order: (z, "~footage".into()),
        surf: Surf::default(),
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
        if let Some((zoom, roll, sa)) = d.screen {
            // footage fills the frame (a push on a talking head is a zoom into the footage),
            // reframed by the plate's pan and turned by its roll, in scene units so the turn
            // stays rigid on any aspect
            let (s, co) = roll.to_radians().sin_cos();
            let (pan_x, pan_y) = if d.surf.viewport_overlay { (0., 0.) } else { (cam.plate[0], cam.plate[1]) };
            // the source keeps its own aspect (cover-crop, 1:1 pixels): an overlay is frame-sized
            let sa = if d.surf.viewport_overlay { aspect } else { sa };
            let (sx, sy) = (c[0] * sa - pan_x, c[1] - pan_y);
            let (rx, ry) = (sx * co - sy * s, sx * s + sy * co);
            let (nx, ny) = (rx * 2.0 * zoom / aspect, ry * 2.0 * zoom);
            clip[i] = [nx as f32, ny as f32, 0.5, 1.0];
            world[i] = [(c[0] * aspect) as f32, c[1] as f32, d.center[2] as f32, 1.0];
            px[i] = [(nx + 1.0) * 0.5 * f64::from(w), (1.0 - ny) * 0.5 * f64::from(h)];
            continue;
        }
        let (cl, wo, p) = project_local(d, cam, aspect, w, h, [c[0] * d.size[0], c[1] * d.size[1], 0.0])?;
        clip[i] = cl;
        world[i] = [wo[0], wo[1], wo[2], 1.0];
        px[i] = p;
    }
    Some((clip, world, px, centre_depth))
}

/// Project a card-local point (frame heights from the card's centre, y up, z toward the
/// camera, before roll, pitch and yaw): clip position, world position (lighting), output pixel.
/// Authored positions and sizes are screen units at rest; depth scales them so the card projects
/// where it was placed, and parallax emerges from camera motion (01 §3).
fn project_local(
    d: &CardDraw,
    cam: &CameraState,
    aspect: f64,
    w: u32,
    h: u32,
    l: [f64; 3],
) -> Option<([f32; 4], [f32; 3], [f64; 2])> {
    let dist = camera_distance(cam.fov);
    let s0 = (-DEPTH_WARP * d.center[2]).exp();
    let [rx, ry, lz] = crate::mesh::orient(l, d.rotation, d.tilt, d.surf.spin);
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
    Some((
        [(ndc_x * wz) as f32, (ndc_y * wz) as f32, (0.5 * wz) as f32, wz as f32],
        [(d.center[0] + rx) as f32, (d.center[1] + ry) as f32, (d.center[2] + lz) as f32],
        [(ndc_x + 1.0) * 0.5 * f64::from(w), (1.0 - ndc_y) * 0.5 * f64::from(h)],
    ))
}

/// The triangles of a deformed card, far to near (painter's order inside the mesh), with the
/// card's quad corners' shutter velocities interpolated over the grid. `grow` as in [`project`].
fn mesh_vertices(
    d: &CardDraw,
    cam: &CameraState,
    aspect: f64,
    w: u32,
    h: u32,
    grow: [f64; 2],
) -> Option<Vec<MeshVertex>> {
    let (kind, amount) = d.surf.deform?;
    let shape = crate::mesh::Shape { kind, amount, size: d.size, t: d.surf.phase };
    let (nx, ny) = crate::mesh::GRID;
    let (u0, v0, u1, v1) = (-grow[0], -grow[1], 1.0 + grow[0], 1.0 + grow[1]);
    let mut grid: Vec<(MeshVertex, f64)> = Vec::with_capacity((nx + 1) * (ny + 1));
    for j in 0..=ny {
        for i in 0..=nx {
            let (fu, fv) = (i as f64 / nx as f64, j as f64 / ny as f64);
            let (u, v) = (u0 + (u1 - u0) * fu, v0 + (v1 - v0) * fv);
            let (x, y) = ((u - 0.5) * d.size[0], (0.5 - v) * d.size[1]);
            let p = shape.at(x, y);
            let n = crate::mesh::orient(shape.normal(x, y), d.rotation, d.tilt, d.surf.spin);
            let (clip, world, _) = project_local(d, cam, aspect, w, h, p)?;
            // bilinear corner velocities (TL, TR, BL, BR)
            let lerp = |a: [f64; 2], b: [f64; 2], t: f64| [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
            let vel = lerp(lerp(d.vel[0], d.vel[1], fu), lerp(d.vel[2], d.vel[3], fu), fv);
            grid.push((
                MeshVertex {
                    clip,
                    luv: [u as f32, v as f32],
                    world: [world[0], world[1], world[2], crate::mesh::shade(n) as f32],
                    vel: [vel[0] as f32, vel[1] as f32],
                },
                f64::from(clip[3]),
            ));
        }
    }
    let at = |i: usize, j: usize| &grid[j * (nx + 1) + i];
    let mut tris: Vec<([MeshVertex; 3], f64)> = Vec::with_capacity(nx * ny * 2);
    for j in 0..ny {
        for i in 0..nx {
            let (a, b, c, e) = (at(i, j), at(i + 1, j), at(i, j + 1), at(i + 1, j + 1));
            tris.push(([a.0, b.0, c.0], a.1 + b.1 + c.1));
            tris.push(([b.0, e.0, c.0], b.1 + e.1 + c.1));
        }
    }
    // far first; ties keep grid order (stable sort): deterministic
    tris.sort_by(|x, y| y.1.total_cmp(&x.1));
    Some(tris.into_iter().flat_map(|t| t.0).collect())
}

/// What a view shows of the source: the texture rect round the tracked box (or zone) and the
/// card's aspect (w/h). The box is padded so the feature sits inside with air, `zoom` pushes
/// in, and the rect is slid back inside the frame rather than sampling past its edge.
fn view_crop(rect: Option<[f64; 4]>, centre: Option<[f64; 2]>, src_aspect: f64, zoom: f64) -> ([f64; 4], f64) {
    let r = rect.unwrap_or_else(|| {
        let c = centre.unwrap_or([0.5, 0.5]);
        [c[0] - 0.12, c[1] - 0.08, 0.24, 0.16]
    });
    let (cx, cy) = (r[0] + r[2] / 2.0, r[1] + r[3] / 2.0);
    // the box's aspect in pixels, kept within a picture-like range
    let box_aspect = (r[2] * src_aspect / r[3].max(1e-4)).clamp(0.75, 2.2);
    let ch = (r[3].max(r[2] * src_aspect / box_aspect) * 1.35 / zoom.max(0.1)).clamp(0.02, 1.0);
    let cw = (ch * box_aspect / src_aspect).min(1.0);
    let x0 = (cx - cw / 2.0).clamp(0.0, 1.0 - cw);
    let y0 = (cy - ch / 2.0).clamp(0.0, 1.0 - ch);
    ([x0, y0, x0 + cw, y0 + ch], box_aspect)
}

/// The card shader's code for a mask kind.
fn mask_code(k: cue_contracts::doc::node::MaskKind) -> f32 {
    use cue_contracts::doc::node::MaskKind;
    match k {
        MaskKind::Torn => 1.0,
        MaskKind::Ink => 2.0,
        MaskKind::Iris => 3.0,
        MaskKind::Wipe => 4.0,
        MaskKind::Subject => 5.0,
        MaskKind::Background => 6.0,
        MaskKind::Map => 7.0,
    }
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
            soft_rect: d.soft_rect,
            tint: None,
            material: None,
            light: None,
            glow: 0.0,
            seed: 0,
            boil: 0.0,
            order: (0.0, String::new()),
            surf: Surf { spin: d.surf.spin + s.spin - st.spin, ..d.surf.clone() },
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
fn card_uniform(
    d: &CardDraw,
    cam: &CameraState,
    aspect: f64,
    src_aspect: f64,
    w: u32,
    h: u32,
    has_matte: bool,
) -> Option<CardU> {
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
    let mut v = [[0.0f32; 4]; 23];
    let [tu0, tv0, tu1, tv1] = d.surf.uv.unwrap_or([0.0, 0.0, 1.0, 1.0]);
    v[0] = [
        (tu0 - grow[0] * (tu1 - tu0)) as f32,
        (tv0 - grow[1] * (tv1 - tv0)) as f32,
        (tu1 + grow[0] * (tu1 - tu0)) as f32,
        (tv1 + grow[1] * (tv1 - tv0)) as f32,
    ];
    let input = if d.surf.lin {
        2.0
    } else if d.premult {
        1.0
    } else {
        0.0
    };
    v[1] = [
        d.opacity as f32,
        radius as f32,
        input,
        match (d.shadow, d.soft_rect) {
            (true, true) => 2.0,
            (true, false) => 1.0,
            _ => 0.0,
        },
    ];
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
    let card_h = d.size[1].max(1e-6);
    v[14] = d.surf.mask;
    v[15] = [
        (d.surf.radius / card_h) as f32,
        (d.size[0] / card_h) as f32,
        (d.surf.border_w / card_h) as f32,
        if has_matte { 1.0 } else { 0.0 },
    ];
    v[16] = d.surf.border.map_or([0.0; 4], |c| [c[0], c[1], c[2], if d.surf.rim { 2.0 } else { 1.0 }]);
    v[17] = d.surf.back.map_or([0.0; 4], |c| [c[0], c[1], c[2], 1.0]);
    let zoom = cam.plate[3] / (1.0 - cam.dolly).max(0.2);
    v[18] = [
        zoom as f32,
        (cam.rz + cam.plate[2]).to_radians() as f32,
        if d.surf.deform.is_some() { 1.0 } else { 0.0 },
        src_aspect as f32,
    ];
    v[20] = [cam.plate[0] as f32, cam.plate[1] as f32, aspect as f32, 0.0];
    v[19] = [-grow[0] as f32, -grow[1] as f32, (1.0 + grow[0]) as f32, (1.0 + grow[1]) as f32];
    v[21] = d.surf.glow_tint.map_or([0.0; 4], |c| [c[0], c[1], c[2], 1.0]);
    v[22] = [
        match d.surf.track.as_ref().map(|t| t.1) {
            None => 0.0,
            Some(TrackMatte::Alpha) => 1.0,
            Some(TrackMatte::Luma) => 2.0,
            Some(TrackMatte::AlphaInv) => 3.0,
        },
        0.0,
        0.0,
        if d.surf.blend == BlendMode::Overlay && !d.shadow { 1.0 } else { 0.0 },
    ];
    // the sweep: a diagonal band crossing the whole frame from 0.2 s to 1.1 s into the node, in
    // output pixels along x + 0.35·y, so every glyph of a word sees the same band
    let sweep = (d.surf.phase - 0.2) / 0.9;
    if d.surf.sheen > 0.0 && !d.surf.decor && (0.0..=1.0).contains(&sweep) {
        let span = f64::from(w) + 0.35 * f64::from(h);
        let half = f64::from(h) * 0.05;
        v[22][1] = (d.surf.sheen * (1.0 - (2.0 * sweep - 1.0).powi(4))) as f32;
        v[22][2] = (-half * 2.0 + sweep * (span + half * 4.0)) as f32;
    }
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
        include_str!("../../../tools/cue-webrender/worker.mjs"),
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
            soft_rect: false,
            tint: None,
            material: None,
            light: None,
            glow: 0.0,
            seed: 0,
            boil: 0.0,
            order: (z, String::new()),
            surf: Surf::default(),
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
