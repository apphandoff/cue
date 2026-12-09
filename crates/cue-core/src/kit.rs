//! Rasters for the craft kit (01 §9): computed vector paths with the §9.3 props (trim, dash,
//! taper, ticks, facets, a drawing head) and the engine-native pieces (torn tape, frame
//! moulding, glass sheen, air particles, odometer digits, the typing cursor).
//!
//! Everything is drawn white (coverage, shading in grey) by `vello_cpu` and tinted by the card
//! shader with the node's palette token, so a kit piece can never leave the template's palette.
//! Every random choice comes from a seed; time enters only as an argument, so a frame is a pure
//! function of (piece, t) (00 invariant 3).

use cue_contracts::doc::node::VectorProps;
use cue_doc::ir::AirKind;
use vello_cpu::kurbo::{Affine, BezPath, Cap, Circle, Join, ParamCurve, ParamCurveArclen, Point, Rect, Shape, Stroke};
use vello_cpu::peniko::{Blob, Color, FontData, Gradient};
use vello_cpu::{RenderContext, Resources};

use crate::fonts::ShapedLine;
use crate::raster::{Raster, finish, trim};

/// `width` and `dash` units: 1 = 1/900 of the frame height (the generator shapes' scale).
pub const WIDTH_UNIT: f64 = 1.0 / 900.0;

/// The largest raster edge a kit piece gets (longer pieces are drawn at a lower density).
const MAX_EDGE: f64 = 4096.0;

/// A rasterised piece and where its card sits, in frame heights relative to the node position.
#[derive(Debug, Clone)]
pub struct Placed {
    pub raster: Raster,
    pub center: [f64; 2],
    pub size: [f64; 2],
}

fn grey(v: f64, a: f64) -> Color {
    let v = v.clamp(0.0, 1.0) as f32;
    Color::new([v, v, v, a.clamp(0.0, 1.0) as f32])
}

/// A unit value from a seed and an index.
fn unit(s: u64, i: u64) -> f64 {
    let mut x = s ^ i.wrapping_mul(0x9e37_79b9_7f4a_7c15);
    x ^= x >> 33;
    x = x.wrapping_mul(0xff51_afd7_ed55_8ccd);
    x ^= x >> 33;
    (x >> 11) as f64 / (1u64 << 53) as f64
}

/// The pixel frame of a piece: frame-height units (y up, around the node) → raster pixels.
#[derive(Debug, Clone, Copy)]
struct Frame {
    x0: f64,
    y1: f64,
    ppu: f64,
    w: u32,
    h: u32,
}

impl Frame {
    /// A frame covering `[x0, x1] × [y0, y1]` (units) at `ppu` pixels per unit, capped.
    fn new(x0: f64, y0: f64, x1: f64, y1: f64, ppu: f64) -> Frame {
        let (bw, bh) = ((x1 - x0).max(1e-4), (y1 - y0).max(1e-4));
        let ppu = ppu.min(MAX_EDGE / bw.max(bh));
        Frame {
            x0,
            y1,
            ppu,
            w: (bw * ppu).ceil().clamp(1.0, MAX_EDGE) as u32,
            h: (bh * ppu).ceil().clamp(1.0, MAX_EDGE) as u32,
        }
    }
    fn px(&self, p: [f64; 2]) -> Point {
        Point::new((p[0] - self.x0) * self.ppu, (self.y1 - p[1]) * self.ppu)
    }
    fn placed(&self, raster: Raster) -> Placed {
        let (w, h) = (f64::from(self.w) / self.ppu, f64::from(self.h) / self.ppu);
        Placed { raster, center: [self.x0 + w / 2.0, self.y1 - h / 2.0], size: [w, h] }
    }
    fn ctx(&self) -> RenderContext {
        RenderContext::new(self.w as u16, self.h as u16)
    }
}

/// Imported line art (`shape import=`, an `@res:illustrations/…` SVG, 06 §3): every
/// `<path d=…>` of the file in document order, y-down SVG user units.
#[derive(Debug, Clone)]
pub struct VectorArt {
    /// The viewBox: `[min-x, min-y, width, height]`.
    pub view: [f64; 4],
    pub paths: Vec<BezPath>,
}

fn attr<'a>(tag: &'a str, name: &str) -> Option<&'a str> {
    let mut rest = tag;
    loop {
        let i = rest.find(name)?;
        let before = rest[..i].chars().last();
        let after = &rest[i + name.len()..];
        let after = after.trim_start();
        if before.is_some_and(char::is_whitespace) && after.starts_with('=') {
            let v = after[1..].trim_start();
            let q = v.chars().next()?;
            if q == '"' || q == '\'' {
                let end = v[1..].find(q)?;
                return Some(&v[1..=end]);
            }
            return None;
        }
        rest = &rest[i + name.len()..];
    }
}

/// Parse an illustration: the root `<svg>`'s viewBox (or width/height) and its `<path d>`
/// elements. Transforms and non-path primitives are refused rather than silently dropped:
/// curated art is flattened to plain paths before it enters `resources/`.
///
/// # Errors
/// No `<svg>` root, no viewBox/size, a malformed `d`, a `transform`, or no paths at all.
pub fn parse_svg(src: &str) -> Result<VectorArt, String> {
    let open = src.find("<svg").ok_or("not an SVG: no <svg> root")?;
    let close = src[open..].find('>').ok_or("unterminated <svg> tag")? + open;
    let root = &src[open..close];
    let view = if let Some(vb) = attr(root, "viewBox") {
        let n: Vec<f64> = vb.split([' ', ',']).filter(|t| !t.is_empty()).filter_map(|t| t.parse().ok()).collect();
        match n.as_slice() {
            [x, y, w, h] if *w > 0.0 && *h > 0.0 => [*x, *y, *w, *h],
            _ => return Err(format!("viewBox {vb:?} is not four numbers with a positive size")),
        }
    } else {
        let num = |k: &str| attr(root, k).and_then(|v| v.trim_end_matches("px").parse::<f64>().ok());
        match (num("width"), num("height")) {
            (Some(w), Some(h)) if w > 0.0 && h > 0.0 => [0.0, 0.0, w, h],
            _ => return Err("the <svg> root has no viewBox and no width/height".into()),
        }
    };
    let body = &src[close..];
    if body.contains("transform=") || attr(root, "transform").is_some() {
        return Err("transforms are not supported: flatten the illustration to plain paths".into());
    }
    for prim in ["<rect", "<circle", "<ellipse", "<line", "<polyline", "<polygon", "<text", "<image"] {
        if body.contains(prim) {
            return Err(format!("{prim}> is not a path: convert the illustration's shapes to <path d>"));
        }
    }
    let mut paths = Vec::new();
    let mut rest = body;
    while let Some(i) = rest.find("<path") {
        let end = rest[i..].find('>').ok_or("unterminated <path> tag")? + i;
        let tag = &rest[i..end];
        let d = attr(tag, "d").ok_or("a <path> without d")?;
        let p =
            BezPath::from_svg(d).map_err(|e| format!("path d {:?}…: {e}", d.chars().take(24).collect::<String>()))?;
        if p.elements().len() > 1 {
            paths.push(p);
        }
        rest = &rest[end..];
    }
    if paths.is_empty() {
        return Err("the illustration has no drawable <path>".into());
    }
    Ok(VectorArt { view, paths })
}

/// Split a path into its subpaths (each starts at a move-to).
fn subpaths(p: &BezPath) -> Vec<BezPath> {
    let mut out: Vec<BezPath> = Vec::new();
    for el in p.elements() {
        if matches!(el, vello_cpu::kurbo::PathEl::MoveTo(_)) || out.is_empty() {
            out.push(BezPath::new());
        }
        if let Some(last) = out.last_mut() {
            last.push(*el);
        }
    }
    out.retain(|s| s.elements().len() > 1);
    out
}

/// Draw-on across many subpaths: the visible fraction of the total length, in document order,
/// never bridging the gap between one stroke and the next.
fn trim_strokes(strokes: &[BezPath], a: f64, b: f64) -> BezPath {
    let lens: Vec<f64> = strokes.iter().map(|s| s.segments().map(|g| g.arclen(1e-3)).sum::<f64>()).collect();
    let total: f64 = lens.iter().sum();
    let (a, b) = (a.clamp(0.0, 1.0) * total, b.clamp(0.0, 1.0) * total);
    let mut out = BezPath::new();
    let mut acc = 0.0;
    for (s, l) in strokes.iter().zip(lens) {
        let (s0, s1) = (acc, acc + l);
        acc = s1;
        if s1 <= a || s0 >= b || l <= 0.0 {
            continue;
        }
        let part = trim(s, ((a - s0) / l).clamp(0.0, 1.0), ((b - s0) / l).clamp(0.0, 1.0));
        for el in part.elements() {
            out.push(*el);
        }
    }
    out
}

/// The span of an imported illustration's longer viewBox side, in frame heights (before the
/// node's scale).
pub const ART_SPAN: f64 = 0.6;

/// Rasterise imported line art: fitted so the viewBox's longer side spans [`ART_SPAN`] frame
/// heights, centred on the node; stroked with round caps (filled when asked); `trim` draws it on.
#[must_use]
#[allow(clippy::too_many_arguments)]
pub fn import_shape(
    art: &VectorArt,
    v: &VectorProps,
    fill: bool,
    stroke: bool,
    trim_range: (f64, f64),
    dash_offset: f64,
    frame_px: f64,
) -> Placed {
    let [vx, vy, vw, vh] = art.view;
    let k = ART_SPAN / vw.max(vh);
    let (cx, cy) = (vx + vw / 2.0, vy + vh / 2.0);
    // SVG user units (y down) → node units (y up, centred)
    let to_units = Affine::new([k, 0.0, 0.0, -k, -cx * k, cy * k]);
    let strokes: Vec<BezPath> = art.paths.iter().flat_map(subpaths).map(|p| to_units * p).collect();
    let width = v.width.unwrap_or(2.0) * WIDTH_UNIT;
    let pad = width * 2.0 + 0.01;
    let (hw, hh) = (vw * k / 2.0, vh * k / 2.0);
    let f = Frame::new(-hw - pad, -hh - pad, hw + pad, hh + pad, frame_px);
    let to_px = Affine::new([f.ppu, 0.0, 0.0, -f.ppu, -f.x0 * f.ppu, f.y1 * f.ppu]);
    let px: Vec<BezPath> = strokes.iter().map(|p| to_px * p).collect();
    let mut ctx = f.ctx();
    let mut res = Resources::new();
    ctx.set_paint(Color::WHITE);
    if fill {
        for p in &px {
            ctx.fill_path(p);
        }
    }
    if stroke {
        let drawn = if trim_range == (0.0, 1.0) {
            let mut all = BezPath::new();
            for p in &px {
                for el in p.elements() {
                    all.push(*el);
                }
            }
            all
        } else {
            trim_strokes(&px, trim_range.0, trim_range.1)
        };
        let wpx = width * f.ppu;
        match &v.taper {
            Some(t) if v.dash.is_none() => taper(&mut ctx, &drawn, wpx, t.lo, t.hi),
            _ => {
                let mut st = Stroke::new(wpx.max(0.5)).with_caps(Cap::Round).with_join(Join::Round);
                if let Some(d) = &v.dash {
                    let u = WIDTH_UNIT * f.ppu;
                    st = st.with_dashes(dash_offset * u, d.iter().map(|x| x * u));
                }
                ctx.set_stroke(st);
                ctx.stroke_path(&drawn);
            }
        }
    }
    let (w, h) = (f.w, f.h);
    f.placed(finish(&mut ctx, &mut res, w, h))
}

/// Evenly spaced samples along a path: (point, unit tangent, fraction of length).
fn samples(path: &BezPath, n: usize) -> Vec<(Point, (f64, f64), f64)> {
    let segs: Vec<_> = path.segments().collect();
    let lens: Vec<f64> = segs.iter().map(|s| s.arclen(1e-3)).collect();
    let total: f64 = lens.iter().sum();
    if total <= 0.0 || segs.is_empty() {
        return Vec::new();
    }
    let mut out = Vec::with_capacity(n + 1);
    for i in 0..=n {
        let target = total * i as f64 / n as f64;
        let mut acc = 0.0;
        for (s, l) in segs.iter().zip(&lens) {
            if acc + l >= target - 1e-9 || std::ptr::eq(s, segs.last().unwrap_or(s)) {
                let t = if *l > 0.0 { ((target - acc) / l).clamp(0.0, 1.0) } else { 0.0 };
                let p = s.eval(t);
                let (a, b) = (s.eval((t - 1e-3).max(0.0)), s.eval((t + 1e-3).min(1.0)));
                let (dx, dy) = (b.x - a.x, b.y - a.y);
                let m = dx.hypot(dy).max(1e-12);
                out.push((p, (dx / m, dy / m), target / total));
                break;
            }
            acc += l;
        }
    }
    out
}

/// A computed vector path: `start` plus cubic segments `[c1x, c1y, c2x, c2y, x, y]` in frame
/// heights around the node, with trim, dash, taper, ticks, facets and a drawing head.
#[allow(clippy::too_many_arguments)]
#[must_use]
pub fn path_shape(
    start: [f64; 2],
    segments: &[[f64; 6]],
    v: &VectorProps,
    fill: bool,
    stroke: bool,
    trim_range: (f64, f64),
    dash_offset: f64,
    head: bool,
    frame_px: f64,
) -> Placed {
    let width = v.width.unwrap_or(2.0) * WIDTH_UNIT;
    let tick_len = if v.ticks.is_some() { 0.024 } else { 0.0 };
    let pad = width * 2.0 + tick_len + 0.01;
    let (mut x0, mut y0, mut x1, mut y1) = (start[0], start[1], start[0], start[1]);
    for s in segments {
        for p in [[s[0], s[1]], [s[2], s[3]], [s[4], s[5]]] {
            x0 = x0.min(p[0]);
            x1 = x1.max(p[0]);
            y0 = y0.min(p[1]);
            y1 = y1.max(p[1]);
        }
    }
    let f = Frame::new(x0 - pad, y0 - pad, x1 + pad, y1 + pad, frame_px);
    let mut full = BezPath::new();
    full.move_to(f.px(start));
    for s in segments {
        full.curve_to(f.px([s[0], s[1]]), f.px([s[2], s[3]]), f.px([s[4], s[5]]));
    }
    let closed = segments.last().is_some_and(|l| (l[4] - start[0]).abs() < 1e-9 && (l[5] - start[1]).abs() < 1e-9);
    if closed && fill {
        full.close_path();
    }
    let path = if trim_range != (0.0, 1.0) { trim(&full, trim_range.0, trim_range.1) } else { full.clone() };
    let mut ctx = f.ctx();
    let mut res = Resources::new();
    let wpx = width * f.ppu;
    if fill {
        if v.facets && closed {
            facets(&mut ctx, segments, start, &f);
        } else {
            ctx.set_paint(Color::WHITE);
            ctx.fill_path(&path);
        }
    }
    if stroke {
        ctx.set_paint(Color::WHITE);
        match &v.taper {
            Some(t) if v.dash.is_none() => taper(&mut ctx, &path, wpx, t.lo, t.hi),
            _ => {
                let mut st = Stroke::new(wpx.max(0.5)).with_caps(Cap::Round).with_join(Join::Round);
                if let Some(d) = &v.dash {
                    let k = WIDTH_UNIT * f.ppu;
                    st = st.with_dashes(dash_offset * k, d.iter().map(|x| x * k));
                }
                ctx.set_stroke(st);
                ctx.stroke_path(&path);
            }
        }
    }
    if let Some(n) = v.ticks {
        ticks(&mut ctx, &path, n.max(1), closed, tick_len * f.ppu, f.px([(x0 + x1) / 2.0, (y0 + y1) / 2.0]));
    }
    if head && let Some((p, _, _)) = samples(&path, 1).last() {
        let hw = if v.taper.is_some() { wpx * 0.5 * v.taper.as_ref().map_or(1.0, |t| t.hi) } else { wpx * 0.5 };
        ctx.set_paint(Color::WHITE);
        ctx.fill_path(&Circle::new(*p, (hw * 1.9).max(3.0)).to_path(0.1));
    }
    let (w, h) = (f.w, f.h);
    f.placed(finish(&mut ctx, &mut res, w, h))
}

/// A variable-width ribbon along the path: width `lo → hi` from tail to head, round ends.
fn taper(ctx: &mut RenderContext, path: &BezPath, wpx: f64, lo: f64, hi: f64) {
    let s = samples(path, 96);
    if s.len() < 2 {
        return;
    }
    let hw = |f: f64| (0.5 * wpx * (lo + (hi - lo) * f)).max(0.35);
    let mut ribbon = BezPath::new();
    for (i, (p, (tx, ty), f)) in s.iter().enumerate() {
        let q = Point::new(p.x - ty * hw(*f), p.y + tx * hw(*f));
        if i == 0 { ribbon.move_to(q) } else { ribbon.line_to(q) }
    }
    for (p, (tx, ty), f) in s.iter().rev() {
        ribbon.line_to(Point::new(p.x + ty * hw(*f), p.y - tx * hw(*f)));
    }
    ribbon.close_path();
    ctx.fill_path(&ribbon);
    for (p, _, f) in [s[0], s[s.len() - 1]] {
        ctx.fill_path(&Circle::new(p, hw(f)).to_path(0.1));
    }
}

/// Ruler ticks along a path (01 §9.3 `ticks`): `n` intervals, a major tick every 5, pointing
/// away from the centre on a closed path and downwards on an open one.
fn ticks(ctx: &mut RenderContext, path: &BezPath, n: u32, closed: bool, len: f64, centre: Point) {
    let s = samples(path, n as usize);
    let mut t = BezPath::new();
    for (i, (p, (tx, ty), _)) in s.iter().enumerate() {
        if closed && i == s.len() - 1 {
            break;
        }
        let (mut nx, mut ny) = (-ty, *tx);
        let outward = if closed { (p.x - centre.x) * nx + (p.y - centre.y) * ny } else { ny };
        if outward < 0.0 {
            nx = -nx;
            ny = -ny;
        }
        let l = if i % 5 == 0 { len } else { len * 0.5 };
        t.move_to(*p);
        t.line_to(Point::new(p.x + nx * l, p.y + ny * l));
    }
    ctx.set_paint(Color::WHITE);
    ctx.set_stroke(Stroke::new((len * 0.08).max(0.6)));
    ctx.stroke_path(&t);
}

/// A polygon as lit facets (01 §9.3 `facets`): a fan from the centroid, each facet shaded by
/// its outward normal under a key light from the upper left, so a triangle reads as a pyramid.
fn facets(ctx: &mut RenderContext, segments: &[[f64; 6]], start: [f64; 2], f: &Frame) {
    let mut verts: Vec<[f64; 2]> = vec![start];
    verts.extend(segments.iter().map(|s| [s[4], s[5]]));
    verts.pop(); // the closing vertex repeats the start
    let n = verts.len() as f64;
    let c = verts.iter().fold([0.0, 0.0], |a, v| [a[0] + v[0] / n, a[1] + v[1] / n]);
    let light = [-0.45_f64, 0.6, 0.66];
    for i in 0..verts.len() {
        let (a, b) = (verts[i], verts[(i + 1) % verts.len()]);
        let mid = [(a[0] + b[0]) / 2.0 - c[0], (a[1] + b[1]) / 2.0 - c[1]];
        let m = mid[0].hypot(mid[1]).max(1e-9);
        let nrm = [mid[0] / m * 0.7, mid[1] / m * 0.7, 0.714];
        let lambert = (nrm[0] * light[0] + nrm[1] * light[1] + nrm[2] * light[2]).max(0.0);
        let mut tri = BezPath::new();
        tri.move_to(f.px(c));
        tri.line_to(f.px(a));
        tri.line_to(f.px(b));
        tri.close_path();
        ctx.set_paint(grey(0.4 + 0.6 * lambert, 1.0));
        ctx.fill_path(&tri);
    }
}

/// Paper tape with torn, seeded ends and a faint fibre.
#[must_use]
pub fn tape(w: f64, h: f64, seed: u64, frame_px: f64) -> Placed {
    let pad = h * 0.2;
    let f = Frame::new(-w / 2.0 - pad, -h / 2.0 - pad, w / 2.0 + pad, h / 2.0 + pad, frame_px);
    let mut ctx = f.ctx();
    let mut res = Resources::new();
    let teeth: u32 = 7;
    let mut p = BezPath::new();
    let edge = |side: f64, i: u64| side * (w / 2.0) + (unit(seed, i) - 0.5) * 0.16 * h;
    p.move_to(f.px([edge(-1.0, 0), h / 2.0]));
    let waves: u32 = 6;
    for i in 1..=waves {
        let x = -w / 2.0 + w * f64::from(i) / f64::from(waves);
        p.line_to(f.px([x.min(edge(1.0, 100)), h / 2.0 + (unit(seed, 200 + u64::from(i)) - 0.5) * 0.03 * h]));
    }
    for i in 0..=teeth {
        let y = h / 2.0 - h * f64::from(i) / f64::from(teeth);
        let out = if i % 2 == 0 { 0.0 } else { 0.08 * h };
        p.line_to(f.px([edge(1.0, 100 + u64::from(i)) - out, y]));
    }
    for i in (0..waves).rev() {
        let x = -w / 2.0 + w * f64::from(i) / f64::from(waves);
        p.line_to(f.px([x.max(edge(-1.0, 0)), -h / 2.0 + (unit(seed, 300 + u64::from(i)) - 0.5) * 0.03 * h]));
    }
    for i in (0..=teeth).rev() {
        let y = h / 2.0 - h * f64::from(i) / f64::from(teeth);
        let out = if i % 2 == 0 { 0.0 } else { 0.08 * h };
        p.line_to(f.px([edge(-1.0, u64::from(i)) + out, y]));
    }
    p.close_path();
    ctx.set_paint(grey(0.97, 0.96));
    ctx.fill_path(&p);
    ctx.push_clip_layer(&p);
    for i in 0..9 {
        let y = -h / 2.0 + h * unit(seed, 400 + i);
        let mut l = BezPath::new();
        l.move_to(f.px([-w / 2.0, y]));
        l.line_to(f.px([w / 2.0, y + (unit(seed, 500 + i) - 0.5) * 0.1 * h]));
        ctx.set_paint(grey(0.8, 0.18));
        ctx.set_stroke(Stroke::new((0.012 * h * f.ppu).max(0.5)));
        ctx.stroke_path(&l);
    }
    ctx.pop_layer();
    let (pw, ph) = (f.w, f.h);
    f.placed(finish(&mut ctx, &mut res, pw, ph))
}

/// Frame moulding around a `w`×`h` opening: four bevelled faces lit from the upper left, an
/// inner lip, and a gold bead or a seeded wood grain.
#[must_use]
pub fn moulding(w: f64, h: f64, b: f64, gold: bool, seed: u64, frame_px: f64) -> Placed {
    let (ow, oh) = (w / 2.0 + b, h / 2.0 + b);
    let (iw, ih) = (w / 2.0, h / 2.0);
    let pad = b * 0.1;
    let f = Frame::new(-ow - pad, -oh - pad, ow + pad, oh + pad, frame_px);
    let mut ctx = f.ctx();
    let mut res = Resources::new();
    // (outer a, outer b, inner b, inner a, shade)
    let faces = [
        ([-ow, oh], [ow, oh], [iw, ih], [-iw, ih], 0.96),
        ([ow, oh], [ow, -oh], [iw, -ih], [iw, ih], 0.62),
        ([ow, -oh], [-ow, -oh], [-iw, -ih], [iw, -ih], 0.42),
        ([-ow, -oh], [-ow, oh], [-iw, ih], [-iw, -ih], 0.8),
    ];
    for (k, (a, bb, c, d, shade)) in faces.iter().enumerate() {
        let mut q = BezPath::new();
        q.move_to(f.px(*a));
        q.line_to(f.px(*bb));
        q.line_to(f.px(*c));
        q.line_to(f.px(*d));
        q.close_path();
        ctx.set_paint(grey(*shade, 1.0));
        ctx.fill_path(&q);
        ctx.push_clip_layer(&q);
        let lerp = |p: [f64; 2], r: [f64; 2], t: f64| [p[0] + (r[0] - p[0]) * t, p[1] + (r[1] - p[1]) * t];
        if gold {
            // a bright bead halfway across the face and a dark cove beside it
            for (t, v, al, wd) in [(0.45, 1.0, 0.75, 0.09), (0.62, 0.25, 0.35, 0.06)] {
                let mut l = BezPath::new();
                l.move_to(f.px(lerp(*a, *d, t)));
                l.line_to(f.px(lerp(*bb, *c, t)));
                ctx.set_paint(grey(v, al));
                ctx.set_stroke(Stroke::new((wd * b * f.ppu).max(0.6)));
                ctx.stroke_path(&l);
            }
        } else {
            for i in 0..7u64 {
                let t = unit(seed, k as u64 * 16 + i);
                let wob = (unit(seed, 100 + k as u64 * 16 + i) - 0.5) * 0.3;
                let mut l = BezPath::new();
                l.move_to(f.px(lerp(*a, *d, t)));
                l.line_to(f.px(lerp(*bb, *c, (t + wob).clamp(0.0, 1.0))));
                ctx.set_paint(grey(0.3, 0.22));
                ctx.set_stroke(Stroke::new((0.025 * b * f.ppu).max(0.5)));
                ctx.stroke_path(&l);
            }
        }
        ctx.pop_layer();
    }
    let lip = Rect::new(-iw, -ih, iw, ih);
    let mut l = BezPath::new();
    l.move_to(f.px([lip.x0, lip.y0]));
    for p in [[lip.x1, lip.y0], [lip.x1, lip.y1], [lip.x0, lip.y1]] {
        l.line_to(f.px(p));
    }
    l.close_path();
    ctx.set_paint(grey(0.2, 0.9));
    ctx.set_stroke(Stroke::new((0.08 * b * f.ppu).max(0.6)));
    ctx.stroke_path(&l);
    let (pw, ph) = (f.w, f.h);
    f.placed(finish(&mut ctx, &mut res, pw, ph))
}

/// A glass sheen: a soft diagonal band across a `w`×`h` pane at `reveal` (0 = off the left
/// edge, 1 = off the right).
#[must_use]
pub fn sheen(w: f64, h: f64, reveal: f64, frame_px: f64) -> Placed {
    let f = Frame::new(-w / 2.0, -h / 2.0, w / 2.0, h / 2.0, frame_px);
    let mut ctx = f.ctx();
    let mut res = Resources::new();
    let cx = -0.8 * w + reveal.clamp(0.0, 1.0) * 1.6 * w;
    let bw = 0.22 * w;
    let (a, b) = (f.px([cx - bw, 0.0]), f.px([cx + bw, 0.0]));
    let g = Gradient::new_linear(a, b).with_stops([
        (0.0_f32, Color::TRANSPARENT),
        (0.45_f32, Color::WHITE.with_alpha(0.85)),
        (0.55_f32, Color::WHITE.with_alpha(0.85)),
        (1.0_f32, Color::TRANSPARENT),
    ]);
    ctx.set_transform(Affine::IDENTITY);
    let skew = Affine::translate((a.x, f64::from(f.h) / 2.0))
        * Affine::skew(-0.35, 0.0)
        * Affine::translate((-a.x, -f64::from(f.h) / 2.0));
    ctx.set_paint_transform(skew);
    ctx.set_paint(g);
    ctx.fill_rect(&Rect::new(0.0, 0.0, f64::from(f.w), f64::from(f.h)));
    let (pw, ph) = (f.w, f.h);
    f.placed(finish(&mut ctx, &mut res, pw, ph))
}

/// Air-band particles at time `t` seconds: dust motes that drift and twinkle, slow smoke
/// plumes, or light leaks breathing at the frame edges.
#[allow(clippy::too_many_arguments)]
#[must_use]
pub fn particles(kind: AirKind, count: u32, drift: f64, w: f64, h: f64, seed: u64, t: f64, frame_px: f64) -> Placed {
    let f = Frame::new(-w / 2.0, -h / 2.0, w / 2.0, h / 2.0, frame_px);
    let mut ctx = f.ctx();
    let mut res = Resources::new();
    let wrap = |x: f64| x - x.floor();
    for i in 0..u64::from(count) {
        let (u, v) = (unit(seed, i * 8), unit(seed, i * 8 + 1));
        let (su, sv) = (unit(seed, i * 8 + 2) - 0.5, unit(seed, i * 8 + 3));
        let phase = unit(seed, i * 8 + 4) * std::f64::consts::TAU;
        let r0 = unit(seed, i * 8 + 5);
        match kind {
            AirKind::Dust => {
                let speed = 0.01 + 0.05 * drift;
                let x = wrap(u + su * speed * t + 0.01 * (t * 0.7 + phase).sin());
                let y = wrap(v + (0.3 + sv) * speed * t * 0.6);
                let c = f.px([-w / 2.0 + x * w, -h / 2.0 + y * h]);
                let r = (0.0012 + 0.003 * r0 * r0) * f.ppu;
                let a = 0.35 + 0.65 * (0.5 + 0.5 * (t * (1.0 + 2.0 * sv) + phase).sin());
                let g = Gradient::new_radial(c, (r * 1.8) as f32)
                    .with_stops([(0.0_f32, Color::WHITE.with_alpha(a as f32)), (1.0_f32, Color::TRANSPARENT)]);
                ctx.set_paint(g);
                ctx.fill_path(&Circle::new(c, r * 1.8).to_path(0.1));
            }
            AirKind::Smoke => {
                let speed = 0.004 + 0.02 * drift;
                let x = wrap(u + su * speed * t * 2.0);
                let y = wrap(v + speed * t);
                let c = f.px([-w / 2.0 + x * w, -h / 2.0 + y * h]);
                let r = (0.12 + 0.14 * r0) * f.ppu * (1.0 + 0.08 * (t * 0.4 + phase).sin());
                let g = Gradient::new_radial(c, r as f32).with_stops([
                    (0.0_f32, Color::WHITE.with_alpha(0.32)),
                    (0.6_f32, Color::WHITE.with_alpha(0.12)),
                    (1.0_f32, Color::TRANSPARENT),
                ]);
                ctx.set_paint(g);
                ctx.fill_path(&Circle::new(c, r).to_path(0.1));
            }
            AirKind::LightLeak => {
                // leaks hug the edges and breathe
                let side = if i % 2 == 0 { -1.0 } else { 1.0 };
                let x = side * (w / 2.0) * (0.8 + 0.2 * u) + 0.02 * drift * (t * 0.3 + phase).sin();
                let y = (v - 0.5) * h * 0.8 + 0.03 * drift * (t * 0.2 + phase).cos();
                let c = f.px([x, y]);
                let r = (0.35 + 0.25 * r0) * f.ppu;
                let a = 0.45 + 0.25 * (t * 0.5 + phase).sin();
                let g = Gradient::new_radial(c, r as f32)
                    .with_stops([(0.0_f32, Color::WHITE.with_alpha(a as f32)), (1.0_f32, Color::TRANSPARENT)]);
                ctx.set_paint(g);
                ctx.fill_path(&Circle::new(c, r).to_path(0.1));
            }
        }
    }
    let (pw, ph) = (f.w, f.h);
    f.placed(finish(&mut ctx, &mut res, pw, ph))
}

fn glyphs(ctx: &mut RenderContext, res: &mut Resources, line: &ShapedLine, x: f64, base: f64, limit: Option<f64>) {
    for run in &line.runs {
        if run.face.is_color() {
            continue;
        }
        let font = FontData::new(Blob::new(run.face.file.data.clone()), 0);
        let coords = run.face.normalized_coords();
        let gs: Vec<vello_cpu::Glyph> = run
            .glyphs
            .iter()
            .filter(|g| limit.is_none_or(|l| f64::from(g.1) <= l + 0.5))
            .map(|g| vello_cpu::Glyph { id: g.0, x: g.1, y: g.2 })
            .collect();
        ctx.set_transform(Affine::translate((x, base)));
        let _ = ctx
            .glyph_run(res, &font)
            .font_size(run.size_px)
            .normalized_coords(&coords)
            .hint(false)
            .fill_glyphs(gs.into_iter());
    }
    ctx.reset_transform();
}

/// An odometer: each digit of `to` on its own cylinder, rolling from the matching digit of
/// `from` as `reveal` goes 0 → 1. Digits carry like a real counter: a digit turns only while
/// every digit below it passes 9 → 0; the lowest digit adds `turns` cosmetic revolutions.
/// `digit(c)` shapes one character.
#[must_use]
pub fn odometer(
    to: &str,
    from: &str,
    reveal: f64,
    turns: f64,
    shape: &mut dyn FnMut(&str) -> Option<ShapedLine>,
) -> Raster {
    let pad = 4.0;
    let digits: Vec<ShapedLine> = (0..10).filter_map(|d| shape(&d.to_string())).collect();
    let adv = digits.iter().map(|l| f64::from(l.width)).fold(0.0, f64::max);
    let (ascent, descent) = digits.first().map_or((0.0, 0.0), |l| (f64::from(l.ascent), f64::from(l.descent)));
    let lh = ascent + descent;
    let chars: Vec<char> = to.chars().collect();
    let n_digits = chars.iter().filter(|c| c.is_ascii_digit()).count();
    let parse = |s: &str| -> f64 {
        let d: String = s.chars().filter(char::is_ascii_digit).collect();
        d.parse::<f64>().unwrap_or(0.0)
    };
    let (a, b) = (parse(from), parse(to));
    let r = reveal.clamp(0.0, 1.0);
    let value = a + (b - a) * r;
    let others: Vec<Option<ShapedLine>> =
        chars.iter().map(|c| if c.is_ascii_digit() { None } else { shape(&c.to_string()) }).collect();
    let width: f64 = chars
        .iter()
        .zip(&others)
        .map(|(c, o)| if c.is_ascii_digit() { adv } else { o.as_ref().map_or(0.0, |l| f64::from(l.width)) })
        .sum();
    let (w, h) = ((width + pad * 2.0).ceil().max(1.0) as u32, (lh + pad * 2.0).ceil().max(1.0) as u32);
    let mut ctx = RenderContext::new(w as u16, h as u16);
    let mut res = Resources::new();
    ctx.set_paint(Color::WHITE);
    let mut x = pad;
    let mut k = n_digits; // place value of the next digit, counted from the right
    for (c, o) in chars.iter().zip(&others) {
        if !c.is_ascii_digit() {
            if let Some(l) = o {
                glyphs(&mut ctx, &mut res, l, x, pad + ascent, None);
                x += f64::from(l.width);
            }
            continue;
        }
        k -= 1;
        let place = 10f64.powi(k as i32);
        let mut d = value / place;
        if k == 0 {
            d += 10.0 * turns * r;
        }
        let whole = d.floor();
        // a higher digit rolls only during the last unit of the digits below it
        let frac = if k == 0 { d - whole } else { ((value % place) - (place - 1.0)).clamp(0.0, 1.0) };
        let cur = (whole.rem_euclid(10.0)) as usize;
        let next = (cur + 1) % 10;
        let clip = Rect::new(x, pad, x + adv, pad + lh).to_path(0.1);
        ctx.push_clip_layer(&clip);
        for (digit, dy) in [(cur, -frac * lh), (next, (1.0 - frac) * lh)] {
            if let Some(l) = digits.get(digit)
                && dy.abs() < lh
            {
                let dx = (adv - f64::from(l.width)) / 2.0;
                glyphs(&mut ctx, &mut res, l, x + dx, pad + ascent + dy, None);
            }
        }
        ctx.pop_layer();
        x += adv;
    }
    finish(&mut ctx, &mut res, w, h)
}

/// A typing line: glyphs revealed up to `reveal`, a caret at the head (blinking once typed),
/// and an OS-style selection over `select` (pixel span within the line) grown to `sel`, with
/// round handles at both ends.
#[must_use]
pub fn cursor(line: &ShapedLine, reveal: f64, caret: bool, select: Option<(f64, f64)>, sel: f64) -> Raster {
    let pad = 4.0;
    let (ascent, descent) = (f64::from(line.ascent), f64::from(line.descent));
    let lh = ascent + descent;
    let handle = (lh * 0.12).max(2.0);
    let caret_w = (lh * 0.07).max(1.5);
    let w = (f64::from(line.width) + pad * 2.0 + caret_w * 3.0 + handle * 2.0).ceil().max(1.0) as u32;
    let h = (lh + pad * 2.0 + handle * 3.0).ceil().max(1.0) as u32;
    let mut ctx = RenderContext::new(w as u16, h as u16);
    let mut res = Resources::new();
    let top = pad + handle * 1.5;
    if let Some((a, b)) = select
        && sel > 0.0
    {
        let x1 = a + (b - a) * sel.clamp(0.0, 1.0);
        ctx.set_paint(Color::WHITE.with_alpha(0.32));
        ctx.fill_rect(&Rect::new(pad + a, top, pad + x1, top + lh));
        ctx.set_paint(Color::WHITE);
        for (x, up) in [(a, true), (x1, false)] {
            let stem = Rect::new(pad + x - caret_w * 0.4, top, pad + x + caret_w * 0.4, top + lh);
            ctx.fill_rect(&stem);
            let cy = if up { top - handle } else { top + lh + handle };
            ctx.fill_path(&Circle::new((pad + x, cy), handle).to_path(0.1));
        }
    }
    ctx.set_paint(Color::WHITE);
    let limit = f64::from(line.width) * reveal.clamp(0.0, 1.0);
    glyphs(&mut ctx, &mut res, line, pad, top + ascent, Some(limit));
    if caret {
        ctx.fill_rect(&Rect::new(pad + limit + caret_w * 0.6, top, pad + limit + caret_w * 1.6, top + lh));
    }
    finish(&mut ctx, &mut res, w, h)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn coverage(r: &Raster) -> u64 {
        r.rgba.as_chunks::<4>().0.iter().map(|p| u64::from(p[3])).sum()
    }

    #[test]
    fn trim_draws_on_and_taper_thickens_toward_the_head() {
        let segs = [[0.1, 0.0, 0.2, 0.0, 0.3, 0.0]];
        let v = VectorProps { width: Some(12.0), ..VectorProps::default() };
        let half = path_shape([0.0, 0.0], &segs, &v, false, true, (0.0, 0.5), 0.0, false, 540.0);
        let full = path_shape([0.0, 0.0], &segs, &v, false, true, (0.0, 1.0), 0.0, false, 540.0);
        assert!(coverage(&half.raster) * 10 < coverage(&full.raster) * 6);
        let tv = VectorProps {
            width: Some(20.0),
            taper: Some(cue_contracts::doc::values::Range { lo: 0.1, hi: 1.0, unit: None }),
            ..VectorProps::default()
        };
        let t = path_shape([0.0, 0.0], &segs, &tv, false, true, (0.0, 1.0), 0.0, false, 540.0);
        // column coverage near the tail < near the head
        let col = |x: u32| {
            (0..t.raster.h).map(|y| u64::from(t.raster.rgba[((y * t.raster.w + x) * 4 + 3) as usize])).sum::<u64>()
        };
        assert!(col(t.raster.w / 5) < col(t.raster.w * 4 / 5));
    }

    #[test]
    fn imported_line_art_draws_on_without_bridging_strokes() {
        let svg = r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
            <path d="M10 50 L40 50"/>
            <path d="M60 50 C70 40 80 60 90 50"/>
        </svg>"#;
        let art = parse_svg(svg).unwrap();
        assert_eq!((art.view, art.paths.len()), ([0.0, 0.0, 100.0, 100.0], 2));
        let v = VectorProps { width: Some(6.0), ..VectorProps::default() };
        let full = import_shape(&art, &v, false, true, (0.0, 1.0), 0.0, 540.0);
        let half = import_shape(&art, &v, false, true, (0.0, 0.45), 0.0, 540.0);
        assert!(coverage(&half.raster) * 10 < coverage(&full.raster) * 6, "trim draws on");
        // the gap between the strokes (x 40..60 in SVG units) stays empty: no bridging line
        let r = &full.raster;
        let gap = (r.w / 2, r.h / 2);
        assert_eq!(r.rgba[((gap.1 * r.w + gap.0) * 4 + 3) as usize], 0, "strokes are not joined");
        let mid_left = (r.w * 3 / 10, r.h / 2);
        assert!(r.rgba[((mid_left.1 * r.w + mid_left.0) * 4 + 3) as usize] > 0, "the first stroke is drawn");
        assert!((full.size[0] - full.size[1]).abs() < 1e-6 && full.size[0] > ART_SPAN, "fitted to the viewBox span");
        for bad in [
            r#"<svg viewBox="0 0 10 10"><g transform="scale(2)"><path d="M0 0 L5 5"/></g></svg>"#,
            r#"<svg viewBox="0 0 10 10"><circle r="3"/></svg>"#,
            r#"<svg viewBox="0 0 10 10"><path d="M0 0 Q"/></svg>"#,
            r#"<svg><path d="M0 0 L5 5"/></svg>"#,
            "not svg",
        ] {
            assert!(parse_svg(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn facets_shade_each_face_differently() {
        let tri = [[0.1, -0.17], [-0.1, -0.17], [0.0, 0.0]];
        let start = [0.0, 0.0];
        let segs: Vec<[f64; 6]> = {
            let pts = [[0.0, 0.0], tri[0], tri[1], [0.0, 0.0]];
            pts.windows(2).map(|w| [w[0][0], w[0][1], w[1][0], w[1][1], w[1][0], w[1][1]]).collect()
        };
        let v = VectorProps { facets: true, ..VectorProps::default() };
        let p = path_shape(start, &segs, &v, true, false, (0.0, 1.0), 0.0, false, 540.0);
        let mut greys: Vec<u8> =
            p.raster.rgba.as_chunks::<4>().0.iter().filter(|px| px[3] == 255).map(|px| px[0]).collect();
        greys.sort_unstable();
        greys.dedup();
        assert!(greys.len() >= 3, "three facets, three shades: {greys:?}");
    }

    #[test]
    fn kit_draws_are_seeded_and_time_driven() {
        let a = tape(0.3, 0.06, 7, 540.0);
        let b = tape(0.3, 0.06, 7, 540.0);
        let c = tape(0.3, 0.06, 8, 540.0);
        assert_eq!(a.raster.rgba, b.raster.rgba);
        assert_ne!(a.raster.rgba, c.raster.rgba);
        let p0 = particles(AirKind::Dust, 40, 0.5, 0.5, 0.9, 3, 0.0, 300.0);
        let p1 = particles(AirKind::Dust, 40, 0.5, 0.5, 0.9, 3, 0.5, 300.0);
        assert_ne!(p0.raster.rgba, p1.raster.rgba, "the air moves");
        let m = moulding(0.3, 0.4, 0.03, true, 1, 300.0);
        assert!(coverage(&m.raster) > 0);
        // the opening is empty
        let (cx, cy) = (m.raster.w / 2, m.raster.h / 2);
        assert_eq!(m.raster.rgba[((cy * m.raster.w + cx) * 4 + 3) as usize], 0);
    }
}
