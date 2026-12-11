//! Vello rasterisation of type and vector shapes into textures that become cards (01 §9, §14).
//! Text is shaped by `fonts` and drawn as Vello glyph runs; shapes come from named generators
//! (no model ever writes a control point) with trim, dash, stroke and fill.
//!
//! Rasterisation runs on Vello's CPU renderer (`vello_cpu`), single-threaded: the GPU Vello
//! pipeline's parallel coverage accumulation is not bit-stable run to run, and deterministic
//! export (00 invariant 3) outranks where the rasteriser runs. Rasters are memoised by content.

use cue_contracts::doc::node::{Generator, VectorProps};
use vello_cpu::kurbo::{
    Affine, BezPath, Cap, Circle, Join, ParamCurve, ParamCurveArclen, PathSeg, Point, Rect, RoundedRect, Shape, Stroke,
};
use vello_cpu::peniko::{Blob, Color, FontData};
use vello_cpu::{Pixmap, RenderContext, Resources};

use crate::fonts::ShapedLine;

/// A rasterised layer: premultiplied RGBA8 (sRGB-encoded) pixels.
#[derive(Debug, Clone)]
pub struct Raster {
    pub w: u32,
    pub h: u32,
    pub rgba: Vec<u8>,
}

pub(crate) fn finish(ctx: &mut RenderContext, res: &mut Resources, w: u32, h: u32) -> Raster {
    ctx.flush();
    let mut pm = Pixmap::new(w as u16, h as u16);
    ctx.render(&mut pm, res);
    Raster { w, h, rgba: pm.data_as_u8_slice().to_vec() }
}

/// Which glyphs of a line a text raster holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TextLayer {
    /// Outline glyphs in white: the card shader tints them with the node's token.
    Type,
    /// Colour glyphs (COLR/CBDT/sbix emoji) in their own colours: an untinted card on top.
    Colour,
}

/// Whether a shaped line has colour glyphs (and so a [`TextLayer::Colour`] raster).
#[must_use]
pub fn has_colour(line: &ShapedLine) -> bool {
    line.runs.iter().any(|r| r.face.is_color() && !r.glyphs.is_empty())
}

/// Draw one layer of a shaped line. Both layers share one size and origin, so their cards
/// overlap exactly.
#[must_use]
pub fn text(line: &ShapedLine, reveal: f64, layer: TextLayer) -> Raster {
    let pad = 4.0;
    let w = (line.width + pad * 2.0).ceil().clamp(1.0, 16_000.0) as u32;
    let h = (line.ascent + line.descent + pad * 2.0).ceil().clamp(1.0, 16_000.0) as u32;
    let mut ctx = RenderContext::new(w as u16, h as u16);
    let mut res = Resources::new();
    ctx.set_paint(Color::WHITE);
    let base = f64::from(pad + line.ascent);
    // reveal: glyphs appear left to right (type-on, 01 §6 `reveal`)
    let limit = f64::from(line.width) * reveal.clamp(0.0, 1.0) + f64::from(pad);
    for run in &line.runs {
        if run.face.is_color() != (layer == TextLayer::Colour) {
            continue;
        }
        let font = FontData::new(Blob::new(run.face.file.data.clone()), 0);
        let coords = run.face.normalized_coords();
        let glyphs: Vec<vello_cpu::Glyph> = run
            .glyphs
            .iter()
            .filter(|g| f64::from(g.1) + f64::from(pad) <= limit + 0.5)
            .map(|g| vello_cpu::Glyph { id: g.0, x: g.1 + pad, y: g.2 })
            .collect();
        ctx.set_transform(Affine::translate((0.0, base)));
        let _ = ctx
            .glyph_run(&mut res, &font)
            .font_size(run.size_px)
            .normalized_coords(&coords)
            .hint(false)
            .fill_glyphs(glyphs.into_iter());
    }
    ctx.reset_transform();
    finish(&mut ctx, &mut res, w, h)
}

/// A design-tool selection box round a `w`×`h` px area: a thin frame in `col` and four square
/// handles (white, `col` border) on its corners. The raster is the area plus a handle's reach on
/// every side, so the card is the area's size times `(w + 2·reach) / w`.
#[must_use]
pub fn selection(w: u32, h: u32, stroke: f64, handle: f64, col: [u8; 3]) -> (Raster, f64) {
    let reach = (handle / 2.0 + stroke).ceil();
    let (cw, ch) = (f64::from(w) + 2.0 * reach, f64::from(h) + 2.0 * reach);
    let (rw, rh) = (cw.clamp(1.0, 8192.0) as u32, ch.clamp(1.0, 8192.0) as u32);
    let mut ctx = RenderContext::new(rw as u16, rh as u16);
    let mut res = Resources::new();
    let c = Color::from_rgba8(col[0], col[1], col[2], 255);
    ctx.set_paint(c);
    ctx.set_stroke(Stroke::new(stroke.max(0.5)));
    let r = Rect::new(reach, reach, reach + f64::from(w), reach + f64::from(h));
    ctx.stroke_rect(&r);
    for (x, y) in [(r.x0, r.y0), (r.x1, r.y0), (r.x0, r.y1), (r.x1, r.y1)] {
        let hr = Rect::from_center_size((x, y), (handle, handle));
        ctx.set_paint(Color::WHITE);
        ctx.fill_rect(&hr);
        ctx.set_paint(c);
        ctx.stroke_rect(&hr);
    }
    (finish(&mut ctx, &mut res, rw, rh), reach)
}

/// A filled pill (a rounded rect with fully round ends), white: the base of a pill badge.
#[must_use]
pub fn pill(w: u32, h: u32) -> Raster {
    let (w, h) = (w.clamp(2, 8192), h.clamp(2, 8192));
    let mut ctx = RenderContext::new(w as u16, h as u16);
    let mut res = Resources::new();
    ctx.set_paint(Color::WHITE);
    let r = RoundedRect::from_rect(Rect::new(1.0, 1.0, f64::from(w) - 1.0, f64::from(h) - 1.0), (f64::from(h) - 2.0) / 2.0);
    ctx.fill_path(&r.to_path(0.1));
    finish(&mut ctx, &mut res, w, h)
}

fn path_of(g: Generator, dials: &std::collections::BTreeMap<String, f64>, px: f64) -> BezPath {
    let d = |k: &str, def: f64| dials.get(k).copied().unwrap_or(def);
    let r = d("radius", 0.2) * px;
    let len = d("length", 0.5) * px;
    let c = Point::new(px / 2.0, px / 2.0);
    match g {
        Generator::Line | Generator::Rail => {
            let mut p = BezPath::new();
            p.move_to((c.x - len / 2.0, c.y));
            p.line_to((c.x + len / 2.0, c.y));
            p
        }
        Generator::Ring | Generator::Circle => Circle::new(c, r).to_path(0.1),
        Generator::Arc => {
            let sweep = d("sweep", 180.0).to_radians();
            vello_cpu::kurbo::Arc::new(c, (r, r), -std::f64::consts::FRAC_PI_2, sweep, 0.0).into_path(0.1)
        }
        // with a `length` dial: a `length` x `radius` bar with a hair of corner (redact bars);
        // without, the square of side 2r
        Generator::Rect if dials.contains_key("length") => {
            RoundedRect::from_rect(Rect::from_center_size(c, (len, r)), r * 0.08).to_path(0.1)
        }
        Generator::Rect => Rect::from_center_size(c, (r * 2.0, r * 2.0)).to_path(0.1),
        Generator::Pill => RoundedRect::from_rect(Rect::from_center_size(c, (len, r)), r / 2.0).to_path(0.1),
        Generator::Polygon => {
            let n = d("sides", 3.0).round().max(3.0) as usize;
            let mut p = BezPath::new();
            for i in 0..n {
                let a = std::f64::consts::TAU * i as f64 / n as f64 - std::f64::consts::FRAC_PI_2;
                let pt = (c.x + r * a.cos(), c.y + r * a.sin());
                if i == 0 { p.move_to(pt) } else { p.line_to(pt) }
            }
            p.close_path();
            p
        }
        Generator::SCurve => {
            let mut p = BezPath::new();
            p.move_to((c.x - len / 2.0, c.y + r));
            p.curve_to((c.x, c.y + r), (c.x, c.y - r), (c.x + len / 2.0, c.y - r));
            p
        }
        Generator::Rise => {
            let mut p = BezPath::new();
            p.move_to((c.x - len / 2.0, c.y + r));
            p.curve_to((c.x - len / 6.0, c.y + r * 0.8), (c.x + len / 6.0, c.y - r * 0.2), (c.x + len / 2.0, c.y - r));
            p
        }
        Generator::Spiral => {
            let turns = d("turns", 2.0).max(0.25);
            let steps = (turns * 24.0).ceil() as usize;
            let mut p = BezPath::new();
            for i in 0..=steps {
                let f = i as f64 / steps as f64;
                let a = f * turns * std::f64::consts::TAU;
                let pt = (c.x + r * f * a.cos(), c.y + r * f * a.sin());
                if i == 0 { p.move_to(pt) } else { p.line_to(pt) }
            }
            p
        }
    }
}

/// Keep the [start, end] fraction of a path by arc length (trim paths, 01 §9.3).
#[must_use]
pub fn trim(path: &BezPath, start: f64, end: f64) -> BezPath {
    let segs: Vec<PathSeg> = path.segments().collect();
    let lens: Vec<f64> = segs.iter().map(|s| s.arclen(1e-3)).collect();
    let total: f64 = lens.iter().sum();
    let (a, b) = (start.clamp(0.0, 1.0) * total, end.clamp(0.0, 1.0) * total);
    let mut out = BezPath::new();
    let mut acc = 0.0;
    let mut started = false;
    for (s, l) in segs.iter().zip(lens) {
        let (s0, s1) = (acc, acc + l);
        acc = s1;
        if s1 <= a || s0 >= b || l <= 0.0 {
            continue;
        }
        let t0 = ((a - s0) / l).clamp(0.0, 1.0);
        let t1 = ((b - s0) / l).clamp(0.0, 1.0);
        let sub = s.subsegment(t0..t1);
        if !started {
            out.move_to(sub.start());
            started = true;
        }
        match sub {
            PathSeg::Line(l) => out.line_to(l.p1),
            PathSeg::Quad(q) => out.quad_to(q.p1, q.p2),
            PathSeg::Cubic(c) => out.curve_to(c.p1, c.p2, c.p3),
        }
    }
    out
}

/// Draw a generator shape at a pixel size (the card is square; the frame height maps to `px`).
#[must_use]
pub fn shape(
    g: Generator,
    dials: &std::collections::BTreeMap<String, f64>,
    v: &VectorProps,
    trim_range: (f64, f64),
    dash_offset: f64,
    px: u32,
) -> Raster {
    let mut ctx = RenderContext::new(px as u16, px as u16);
    let mut res = Resources::new();
    ctx.set_paint(Color::WHITE);
    let pxf = f64::from(px);
    let path = path_of(g, dials, pxf);
    let path = if trim_range != (0.0, 1.0) { trim(&path, trim_range.0, trim_range.1) } else { path };
    if v.fill.is_some() {
        ctx.fill_path(&path);
    }
    if v.stroke.is_some() || v.fill.is_none() {
        let width = v.width.unwrap_or(2.0) * pxf / 540.0;
        let mut st = Stroke::new(width.max(0.5)).with_caps(Cap::Round).with_join(Join::Round);
        if let Some(d) = &v.dash {
            st = st.with_dashes(dash_offset * pxf / 540.0, d.iter().map(|x| x * pxf / 540.0));
        }
        ctx.set_stroke(st);
        ctx.stroke_path(&path);
    }
    if let Some(t) = v.ticks {
        // a ruler ring of ticks around the generator's radius
        let r = dials.get("radius").copied().unwrap_or(0.2) * pxf;
        let c = Point::new(pxf / 2.0, pxf / 2.0);
        let mut ticks = BezPath::new();
        for i in 0..t {
            let a = std::f64::consts::TAU * f64::from(i) / f64::from(t.max(1));
            let (s, e) = (r * 1.04, r * if i % 5 == 0 { 1.14 } else { 1.09 });
            ticks.move_to((c.x + s * a.cos(), c.y + s * a.sin()));
            ticks.line_to((c.x + e * a.cos(), c.y + e * a.sin()));
        }
        ctx.set_stroke(Stroke::new((pxf / 540.0).max(0.5)));
        ctx.stroke_path(&ticks);
    }
    finish(&mut ctx, &mut res, px, px)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use crate::fonts::{FontLibrary, shape_line};
    use cue_contracts::cfg::style::FontSpec;

    /// Emoji rasterise in colour on their own layer; the type layer keeps only the outline
    /// glyphs (white, to be tinted).
    #[test]
    fn emoji_render_in_colour_on_their_own_layer() {
        let lib =
            FontLibrary::load(&std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../library/fonts")).unwrap();
        let spec = FontSpec { family: "Inter".into(), weight: Some(600), italic: false };
        let (line, _) = shape_line(&lib, &spec, &[], "go \u{1F680}\u{1F308}", 96.0, "b01.k").unwrap();
        assert!(has_colour(&line));
        let ty = text(&line, 1.0, TextLayer::Type);
        let co = text(&line, 1.0, TextLayer::Colour);
        assert_eq!((ty.w, ty.h), (co.w, co.h));
        let px = |r: &Raster| r.rgba.as_chunks::<4>().0.to_vec();
        // the type layer is greyscale (white glyphs, premultiplied)
        assert!(px(&ty).iter().all(|p| p[0] == p[1] && p[1] == p[2]));
        assert!(px(&ty).iter().any(|p| p[3] > 200), "the type layer has the outline glyphs");
        // the colour layer has saturated pixels (a rocket and a rainbow), and nothing where the
        // Latin text is
        let chroma = px(&co).iter().filter(|p| p[3] > 128 && (i32::from(p[0]) - i32::from(p[2])).abs() > 60).count();
        assert!(chroma > 500, "colour emoji pixels ({chroma})");
        let latin_end = line.runs[0].advance as u32;
        for y in 0..co.h {
            for x in 0..latin_end.min(co.w) {
                assert_eq!(co.rgba[((y * co.w + x) * 4 + 3) as usize], 0, "no Latin glyphs in the colour layer");
            }
        }
        // deterministic
        assert_eq!(text(&line, 1.0, TextLayer::Colour).rgba, co.rgba);
        // for human inspection: both layers, type tinted dark, over white
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/cue-frames");
        if std::fs::create_dir_all(&dir).is_ok()
            && let Ok(f) = std::fs::File::create(dir.join("emoji-layers.png"))
        {
            let mut out = Vec::with_capacity(co.rgba.len());
            for (t, c) in ty.rgba.as_chunks::<4>().0.iter().zip(co.rgba.as_chunks::<4>().0) {
                for k in 0..3 {
                    let bg = 255.0 * (1.0 - f32::from(t[3]) / 255.0) + 30.0 * f32::from(t[3]) / 255.0;
                    out.push((f32::from(c[k]) + bg * (1.0 - f32::from(c[3]) / 255.0)).round() as u8);
                }
                out.push(255);
            }
            let mut enc = png::Encoder::new(std::io::BufWriter::new(f), co.w, co.h);
            enc.set_color(png::ColorType::Rgba);
            if let Ok(mut wr) = enc.write_header() {
                let _ = wr.write_image_data(&out);
            }
        }
    }
}
