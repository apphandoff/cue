//! Hot-loadable WGSL shaders (v1 §2.3): the core `.wgsl` set in `library/shaders/` and the
//! `@plugin:` shaders a Toolsmith forges, on one contract.
//!
//! A shader author writes one function:
//!
//! ```wgsl
//! fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> { … }   // premultiplied linear RGBA
//! ```
//!
//! cue wraps it between a fixed **prelude** (the uniforms, the textures and helpers below) and an
//! **epilogue** (a full-frame triangle and the fragment entry that mixes the effect over its
//! input by `amount()`, split by the subject matte when the node says `on="subject|background"`).
//! The same shader runs at two stages:
//!
//! - **frame**: an `fx` node, drawn at its depth in the frame: `scene()` is everything drawn
//!   below it; the result replaces the frame.
//! - **layer**: a visual node's `shader=`: `layer()` is the node's own pixels (padded by the
//!   shader's `// @pad <fraction>` so glows can spill), and the result becomes the card's
//!   texture.
//!
//! Uniforms (all functions in the prelude): `time()`, `beat_progress()`, `audio_energy()`,
//! `seed()`, `resolution()`, `amount()`, `param(i)` for `params[16]`, `stage()`.
//! Textures: `scene(uv)`, `layer(uv)`, `matte(uv)` (subject coverage, the footage's zoom and
//! roll undone), `depth(uv)` (relative inverse depth, near = 1), plus `scene_blur`, `luma`,
//! `hash21`, `noise`, `fbm`, `to_linear`, `to_srgb`.
//!
//! Validation ([`validate`]) parses and validates the whole module with naga, checks the
//! `effect` signature and that the author declared no bindings or entry points, and reports
//! errors at the author's own line and column; [`Plugins::dry_run`] then renders 64×64 on the
//! GPU and checks every pixel is finite.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use bytemuck::{Pod, Zeroable};
use cue_contracts::ids::ContentHash;

/// The uniform block every shader sees (`struct Cue` in the prelude).
#[repr(C)]
#[derive(Debug, Clone, Copy, Default, Pod, Zeroable)]
pub struct CueU {
    /// time, beat_progress, audio_energy, seed
    pub t: [f32; 4],
    /// resolution.xy, amount, region (0 all, 1 subject, 2 background)
    pub res: [f32; 4],
    /// footage zoom, roll (rad), has matte, has depth
    pub footage: [f32; 4],
    /// stage (0 frame, 1 layer), pad, input form (0 straight linear, 1 premult sRGB, 2 premult
    /// linear), 1 when the shader applies `amount()` itself (`// @amount self`)
    pub layer: [f32; 4],
    /// the layer's source uv rect
    pub rect: [f32; 4],
    /// the source plate's pan x, y (scene units), the frame aspect and the source's own aspect
    /// (0: the frame's), so a wider source maps 1:1 and never stretches
    pub plate: [f32; 4],
    pub params: [[f32; 4]; 4],
}

/// The prelude cue puts in front of every shader.
pub const PRELUDE: &str = r"// ── cue prelude (fixed) ──
struct Cue {
    t: vec4<f32>,
    res: vec4<f32>,
    footage: vec4<f32>,
    layer: vec4<f32>,
    rect: vec4<f32>,
    plate: vec4<f32>,
    params: array<vec4<f32>, 4>,
};
@group(0) @binding(0) var<uniform> cue: Cue;
@group(0) @binding(1) var scene_tex: texture_2d<f32>;
@group(0) @binding(2) var layer_tex: texture_2d<f32>;
@group(0) @binding(3) var matte_tex: texture_2d<f32>;
@group(0) @binding(4) var depth_tex: texture_2d<f32>;
@group(0) @binding(5) var samp: sampler;
fn time() -> f32 { return cue.t.x; }
fn beat_progress() -> f32 { return cue.t.y; }
fn audio_energy() -> f32 { return cue.t.z; }
fn seed() -> f32 { return cue.t.w; }
fn resolution() -> vec2<f32> { return cue.res.xy; }
fn amount() -> f32 { return cue.res.z; }
fn stage() -> f32 { return cue.layer.x; }
fn param(i: u32) -> f32 { return cue.params[min(i, 15u) / 4u][min(i, 15u) % 4u]; }
fn param_or(i: u32, d: f32) -> f32 { let v = param(i); return select(d, v, v != 0.0); }
fn rot2(p: vec2<f32>, a: f32) -> vec2<f32> { let c = cos(a); let s = sin(a); return vec2(c * p.x - s * p.y, s * p.x + c * p.y); }
fn to_linear(c: vec3<f32>) -> vec3<f32> {
    return select(pow((c + 0.055) / 1.055, vec3(2.4)), c / 12.92, c <= vec3(0.04045));
}
fn to_srgb(c: vec3<f32>) -> vec3<f32> {
    let x = max(c, vec3(0.0));
    return select(1.055 * pow(x, vec3(1.0 / 2.4)) - 0.055, x * 12.92, x <= vec3(0.0031308));
}
fn luma(c: vec3<f32>) -> f32 { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
fn scene(uv: vec2<f32>) -> vec4<f32> { return textureSampleLevel(scene_tex, samp, uv, 0.0); }
fn layer(uv: vec2<f32>) -> vec4<f32> {
    let p = cue.layer.y;
    let inner = (uv * (1.0 + 2.0 * p)) - vec2(p);
    if (any(inner < vec2(0.0)) || any(inner > vec2(1.0))) { return vec4(0.0); }
    let c = textureSampleLevel(layer_tex, samp, mix(cue.rect.xy, cue.rect.zw, inner), 0.0);
    if (cue.layer.z < 0.5) { return vec4(c.rgb * c.a, c.a); }
    if (cue.layer.z < 1.5) { return vec4(to_linear(c.rgb / max(c.a, 1e-5)) * c.a, c.a); }
    return c;
}
fn footage_uv(uv: vec2<f32>) -> vec2<f32> {
    let ndc = vec2(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0);
    let asp = max(cue.plate.z, 1e-3);
    let s = vec2(ndc.x * asp, ndc.y) / (2.0 * max(cue.footage.x, 1e-3));
    let r = -cue.footage.y;
    let q = vec2(s.x * cos(r) - s.y * sin(r), s.x * sin(r) + s.y * cos(r)) + cue.plate.xy;
    let sa = select(asp, cue.plate.w, cue.plate.w > 0.0);
    return vec2(q.x / sa + 0.5, 0.5 - q.y);
}
fn matte(uv: vec2<f32>) -> f32 {
    if (cue.footage.z < 0.5) { return 0.0; }
    let m = footage_uv(uv);
    if (any(m < vec2(0.0)) || any(m > vec2(1.0))) { return 0.0; }
    return textureSampleLevel(matte_tex, samp, m, 0.0).r;
}
fn depth(uv: vec2<f32>) -> f32 {
    if (cue.footage.w < 0.5) { return 0.5; }
    return textureSampleLevel(depth_tex, samp, clamp(footage_uv(uv), vec2(0.0), vec2(1.0)), 0.0).r;
}
fn hash21(p: vec2<f32>) -> f32 {
    var q = fract(p * vec2(123.34, 456.21));
    q = q + dot(q, q + 45.32);
    return fract(q.x * q.y);
}
fn noise(p: vec2<f32>) -> f32 {
    let i = floor(p);
    let f = fract(p);
    let u = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x), mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x), u.y);
}
fn fbm(p: vec2<f32>) -> f32 {
    var v = 0.0;
    var a = 0.5;
    var q = p;
    for (var k = 0; k < 5; k = k + 1) { v = v + a * noise(q); q = q * 2.02 + vec2(3.1, 1.7); a = a * 0.5; }
    return v;
}
fn scene_blur(uv: vec2<f32>, radius_px: f32) -> vec4<f32> {
    var acc = vec4(0.0);
    let px = 1.0 / resolution();
    for (var k = 0; k < 16; k = k + 1) {
        let fk = f32(k) + 0.5;
        let a = f32(k) * 2.39996323;
        acc = acc + scene(uv + vec2(cos(a), sin(a)) * sqrt(fk / 16.0) * radius_px * px);
    }
    return acc / 16.0;
}
fn layer_blur(uv: vec2<f32>, radius_px: f32) -> vec4<f32> {
    var acc = vec4(0.0);
    let px = 1.0 / resolution();
    for (var k = 0; k < 24; k = k + 1) {
        let fk = f32(k) + 0.5;
        let a = f32(k) * 2.39996323;
        acc = acc + layer(uv + vec2(cos(a), sin(a)) * sqrt(fk / 24.0) * radius_px * px);
    }
    return acc / 24.0;
}
// ── end of prelude ──
";

/// The epilogue cue puts after every shader.
pub const EPILOGUE: &str = r"
// ── cue epilogue (fixed) ──
struct CueVs { @builtin(position) pos: vec4<f32>, @location(0) uv: vec2<f32> };
@vertex
fn cue_vs(@builtin(vertex_index) i: u32) -> CueVs {
    var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
    var o: CueVs;
    o.pos = vec4(p[i], 0.0, 1.0);
    o.uv = vec2(p[i].x * 0.5 + 0.5, 0.5 - p[i].y * 0.5);
    return o;
}
@fragment
fn cue_fs(in: CueVs) -> @location(0) vec4<f32> {
    let uv = in.uv;
    var base = scene(uv);
    if (stage() > 0.5) { base = layer(uv); }
    let fx = effect(uv, uv * resolution());
    var w = select(clamp(amount(), 0.0, 1.0), 1.0, cue.layer.w > 0.5);
    if (stage() < 0.5 && cue.res.w > 0.5) {
        let m = matte(uv);
        w = w * select(1.0 - m, m, cue.res.w < 1.5);
    }
    let out = mix(base, fx, w);
    return select(out, vec4(0.0), out != out);
}
";

/// One located problem in a shader, at the author's own line and column (1-based).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ShaderDiag {
    pub line: u32,
    pub col: u32,
    pub message: String,
}

/// A validated shader: the full module source, its declared padding, and whether it applies
/// `amount()` itself (a reveal, a transition) instead of being mixed over its input by it.
#[derive(Debug, Clone)]
pub struct Checked {
    pub source: String,
    pub pad: f32,
    pub own_amount: bool,
    /// The shader reads the subject matte (`matte(`): the frame must extract it.
    pub uses_matte: bool,
    /// The shader reads the depth plane (`depth(`).
    pub uses_depth: bool,
}

/// Whether a shader declares `// @amount self`.
#[must_use]
pub fn declared_own_amount(src: &str) -> bool {
    src.lines().any(|l| l.trim().strip_prefix("// @amount").is_some_and(|v| v.trim() == "self"))
}

fn prelude_lines() -> u32 {
    PRELUDE.matches('\n').count() as u32
}

fn at(full: &str, loc: Option<naga::SourceLocation>, message: String) -> ShaderDiag {
    let _ = full;
    match loc {
        Some(l) => {
            let line = l.line_number.saturating_sub(prelude_lines());
            ShaderDiag { line: line.max(1), col: l.line_position, message }
        }
        None => ShaderDiag { line: 1, col: 1, message },
    }
}

/// The padding a shader declares (`// @pad 0.25`), clamped to 0..0.45.
#[must_use]
pub fn declared_pad(src: &str) -> f32 {
    src.lines()
        .filter_map(|l| l.trim().strip_prefix("// @pad"))
        .find_map(|v| v.trim().parse::<f32>().ok())
        .map_or(0.0, |p| p.clamp(0.0, 0.45))
}

/// Parse and validate a shader on the CPU (naga): the author's source wrapped in the prelude
/// and epilogue.
///
/// # Errors
/// Every problem, located in the author's source.
pub fn validate(user: &str) -> Result<Checked, Vec<ShaderDiag>> {
    let mut diags = Vec::new();
    for (i, l) in user.lines().enumerate() {
        let code = l.split("//").next().unwrap_or("");
        for bad in ["@group", "@binding", "@vertex", "@fragment", "@compute", "var<storage", "enable "] {
            if let Some(c) = code.find(bad) {
                diags.push(ShaderDiag {
                    line: i as u32 + 1,
                    col: c as u32 + 1,
                    message: format!("`{}` is cue's: a shader writes only fn effect(uv, px) and helpers", bad.trim()),
                });
            }
        }
    }
    if !diags.is_empty() {
        return Err(diags);
    }
    let full = format!("{PRELUDE}{user}\n{EPILOGUE}");
    let module = match naga::front::wgsl::parse_str(&full) {
        Ok(m) => m,
        Err(e) => return Err(vec![at(&full, e.location(&full), e.message().to_owned())]),
    };
    let f32_ty = |h: naga::Handle<naga::Type>, n: Option<naga::VectorSize>| match &module.types[h].inner {
        naga::TypeInner::Vector { size, scalar } => Some(*size) == n && scalar.kind == naga::ScalarKind::Float,
        _ => false,
    };
    match module.functions.iter().find(|(_, f)| f.name.as_deref() == Some("effect")) {
        None => {
            return Err(vec![ShaderDiag {
                line: 1,
                col: 1,
                message: "a shader defines fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32>".into(),
            }]);
        }
        Some((_, f)) => {
            let args_ok = f.arguments.len() == 2 && f.arguments.iter().all(|a| f32_ty(a.ty, Some(naga::VectorSize::Bi)));
            let ret_ok = f.result.as_ref().is_some_and(|r| f32_ty(r.ty, Some(naga::VectorSize::Quad)));
            if !(args_ok && ret_ok) {
                return Err(vec![ShaderDiag {
                    line: 1,
                    col: 1,
                    message: "effect must be fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32>".into(),
                }]);
            }
        }
    }
    let mut v = naga::valid::Validator::new(naga::valid::ValidationFlags::all(), naga::valid::Capabilities::default());
    if let Err(e) = v.validate(&module) {
        let msg = {
            use std::error::Error;
            let mut m = e.as_inner().to_string();
            let mut src = e.as_inner().source();
            while let Some(s) = src {
                m.push_str(": ");
                m.push_str(&s.to_string());
                src = s.source();
            }
            m
        };
        return Err(vec![at(&full, e.location(&full), msg)]);
    }
    Ok(Checked {
        source: full,
        pad: declared_pad(user),
        own_amount: declared_own_amount(user),
        uses_matte: user.lines().any(|l| l.split("//").next().unwrap_or("").contains("matte(")),
        uses_depth: user.lines().any(|l| l.split("//").next().unwrap_or("").contains("depth(")),
    })
}

/// A compiled shader.
#[derive(Debug)]
pub struct Compiled {
    pub pipe: wgpu::RenderPipeline,
    pub pad: f32,
    pub own_amount: bool,
    pub uses_matte: bool,
    pub uses_depth: bool,
}

/// The validation report of a shader (the Toolsmith's `create_shader` returns it).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct Report {
    pub ok: bool,
    pub diagnostics: Vec<ShaderDiag>,
    /// Parse + validate + compile + 64×64 render, milliseconds.
    pub ms: f64,
    pub pad: f32,
}

/// The shader cache and its bind group layout.
#[derive(Debug)]
pub struct Plugins {
    pub bgl: wgpu::BindGroupLayout,
    cache: HashMap<ContentHash, Result<Arc<Compiled>, Vec<ShaderDiag>>>,
}

impl Plugins {
    #[must_use]
    pub fn new(device: &wgpu::Device) -> Plugins {
        let tex = |binding| wgpu::BindGroupLayoutEntry {
            binding,
            visibility: wgpu::ShaderStages::FRAGMENT,
            ty: wgpu::BindingType::Texture {
                sample_type: wgpu::TextureSampleType::Float { filterable: true },
                view_dimension: wgpu::TextureViewDimension::D2,
                multisampled: false,
            },
            count: None,
        };
        let bgl = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("cue.plugin"),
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
                tex(1),
                tex(2),
                tex(3),
                tex(4),
                wgpu::BindGroupLayoutEntry {
                    binding: 5,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
            ],
        });
        Plugins { bgl, cache: HashMap::new() }
    }

    fn compile(&self, device: &wgpu::Device, c: &Checked) -> Compiled {
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("cue.plugin"),
            source: wgpu::ShaderSource::Wgsl(c.source.as_str().into()),
        });
        let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: None,
            bind_group_layouts: &[Some(&self.bgl)],
            immediate_size: 0,
        });
        let pipe = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("cue.plugin"),
            layout: Some(&pl),
            vertex: wgpu::VertexState {
                module: &module,
                entry_point: Some("cue_vs"),
                compilation_options: Default::default(),
                buffers: &[],
            },
            primitive: wgpu::PrimitiveState::default(),
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            fragment: Some(wgpu::FragmentState {
                module: &module,
                entry_point: Some("cue_fs"),
                compilation_options: Default::default(),
                targets: &[Some(wgpu::ColorTargetState {
                    format: wgpu::TextureFormat::Rgba16Float,
                    blend: None,
                    write_mask: wgpu::ColorWrites::ALL,
                })],
            }),
            multiview_mask: None,
            cache: None,
        });
        Compiled { pipe, pad: c.pad, own_amount: c.own_amount, uses_matte: c.uses_matte, uses_depth: c.uses_depth }
    }

    /// The compiled shader stored at `path` with content `hash`, compiled once.
    ///
    /// # Errors
    /// The file does not read or the shader does not validate.
    pub fn get(&mut self, device: &wgpu::Device, hash: &ContentHash, path: &str) -> Result<Arc<Compiled>, Vec<ShaderDiag>> {
        if let Some(r) = self.cache.get(hash) {
            return r.clone();
        }
        let r = std::fs::read_to_string(path)
            .map_err(|e| vec![ShaderDiag { line: 1, col: 1, message: format!("{path}: {e}") }])
            .and_then(|src| validate(&src))
            .map(|c| Arc::new(self.compile(device, &c)));
        self.cache.insert(hash.clone(), r.clone());
        r
    }

    /// Validate a shader source end to end: CPU validation, then a 64×64 GPU dry run on
    /// synthetic inputs that must return only finite pixels. The v1 bar is < 50 ms.
    #[must_use]
    pub fn dry_run(&self, device: &wgpu::Device, queue: &wgpu::Queue, src: &str) -> Report {
        let t0 = Instant::now();
        let checked = match validate(src) {
            Ok(c) => c,
            Err(d) => return Report { ok: false, diagnostics: d, ms: ms(t0.elapsed()), pad: 0.0 },
        };
        let scope = device.push_error_scope(wgpu::ErrorFilter::Validation);
        let compiled = self.compile(device, &checked);
        let n = 64u32;
        let mk = |format, usage| {
            device.create_texture(&wgpu::TextureDescriptor {
                label: None,
                size: wgpu::Extent3d { width: n, height: n, depth_or_array_layers: 1 },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format,
                usage,
                view_formats: &[],
            })
        };
        let input = mk(wgpu::TextureFormat::Rgba16Float, wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST);
        // a gradient with a hard edge: exercises filters, thresholds and the matte split
        let mut px = Vec::with_capacity((n * n * 8) as usize);
        for y in 0..n {
            for x in 0..n {
                let v = [x as f32 / 63.0, y as f32 / 63.0, if x > 31 { 1.0 } else { 0.1 }, 1.0];
                for c in v {
                    px.extend_from_slice(&half::f16::from_f32(c).to_le_bytes());
                }
            }
        }
        queue.write_texture(
            wgpu::TexelCopyTextureInfo { texture: &input, mip_level: 0, origin: wgpu::Origin3d::ZERO, aspect: wgpu::TextureAspect::All },
            &px,
            wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(n * 8), rows_per_image: Some(n) },
            wgpu::Extent3d { width: n, height: n, depth_or_array_layers: 1 },
        );
        let out = mk(wgpu::TextureFormat::Rgba16Float, wgpu::TextureUsages::RENDER_ATTACHMENT | wgpu::TextureUsages::COPY_SRC);
        let u = CueU {
            t: [1.25, 0.5, 0.6, 7.0],
            res: [n as f32, n as f32, 1.0, 1.0],
            footage: [1.0, 0.0, 1.0, 1.0],
            layer: [0.0, 0.0, 2.0, 0.0],
            rect: [0.0, 0.0, 1.0, 1.0],
            plate: [0.0, 0.0, 1.0, 0.0],
            params: [[0.5; 4]; 4],
        };
        let ub = device.create_buffer(&wgpu::BufferDescriptor {
            label: None,
            size: std::mem::size_of::<CueU>() as u64,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        queue.write_buffer(&ub, 0, bytemuck::bytes_of(&u));
        let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            ..Default::default()
        });
        let iv = input.create_view(&wgpu::TextureViewDescriptor::default());
        let bg = device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: None,
            layout: &self.bgl,
            entries: &[
                wgpu::BindGroupEntry { binding: 0, resource: ub.as_entire_binding() },
                wgpu::BindGroupEntry { binding: 1, resource: wgpu::BindingResource::TextureView(&iv) },
                wgpu::BindGroupEntry { binding: 2, resource: wgpu::BindingResource::TextureView(&iv) },
                wgpu::BindGroupEntry { binding: 3, resource: wgpu::BindingResource::TextureView(&iv) },
                wgpu::BindGroupEntry { binding: 4, resource: wgpu::BindingResource::TextureView(&iv) },
                wgpu::BindGroupEntry { binding: 5, resource: wgpu::BindingResource::Sampler(&sampler) },
            ],
        });
        let rb = device.create_buffer(&wgpu::BufferDescriptor {
            label: None,
            size: u64::from(n * n * 8),
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut enc = device.create_command_encoder(&wgpu::CommandEncoderDescriptor { label: Some("cue.plugin.dry") });
        {
            let ov = out.create_view(&wgpu::TextureViewDescriptor::default());
            let mut pass = enc.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: None,
                color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                    view: &ov,
                    depth_slice: None,
                    resolve_target: None,
                    ops: wgpu::Operations { load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT), store: wgpu::StoreOp::Store },
                })],
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            pass.set_pipeline(&compiled.pipe);
            pass.set_bind_group(0, &bg, &[]);
            pass.draw(0..3, 0..1);
        }
        enc.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo { texture: &out, mip_level: 0, origin: wgpu::Origin3d::ZERO, aspect: wgpu::TextureAspect::All },
            wgpu::TexelCopyBufferInfo {
                buffer: &rb,
                layout: wgpu::TexelCopyBufferLayout { offset: 0, bytes_per_row: Some(n * 8), rows_per_image: Some(n) },
            },
            wgpu::Extent3d { width: n, height: n, depth_or_array_layers: 1 },
        );
        let sub = queue.submit([enc.finish()]);
        let gpu_err = pollster::block_on(scope.pop());
        if let Some(e) = gpu_err {
            return Report {
                ok: false,
                diagnostics: vec![ShaderDiag { line: 1, col: 1, message: format!("GPU: {e}") }],
                ms: ms(t0.elapsed()),
                pad: checked.pad,
            };
        }
        rb.slice(..).map_async(wgpu::MapMode::Read, |_| {});
        let _ = device.poll(wgpu::PollType::Wait { submission_index: Some(sub), timeout: None });
        let finite = rb.slice(..).get_mapped_range().is_ok_and(|m| {
            m.as_chunks::<2>().0.iter().all(|c| half::f16::from_le_bytes(*c).to_f32().is_finite())
        });
        rb.unmap();
        let mut diagnostics = Vec::new();
        if !finite {
            diagnostics.push(ShaderDiag { line: 1, col: 1, message: "the dry run produced NaN or infinite pixels".into() });
        }
        Report { ok: finite, diagnostics, ms: ms(t0.elapsed()), pad: checked.pad }
    }
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1000.0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_good_shader_validates_and_a_bad_one_reports_its_own_line() {
        let ok = "// @pad 0.2\nfn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> {\n    return scene(uv) * 0.5;\n}\n";
        let c = validate(ok).unwrap();
        assert!((c.pad - 0.2).abs() < 1e-6);
        let bad = "fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> {\n    let a = 1.0;\n    return scene(uv) * b;\n}\n";
        let e = validate(bad).unwrap_err();
        assert_eq!(e[0].line, 3, "{e:?}");
        let wrong = "fn effect(uv: vec2<f32>) -> vec4<f32> { return vec4(0.0); }";
        assert!(validate(wrong).unwrap_err()[0].message.contains("effect"));
        let sneaky = "@group(0) @binding(9) var t: texture_2d<f32>;\nfn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> { return vec4(0.0); }";
        assert_eq!(validate(sneaky).unwrap_err()[0].line, 1);
    }

    #[test]
    fn every_core_shader_validates() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../library/shaders");
        let mut n = 0;
        for e in std::fs::read_dir(dir).unwrap() {
            let p = e.unwrap().path();
            let src = std::fs::read_to_string(&p).unwrap();
            validate(&src).unwrap_or_else(|d| panic!("{}: {d:?}", p.display()));
            n += 1;
        }
        assert!(n >= 16, "{n} core shaders");
    }
}
