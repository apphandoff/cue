//! Text shaping and font fallback (01 §14). Fonts are explicit (library + template + space),
//! every role resolves to a stack, text is itemised by script, each run is checked against the
//! font's cmap and shaped with rustybuzz; fallback runs are scaled to the primary's x-height.
//! A glyph nothing covers is `E_GLYPH_MISSING`: `.notdef` boxes are unrepresentable.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::sync::Arc;

use cue_contracts::cfg::style::FontSpec;
use cue_contracts::codes::{Code, Diagnostic};
use cue_contracts::ids::ContentHash;
use serde::Deserialize;
use unicode_script::{Script, UnicodeScript};

/// A font library failure.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("fonts {file}: {reason}")]
pub struct FontError {
    pub file: String,
    pub reason: String,
}

#[derive(Debug, Deserialize)]
struct FamilyEntry {
    name: String,
    class: String,
    files: BTreeMap<String, String>,
    #[serde(default)]
    axes: BTreeMap<String, f32>,
    #[serde(default)]
    scripts: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct Manifest {
    family: Vec<FamilyEntry>,
}

/// One loaded font file.
#[derive(Debug, Clone)]
pub struct FontFile {
    pub data: Arc<Vec<u8>>,
    pub hash: ContentHash,
}

/// A face: a file plus fixed axis values (a family's optical size, the role's weight).
#[derive(Debug, Clone)]
pub struct Face {
    pub family: String,
    pub class: String,
    pub file: FontFile,
    pub axes: BTreeMap<String, f32>,
    pub scripts: Vec<String>,
}

impl Face {
    fn rb(&self) -> Option<rustybuzz::Face<'_>> {
        let mut f = rustybuzz::Face::from_slice(&self.file.data, 0)?;
        let vars: Vec<rustybuzz::Variation> = self
            .axes
            .iter()
            .filter_map(|(k, v)| {
                let tag = k.as_bytes();
                (tag.len() == 4).then(|| rustybuzz::Variation {
                    tag: rustybuzz::ttf_parser::Tag::from_bytes(&[tag[0], tag[1], tag[2], tag[3]]),
                    value: *v,
                })
            })
            .collect();
        f.set_variations(&vars);
        Some(f)
    }

    /// Does the face map every character of `s` to a real glyph?
    #[must_use]
    pub fn covers(&self, s: &str) -> bool {
        self.rb().is_some_and(|f| s.chars().all(|c| c.is_whitespace() || c.is_control() || f.glyph_index(c).is_some()))
    }

    /// Whether the face draws its own colours (COLR, CBDT or sbix): its runs rasterise to the
    /// untinted colour layer.
    #[must_use]
    pub fn is_color(&self) -> bool {
        self.rb().is_some_and(|f| {
            let t = f.tables();
            t.colr.is_some() || t.cbdt.is_some() || t.sbix.is_some()
        })
    }

    /// x-height in font units per em (falls back to 0.5 em).
    #[must_use]
    pub fn x_height_em(&self) -> f32 {
        self.rb()
            .map_or(0.5, |f| f.x_height().map_or(0.5, |x| f32::from(x) / f32::from(f.units_per_em().max(1) as u16)))
    }

    /// Normalised variation coordinates (F2Dot14) in the font's axis order, for Vello.
    #[must_use]
    pub fn normalized_coords(&self) -> Vec<i16> {
        let Some(f) = rustybuzz::Face::from_slice(&self.file.data, 0) else { return Vec::new() };
        f.variation_axes()
            .into_iter()
            .map(|ax| {
                let tag = ax.tag.to_bytes();
                let key = String::from_utf8_lossy(&tag).into_owned();
                let v = self.axes.get(&key).copied().unwrap_or(ax.def_value);
                let n = if v < ax.def_value {
                    (v - ax.def_value) / (ax.def_value - ax.min_value).max(f32::EPSILON)
                } else {
                    (v - ax.def_value) / (ax.max_value - ax.def_value).max(f32::EPSILON)
                };
                (n.clamp(-1.0, 1.0) * 16384.0).round() as i16
            })
            .collect()
    }
}

/// The font library.
#[derive(Debug, Clone, Default)]
pub struct FontLibrary {
    faces: Vec<(String, bool, Face)>, // (family, italic, face)
}

fn script_name(s: Script) -> String {
    format!("{s:?}")
}

impl FontLibrary {
    /// Load `library/fonts/fonts.toml`; template fonts are added with [`FontLibrary::add`].
    pub fn load(dir: &Path) -> Result<FontLibrary, FontError> {
        let mpath = dir.join("fonts.toml");
        let src = fs::read_to_string(&mpath)
            .map_err(|e| FontError { file: mpath.display().to_string(), reason: e.to_string() })?;
        let m: Manifest = toml::from_str(&src)
            .map_err(|e| FontError { file: mpath.display().to_string(), reason: e.message().to_owned() })?;
        let mut lib = FontLibrary::default();
        let mut cache: BTreeMap<String, FontFile> = BTreeMap::new();
        for fam in m.family {
            for (style, file) in &fam.files {
                let ff = match cache.get(file) {
                    Some(f) => f.clone(),
                    None => {
                        let p = dir.join(file);
                        let bytes = fs::read(&p)
                            .map_err(|e| FontError { file: p.display().to_string(), reason: e.to_string() })?;
                        if rustybuzz::Face::from_slice(&bytes, 0).is_none() {
                            return Err(FontError {
                                file: p.display().to_string(),
                                reason: "not a readable OpenType font".into(),
                            });
                        }
                        let f = FontFile { hash: ContentHash::of(&bytes), data: Arc::new(bytes) };
                        cache.insert(file.clone(), f.clone());
                        f
                    }
                };
                let face = Face {
                    family: fam.name.clone(),
                    class: fam.class.clone(),
                    file: ff,
                    axes: fam.axes.clone(),
                    scripts: fam.scripts.clone(),
                };
                lib.faces.push((fam.name.clone(), style == "italic", face));
            }
        }
        Ok(lib)
    }

    /// Add a template or space font file under a family name.
    pub fn add(&mut self, family: &str, class: &str, italic: bool, bytes: Vec<u8>) -> Result<(), FontError> {
        if rustybuzz::Face::from_slice(&bytes, 0).is_none() {
            return Err(FontError { file: family.into(), reason: "not a readable OpenType font".into() });
        }
        let file = FontFile { hash: ContentHash::of(&bytes), data: Arc::new(bytes) };
        self.faces.push((
            family.into(),
            italic,
            Face { family: family.into(), class: class.into(), file, axes: BTreeMap::new(), scripts: vec![] },
        ));
        Ok(())
    }

    /// Does the library hold this family?
    #[must_use]
    pub fn has_family(&self, family: &str) -> bool {
        self.faces.iter().any(|(f, _, _)| f == family)
    }

    fn face(&self, family: &str, italic: bool, weight: Option<u16>) -> Option<Face> {
        let pick = self
            .faces
            .iter()
            .find(|(f, i, _)| f == family && *i == italic)
            .or_else(|| self.faces.iter().find(|(f, _, _)| f == family))?;
        let mut face = pick.2.clone();
        if let Some(w) = weight {
            face.axes.insert("wght".into(), f32::from(w));
        }
        Some(face)
    }

    /// The fallback stack for a role (01 §14): template font → declared fallbacks → closest
    /// library family of the same class → Noto for each script.
    #[must_use]
    pub fn stack(&self, spec: &FontSpec, fallbacks: &[String]) -> Vec<Face> {
        let mut out = Vec::new();
        let push = |f: Option<Face>, out: &mut Vec<Face>| {
            if let Some(f) = f
                && !out.iter().any(|x: &Face| x.family == f.family && x.axes == f.axes)
            {
                out.push(f);
            }
        };
        push(self.face(&spec.family, spec.italic, spec.weight), &mut out);
        for fb in fallbacks {
            let s = FontSpec::parse(fb).unwrap_or(FontSpec {
                family: fb.clone(),
                weight: spec.weight,
                italic: spec.italic,
            });
            push(self.face(&s.family, s.italic, s.weight.or(spec.weight)), &mut out);
        }
        let class = out.first().map(|f| f.class.clone()).unwrap_or_else(|| "sans".into());
        let same_class: Vec<String> = self
            .faces
            .iter()
            .filter(|(_, _, f)| f.class == class && f.scripts.is_empty())
            .map(|(n, _, _)| n.clone())
            .collect();
        for fam in same_class {
            push(self.face(&fam, spec.italic, spec.weight), &mut out);
        }
        let noto: Vec<String> =
            self.faces.iter().filter(|(_, _, f)| !f.scripts.is_empty()).map(|(n, _, _)| n.clone()).collect();
        for fam in noto {
            push(self.face(&fam, false, spec.weight), &mut out);
        }
        out
    }
}

/// One shaped run, ready to draw.
#[derive(Debug, Clone)]
pub struct ShapedRun {
    pub face: Face,
    /// Glyph id, x, y in pixels at `size_px`, relative to the line origin (baseline).
    pub glyphs: Vec<(u32, f32, f32)>,
    pub size_px: f32,
    pub advance: f32,
    pub fallback: bool,
    pub rtl: bool,
}

/// A shaped line.
#[derive(Debug, Clone)]
pub struct ShapedLine {
    pub runs: Vec<ShapedRun>,
    pub width: f32,
    pub ascent: f32,
    pub descent: f32,
}

fn itemise(text: &str) -> Vec<(Script, String)> {
    let mut runs: Vec<(Script, String)> = Vec::new();
    for c in text.chars() {
        let sc = c.script();
        let sc = if matches!(sc, Script::Common | Script::Inherited) {
            runs.last().map_or(Script::Latin, |r| r.0)
        } else {
            sc
        };
        match runs.last_mut() {
            Some((s, buf)) if *s == sc => buf.push(c),
            _ => runs.push((sc, c.to_string())),
        }
    }
    runs
}

/// Shape one line of text for a role at a pixel size. Warnings are `W_FONT_FALLBACK`; an
/// uncovered character is `E_GLYPH_MISSING`.
pub fn shape_line(
    lib: &FontLibrary,
    spec: &FontSpec,
    fallbacks: &[String],
    text: &str,
    size_px: f32,
    node: &str,
) -> Result<(ShapedLine, Vec<Diagnostic>), Diagnostic> {
    let stack = lib.stack(spec, fallbacks);
    let Some(primary) = stack.first().cloned() else {
        return Err(Diagnostic::new(
            Code::RoleMissing,
            format!("font {:?} is not installed and not in resources/fonts/", spec.family),
        )
        .at(node));
    };
    let primary_xh = primary.x_height_em();
    let mut warnings = Vec::new();
    let mut runs = Vec::new();
    let mut pen = 0.0f32;
    let mut ascent = 0.0f32;
    let mut descent = 0.0f32;
    for (script, piece) in itemise(text) {
        // split the piece further where the chosen face stops covering
        let mut rest: Vec<char> = piece.chars().collect();
        while !rest.is_empty() {
            // longest prefix covered by the earliest face in the stack
            let mut chosen: Option<(usize, usize)> = None; // (face idx, len)
            for (fi, f) in stack.iter().enumerate() {
                let mut len = 0;
                while len < rest.len() && f.covers(&rest[len].to_string()) {
                    len += 1;
                }
                if len > 0 {
                    chosen = Some((fi, len));
                    break;
                }
            }
            let Some((fi, len)) = chosen else {
                let c = rest[0];
                return Err(Diagnostic::new(
                    Code::GlyphMissing,
                    format!("E_GLYPH_MISSING({node}, U+{:04X})", c as u32),
                )
                .at(node));
            };
            let s: String = rest[..len].iter().collect();
            rest.drain(..len);
            let face = stack[fi].clone();
            let fallback = fi != 0;
            let scale_fix = if fallback { primary_xh / face.x_height_em().max(0.1) } else { 1.0 };
            if fallback {
                warnings.push(
                    Diagnostic::new(Code::WFontFallback, format!("W_FONT_FALLBACK({node}, {}, {s:?})", spec.family))
                        .at(node),
                );
            }
            let Some(rb) = face.rb() else { continue };
            let upem = f32::from(rb.units_per_em().max(1) as u16);
            let px = size_px * scale_fix;
            let k = px / upem;
            let mut buf = rustybuzz::UnicodeBuffer::new();
            buf.push_str(&s);
            let rtl = matches!(script, Script::Arabic | Script::Hebrew | Script::Syriac | Script::Thaana);
            buf.set_direction(if rtl { rustybuzz::Direction::RightToLeft } else { rustybuzz::Direction::LeftToRight });
            let out = rustybuzz::shape(&rb, &[], buf);
            let mut glyphs = Vec::with_capacity(out.len());
            let start = pen;
            for (info, pos) in out.glyph_infos().iter().zip(out.glyph_positions()) {
                if info.glyph_id == 0 && !s.chars().all(char::is_whitespace) {
                    return Err(Diagnostic::new(
                        Code::GlyphMissing,
                        format!("E_GLYPH_MISSING({node}, .notdef in {s:?})"),
                    )
                    .at(node));
                }
                glyphs.push((info.glyph_id, pen + pos.x_offset as f32 * k, -(pos.y_offset as f32) * k));
                pen += pos.x_advance as f32 * k;
            }
            ascent = ascent.max(f32::from(rb.ascender()) * k);
            descent = descent.max(-f32::from(rb.descender()) * k);
            runs.push(ShapedRun { face, glyphs, size_px: px, advance: pen - start, fallback, rtl });
            let _ = script_name(script);
        }
    }
    Ok((ShapedLine { runs, width: pen, ascent, descent }, warnings))
}

/// Letter-space a shaped line by `em` (of each run's size) between glyphs: tight display
/// tracking (-0.045 em) or open caps. The trailing glyph gets none, so the width stays honest.
pub fn track_line(line: &mut ShapedLine, em: f32) {
    if em == 0.0 {
        return;
    }
    let total: usize = line.runs.iter().map(|r| r.glyphs.len()).sum();
    let mut i = 0usize;
    let mut shift = 0.0f32;
    for run in &mut line.runs {
        let step = em * run.size_px;
        let start = shift;
        for g in &mut run.glyphs {
            g.1 += shift;
            i += 1;
            if i < total {
                shift += step;
            }
        }
        run.advance += shift - start;
    }
    line.width += shift;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lib() -> FontLibrary {
        FontLibrary::load(&Path::new(env!("CARGO_MANIFEST_DIR")).join("../../library/fonts")).unwrap()
    }

    #[test]
    fn mixed_scripts_fall_back_without_notdef() {
        let l = lib();
        let spec = FontSpec { family: "Instrument Serif".into(), weight: None, italic: true };
        // Latin in the primary, Arabic and Devanagari from Noto, all shaped
        let (line, warns) = shape_line(&l, &spec, &[], "attention مرحبا नमस्ते", 64.0, "b07.keyword").unwrap();
        assert!(line.runs.len() >= 3);
        assert!(!line.runs[0].fallback);
        assert!(warns.iter().all(|w| w.code == Code::WFontFallback) && !warns.is_empty());
        assert!(line.runs.iter().flat_map(|r| r.glyphs.iter()).all(|g| g.0 != 0));
        assert!(line.runs.iter().any(|r| r.rtl));
    }

    #[test]
    fn uncovered_glyph_is_a_compile_error() {
        let l = lib();
        let spec = FontSpec { family: "Inter".into(), weight: Some(600), italic: false };
        // a private-use code point no library font maps
        let err = shape_line(&l, &spec, &[], "ok \u{10FFFD}", 48.0, "b01.k").unwrap_err();
        assert_eq!(err.code, Code::GlyphMissing);
        assert!(err.message.contains("U+10FFFD"));
    }

    /// Emoji fall back to the bundled colour font, ZWJ sequences shape to one glyph, and the run
    /// is marked colour (01 §14).
    #[test]
    fn emoji_fall_back_to_the_colour_font() {
        let l = lib();
        let spec = FontSpec { family: "Instrument Serif".into(), weight: None, italic: true };
        let (line, warns) =
            shape_line(&l, &spec, &[], "attention \u{1F600}\u{1F3AC}\u{1F469}\u{200D}\u{1F4BB}", 64.0, "b07.k")
                .unwrap();
        let emoji: Vec<_> = line.runs.iter().filter(|r| r.face.family == "Noto Color Emoji").collect();
        assert_eq!(emoji.len(), 1, "one emoji run");
        assert!(emoji[0].face.is_color() && !line.runs[0].face.is_color());
        assert_eq!(emoji[0].glyphs.len(), 3, "the woman-technologist ZWJ sequence is one glyph");
        assert!(emoji[0].glyphs.iter().all(|g| g.0 != 0));
        assert!(warns.iter().any(|w| w.message.contains("W_FONT_FALLBACK")));
    }

    #[test]
    fn variable_weight_coords() {
        let l = lib();
        let spec = FontSpec { family: "Inter Display".into(), weight: Some(800), italic: false };
        let st = l.stack(&spec, &[]);
        let coords = st[0].normalized_coords();
        assert_eq!(coords.len(), 2, "opsz and wght");
        assert!(coords.iter().any(|c| *c > 0), "{coords:?}");
    }
}
