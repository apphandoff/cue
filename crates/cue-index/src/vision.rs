//! Image measurements for stages 5, 6 and 8: luma planes, histograms, edges, block-matching
//! optical flow with a global camera model, and flow warping. Deterministic and integer-exact
//! where it matters (block SAD), so an index computed twice is the same index.

use cue_contracts::media::{CpuFrame, PixelFormat};

/// A single-channel plane, row-major, values 0–1.
#[derive(Debug, Clone, PartialEq)]
pub struct Plane {
    pub w: usize,
    pub h: usize,
    pub v: Vec<f32>,
}

impl Plane {
    #[must_use]
    pub fn new(w: usize, h: usize) -> Plane {
        Plane { w, h, v: vec![0.0; w * h] }
    }

    #[must_use]
    pub fn at(&self, x: isize, y: isize) -> f32 {
        let x = x.clamp(0, self.w as isize - 1) as usize;
        let y = y.clamp(0, self.h as isize - 1) as usize;
        self.v[y * self.w + x]
    }

    /// Bilinear sample at continuous pixel coordinates (centres at integers).
    #[must_use]
    pub fn sample(&self, x: f32, y: f32) -> f32 {
        let (x0, y0) = (x.floor(), y.floor());
        let (fx, fy) = (x - x0, y - y0);
        let (x0, y0) = (x0 as isize, y0 as isize);
        let a = self.at(x0, y0) * (1.0 - fx) + self.at(x0 + 1, y0) * fx;
        let b = self.at(x0, y0 + 1) * (1.0 - fx) + self.at(x0 + 1, y0 + 1) * fx;
        a * (1.0 - fy) + b * fy
    }

    /// Box-downsample by an integer factor.
    #[must_use]
    pub fn down(&self, f: usize) -> Plane {
        let (w, h) = (self.w / f, self.h / f);
        let mut o = Plane::new(w, h);
        let n = (f * f) as f32;
        for y in 0..h {
            for x in 0..w {
                let mut s = 0.0;
                for dy in 0..f {
                    let row = (y * f + dy) * self.w + x * f;
                    s += self.v[row..row + f].iter().sum::<f32>();
                }
                o.v[y * w + x] = s / n;
            }
        }
        o
    }

    /// Resample to `w × h` (bilinear, pixel-centre aligned).
    #[must_use]
    pub fn resize(&self, w: usize, h: usize) -> Plane {
        let mut o = Plane::new(w, h);
        let (sx, sy) = (self.w as f32 / w as f32, self.h as f32 / h as f32);
        for y in 0..h {
            for x in 0..w {
                o.v[y * w + x] = self.sample((x as f32 + 0.5) * sx - 0.5, (y as f32 + 0.5) * sy - 0.5);
            }
        }
        o
    }
}

/// The luma of a decoded frame (NV12 Y plane, or BT.709 luma of RGBA8), 0–1.
#[must_use]
pub fn luma(f: &CpuFrame) -> Plane {
    let (w, h) = (f.desc.w as usize, f.desc.h as usize);
    let mut p = Plane::new(w, h);
    match f.desc.format {
        PixelFormat::Nv12 => {
            for (o, y) in p.v.iter_mut().zip(&f.data[..w * h]) {
                *o = ((f32::from(*y) - 16.0) / 219.0).clamp(0.0, 1.0);
            }
        }
        _ => {
            let st = f.stride as usize;
            for y in 0..h {
                for x in 0..w {
                    let i = y * st + x * 4;
                    let (r, g, b) = (f32::from(f.data[i]), f32::from(f.data[i + 1]), f32::from(f.data[i + 2]));
                    p.v[y * w + x] = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255.0;
                }
            }
        }
    }
    p
}

/// RGB of a decoded frame at `(x, y)`, 0–1 (BT.709 decode of NV12).
#[must_use]
pub fn rgb_at(f: &CpuFrame, x: usize, y: usize) -> [f32; 3] {
    let w = f.desc.w as usize;
    match f.desc.format {
        PixelFormat::Nv12 => {
            let h = f.desc.h as usize;
            let yy = (f32::from(f.data[y * w + x]) - 16.0) / 219.0;
            let c = w * h + (y / 2) * w + (x / 2) * 2;
            let cb = (f32::from(f.data[c]) - 128.0) / 224.0;
            let cr = (f32::from(f.data[c + 1]) - 128.0) / 224.0;
            let r = yy + 1.5748 * cr;
            let b = yy + 1.8556 * cb;
            let g = (yy - 0.2126 * r - 0.0722 * b) / 0.7152;
            [r.clamp(0.0, 1.0), g.clamp(0.0, 1.0), b.clamp(0.0, 1.0)]
        }
        _ => {
            let i = y * f.stride as usize + x * 4;
            [f32::from(f.data[i]) / 255.0, f32::from(f.data[i + 1]) / 255.0, f32::from(f.data[i + 2]) / 255.0]
        }
    }
}

/// A 64-bin normalised luma histogram.
#[must_use]
pub fn histogram(p: &Plane) -> [f32; 64] {
    let mut h = [0.0f32; 64];
    for v in &p.v {
        h[((v * 63.999) as usize).min(63)] += 1.0;
    }
    let n = p.v.len().max(1) as f32;
    for b in &mut h {
        *b /= n;
    }
    h
}

/// Histogram distance (half the L1 distance: 0 identical, 1 disjoint).
#[must_use]
pub fn hist_distance(a: &[f32; 64], b: &[f32; 64]) -> f32 {
    0.5 * a.iter().zip(b).map(|(x, y)| (x - y).abs()).sum::<f32>()
}

/// Shannon entropy of a histogram in bits, divided by 6 (64 bins): 0–1.
#[must_use]
pub fn entropy(h: &[f32; 64]) -> f32 {
    -h.iter().filter(|p| **p > 0.0).map(|p| p * p.log2()).sum::<f32>() / 6.0
}

/// Sobel edge map: a pixel is an edge when its gradient magnitude exceeds `t`.
#[must_use]
pub fn edges(p: &Plane, t: f32) -> Vec<bool> {
    let mut e = vec![false; p.w * p.h];
    for y in 0..p.h as isize {
        for x in 0..p.w as isize {
            let gx = p.at(x + 1, y - 1) + 2.0 * p.at(x + 1, y) + p.at(x + 1, y + 1)
                - p.at(x - 1, y - 1)
                - 2.0 * p.at(x - 1, y)
                - p.at(x - 1, y + 1);
            let gy = p.at(x - 1, y + 1) + 2.0 * p.at(x, y + 1) + p.at(x + 1, y + 1)
                - p.at(x - 1, y - 1)
                - 2.0 * p.at(x, y - 1)
                - p.at(x + 1, y - 1);
            e[y as usize * p.w + x as usize] = (gx * gx + gy * gy).sqrt() > t;
        }
    }
    e
}

/// The edge change ratio between two edge maps (Zabih et al.): the larger of the fractions of
/// entering and exiting edge pixels, each dilated by one pixel.
#[must_use]
pub fn edge_change(a: &[bool], b: &[bool], w: usize, h: usize) -> f32 {
    let dil = |e: &[bool]| -> Vec<bool> {
        let mut d = e.to_vec();
        for y in 0..h {
            for x in 0..w {
                if e[y * w + x] {
                    for (dx, dy) in [(-1, 0), (1, 0), (0, -1), (0, 1)] {
                        let (nx, ny) = (x as isize + dx, y as isize + dy);
                        if nx >= 0 && ny >= 0 && (nx as usize) < w && (ny as usize) < h {
                            d[ny as usize * w + nx as usize] = true;
                        }
                    }
                }
            }
        }
        d
    };
    let (da, db) = (dil(a), dil(b));
    let na = a.iter().filter(|v| **v).count().max(1) as f32;
    let nb = b.iter().filter(|v| **v).count().max(1) as f32;
    let exiting = a.iter().zip(&db).filter(|(x, y)| **x && !**y).count() as f32 / na;
    let entering = b.iter().zip(&da).filter(|(x, y)| **x && !**y).count() as f32 / nb;
    exiting.max(entering)
}

/// A block motion field: per block, the displacement from the previous frame to this one
/// (pixels of the plane it was computed on) and its match confidence 0–1.
#[derive(Debug, Clone, PartialEq)]
pub struct Flow {
    pub bw: usize,
    pub bh: usize,
    pub block: usize,
    pub w: usize,
    pub h: usize,
    pub v: Vec<[f32; 2]>,
    pub conf: Vec<f32>,
}

/// Block-matching flow (full search with sub-pixel parabolic refinement) of `cur` against `prev`.
/// Textureless blocks get low confidence instead of a guess. Rows of blocks run in parallel;
/// each block is independent, so the result is identical on any core count.
#[must_use]
pub fn block_flow(prev: &Plane, cur: &Plane, block: usize, radius: isize) -> Flow {
    let (bw, bh) = (cur.w / block, cur.h / block);
    let threads = std::thread::available_parallelism().map_or(4, std::num::NonZero::get).min(bh.max(1));
    let rows_per = bh.div_ceil(threads.max(1)).max(1);
    let mut rows: Vec<Vec<([f32; 2], f32)>> = Vec::with_capacity(bh);
    std::thread::scope(|sc| {
        let handles: Vec<_> = (0..bh)
            .step_by(rows_per)
            .map(|y0| {
                sc.spawn(move || {
                    (y0..(y0 + rows_per).min(bh))
                        .map(|by| (0..bw).map(|bx| match_block(prev, cur, bx, by, block, radius)).collect::<Vec<_>>())
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        for h in handles {
            // a panicking worker is a bug in this module; surface it as empty rows, never UB
            rows.extend(h.join().unwrap_or_default());
        }
    });
    let mut v = Vec::with_capacity(bw * bh);
    let mut conf = Vec::with_capacity(bw * bh);
    for (d, c) in rows.into_iter().flatten() {
        v.push(d);
        conf.push(c);
    }
    // a lost worker leaves the field short: pad as unknown motion
    v.resize(bw * bh, [0.0, 0.0]);
    conf.resize(bw * bh, 0.0);
    Flow { bw, bh, block, w: cur.w, h: cur.h, v, conf }
}

/// One block's displacement and confidence.
fn match_block(prev: &Plane, cur: &Plane, bx: usize, by: usize, block: usize, radius: isize) -> ([f32; 2], f32) {
    let (x0, y0) = ((bx * block) as isize, (by * block) as isize);
    let inside = |dx: isize, dy: isize| {
        x0 - dx >= 0
            && y0 - dy >= 0
            && x0 - dx + block as isize <= prev.w as isize
            && y0 - dy + block as isize <= prev.h as isize
    };
    let sad = |dx: isize, dy: isize| -> f32 {
        let mut s = 0.0;
        if inside(dx, dy) {
            for y in 0..block {
                let cr = (y0 as usize + y) * cur.w + x0 as usize;
                let pr = ((y0 - dy) as usize + y) * prev.w + (x0 - dx) as usize;
                for x in 0..block {
                    s += (cur.v[cr + x] - prev.v[pr + x]).abs();
                }
            }
        } else {
            for y in 0..block as isize {
                for x in 0..block as isize {
                    s += (cur.at(x0 + x, y0 + y) - prev.at(x0 + x - dx, y0 + y - dy)).abs();
                }
            }
        }
        s
    };
    let zero = sad(0, 0);
    let mut best = (0isize, 0isize, zero);
    for dy in -radius..=radius {
        for dx in -radius..=radius {
            if dx == 0 && dy == 0 {
                continue;
            }
            let s = sad(dx, dy);
            // ties keep the earlier (and the zero) motion: deterministic, favours stillness
            if s < best.2 - 1e-6 {
                best = (dx, dy, s);
            }
        }
    }
    let (dx, dy, s0) = best;
    let sub = |m: f32, p: f32| {
        let den = m - 2.0 * s0 + p;
        if den > 1e-6 { (0.5 * (m - p) / den).clamp(-0.5, 0.5) } else { 0.0 }
    };
    let fx = if dx.abs() < radius { sub(sad(dx - 1, dy), sad(dx + 1, dy)) } else { 0.0 };
    let fy = if dy.abs() < radius { sub(sad(dx, dy - 1), sad(dx, dy + 1)) } else { 0.0 };
    // texture: the block's mean absolute deviation; fit: how good the best match is;
    // distinct: how much better it is than standing still
    let n = (block * block) as f32;
    let mut mean = 0.0;
    for y in 0..block as isize {
        for x in 0..block as isize {
            mean += cur.at(x0 + x, y0 + y);
        }
    }
    mean /= n;
    let mut dev = 0.0;
    for y in 0..block as isize {
        for x in 0..block as isize {
            dev += (cur.at(x0 + x, y0 + y) - mean).abs();
        }
    }
    let texture = (dev / n / 0.04).min(1.0);
    let fit = 1.0 - (s0 / n / 0.08).min(1.0);
    let distinct = if zero > 1e-6 { ((zero - s0) / zero).clamp(0.0, 1.0) } else { 0.0 };
    let c = texture * fit * if dx == 0 && dy == 0 { 1.0 } else { 0.5 + 0.5 * distinct };
    ([dx as f32 + fx, dy as f32 + fy], c)
}

impl Flow {
    /// The flow at a pixel (bilinear over block centres).
    #[must_use]
    pub fn at(&self, x: f32, y: f32) -> [f32; 2] {
        let gx = (x / self.block as f32 - 0.5).clamp(0.0, (self.bw - 1) as f32);
        let gy = (y / self.block as f32 - 0.5).clamp(0.0, (self.bh - 1) as f32);
        let (x0, y0) = (gx.floor() as usize, gy.floor() as usize);
        let (x1, y1) = ((x0 + 1).min(self.bw - 1), (y0 + 1).min(self.bh - 1));
        let (fx, fy) = (gx - x0 as f32, gy - y0 as f32);
        let g = |x: usize, y: usize| self.v[y * self.bw + x];
        let mut o = [0.0f32; 2];
        for (k, ok) in o.iter_mut().enumerate() {
            let a = g(x0, y0)[k] * (1.0 - fx) + g(x1, y0)[k] * fx;
            let b = g(x0, y1)[k] * (1.0 - fx) + g(x1, y1)[k] * fx;
            *ok = a * (1.0 - fy) + b * fy;
        }
        o
    }

    /// The confidence at a pixel (nearest block).
    #[must_use]
    pub fn conf_at(&self, x: f32, y: f32) -> f32 {
        let bx = ((x / self.block as f32) as usize).min(self.bw - 1);
        let by = ((y / self.block as f32) as usize).min(self.bh - 1);
        self.conf[by * self.bw + bx]
    }

    /// The camera: a robust similarity fit (translation + zoom about the centre) over confident
    /// blocks, `weights` excluding the subject when given. Returns `(dx, dy, zoom)` in pixels and
    /// relative scale per frame.
    #[must_use]
    pub fn camera(&self, exclude: Option<&dyn Fn(usize, usize) -> bool>) -> (f32, f32, f32) {
        let (cx, cy) = (self.w as f32 / 2.0, self.h as f32 / 2.0);
        let mut pts = Vec::new();
        for by in 0..self.bh {
            for bx in 0..self.bw {
                let i = by * self.bw + bx;
                if self.conf[i] < 0.2 || exclude.is_some_and(|f| f(bx, by)) {
                    continue;
                }
                let px = (bx as f32 + 0.5) * self.block as f32 - cx;
                let py = (by as f32 + 0.5) * self.block as f32 - cy;
                pts.push((px, py, self.v[i][0], self.v[i][1]));
            }
        }
        if pts.len() < 4 {
            return (0.0, 0.0, 0.0);
        }
        let med = |mut v: Vec<f32>| {
            v.sort_by(f32::total_cmp);
            v[v.len() / 2]
        };
        let tx = med(pts.iter().map(|p| p.2).collect());
        let ty = med(pts.iter().map(|p| p.3).collect());
        // zoom: median of the radial residual over the radius
        let z: Vec<f32> = pts
            .iter()
            .filter(|p| p.0.hypot(p.1) > self.block as f32 * 2.0)
            .map(|p| ((p.2 - tx) * p.0 + (p.3 - ty) * p.1) / (p.0 * p.0 + p.1 * p.1))
            .collect();
        let zoom = if z.len() >= 4 { med(z) } else { 0.0 };
        (tx, ty, zoom)
    }

    /// The residual (non-camera) motion of each block.
    #[must_use]
    pub fn residual(&self, cam: (f32, f32, f32)) -> Vec<f32> {
        let (cx, cy) = (self.w as f32 / 2.0, self.h as f32 / 2.0);
        (0..self.bh)
            .flat_map(|by| (0..self.bw).map(move |bx| (bx, by)))
            .map(|(bx, by)| {
                let i = by * self.bw + bx;
                let px = (bx as f32 + 0.5) * self.block as f32 - cx;
                let py = (by as f32 + 0.5) * self.block as f32 - cy;
                let ex = cam.0 + cam.2 * px;
                let ey = cam.1 + cam.2 * py;
                (self.v[i][0] - ex).hypot(self.v[i][1] - ey)
            })
            .collect()
    }
}

/// Warp the previous frame's plane into the current frame: `out(x) = prev(x − flow(x))`.
#[must_use]
pub fn warp(prev: &Plane, flow: &Flow) -> Plane {
    let sx = flow.w as f32 / prev.w as f32;
    let sy = flow.h as f32 / prev.h as f32;
    let mut o = Plane::new(prev.w, prev.h);
    for y in 0..prev.h {
        for x in 0..prev.w {
            let d = flow.at((x as f32 + 0.5) * sx, (y as f32 + 0.5) * sy);
            o.v[y * prev.w + x] = prev.sample(x as f32 - d[0] / sx, y as f32 - d[1] / sy);
        }
    }
    o
}

#[cfg(test)]
mod tests {
    use super::*;

    fn texture(w: usize, h: usize, ox: f32, oy: f32) -> Plane {
        let mut p = Plane::new(w, h);
        for y in 0..h {
            for x in 0..w {
                let (fx, fy) = (x as f32 - ox, y as f32 - oy);
                p.v[y * w + x] = 0.5 + 0.25 * (fx * 0.37).sin() * (fy * 0.23).cos() + 0.2 * ((fx + fy) * 0.11).sin();
            }
        }
        p
    }

    #[test]
    fn flow_recovers_a_pan_and_warp_undoes_it() {
        let a = texture(96, 128, 0.0, 0.0);
        let b = texture(96, 128, 3.0, -2.0);
        let f = block_flow(&a, &b, 8, 6);
        let (tx, ty, z) = f.camera(None);
        assert!((tx - 3.0).abs() < 0.3 && (ty + 2.0).abs() < 0.3 && z.abs() < 0.01, "{tx} {ty} {z}");
        let w = warp(&a, &f);
        let err: f32 = (16..112)
            .flat_map(|y| (16..80).map(move |x| (x, y)))
            .map(|(x, y)| (w.v[y * 96 + x] - b.v[y * 96 + x]).abs())
            .sum::<f32>()
            / (96.0 * 64.0);
        assert!(err < 0.01, "{err}");
    }

    #[test]
    fn a_cut_moves_the_histogram_and_edges() {
        let a = texture(64, 64, 0.0, 0.0);
        let mut b = Plane::new(64, 64);
        for (i, v) in b.v.iter_mut().enumerate() {
            *v = if (i / 64) < 32 { 0.1 } else { 0.9 };
        }
        assert!(hist_distance(&histogram(&a), &histogram(&b)) > 0.5);
        assert!(edge_change(&edges(&a, 0.3), &edges(&b, 0.3), 64, 64) > 0.5);
        assert!(hist_distance(&histogram(&a), &histogram(&a)) < 1e-6);
    }
}
