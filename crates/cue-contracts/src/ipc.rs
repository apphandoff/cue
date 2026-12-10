//! The backend → UI contract (03 §14, 10 §1): the resumable `CueEvent` stream with monotonic
//! sequence numbers, and every Tauri command's arguments and result. The frontend owns view
//! state only; every truth comes through here.

use std::collections::BTreeMap;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::critic::{Finding, Health};
use crate::doc::storyboard::Storyboard;
use crate::ids::{
    BeatId, CallId, CommitId, FrameUri, GateId, JobId, MediaRef, MsgId, NodeId, PatchId, ProviderId, ResRef, RunId,
    Seq, SessionId, SpaceId, SpillUri, TemplateRef,
};
use crate::index::IndexProgress;
use crate::media::HwCaps;
use crate::run::{Gate, GateAnswer, RunState};
use crate::verbs::{FindOpts, Verb};

/// A space snapshot, sent on (re)subscribe after a gap over [`SNAPSHOT_GAP`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct SpaceSnapshot {
    pub space: SpaceId,
    /// The snapshot is consistent as of this seq; the tail follows from here.
    pub at_seq: Seq,
    pub name: String,
    pub template: TemplateRef,
    pub run: RunState,
    pub open_gates: Vec<Gate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub storyboard: Option<Storyboard>,
    pub indexing: Vec<IndexProgress>,
    pub open_findings: Vec<Finding>,
    /// The chat transcript tail, already coalesced per message.
    pub messages: Vec<ChatMessage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub poster: Option<FrameUri>,
}

/// A coalesced chat message (for snapshots; live updates arrive as deltas).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct ChatMessage {
    pub id: MsgId,
    pub role: ChatRole,
    pub text: String,
    pub done: bool,
}

/// Who wrote a chat message.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum ChatRole {
    User,
    Assistant,
}

/// A gap larger than this replays a snapshot and then the tail (03 §14).
pub const SNAPSHOT_GAP: u64 = 5_000;

/// The event body, tagged by `kind`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "kind")]
pub enum EventBody {
    #[serde(rename = "run.state")]
    RunState { state: RunState },
    #[serde(rename = "msg.delta")]
    MsgDelta { msg: MsgId, text: String },
    #[serde(rename = "msg.done")]
    MsgDone { msg: MsgId },
    #[serde(rename = "tool.start")]
    ToolStart { call: CallId, verb: Verb },
    #[serde(rename = "tool.args_delta")]
    ToolArgsDelta { call: CallId, json: String },
    #[serde(rename = "tool.result")]
    ToolResult {
        call: CallId,
        ok: bool,
        summary: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[specta(optional)]
        diff: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[specta(optional)]
        frame: Option<FrameUri>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[specta(optional)]
        spill: Option<SpillUri>,
    },
    #[serde(rename = "gate.open")]
    GateOpen { gate: Gate },
    #[serde(rename = "gate.resolved")]
    GateResolved { gate: GateId, answer: GateAnswer },
    #[serde(rename = "index.progress")]
    IndexProgress { job: JobId, stage: u8, pct: f64 },
    #[serde(rename = "index.ready")]
    IndexReady { job: JobId },
    #[serde(rename = "render.progress")]
    RenderProgress { job: JobId, pct: f64 },
    #[serde(rename = "critic.findings")]
    CriticFindings { findings: Vec<Finding> },
    #[serde(rename = "user.commit")]
    UserCommit { commit: CommitId, lines: Vec<String> },
    #[serde(rename = "snapshot")]
    Snapshot { state: Box<SpaceSnapshot> },
    /// A `/reverse` run's sequenced event (08): the run card folds these.
    #[serde(rename = "reverse")]
    Reverse { event: Box<crate::reverse::ReverseEnvelope> },
    #[serde(rename = "error")]
    Error { code: String, message: String },
}

/// One event on a space's stream.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct CueEvent {
    pub seq: Seq,
    pub space: SpaceId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub run: Option<RunId>,
    #[serde(flatten)]
    pub body: EventBody,
}

/// The UI-side resume rule, shared so both ends agree: drop `seq ≤ last_seen`, re-subscribe on
/// a gap.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Accept {
    Apply,
    Duplicate,
    Gap { expected: Seq },
}

/// Classify an incoming event against the view's last seen sequence.
#[must_use]
pub fn accept(last_seen: Seq, incoming: Seq) -> Accept {
    if incoming <= last_seen {
        Accept::Duplicate
    } else if incoming == last_seen.next() {
        Accept::Apply
    } else {
        Accept::Gap { expected: last_seen.next() }
    }
}

// ── Tauri commands ────────────────────────────────────────────────────────────────────────

/// A Tauri `ipc::Channel` id, passed by the shell.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(transparent)]
#[specta(transparent)]
pub struct ChannelRef(pub u32);

/// An empty argument or result.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Unit {}

/// First-run checks (10 §10).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct FirstRunStatus {
    pub providers: CheckState,
    pub gpu_media: CheckState,
    pub models: CheckState,
    pub storage: CheckState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub hw: Option<HwCaps>,
    pub models_pct: f64,
    pub free_bytes_gb: f64,
}

/// One first-run check.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum CheckState {
    Running,
    Ok,
    Action { message: String, action: String },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct SessionSummary {
    pub id: SessionId,
    /// 8 characters of base32 from the id (10 §4).
    pub slug: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub space: Option<SpaceId>,
    pub provider: ProviderId,
    #[specta(type = specta_typescript::Number)]
    pub updated_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct SessionCreateArgs {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub space: Option<SpaceId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub provider: Option<ProviderId>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct MessageSendArgs {
    pub session: SessionId,
    pub text: String,
    #[serde(default)]
    pub attachments: Vec<MediaRef>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct MessageSendResult {
    pub space: SpaceId,
    /// The run started, or the active run the message was queued into as a user note.
    pub run: RunId,
    pub queued: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct SpaceArgs {
    pub space: SpaceId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct GateResolveArgs {
    pub space: SpaceId,
    pub gate: GateId,
    pub answer: GateAnswer,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct SubscribeArgs {
    pub space: SpaceId,
    pub after_seq: Seq,
    pub channel: ChannelRef,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct SubscribeAck {
    /// The first seq the channel will deliver.
    pub from_seq: Seq,
    /// A snapshot precedes the tail.
    pub snapshot: bool,
}

/// Which surface a preview feeds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum PreviewView {
    Card,
    Sheet,
    Workspace,
    Tile,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct PreviewSubscribeArgs {
    pub space: SpaceId,
    pub view: PreviewView,
    pub width: u32,
    pub height: u32,
    pub channel: ChannelRef,
}

/// The preview transport path in use (10 §1.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum Transport {
    Stream,
    Still,
    Raw,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct PreviewAck {
    pub transport: Transport,
    /// WebCodecs codec string (`avc1.640028`), absent on the raw path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub codec: Option<String>,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct PreviewControlArgs {
    pub space: SpaceId,
    pub view: PreviewView,
    pub op: PlaybackOp,
}

/// Playback control.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum PlaybackOp {
    Play,
    Pause,
    Seek { t_s: f64 },
    Loop { beat: BeatId },
    Stop,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct StillArgs {
    pub space: SpaceId,
    pub t_s: f64,
    pub width: u32,
    pub height: u32,
}

/// An exact still in a pooled shared buffer (WebView2) or on the channel.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct StillRef {
    pub buffer: u32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct SpaceSummary {
    pub id: SpaceId,
    pub slug: String,
    pub name: String,
    pub template: TemplateRef,
    pub run: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub poster: Option<FrameUri>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub last_outcome: Option<String>,
    pub indexing: bool,
    #[specta(type = specta_typescript::Number)]
    pub updated_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct SpaceListArgs {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub template: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub query: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct SpaceCreateArgs {
    pub template: TemplateRef,
    pub name: String,
    #[serde(default)]
    pub media: Vec<MediaRef>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct TemplateSummary {
    pub id: String,
    pub version: u32,
    pub kind: String,
    pub archetypes: u32,
    pub taste_patches: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub poster: Option<FrameUri>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct TemplateArgs {
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct TemplateDetail {
    pub style: crate::cfg::style::StyleCue,
    pub components: Vec<String>,
    pub refs: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct ResourcesSearchArgs {
    pub query: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub opts: Option<FindOpts>,
    /// `global`, a template key, or `space:<id>`; empty = all the user can see.
    #[serde(default)]
    pub keys: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct EffectSummary {
    pub id: String,
    pub category: String,
    pub use_when: String,
    pub looks: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub preview: Option<FrameUri>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct HitTestArgs {
    pub space: SpaceId,
    pub t_s: f64,
    /// Normalised view coordinates of the click (UI geometry, never document coordinates).
    pub u: f64,
    pub v: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct HitTestResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub node: Option<NodeId>,
    /// Normalised outline for the selection handles.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub outline: Option<[f64; 4]>,
}

/// A direct manipulation in edit mode (10 §5). Each becomes a relative taste patch.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum EditOp {
    /// Offset in frame heights, snapped to zones and anchors unless detached.
    Move {
        dx: f64,
        dy: f64,
        detach: bool,
    },
    Scale {
        factor: f64,
    },
    Rotate {
        deg: f64,
    },
    /// Retime to a word's syllable.
    Retime {
        at: String,
        until: Option<String>,
    },
    Swap {
        res: ResRef,
    },
    Text {
        slot: String,
        text: String,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct EditArgs {
    pub space: SpaceId,
    pub node: NodeId,
    pub op: EditOp,
}

/// One pending sidebar line.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct PendingChange {
    pub patch: PatchId,
    /// Generated from the patch by template sentences, never hallucinated (10 §6).
    pub line: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub why: Option<String>,
    pub orphaned: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct CommitArgs {
    pub space: SpaceId,
    /// Optional `why` per pending patch.
    #[serde(default)]
    pub whys: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct ReattachArgs {
    pub space: SpaceId,
    pub patch: PatchId,
    pub beat: BeatId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct PatchArgs {
    pub space: SpaceId,
    pub patch: PatchId,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct ExportArgs {
    pub space: SpaceId,
    /// Inside `exports/` by default; anything else opens a destructive gate.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub dest: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct ExportRef {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub gate: Option<GateId>,
}

/// One provider account's state (settings → Providers & Accounts).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct ProviderStatus {
    pub id: ProviderId,
    pub installed: bool,
    pub signed_in: bool,
    pub roles: Vec<String>,
    pub health: Health,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub account: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct AuthArgs {
    pub provider: ProviderId,
    pub method: String,
}

/// App settings (10 §4 `/settings/:tab`). Keys never live here: they are in the OS keychain.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Settings {
    pub main_provider: ProviderId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub main_model: Option<String>,
    pub eyes_order: Vec<ProviderId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub image_provider: Option<ProviderId>,
    /// Manual for the first 3 projects, then auto, unless pinned (10 §7).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub mode_pin: Option<String>,
    pub preview_max_height: u32,
    pub library_dir: String,
    pub cache_dir: String,
    pub developer_mode: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct FeedExport {
    pub path: String,
}

/// A command signature for the generated TypeScript client.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CommandSig {
    pub name: &'static str,
    pub args: &'static str,
    pub result: &'static str,
    pub doc: &'static str,
}

/// Every Tauri command, frozen in P1. `Unit` means no arguments or no result.
pub const COMMANDS: &[CommandSig] = &[
    CommandSig {
        name: "first_run_status",
        args: "Unit",
        result: "FirstRunStatus",
        doc: "The four first-run checks (10 §10).",
    },
    CommandSig {
        name: "session_list",
        args: "Unit",
        result: "SessionSummary[]",
        doc: "Recent sessions, most recent first.",
    },
    CommandSig {
        name: "session_create",
        args: "SessionCreateArgs",
        result: "SessionSummary",
        doc: "A session is created on the first message, not on visit.",
    },
    CommandSig {
        name: "message_send",
        args: "MessageSendArgs",
        result: "MessageSendResult",
        doc: "Start a run, or queue a user note into the active one.",
    },
    CommandSig {
        name: "run_abort",
        args: "SpaceArgs",
        result: "Unit",
        doc: "Stop: visible in ≤ 250 ms, settled in ≤ 2 s.",
    },
    CommandSig { name: "run_resume", args: "SpaceArgs", result: "Unit", doc: "Resume a recoverable failed run." },
    CommandSig {
        name: "gate_resolve",
        args: "GateResolveArgs",
        result: "Unit",
        doc: "Answer a gate; the run continues.",
    },
    CommandSig {
        name: "events_subscribe",
        args: "SubscribeArgs",
        result: "SubscribeAck",
        doc: "Replay after after_seq, then live (03 §14).",
    },
    CommandSig { name: "events_unsubscribe", args: "SpaceArgs", result: "Unit", doc: "Stop a space's event channel." },
    CommandSig {
        name: "preview_subscribe",
        args: "PreviewSubscribeArgs",
        result: "PreviewAck",
        doc: "Encoded preview packets on a channel (10 §1.1).",
    },
    CommandSig {
        name: "preview_control",
        args: "PreviewControlArgs",
        result: "Unit",
        doc: "Play, pause, seek, loop a beat.",
    },
    CommandSig {
        name: "preview_unsubscribe",
        args: "PreviewControlArgs",
        result: "Unit",
        doc: "Stop a view's stream.",
    },
    CommandSig { name: "still_request", args: "StillArgs", result: "StillRef", doc: "A lossless exact still." },
    CommandSig { name: "space_list", args: "SpaceListArgs", result: "SpaceSummary[]", doc: "All spaces for /space." },
    CommandSig {
        name: "space_create",
        args: "SpaceCreateArgs",
        result: "SpaceSummary",
        doc: "Clone a template into a new space.",
    },
    CommandSig { name: "space_get", args: "SpaceArgs", result: "SpaceSnapshot", doc: "A full snapshot for hydration." },
    CommandSig { name: "space_delete", args: "SpaceArgs", result: "GateId", doc: "Deleting is a gate." },
    CommandSig { name: "template_list", args: "Unit", result: "TemplateSummary[]", doc: "Installed templates." },
    CommandSig {
        name: "template_get",
        args: "TemplateArgs",
        result: "TemplateDetail",
        doc: "The /templates/:style inspector.",
    },
    CommandSig {
        name: "resources_search",
        args: "ResourcesSearchArgs",
        result: "FindResult",
        doc: "Semantic Resource DB search for /resources.",
    },
    CommandSig { name: "effects_list", args: "Unit", result: "EffectSummary[]", doc: "The @effects library." },
    CommandSig {
        name: "edit_hit_test",
        args: "HitTestArgs",
        result: "HitTestResult",
        doc: "Resolve a click to a node id via the compiled IR.",
    },
    CommandSig {
        name: "edit_apply",
        args: "EditArgs",
        result: "PendingChange",
        doc: "Direct manipulation → a pending relative patch.",
    },
    CommandSig { name: "taste_pending", args: "SpaceArgs", result: "PendingChange[]", doc: "The commit sidebar." },
    CommandSig {
        name: "taste_commit",
        args: "CommitArgs",
        result: "CommitId",
        doc: "Commit pending patches; the agent gets user.commit.",
    },
    CommandSig { name: "taste_discard", args: "SpaceArgs", result: "Unit", doc: "Discard pending patches." },
    CommandSig {
        name: "patch_reattach",
        args: "ReattachArgs",
        result: "Unit",
        doc: "Re-attach an orphaned patch to a beat.",
    },
    CommandSig { name: "patch_drop", args: "PatchArgs", result: "Unit", doc: "Drop an orphaned patch." },
    CommandSig { name: "export_download", args: "ExportArgs", result: "ExportRef", doc: "The final export file." },
    CommandSig { name: "index_status", args: "Unit", result: "IndexProgress[]", doc: "The indexing pill." },
    CommandSig { name: "provider_status", args: "Unit", result: "ProviderStatus[]", doc: "Providers & Accounts." },
    CommandSig {
        name: "provider_authenticate",
        args: "AuthArgs",
        result: "Unit",
        doc: "Run an ACP authenticate or store a key in the keychain.",
    },
    CommandSig { name: "settings_get", args: "Unit", result: "Settings", doc: "Current settings." },
    CommandSig { name: "settings_set", args: "Settings", result: "Unit", doc: "Replace settings." },
    CommandSig {
        name: "feed_export",
        args: "SpaceArgs",
        result: "FeedExport",
        doc: "Developer Mode: export .cue/feed.jsonl.",
    },
    CommandSig {
        name: "reverse_start",
        args: "ReverseRequest",
        result: "string",
        doc: "Start (or resume, same target) a /reverse run; returns its run id. Events arrive as `reverse` on the space stream.",
    },
    CommandSig {
        name: "reverse_replay",
        args: "ReverseReplayArgs",
        result: "ReverseEnvelope[]",
        doc: "A run's journal after `since` (a reconnecting run card).",
    },
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resume_rule() {
        assert_eq!(accept(Seq(5), Seq(5)), Accept::Duplicate);
        assert_eq!(accept(Seq(5), Seq(6)), Accept::Apply);
        assert_eq!(accept(Seq(5), Seq(9)), Accept::Gap { expected: Seq(6) });
    }

    #[test]
    fn event_wire_shape() {
        let e = CueEvent {
            seq: Seq(3),
            space: SpaceId::parse("s1").unwrap(),
            run: None,
            body: EventBody::MsgDelta { msg: MsgId::parse("m1").unwrap(), text: "hi".into() },
        };
        let v = serde_json::to_value(&e).unwrap();
        assert_eq!(v["kind"], "msg.delta");
        assert_eq!(v["seq"], 3);
        let back: CueEvent = serde_json::from_value(v).unwrap();
        assert_eq!(back, e);
    }

    #[test]
    fn command_names_unique() {
        let mut n: Vec<&str> = COMMANDS.iter().map(|c| c.name).collect();
        n.sort_unstable();
        n.dedup();
        assert_eq!(n.len(), COMMANDS.len());
    }
}
