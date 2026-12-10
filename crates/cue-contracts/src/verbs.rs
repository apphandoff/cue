//! The 11 verbs (05 §1): the entire model tool surface. Arguments are validated against JSON
//! Schemas generated from these types before anything runs; every verb returns one envelope.

use std::collections::BTreeMap;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::codes::{Code, Diagnostic};
use crate::critic::Finding;
use crate::doc::node::{AnimProp, TransitionKind};
use crate::doc::storyboard::{StoryLine, StoryStatus};
use crate::doc::values::{Band, Side, Speed};
use crate::ids::{
    Anchor, BeatId, CallId, FrameUri, GateId, HistoryRef, JobId, MediaRef, Name, NodeId, ResRef, SpaceId, SpillUri,
    TemplateRef,
};

/// The verbs, in their fixed order.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, JsonSchema, specta::Type,
)]
#[serde(rename_all = "lowercase")]
pub enum Verb {
    Clone,
    Index,
    Look,
    Find,
    Storyboard,
    Place,
    Tune,
    Canvas,
    Render,
    Ask,
    History,
}

impl Verb {
    pub const ALL: [Verb; 11] = [
        Verb::Clone,
        Verb::Index,
        Verb::Look,
        Verb::Find,
        Verb::Storyboard,
        Verb::Place,
        Verb::Tune,
        Verb::Canvas,
        Verb::Render,
        Verb::Ask,
        Verb::History,
    ];

    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Verb::Clone => "clone",
            Verb::Index => "index",
            Verb::Look => "look",
            Verb::Find => "find",
            Verb::Storyboard => "storyboard",
            Verb::Place => "place",
            Verb::Tune => "tune",
            Verb::Canvas => "canvas",
            Verb::Render => "render",
            Verb::Ask => "ask",
            Verb::History => "history",
        }
    }

    /// The one-line description shown to every model (sorted, schema-stable, 03 §11).
    #[must_use]
    pub const fn description(self) -> &'static str {
        match self {
            Verb::Clone => {
                "Create a space from a template (@template:<id>) or @raw. Returns the style body, archetypes and enabled components."
            }
            Verb::Index => {
                "Index media in the background. Returns a job id at once; index.progress and index.ready follow."
            }
            Verb::Look => {
                "See the video: beat records, one beat in depth, labelled frames, a 3x3 contact sheet, a beat as rendered, or lines of a spilled result."
            }
            Verb::Find => "Search the Resource DB by meaning. Returns @res refs with one-liners and thumbnails.",
            Verb::Storyboard => {
                "Write or edit the plan beat by beat (archetype + idea ≤ 14 words), or set its status. approved lets the build start."
            }
            Verb::Place => {
                "Put an enabled component on a beat, attached to an anchor, zone or depth band. Returns node ids, the diff and a check frame."
            }
            Verb::Tune => {
                "Change dials of placed nodes, a beat's camera, its transition or the timeline pacing. Out-of-range values clamp and are reported."
            }
            Verb::Canvas => {
                "Author a new component from engine primitives (diagram kit, rigged part sets from parts/trace, materials, rigs, slots and dials), or craft a resource procedurally with {craft: {tool, name, ...}}: hand-drawn strokes, arrows, brackets, diagrams, charts, LUTs, torn masks, gobos, textures, fitted curves, sandboxed scripts."
            }
            Verb::Render => {
                "Render a draft or the final export and run the critic. Long work: returns a job; findings arrive by beat."
            }
            Verb::Ask => {
                "Manual mode only: put a question with options in front of the user. Suspends the run; end your turn on status awaiting_user."
            }
            Verb::History => "Undo, branch, check out or compare document versions.",
        }
    }

    /// Per-verb deadline in milliseconds (03 §12). Long verbs return a job instead.
    #[must_use]
    pub const fn deadline_ms(self) -> u32 {
        match self {
            Verb::Look => 5_000,
            Verb::Place | Verb::Tune => 3_000,
            Verb::Canvas => 10_000,
            Verb::Clone | Verb::Storyboard | Verb::Find | Verb::History => 5_000,
            Verb::Index | Verb::Render | Verb::Ask => 1_000,
        }
    }

    /// Result budget in tokens before head/tail truncation and spill (03 §12).
    #[must_use]
    pub const fn result_budget_tokens(self) -> u32 {
        match self {
            Verb::Look => 3_000,
            Verb::Clone => 2_500,
            _ => 2_000,
        }
    }
}

// ── the envelope ───────────────────────────────────────────────────────────────────────────

/// A structured verb error (05 §1, 03 §12).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct VerbError {
    pub code: Code,
    /// JSON pointer into the arguments, or the node path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    #[specta(type = Option<specta_typescript::Unknown>)]
    pub got: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    #[specta(type = Option<specta_typescript::Unknown>)]
    pub expected: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub did_you_mean: Option<String>,
    pub hint: String,
    /// For `E_ABORTED`: whether the diff landed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub applied: Option<bool>,
    /// Compile errors behind `E_COMPILE`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub errors: Vec<Diagnostic>,
}

impl VerbError {
    #[must_use]
    pub fn new(code: Code) -> Self {
        Self {
            code,
            path: None,
            got: None,
            expected: None,
            did_you_mean: None,
            hint: code.hint().to_owned(),
            applied: None,
            errors: Vec::new(),
        }
    }
}

/// Suspended on a gate.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum VerbStatus {
    AwaitingUser,
}

/// The one envelope every verb returns.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct VerbResult<T> {
    pub ok: bool,
    pub call_id: CallId,
    /// The KDL diff applied (empty for read verbs).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub diff: Option<String>,
    /// Something cheap to verify.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub check: Option<T>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub job: Option<JobId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub truncated: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub spill: Option<SpillUri>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub status: Option<VerbStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub gate: Option<GateId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub error: Option<VerbError>,
}

impl<T> VerbResult<T> {
    /// A successful result.
    #[must_use]
    pub fn success(call_id: CallId, check: T, diff: Option<String>) -> Self {
        Self {
            ok: true,
            call_id,
            diff,
            check: Some(check),
            job: None,
            truncated: None,
            spill: None,
            summary: None,
            status: None,
            gate: None,
            error: None,
        }
    }
    /// A failed result: nothing was applied.
    #[must_use]
    pub fn failure(call_id: CallId, error: VerbError) -> Self {
        Self {
            ok: false,
            call_id,
            diff: None,
            check: None,
            job: None,
            truncated: None,
            spill: None,
            summary: None,
            status: None,
            gate: None,
            error: Some(error),
        }
    }
    /// Envelope invariants: ok ⇔ no error; awaiting_user ⇔ gate; truncated ⇔ spill.
    #[must_use]
    pub fn is_well_formed(&self) -> bool {
        self.ok == self.error.is_none()
            && self.status.is_some() == self.gate.is_some()
            && self.truncated.unwrap_or(false) == self.spill.is_some()
    }
}

// ── 1 clone ────────────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct CloneArgs {
    pub template: TemplateRef,
    pub name: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub media: Vec<MediaRef>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct ArchetypeLine {
    pub id: Name,
    #[serde(rename = "for")]
    pub for_: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct ComponentLine {
    pub id: Name,
    pub line: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct CloneResult {
    pub space: SpaceId,
    pub style_body: String,
    pub archetypes: Vec<ArchetypeLine>,
    pub components: Vec<ComponentLine>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub beats_header: Option<String>,
}

// ── 2 index ────────────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct IndexArgs {
    pub media: Vec<MediaRef>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct IndexResult {
    pub job: JobId,
    pub eta_s: f64,
}

// ── 3 look ─────────────────────────────────────────────────────────────────────────────────

/// `"all"` or a list of beats.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(untagged)]
pub enum BeatSel {
    All(AllBeats),
    Some(Vec<BeatId>),
}

/// The literal `"all"`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum AllBeats {
    All,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum BeatDetail {
    Zones,
    Tracks,
    Words,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum FrameSize {
    S,
    M,
}

/// A frame target: a beat or `"<seconds>s"`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(transparent)]
#[specta(transparent)]
pub struct FrameAt(pub String);

impl FrameAt {
    #[must_use]
    pub fn is_valid(&self) -> bool {
        BeatId::parse(&self.0).is_ok()
            || self.0.strip_suffix('s').is_some_and(|n| n.parse::<f64>().is_ok_and(|v| v >= 0.0))
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct LookBeats {
    pub beats: BeatSel,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct LookBeat {
    pub beat: BeatId,
    pub detail: BeatDetail,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct LookFrames {
    pub frames: Vec<FrameAt>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub size: Option<FrameSize>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct LookSheet {
    pub sheet: Vec<BeatId>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct LookRender {
    pub render: BeatId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub draft: Option<bool>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct LookSpill {
    pub spill: SpillUri,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub range: Option<[u32; 2]>,
}

/// What to look at.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(untagged)]
pub enum LookQuery {
    Beats(LookBeats),
    Beat(LookBeat),
    Frames(LookFrames),
    Sheet(LookSheet),
    Render(LookRender),
    Spill(LookSpill),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct LookArgs {
    pub q: LookQuery,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct LookResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub frames: Vec<FrameUri>,
}

// ── 4 find ─────────────────────────────────────────────────────────────────────────────────

/// Resource kinds (04 §4).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum ResKind {
    Painting,
    Texture,
    Plate,
    Prop,
    Broll,
    Font,
    Lut,
    Music,
    PartSet,
    Component,
    Illustration,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum Aspect {
    Portrait,
    Landscape,
    Square,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct FindOpts {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub kind: Option<ResKind>,
    /// ≤ 12.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub n: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub alpha: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub aspect: Option<Aspect>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct FindArgs {
    pub query: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub opts: Option<FindOpts>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct FindHit {
    #[serde(rename = "ref")]
    pub res: ResRef,
    pub line: String,
    pub kind: ResKind,
    pub thumb: FrameUri,
    pub score: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct FindResult {
    pub results: Vec<FindHit>,
}

// ── 5 storyboard ───────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct StoryWrite {
    pub write: Vec<StoryLine>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct StorySet {
    pub set: BeatId,
    pub line: StoryLine,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct StoryStatusOp {
    pub status: StoryStatus,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(untagged)]
pub enum StoryboardOp {
    Write(StoryWrite),
    Set(StorySet),
    Status(StoryStatusOp),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct StoryboardArgs {
    pub op: StoryboardOp,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct StoryboardResult {
    pub storyboard: Vec<StoryLine>,
    pub warnings: Vec<String>,
}

// ── 6 place ────────────────────────────────────────────────────────────────────────────────

/// A slot value: text or a resource.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(untagged)]
pub enum SlotArg {
    Res(ResRef),
    Text(String),
    List(Vec<String>),
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct PlaceAt {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub anchor: Option<Anchor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub side: Option<Side>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub zone: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub band: Option<Band>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct PlaceArgs {
    pub beat: BeatId,
    pub component: Name,
    pub slots: BTreeMap<String, SlotArg>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub at: Option<PlaceAt>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub look: Option<Name>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub speed: Option<Speed>,
}

/// A detected overlap (09 §2 collision geometry, reported early by `place`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Collision {
    pub node: NodeId,
    /// `face`, `hand.l`, `prop.mic`, `safe-area`, or another node id.
    pub with: String,
    pub span: [f64; 2],
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct PlaceCheck {
    pub frame: FrameUri,
    pub collisions: Vec<Collision>,
    /// Worst contrast ratio of the placed text over its background (0 when no text).
    pub legibility: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct PlaceResult {
    pub ids: Vec<NodeId>,
    pub check: PlaceCheck,
}

// ── 7 tune ─────────────────────────────────────────────────────────────────────────────────

/// What `tune` changes: a node, a beat, `camera:<beat>`, `transition:<beat>` or `timeline`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(transparent)]
#[specta(transparent)]
pub struct TuneTarget(pub String);

/// A parsed tune target.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TuneTargetKind {
    Node(NodeId),
    Beat(BeatId),
    Camera(BeatId),
    Transition(BeatId),
    Timeline,
}

impl TuneTarget {
    pub fn kind(&self) -> Result<TuneTargetKind, String> {
        let s = self.0.as_str();
        if s == "timeline" {
            return Ok(TuneTargetKind::Timeline);
        }
        if let Some(b) = s.strip_prefix("camera:") {
            return BeatId::parse(b).map(TuneTargetKind::Camera).map_err(|e| e.to_string());
        }
        if let Some(b) = s.strip_prefix("transition:") {
            return BeatId::parse(b).map(TuneTargetKind::Transition).map_err(|e| e.to_string());
        }
        if s.contains('.') {
            return NodeId::parse(s).map(TuneTargetKind::Node).map_err(|e| e.to_string());
        }
        BeatId::parse(s).map(TuneTargetKind::Beat).map_err(|e| e.to_string())
    }
}

/// A dial value.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(untagged)]
pub enum DialValue {
    Num(f64),
    Bool(bool),
    Text(String),
    List(Vec<String>),
    Slots(BTreeMap<String, SlotArg>),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct TuneArgs {
    pub target: TuneTarget,
    pub dials: BTreeMap<String, DialValue>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct TuneCheck {
    pub frame: FrameUri,
    pub errors: Vec<Diagnostic>,
    /// Dials clamped into range (`E_DIAL_RANGE`, applied).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub clamped: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct TuneResult {
    pub check: TuneCheck,
}

// ── 8 canvas ───────────────────────────────────────────────────────────────────────────────

/// Slot kinds canvas may declare.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum CanvasSlotKind {
    Text,
    Number,
    Numbers,
    Media,
    Colour,
    PathSet,
    PartSet,
    Node,
    ListText,
    ListMedia,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum DrawKind {
    Shape,
    Text,
    Path,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct DrawSpec {
    pub kind: DrawKind,
    /// A named generator with dials, or ≤ 12 segments; validated by the canvas compiler.
    #[specta(type = specta_typescript::Unknown)]
    pub spec: serde_json::Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum TraceMode {
    Ink,
    Outline,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ArtSpec {
    pub subject: String,
    pub parts: Vec<String>,
    pub material: Name,
    #[serde(default, rename = "ref", skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub ref_: Option<ResRef>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct PartsSpec {
    pub from: ResRef,
    pub parts: Vec<String>,
}

/// Rig verbs as canvas sends them (05 §4).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct HingeSpec {
    pub pivot: String,
    pub angle: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub curve: Option<Name>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub spring: Option<Name>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct FloatSpec {
    pub amp: f64,
    pub freq: f64,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SnapSpec {
    pub from: String,
    pub to: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub curve: Option<Name>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum EdgeKind {
    Clean,
    Cloud,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct MaskFillSpec {
    pub gradient: String,
    pub level: [f64; 2],
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub edge: Option<EdgeKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub curve: Option<Name>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum WipeAxis {
    X,
    Y,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SplitWipeSpec {
    pub axis: WipeAxis,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub at: Option<f64>,
    pub a: String,
    pub b: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub curve: Option<Name>,
}

/// `{ part } & RigVerb`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct RigSpec {
    pub part: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub hinge: Option<HingeSpec>,
    #[serde(default, rename = "float", skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub float_: Option<FloatSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub snap_to_socket: Option<SnapSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub mask_fill: Option<MaskFillSpec>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub split_wipe: Option<SplitWipeSpec>,
}

impl RigSpec {
    /// Exactly one rig verb per call.
    #[must_use]
    pub fn verb_count(&self) -> usize {
        usize::from(self.hinge.is_some())
            + usize::from(self.float_.is_some())
            + usize::from(self.snap_to_socket.is_some())
            + usize::from(self.mask_fill.is_some())
            + usize::from(self.split_wipe.is_some())
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct AnimateSpec {
    pub layer: String,
    pub prop: AnimProp,
    pub curve: Name,
    #[specta(type = specta_typescript::Unknown)]
    pub from: serde_json::Value,
    #[specta(type = specta_typescript::Unknown)]
    pub to: serde_json::Value,
    pub over: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct CameraSpec {
    pub rig: String,
    #[serde(flatten)]
    #[specta(type = BTreeMap<String, specta_typescript::Unknown>)]
    pub dials: BTreeMap<String, serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct PreviewSpec {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub beat: Option<BeatId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct SaveSpec {
    pub enable_in_space: bool,
}

macro_rules! canvas_ops {
    ($( $(#[$m:meta])* $variant:ident { $( $(#[$fm:meta])* $field:ident : $ty:ty ),* $(,)? } )*) => {
        $(
            $(#[$m])*
            #[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
            #[serde(deny_unknown_fields)]
            pub struct $variant { $( $(#[$fm])* pub $field: $ty, )* }
        )*
        /// One canvas operation (05 §4). Each op has a distinct required key.
        #[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
        #[serde(untagged)]
        pub enum CanvasOp { $( $variant($variant), )* }
    };
}

canvas_ops! {
    /// New component, optionally forked from any kit primitive or component.
    CanvasNew { new: Name, #[serde(default, skip_serializing_if = "Option::is_none")] #[specta(optional)] from: Option<Name> }
    CanvasDraw { draw: DrawSpec, layer: String }
    /// Existing vector art → Vello paths; never an inline string.
    CanvasImport { import: ResRef, layer: String }
    CanvasTrace { trace: ResRef, layer: String, mode: TraceMode }
    /// Half 2: generate + decompose (v1.0).
    CanvasArt { art: ArtSpec }
    /// Half 2: decompose existing art into a part set.
    CanvasParts { parts: PartsSpec }
    CanvasRig { rig: RigSpec }
    CanvasMaterial { material: Name, #[serde(default, skip_serializing_if = "Option::is_none")] #[specta(optional)] layer: Option<String> }
    CanvasAnimate { animate: AnimateSpec }
    CanvasLight { light: Name }
    CanvasCamera { camera: CameraSpec }
    CanvasSlot { slot: String, kind: CanvasSlotKind }
    CanvasDial { dial: String, range: String, #[specta(type = specta_typescript::Unknown)] default: serde_json::Value }
    CanvasPreview { preview: PreviewSpec }
    CanvasSave { save: SaveSpec }
    /// Procedural craft (v1 §2.6): hand-drawn geometry, charts, LUTs, masks, gobos, textures,
    /// fitted curves or a sandboxed script, registered as space resources. Needs no draft.
    CanvasCraft { craft: crate::craft::CraftJob }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct CanvasArgs {
    pub op: CanvasOp,
}

/// A part in a returned part set.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct PartInfo {
    pub name: String,
    pub pivots: Vec<String>,
    pub sockets: Vec<String>,
}

/// What canvas returns.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct CanvasResult {
    /// The component under construction.
    pub component: Name,
    /// The component's KDL after this op.
    pub diff: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub frames: Vec<FrameUri>,
    /// For `art` and `parts`: the part set, its labelled sheet and the parts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub set: Option<ResRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub sheet: Option<FrameUri>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub parts: Vec<PartInfo>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub errors: Vec<Diagnostic>,
    /// For `craft`: what was made (`@res:` refs, a fitted curve) and the tool's notes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub crafted: Option<crate::craft::CraftResult>,
}

// ── 9 render ───────────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum RenderMode {
    Draft,
    Final,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct RenderArgs {
    pub mode: RenderMode,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub beats: Vec<BeatId>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum PassFail {
    Pass,
    Fail,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct RenderResult {
    pub video: String,
    pub findings: Vec<Finding>,
    pub gate: PassFail,
    pub round: u8,
}

// ── 10 ask ────────────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct AskOption {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub thumb: Option<FrameUri>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum AskKind {
    Single,
    Multi,
    ScenePick,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct AskArgs {
    pub question: String,
    pub options: Vec<AskOption>,
    pub kind: AskKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub beat: Option<BeatId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(untagged)]
pub enum AskAnswerValue {
    One(String),
    Many(Vec<String>),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct AskResult {
    pub answer: AskAnswerValue,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub files: Vec<String>,
}

// ── 11 history ─────────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct HistUndo {
    pub undo: u32,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct HistBranch {
    pub branch: String,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct HistCheckout {
    pub checkout: HistoryRef,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct HistCompare {
    pub compare: [HistoryRef; 2],
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub beat: Option<BeatId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(untagged)]
pub enum HistoryOp {
    Undo(HistUndo),
    Branch(HistBranch),
    Checkout(HistCheckout),
    Compare(HistCompare),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct HistoryArgs {
    pub op: HistoryOp,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct HistoryResult {
    pub head: HistoryRef,
    pub branches: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub diff: Option<String>,
}

// ── dispatch ──────────────────────────────────────────────────────────────────────────────

/// A fully typed verb call, as the executor receives it after schema validation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "verb", content = "args", rename_all = "lowercase")]
pub enum VerbCall {
    Clone(CloneArgs),
    Index(IndexArgs),
    Look(LookArgs),
    Find(FindArgs),
    Storyboard(StoryboardArgs),
    Place(PlaceArgs),
    Tune(TuneArgs),
    Canvas(CanvasArgs),
    Render(RenderArgs),
    Ask(AskArgs),
    History(HistoryArgs),
}

impl VerbCall {
    #[must_use]
    pub fn verb(&self) -> Verb {
        match self {
            VerbCall::Clone(_) => Verb::Clone,
            VerbCall::Index(_) => Verb::Index,
            VerbCall::Look(_) => Verb::Look,
            VerbCall::Find(_) => Verb::Find,
            VerbCall::Storyboard(_) => Verb::Storyboard,
            VerbCall::Place(_) => Verb::Place,
            VerbCall::Tune(_) => Verb::Tune,
            VerbCall::Canvas(_) => Verb::Canvas,
            VerbCall::Render(_) => Verb::Render,
            VerbCall::Ask(_) => Verb::Ask,
            VerbCall::History(_) => Verb::History,
        }
    }

    /// Decode raw MCP tool arguments for a verb. Schema failures become `E_ARGS` with the path.
    pub fn decode(verb: Verb, args: serde_json::Value) -> Result<VerbCall, VerbError> {
        fn de<T: serde::de::DeserializeOwned>(v: serde_json::Value) -> Result<T, VerbError> {
            serde_json::from_value(v).map_err(|e| {
                let mut err = VerbError::new(Code::Args);
                err.hint = format!("{e}");
                err
            })
        }
        Ok(match verb {
            Verb::Clone => VerbCall::Clone(de(args)?),
            Verb::Index => VerbCall::Index(de(args)?),
            Verb::Look => VerbCall::Look(de(args)?),
            Verb::Find => VerbCall::Find(de(args)?),
            Verb::Storyboard => VerbCall::Storyboard(de(args)?),
            Verb::Place => VerbCall::Place(de(args)?),
            Verb::Tune => VerbCall::Tune(de(args)?),
            Verb::Canvas => VerbCall::Canvas(de(args)?),
            Verb::Render => VerbCall::Render(de(args)?),
            Verb::Ask => VerbCall::Ask(de(args)?),
            Verb::History => VerbCall::History(de(args)?),
        })
    }

    /// Semantic argument checks the JSON schema cannot express. No side effects.
    pub fn validate(&self) -> Result<(), VerbError> {
        let fail = |path: &str, hint: &str| {
            let mut e = VerbError::new(Code::Args);
            e.path = Some(path.to_owned());
            e.hint = hint.to_owned();
            Err(e)
        };
        match self {
            VerbCall::Clone(a) if a.name.trim().is_empty() => fail("/name", "name the space"),
            VerbCall::Index(a) if a.media.is_empty() => fail("/media", "list at least one media ref"),
            VerbCall::Look(LookArgs { q: LookQuery::Frames(f) }) => {
                if f.frames.is_empty() || f.frames.len() > 9 {
                    return fail("/q/frames", "ask for 1–9 frames");
                }
                match f.frames.iter().position(|x| !x.is_valid()) {
                    Some(i) => fail(&format!("/q/frames/{i}"), "a frame is a beat id (b07) or seconds (\"12.4s\")"),
                    None => Ok(()),
                }
            }
            VerbCall::Look(LookArgs { q: LookQuery::Sheet(s) }) if s.sheet.is_empty() || s.sheet.len() > 9 => {
                fail("/q/sheet", "a contact sheet holds 1–9 beats")
            }
            VerbCall::Find(a) if a.query.trim().is_empty() => fail("/query", "describe what you are looking for"),
            VerbCall::Find(FindArgs { opts: Some(o), .. }) if o.n.is_some_and(|n| n == 0 || n > 12) => {
                fail("/opts/n", "n is 1..12")
            }
            VerbCall::Storyboard(StoryboardArgs { op: StoryboardOp::Set(s) }) if s.set != s.line.beat => {
                fail("/op/line/beat", "line.beat must equal set")
            }
            VerbCall::Tune(t) => {
                if let Err(e) = t.target.kind() {
                    return fail(
                        "/target",
                        &format!("{e}; a target is a node id, a beat, camera:<beat>, transition:<beat> or timeline"),
                    );
                }
                if t.dials.is_empty() {
                    return fail("/dials", "name at least one dial");
                }
                Ok(())
            }
            VerbCall::Canvas(CanvasArgs { op: CanvasOp::CanvasRig(r) }) if r.rig.verb_count() != 1 => {
                fail("/op/rig", "give exactly one rig verb: hinge, float, snap_to_socket, mask_fill or split_wipe")
            }
            VerbCall::Canvas(CanvasArgs { op: CanvasOp::CanvasArt(a) }) if !(2..=4).contains(&a.art.parts.len()) => {
                fail("/op/art/parts", "request 2–4 named parts")
            }
            VerbCall::Ask(a) if a.options.len() < 2 && a.kind != AskKind::ScenePick => {
                fail("/options", "give at least two options")
            }
            VerbCall::History(HistoryArgs { op: HistoryOp::Undo(u) }) if u.undo == 0 => {
                fail("/op/undo", "undo at least one step")
            }
            _ => Ok(()),
        }
    }
}

/// MCP tool definition for one verb, as listed to every model.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct ToolDef {
    pub name: String,
    pub description: String,
    #[specta(type = specta_typescript::Unknown)]
    pub input_schema: serde_json::Value,
}

/// The MCP tool list: sorted by name and byte-stable, so it can sit in the cached prefix.
#[must_use]
pub fn tool_defs() -> Vec<ToolDef> {
    fn schema<T: JsonSchema>() -> serde_json::Value {
        serde_json::to_value(schemars::schema_for!(T)).unwrap_or(serde_json::Value::Null)
    }
    let mut v: Vec<ToolDef> = Verb::ALL
        .iter()
        .map(|verb| {
            let input_schema = match verb {
                Verb::Clone => schema::<CloneArgs>(),
                Verb::Index => schema::<IndexArgs>(),
                Verb::Look => schema::<LookArgs>(),
                Verb::Find => schema::<FindArgs>(),
                Verb::Storyboard => schema::<StoryboardArgs>(),
                Verb::Place => schema::<PlaceArgs>(),
                Verb::Tune => schema::<TuneArgs>(),
                Verb::Canvas => schema::<CanvasArgs>(),
                Verb::Render => schema::<RenderArgs>(),
                Verb::Ask => schema::<AskArgs>(),
                Verb::History => schema::<HistoryArgs>(),
            };
            ToolDef { name: verb.as_str().to_owned(), description: verb.description().to_owned(), input_schema }
        })
        .collect();
    v.sort_by(|a, b| a.name.cmp(&b.name));
    v
}

/// Transition kinds, re-exported for `StoryLine::transition_in`.
pub type Transition = TransitionKind;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn decode_and_validate() {
        let c = VerbCall::decode(
            Verb::Place,
            json!({"beat":"b07","component":"behind-word","slots":{"word":"attention"},"at":{"anchor":"subject.chest","side":"behind"}}),
        );
        assert!(c.is_ok(), "{c:?}");
        let bad = VerbCall::decode(Verb::Place, json!({"beat":"b07","component":"behind-word","slots":{},"x":0.4}));
        assert!(matches!(bad, Err(VerbError { code: Code::Args, .. })));
        let canvas = VerbCall::decode(Verb::Canvas, json!({"op":{"new":"meaning-triad","from":"diagram-morph"}}));
        assert!(matches!(canvas, Ok(VerbCall::Canvas(CanvasArgs { op: CanvasOp::CanvasNew(_) }))), "{canvas:?}");
        let rig = VerbCall::decode(
            Verb::Canvas,
            json!({"op":{"rig":{"part":"lid","hinge":{"pivot":"lid.hinge","angle":-38,"curve":"smart-overshoot"}}}}),
        );
        assert!(rig.as_ref().is_ok_and(|r| r.validate().is_ok()), "{rig:?}");
        let look = VerbCall::decode(Verb::Look, json!({"q":{"beats":"all"}}));
        assert!(matches!(look, Ok(VerbCall::Look(LookArgs { q: LookQuery::Beats(_) }))), "{look:?}");
        let tune = VerbCall::decode(Verb::Tune, json!({"target":"camera:b07","dials":{"amount":0.04}}));
        assert!(tune.is_ok_and(|t| t.validate().is_ok()));
        let tune_bad = VerbCall::decode(Verb::Tune, json!({"target":"camera:7","dials":{"amount":0.04}}));
        assert!(tune_bad.is_ok_and(|t| t.validate().is_err()));
    }

    #[test]
    fn tool_list_is_stable() {
        let a = serde_json::to_string(&tool_defs()).unwrap();
        let b = serde_json::to_string(&tool_defs()).unwrap();
        assert_eq!(a, b);
        assert_eq!(tool_defs().len(), 11);
    }
}
