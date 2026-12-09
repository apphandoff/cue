//! The craft runner's jobs (v1 §2.6): deterministic procedural tools that make the resources a
//! template or the Toolsmith needs, never pixels in a document. Every job writes files into the
//! space's resources (content-addressed, `origin = generated`), or a named curve into the
//! space's curve library, and answers with what it made.
//!
//! The geometry tools (`stroke`, `arrow`, `bracket`, `diagram`, `chart`) write plain-path SVGs
//! the engine imports as `shape import="@res:illustrations/<name>"` (colour, width, draw-on and
//! boil come from the shape node, so the art is themeable); a chart or a diagram is several
//! layers (`<name>-grid`, `<name>-s1`, …) so each animates on its own. The lab tools write a
//! `.cube` LUT or grey-scale PNGs (masks, gobos, textures). `fit-curve` fits a named curve to
//! sampled motion. `script` runs a sandboxed Python script that writes files into its output
//! folder.
//!
//! Coordinates are in a unit box (0..1 both ways, y down) scaled by `aspect` (width / height).

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::ids::{Anchor, Name};

/// One craft job.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "tool", rename_all = "kebab-case")]
pub enum CraftJob {
    Stroke(StrokeSpec),
    Arrow(ArrowSpec),
    Bracket(BracketSpec),
    Diagram(DiagramSpec),
    Chart(ChartSpec),
    Lut(LutSpec),
    TornMask(TornSpec),
    Gobo(GoboSpec),
    Texture(TextureSpec),
    FitCurve(FitCurveSpec),
    Script(ScriptSpec),
}

impl CraftJob {
    /// The name the job's outputs are filed under.
    #[must_use]
    pub fn name(&self) -> &Name {
        match self {
            CraftJob::Stroke(s) => &s.name,
            CraftJob::Arrow(s) => &s.name,
            CraftJob::Bracket(s) => &s.name,
            CraftJob::Diagram(s) => &s.name,
            CraftJob::Chart(s) => &s.name,
            CraftJob::Lut(s) => &s.name,
            CraftJob::TornMask(s) => &s.name,
            CraftJob::Gobo(s) => &s.name,
            CraftJob::Texture(s) => &s.name,
            CraftJob::FitCurve(s) => &s.name,
            CraftJob::Script(s) => &s.name,
        }
    }
}

/// How hand-made a line looks: 0 = drafted, 1 = a quick marker.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Hand {
    /// Wobble along the line, 0..1.
    #[serde(default = "default_rough")]
    pub rough: f64,
    /// Overdrawn passes, 1..3 (a marker goes over itself).
    #[serde(default = "one")]
    pub passes: u32,
    /// The jitter seed; the same seed redraws the same line.
    #[serde(default)]
    pub seed: u32,
}

fn default_rough() -> f64 {
    0.35
}
fn one() -> u32 {
    1
}
fn one_f() -> f64 {
    1.0
}

impl Default for Hand {
    fn default() -> Self {
        Hand { rough: default_rough(), passes: 1, seed: 0 }
    }
}

/// An accent stroke.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum StrokeKind {
    /// A marker line under a word.
    Underline,
    /// A rising tapered sweep.
    Swoosh,
    /// A loose loop around something.
    Circle,
    /// A line through a word.
    Strike,
    /// A tick.
    Check,
    /// An X.
    Cross,
    /// Short rays out of a point (an emphasis burst).
    Burst,
    /// A zig-zag scribble filling a box.
    Scribble,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct StrokeSpec {
    pub name: Name,
    pub kind: StrokeKind,
    /// The box's width / height.
    #[serde(default = "one_f")]
    pub aspect: f64,
    #[serde(default)]
    pub hand: Hand,
}

/// An arrow's head.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum Head {
    /// Two strokes.
    #[default]
    Open,
    /// A filled triangle outline.
    Closed,
    None,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct ArrowSpec {
    pub name: Name,
    /// Tail and tip in the unit box.
    pub from: [f64; 2],
    pub to: [f64; 2],
    /// Sideways bow as a fraction of the length (−1..1, + bows left of travel).
    #[serde(default)]
    pub bend: f64,
    #[serde(default)]
    pub head: Head,
    /// Heads at both ends.
    #[serde(default)]
    pub both: bool,
    #[serde(default = "one_f")]
    pub aspect: f64,
    #[serde(default)]
    pub hand: Hand,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum BracketKind {
    /// `{` curly brace.
    Brace,
    /// `[` square bracket.
    Square,
    /// `(` round.
    Round,
    /// Two corner marks (a viewfinder).
    Corners,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct BracketSpec {
    pub name: Name,
    pub kind: BracketKind,
    /// The bracket opens to the right (`[`) by default; `facing` turns it: right|left|up|down.
    #[serde(default = "right")]
    pub facing: String,
    #[serde(default = "one_f")]
    pub aspect: f64,
    #[serde(default)]
    pub hand: Hand,
}

fn right() -> String {
    "right".into()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum NodeShape {
    #[default]
    Box,
    Circle,
    Pill,
    Diamond,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct DiagramNode {
    pub id: Name,
    /// Centre in the unit box.
    pub at: [f64; 2],
    /// Width, height in the unit box.
    pub size: [f64; 2],
    #[serde(default)]
    pub shape: NodeShape,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct DiagramEdge {
    pub from: Name,
    pub to: Name,
    #[serde(default)]
    pub bend: f64,
    #[serde(default)]
    pub head: Head,
}

/// Nodes and edges: two layers (`<name>-nodes`, `<name>-edges`); labels are `text` nodes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct DiagramSpec {
    pub name: Name,
    pub nodes: Vec<DiagramNode>,
    #[serde(default)]
    pub edges: Vec<DiagramEdge>,
    #[serde(default = "one_f")]
    pub aspect: f64,
    #[serde(default)]
    pub hand: Hand,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum ChartKind {
    Bar,
    /// Bars of each index stacked.
    StackedBar,
    Line,
    Area,
    Radar,
}

/// A data chart: a `-grid` layer and one layer per series (`-s1`, `-s2`, …); labels and values
/// are `text` nodes, so they share the template's type.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct ChartSpec {
    pub name: Name,
    pub kind: ChartKind,
    /// Series × values (≥ 1 series, ≥ 2 values each; radar ≥ 3).
    pub series: Vec<Vec<f64>>,
    /// The value axis top; the data's own maximum (rounded up) when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub max: Option<f64>,
    /// Smooth lines (monotone cubic) instead of straight segments.
    #[serde(default)]
    pub smooth: bool,
    /// Grid lines across the value axis (0 = none).
    #[serde(default = "four")]
    pub grid: u32,
    #[serde(default = "wide")]
    pub aspect: f64,
}

fn four() -> u32 {
    4
}
fn wide() -> f64 {
    16.0 / 9.0
}

/// A colour grade baked to a 3D LUT (`.cube`). Every field is optional and neutral by default;
/// the stages run in order: exposure → white balance → contrast → lift/gamma/gain → split tone →
/// saturation → duotone → film shoulder.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct LutSpec {
    pub name: Name,
    /// Grid size: 17, 33 or 65 (33 when 0).
    #[serde(default)]
    pub size: u32,
    /// Stops.
    #[serde(default)]
    pub exposure: f64,
    /// −1 cool … +1 warm.
    #[serde(default)]
    pub temperature: f64,
    /// −1 green … +1 magenta.
    #[serde(default)]
    pub tint: f64,
    /// −1..1 around mid grey.
    #[serde(default)]
    pub contrast: f64,
    /// Per-channel offsets of the darks (−0.2..0.2).
    #[serde(default)]
    pub lift: [f64; 3],
    /// Per-channel gamma (0 = 1).
    #[serde(default)]
    pub gamma: [f64; 3],
    /// Per-channel gain (0 = 1).
    #[serde(default)]
    pub gain: [f64; 3],
    /// The colour the shadows lean to, and the highlights (linear RGB 0..1, zero = none).
    #[serde(default)]
    pub shadows: [f64; 3],
    #[serde(default)]
    pub highlights: [f64; 3],
    /// How far the split tone leans (0..1).
    #[serde(default)]
    pub split: f64,
    /// 0 = grey, 1 = as is (the default), 2 = doubled.
    #[serde(default = "one_f")]
    pub saturation: f64,
    /// Map luma onto two inks (dark, light), linear RGB; `duotone_mix` 0..1 (1 by default).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub duotone: Option<[[f64; 3]; 2]>,
    #[serde(default = "one_f")]
    pub duotone_mix: f64,
    /// A film shoulder that rolls highlights off instead of clipping.
    #[serde(default)]
    pub film: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum TornSide {
    Top,
    Bottom,
    Left,
    Right,
}

/// A torn-paper alpha mask (white = paper): one ripped edge with fibres.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct TornSpec {
    pub name: Name,
    /// The torn side.
    pub side: TornSide,
    /// How deep the tear wanders, as a fraction of the size (0.01..0.3).
    #[serde(default = "tear_depth")]
    pub depth: f64,
    /// Pixel size.
    #[serde(default = "tex_size")]
    pub size: [u32; 2],
    #[serde(default)]
    pub seed: u32,
}

fn tear_depth() -> f64 {
    0.06
}
fn tex_size() -> [u32; 2] {
    [1024, 1024]
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum GoboPattern {
    /// Venetian-blind slats.
    Blinds,
    /// A window frame of panes.
    Window,
    /// Dappled leaf shadow.
    Leaves,
    /// A lattice / trellis.
    Lattice,
}

/// A gobo: a light pattern (white = lit) a `gobo` shader or light projects.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct GoboSpec {
    pub name: Name,
    pub pattern: GoboPattern,
    /// Slats, panes per side or leaf clusters.
    #[serde(default = "gobo_count")]
    pub count: u32,
    /// Degrees.
    #[serde(default)]
    pub angle: f64,
    /// Penumbra 0..1.
    #[serde(default = "gobo_soft")]
    pub softness: f64,
    #[serde(default = "tex_size")]
    pub size: [u32; 2],
    #[serde(default)]
    pub seed: u32,
}

fn gobo_count() -> u32 {
    6
}
fn gobo_soft() -> f64 {
    0.3
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum TexturePattern {
    /// Paper fibre and tooth.
    Paper,
    /// Film grain.
    Grain,
    /// A dot screen.
    Halftone,
    /// Risograph: dot screen with misregistered ink breakup.
    Riso,
}

/// A tileable grey-scale texture.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct TextureSpec {
    pub name: Name,
    pub kind: TexturePattern,
    /// Feature size in pixels (fibre, grain, dot pitch).
    #[serde(default = "tex_scale")]
    pub scale: f64,
    /// Strength 0..1.
    #[serde(default = "tex_amount")]
    pub amount: f64,
    #[serde(default = "tex_size")]
    pub size: [u32; 2],
    #[serde(default)]
    pub seed: u32,
}

fn tex_scale() -> f64 {
    6.0
}
fn tex_amount() -> f64 {
    0.6
}

/// Where the motion to fit comes from.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "from", rename_all = "kebab-case")]
pub enum CurveSource {
    /// `(t, v)` samples, any scale; normalised to 0..1 both ways (start → end).
    Samples { samples: Vec<[f64; 2]> },
    /// A tracked anchor of an indexed clip between two source times: its travel along its main
    /// direction, normalised.
    Track { anchor: Anchor, from_s: f64, to_s: f64 },
}

/// Fit a motion to the library's curves, or to a new curve when none is within `tolerance`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct FitCurveSpec {
    pub name: Name,
    pub source: CurveSource,
    /// The largest RMS error (0..1 of the travel) a named curve may have and still be the answer.
    #[serde(default = "fit_tol")]
    pub tolerance: f64,
    /// Save a new fitted curve under `name` when no named curve fits.
    #[serde(default = "yes")]
    pub save: bool,
}

fn fit_tol() -> f64 {
    0.025
}
fn yes() -> bool {
    true
}

/// A Python script run in the sandbox: no network, no subprocesses, no writes outside its
/// output folder, a time limit. It reads `CUE_IN` (copied inputs) and writes into `CUE_OUT`;
/// every `.svg` / `.png` / `.cube` it leaves there becomes a resource.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct ScriptSpec {
    pub name: Name,
    pub source: String,
    /// Seconds (1..120, 30 when 0).
    #[serde(default)]
    pub timeout_s: u32,
    #[serde(default)]
    pub seed: u32,
}

/// What a job made.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct CraftOutput {
    /// `@res:illustrations/<name>`, `@res:luts/<name>`, `@res:textures/<name>`, or
    /// `curve:<name>` for a fitted curve.
    pub reference: String,
    /// The file written.
    pub path: String,
    /// Its content hash.
    pub hash: String,
}

/// A job's answer: its outputs and what the tool measured (a fit's error, a script's log).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct CraftResult {
    pub outputs: Vec<CraftOutput>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub notes: Vec<String>,
    /// For `fit-curve`: the named curve that fits (or the new one), and its RMS error.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub curve: Option<FittedCurve>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct FittedCurve {
    pub name: String,
    pub error: f64,
    /// A new curve was fitted (no library curve was within tolerance).
    pub new: bool,
    /// Cubic segments `[c1x, c1y, c2x, c2y, tox, toy]`.
    pub segments: Vec<[f64; 6]>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_job_reads_from_json() {
        let j: CraftJob = serde_json::from_str(
            r#"{"tool":"arrow","name":"to-mug","from":[0.1,0.8],"to":[0.8,0.2],"bend":0.3,"hand":{"rough":0.5}}"#,
        )
        .map_err(|e| e.to_string())
        .unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(j.name().as_str(), "to-mug");
        let CraftJob::Arrow(a) = j else { panic!("an arrow") };
        assert_eq!(a.head, Head::Open);
        assert_eq!(a.hand.passes, 1);
        let l: CraftJob = serde_json::from_str(r#"{"tool":"lut","name":"warm","temperature":0.4,"film":true}"#)
            .unwrap_or_else(|e| panic!("{e}"));
        assert!(matches!(l, CraftJob::Lut(LutSpec { film: true, .. })));
    }
}
