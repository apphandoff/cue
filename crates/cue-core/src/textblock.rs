//! Text blocks (01 §14, 07 §3 clamping): a text node's words wrapped into balanced lines that
//! fit the title-safe width, shrunk only when the line budget runs out, with the node's
//! `highlight` words set in the template's keyword role. One layout feeds two rasters that
//! share size and origin: the base type (tinted with the node's token) and the highlight
//! (tinted accent), so their cards overlap exactly, like the emoji colour layer.
//!
//! Everything is a pure function of the inputs (fonts, text, sizes): deterministic export.

use cue_contracts::cfg::style::FontSpec;
use cue_contracts::codes::Diagnostic;
use vello_cpu::kurbo::Affine;
use vello_cpu::peniko::{Blob, Color, FontData};
use vello_cpu::{RenderContext, Resources};

use crate::fonts::{FontLibrary, ShapedLine, shape_line, track_line};
use crate::raster::{Raster, TextLayer, finish};

/// The keyword role a highlight is set in.
#[derive(Debug, Clone, Copy)]
pub struct Accent<'a> {
    pub font: &'a FontSpec,
    pub fallbacks: &'a [String],
    /// Size of the highlighted words relative to the line (`[type].keyword.scale`'s low end).
    pub scale: f32,
}

/// What to lay out.
#[derive(Debug, Clone, Copy)]
pub struct Spec<'a> {
    pub font: &'a FontSpec,
    pub fallbacks: &'a [String],
    pub text: &'a str,
    pub highlight: Option<&'a str>,
    pub accent: Option<Accent<'a>>,
    /// Nominal size in pixels (the node's size × frame height).
    pub size_px: f32,
    /// The widest a line may be, in pixels of this raster.
    pub max_w: f32,
    pub max_lines: usize,
    pub node: &'a str,
    /// Letter spacing in em.
    pub tracking: f32,
    /// Set as one run of a lockup: one line, never wrapped or shrunk (the layout solver placed it).
    pub run: bool,
}

/// One shaped word placed in the block.
#[derive(Debug, Clone)]
pub struct Word {
    pub line: ShapedLine,
    /// Left edge and baseline, in pixels from the block's top-left (before padding).
    pub x: f32,
    pub base: f32,
    pub hl: bool,
    /// Reading-order fraction at which the word starts and ends (for `reveal`).
    pub from: f32,
    pub to: f32,
}

/// A laid-out block.
#[derive(Debug, Clone)]
pub struct Block {
    pub words: Vec<Word>,
    pub w: f32,
    pub h: f32,
    /// The size the words were set at (≤ the nominal size when the block had to shrink).
    pub px: f32,
    pub lines: usize,
    pub has_hl: bool,
}

/// Padding around the block in the raster, in pixels.
const PAD: f32 = 4.0;
/// Extra leading between lines, as a fraction of the size.
const LEADING: f32 = 0.08;
/// Smallest shrink before the block gives up fitting and overflows (it is then clamped by the
/// critic's safe-area check, never silently cut).
const MIN_SHRINK: f32 = 0.45;

fn norm(w: &str) -> String {
    w.chars().filter(|c| c.is_alphanumeric() || *c == '\'').flat_map(char::to_lowercase).collect()
}

/// Which words a highlight covers: the first run of words matching it (case and punctuation
/// insensitive); no match covers nothing.
#[must_use]
pub fn highlighted(words: &[&str], highlight: Option<&str>) -> Vec<bool> {
    let mut out = vec![false; words.len()];
    let Some(h) = highlight else { return out };
    let key: Vec<String> = h.split_whitespace().map(norm).filter(|w| !w.is_empty()).collect();
    if key.is_empty() || key.len() > words.len() {
        return out;
    }
    let ws: Vec<String> = words.iter().map(|w| norm(w)).collect();
    if let Some(i) = (0..=ws.len() - key.len()).find(|&i| ws[i..i + key.len()] == key[..]) {
        out[i..i + key.len()].iter_mut().for_each(|b| *b = true);
    }
    out
}

/// Breaks for `n` lines minimising the widest line (exact DP; captions are a few words).
fn balance(widths: &[f32], space: f32, n: usize) -> Vec<usize> {
    let k = widths.len();
    let span = |i: usize, j: usize| widths[i..j].iter().sum::<f32>() + space * (j - i).saturating_sub(1) as f32;
    // best[l][j]: the narrowest widest line setting words[..j] in l lines; from[l][j]: its last break
    let mut best = vec![vec![f32::INFINITY; k + 1]; n + 1];
    let mut from = vec![vec![0usize; k + 1]; n + 1];
    best[0][0] = 0.0;
    for l in 1..=n {
        for j in 1..=k {
            for i in (l - 1)..j {
                let v = best[l - 1][i].max(span(i, j));
                // ties go to the earlier break: top lines no longer than lower ones read better
                if v < best[l][j] - 1e-3 {
                    best[l][j] = v;
                    from[l][j] = i;
                }
            }
        }
    }
    let mut breaks = vec![k];
    let mut j = k;
    for l in (1..=n).rev() {
        j = from[l][j];
        breaks.push(j);
    }
    breaks.reverse();
    breaks
}

/// Lay out a block.
///
/// # Errors
/// The text's role font is not installed, or a character no font covers.
pub fn layout(lib: &FontLibrary, s: &Spec<'_>) -> Result<(Block, Vec<Diagnostic>), Diagnostic> {
    let words: Vec<&str> = s.text.split_whitespace().collect();
    let hl = highlighted(&words, s.highlight);
    let mut px = s.size_px.max(4.0);
    let mut warnings = Vec::new();
    loop {
        warnings.clear();
        let hl_px = px * s.accent.map_or(1.0, |a| a.scale);
        let mut shaped = Vec::with_capacity(words.len());
        for (w, &h) in words.iter().zip(&hl) {
            let (font, fb, size) = match (h, s.accent) {
                (true, Some(a)) => (a.font, a.fallbacks, hl_px),
                _ => (s.font, s.fallbacks, px),
            };
            let (mut line, warns) = shape_line(lib, font, fb, w, size, s.node)?;
            track_line(&mut line, s.tracking);
            warnings.extend(warns);
            shaped.push(line);
        }
        let (space_line, _) = shape_line(lib, s.font, s.fallbacks, " ", px, s.node)?;
        let space = (space_line.width.max(px * 0.25) + s.tracking * px).max(px * 0.12);
        let widths: Vec<f32> = shaped.iter().map(|l| l.width).collect();
        let widest_word = widths.iter().copied().fold(0.0f32, f32::max);
        // fewest lines that fit (greedy count), then balanced
        let mut lines = 1usize;
        let mut cur = 0.0f32;
        for &w in &widths {
            let add = if cur > 0.0 { space + w } else { w };
            if cur > 0.0 && cur + add > s.max_w {
                lines += 1;
                cur = w;
            } else {
                cur += add;
            }
        }
        if s.run {
            lines = 1;
        }
        let fits = s.run || (widest_word <= s.max_w && lines <= s.max_lines.max(1));
        if !fits && px > s.size_px * MIN_SHRINK {
            let by = if widest_word > s.max_w { (s.max_w / widest_word).max(0.9 * 0.9) } else { 0.92 };
            px = (px * by.min(0.97)).max(s.size_px * MIN_SHRINK);
            continue;
        }
        let lines = lines.min(words.len().max(1)).min(s.max_lines.max(1)).max(1);
        let breaks = if words.is_empty() { vec![0, 0] } else { balance(&widths, space, lines) };
        // line metrics
        let mut out = Vec::with_capacity(words.len());
        let mut y = 0.0f32;
        let mut block_w = 0.0f32;
        let mut line_ws = Vec::new();
        for l in 0..lines {
            let (i, j) = (breaks[l], breaks[l + 1]);
            let lw = widths[i..j].iter().sum::<f32>() + space * (j - i).saturating_sub(1) as f32;
            line_ws.push(lw);
            block_w = block_w.max(lw);
        }
        let total: f32 = line_ws.iter().sum::<f32>().max(1.0);
        let mut read = 0.0f32;
        for l in 0..lines {
            let (i, j) = (breaks[l], breaks[l + 1]);
            let asc = shaped[i..j].iter().map(|w| w.ascent).fold(px * 0.75, f32::max);
            let desc = shaped[i..j].iter().map(|w| w.descent).fold(px * 0.2, f32::max);
            let base = y + asc;
            let mut x = (block_w - line_ws[l]) / 2.0;
            for (k, line) in shaped[i..j].iter().enumerate() {
                let from = (read + x - (block_w - line_ws[l]) / 2.0) / total;
                let to = from + line.width / total;
                out.push(Word { line: line.clone(), x, base, hl: hl[i + k], from, to });
                x += line.width + space;
            }
            read += line_ws[l];
            y = base + desc + if l + 1 < lines { px * LEADING } else { 0.0 };
        }
        let has_hl = out.iter().any(|w| w.hl);
        return Ok((Block { words: out, w: block_w, h: y, px, lines, has_hl }, warnings));
    }
}

/// Which words a raster holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Part {
    /// Everything but the highlight (all words when there is none).
    Base,
    /// Only the highlighted words.
    Highlight,
}

/// Rasterise one part and layer of a block; every part shares the block's size and origin.
/// `reveal` types the block on in reading order.
#[must_use]
pub fn raster(b: &Block, part: Part, layer: TextLayer, reveal: f64) -> Raster {
    let w = (b.w + PAD * 2.0).ceil().clamp(1.0, 16_000.0) as u32;
    let h = (b.h + PAD * 2.0).ceil().clamp(1.0, 16_000.0) as u32;
    let mut ctx = RenderContext::new(w as u16, h as u16);
    let mut res = Resources::new();
    ctx.set_paint(Color::WHITE);
    let reveal = reveal.clamp(0.0, 1.0) as f32;
    for word in &b.words {
        if (part == Part::Highlight) != word.hl || word.from > reveal + 1e-6 {
            continue;
        }
        // the word being typed shows its glyphs up to the reveal point
        let limit = if word.to <= reveal {
            f32::INFINITY
        } else {
            (reveal - word.from) / (word.to - word.from).max(1e-6) * word.line.width
        };
        for run in &word.line.runs {
            if run.face.is_color() != (layer == TextLayer::Colour) {
                continue;
            }
            let font = FontData::new(Blob::new(run.face.file.data.clone()), 0);
            let coords = run.face.normalized_coords();
            let glyphs: Vec<vello_cpu::Glyph> = run
                .glyphs
                .iter()
                .filter(|g| g.1 <= limit + 0.5)
                .map(|g| vello_cpu::Glyph { id: g.0, x: g.1, y: g.2 })
                .collect();
            ctx.set_transform(Affine::translate((f64::from(PAD + word.x), f64::from(PAD + word.base))));
            let _ = ctx
                .glyph_run(&mut res, &font)
                .font_size(run.size_px)
                .normalized_coords(&coords)
                .hint(false)
                .fill_glyphs(glyphs.into_iter());
        }
    }
    ctx.reset_transform();
    finish(&mut ctx, &mut res, w, h)
}

/// Whether a block has colour glyphs (emoji) in a part.
#[must_use]
pub fn has_colour(b: &Block, part: Part) -> bool {
    b.words.iter().any(|w| (part == Part::Highlight) == w.hl && crate::raster::has_colour(&w.line))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn highlight_matches_a_word_run_case_and_punctuation_blind() {
        let w = ["physical", "fitness,", "and", "how"];
        assert_eq!(highlighted(&w, Some("Fitness")), [false, true, false, false]);
        assert_eq!(highlighted(&w, Some("and how")), [false, false, true, true]);
        assert_eq!(highlighted(&w, Some("nowhere")), [false; 4]);
        assert_eq!(highlighted(&w, None), [false; 4]);
    }

    #[test]
    fn balanced_breaks_minimise_the_widest_line() {
        // greedy would set [3,3,3] / [3]; balanced splits 2+2
        let b = balance(&[3.0, 3.0, 3.0, 3.0], 1.0, 2);
        assert_eq!(b, vec![0, 2, 4]);
        let b = balance(&[8.0, 1.0, 1.0, 1.0], 1.0, 2);
        assert_eq!(b, vec![0, 1, 4]);
    }
}

/// The title-safe width, as a fraction of the frame width (07 §3 clamping).
pub const SAFE_W: f64 = 0.84;

/// A text node's block as the compositor draws it: one function so the critic measures exactly
/// what the engine puts on screen (09 §2).
#[derive(Debug, Clone)]
pub struct Placed {
    pub block: Block,
    pub warnings: Vec<Diagnostic>,
    /// Nominal size, wrap width (raster pixels) and line budget the block was set with.
    pub px: f32,
    pub max_w: f32,
    pub max_lines: usize,
    /// Scene units per raster pixel at node scale 1 (the zone fit included).
    pub k: f64,
    /// A lockup run: placed exactly where the layout solver put it (no title-safe clamp).
    pub run: bool,
}

impl Placed {
    /// The block's card size in scene units at node scale `scale`.
    #[must_use]
    pub fn size(&self, scale: f64) -> [f64; 2] {
        let rw = (self.block.w + PAD * 2.0).ceil().clamp(1.0, 16_000.0);
        let rh = (self.block.h + PAD * 2.0).ceil().clamp(1.0, 16_000.0);
        [f64::from(rw) * self.k * scale, f64::from(rh) * self.k * scale]
    }

    /// Where the card's centre lands for a solved position: kept inside the title-safe width.
    #[must_use]
    pub fn centre(&self, pos: [f64; 2], scale: f64, aspect: f64) -> [f64; 2] {
        if self.run {
            return pos;
        }
        let half = (aspect * SAFE_W - self.size(scale)[0]).max(0.0) / 2.0;
        [pos[0].clamp(-half, half), pos[1]]
    }
}

/// Lay out a text node for a frame `h` pixels tall. `size` is the solved size (frame heights),
/// `rest` the node's rest scale, `zone` the free zone it is set in (width, height in frame
/// heights) and `behind` whether it sits behind the subject (two lines at most). `tracking`
/// (em) set means the node is one run of a lockup: one line at its size, unclamped.
///
/// # Errors
/// As [`layout`].
#[allow(clippy::too_many_arguments)]
pub fn place(
    lib: &FontLibrary,
    font: &FontSpec,
    fallbacks: &[String],
    text: &str,
    highlight: Option<&str>,
    accent: Option<Accent<'_>>,
    node: &str,
    size: f64,
    rest: f64,
    zone: Option<[f64; 2]>,
    behind: bool,
    aspect: f64,
    h: u32,
    tracking: Option<f64>,
) -> Result<Placed, Diagnostic> {
    let run = tracking.is_some();
    let px = (size * f64::from(h)).max(4.0) as f32;
    // wrap against the title-safe width at the node's rest scale, so line breaks never jump
    // while an in/out preset animates the scale; a block in a free zone wraps to the zone and
    // shrinks to fit it, never below 70 % of its size
    let rest = rest.max(0.05);
    let wrap_w = zone.map_or(aspect * SAFE_W, |z| z[0]);
    let max_w = (wrap_w / rest * f64::from(h)) as f32;
    let max_lines = if behind { 2 } else { 3 };
    let spec = Spec {
        font,
        fallbacks,
        text,
        highlight,
        accent,
        size_px: px,
        max_w,
        max_lines,
        node,
        tracking: tracking.unwrap_or(0.0) as f32,
        run,
    };
    let (block, warnings) = layout(lib, &spec)?;
    let fit = zone.filter(|_| !run).map_or(1.0, |z| {
        let (bw, bh) = (f64::from(block.w) / f64::from(h) * rest, f64::from(block.h) / f64::from(h) * rest);
        (z[0] / bw.max(1e-6)).min(z[1] / bh.max(1e-6)).clamp(0.7, 1.0)
    });
    Ok(Placed { block, warnings, px, max_w, max_lines, k: fit / f64::from(h), run })
}
