//! Value types shared by every document schema: depth, sides, easing, lights, shadows, drift.
//! Each one is built so the slop it prevents cannot be represented (00 invariant 6).

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::codes::Code;
use crate::ids::{Name, Token, is_kebab_ident};

/// Named depth bands (01 §3). Templates and verbs never type raw z.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum Band {
    Far,
    Back,
    Subject,
    Front,
    Air,
}

impl Band {
    pub const ALL: [(&'static str, Band); 5] = [
        ("far", Band::Far),
        ("back", Band::Back),
        ("subject", Band::Subject),
        ("front", Band::Front),
        ("air", Band::Air),
    ];

    /// The band's z range in frame heights.
    #[must_use]
    pub const fn range(self) -> (f64, f64) {
        match self {
            Band::Far => (-12.0, -6.0),
            Band::Back => (-6.0, -2.0),
            Band::Subject => (-2.0, 0.5),
            Band::Front => (0.5, 3.0),
            Band::Air => (3.0, 6.0),
        }
    }
    /// Where a band reference with no offset sits. `subject` is the matte plane (z = 0).
    #[must_use]
    pub const fn anchor_z(self) -> f64 {
        match self {
            Band::Far => -8.0,
            Band::Back => -4.0,
            Band::Subject => 0.0,
            Band::Front => 1.5,
            Band::Air => 4.0,
        }
    }
    #[must_use]
    pub fn parse(s: &str) -> Option<Band> {
        Band::ALL.iter().find(|(k, _)| *k == s).map(|(_, b)| *b)
    }
}

/// A depth: a band plus an offset, or a number (`z=-8`, `z="subject+0.01"`, `z="back"`).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Depth {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub band: Option<Band>,
    pub offset: f64,
}

impl Depth {
    /// Absolute z in frame heights.
    #[must_use]
    pub fn z(self) -> f64 {
        self.band.map_or(0.0, Band::anchor_z) + self.offset
    }
    pub fn parse_str(s: &str) -> Result<Depth, &'static str> {
        let s = s.trim();
        let split = s.find(['+', '-']).filter(|&i| i > 0);
        let (head, tail) = match split {
            Some(i) => (&s[..i], &s[i..]),
            None => (s, ""),
        };
        if let Some(b) = Band::parse(head) {
            let offset = if tail.is_empty() {
                0.0
            } else {
                tail.parse::<f64>().map_err(|_| "a band offset is a number (subject+0.01)")?
            };
            if !offset.is_finite() || offset.abs() > 12.0 {
                return Err("a band offset is a finite number within ±12");
            }
            return Ok(Depth { band: Some(b), offset });
        }
        let v: f64 = s.parse().map_err(|_| "a depth is a number or a band: far back subject front air (± offset)")?;
        Depth::from_num(v)
    }
    pub fn from_num(v: f64) -> Result<Depth, &'static str> {
        if !v.is_finite() || !(-12.0..=6.0).contains(&v) {
            return Err("z is within -12..6 frame heights (far … air)");
        }
        Ok(Depth { band: None, offset: v })
    }
}

/// Which side of the subject matte a node composites on (01 §3, 07 §4).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum Side {
    Behind,
    Front,
}

impl Side {
    pub const ALL: [(&'static str, Side); 2] = [("behind", Side::Behind), ("front", Side::Front)];
}

/// `fast` 0.75×, `default`, `slow` 1.35× (07 §2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum Speed {
    Fast,
    Default,
    Slow,
}

impl Speed {
    pub const ALL: [(&'static str, Speed); 3] =
        [("fast", Speed::Fast), ("default", Speed::Default), ("slow", Speed::Slow)];
    #[must_use]
    pub const fn duration_scale(self) -> f64 {
        match self {
            Speed::Fast => 0.75,
            Speed::Default => 1.0,
            Speed::Slow => 1.35,
        }
    }
}

/// How a motion is eased. There is no general `Linear` variant: linear exists only as the two
/// narrow, explicitly justified cases the engine allows (01 §6).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Ease {
    /// A named curve from `library/curves` (`glide`, `smart-overshoot` …).
    Curve { name: Name },
    /// A named spring preset.
    Spring { name: Name },
    /// An opacity ramp shorter than 3 frames.
    LinearOpacityRamp,
    /// Path progress at constant speed, with the author's reason.
    ConstantSpeed { reason: String },
}

/// The result of reading a curve name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CurveRead {
    Named(Name),
    /// The author wrote `linear`; legal only where the caller allows it.
    Linear,
}

/// CSS and tool easing keywords that are slop in cue: models never write control points.
pub const RAW_CURVE_WORDS: &[&str] = &[
    "ease",
    "ease-in",
    "ease-out",
    "ease-in-out",
    "step-start",
    "step-end",
    "easeinout",
    "easein",
    "easeout",
    "bezier",
    "hold",
];

/// Read a curve name: `linear` and raw easing are distinguished so the caller reports the
/// right slop code.
pub fn read_curve(s: &str) -> Result<CurveRead, (Code, String)> {
    let t = s.trim();
    let lower = t.to_ascii_lowercase();
    if lower == "linear" {
        return Ok(CurveRead::Linear);
    }
    if RAW_CURVE_WORDS.contains(&lower.as_str())
        || lower.starts_with("cubic-bezier")
        || lower.starts_with("steps(")
        || lower.contains('(')
        || lower.contains(',')
    {
        return Err((Code::SlopRawCurve, format!("{t:?} is a raw easing; curves are names from the library")));
    }
    Name::parse(t).map(CurveRead::Named).map_err(|e| (Code::BadValue, e.to_string()))
}

/// A plate's light: a preset name, or explicitly none.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LightRef {
    Preset {
        name: Name,
    },
    /// `light="none"`, written explicitly (01 §2).
    None,
}

impl LightRef {
    pub fn parse(s: &str) -> Result<LightRef, String> {
        if s == "none" {
            return Ok(LightRef::None);
        }
        Name::parse(s).map(|name| LightRef::Preset { name }).map_err(|e| e.to_string())
    }
}

/// A prop's shadow (01 §5). `None` carries its reason, so an unexplained missing shadow is
/// unrepresentable.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Shadow {
    Auto,
    None { reason: String },
}

/// A camera's ambient drift (01 §4). `None` carries its reason.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Drift {
    /// 0.3–0.8% slow push plus a 0.1° sway.
    Breath,
    None {
        reason: String,
    },
}

/// A fill reference in a rig verb: a palette token or `material:<name>`.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum FillRef {
    Token { token: Token },
    Material { name: Name },
}

impl FillRef {
    pub fn parse(s: &str) -> Result<FillRef, String> {
        if let Some(m) = s.strip_prefix("material:") {
            return Name::parse(m).map(|name| FillRef::Material { name }).map_err(|e| e.to_string());
        }
        if let Some(t) = s.strip_prefix("token:") {
            return Token::parse(t).map(|token| FillRef::Token { token }).map_err(|e| e.to_string());
        }
        Token::parse(s).map(|token| FillRef::Token { token }).map_err(|e| e.to_string())
    }
}

/// A canvas size `WxH`, both positive and even (encoders need even dimensions).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct CanvasSize {
    pub w: u32,
    pub h: u32,
}

impl CanvasSize {
    pub fn parse(s: &str) -> Result<CanvasSize, &'static str> {
        let (w, h) = s.split_once('x').ok_or("canvas is WxH (1080x1920)")?;
        let w: u32 = w.parse().map_err(|_| "canvas width is an integer")?;
        let h: u32 = h.parse().map_err(|_| "canvas height is an integer")?;
        if w == 0 || h == 0 || w % 2 == 1 || h % 2 == 1 || w > 8192 || h > 8192 {
            return Err("canvas dimensions are even integers in 2..=8192");
        }
        Ok(CanvasSize { w, h })
    }
}

/// A numeric range `a..b` (dial ranges, mask levels). Units are kept as written.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Range {
    pub lo: f64,
    pub hi: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub unit: Option<String>,
}

impl Range {
    /// Parse `0..1`, `0.6..1.6`, `1.2s..3.5s`, `10..60`.
    pub fn parse(s: &str) -> Result<Range, &'static str> {
        let (a, b) = s.split_once("..").ok_or("a range is lo..hi")?;
        let (lo, ua) = split_unit(a.trim());
        let (hi, ub) = split_unit(b.trim());
        let lo: f64 = lo.parse().map_err(|_| "range bounds are numbers")?;
        let hi: f64 = hi.parse().map_err(|_| "range bounds are numbers")?;
        if !(lo.is_finite() && hi.is_finite()) || lo > hi {
            return Err("a range has lo ≤ hi");
        }
        if ua != ub {
            return Err("both range bounds use the same unit");
        }
        Ok(Range { lo, hi, unit: (!ua.is_empty()).then(|| ua.to_owned()) })
    }
    #[must_use]
    pub fn contains(&self, v: f64) -> bool {
        v >= self.lo && v <= self.hi
    }
    #[must_use]
    pub fn clamp(&self, v: f64) -> f64 {
        v.clamp(self.lo, self.hi)
    }
}

fn split_unit(s: &str) -> (&str, &str) {
    let i = s.find(|c: char| c.is_ascii_alphabetic()).unwrap_or(s.len());
    (&s[..i], &s[i..])
}

/// Is this string usable as a palette token (kebab, not a colour literal)?
#[must_use]
pub fn is_token(s: &str) -> bool {
    is_kebab_ident(s)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn depths() {
        assert_eq!(Depth::parse_str("subject+0.01").map(Depth::z), Ok(0.01));
        assert_eq!(Depth::parse_str("subject-0.05").map(Depth::z), Ok(-0.05));
        assert_eq!(Depth::parse_str("-8").map(Depth::z), Ok(-8.0));
        assert!(Depth::parse_str("middle").is_err());
        assert!(Depth::parse_str("40").is_err());
    }

    #[test]
    fn curves() {
        assert_eq!(read_curve("linear"), Ok(CurveRead::Linear));
        assert!(matches!(read_curve("cubic-bezier(.2,.8,.2,1)"), Err((Code::SlopRawCurve, _))));
        assert!(matches!(read_curve("ease-in-out"), Err((Code::SlopRawCurve, _))));
        assert!(matches!(read_curve("smart-overshoot"), Ok(CurveRead::Named(_))));
    }

    #[test]
    fn ranges() {
        assert!(Range::parse("1.2s..3.5s").is_ok());
        assert!(Range::parse("1..0").is_err());
        assert!(Range::parse("1s..3").is_err());
    }
}
