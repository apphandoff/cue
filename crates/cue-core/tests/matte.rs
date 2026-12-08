//! The matte at composite time (01 §15) on the real device, against a ground truth: a subject
//! with hair-like strands composited over a saturated background at full resolution, and the
//! index-like half-resolution matte of it (box-downsampled, slightly blurred). The guided filter
//! must restore the full-resolution edge better than bilinear upsampling, and decontamination must
//! pull edge colours back toward the true foreground.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

#[path = "../../cue-doc/tests/common/mod.rs"]
mod common;

use common::root;
use cue_contracts::media::{CpuFrame, FrameDesc, PixelFormat};
use cue_contracts::time::Ticks;
use cue_core::compositor::{Engine, srgb_encode};

const W: u32 = 384;
const H: u32 = 384;

fn srgb_decode(v: f32) -> f32 {
    if v <= 0.04045 { v / 12.92 } else { ((v + 0.055) / 1.055).powf(2.4) }
}

/// Ground-truth alpha: a soft-edged head with thin strands radiating out of it.
fn alpha_gt(x: f32, y: f32) -> f32 {
    let (cx, cy) = (W as f32 * 0.5, H as f32 * 0.55);
    let (dx, dy) = (x - cx, y - cy);
    let r = (dx * dx + dy * dy).sqrt();
    let disc = (110.0 - r).clamp(-0.5, 0.5) + 0.5;
    // strands: 1.5 px wide spokes from r=110 to r=160
    let ang = dy.atan2(dx);
    let k = (ang * 24.0 / std::f32::consts::TAU).fract().abs();
    let spoke_w = (0.5 - (k - 0.5).abs()) * std::f32::consts::TAU / 24.0 * r; // px from spoke centre
    let strand = if (110.0..160.0).contains(&r) { (1.25 - spoke_w).clamp(0.0, 1.0) * 0.9 } else { 0.0 };
    disc.max(strand)
}

const FG: [f32; 3] = [0.62, 0.30, 0.20]; // linear skin/hair tone
const BG: [f32; 3] = [0.05, 0.55, 0.85]; // linear saturated cyan backdrop: maximal spill

fn scene() -> (CpuFrame, CpuFrame, Vec<f32>) {
    let mut rgba = Vec::with_capacity((W * H * 4) as usize);
    let mut gt = Vec::with_capacity((W * H) as usize);
    for y in 0..H {
        for x in 0..W {
            let a = alpha_gt(x as f32 + 0.5, y as f32 + 0.5);
            gt.push(a);
            for c in 0..3 {
                let v = a * FG[c] + (1.0 - a) * BG[c];
                rgba.push((srgb_encode(v) * 255.0).round() as u8);
            }
            rgba.push(255);
        }
    }
    // the index's matte: 2× box downsample, then a 3-tap blur (half-resolution inference is soft)
    let (lw, lh) = (W / 2, H / 2);
    let mut low = vec![0f32; (lw * lh) as usize];
    for y in 0..lh {
        for x in 0..lw {
            let mut s = 0.0;
            for (ox, oy) in [(0, 0), (1, 0), (0, 1), (1, 1)] {
                s += gt[((2 * y + oy) * W + 2 * x + ox) as usize];
            }
            low[(y * lw + x) as usize] = s / 4.0;
        }
    }
    let mut blur = low.clone();
    for y in 1..lh - 1 {
        for x in 1..lw - 1 {
            let i = (y * lw + x) as usize;
            blur[i] = (low[i] * 4.0 + low[i - 1] + low[i + 1] + low[i - lw as usize] + low[i + lw as usize]) / 8.0;
        }
    }
    let matte = CpuFrame {
        desc: FrameDesc { w: lw, h: lh, format: PixelFormat::R8 },
        stride: lw,
        pts: Ticks::ZERO,
        data: blur.iter().map(|a| (a * 255.0).round() as u8).collect(),
    };
    let footage = CpuFrame {
        desc: FrameDesc { w: W, h: H, format: PixelFormat::Rgba8 },
        stride: W * 4,
        pts: Ticks::ZERO,
        data: rgba,
    };
    (footage, matte, gt)
}

fn bilinear_up(m: &CpuFrame, x: u32, y: u32) -> f32 {
    let (lw, lh) = (m.desc.w as f32, m.desc.h as f32);
    let px = ((x as f32 + 0.5) * lw / W as f32 - 0.5).clamp(0.0, lw - 1.0);
    let py = ((y as f32 + 0.5) * lh / H as f32 - 0.5).clamp(0.0, lh - 1.0);
    let (x0, y0) = (px.floor() as u32, py.floor() as u32);
    let (x1, y1) = ((x0 + 1).min(m.desc.w - 1), (y0 + 1).min(m.desc.h - 1));
    let (fx, fy) = (px - px.floor(), py - py.floor());
    let at = |x: u32, y: u32| f32::from(m.data[(y * m.stride + x) as usize]) / 255.0;
    let top = at(x0, y0) * (1.0 - fx) + at(x1, y0) * fx;
    let bot = at(x0, y1) * (1.0 - fx) + at(x1, y1) * fx;
    top * (1.0 - fy) + bot * fy
}

#[test]
fn guided_filter_restores_edges_and_decontaminates_spill() {
    let mut e = Engine::new(&root().join("library")).expect("a GPU adapter and the library");
    let (footage, matte, gt) = scene();
    let out = e.refine_matte(&footage, &matte).unwrap();
    assert_eq!(out.len(), (W * H) as usize);
    // edge region: ground truth strictly between 0 and 1, or within 3 px of such a pixel
    let edge: Vec<usize> = (0..(W * H) as usize)
        .filter(|&i| {
            let (x, y) = ((i as u32 % W) as i32, (i as u32 / W) as i32);
            (-3..=3).any(|dy| {
                (-3..=3).any(|dx| {
                    let (u, v) = (x + dx, y + dy);
                    u >= 0 && v >= 0 && u < W as i32 && v < H as i32 && {
                        let a = gt[(v as u32 * W + u as u32) as usize];
                        a > 0.01 && a < 0.99
                    }
                })
            })
        })
        .collect();
    assert!(edge.len() > 5000);
    let (mut e_guided, mut e_bil) = (0.0f64, 0.0f64);
    for &i in &edge {
        let (x, y) = (i as u32 % W, i as u32 / W);
        e_guided += f64::from((out[i][3] - gt[i]).abs());
        e_bil += f64::from((bilinear_up(&matte, x, y) - gt[i]).abs());
    }
    let n = edge.len() as f64;
    eprintln!("edge alpha MAE: guided {:.4}, bilinear {:.4}", e_guided / n, e_bil / n);
    assert!(e_guided < e_bil * 0.75, "the guided filter restores the edge");
    // spill: where the subject is partially transparent, the observed colour carries the
    // backdrop; the decontaminated colour must sit much closer to the true foreground
    let (mut d_raw, mut d_fix, mut m) = (0.0f64, 0.0f64, 0.0f64);
    for &i in &edge {
        if !(0.25..0.9).contains(&gt[i]) {
            continue;
        }
        let px = &footage.data[i * 4..i * 4 + 3];
        let dist = |c: [f32; 3]| (0..3).map(|k| f64::from((c[k] - FG[k]).powi(2))).sum::<f64>().sqrt();
        d_raw += dist([0, 1, 2].map(|k| srgb_decode(f32::from(px[k]) / 255.0)));
        d_fix += dist([out[i][0], out[i][1], out[i][2]]);
        m += 1.0;
    }
    eprintln!("edge colour distance to true foreground: observed {:.4}, decontaminated {:.4}", d_raw / m, d_fix / m);
    assert!(m > 500.0);
    assert!(d_fix < d_raw * 0.5, "decontamination removes the backdrop's spill");
    // interior and exterior are untouched
    let centre = ((H as f32 * 0.55) as u32 * W + W / 2) as usize;
    assert!(out[centre][3] > 0.99 && out[0][3] < 0.01);
    // deterministic
    let again = e.refine_matte(&footage, &matte).unwrap();
    assert!(out.iter().zip(&again).all(|(a, b)| a == b));
}
