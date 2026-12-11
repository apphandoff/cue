//! `style.cue`: one file, two readers (04 §2). A TOML header the engine reads, validated by
//! schema, and a ≤ 250-word markdown body the model reads, linted so it holds judgment only.

use std::collections::{BTreeMap, BTreeSet};

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::codes::{Code, Diagnostic, Diagnostics, closest};
use crate::doc::scene::{Pacing, Parsed};
use crate::doc::values::{CanvasSize, CurveRead, read_curve};
use crate::ids::{Name, ResRef, Role, Token};
use crate::time::{Dur, Fps};

/// The hard limit on the body (04 §2).
pub const BODY_MAX_WORDS: usize = 250;

/// What a template builds (04 §2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum TemplateKind {
    ReelTalkingHead,
    MotionGraphics,
    CaptionSfx,
}

/// `[template]`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct TemplateSection {
    pub id: Name,
    pub version: u32,
    pub kind: TemplateKind,
    pub canvas: String,
    pub fps: f64,
}

/// `[resources]`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ResourcesSection {
    /// Resource DB namespace, auto-connected on clone; never shown to the model.
    pub key: String,
}

/// Caption case.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum Case {
    Sentence,
    Upper,
    Lower,
    Title,
    AsIs,
}

/// `[type].caption`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct CaptionSpec {
    pub role: Role,
    #[serde(default = "default_case")]
    pub case: Case,
    #[serde(default)]
    pub tracking: f64,
    #[serde(default = "default_max_words")]
    pub max_words: u32,
}

fn default_case() -> Case {
    Case::Sentence
}
fn default_max_words() -> u32 {
    6
}

/// `[type].keyword`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct KeywordSpec {
    pub role: Role,
    pub scale: [f64; 2],
}

/// `[type]`: roles map to `"Family:style"`; effects only ever name roles.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct TypeSection {
    pub roles: BTreeMap<Role, String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    #[specta(optional)]
    pub fallbacks: BTreeMap<Role, Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub caption: Option<CaptionSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub keyword: Option<KeywordSpec>,
}

/// A parsed font spec `"Instrument Serif:italic"`, `"Inter Display:700"`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct FontSpec {
    pub family: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub weight: Option<u16>,
    #[serde(default)]
    pub italic: bool,
}

impl FontSpec {
    pub fn parse(s: &str) -> Result<FontSpec, String> {
        let (family, style) = match s.rsplit_once(':') {
            Some((f, st)) => (f.trim(), Some(st.trim())),
            None => (s.trim(), None),
        };
        if family.is_empty() {
            return Err(format!("font {s:?} has no family"));
        }
        let mut weight = None;
        let mut italic = false;
        if let Some(st) = style {
            for part in st.split_whitespace() {
                match part {
                    "italic" => italic = true,
                    "regular" => weight = Some(400),
                    "bold" => weight = Some(700),
                    n => match n.parse::<u16>() {
                        Ok(w) if (100..=1000).contains(&w) => weight = Some(w),
                        _ => {
                            return Err(format!("font style {n:?} is italic, regular, bold or a weight 100..1000"));
                        }
                    },
                }
            }
        }
        Ok(FontSpec { family: family.to_owned(), weight, italic })
    }
}

/// Grain kinds for the glue shader (01 §8.2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
pub enum GrainKind {
    #[serde(rename = "35mm")]
    Film35,
    #[serde(rename = "16mm")]
    Film16,
    #[serde(rename = "scanlines")]
    Scanlines,
    #[serde(rename = "paper")]
    Paper,
}

/// `[optics].grain`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct Grain {
    pub kind: GrainKind,
    pub amount: f64,
}

/// `[optics].aberration`: zero at rest, blooming on hits.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct Aberration {
    pub at_rest: f64,
    pub on_hit: f64,
}

/// `[optics]`, read by the glue shader.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct Optics {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub lut: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub grain: Option<Grain>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub halation: Option<f64>,
    /// Strength of the HDR bloom: light above `bloom_threshold` spreads through a five-level
    /// pyramid. Defaults to `halation` when unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub bloom: Option<f64>,
    /// Linear-light level above which the bloom picks light up (default 0.95).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub bloom_threshold: Option<f64>,
    /// Strength of light scattered from the plates behind a subject, from 0 to 1.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub light_wrap: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub aberration: Option<Aberration>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub vignette: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub gate_weave: Option<f64>,
}

/// Print textures (01 §8.1 stage 4).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum TextureKind {
    Riso,
    Halftone,
    Stipple,
    Chalk,
    Flat,
}

/// A material's texture.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct Texture {
    pub kind: TextureKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub density: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub dot: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub angle: Option<f64>,
}

/// Edge erosion and bleed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct Edge {
    #[serde(default)]
    pub tooth: f64,
    #[serde(default)]
    pub bleed: f64,
}

/// Hand-drawn line wobble.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct Boil {
    pub fps: f64,
    pub strength: f64,
}

/// One `[materials]` entry (01 §8.1).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct Material {
    /// Source luminance → palette tokens. 2 = duotone, 3 = tritone.
    pub remap: Vec<Token>,
    #[serde(default)]
    pub levels: u32,
    pub texture: Texture,
    #[serde(default)]
    pub misregister: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub edge: Option<Edge>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub boil: Option<Boil>,
}

/// Template-level drift.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum TemplateDrift {
    /// Every camera breathes.
    Breath,
    /// Every beat carries a camera move (motion graphics).
    Always,
}

/// Velocity handoff (01 §6).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum Handoff {
    Auto,
    Off,
}

/// `[motion].in_out`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct InOut {
    #[serde(rename = "in")]
    pub in_: Vec<Name>,
    pub out: Vec<Name>,
}

/// `[motion]`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct MotionSection {
    /// The allowed curves; the first is the default.
    pub curves: Vec<String>,
    pub in_out: InOut,
    pub drift: TemplateDrift,
    pub hold_max: String,
    #[serde(default = "default_handoff")]
    pub handoff: Handoff,
}

fn default_handoff() -> Handoff {
    Handoff::Auto
}

/// `[cut]`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct CutSection {
    pub grid: String,
    pub pacing: Pacing,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub padding: Option<String>,
}

/// `[components]`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ComponentsSection {
    pub enable: Vec<Name>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub default_look: Option<Name>,
}

/// What an archetype binds to.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ArchetypeUses {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub component: Option<Name>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub res: Option<ResRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub light: Option<Name>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub role: Option<Role>,
    #[serde(default)]
    pub canvas: bool,
}

/// `[[archetype]]`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct Archetype {
    pub id: Name,
    #[serde(rename = "for")]
    pub for_: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub uses: Option<ArchetypeUses>,
}

/// `[art]`: the locked art-direction wrapper for generated layers (06 §5).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ArtSection {
    pub wrapper: String,
    pub negative: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub plate_suffix: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub prop_suffix: Option<String>,
}

/// `[audio]`: ducking and loudness (01 §11), template-tunable.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct AudioSection {
    #[serde(default = "default_duck")]
    pub duck_db: f64,
    #[serde(default = "default_attack")]
    pub attack_ms: f64,
    #[serde(default = "default_release")]
    pub release_ms: f64,
    #[serde(default = "default_lufs")]
    pub lufs: f64,
    #[serde(default = "default_tp")]
    pub true_peak_db: f64,
}

fn default_duck() -> f64 {
    -9.0
}
fn default_attack() -> f64 {
    120.0
}
fn default_release() -> f64 {
    400.0
}
fn default_lufs() -> f64 {
    -14.0
}
fn default_tp() -> f64 {
    -1.0
}

impl Default for AudioSection {
    fn default() -> Self {
        Self {
            duck_db: default_duck(),
            attack_ms: default_attack(),
            release_ms: default_release(),
            lufs: default_lufs(),
            true_peak_db: default_tp(),
        }
    }
}

/// The whole TOML header.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct StyleHeader {
    pub template: TemplateSection,
    pub resources: ResourcesSection,
    #[serde(rename = "type")]
    pub type_: TypeSection,
    pub palette: BTreeMap<Token, String>,
    #[serde(default)]
    pub optics: Optics,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    #[specta(optional)]
    pub materials: BTreeMap<Name, Material>,
    pub motion: MotionSection,
    pub cut: CutSection,
    pub components: ComponentsSection,
    #[serde(default, rename = "archetype")]
    pub archetypes: Vec<Archetype>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub art: Option<ArtSection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub audio: Option<AudioSection>,
}

/// A validated `style.cue`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct StyleCue {
    pub header: StyleHeader,
    /// The markdown body, verbatim: injected into the model's context on clone.
    pub body: String,
    pub body_words: u32,
}

impl StyleCue {
    /// The default curve (first in `[motion] curves`).
    #[must_use]
    pub fn default_curve(&self) -> Option<&str> {
        self.header.motion.curves.first().map(String::as_str)
    }
    /// Archetype ids, `raw` included.
    #[must_use]
    pub fn archetype_ids(&self) -> Vec<String> {
        let mut v: Vec<String> = self.header.archetypes.iter().map(|a| a.id.to_string()).collect();
        if !v.iter().any(|a| a == "raw") {
            v.push("raw".into());
        }
        v
    }
}

/// Is `s` a `#rrggbb` or `#rrggbbaa` colour?
#[must_use]
pub fn is_hex_colour(s: &str) -> bool {
    s.strip_prefix('#').is_some_and(|h| matches!(h.len(), 6 | 8) && h.chars().all(|c| c.is_ascii_hexdigit()))
}

fn line_of(src: &str, byte: usize) -> u32 {
    src.as_bytes()[..byte.min(src.len())].iter().filter(|&&b| b == b'\n').count() as u32 + 1
}

/// Split `+++ toml +++ body`. Returns (toml, body, line offset of the toml, line of the body).
fn split_frame(src: &str) -> Result<(&str, &str, u32, u32), Diagnostic> {
    let s = src.strip_prefix('\u{feff}').unwrap_or(src);
    let rest = s
        .strip_prefix("+++\n")
        .or_else(|| s.strip_prefix("+++\r\n"))
        .ok_or_else(|| Diagnostic::new(Code::StyleFrame, "style.cue starts with a `+++` line").pos(Some((1, 1))))?;
    let end = rest
        .find("\n+++")
        .ok_or_else(|| Diagnostic::new(Code::StyleFrame, "the TOML header is closed by a `+++` line"))?;
    let toml = &rest[..end + 1];
    let after = &rest[end + 4..];
    let body = after.strip_prefix("\r\n").or_else(|| after.strip_prefix('\n')).unwrap_or(after);
    let body_line = line_of(s, s.len() - body.len());
    Ok((toml, body, 1, body_line))
}

/// Library curves that the body linter treats as measurable vocabulary.
pub const LIBRARY_CURVES: &[&str] = &[
    "glide",
    "signature",
    "snap-settle",
    "smart-overshoot",
    "molten",
    "swing",
    "domino",
    "elastic-letters",
    "counter-sweep",
    "depth",
    "expo-out",
    "expo-in-out",
];

/// Lint the body (04 §2): ≤ 250 words, no hex, px, ms, font names or curve names.
#[must_use]
pub fn lint_body(body: &str, header: Option<&StyleHeader>, body_line: u32) -> Diagnostics {
    let mut d = Diagnostics::default();
    let words = body.split_whitespace().filter(|w| w.chars().any(char::is_alphanumeric)).count();
    if words > BODY_MAX_WORDS {
        d.push(
            Diagnostic::new(Code::StyleBodyLength, format!("the body is {words} words (max {BODY_MAX_WORDS})"))
                .at("body"),
        );
    }
    let mut families: Vec<String> = Vec::new();
    // hyphenated library curves are never English; single-word ones (`glide`, `signature`) are
    // flagged only in code spans, unless the template allows them in [motion] curves
    let mut curves: Vec<String> = LIBRARY_CURVES.iter().filter(|c| c.contains('-')).map(|s| (*s).to_owned()).collect();
    let coded: Vec<String> = LIBRARY_CURVES.iter().filter(|c| !c.contains('-')).map(|c| format!("`{c}`")).collect();
    if let Some(h) = header {
        for spec in h.type_.roles.values() {
            if let Ok(f) = FontSpec::parse(spec) {
                families.push(f.family.to_lowercase());
            }
        }
        curves.extend(h.motion.curves.iter().cloned());
    }
    let hex = regex_lite(r"#[0-9A-Fa-f]{3,8}\b");
    let px = regex_lite(r"\b\d+(\.\d+)?\s?px\b");
    let ms = regex_lite(r"\b\d+(\.\d+)?\s?(ms|s|f|fps)\b");
    let pct_frames = regex_lite(r"\b\d+(\.\d+)?\s?(dB|LUFS|°)");
    for (i, line) in body.lines().enumerate() {
        let ln = body_line + i as u32;
        let lower = line.to_lowercase();
        let mut flag = |what: String, section: &str| {
            d.push(
                Diagnostic::new(
                    Code::StyleBodyMeasurable,
                    format!("body line {}: {what} belongs in [{section}]", i + 1),
                )
                .at("body")
                .pos(Some((ln, 1))),
            );
        };
        if let Some(m) = hex.as_ref().and_then(|r| r.find(line)) {
            flag(format!("{:?}", m.as_str()), "palette");
        }
        if let Some(m) = px.as_ref().and_then(|r| r.find(line)) {
            flag(format!("{:?}", m.as_str()), "type");
        }
        if let Some(m) = ms.as_ref().and_then(|r| r.find(line)) {
            flag(format!("{:?}", m.as_str()), "motion");
        }
        if let Some(m) = pct_frames.as_ref().and_then(|r| r.find(line)) {
            flag(format!("{:?}", m.as_str()), "optics");
        }
        for f in &families {
            if !f.is_empty() && lower.contains(f.as_str()) {
                flag(format!("the font name {f:?}"), "type");
            }
        }
        for c in &coded {
            if lower.contains(c.as_str()) {
                flag(format!("the curve name {c}"), "motion");
            }
        }
        for c in &curves {
            if lower.split(|ch: char| !(ch.is_alphanumeric() || ch == '-')).any(|w| w == c.as_str()) {
                flag(format!("the curve name {c:?}"), "motion");
            }
        }
    }
    d
}

fn regex_lite(p: &str) -> Option<regex::Regex> {
    regex::Regex::new(p).ok()
}

fn schema(msg: impl Into<String>, at: &str) -> Diagnostic {
    Diagnostic::new(Code::StyleSchema, msg).at(at.to_owned())
}

/// Semantic checks on a deserialized header.
#[must_use]
pub fn check_header(h: &StyleHeader) -> Diagnostics {
    let mut d = Diagnostics::default();
    if h.template.version == 0 {
        d.push(schema("template versions start at 1", "[template].version"));
    }
    if let Err(e) = CanvasSize::parse(&h.template.canvas) {
        d.push(schema(e, "[template].canvas"));
    }
    if Fps::from_f64(h.template.fps).is_none() {
        d.push(schema("fps is one of 23.976 24 25 29.97 30 48 50 59.94 60 120", "[template].fps"));
    }
    if h.resources.key.is_empty() || !h.resources.key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        d.push(schema("resources.key is [A-Za-z0-9_-]+", "[resources].key"));
    }
    // palette
    if h.palette.is_empty() {
        d.push(schema("the palette defines at least one token", "[palette]"));
    }
    for (t, v) in &h.palette {
        if !is_hex_colour(v) {
            d.push(schema(format!("palette.{t} = {v:?} is #rrggbb or #rrggbbaa"), "[palette]"));
        }
    }
    let tokens: BTreeSet<&str> = h.palette.keys().map(Token::as_str).collect();
    // type
    if h.type_.roles.is_empty() {
        d.push(schema("[type] maps at least one role", "[type].roles"));
    }
    for (role, spec) in &h.type_.roles {
        if let Err(e) = FontSpec::parse(spec) {
            d.push(schema(format!("role {role}: {e}"), "[type].roles"));
        }
    }
    for role in h.type_.fallbacks.keys() {
        if !h.type_.roles.contains_key(role) {
            d.push(schema(format!("fallbacks for undefined role `{role}`"), "[type].fallbacks"));
        }
    }
    let role_ok = |r: &Role| h.type_.roles.contains_key(r);
    if let Some(c) = &h.type_.caption {
        if !role_ok(&c.role) {
            d.push(schema(format!("caption role `{}` is not in [type].roles", c.role), "[type].caption"));
        }
        if c.max_words == 0 || c.max_words > 12 {
            d.push(schema("caption.max_words is 1..12", "[type].caption"));
        }
    }
    if let Some(k) = &h.type_.keyword {
        if !role_ok(&k.role) {
            d.push(schema(format!("keyword role `{}` is not in [type].roles", k.role), "[type].keyword"));
        }
        if !(k.scale[0] > 0.0 && k.scale[0] <= k.scale[1]) {
            d.push(schema("keyword.scale is [lo, hi] with 0 < lo ≤ hi", "[type].keyword"));
        }
    }
    // optics
    let unit = |v: Option<f64>, at: &str, d: &mut Diagnostics| {
        if let Some(v) = v
            && !(0.0..=1.0).contains(&v)
        {
            d.push(schema(format!("{v} is in 0..1"), at));
        }
    };
    unit(h.optics.light_wrap, "[optics].light_wrap", &mut d);
    unit(h.optics.halation, "[optics].halation", &mut d);
    unit(h.optics.vignette, "[optics].vignette", &mut d);
    unit(h.optics.gate_weave, "[optics].gate_weave", &mut d);
    unit(h.optics.grain.as_ref().map(|g| g.amount), "[optics].grain", &mut d);
    if let Some(a) = &h.optics.aberration {
        unit(Some(a.at_rest), "[optics].aberration", &mut d);
        unit(Some(a.on_hit), "[optics].aberration", &mut d);
    }
    if let Some(l) = &h.optics.lut
        && (!l.ends_with(".cube") || l.contains("..") || l.starts_with('/'))
    {
        d.push(schema("lut is a .cube path inside the template folder", "[optics].lut"));
    }
    // materials
    for (name, m) in &h.materials {
        let at = format!("[materials.{name}]");
        if !(2..=3).contains(&m.remap.len()) {
            d.push(schema("remap lists 2 (duotone) or 3 (tritone) tokens", &at));
        }
        for t in &m.remap {
            if !tokens.contains(t.as_str()) {
                d.push(
                    Diagnostic::new(Code::StyleToken, format!("remap token `{t}` is not in [palette]"))
                        .at(at.clone())
                        .did_you_mean(closest(t.as_str(), tokens.iter().copied())),
                );
            }
        }
        if m.levels > 16 {
            d.push(schema("levels is 0 (continuous) or 1..16", &at));
        }
        unit(m.texture.density, &at, &mut d);
        unit(Some(m.misregister.abs().min(1.0)), &at, &mut d);
        if m.misregister.abs() > 0.02 {
            d.push(schema("misregister is ≤ 0.02 of frame height", &at));
        }
        if let Some(e) = &m.edge {
            unit(Some(e.tooth), &at, &mut d);
            unit(Some(e.bleed), &at, &mut d);
        }
        if let Some(b) = &m.boil {
            if !(1.0..=24.0).contains(&b.fps) {
                d.push(schema("boil.fps is 1..24", &at));
            }
            unit(Some(b.strength), &at, &mut d);
        }
    }
    // motion
    if h.motion.curves.is_empty() {
        d.push(schema("[motion] curves lists at least one curve (the first is the default)", "[motion].curves"));
    }
    for c in &h.motion.curves {
        match read_curve(c) {
            Ok(CurveRead::Named(_)) => {}
            Ok(CurveRead::Linear) => {
                d.push(Diagnostic::new(Code::SlopLinear, "linear is not an allowed curve").at("[motion].curves"))
            }
            Err((code, msg)) => d.push(Diagnostic::new(code, msg).at("[motion].curves")),
        }
    }
    match Dur::parse(&h.motion.hold_max) {
        Ok(dur) if dur.value > 0.0 => {}
        _ => d.push(schema(
            format!("hold_max {:?} is a positive duration (1.2s)", h.motion.hold_max),
            "[motion].hold_max",
        )),
    }
    // cut
    if !matches!(h.cut.grid.as_str(), "words" | "shots") {
        d.push(schema("cut.grid is words or shots", "[cut].grid"));
    }
    if let Some(p) = &h.cut.padding
        && Dur::parse(p).is_err()
    {
        d.push(schema(format!("cut.padding {p:?} is a duration (25ms)"), "[cut].padding"));
    }
    // components + archetypes
    let enabled: BTreeSet<&str> = h.components.enable.iter().map(Name::as_str).collect();
    if enabled.len() != h.components.enable.len() {
        d.push(schema("a component is enabled twice", "[components].enable"));
    }
    let mut ids = BTreeSet::new();
    for a in &h.archetypes {
        let at = format!("[[archetype]] {}", a.id);
        if !ids.insert(a.id.as_str()) {
            d.push(schema("archetype declared twice", &at));
        }
        if a.for_.trim().is_empty() {
            d.push(schema("an archetype says what it is `for`", &at));
        }
        if let Some(u) = &a.uses {
            if let Some(c) = &u.component
                && !enabled.contains(c.as_str())
            {
                d.push(
                    Diagnostic::new(
                        Code::StyleSchema,
                        format!("archetype uses component `{c}` which [components] does not enable"),
                    )
                    .at(at.clone())
                    .did_you_mean(closest(c.as_str(), enabled.iter().copied())),
                );
            }
            if let Some(r) = &u.role
                && !role_ok(r)
            {
                d.push(schema(format!("archetype role `{r}` is not in [type].roles"), &at));
            }
        }
    }
    if let Some(au) = &h.audio
        && (!(-30.0..=0.0).contains(&au.duck_db)
            || au.attack_ms <= 0.0
            || au.release_ms <= 0.0
            || !(-30.0..=-6.0).contains(&au.lufs)
            || au.true_peak_db > 0.0)
    {
        d.push(schema("audio: duck_db −30..0, attack/release > 0, lufs −30..−6, true_peak_db ≤ 0", "[audio]"));
    }
    d
}

/// Parse, validate and lint a whole `style.cue`.
#[must_use]
pub fn parse_style(src: &str) -> Parsed<StyleCue> {
    let mut diags = Diagnostics::default();
    let (toml_src, body, _, body_line) = match split_frame(src) {
        Ok(v) => v,
        Err(d) => {
            diags.push(d);
            return Parsed { doc: None, diagnostics: diags };
        }
    };
    let header: Option<StyleHeader> = match toml::from_str::<StyleHeader>(toml_src) {
        Ok(h) => Some(h),
        Err(e) => {
            let line = e.span().map(|s| line_of(toml_src, s.start) + 1);
            let msg = e.message().to_owned();
            let code = if msg.contains("linear") { Code::SlopLinear } else { Code::StyleSchema };
            diags.push(Diagnostic::new(code, msg).at("header").pos(line.map(|l| (l, 1))));
            None
        }
    };
    if let Some(h) = &header {
        diags.extend(check_header(h));
    }
    diags.extend(lint_body(body, header.as_ref(), body_line));
    let words = body.split_whitespace().filter(|w| w.chars().any(char::is_alphanumeric)).count() as u32;
    let doc = match (diags.has_errors(), header) {
        (false, Some(header)) => Some(StyleCue { header, body: body.to_owned(), body_words: words }),
        _ => None,
    };
    Parsed { doc, diagnostics: diags }
}
