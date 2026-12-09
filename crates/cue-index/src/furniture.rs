//! Source furniture (v1 §2.5): what the source already carries on top of the picture, which an
//! overlay must never land on: burned-in captions, logos, lower thirds and UI text, and the
//! letterbox bars around the picture itself.
//!
//! **Text.** The PP-OCRv5 mobile detector (a DB segmentation net, PaddleOCR) on the proxy at
//! about 960 px on the long side, every half second. Its probability map is binarised at 0.3,
//! split into 4-connected regions, each kept when its mean probability is at least 0.6, and
//! grown by DB's unclip distance (`area · 1.5 / perimeter`). The net fires now and then on a
//! face (teeth, eyes), so a box centred on the subject's head is not text, and a box seen in
//! one sample only is a flicker. Runs of boxes that overlap from one sample to the next become
//! one `source.text.<n>` track, held between samples, so the
//! free zones, the placement and the critic's `F_COLLISION` see the text exactly when it is
//! on screen. Recognition is not needed to keep clear of text, so none runs here.
//!
//! **Letterbox.** The rows and columns from each edge whose brightest pixel stays black in
//! every sample: the picture's content box, which the engine fills the frame with and which
//! bounds every reframe (a turn or pan never shows a bar).

use cue_contracts::index::TrackSample;
use cue_contracts::traits::IndexError;
use ort::session::Session;

use crate::onnx::{self, inf};
use crate::stages::person::{Norm, Rgb};

/// The detector's long side (pixels, a multiple of 32).
const DET_LONG: f32 = 960.0;
/// DB thresholds: the binarisation, the region's mean score, the unclip ratio.
const BIN: f32 = 0.3;
const BOX: f32 = 0.6;
const UNCLIP: f32 = 1.5;
/// Text shorter than this fraction of the frame height is noise at overlay scale.
const MIN_H: f32 = 0.012;
/// The most text tracks kept per media (the largest, longest-lived first).
const MAX_TRACKS: usize = 32;
/// A bar row's brightest pixel stays under this (0..1, display-referred).
const BAR_MAX: f32 = 0.09;

/// One detected text box at a sample, normalised `[x, y, w, h]`, with its score.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TextBox {
    pub rect: [f32; 4],
    pub score: f32,
}

/// The text detector.
pub struct TextDet {
    s: Session,
}

impl std::fmt::Debug for TextDet {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("TextDet")
    }
}

impl TextDet {
    #[must_use]
    pub fn new(s: Session) -> TextDet {
        TextDet { s }
    }

    /// Text boxes in a frame.
    ///
    /// # Errors
    /// The network fails or returns no probability map.
    pub(crate) fn detect(&mut self, img: &Rgb<'_>) -> Result<Vec<TextBox>, IndexError> {
        let s = DET_LONG / img.w.max(img.h) as f32;
        let r32 = |v: usize| ((((v as f32 * s) / 32.0).round().max(1.0)) as usize) * 32;
        let (dw, dh) = (r32(img.w), r32(img.h));
        // BGR, ImageNet mean and deviation applied channel by channel (Paddle's NormalizeImage)
        let x = img.planar(
            [0.0, 0.0, img.w as f32, img.h as f32],
            dw,
            dh,
            [2, 1, 0],
            Norm { scale: 1.0, mean: [0.485, 0.456, 0.406], std: [0.229, 0.224, 0.225] },
        );
        let t = onnx::tensor_f32(&[1, 3, dh, dw], x)?;
        let outs = self.s.run(ort::inputs![t]).map_err(inf)?;
        let prob = outs.iter().next().map(|(_, v)| v.try_extract_tensor::<f32>().map(|t| t.1.to_vec()));
        let prob = prob.ok_or_else(|| IndexError::Inference("text: no output".into()))?.map_err(inf)?;
        if prob.len() != dw * dh {
            return Err(IndexError::Inference(format!("text: map of {} for {dw}×{dh}", prob.len())));
        }
        Ok(db_boxes(&prob, dw, dh).into_iter().filter(|b| b.rect[3] >= MIN_H).collect())
    }
}

/// DB post-processing on a probability map: binarise, label 4-connected regions, keep the
/// confident ones, unclip, normalise.
#[must_use]
pub fn db_boxes(prob: &[f32], w: usize, h: usize) -> Vec<TextBox> {
    let mut label = vec![u32::MAX; w * h];
    let mut out = Vec::new();
    let mut stack = Vec::new();
    for start in 0..w * h {
        if prob[start] < BIN || label[start] != u32::MAX {
            continue;
        }
        let id = out.len() as u32;
        label[start] = id;
        stack.push(start);
        let (mut x0, mut y0, mut x1, mut y1) = (w, h, 0usize, 0usize);
        let (mut sum, mut n) = (0.0f32, 0usize);
        while let Some(i) = stack.pop() {
            let (x, y) = (i % w, i / w);
            (x0, y0, x1, y1) = (x0.min(x), y0.min(y), x1.max(x), y1.max(y));
            sum += prob[i];
            n += 1;
            let mut visit = |j: usize| {
                if prob[j] >= BIN && label[j] == u32::MAX {
                    label[j] = id;
                    stack.push(j);
                }
            };
            if x > 0 {
                visit(i - 1);
            }
            if x + 1 < w {
                visit(i + 1);
            }
            if y > 0 {
                visit(i - w);
            }
            if y + 1 < h {
                visit(i + w);
            }
        }
        let (bw, bh) = ((x1 - x0 + 1) as f32, (y1 - y0 + 1) as f32);
        let score = sum / n as f32;
        // regions of a few pixels and weak ones are not text; the id still marks them visited
        out.push(if n < 6 || bw.min(bh) < 2.0 || score < BOX {
            None
        } else {
            let d = bw * bh * UNCLIP / (2.0 * (bw + bh));
            let (fx0, fy0) = ((x0 as f32 - d).max(0.0), (y0 as f32 - d).max(0.0));
            let (fx1, fy1) = (((x1 + 1) as f32 + d).min(w as f32), ((y1 + 1) as f32 + d).min(h as f32));
            Some(TextBox {
                rect: [fx0 / w as f32, fy0 / h as f32, (fx1 - fx0) / w as f32, (fy1 - fy0) / h as f32],
                score,
            })
        });
    }
    out.into_iter().flatten().collect()
}

/// The dark bars at each edge of a frame, in pixels: top, bottom, left, right.
#[must_use]
pub(crate) fn bars(img: &Rgb<'_>) -> [usize; 4] {
    let luma = |x: usize, y: usize| {
        let p = &img.d[(y * img.w + x) * 4..];
        (0.2126 * f32::from(p[0]) + 0.7152 * f32::from(p[1]) + 0.0722 * f32::from(p[2])) / 255.0
    };
    let row_dark = |y: usize| (0..img.w).step_by(2).all(|x| luma(x, y) < BAR_MAX);
    let col_dark = |x: usize| (0..img.h).step_by(2).all(|y| luma(x, y) < BAR_MAX);
    let run = |n: usize, dark: &dyn Fn(usize) -> bool, rev: bool| {
        (0..n / 3).take_while(|k| dark(if rev { n - 1 - k } else { *k })).count()
    };
    [run(img.h, &row_dark, false), run(img.h, &row_dark, true), run(img.w, &col_dark, false), run(img.w, &col_dark, true)]
}

/// The content box (normalised `[x, y, w, h]`) from every sample's bars: a bar is what stays
/// black in all of them (a dark shot alone never crops the picture), ignored under 1 %.
#[must_use]
pub fn content_box(samples: &[[usize; 4]], w: usize, h: usize) -> [f64; 4] {
    if samples.is_empty() || w == 0 || h == 0 {
        return [0.0, 0.0, 1.0, 1.0];
    }
    let side = |k: usize, n: usize| {
        let b = samples.iter().map(|s| s[k]).min().unwrap_or(0);
        if (b as f64) < 0.01 * n as f64 { 0.0 } else { b as f64 / n as f64 }
    };
    let (t, b, l, r) = (side(0, h), side(1, h), side(2, w), side(3, w));
    [l, t, (1.0 - l - r).max(0.2), (1.0 - t - b).max(0.2)]
}

fn iou(a: [f32; 4], b: [f32; 4]) -> f32 {
    let x0 = a[0].max(b[0]);
    let y0 = a[1].max(b[1]);
    let x1 = (a[0] + a[2]).min(b[0] + b[2]);
    let y1 = (a[1] + a[3]).min(b[1] + b[3]);
    let i = (x1 - x0).max(0.0) * (y1 - y0).max(0.0);
    i / (a[2] * a[3] + b[2] * b[3] - i).max(1e-6)
}

/// The boxes of a sample that are not the subject's head (`head`, normalised).
#[must_use]
pub fn off_head(boxes: Vec<TextBox>, head: Option<[f32; 4]>) -> Vec<TextBox> {
    let Some(h) = head else { return boxes };
    boxes
        .into_iter()
        .filter(|b| {
            let (cx, cy) = (b.rect[0] + b.rect[2] / 2.0, b.rect[1] + b.rect[3] / 2.0);
            !(cx > h[0] && cx < h[0] + h[2] && cy > h[1] && cy < h[1] + h[3])
        })
        .collect()
}

/// Link the per-sample boxes into tracks: a box continues the run whose last box (at the
/// previous sample) it overlaps most; a run seen in one sample only is dropped; each run is
/// held over the frames around its samples (half a sample interval either side), cut to
/// `frames`. Returns the tracks, largest-lived first, named `source.text.<n>` from 1.
#[must_use]
pub fn link(samples: &[(usize, Vec<TextBox>)], every: usize, frames: usize) -> Vec<(String, Vec<TrackSample>)> {
    struct Run {
        last: usize,
        hits: Vec<(usize, TextBox)>,
    }
    let mut runs: Vec<Run> = Vec::new();
    for (k, (f, boxes)) in samples.iter().enumerate() {
        let mut taken = vec![false; runs.len()];
        for b in boxes {
            let best = runs
                .iter()
                .enumerate()
                .filter(|(j, r)| !taken[*j] && k > 0 && r.last + 1 == k)
                .map(|(j, r)| (j, iou(r.hits[r.hits.len() - 1].1.rect, b.rect)))
                .filter(|(_, o)| *o >= 0.3)
                .max_by(|a, b| a.1.total_cmp(&b.1));
            match best {
                Some((j, _)) => {
                    taken[j] = true;
                    runs[j].last = k;
                    runs[j].hits.push((*f, *b));
                }
                None => {
                    runs.push(Run { last: k, hits: vec![(*f, *b)] });
                    taken.push(true);
                }
            }
        }
    }
    runs.retain(|r| r.hits.len() >= 2);
    let weight = |r: &Run| r.hits.iter().map(|(_, b)| b.rect[2] * b.rect[3]).sum::<f32>();
    runs.sort_by(|a, b| weight(b).total_cmp(&weight(a)));
    runs.truncate(MAX_TRACKS);
    let half = every / 2;
    runs.iter()
        .enumerate()
        .map(|(n, r)| {
            let mut out = Vec::new();
            for (j, (f, b)) in r.hits.iter().enumerate() {
                let from = if j == 0 { f.saturating_sub(half) } else { *f };
                let to = match r.hits.get(j + 1) {
                    Some((g, _)) => *g,
                    None => (f + half + 1).min(frames),
                };
                for fr in from..to.min(frames) {
                    out.push(TrackSample { frame: fr as u32, rect: b.rect, conf: b.score });
                }
            }
            (format!("source.text.{}", n + 1), out)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn db_finds_a_word_and_drops_a_speck() {
        let (w, h) = (64, 32);
        let mut p = vec![0.0f32; w * h];
        for y in 10..16 {
            for x in 8..40 {
                p[y * w + x] = 0.9;
            }
        }
        p[2 * w + 60] = 0.95;
        let b = db_boxes(&p, w, h);
        assert_eq!(b.len(), 1, "{b:?}");
        let r = b[0].rect;
        // unclipped past the region on every side
        assert!(r[0] < 8.0 / 64.0 && r[0] + r[2] > 40.0 / 64.0 && r[1] < 10.0 / 32.0 && r[1] + r[3] > 16.0 / 32.0);
    }

    #[test]
    fn bars_must_hold_in_every_sample() {
        let c = content_box(&[[40, 40, 0, 0], [12, 40, 0, 0]], 1280, 720);
        assert!((c[1] - 12.0 / 720.0).abs() < 1e-9 && (c[3] - (1.0 - 52.0 / 720.0)).abs() < 1e-9);
        assert_eq!(content_box(&[[2, 0, 0, 0]], 1280, 720), [0.0, 0.0, 1.0, 1.0]);
    }

    #[test]
    fn a_logo_held_across_samples_is_one_track() {
        let logo = TextBox { rect: [0.02, 0.85, 0.1, 0.06], score: 0.9 };
        let cap = TextBox { rect: [0.3, 0.7, 0.2, 0.04], score: 0.8 };
        let flicker = TextBox { rect: [0.5, 0.2, 0.1, 0.1], score: 0.9 };
        let samples = vec![(0, vec![logo]), (15, vec![logo, cap, flicker]), (30, vec![logo, cap])];
        let t = link(&samples, 15, 40);
        assert_eq!(t.len(), 2, "the one-sample flicker is dropped: {t:?}");
        assert_eq!(t[0].0, "source.text.1");
        assert_eq!(t[0].1.first().map(|s| s.frame), Some(0));
        assert_eq!(t[0].1.last().map(|s| s.frame), Some(37));
        // the caption: from half an interval before its first sample to after its last
        assert_eq!(t[1].1.first().map(|s| s.frame), Some(8));
        assert_eq!(t[1].1.last().map(|s| s.frame), Some(37));
        assert!(off_head(vec![flicker], Some([0.45, 0.15, 0.2, 0.2])).is_empty());
    }
}
