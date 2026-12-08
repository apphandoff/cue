//! The matte at composite time (01 §15): guided-filter upsampling of the index's half-resolution
//! matte against the full-resolution frame, spill decontamination in the edge band and a 1 px
//! linear-light feather. Recorded as three compute passes into the frame's conversion encoder,
//! right after the footage input transform; the result is one full-resolution RGBA16F texture
//! (decontaminated straight colour + refined alpha) that the subject card samples directly.

use crate::gpu::{BufKey, BufLease, Gpu, GpuPool, Lease, PoolKey};

/// Guided-filter window radius in matte (half-resolution) texels: 9×9 low texels ≈ 18×18 px.
pub const RADIUS: i32 = 4;
/// Guided-filter regulariser for a [0, 1] linear guide: edges with a contrast step well above
/// √ε = 0.01 follow the guide; where the matte is flat (interior, exterior) cov(I, p) = 0, so
/// guide noise never reaches alpha (temporal stability).
pub const EPS: f32 = 1e-4;

fn view(binding: u32, v: &wgpu::TextureView) -> wgpu::BindGroupEntry<'_> {
    wgpu::BindGroupEntry { binding, resource: wgpu::BindingResource::TextureView(v) }
}

/// Pipelines and layouts of the three passes.
#[derive(Debug)]
pub struct MatteRefine {
    stats_bgl: wgpu::BindGroupLayout,
    mean_bgl: wgpu::BindGroupLayout,
    apply_bgl: wgpu::BindGroupLayout,
    stats: wgpu::ComputePipeline,
    mean: wgpu::ComputePipeline,
    apply: wgpu::ComputePipeline,
}

fn uniform(binding: u32) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::COMPUTE,
        ty: wgpu::BindingType::Buffer {
            ty: wgpu::BufferBindingType::Uniform,
            has_dynamic_offset: false,
            min_binding_size: None,
        },
        count: None,
    }
}

fn tex(binding: u32, filterable: bool) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::COMPUTE,
        ty: wgpu::BindingType::Texture {
            sample_type: wgpu::TextureSampleType::Float { filterable },
            view_dimension: wgpu::TextureViewDimension::D2,
            multisampled: false,
        },
        count: None,
    }
}

fn store(binding: u32, format: wgpu::TextureFormat) -> wgpu::BindGroupLayoutEntry {
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::COMPUTE,
        ty: wgpu::BindingType::StorageTexture {
            access: wgpu::StorageTextureAccess::WriteOnly,
            format,
            view_dimension: wgpu::TextureViewDimension::D2,
        },
        count: None,
    }
}

const AB: wgpu::TextureFormat = wgpu::TextureFormat::Rgba32Float;
const BG: wgpu::TextureFormat = wgpu::TextureFormat::Rgba16Float;
const OUT: wgpu::TextureFormat = wgpu::TextureFormat::Rgba16Float;

impl MatteRefine {
    #[must_use]
    pub fn new(device: &wgpu::Device) -> MatteRefine {
        let layout = |label, entries: &[wgpu::BindGroupLayoutEntry]| {
            device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor { label: Some(label), entries })
        };
        let stats_bgl = layout(
            "matte.stats",
            &[
                uniform(0),
                tex(1, true),
                wgpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: wgpu::ShaderStages::COMPUTE,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
                tex(3, false),
                store(4, AB),
                store(5, BG),
                store(11, BG),
            ],
        );
        let mean_bgl = layout("matte.mean", &[uniform(0), tex(6, false), store(7, AB)]);
        let apply_bgl = layout(
            "matte.apply",
            &[uniform(0), tex(1, false), tex(8, false), tex(9, false), store(10, OUT), tex(12, false)],
        );
        let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("matte"),
            source: wgpu::ShaderSource::Wgsl(include_str!("shaders/matte.wgsl").into()),
        });
        let pipe = |bgl: &wgpu::BindGroupLayout, entry: &str| {
            let pl = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: None,
                bind_group_layouts: &[Some(bgl)],
                immediate_size: 0,
            });
            device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
                label: Some(entry),
                layout: Some(&pl),
                module: &module,
                entry_point: Some(entry),
                compilation_options: wgpu::PipelineCompilationOptions::default(),
                cache: None,
            })
        };
        let stats = pipe(&stats_bgl, "stats");
        let mean = pipe(&mean_bgl, "mean");
        let apply = pipe(&apply_bgl, "apply");
        MatteRefine { stats_bgl, mean_bgl, apply_bgl, stats, mean, apply }
    }

    /// Record the refinement of the matte `temps[matte]` (low resolution, R8) against the footage
    /// `temps[footage]` (full resolution, linear) into `enc`. The output texture is pushed onto
    /// `temps` (its index is returned); the intermediates are pushed too, so they return to the
    /// pool with the frame's other leases.
    #[allow(clippy::too_many_arguments)]
    pub fn record(
        &self,
        gpu: &Gpu,
        pool: &mut GpuPool,
        enc: &mut wgpu::CommandEncoder,
        sampler: &wgpu::Sampler,
        temps: &mut Vec<(Lease, u32, u32)>,
        footage: usize,
        matte: usize,
        bufs: &mut Vec<BufLease>,
    ) -> Option<usize> {
        let (fw, fh) = temps.get(footage).map(|t| (t.1, t.2))?;
        let (lw, lh) = temps.get(matte).map(|t| (t.1, t.2))?;
        let lease = |pool: &mut GpuPool, format, w, h| {
            pool.lease(
                &gpu.device,
                PoolKey {
                    format,
                    w,
                    h,
                    usage: wgpu::TextureUsages::TEXTURE_BINDING
                        | wgpu::TextureUsages::STORAGE_BINDING
                        | wgpu::TextureUsages::COPY_SRC,
                    mips: 1,
                    depth: 1,
                },
            )
        };
        let ab = lease(pool, AB, lw, lh);
        let bg = lease(pool, BG, lw, lh);
        let fgl = lease(pool, BG, lw, lh);
        let ab2 = lease(pool, AB, lw, lh);
        let out = lease(pool, OUT, fw, fh);
        let ub = pool
            .lease_buffer(&gpu.device, BufKey::new(256, wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST));
        let mut params = [0u8; 32];
        for (i, v) in [lw, lh, fw, fh].into_iter().enumerate() {
            params[i * 4..i * 4 + 4].copy_from_slice(&v.to_le_bytes());
        }
        params[16..20].copy_from_slice(&RADIUS.to_le_bytes());
        params[20..24].copy_from_slice(&EPS.to_le_bytes());
        gpu.queue.write_buffer(&ub.buffer, 0, &params);
        let ubind = wgpu::BindingResource::Buffer(wgpu::BufferBinding {
            buffer: &ub.buffer,
            offset: 0,
            size: wgpu::BufferSize::new(32),
        });
        {
            let fv = &temps[footage].0.view;
            let mv = &temps[matte].0.view;
            let group = |layout, entries: &[wgpu::BindGroupEntry]| {
                gpu.device.create_bind_group(&wgpu::BindGroupDescriptor { label: None, layout, entries })
            };
            let g_stats = group(
                &self.stats_bgl,
                &[
                    wgpu::BindGroupEntry { binding: 0, resource: ubind.clone() },
                    view(1, fv),
                    wgpu::BindGroupEntry { binding: 2, resource: wgpu::BindingResource::Sampler(sampler) },
                    view(3, mv),
                    view(4, &ab.view),
                    view(5, &bg.view),
                    view(11, &fgl.view),
                ],
            );
            let g_mean = group(
                &self.mean_bgl,
                &[wgpu::BindGroupEntry { binding: 0, resource: ubind.clone() }, view(6, &ab.view), view(7, &ab2.view)],
            );
            let g_apply = group(
                &self.apply_bgl,
                &[
                    wgpu::BindGroupEntry { binding: 0, resource: ubind },
                    view(1, fv),
                    view(8, &ab2.view),
                    view(9, &bg.view),
                    view(10, &out.view),
                    view(12, &fgl.view),
                ],
            );
            let mut cp = enc
                .begin_compute_pass(&wgpu::ComputePassDescriptor { label: Some("cue.matte"), timestamp_writes: None });
            cp.set_pipeline(&self.stats);
            cp.set_bind_group(0, &g_stats, &[]);
            cp.dispatch_workgroups(lw.div_ceil(8), lh.div_ceil(8), 1);
            cp.set_pipeline(&self.mean);
            cp.set_bind_group(0, &g_mean, &[]);
            cp.dispatch_workgroups(lw.div_ceil(8), lh.div_ceil(8), 1);
            cp.set_pipeline(&self.apply);
            cp.set_bind_group(0, &g_apply, &[]);
            cp.dispatch_workgroups(fw.div_ceil(8), fh.div_ceil(8), 1);
        }
        bufs.push(ub);
        temps.push((ab, lw, lh));
        temps.push((bg, lw, lh));
        temps.push((fgl, lw, lh));
        temps.push((ab2, lw, lh));
        temps.push((out, fw, fh));
        Some(temps.len() - 1)
    }
}
