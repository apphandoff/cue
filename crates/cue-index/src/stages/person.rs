//! Stage 6 (02 §2): the person's geometry on the half-resolution proxy: faces, pose landmarks,
//! depth. Every model here is small and runs in milliseconds a frame.
//!
//! **No matte here.** The subject matte is computed lazily, per chunk, only for the frames that
//! need one ([`crate::matte`]); this stage never runs the matting network.
//!
//! **Landmarks.** YuNet faces (with eye, nose and mouth points) and MediaPipe pose on a square
//! crop that follows the person: around the previous frame's landmarks while they hold, else
//! around the body under the best face, else the centre square. The silhouette anchor is the
//! box of the confident landmarks and the head. Every anchor (02 §6) is smoothed with a
//! one-euro filter, reset at cuts, and stored with its confidence.
//!
//! **Depth.** Depth-Anything-v2-small (relative inverse depth) at about 2 Hz, stored 16-bit with
//! its per-frame range; the region of it connected to the face at the face's depth is
//! `subject.body` ([`body_from_depth`]).
//!
//! **Source furniture** ([`crate::furniture`]): burned-in text as `source.text.<n>` tracks and
//! the letterbox content box (`content_box` meta), sampled with the depth.

use async_trait::async_trait;
use cue_contracts::index::{StageId, TrackSample};
use cue_contracts::traits::{IndexError, IndexStage, ProgressSink, StageContext};
use cue_media::ff;
use ort::session::Session;

use super::shots::{for_each_frame, frame_count, proxy_info};
use super::{check, fetch, store};
use crate::framestore::PlaneWriter;
use crate::models::ModelStore;
use crate::onnx::{self, Ep, inf};
use crate::store::Store;

pub const MODELS: &[&str] = &["depth-anything-v2-small", "face-yunet", "pose-mediapipe", "text-det-ppocr"];
pub const DEPTH: &str = "depth.plane";
/// Depth samples per second.
const DEPTH_HZ: f64 = 2.0;

/// The anchors stage 6 tracks (02 §6).
pub const ANCHORS: &[&str] = &[
    "subject.head",
    "subject.face",
    "subject.eyes",
    "subject.eye.l",
    "subject.eye.r",
    "subject.mouth",
    "subject.chest",
    "subject.torso",
    "subject.hand.l",
    "subject.hand.r",
    "subject.shoulder.l",
    "subject.shoulder.r",
    "subject.silhouette",
    "subject.body",
    "subject.body.b1",
    "subject.body.b2",
    "subject.body.b3",
    "subject.body.b4",
    "subject.body.b5",
    "subject.body.b6",
    "frame.center",
];

/// The horizontal bands `subject.body` is also stored in (`subject.body.b1` at the top).
pub const BODY_BANDS: usize = 6;

/// A body: its whole box and its extent per band.
pub type Body = ([f32; 4], [Option<[f32; 4]>; BODY_BANDS]);

/// The subject's body from a depth map (normalised inverse depth, `dw × dh`, 1 = near): the
/// region connected to the face whose depth is within 0.15 of the face's own, inside the
/// picture (`content`: letterbox bars read as nearest of all), as a normalised box. Pose landmarks lose a turned body (a profile hides the far shoulder); depth does not,
/// so these boxes are what the free zones keep clear of (they take in what the subject holds or
/// leans on too, which an overlay must not cover either). Returns the whole box and the
/// region's extent in [`BODY_BANDS`] horizontal bands (a body is not a box: the air beside the
/// head stays free).
#[must_use]
pub fn body_from_depth(
    dn: &[f32],
    dw: usize,
    dh: usize,
    face: [f32; 4],
    content: [f32; 4],
) -> Option<Body> {
    if dn.len() != dw * dh || dw == 0 || dh == 0 {
        return None;
    }
    let cell = |x: f32, y: f32| {
        ((x * dw as f32) as usize).min(dw - 1) + ((y * dh as f32) as usize).min(dh - 1) * dw
    };
    let mut inside: Vec<f32> = Vec::new();
    for k in 0..25 {
        let (fx, fy) = (face[0] + face[2] * (0.1 + 0.2 * (k % 5) as f32), face[1] + face[3] * (0.1 + 0.2 * (k / 5) as f32));
        inside.push(dn[cell(fx, fy)]);
    }
    inside.sort_by(f32::total_cmp);
    let reference = inside[inside.len() / 2];
    let (cx0, cy0) = ((content[0] * dw as f32) as usize, (content[1] * dh as f32) as usize);
    let (cx1, cy1) = (((content[0] + content[2]) * dw as f32) as usize, ((content[1] + content[3]) * dh as f32) as usize);
    let near = |i: usize| {
        let (x, y) = (i % dw, i / dw);
        x >= cx0 && x < cx1 && y >= cy0 && y < cy1 && dn[i] >= reference - 0.15
    };
    let seed = cell(face[0] + face[2] / 2.0, face[1] + face[3] / 2.0);
    if !near(seed) {
        return None;
    }
    let mut seen = vec![false; dw * dh];
    let mut stack = vec![seed];
    let mut rows: Vec<(usize, usize)> = vec![(usize::MAX, 0); dh];
    seen[seed] = true;
    let (mut x0, mut y0, mut x1, mut y1) = (dw, dh, 0, 0);
    while let Some(i) = stack.pop() {
        let (x, y) = (i % dw, i / dw);
        (x0, y0, x1, y1) = (x0.min(x), y0.min(y), x1.max(x), y1.max(y));
        rows[y] = (rows[y].0.min(x), rows[y].1.max(x));
        let mut go = |j: usize| {
            if !seen[j] && near(j) {
                seen[j] = true;
                stack.push(j);
            }
        };
        if x > 0 {
            go(i - 1);
        }
        if x + 1 < dw {
            go(i + 1);
        }
        if y > 0 {
            go(i - dw);
        }
        if y + 1 < dh {
            go(i + dw);
        }
    }
    let r = [x0 as f32 / dw as f32, y0 as f32 / dh as f32, (x1 + 1 - x0) as f32 / dw as f32, (y1 + 1 - y0) as f32 / dh as f32];
    // a region that floods the whole frame is a flat depth map, not a body
    if r[2] * r[3] >= 0.92 {
        return None;
    }
    let mut bands = [None; BODY_BANDS];
    let span = y1 + 1 - y0;
    for (k, band) in bands.iter_mut().enumerate() {
        let (a, b) = (y0 + span * k / BODY_BANDS, y0 + span * (k + 1) / BODY_BANDS);
        let (mut l, mut rr) = (usize::MAX, 0);
        for row in &rows[a..b.max(a + 1).min(dh)] {
            if row.0 != usize::MAX {
                (l, rr) = (l.min(row.0), rr.max(row.1));
            }
        }
        if l != usize::MAX {
            *band = Some([
                l as f32 / dw as f32,
                a as f32 / dh as f32,
                (rr + 1 - l) as f32 / dw as f32,
                (b - a) as f32 / dh as f32,
            ]);
        }
    }
    Some((r, bands))
}

/// Input normalisation: `(v·scale − mean) / std` per output channel.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Norm {
    pub(crate) scale: f32,
    pub(crate) mean: [f32; 3],
    pub(crate) std: [f32; 3],
}

pub(crate) const UNIT: Norm = Norm { scale: 1.0, mean: [0.0; 3], std: [1.0; 3] };

/// An RGBA8 frame at proxy resolution with bilinear sampling.
pub(crate) struct Rgb<'a> {
    pub(crate) w: usize,
    pub(crate) h: usize,
    pub(crate) d: &'a [u8],
}

impl Rgb<'_> {
    fn px(&self, x: isize, y: isize, c: usize) -> f32 {
        let x = x.clamp(0, self.w as isize - 1) as usize;
        let y = y.clamp(0, self.h as isize - 1) as usize;
        f32::from(self.d[(y * self.w + x) * 4 + c]) / 255.0
    }

    /// Bilinear sample of channel `c` at continuous coordinates (outside → 0).
    fn sample(&self, x: f32, y: f32, c: usize) -> f32 {
        if x < -0.5 || y < -0.5 || x > self.w as f32 - 0.5 || y > self.h as f32 - 0.5 {
            return 0.0;
        }
        let (x0, y0) = (x.floor(), y.floor());
        let (fx, fy) = (x - x0, y - y0);
        let (x0, y0) = (x0 as isize, y0 as isize);
        let a = self.px(x0, y0, c) * (1.0 - fx) + self.px(x0 + 1, y0, c) * fx;
        let b = self.px(x0, y0 + 1, c) * (1.0 - fx) + self.px(x0 + 1, y0 + 1, c) * fx;
        a * (1.0 - fy) + b * fy
    }

    /// Planar NCHW floats of the crop `(x, y, w, h)` (proxy pixels) resampled to `ow × oh`,
    /// channels in `order` (0 = R), each `(v·scale − mean) / std`.
    pub(crate) fn planar(&self, crop: [f32; 4], ow: usize, oh: usize, order: [usize; 3], n: Norm) -> Vec<f32> {
        let Norm { scale, mean, std } = n;
        let mut out = vec![0.0f32; 3 * ow * oh];
        for (ci, ch) in order.iter().enumerate() {
            for y in 0..oh {
                let sy = crop[1] + (y as f32 + 0.5) * crop[3] / oh as f32 - 0.5;
                for x in 0..ow {
                    let sx = crop[0] + (x as f32 + 0.5) * crop[2] / ow as f32 - 0.5;
                    out[ci * ow * oh + y * ow + x] = (self.sample(sx, sy, *ch) * scale - mean[ci]) / std[ci];
                }
            }
        }
        out
    }
}

/// The one-euro filter (Casiez et al. 2012) on one value.
#[derive(Debug, Clone, Copy)]
struct OneEuro {
    x: Option<f32>,
    dx: f32,
}

impl OneEuro {
    const MIN_CUTOFF: f32 = 1.2;
    const BETA: f32 = 4.0;
    const D_CUTOFF: f32 = 1.0;

    fn alpha(cutoff: f32, dt: f32) -> f32 {
        let tau = 1.0 / (2.0 * std::f32::consts::PI * cutoff);
        1.0 / (1.0 + tau / dt)
    }

    fn step(&mut self, v: f32, dt: f32) -> f32 {
        let Some(prev) = self.x else {
            self.x = Some(v);
            return v;
        };
        let d = (v - prev) / dt;
        self.dx += Self::alpha(Self::D_CUTOFF, dt) * (d - self.dx);
        let cutoff = Self::MIN_CUTOFF + Self::BETA * self.dx.abs();
        let out = prev + Self::alpha(cutoff, dt) * (v - prev);
        self.x = Some(out);
        out
    }
}

/// A smoothed anchor track.
#[derive(Debug, Clone)]
struct Track {
    f: [OneEuro; 4],
    last: Option<[f32; 4]>,
    samples: Vec<TrackSample>,
    streak: u32,
}

impl Track {
    fn new() -> Track {
        Track { f: [OneEuro { x: None, dx: 0.0 }; 4], last: None, streak: 0, samples: Vec::new() }
    }

    fn reset(&mut self) {
        self.f = [OneEuro { x: None, dx: 0.0 }; 4];
        self.last = None;
        self.streak = 0;
    }

    /// Require four consecutive detections to acquire a hand. Keep the one-euro
    /// filter live through marginal detections but never publish a missing observation.
    fn hand(&mut self, i: usize, obs: Option<([f32; 4], f32)>, dt: f32) {
        let threshold = if self.streak >= 4 { 0.44 } else { 0.60 };
        if let Some((r, c)) = obs.filter(|(_, c)| *c >= threshold) {
            self.streak += 1;
            let smoothed = self.last.map_or(r, |last| std::array::from_fn(|j| last[j] * 0.35 + r[j] * 0.65));
            self.push(i, Some((smoothed, c.max(0.5))), dt);
            if self.streak < 4
                && let Some(s) = self.samples.last_mut()
            {
                s.conf = 0.0;
            }
        } else {
            self.reset();
            self.samples.push(TrackSample { frame: i as u32, rect: [0.; 4], conf: 0. });
        }
    }

    /// Record frame `i`: a confident observation updates the filter; otherwise the last value
    /// is held at the observation's (low) confidence.
    fn push(&mut self, i: usize, obs: Option<([f32; 4], f32)>, dt: f32) {
        match obs {
            Some((r, c)) if c >= 0.5 || self.last.is_none() => {
                let mut o = [0.0f32; 4];
                for k in 0..4 {
                    o[k] = self.f[k].step(r[k], dt);
                }
                self.last = Some(o);
                self.samples.push(TrackSample { frame: i as u32, rect: o, conf: c });
            }
            Some((_, c)) => {
                if let Some(o) = self.last {
                    self.samples.push(TrackSample { frame: i as u32, rect: o, conf: c });
                }
            }
            None => {
                if let Some(o) = self.last {
                    self.samples.push(TrackSample { frame: i as u32, rect: o, conf: 0.0 });
                }
            }
        }
    }
}

/// A detected face: box (proxy pixels), score, five points (right eye, left eye, nose, mouth
/// right, mouth left).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Face {
    pub rect: [f32; 4],
    pub score: f32,
    pub kps: [[f32; 2]; 5],
}

fn iou(a: [f32; 4], b: [f32; 4]) -> f32 {
    let x0 = a[0].max(b[0]);
    let y0 = a[1].max(b[1]);
    let x1 = (a[0] + a[2]).min(b[0] + b[2]);
    let y1 = (a[1] + a[3]).min(b[1] + b[3]);
    let i = (x1 - x0).max(0.0) * (y1 - y0).max(0.0);
    i / (a[2] * a[3] + b[2] * b[3] - i).max(1e-6)
}

/// The face detector.
/// The pinned YuNet export takes a fixed 640 × 640 input.
const YUNET_SIDE: usize = 640;

struct YuNet {
    s: Session,
    /// Proxy size.
    pw: usize,
    ph: usize,
}

impl YuNet {
    fn detect(&mut self, img: &Rgb<'_>) -> Result<Vec<Face>, IndexError> {
        let (w, h) = (YUNET_SIDE, YUNET_SIDE);
        // BGR, 0–255: the proxy letterboxed top-left into 640 × 640, black padding
        let scale = YUNET_SIDE as f32 / self.pw.max(self.ph) as f32;
        let (cw, ch) = (((self.pw as f32 * scale).round() as usize).min(w), ((self.ph as f32 * scale).round() as usize).min(h));
        let content = img.planar([0.0, 0.0, self.pw as f32, self.ph as f32], cw, ch, [2, 1, 0], Norm { scale: 255.0, ..UNIT });
        let mut x = vec![0.0f32; 3 * w * h];
        for c in 0..3 {
            for y in 0..ch {
                x[c * w * h + y * w..c * w * h + y * w + cw].copy_from_slice(&content[c * cw * ch + y * cw..c * cw * ch + (y + 1) * cw]);
            }
        }
        let t = onnx::tensor_f32(&[1, 3, h, w], x)?;
        let outs = self.s.run(ort::inputs![t]).map_err(inf)?;
        let mut faces = Vec::new();
        for stride in [8usize, 16, 32] {
            let g = |n: &str| onnx::out_f32(&outs, &format!("{n}_{stride}")).map(|v| v.1);
            let (cls, obj, bbox, kps) = (g("cls")?, g("obj")?, g("bbox")?, g("kps")?);
            let cols = w / stride;
            for (i, (c, o)) in cls.iter().zip(&obj).enumerate() {
                let score = (c.clamp(0.0, 1.0) * o.clamp(0.0, 1.0)).sqrt();
                if score < 0.6 {
                    continue;
                }
                let (r, cc) = ((i / cols) as f32, (i % cols) as f32);
                let s = stride as f32;
                let b = &bbox[i * 4..i * 4 + 4];
                let (cx, cy) = ((cc + b[0]) * s, (r + b[1]) * s);
                let (bw, bh) = (b[2].exp() * s, b[3].exp() * s);
                let k = &kps[i * 10..i * 10 + 10];
                let mut pts = [[0.0f32; 2]; 5];
                for (j, p) in pts.iter_mut().enumerate() {
                    *p = [(k[2 * j] + cc) * s, (k[2 * j + 1] + r) * s];
                }
                // back to proxy pixels
                for p in &mut pts {
                    *p = [p[0] / scale, p[1] / scale];
                }
                let (cx, cy, bw, bh) = (cx / scale, cy / scale, bw / scale, bh / scale);
                faces.push(Face { rect: [cx - bw / 2.0, cy - bh / 2.0, bw, bh], score, kps: pts });
            }
        }
        faces.sort_by(|a, b| b.score.total_cmp(&a.score));
        let mut keep: Vec<Face> = Vec::new();
        for f in faces {
            if keep.iter().all(|k| iou(k.rect, f.rect) < 0.3) {
                keep.push(f);
            }
        }
        Ok(keep)
    }
}

/// Pose landmarks in proxy pixels with visibility (39 points, MediaPipe order).
struct Pose {
    s: Session,
}

impl Pose {
    fn landmarks(&mut self, img: &Rgb<'_>, crop: [f32; 4]) -> Result<Option<Vec<[f32; 3]>>, IndexError> {
        // NHWC RGB 0–1 at 256²
        let planar = img.planar(crop, 256, 256, [0, 1, 2], UNIT);
        let mut nhwc = vec![0.0f32; 256 * 256 * 3];
        for c in 0..3 {
            for p in 0..256 * 256 {
                nhwc[p * 3 + c] = planar[c * 256 * 256 + p];
            }
        }
        let t = onnx::tensor_f32(&[1, 256, 256, 3], nhwc)?;
        let outs = self.s.run(ort::inputs![t]).map_err(inf)?;
        let mut lm: Option<Vec<f32>> = None;
        let mut presence = 1.0f32;
        for (_, v) in &outs {
            if let Ok((shape, data)) = v.try_extract_tensor::<f32>() {
                let n: i64 = shape.iter().product();
                if n == 195 {
                    lm = Some(data.to_vec());
                } else if n == 1 {
                    presence = data[0];
                }
            }
        }
        let Some(lm) = lm else { return Err(IndexError::Inference("pose: no 195-value landmark output".into())) };
        if presence < 0.5 {
            return Ok(None);
        }
        let sig = |v: f32| 1.0 / (1.0 + (-v).exp());
        Ok(Some(
            lm.as_chunks::<5>()
                .0
                .iter()
                .map(|p| [crop[0] + p[0] / 256.0 * crop[2], crop[1] + p[1] / 256.0 * crop[3], sig(p[3]) * sig(p[4])])
                .collect(),
        ))
    }
}

/// The bounding box of the points with visibility ≥ 0.5, at least `min` on each side, and the
/// mean visibility of all of them.
fn bbox(pts: &[[f32; 3]], ids: &[usize], min: f32) -> Option<([f32; 4], f32)> {
    let vis: Vec<&[f32; 3]> = ids.iter().filter_map(|i| pts.get(*i)).collect();
    let conf = vis.iter().map(|p| p[2]).sum::<f32>() / vis.len().max(1) as f32;
    let good: Vec<&&[f32; 3]> = vis.iter().filter(|p| p[2] >= 0.5).collect();
    if good.is_empty() {
        return Some(([0.0; 4], conf.min(0.49)));
    }
    let (mut x0, mut y0, mut x1, mut y1) = (f32::MAX, f32::MAX, f32::MIN, f32::MIN);
    for p in &good {
        x0 = x0.min(p[0]);
        y0 = y0.min(p[1]);
        x1 = x1.max(p[0]);
        y1 = y1.max(p[1]);
    }
    let (cx, cy) = (0.5 * (x0 + x1), 0.5 * (y0 + y1));
    let (w, h) = ((x1 - x0).max(min), (y1 - y0).max(min));
    Some(([cx - w / 2.0, cy - h / 2.0, w, h], conf))
}

#[derive(Debug)]
pub struct PersonGeometry {
    pub models: ModelStore,
}

#[async_trait]
impl IndexStage for PersonGeometry {
    fn id(&self) -> StageId {
        StageId::PersonGeometry
    }

    fn models(&self) -> &[&'static str] {
        MODELS
    }

    fn is_done(&self, ctx: &StageContext) -> bool {
        Store::open(&ctx.index_dir).is_ok_and(|s| s.is_done(StageId::PersonGeometry))
    }

    #[allow(clippy::too_many_lines)]
    async fn run(&self, ctx: &StageContext, progress: &dyn ProgressSink) -> Result<(), IndexError> {
        let mut st = store(ctx)?;
        fetch(&self.models, MODELS, StageId::PersonGeometry, progress)?;
        let path = |id: &str| self.models.path(id).map_err(super::model_err);
        let (info, fps) = proxy_info(&st)?;
        let n = frame_count(&info, fps);
        let (pw, ph) = (info.width as usize, info.height as usize);
        let dt = (1.0 / fps.as_f64()) as f32;
        let depth_every = ((fps.as_f64() / DEPTH_HZ).round() as usize).max(1);
        let cuts: Vec<usize> = st.shots()?.iter().map(|s| (s.start * fps.as_f64()).round() as usize).collect();
        let (mut depth, gpu) = onnx::session(&path("depth-anything-v2-small")?, Ep::Gpu)?;
        let (yunet, _) = onnx::session(&path("face-yunet")?, Ep::Gpu)?;
        let (pose, _) = onnx::session(&path("pose-mediapipe")?, Ep::Gpu)?;
        let (text, _) = onnx::session(&path("text-det-ppocr")?, Ep::Gpu)?;
        let mut text = crate::furniture::TextDet::new(text);
        let mut text_samples: Vec<(usize, Vec<crate::furniture::TextBox>)> = Vec::new();
        let mut bar_samples: Vec<[usize; 4]> = Vec::new();
        let mut yunet = YuNet { s: yunet, pw, ph };
        let mut pose = Pose { s: pose };
        // depth input: ~518 px on the long side, multiples of 14
        let (dh, dw) = {
            let long = 518.0f32;
            let s = long / pw.max(ph) as f32;
            let r = |v: usize| (((v as f32 * s) / 14.0).round().max(1.0) as usize) * 14;
            (r(ph), r(pw))
        };
        let mut depth_w = PlaneWriter::create(&st.file(DEPTH), dw as u32, dh as u32, 16)?;
        let mut depth_ranges: Vec<(u32, f32, f32)> = Vec::new();
        // this depth sample's map (normalised) until the face is known; the body box it gives,
        // held until the next sample
        let mut depth_now: Option<Vec<f32>> = None;
        let mut body_box: Option<Body> = None;
        let mut tracks: Vec<Track> = ANCHORS.iter().map(|_| Track::new()).collect();
        let mut fit = ff::Fit::default();
        let ti = |name: &str| ANCHORS.iter().position(|a| *a == name).unwrap_or(0);
        // the pose crop of the next frame, from this frame's landmarks
        let mut follow: Option<[f32; 4]> = None;
        let all: Vec<usize> = (0..33).collect();
        for_each_frame(&st, progress, |i, frame| {
            if cuts.contains(&i) {
                follow = None;
                body_box = None;
                tracks.iter_mut().for_each(Track::reset);
            }
            let rgba = fit.rgba(frame, pw as u32, ph as u32).map_err(|e| IndexError::Media(e.to_string()))?;
            let img = Rgb { w: pw, h: ph, d: &rgba.data };
            // ── depth ──
            if i % depth_every == 0 {
                let x = img.planar(
                    [0.0, 0.0, pw as f32, ph as f32],
                    dw,
                    dh,
                    [0, 1, 2],
                    Norm { scale: 1.0, mean: [0.485, 0.456, 0.406], std: [0.229, 0.224, 0.225] },
                );
                let t = onnx::tensor_f32(&[1, 3, dh, dw], x)?;
                let outs = depth.run(ort::inputs![t]).map_err(inf)?;
                let d = outs.iter().next().map(|(_, v)| v.try_extract_tensor::<f32>().map(|t| t.1.to_vec()));
                let d = d.ok_or_else(|| IndexError::Inference("depth: no output".into()))?.map_err(inf)?;
                if d.len() == dw * dh {
                    let lo = d.iter().copied().fold(f32::MAX, f32::min);
                    let hi = d.iter().copied().fold(f32::MIN, f32::max);
                    let span = (hi - lo).max(1e-6);
                    let q: Vec<u16> = d.iter().map(|v| (((v - lo) / span) * 65535.0).round() as u16).collect();
                    depth_now = Some(d.iter().map(|v| (v - lo) / span).collect());
                    depth_w.push_u16(i as u32, &q)?;
                    depth_ranges.push((i as u32, lo, hi));
                }
            }
            // ── landmarks ──
            let norm = |r: [f32; 4]| [r[0] / pw as f32, r[1] / ph as f32, r[2] / pw as f32, r[3] / ph as f32];
            let faces = yunet.detect(&img)?;
            // the subject's face: inside the followed crop if there is one, else the largest
            let weight = |f: &Face| f.rect[2] * f.rect[3] * f.score;
            let inside = |f: &Face, c: [f32; 4]| {
                let (cx, cy) = (f.rect[0] + f.rect[2] / 2.0, f.rect[1] + f.rect[3] / 2.0);
                cx >= c[0] && cx <= c[0] + c[2] && cy >= c[1] && cy <= c[1] + c[3]
            };
            let face = follow
                .and_then(|c| faces.iter().filter(|f| inside(f, c)).max_by(|a, b| weight(a).total_cmp(&weight(b))))
                .or_else(|| faces.iter().max_by(|a, b| weight(a).total_cmp(&weight(b))))
                .copied();
            let crop = match (follow, face) {
                (Some(c), _) => c,
                (None, Some(f)) => {
                    // head and torso: the body sits under the face, about four faces tall
                    let side = (f.rect[3] * 4.5).max(f.rect[2] * 4.5);
                    let (cx, top) = (f.rect[0] + f.rect[2] / 2.0, f.rect[1] - 0.6 * f.rect[3]);
                    [cx - side / 2.0, top, side, side]
                }
                (None, None) => {
                    let side = pw.min(ph) as f32;
                    [(pw as f32 - side) / 2.0, (ph as f32 - side) / 2.0, side, side]
                }
            };
            let lm = pose.landmarks(&img, crop)?;
            let body = lm.as_ref().and_then(|p| bbox(p, &all, 0.04 * ph as f32)).filter(|(_, c)| *c >= 0.5);
            // the next frame's crop follows the body, 25 % larger and square
            follow = body.map(|(r, _)| {
                let side = r[2].max(r[3]) * 1.25;
                [r[0] + r[2] / 2.0 - side / 2.0, r[1] + r[3] / 2.0 - side / 2.0, side, side]
            });
            let head = face.map(|f| {
                let (w, h) = (f.rect[2] * 1.5, f.rect[3] * 1.8);
                let (cx, cy) = (f.rect[0] + f.rect[2] / 2.0, f.rect[1] + f.rect[3] / 2.0 - 0.15 * f.rect[3]);
                ([cx - w / 2.0, cy - h / 2.0, w, h], f.score)
            });
            let sil = match (body, head) {
                (Some((b, c)), Some((h, _))) => {
                    let (x0, y0) = (b[0].min(h[0]), b[1].min(h[1]));
                    let (x1, y1) = ((b[0] + b[2]).max(h[0] + h[2]), (b[1] + b[3]).max(h[1] + h[3]));
                    Some(([x0, y0, x1 - x0, y1 - y0], c))
                }
                (Some(b), None) => Some(b),
                (None, Some((h, c))) => Some((h, c)),
                (None, None) => None,
            }
            .map(|(r, c)| {
                // landmarks sit inside the outline: grow by 6 % of the box, clamp to the frame
                let (gx, gy) = (0.06 * r[2], 0.06 * r[3]);
                let (x0, y0) = ((r[0] - gx).max(0.0), (r[1] - gy).max(0.0));
                let (x1, y1) = ((r[0] + r[2] + gx).min(pw as f32), (r[1] + r[3] + gy).min(ph as f32));
                ([x0, y0, x1 - x0, y1 - y0], c)
            });
            // ── source furniture (text off the subject's head) ──
            if i % depth_every == 0 {
                let boxes = text.detect(&img)?;
                text_samples.push((i, crate::furniture::off_head(boxes, head.map(|(r, _)| norm(r)))));
                bar_samples.push(crate::furniture::bars(&img));
            }
            if let Some(dn) = depth_now.take() {
                let b = crate::furniture::bars(&img);
                let content = crate::furniture::content_box(&[b], pw, ph).map(|v| v as f32);
                body_box = face.and_then(|f| body_from_depth(&dn, dw, dh, norm(f.rect), content));
            }
            tracks[ti("subject.body")].push(i, body_box.map(|(r, _)| (r, 0.9)), dt);
            for k in 0..BODY_BANDS {
                let band = body_box.and_then(|(_, b)| b[k]);
                tracks[ti(&format!("subject.body.b{}", k + 1))].push(i, band.map(|r| (r, 0.9)), dt);
            }
            tracks[ti("frame.center")].push(i, Some(([0.25, 0.25, 0.5, 0.5], 1.0)), dt);
            tracks[ti("subject.silhouette")].push(i, sil.map(|(r, c)| (norm(r), c)), dt);
            tracks[ti("subject.face")].push(i, face.map(|f| (norm(f.rect), f.score)), dt);
            tracks[ti("subject.head")].push(i, head.map(|(r, c)| (norm(r), c)), dt);
            tracks[ti("subject.eyes")].push(
                i,
                face.map(|f| {
                    let (a, b) = (f.kps[0], f.kps[1]);
                    let d = ((a[0] - b[0]).powi(2) + (a[1] - b[1]).powi(2)).sqrt().max(2.0);
                    let (cx, cy) = (0.5 * (a[0] + b[0]), 0.5 * (a[1] + b[1]));
                    (norm([cx - 0.8 * d, cy - 0.3 * d, 1.6 * d, 0.6 * d]), f.score)
                }),
                dt,
            );
            // single features from the face's five points (the subject's own left and right):
            // boxes scale with the eye distance so a PIP crop frames the same feature at any size
            let feature = |c: [f32; 2], w: f32, h: f32| [c[0] - w / 2.0, c[1] - h / 2.0, w, h];
            let eye_d = |f: Face| {
                ((f.kps[0][0] - f.kps[1][0]).powi(2) + (f.kps[0][1] - f.kps[1][1]).powi(2)).sqrt().max(2.0)
            };
            tracks[ti("subject.eye.l")]
                .push(i, face.map(|f| (norm(feature(f.kps[1], 0.62 * eye_d(f), 0.42 * eye_d(f))), f.score)), dt);
            tracks[ti("subject.eye.r")]
                .push(i, face.map(|f| (norm(feature(f.kps[0], 0.62 * eye_d(f), 0.42 * eye_d(f))), f.score)), dt);
            tracks[ti("subject.mouth")].push(
                i,
                face.map(|f| {
                    let (a, b) = (f.kps[3], f.kps[4]);
                    let mw = ((a[0] - b[0]).powi(2) + (a[1] - b[1]).powi(2)).sqrt().max(0.5 * eye_d(f));
                    (norm(feature([0.5 * (a[0] + b[0]), 0.5 * (a[1] + b[1])], 1.5 * mw, 0.9 * mw)), f.score)
                }),
                dt,
            );
            let small = 0.04 * ph as f32;
            let lmb = |ids: &[usize], min: f32| lm.as_ref().and_then(|p| bbox(p, ids, min)).map(|(r, c)| (norm(r), c));
            tracks[ti("subject.shoulder.l")].push(i, lmb(&[11], small), dt);
            tracks[ti("subject.shoulder.r")].push(i, lmb(&[12], small), dt);
            tracks[ti("subject.hand.l")].hand(i, lmb(&[15, 17, 19, 21], 1.5 * small), dt);
            tracks[ti("subject.hand.r")].hand(i, lmb(&[16, 18, 20, 22], 1.5 * small), dt);
            tracks[ti("subject.torso")].push(i, lmb(&[11, 12, 23, 24], small), dt);
            tracks[ti("subject.chest")].push(
                i,
                lm.as_ref().and_then(|p| bbox(p, &[11, 12], small)).map(|(r, c)| {
                    let h = 0.6 * r[2];
                    (norm([r[0], r[1] + r[3] / 2.0, r[2], h]), c)
                }),
                dt,
            );
            progress.progress(StageId::PersonGeometry, 10.0 + 85.0 * (i + 1) as f64 / n as f64);
            Ok(())
        })?;
        check(progress)?;
        depth_w.finish()?;
        drop(depth);
        drop(text);
        let ranges = serde_json::to_string(&depth_ranges).map_err(|e| IndexError::Storage(e.to_string()))?;
        let text_tracks = crate::furniture::link(&text_samples, depth_every, n);
        let content = serde_json::to_string(&crate::furniture::content_box(&bar_samples, pw, ph))
            .map_err(|e| IndexError::Storage(e.to_string()))?;
        st.commit_stage(StageId::PersonGeometry, |tx| {
            for (a, t) in ANCHORS.iter().zip(&tracks) {
                Store::put_tracks(tx, a, &t.samples)?;
            }
            tx.execute("DELETE FROM tracks WHERE anchor LIKE 'source.text.%'", [])
                .map_err(|e| IndexError::Storage(e.to_string()))?;
            for (a, t) in &text_tracks {
                Store::put_tracks(tx, a, t)?;
            }
            Store::set_meta(tx, "content_box", &content)?;
            Store::set_meta(tx, "depth_ranges", &ranges)?;
            Store::set_meta(tx, "person_gpu", if gpu { "directml" } else { "cpu" })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_euro_follows_and_smooths() {
        let mut f = OneEuro { x: None, dx: 0.0 };
        let mut last = 0.0;
        for k in 0..60 {
            let noise = if k % 2 == 0 { 0.01 } else { -0.01 };
            last = f.step(0.5 + noise, 1.0 / 30.0);
        }
        assert!((last - 0.5).abs() < 0.006, "{last}");
    }
}
