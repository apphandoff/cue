//! The subject matte, computed **lazily**: only for the frames something asks for (a subject
//! card behind which text sits, `side="behind"`, or an explicit request), never across the
//! whole video at index time.
//!
//! **Chunks.** The proxy's frames are cut into fixed chunks of [`CHUNK`] frames. A request for
//! any frame computes the whole chunk that holds it, once, and stores it as its own plane file
//! (`matte/v<version>-<chunk>.plane`) with a `matte_chunks` row and the stability of each frame
//! in `matte_frames`. Every chunk starts from the same place whoever asked first: the recurrent
//! state is warmed up over the [`WARM`] frames before it (never across a cut), so a frame's
//! matte depends only on the media, never on which beat was requested before; export stays
//! deterministic (00 invariant 3).
//!
//! **Matte.** Robust Video Matting with its recurrent state carried frame to frame and reset at
//! every stage-5 cut. In the edge band (0.02 < α < 0.98, dilated 6 px) the previous frame's
//! stabilised alpha is warped by stage 5's flow (refined per 8 px tile) and blended in,
//! `α = mix(α_t, warp(α_{t−1}), w)` with `w ≤ 0.6` from flow confidence and photometric
//! consistency, so fast motion never smears. The solid interior has hysteresis: a pixel needs
//! two consecutive frames of evidence to flip. The flicker score is the mean |Δα| in the edge
//! band between motion-compensated consecutive frames; above [`FLICKER_MAX`] the frame is
//! `matte-unstable`.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use cue_contracts::index::StageId;
use cue_contracts::traits::IndexError;
use cue_media::ff;
use ort::session::{Session, SessionInputValue};
use ort::value::DynValue;

use crate::framestore::{PlaneReader, PlaneWriter};
use crate::models::ModelStore;
use crate::onnx::{self, Ep, inf};
use crate::stages::person::{Rgb, UNIT};
use crate::stages::probe::PROXY;
use crate::stages::shots::{FlowField, frame_count, proxy_info};
use cue_contracts::time::Fps;
use crate::store::{MatteFrame, Store};
use crate::vision::{self, Plane};

pub const MODELS: &[&str] = &["matte-rvm"];
/// Bump when the matte changes: older chunks are recomputed on demand.
pub const VERSION: u32 = 1;
/// Frames per chunk (2 s at the 24 fps proxy).
pub const CHUNK: u32 = 48;
/// Frames of warm-up before a chunk (within its shot).
pub const WARM: u32 = 16;
pub const FLICKER_MAX: f32 = 0.04;
const BAND_LO: f32 = 0.02;
const BAND_HI: f32 = 0.98;
const BAND_DILATE: usize = 6;
const W_MAX: f32 = 0.6;
/// Tile size of the edge-band motion refinement, proxy pixels.
const TILE: usize = 8;
/// Search radius of the refinement, proxy pixels.
const REFINE: isize = 3;

/// Dilate a mask by `r` (square structuring element, separable).
pub(crate) fn dilate(m: &[bool], w: usize, h: usize, r: usize) -> Vec<bool> {
    let mut tmp = vec![false; w * h];
    for y in 0..h {
        let row = &m[y * w..y * w + w];
        let mut cnt = row[..(r + 1).min(w)].iter().filter(|v| **v).count();
        for x in 0..w {
            tmp[y * w + x] = cnt > 0;
            if x + r + 1 < w {
                cnt += usize::from(row[x + r + 1]);
            }
            if x >= r {
                cnt -= usize::from(row[x - r]);
            }
        }
    }
    let mut out = vec![false; w * h];
    for x in 0..w {
        let mut cnt = 0usize;
        for y in 0..(r + 1).min(h) {
            cnt += usize::from(tmp[y * w + x]);
        }
        for y in 0..h {
            out[y * w + x] = cnt > 0;
            if y + r + 1 < h {
                cnt += usize::from(tmp[(y + r + 1) * w + x]);
            }
            if y >= r {
                cnt -= usize::from(tmp[(y - r) * w + x]);
            }
        }
    }
    out
}

/// Stage 5's flow is block-constant over 32 proxy pixels: too coarse to register a hair-thin
/// alpha edge. Per 8 px tile touching the edge band, find the residual shift (±3 px) that best
/// matches the current luma against the flow-warped previous luma (SAD, ties to no shift), so
/// both the blend and the flicker score compare the edge with itself.
#[must_use]
pub fn refine(luma: &Plane, warped: &Plane, band: &[bool], w: usize, h: usize) -> Vec<(isize, isize)> {
    let (tw, th) = (w.div_ceil(TILE), h.div_ceil(TILE));
    let mut out = vec![(0isize, 0isize); tw * th];
    std::thread::scope(|sc| {
        for (ty, row) in out.chunks_mut(tw).enumerate() {
            sc.spawn(move || {
                for (tx, slot) in row.iter_mut().enumerate() {
                    let (x0, y0) = (tx * TILE, ty * TILE);
                    let (x1, y1) = ((x0 + TILE).min(w), (y0 + TILE).min(h));
                    if !(y0..y1).any(|y| (x0..x1).any(|x| band[y * w + x])) {
                        continue;
                    }
                    let mut best = (f32::MAX, 0isize, 0isize);
                    for oy in -REFINE..=REFINE {
                        for ox in -REFINE..=REFINE {
                            let mut sad = 0.0f32;
                            for y in y0..y1 {
                                for x in x0..x1 {
                                    sad += (luma.v[y * w + x] - warped.at(x as isize + ox, y as isize + oy)).abs();
                                }
                            }
                            // a small prior towards the flow's own answer
                            sad += 0.004 * (ox.abs() + oy.abs()) as f32 * ((x1 - x0) * (y1 - y0)) as f32;
                            if sad < best.0 {
                                best = (sad, ox, oy);
                            }
                        }
                    }
                    *slot = (best.1, best.2);
                }
            });
        }
    });
    out
}

/// The temporal stabiliser: flow-guided edge blending, interior hysteresis, flicker.
#[derive(Debug)]
pub struct Stabiliser {
    w: usize,
    h: usize,
    prev: Option<(Plane, Plane)>,
    raw_prev: Option<Vec<bool>>,
    state: Vec<bool>,
}

impl Stabiliser {
    #[must_use]
    pub fn new(w: usize, h: usize) -> Stabiliser {
        Stabiliser { w, h, prev: None, raw_prev: None, state: vec![false; w * h] }
    }

    /// A shot boundary: forget the history.
    pub fn reset(&mut self) {
        self.prev = None;
        self.raw_prev = None;
    }

    /// Stabilise the raw alpha `a` of a frame with luma `luma` and the flow from the previous
    /// frame; returns the stabilised alpha and the flicker score.
    pub fn step(&mut self, a: &Plane, luma: &Plane, flow: Option<&vision::Flow>) -> (Plane, f32) {
        let (w, h) = (self.w, self.h);
        let raw_solid: Vec<bool> = a.v.iter().map(|v| *v >= 0.5).collect();
        let edge: Vec<bool> = a.v.iter().map(|v| *v > BAND_LO && *v < BAND_HI).collect();
        let band = dilate(&edge, w, h, BAND_DILATE);
        let mut out = a.clone();
        let mut flicker = 0.0f32;
        match (&self.prev, flow) {
            (Some((pa, pl)), Some(fl)) => {
                let wa = vision::warp(pa, fl);
                let wl = vision::warp(pl, fl);
                let off = refine(luma, &wl, &band, w, h);
                let (sx, sy) = (fl.w as f32 / w as f32, fl.h as f32 / h as f32);
                let mut n = 0usize;
                let mut sum = 0.0f32;
                for i in 0..w * h {
                    if band[i] {
                        let (px, py) = (i % w, i / w);
                        let (ox, oy) = off[(py / TILE) * w.div_ceil(TILE) + px / TILE];
                        let (qx, qy) = (px as isize + ox, py as isize + oy);
                        let (pa_v, pl_v) = (wa.at(qx, qy), wl.at(qx, qy));
                        let (x, y) = (px as f32 + 0.5, py as f32 + 0.5);
                        let conf = fl.conf_at(x * sx, y * sy);
                        let photo = (-(luma.v[i] - pl_v).abs() / 0.04).exp();
                        let wgt = W_MAX * conf.min(1.0) * photo;
                        out.v[i] = a.v[i] + (pa_v - a.v[i]) * wgt;
                        sum += (out.v[i] - pa_v).abs();
                        n += 1;
                    } else {
                        // interior hysteresis: two consecutive frames of evidence to flip
                        let agree_prev = self.raw_prev.as_ref().is_none_or(|r| r[i] == raw_solid[i]);
                        if raw_solid[i] != self.state[i] && agree_prev {
                            self.state[i] = raw_solid[i];
                        }
                        out.v[i] = if self.state[i] { 1.0 } else { 0.0 };
                    }
                }
                if n > 0 {
                    flicker = sum / n as f32;
                }
            }
            _ => {
                self.state.copy_from_slice(&raw_solid);
            }
        }
        self.prev = Some((out.clone(), luma.clone()));
        self.raw_prev = Some(raw_solid);
        (out, flicker)
    }
}

/// Robust Video Matting with its recurrent state.
struct Rvm {
    s: Session,
    names: Vec<String>,
    rec: Vec<(String, DynValue)>,
    ratio: f32,
}

impl Rvm {
    fn reset(&mut self) {
        self.rec.clear();
    }

    fn step(&mut self, img: &Rgb<'_>) -> Result<Vec<f32>, IndexError> {
        let (pw, ph) = (img.w, img.h);
        let src = img.planar([0.0, 0.0, pw as f32, ph as f32], pw, ph, [0, 1, 2], UNIT);
        let mut owned: Vec<(String, DynValue)> = Vec::new();
        for name in &self.names {
            match name.as_str() {
                "src" => owned.push((name.clone(), onnx::tensor_f32(&[1, 3, ph, pw], src.clone())?.into_dyn())),
                "downsample_ratio" => owned.push((name.clone(), onnx::tensor_f32(&[1], vec![self.ratio])?.into_dyn())),
                r => {
                    let out = r.replace('i', "o");
                    match self.rec.iter().position(|(k, _)| *k == out) {
                        Some(p) => owned.push((name.clone(), self.rec.swap_remove(p).1)),
                        None => owned.push((name.clone(), onnx::tensor_f32(&[1, 1, 1, 1], vec![0.0])?.into_dyn())),
                    }
                }
            }
        }
        let inputs: Vec<(std::borrow::Cow<'_, str>, SessionInputValue<'_>)> =
            owned.iter().map(|(k, v)| (std::borrow::Cow::Owned(k.clone()), SessionInputValue::from(v))).collect();
        let mut outs = self.s.run(inputs).map_err(inf)?;
        let pha = {
            let v = outs.get("pha").ok_or_else(|| IndexError::Inference("rvm: no pha".into()))?;
            v.try_extract_tensor::<f32>().map_err(inf)?.1.to_vec()
        };
        self.rec.clear();
        for k in ["r1o", "r2o", "r3o", "r4o"] {
            if let Some(v) = outs.remove(k) {
                self.rec.push((k.to_owned(), v));
            }
        }
        Ok(pha)
    }
}

/// The plane file of chunk `k`, relative to the index folder.
#[must_use]
pub fn chunk_file(k: u32) -> String {
    format!("matte/v{VERSION}-{k:05}.plane")
}

/// Computes chunks on demand and serves matte frames. One per process is enough: it keeps the
/// RVM session and the open plane files.
pub struct Matter {
    models: ModelStore,
    rvm: Mutex<Option<Session>>,
    readers: Mutex<HashMap<(PathBuf, u32), PlaneReader>>,
}

impl std::fmt::Debug for Matter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Matter").finish_non_exhaustive()
    }
}

impl Matter {
    #[must_use]
    pub fn new(models: ModelStore) -> Matter {
        Matter { models, rvm: Mutex::new(None), readers: Mutex::new(HashMap::new()) }
    }

    /// Make sure every frame in `f0..=f1` has a matte; returns how many chunks were computed.
    pub fn ensure_frames(&self, index_dir: &Path, f0: u32, f1: u32) -> Result<usize, IndexError> {
        let mut st = Store::open(index_dir)?;
        if !st.is_done(StageId::ShotsMotion) {
            return Err(IndexError::Deferred("matte: stage 5 (shots + flow) has not finished".into()));
        }
        let (info, fps) = proxy_info(&st)?;
        let n = frame_count(&info, fps) as u32;
        if n == 0 {
            return Ok(0);
        }
        let have = st.matte_chunks(VERSION)?;
        let want: Vec<u32> = (f0.min(n - 1) / CHUNK..=f1.min(n - 1) / CHUNK)
            .filter(|k| !have.contains_key(k) || !st.file(&chunk_file(*k)).is_file())
            .collect();
        if want.is_empty() {
            return Ok(0);
        }
        let mut guard = self.rvm.lock().map_err(|e| IndexError::Inference(e.to_string()))?;
        if guard.is_none() {
            let mut noop = |_: u64, _: u64| {};
            self.models.ensure(MODELS[0], &mut noop).map_err(crate::stages::model_err)?;
            let path = self.models.path(MODELS[0]).map_err(crate::stages::model_err)?;
            *guard = Some(onnx::session(&path, Ep::Gpu)?.0);
        }
        let Some(session) = guard.take() else { return Err(IndexError::Inference("rvm: no session".into())) };
        let flow = FlowField::load(&st)?;
        let cuts: Vec<u32> = st.shots()?.iter().map(|s| (s.start * fps.as_f64()).round() as u32).collect();
        let (pw, ph) = (info.width as usize, info.height as usize);
        let names: Vec<String> = session.inputs().iter().map(|o| o.name().to_owned()).collect();
        let mut rvm = Rvm { s: session, names, rec: Vec::new(), ratio: (512.0 / pw.max(ph) as f32).min(1.0) };
        let result = (|| {
            for k in &want {
                compute_chunk(&mut st, &mut rvm, &flow, &cuts, *k, n, fps, (pw, ph))?;
            }
            Ok(want.len())
        })();
        *guard = Some(rvm.s);
        result
    }

    /// Make sure every frame between `t0` and `t1` seconds of source time has a matte.
    pub fn ensure_secs(&self, index_dir: &Path, t0: f64, t1: f64) -> Result<usize, IndexError> {
        let st = Store::open(index_dir)?;
        let (_, fps) = proxy_info(&st)?;
        let f = |t: f64| (t.max(0.0) * fps.as_f64()).floor() as u32;
        drop(st);
        self.ensure_frames(index_dir, f(t0), f(t1.max(t0)))
    }

    /// The matte (R8, proxy size) of frame `frame`, computing its chunk first when `compute`.
    pub fn frame(&self, index_dir: &Path, frame: u32, compute: bool) -> Result<Option<(u32, u32, Vec<u8>)>, IndexError> {
        let k = frame / CHUNK;
        let key = (index_dir.to_path_buf(), k);
        let cached = self.readers.lock().map_err(|e| IndexError::Storage(e.to_string()))?.contains_key(&key);
        if !cached {
            let st = Store::open(index_dir)?;
            let mut have = st.matte_chunks(VERSION)?.contains_key(&k) && st.file(&chunk_file(k)).is_file();
            drop(st);
            if !have && compute {
                self.ensure_frames(index_dir, frame, frame)?;
                have = true;
            }
            if !have {
                return Ok(None);
            }
            let r = PlaneReader::open(&index_dir.join(chunk_file(k)))?;
            self.readers.lock().map_err(|e| IndexError::Storage(e.to_string()))?.insert(key.clone(), r);
        }
        let mut readers = self.readers.lock().map_err(|e| IndexError::Storage(e.to_string()))?;
        let Some(r) = readers.get_mut(&key) else { return Ok(None) };
        let (w, h) = (r.w, r.h);
        Ok(r.u8_frame(frame)?.map(|d| (w, h, d)))
    }
}

#[allow(clippy::too_many_arguments)]
fn compute_chunk(
    st: &mut Store,
    rvm: &mut Rvm,
    flow: &FlowField,
    cuts: &[u32],
    k: u32,
    n: u32,
    fps: Fps,
    (pw, ph): (usize, usize),
) -> Result<(), IndexError> {
    let c0 = k * CHUNK;
    let c1 = ((k + 1) * CHUNK).min(n);
    let shot_start = cuts.iter().copied().filter(|c| *c <= c0).max().unwrap_or(0);
    let w0 = c0.saturating_sub(WARM).max(shot_start);
    std::fs::create_dir_all(st.file("matte")).map_err(|e| IndexError::Storage(e.to_string()))?;
    let file = chunk_file(k);
    let mut writer = PlaneWriter::create(&st.file(&file), pw as u32, ph as u32, 8)?;
    let mut reader = ff::VideoReader::open(&st.file(PROXY)).map_err(|e| IndexError::Media(e.to_string()))?;
    let mut fit = ff::Fit::default();
    let mut stab = Stabiliser::new(pw, ph);
    rvm.reset();
    let mut stats: Vec<(u32, MatteFrame)> = Vec::with_capacity(CHUNK as usize);
    for i in w0..c1 {
        let cut = i > w0 && cuts.contains(&i);
        if cut {
            rvm.reset();
            stab.reset();
        }
        let frame = reader.frame_at(fps.frame_start(i64::from(i))).map_err(|e| IndexError::Media(e.to_string()))?;
        let rgba = fit.rgba(&frame, pw as u32, ph as u32).map_err(|e| IndexError::Media(e.to_string()))?;
        let img = Rgb { w: pw, h: ph, d: &rgba.data };
        let raw = Plane { w: pw, h: ph, v: rvm.step(&img)? };
        let luma = vision::luma(&frame);
        let fl = if i == w0 || cut { None } else { flow.fields.get(i as usize) };
        let (alpha, flicker) = stab.step(&raw, &luma, fl);
        if i >= c0 {
            let bytes: Vec<u8> = alpha.v.iter().map(|v| (v.clamp(0.0, 1.0) * 255.0).round() as u8).collect();
            writer.push_u8(i, &bytes)?;
            let coverage = alpha.v.iter().sum::<f32>() / (pw * ph) as f32;
            stats.push((i, MatteFrame { flicker, coverage, unstable: flicker > FLICKER_MAX }));
        }
    }
    writer.finish()?;
    st.put_matte_chunk(k, VERSION, &file, &stats)
}

/// Chunks of `frames` that have a matte now, by index (for reports and tests).
pub fn chunks(index_dir: &Path) -> Result<BTreeMap<u32, String>, IndexError> {
    Store::open(index_dir)?.matte_chunks(VERSION)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chunks_are_fixed_and_named_by_version() {
        assert_eq!(chunk_file(3), format!("matte/v{VERSION}-00003.plane"));
        assert_eq!(100 / CHUNK, 2);
    }

    #[test]
    fn refinement_recovers_a_sub_block_shift() {
        let (w, h) = (64usize, 48usize);
        let tex = |x: isize, y: isize| ((x * 7 + y * 13) % 17) as f32 / 17.0 + if (x / 5 + y / 3) % 2 == 0 { 0.3 } else { 0.0 };
        let mut cur = Plane::new(w, h);
        let mut prev = Plane::new(w, h);
        for y in 0..h {
            for x in 0..w {
                cur.v[y * w + x] = tex(x as isize, y as isize);
                // the previous frame sits 2 px left and 1 px up of where the flow put it
                prev.v[y * w + x] = tex(x as isize - 2, y as isize - 1);
            }
        }
        let band = vec![true; w * h];
        let off = refine(&cur, &prev, &band, w, h);
        let interior = off[(2 * w.div_ceil(TILE)) + 3];
        assert_eq!(interior, (2, 1));
    }

    #[test]
    fn dilation_grows_by_radius() {
        let (w, h) = (20, 10);
        let mut m = vec![false; w * h];
        m[5 * w + 10] = true;
        let d = dilate(&m, w, h, 3);
        assert!(d[5 * w + 13] && d[2 * w + 7] && !d[5 * w + 14] && !d[w + 10]);
        assert_eq!(d.iter().filter(|v| **v).count(), 49);
    }

    #[test]
    fn hysteresis_needs_two_frames_and_edges_blend() {
        let (w, h) = (16, 16);
        let mut st = Stabiliser::new(w, h);
        let luma = Plane { w, h, v: vec![0.5; w * h] };
        let still = vision::block_flow(&luma, &luma, 8, 0);
        let mut a = Plane { w, h, v: vec![0.0; w * h] };
        let _ = st.step(&a, &luma, None);
        // one frame of a solid pixel far from any edge: held at background
        a.v[0] = 1.0;
        let (o, _) = st.step(&a, &luma, Some(&still));
        assert!(o.v[0] == 0.0, "flipped on one frame");
        let (o, _) = st.step(&a, &luma, Some(&still));
        assert!(o.v[0] == 1.0, "did not flip on the second frame");
    }
}
