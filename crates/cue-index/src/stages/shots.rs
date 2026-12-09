//! Stage 5 (02 §2): shot boundaries and motion on the half-resolution proxy.
//!
//! **Shots.** Twin-comparison detection (Zhang, Kankanhalli & Smoliar) on the luma histogram,
//! confirmed by the edge change ratio: a frame-to-frame histogram distance over the high
//! threshold is a cut; one over the low threshold opens a candidate gradual transition whose
//! distance to its start frame is accumulated, and the candidate becomes a dissolve when that
//! accumulated distance crosses the high threshold. Both thresholds adapt to the local median,
//! so handheld noise and lighting drift do not cut. Shots shorter than 0.4 s are merged.
//!
//! **Motion.** Classical block-matching flow (full search, sub-pixel parabolic refinement,
//! per-block confidence) at ~240 px height, deviating from the spec's learned RAFT-small-class
//! flow: deterministic, dependency-free, and accurate to ~0.1 px on textured footage, which is
//! what stage 6's edge-band warp and the camera model need. The camera is a robust similarity
//! fit (median translation, radial zoom); the residual is subject motion. The flow field is
//! kept on disk (`flow.f32`) for stage 6.

use std::io::Write as _;

use async_trait::async_trait;
use cue_contracts::index::StageId;
use cue_contracts::media::{CpuFrame, MediaInfo};
use cue_contracts::time::Fps;
use cue_contracts::traits::{IndexError, IndexStage, ProgressSink, StageContext};
use cue_media::ff;

use super::probe::PROXY;
use super::{check, store};
use crate::store::{MotionFrame, Shot, Store};
use crate::vision::{self, Flow, Plane};

pub const FLOW: &str = "flow.f32";
/// Analysis plane height (pixels): flow and cut detection run here.
pub const ANALYSIS_H: usize = 240;
pub const BLOCK: usize = 8;
pub const RADIUS: isize = 6;
/// Shots shorter than this merge into their neighbour.
pub const MIN_SHOT_S: f64 = 0.4;

fn media(e: ff::MediaError) -> IndexError {
    IndexError::Media(e.to_string())
}

/// The proxy's info and frame rate.
pub fn proxy_info(st: &Store) -> Result<(MediaInfo, Fps), IndexError> {
    let info: MediaInfo =
        st.meta_json("proxy_info")?.ok_or_else(|| IndexError::Storage("stage 1 has not run".into()))?;
    let rate = f64::from(info.fps_num) / f64::from(info.fps_den.max(1));
    let fps = Fps::from_f64(rate).ok_or_else(|| IndexError::Media(format!("frame rate {rate:.3}")))?;
    Ok((info, fps))
}

/// The number of frames of the proxy.
#[must_use]
pub fn frame_count(info: &MediaInfo, fps: Fps) -> usize {
    (info.duration.as_secs_f64() * fps.as_f64()).round().max(1.0) as usize
}

/// Decode every proxy frame in order.
pub fn for_each_frame(
    st: &Store,
    progress: &dyn ProgressSink,
    mut f: impl FnMut(usize, &CpuFrame) -> Result<(), IndexError>,
) -> Result<(), IndexError> {
    let (info, fps) = proxy_info(st)?;
    let n = frame_count(&info, fps);
    let mut reader = ff::VideoReader::open(&st.file(PROXY)).map_err(media)?;
    for i in 0..n {
        let fr = reader.frame_at(fps.frame_start(i as i64)).map_err(media)?;
        f(i, &fr)?;
        if i % 30 == 29 {
            check(progress)?;
        }
    }
    Ok(())
}

/// The analysis plane of a proxy frame: luma box-downsampled to about [`ANALYSIS_H`] rows.
#[must_use]
pub fn analysis_plane(f: &CpuFrame) -> Plane {
    let l = vision::luma(f);
    let k = (l.h / ANALYSIS_H).max(1);
    if k > 1 { l.down(k) } else { l }
}

/// The stored flow field of every frame (frame 0 and cuts have zero confidence).
#[derive(Debug, Clone, PartialEq)]
pub struct FlowField {
    pub fields: Vec<Flow>,
}

impl FlowField {
    fn header(f: &Flow, frames: usize) -> [u32; 6] {
        [f.bw as u32, f.bh as u32, f.block as u32, f.w as u32, f.h as u32, frames as u32]
    }

    /// Serialise: six u32 (bw, bh, block, w, h, frames), then per frame per block dx, dy, conf.
    #[must_use]
    pub fn to_bytes(&self) -> Vec<u8> {
        let mut out = Vec::new();
        let Some(first) = self.fields.first() else { return out };
        for v in Self::header(first, self.fields.len()) {
            out.extend_from_slice(&v.to_le_bytes());
        }
        for f in &self.fields {
            for (v, c) in f.v.iter().zip(&f.conf) {
                for x in [v[0], v[1], *c] {
                    out.extend_from_slice(&x.to_le_bytes());
                }
            }
        }
        out
    }

    pub fn from_bytes(b: &[u8]) -> Result<FlowField, IndexError> {
        let bad = || IndexError::Storage("flow.f32 is truncated".into());
        let u = |i: usize| -> Result<usize, IndexError> {
            let s = b.get(i * 4..i * 4 + 4).ok_or_else(bad)?;
            Ok(u32::from_le_bytes([s[0], s[1], s[2], s[3]]) as usize)
        };
        let (bw, bh, block, w, h, frames) = (u(0)?, u(1)?, u(2)?, u(3)?, u(4)?, u(5)?);
        let per = bw * bh * 3;
        if b.len() != 24 + frames * per * 4 {
            return Err(bad());
        }
        let vals = crate::store::bytes_f32(&b[24..]);
        let fields = vals
            .chunks_exact(per)
            .map(|c| Flow {
                bw,
                bh,
                block,
                w,
                h,
                v: c.as_chunks::<3>().0.iter().map(|t| [t[0], t[1]]).collect(),
                conf: c.as_chunks::<3>().0.iter().map(|t| t[2]).collect(),
            })
            .collect();
        Ok(FlowField { fields })
    }

    pub fn load(st: &Store) -> Result<FlowField, IndexError> {
        let b = std::fs::read(st.file(FLOW)).map_err(|e| IndexError::Storage(e.to_string()))?;
        FlowField::from_bytes(&b)
    }
}

/// Twin-comparison shot boundaries from per-frame histogram distances `d[i]` (frame i−1 → i)
/// and histograms (for the accumulated gradual distance) and edge change ratios.
#[must_use]
pub fn boundaries(hists: &[[f32; 64]], ecr: &[f32], fps: f64) -> Vec<usize> {
    let n = hists.len();
    let d: Vec<f32> =
        (0..n).map(|i| if i == 0 { 0.0 } else { vision::hist_distance(&hists[i - 1], &hists[i]) }).collect();
    let local = |i: usize| -> f32 {
        // causal: a gradual transition's own frames never raise its threshold
        let mut w: Vec<f32> = d[i.saturating_sub(15).max(1)..i].to_vec();
        if w.is_empty() {
            return 0.0;
        }
        w.sort_by(f32::total_cmp);
        w[w.len() / 2]
    };
    let mut cuts = vec![0usize];
    let mut i = 1;
    while i < n {
        let m = local(i);
        let tb = (0.35f32).max(6.0 * m);
        let ts = (0.04f32).max(3.0 * m);
        if d[i] > tb || (d[i] > 0.5 * tb && ecr[i] > 0.7) {
            cuts.push(i);
            i += 1;
            continue;
        }
        if d[i] > ts {
            // candidate gradual transition: accumulate against its start
            let s = i - 1;
            let mut j = i;
            let mut found = None;
            while j < n && d[j] > 0.5 * ts && j - s < (2.0 * fps) as usize {
                if vision::hist_distance(&hists[s], &hists[j]) > tb {
                    found = Some(j);
                }
                j += 1;
            }
            if let Some(e) = found {
                cuts.push((s + e).div_ceil(2));
                i = j;
                continue;
            }
        }
        i += 1;
    }
    // merge shots shorter than MIN_SHOT_S into the previous one
    let min = (MIN_SHOT_S * fps).round() as usize;
    let mut out: Vec<usize> = Vec::new();
    for c in cuts {
        if out.last().is_none_or(|p| c - p >= min) {
            out.push(c);
        }
    }
    if out.len() > 1 && n - out[out.len() - 1] < min {
        out.pop();
    }
    out
}

#[derive(Debug, Default)]
pub struct ShotsMotion;

#[async_trait]
impl IndexStage for ShotsMotion {
    fn id(&self) -> StageId {
        StageId::ShotsMotion
    }

    fn models(&self) -> &[&'static str] {
        &[]
    }

    fn is_done(&self, ctx: &StageContext) -> bool {
        Store::open(&ctx.index_dir).is_ok_and(|s| s.is_done(StageId::ShotsMotion))
    }

    async fn run(&self, ctx: &StageContext, progress: &dyn ProgressSink) -> Result<(), IndexError> {
        let mut st = store(ctx)?;
        let (info, fps) = proxy_info(&st)?;
        let n = frame_count(&info, fps);
        let rate = fps.as_f64();
        let mut hists = Vec::with_capacity(n);
        let mut ecr = Vec::with_capacity(n);
        let mut flows: Vec<Flow> = Vec::with_capacity(n);
        let mut stats: Vec<(f32, f32)> = Vec::with_capacity(n);
        let mut prev: Option<(Plane, Vec<bool>)> = None;
        for_each_frame(&st, progress, |i, f| {
            let p = analysis_plane(f);
            let e = vision::edges(&p, 0.25);
            let h = vision::histogram(&p);
            let density = e.iter().filter(|v| **v).count() as f32 / e.len().max(1) as f32;
            stats.push((density, vision::entropy(&h)));
            match &prev {
                Some((pp, pe)) => {
                    ecr.push(vision::edge_change(pe, &e, p.w, p.h));
                    flows.push(vision::block_flow(pp, &p, BLOCK, RADIUS));
                }
                None => {
                    ecr.push(0.0);
                    let mut z = vision::block_flow(&p, &p, BLOCK, 0);
                    z.conf.iter_mut().for_each(|c| *c = 0.0);
                    flows.push(z);
                }
            }
            hists.push(h);
            prev = Some((p, e));
            progress.progress(StageId::ShotsMotion, 90.0 * (i + 1) as f64 / n as f64);
            Ok(())
        })?;
        let cuts = boundaries(&hists, &ecr, rate);
        // no motion across a cut
        for c in &cuts {
            if let Some(f) = flows.get_mut(*c) {
                f.v.iter_mut().for_each(|v| *v = [0.0, 0.0]);
                f.conf.iter_mut().for_each(|c| *c = 0.0);
            }
        }
        let motion: Vec<MotionFrame> = flows
            .iter()
            .zip(&stats)
            .map(|(f, (density, entropy))| {
                let cam = f.camera(None);
                let res = f.residual(cam);
                let (mut s, mut wsum) = (0.0f32, 0.0f32);
                for (r, c) in res.iter().zip(&f.conf) {
                    s += r * c;
                    wsum += c;
                }
                let mag = if wsum > 0.0 { s / wsum } else { 0.0 };
                MotionFrame {
                    cam_dx: cam.0 / f.w as f32 * rate as f32,
                    cam_dy: cam.1 / f.h as f32 * rate as f32,
                    mag: mag / f.h as f32 * rate as f32,
                    edges: *density,
                    entropy: *entropy,
                }
            })
            .collect();
        let zooms: Vec<f32> = flows.iter().map(|f| f.camera(None).2 * rate as f32).collect();
        let mut shots = Vec::with_capacity(cuts.len());
        for (k, s) in cuts.iter().enumerate() {
            let e = cuts.get(k + 1).copied().unwrap_or(n);
            // the first frame of a shot has no motion
            let span = (s + 1).min(e)..e;
            let len = span.len().max(1) as f64;
            let mean = |g: &dyn Fn(usize) -> f64| span.clone().map(g).sum::<f64>() / len;
            let busy = mean(&|i| {
                let m = motion[i];
                0.6 * (f64::from(m.edges) / 0.15).min(1.0) + 0.4 * f64::from(m.entropy)
            });
            shots.push(Shot {
                idx: k as u32,
                start: *s as f64 / rate,
                end: e as f64 / rate,
                cam_dx: mean(&|i| f64::from(motion[i].cam_dx)),
                cam_dy: mean(&|i| f64::from(motion[i].cam_dy)),
                cam_zoom: mean(&|i| f64::from(zooms[i])),
                subject_motion: mean(&|i| f64::from(motion[i].mag)),
                bg_busy: busy,
            });
        }
        check(progress)?;
        let field = FlowField { fields: flows };
        let tmp = st.file("flow.part");
        {
            let mut fh = std::fs::File::create(&tmp).map_err(|e| IndexError::Storage(e.to_string()))?;
            fh.write_all(&field.to_bytes()).map_err(|e| IndexError::Storage(e.to_string()))?;
            fh.sync_all().map_err(|e| IndexError::Storage(e.to_string()))?;
        }
        std::fs::rename(&tmp, st.file(FLOW)).map_err(|e| IndexError::Storage(e.to_string()))?;
        progress.progress(StageId::ShotsMotion, 97.0);
        st.commit_stage(StageId::ShotsMotion, |tx| Store::put_shots(tx, &shots, &motion))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn twin_comparison_finds_a_cut_and_a_dissolve() {
        let flat = |v: usize| {
            let mut h = [0.0f32; 64];
            h[v] = 1.0;
            h
        };
        let mix = |a: usize, b: usize, t: f32| {
            let mut h = [0.0f32; 64];
            h[a] = 1.0 - t;
            h[b] += t;
            h
        };
        let mut hists = Vec::new();
        hists.extend(std::iter::repeat_n(flat(10), 40));
        hists.extend(std::iter::repeat_n(flat(50), 40)); // cut at 40
        for k in 0..15 {
            hists.push(mix(50, 30, (k + 1) as f32 / 15.0)); // dissolve 80..95
        }
        hists.extend(std::iter::repeat_n(flat(30), 40));
        let ecr = vec![0.0; hists.len()];
        let b = boundaries(&hists, &ecr, 30.0);
        assert_eq!(b[0], 0);
        assert_eq!(b[1], 40, "{b:?}");
        assert_eq!(b.len(), 3, "{b:?}");
        assert!((80..=95).contains(&b[2]), "{b:?}");
    }
}
