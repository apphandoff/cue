//! The cross-crate traits (11 §5 P1), with full signatures and typed errors. Engine traits are
//! synchronous and GPU-agnostic at the boundary (associated types carry the GPU state);
//! provider traits are async and object-safe so adapters swap by config.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use async_trait::async_trait;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::codes::{Code, Diagnostic, Diagnostics};
use crate::critic::{CompareAnswer, CompareRequest, CriticReport, Finding, GateNo, Health, ShotsAnswer, ShotsRequest};
use crate::doc::scene::SceneDoc;
use crate::doc::taste::{Patch, TasteLayer};
use crate::ids::{
    BeatId, CallId, CommitId, ContentHash, FrameUri, JobId, MediaRef, MsgId, NodeId, PatchId, ProviderId, ResRef,
    SpaceId,
};
use crate::index::{BeatRecord, StageId};
use crate::log::WireMessage;
use crate::media::{
    AudioBuffer, BusEvent, CpuFrame, EncodeSettings, EncodedPacket, FrameDesc, HwCaps, MediaInfo, Quality,
};
use crate::run::StopReason;
use crate::time::{Fps, Ticks};
use crate::verbs::{FindHit, FindOpts, ResKind, ToolDef};

// ── ENGINE: compile ───────────────────────────────────────────────────────────────────────

/// Everything a compile reads besides the document: the index facts, the template, the
/// resource resolutions and the engine version. All hashed into the graph hash (invariant 3).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct CompileInputs {
    pub engine_version: String,
    pub style_hash: ContentHash,
    /// media → index hash.
    pub index: BTreeMap<String, ContentHash>,
    /// `@res` → content hash.
    pub resources: BTreeMap<String, ContentHash>,
    pub quality: Quality,
}

/// A frame range on the output timeline, inclusive start, exclusive end.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct FrameRange {
    pub start: i64,
    pub end: i64,
}

/// What a compile produced.
#[derive(Debug, Clone)]
pub struct Compiled<G> {
    pub graph: G,
    /// Deterministic over (document, inputs): equal hashes ⇒ identical frames.
    pub graph_hash: ContentHash,
    pub frames: i64,
    pub fps: Fps,
    /// Warnings (fallback fonts, dead holds); errors fail the compile instead.
    pub warnings: Diagnostics,
    /// The event bus for this graph (01 §11).
    pub events: Vec<BusEvent>,
    /// Frames whose content changed versus the previous graph (incremental compile).
    pub invalidated: Vec<FrameRange>,
}

/// A compile failure: located, typed, verbatim to the model.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum CompileError {
    #[error("{} compile error(s); first: {}", .0.errors().count(), .0.errors().next().map(ToString::to_string).unwrap_or_default())]
    Invalid(Diagnostics),
    #[error("index for {media} is not ready ({layer})")]
    IndexPending { media: MediaRef, layer: String, eta_s: f64 },
    #[error("internal compiler fault: {0}")]
    Internal(String),
}

impl CompileError {
    #[must_use]
    pub fn diagnostics(&self) -> Vec<Diagnostic> {
        match self {
            CompileError::Invalid(d) => d.0.clone(),
            CompileError::IndexPending { layer, eta_s, .. } => {
                vec![Diagnostic::new(Code::IndexPending, format!("{layer} ready in ~{eta_s:.0}s"))]
            }
            CompileError::Internal(m) => vec![Diagnostic::new(Code::Internal, m.clone())],
        }
    }
}

/// The incremental document compiler (`cue-doc` → `cue-core`).
pub trait Compiler {
    type Graph: Send + Sync;
    /// Full compile.
    fn compile(&mut self, doc: &SceneDoc, inputs: &CompileInputs) -> Result<Compiled<Self::Graph>, CompileError>;
    /// Incremental recompile after a document change; invalidates only touched nodes' frames.
    fn recompile(
        &mut self,
        prev: &Self::Graph,
        doc: &SceneDoc,
        inputs: &CompileInputs,
    ) -> Result<Compiled<Self::Graph>, CompileError>;
    /// Hit-test the compiled IR (edit-mode selection): normalised view coordinates at a frame.
    fn hit_test(&self, graph: &Self::Graph, frame: i64, u: f64, v: f64) -> Option<NodeId>;
}

// ── ENGINE: render ────────────────────────────────────────────────────────────────────────

/// Why a frame failed to render.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum RenderError {
    #[error("GPU device lost")]
    DeviceLost,
    #[error("out of GPU memory after the pressure ladder")]
    OutOfMemory,
    #[error("asset missing: {0}")]
    AssetMissing(String),
    #[error("non-deterministic output from node {node}")]
    NonDeterministic { node: NodeId },
    #[error("frame {0} is outside the graph")]
    OutOfRange(i64),
    #[error("render fault: {0}")]
    Internal(String),
}

/// One rendered frame, CPU-visible.
#[derive(Debug, Clone)]
pub struct RenderedFrame {
    pub index: i64,
    pub frame: CpuFrame,
    /// Hash of the exact pixels (determinism checks, tile cache).
    pub hash: ContentHash,
}

/// The renderer: the same graph for preview and export (00 invariant 2).
pub trait Renderer {
    type Graph: Send + Sync;
    /// Render one frame at a size; preview may use proxies, never different logic.
    fn render(
        &mut self,
        graph: &Self::Graph,
        frame: i64,
        out: FrameDesc,
        quality: Quality,
    ) -> Result<RenderedFrame, RenderError>;
    /// Render a frame straight into an encoder without a CPU round trip where possible.
    fn render_into(
        &mut self,
        graph: &Self::Graph,
        frame: i64,
        quality: Quality,
        encoder: &mut dyn MediaEncoder,
    ) -> Result<(), RenderError>;
    /// The audio mix for a span (ducked, limited, loudness-normalised on export).
    fn mix_audio(&mut self, graph: &Self::Graph, start: Ticks, frames: usize) -> Result<AudioBuffer, RenderError>;
    /// GPU budget state for Developer Mode and the pressure ladder.
    fn budget(&self) -> GpuBudget;
}

/// GPU memory budget (01 §13).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct GpuBudget {
    pub os_budget_mb: u32,
    pub cap_mb: u32,
    pub used_mb: u32,
    /// 0 = no pressure; 1..=5 = the ladder step in effect.
    pub ladder_step: u8,
}

/// Where preview packets go (the Tauri channel in the app, a file in tests of the real path).
pub trait PreviewSink: Send {
    /// Offer a packet. A slow consumer never stalls the renderer: past the window the sink
    /// reports `DropToIdr` and the producer skips to the next keyframe.
    fn push(&mut self, packet: EncodedPacket) -> Result<SinkStatus, SinkError>;
    /// An exact lossless still (RGBA8).
    fn push_still(&mut self, frame: &CpuFrame) -> Result<(), SinkError>;
    /// The consumer went away.
    fn is_closed(&self) -> bool;
}

/// Back-pressure from a sink.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SinkStatus {
    Accepted,
    /// The 6-packet window is full: drop until the next IDR.
    DropToIdr,
}

/// A sink failure.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SinkError {
    #[error("the preview consumer closed")]
    Closed,
    #[error("still frame is not RGBA8")]
    BadStill,
}

/// The preview window before dropping to the next IDR (01 §10).
pub const PREVIEW_WINDOW_PACKETS: usize = 6;

// ── ENGINE: media ─────────────────────────────────────────────────────────────────────────

/// Media failures.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum MediaError {
    #[error("cannot open {0}")]
    Open(String),
    #[error("unsupported codec {0}")]
    Unsupported(String),
    #[error("decode failed at {at:?}: {msg}")]
    Decode { at: Ticks, msg: String },
    #[error("encode failed: {0}")]
    Encode(String),
    #[error("hardware path lost; fell back to software")]
    HardwareLost,
    #[error("io: {0}")]
    Io(String),
}

/// An opened stream.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct StreamId(pub u32);

/// Hardware decode with a transparent software fallback (01 §12).
pub trait MediaDecoder: Send {
    fn probe(&self, path: &Path) -> Result<MediaInfo, MediaError>;
    fn open(&mut self, path: &Path, prefer_proxy: bool) -> Result<StreamId, MediaError>;
    /// The frame displayed at `t` (nearest-preceding pts), in the decoder's native format.
    fn frame_at(&mut self, stream: StreamId, t: Ticks) -> Result<CpuFrame, MediaError>;
    /// Audio samples from `start`, 48 kHz interleaved f32.
    fn audio(&mut self, stream: StreamId, start: Ticks, frames: usize) -> Result<AudioBuffer, MediaError>;
    /// Make the intra-frame half-resolution proxy (index stage 1).
    fn make_proxy(&mut self, path: &Path, out: &Path, height: u32) -> Result<MediaInfo, MediaError>;
    fn close(&mut self, stream: StreamId);
    fn caps(&self) -> HwCaps;
}

/// Hardware encode for preview streams and exports.
pub trait MediaEncoder: Send {
    fn begin(&mut self, settings: &EncodeSettings, out: Option<&Path>) -> Result<(), MediaError>;
    /// Encode one frame; preview encoders return packets as they come.
    fn push_frame(&mut self, frame: &CpuFrame, force_idr: bool) -> Result<Vec<EncodedPacket>, MediaError>;
    fn push_audio(&mut self, audio: &AudioBuffer) -> Result<(), MediaError>;
    /// Flush and close; returns the export report.
    fn finish(&mut self) -> Result<EncodeReport, MediaError>;
}

/// What an export wrote.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct EncodeReport {
    pub path: String,
    #[specta(type = specta_typescript::Number)]
    pub bytes: u64,
    pub frames: u32,
    pub seconds: f64,
    pub backend: String,
    pub loudness_lufs: f64,
    pub true_peak_db: f64,
}

// ── INDEX ─────────────────────────────────────────────────────────────────────────────────

/// Index failures. A missing model defers, it never fails (02 §2).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum IndexError {
    #[error("model {0} is not installed yet")]
    Deferred(String),
    #[error("media: {0}")]
    Media(String),
    #[error("inference: {0}")]
    Inference(String),
    #[error("cancelled")]
    Cancelled,
    #[error("storage: {0}")]
    Storage(String),
}

/// What a stage needs to run.
#[derive(Debug, Clone)]
pub struct StageContext {
    pub media: MediaRef,
    pub media_path: PathBuf,
    pub media_hash: ContentHash,
    /// `~/.cue/index/<media-hash>/`.
    pub index_dir: PathBuf,
    pub models_dir: PathBuf,
    pub job: JobId,
}

/// Progress reporting from a stage.
pub trait ProgressSink: Send + Sync {
    fn progress(&self, stage: StageId, pct: f64);
    /// Yield point between batches; returns false when the job is cancelled.
    fn keep_going(&self) -> bool;
}

/// One index stage, running inside `cue-indexd`. Stages write atomically, so a killed worker
/// resumes from the last finished stage.
#[async_trait]
pub trait IndexStage: Send + Sync {
    fn id(&self) -> StageId;
    /// Model ids from `models.lock.toml` this stage loads.
    fn models(&self) -> &[&'static str];
    /// Has this stage already completed for this media (content-hash cache)?
    fn is_done(&self, ctx: &StageContext) -> bool;
    async fn run(&self, ctx: &StageContext, progress: &dyn ProgressSink) -> Result<(), IndexError>;
}

/// Read access to finished index data (used by the compiler, the critic and `look`).
pub trait IndexReader: Send + Sync {
    fn beats(&self, media: &MediaRef) -> Result<Vec<BeatRecord>, IndexError>;
    fn track(
        &self,
        media: &MediaRef,
        anchor: &str,
        from_frame: u32,
        to_frame: u32,
    ) -> Result<Vec<crate::index::TrackSample>, IndexError>;
}

// ── PROVIDERS ─────────────────────────────────────────────────────────────────────────────

/// Eyes failures, driving the fallback chain (03 §6).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum EyesError {
    #[error("quota exhausted")]
    Quota { retry_after_s: u32 },
    #[error("sign-in expired")]
    AuthExpired,
    #[error("offline")]
    Offline,
    #[error("invalid JSON after the repair retry: {0}")]
    InvalidJson(String),
    #[error("provider: {0}")]
    Provider(String),
}

/// The only component that talks to a vision model for indexing and critic review (03 §5).
#[async_trait]
pub trait EyesProvider: Send + Sync {
    fn id(&self) -> &str;
    /// Index stage 7.
    async fn describe_shots(&self, req: ShotsRequest) -> Result<ShotsAnswer, EyesError>;
    /// Critic gate 2.
    async fn compare_beats(&self, req: CompareRequest) -> Result<CompareAnswer, EyesError>;
    async fn health(&self) -> Health;
}

/// Image-generation failures.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ImageGenError {
    #[error("quota exhausted")]
    Quota,
    #[error("sign-in expired")]
    AuthExpired,
    #[error("refused by the provider: {0}")]
    Refused(String),
    #[error("provider: {0}")]
    Provider(String),
}

/// The layer type being generated (06 §5). Never a finished frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum LayerKind {
    SurfacePlate,
    PropCutout,
    HeroCutout,
    PartSet,
}

/// A generation request, already wrapped by the template's `[art]` block.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct ImageGenRequest {
    pub layer: LayerKind,
    pub prompt: String,
    pub negative: String,
    pub width: u32,
    pub height: u32,
    #[specta(type = specta_typescript::Number)]
    pub seed: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub reference: Option<String>,
}

/// Generated pixels, on disk.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct ImageGenAnswer {
    pub path: String,
    pub width: u32,
    pub height: u32,
    pub model: String,
}

/// Same adapter pattern as the eyes (06 §5).
#[async_trait]
pub trait ImageGenProvider: Send + Sync {
    fn id(&self) -> &str;
    async fn generate(&self, req: ImageGenRequest) -> Result<ImageGenAnswer, ImageGenError>;
    async fn health(&self) -> Health;
}

/// Main-model provider failures.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ProviderError {
    #[error("retryable: {0}")]
    Retryable(String),
    #[error("sign-in required")]
    AuthRequired,
    #[error("the agent CLI is not installed: {hint}")]
    NotInstalled { hint: String },
    #[error("context window exceeded")]
    ContextOverflow,
    #[error("cancelled")]
    Cancelled,
    #[error("fatal: {0}")]
    Fatal(String),
}

impl ProviderError {
    #[must_use]
    pub fn retryable(&self) -> bool {
        matches!(self, ProviderError::Retryable(_))
    }
}

/// How a session starts: cue's MCP server config and the context bootstrap (03 §4).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct SessionConfig {
    pub space: SpaceId,
    pub cwd: String,
    /// stdio command line of cue's MCP server for ACP `session/new` → `mcpServers`.
    pub mcp_command: Vec<String>,
    pub tools: Vec<ToolDef>,
    /// Harness preamble + style body + beat header: the byte-stable prefix.
    pub prefix: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub model: Option<String>,
    /// A Tier-2 handoff seeds a session after a provider switch.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub handoff: Option<String>,
}

/// A live provider session.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct ProviderSession {
    pub provider: ProviderId,
    pub id: String,
}

/// What a turn sends.
#[derive(Debug, Clone, PartialEq)]
pub enum TurnInput {
    /// ACP: the next `session/prompt` text (a user message or a resolved gate).
    Prompt(String),
    /// Native loop: the full projected conversation.
    Projection(Vec<WireMessage>),
}

/// Streaming callbacks during a turn; the harness logs each one in the canonical log.
pub trait TurnSink: Send + Sync {
    fn text_delta(&self, msg: &MsgId, text: &str);
    fn tool_call_start(&self, call: &CallId, name: &str);
    fn tool_args_delta(&self, call: &CallId, json: &str);
    /// ACP permission request → a gate.
    fn permission(&self, question: &str, options: &[String]) -> Option<String>;
}

/// The end of a provider turn.
#[derive(Debug, Clone, PartialEq)]
pub struct TurnEnd {
    pub msg: MsgId,
    pub stop: StopReason,
    /// Native loop: tool calls to execute.
    pub tool_calls: Vec<(CallId, String, serde_json::Value)>,
    pub input_tokens: u32,
    pub cached_tokens: u32,
    pub output_tokens: u32,
}

/// A main model: an ACP agent (it owns its loop) or the native loop's API client.
#[async_trait]
pub trait MainProvider: Send + Sync {
    fn id(&self) -> &ProviderId;
    /// Auth methods in the manifest's order.
    fn auth_methods(&self) -> Vec<String>;
    async fn authenticate(&self, method: &str) -> Result<(), ProviderError>;
    async fn start_session(&self, cfg: SessionConfig) -> Result<ProviderSession, ProviderError>;
    async fn turn(
        &self,
        session: &ProviderSession,
        input: TurnInput,
        sink: &dyn TurnSink,
    ) -> Result<TurnEnd, ProviderError>;
    /// `session/cancel` (ACP) or dropping the HTTP stream (native).
    async fn cancel(&self, session: &ProviderSession);
    async fn health(&self) -> Health;
}

// ── HARNESS: resources and taste ──────────────────────────────────────────────────────────

/// Resource DB failures.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ResourceError {
    #[error("no resource {0}")]
    NotFound(String),
    #[error("{0} is not visible from this space's keys")]
    OutOfScope(String),
    #[error("embedding model unavailable")]
    EmbeddingsDeferred,
    #[error("storage: {0}")]
    Storage(String),
}

/// One Resource DB row (04 §4).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct ResourceRecord {
    pub id: String,
    pub key: String,
    pub kind: ResKind,
    pub path: String,
    pub hash: ContentHash,
    pub w: u32,
    pub h: u32,
    pub dur_ms: u32,
    pub alpha: bool,
    pub line: String,
    pub tags: Vec<String>,
    pub origin: ResOrigin,
    pub license: String,
}

/// Where a resource came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum ResOrigin {
    Curated,
    Generated,
    Imported,
}

/// The query scope: the template key ∪ global ∪ space-local (04 §3).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResScope {
    pub keys: Vec<String>,
}

/// The Resource DB (`cue-res`).
pub trait ResourceStore: Send + Sync {
    fn find(&self, scope: &ResScope, query: &str, opts: &FindOpts) -> Result<Vec<FindHit>, ResourceError>;
    fn get(&self, scope: &ResScope, r: &ResRef) -> Result<ResourceRecord, ResourceError>;
    /// Import a file under a key; embeddings are computed (or deferred) in the background.
    fn put(
        &self,
        key: &str,
        path: &Path,
        kind: ResKind,
        line: &str,
        origin: ResOrigin,
        license: &str,
    ) -> Result<ResRef, ResourceError>;
    fn thumb(&self, r: &ResRef) -> Result<FrameUri, ResourceError>;
}

/// Taste failures.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum TasteError {
    #[error("nothing pending")]
    NothingPending,
    #[error("patch {0} not found")]
    NotFound(String),
    #[error("patch {0} is committed; overwriting it needs a gate")]
    Committed(String),
    #[error("invalid patch: {0}")]
    Invalid(String),
    #[error("storage: {0}")]
    Storage(String),
}

/// How a beat changed in a re-cut (04 §6 lineage).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LineageKind {
    Kept,
    Split { into: Vec<BeatId> },
    Merged { survivor: BeatId },
    Removed,
    Boundaries,
}

/// What happened to a patch after lineage was applied.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Retarget {
    Unchanged,
    Moved {
        to: NodeId,
    },
    Orphaned {
        suggestion: Option<BeatId>,
    },
    /// Two patches on one property of one node: the later commit wins.
    Overridden {
        by: PatchId,
    },
}

/// Taste layers (`cue-harness`, 04 §6).
pub trait TasteStore: Send + Sync {
    fn pending(&self, space: &SpaceId) -> Result<TasteLayer, TasteError>;
    fn layer(&self, space: &SpaceId) -> Result<TasteLayer, TasteError>;
    fn add_pending(&self, space: &SpaceId, patch: Patch) -> Result<PatchId, TasteError>;
    /// Move pending patches to the layer with their `why`s; returns the commit and its lines.
    fn commit(&self, space: &SpaceId, whys: &BTreeMap<PatchId, String>) -> Result<(CommitId, Vec<String>), TasteError>;
    fn discard(&self, space: &SpaceId) -> Result<(), TasteError>;
    /// Apply beat lineage from a re-cut to every patch.
    fn retarget(
        &self,
        space: &SpaceId,
        lineage: &[(BeatId, LineageKind)],
    ) -> Result<Vec<(PatchId, Retarget)>, TasteError>;
    fn reattach(&self, space: &SpaceId, patch: &PatchId, beat: &BeatId) -> Result<(), TasteError>;
    fn drop_patch(&self, space: &SpaceId, patch: &PatchId) -> Result<(), TasteError>;
}

// ── HARNESS: critic ───────────────────────────────────────────────────────────────────────

/// Critic failures (a gate that cannot run reports `Skipped`, it does not error).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum CriticError {
    #[error("the render is missing: {0}")]
    RenderMissing(String),
    #[error("index unavailable: {0}")]
    Index(String),
    #[error("internal: {0}")]
    Internal(String),
}

/// What a gate reviews.
#[derive(Debug, Clone)]
pub struct CriticInput {
    pub space: SpaceId,
    pub doc: SceneDoc,
    pub render_path: PathBuf,
    pub round: u8,
    /// Beats touched in the last fix round (gate 2 re-checks them).
    pub touched: Vec<BeatId>,
    pub previous: Option<CriticReport>,
}

/// One critic gate (09).
#[async_trait]
pub trait CriticGate: Send + Sync {
    fn gate(&self) -> GateNo;
    async fn review(&self, input: &CriticInput) -> Result<Vec<Finding>, CriticError>;
}
