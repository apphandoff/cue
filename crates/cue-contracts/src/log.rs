//! The canonical log and the wire projection (03 §11–13). The log is append-only and
//! provider-neutral; the projection is a pure function of it. Orphan repair is here because it
//! is a property of the log, not of any provider.

use std::collections::{BTreeMap, BTreeSet};

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::codes::Code;
use crate::critic::Finding;
use crate::ids::{BeatId, CallId, FrameUri, GateId, JobId, MsgId, ProviderId, RunId, Seq, SpillUri};
use crate::run::{AbortReason, CompactionTier, Gate, GateAnswer, RunState, StopReason};
use crate::verbs::Verb;

/// The normalised payload of one log event.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LogKind {
    UserMessage {
        text: String,
        #[serde(default)]
        attachments: Vec<String>,
    },
    /// A message sent while a run was active, delivered at the next turn boundary.
    UserNote {
        text: String,
    },
    AssistantDelta {
        msg: MsgId,
        text: String,
    },
    AssistantDone {
        msg: MsgId,
        stop: StopReason,
    },
    ToolUse {
        msg: MsgId,
        call: CallId,
        verb: Verb,
        #[specta(type = specta_typescript::Unknown)]
        args: serde_json::Value,
    },
    ToolResult {
        call: CallId,
        is_error: bool,
        /// The verb envelope (or the repair record) as sent to the model.
        #[specta(type = specta_typescript::Unknown)]
        content: serde_json::Value,
        #[serde(default)]
        aborted: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[specta(optional)]
        applied: Option<bool>,
    },
    ImageRef {
        frame: FrameUri,
    },
    GateOpen {
        gate: Gate,
    },
    GateResolved {
        gate: GateId,
        answer: GateAnswer,
    },
    Compaction {
        tier: CompactionTier,
        from_seq: Seq,
        to_seq: Seq,
        summary: String,
    },
    Abort {
        reason: AbortReason,
    },
    Error {
        code: Code,
        message: String,
    },
    ProviderSwitch {
        from: ProviderId,
        to: ProviderId,
    },
    RunState {
        state: RunState,
    },
    Findings {
        findings: Vec<Finding>,
    },
    Job {
        job: JobId,
        verb: Verb,
        done: bool,
    },
}

/// One canonical log row (`.cue/space.sqlite` table `events`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct LogEvent {
    pub seq: Seq,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub run: Option<RunId>,
    /// Unix milliseconds. Never enters the wire projection's prefix.
    #[specta(type = specta_typescript::Number)]
    pub ts_ms: i64,
    pub payload: LogKind,
    /// sha256 of the previous row (hex); the first row chains from 64 zeros.
    pub prev_hash: String,
}

/// The genesis link.
pub const GENESIS: &str = "0000000000000000000000000000000000000000000000000000000000000000";

impl LogEvent {
    /// This row's own hash: sha256(prev_hash ‖ seq ‖ run ‖ ts ‖ canonical payload json).
    #[must_use]
    pub fn hash(&self) -> String {
        let mut h = Sha256::new();
        h.update(self.prev_hash.as_bytes());
        h.update(self.seq.0.to_le_bytes());
        h.update(self.run.as_ref().map_or("", |r| r.as_str()).as_bytes());
        h.update(self.ts_ms.to_le_bytes());
        h.update(serde_json::to_vec(&self.payload).unwrap_or_default());
        let d = h.finalize();
        d.iter().map(|b| format!("{b:02x}")).collect()
    }
}

/// Why a log fails verification.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ChainError {
    #[error("seq {0} is not the successor of the previous row")]
    Gap(u64),
    #[error("row {0} does not chain from the previous row's hash")]
    Broken(u64),
}

/// Verify sequence continuity and the hash chain.
pub fn verify_chain(events: &[LogEvent]) -> Result<(), ChainError> {
    let mut prev = GENESIS.to_owned();
    let mut last: Option<Seq> = None;
    for e in events {
        if let Some(l) = last
            && e.seq != l.next()
        {
            return Err(ChainError::Gap(e.seq.0));
        }
        if e.prev_hash != prev {
            return Err(ChainError::Broken(e.seq.0));
        }
        prev = e.hash();
        last = Some(e.seq);
    }
    Ok(())
}

/// Append a payload to a log, linking the chain.
pub fn append(log: &mut Vec<LogEvent>, run: Option<RunId>, ts_ms: i64, payload: LogKind) -> Seq {
    let (seq, prev_hash) = match log.last() {
        Some(l) => (l.seq.next(), l.hash()),
        None => (Seq(1), GENESIS.to_owned()),
    };
    log.push(LogEvent { seq, run, ts_ms, payload, prev_hash });
    seq
}

// ── orphan repair (03 §10.1) ──────────────────────────────────────────────────────────────

/// What a verb's transaction record says happened.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct TxRecord {
    pub applied: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub diff: Option<String>,
}

/// The repairs a log needs: a tool_result for every dangling tool_use and a close for every
/// partially streamed message. Pure and idempotent: repairing a repaired log yields nothing.
#[must_use]
pub fn orphan_repairs(log: &[LogEvent], tx: &BTreeMap<CallId, TxRecord>) -> Vec<LogKind> {
    let mut results: BTreeSet<&CallId> = BTreeSet::new();
    let mut closed: BTreeSet<&MsgId> = BTreeSet::new();
    for e in log {
        match &e.payload {
            LogKind::ToolResult { call, .. } => {
                results.insert(call);
            }
            LogKind::AssistantDone { msg, .. } => {
                closed.insert(msg);
            }
            _ => {}
        }
    }
    let mut out = Vec::new();
    let mut opened: Vec<&MsgId> = Vec::new();
    for e in log {
        match &e.payload {
            LogKind::AssistantDelta { msg, .. } | LogKind::ToolUse { msg, .. }
                if !closed.contains(msg) && !opened.contains(&msg) =>
            {
                opened.push(msg);
            }
            _ => {}
        }
    }
    // close partial messages first so every tool_use belongs to a finished message
    for m in opened {
        out.push(LogKind::AssistantDone { msg: m.clone(), stop: StopReason::Aborted });
    }
    for e in log {
        if let LogKind::ToolUse { call, .. } = &e.payload
            && !results.contains(call)
        {
            let rec = tx.get(call);
            let applied = rec.is_some_and(|r| r.applied);
            let content = match rec.and_then(|r| r.diff.clone()) {
                Some(diff) if applied => {
                    serde_json::json!({ "aborted": true, "applied": true, "diff": diff })
                }
                _ => serde_json::json!({ "is_error": true, "aborted": true, "applied": false }),
            };
            out.push(LogKind::ToolResult {
                call: call.clone(),
                is_error: !applied,
                content,
                aborted: true,
                applied: Some(applied),
            });
        }
    }
    out
}

// ── wire projection (03 §11) ──────────────────────────────────────────────────────────────

/// A projected role.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum WireRole {
    System,
    User,
    Assistant,
    Tool,
}

/// A projected content block.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WireBlock {
    Text {
        text: String,
    },
    ToolUse {
        id: CallId,
        name: String,
        #[specta(type = specta_typescript::Unknown)]
        input: serde_json::Value,
    },
    ToolResult {
        id: CallId,
        content: String,
        is_error: bool,
    },
    Image {
        uri: FrameUri,
    },
}

/// One projected message.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct WireMessage {
    pub role: WireRole,
    pub blocks: Vec<WireBlock>,
    /// A prompt-cache breakpoint after this message (end of prefix, end of summary).
    #[serde(default)]
    pub cache_breakpoint: bool,
}

/// The projection target.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum WireFormat {
    AnthropicMessages,
    OpenAiChat,
    GeminiContents,
    AcpPrompt,
}

/// The compaction policy (03 §13). Versioned: the projection cache keys on it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct ProjectionPolicy {
    pub version: u32,
    /// Tier 1 above this fraction of the context window.
    pub tier1_at: f64,
    /// Tier 2 above this fraction after tier 1.
    pub tier2_at: f64,
    /// Tier 1 keeps the last n turns verbatim…
    pub keep_turns: u32,
    /// …and the most recent n tool results.
    pub keep_results: u32,
    /// Tier 1 runs only when it saves at least this fraction of the tail.
    pub min_saving: f64,
    /// Tier 2 keeps the last n turns verbatim after the summary.
    pub tier2_tail_turns: u32,
    /// The model's ≤ 300-token intent note.
    pub intent_note_tokens: u32,
}

impl Default for ProjectionPolicy {
    fn default() -> Self {
        Self {
            version: 1,
            tier1_at: 0.60,
            tier2_at: 0.80,
            keep_turns: 2,
            keep_results: 8,
            min_saving: 0.25,
            tier2_tail_turns: 3,
            intent_note_tokens: 300,
        }
    }
}

/// The tier-1 stub that replaces a pruned tool result body; ids and pairing are kept.
#[must_use]
pub fn pruned_stub(verb: Verb, tokens: u32, spill: &SpillUri) -> String {
    let t = if tokens >= 1000 { format!("{:.1}k", f64::from(tokens) / 1000.0) } else { tokens.to_string() };
    format!("[pruned · {} · {t} tokens · {spill}]", verb.as_str())
}

/// The tier-2 structured handoff, written from the documents, never from memory.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct HandoffSummary {
    pub goal: String,
    pub storyboard_status: String,
    /// Decisions taken, each with its beat.
    pub decisions: Vec<(BeatId, String)>,
    pub open_findings: Vec<Finding>,
    pub taste_constraints: Vec<String>,
    pub pending_gates: Vec<GateId>,
    pub jobs_in_flight: Vec<JobId>,
    pub intent_note: String,
}

/// Why a projected conversation is not well formed for a provider.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum PairingError {
    #[error("tool_use {0} has no tool_result")]
    Dangling(String),
    #[error("tool_result {0} answers no earlier tool_use")]
    Unpaired(String),
    #[error("tool_use id {0} appears twice")]
    Duplicate(String),
}

/// Every provider requires: each tool_use answered by exactly one later tool_result.
pub fn check_pairing(msgs: &[WireMessage]) -> Result<(), PairingError> {
    let mut open: Vec<String> = Vec::new();
    let mut seen: BTreeSet<String> = BTreeSet::new();
    for m in msgs {
        for b in &m.blocks {
            match b {
                WireBlock::ToolUse { id, .. } => {
                    if !seen.insert(id.to_string()) {
                        return Err(PairingError::Duplicate(id.to_string()));
                    }
                    open.push(id.to_string());
                }
                WireBlock::ToolResult { id, .. } => match open.iter().position(|o| o == id.as_str()) {
                    Some(i) => {
                        open.remove(i);
                    }
                    None => return Err(PairingError::Unpaired(id.to_string())),
                },
                _ => {}
            }
        }
    }
    match open.first() {
        Some(d) => Err(PairingError::Dangling(d.clone())),
        None => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn call(s: &str) -> CallId {
        CallId::parse(s).unwrap()
    }
    fn msg(s: &str) -> MsgId {
        MsgId::parse(s).unwrap()
    }

    #[test]
    fn chain_verifies() {
        let mut log = Vec::new();
        append(&mut log, None, 1, LogKind::UserMessage { text: "hi".into(), attachments: vec![] });
        append(&mut log, None, 2, LogKind::UserNote { text: "x".into() });
        assert!(verify_chain(&log).is_ok());
        log[0].payload = LogKind::UserNote { text: "tampered".into() };
        assert_eq!(verify_chain(&log), Err(ChainError::Broken(2)));
    }

    #[test]
    fn repair_is_idempotent() {
        let mut log = Vec::new();
        append(&mut log, None, 1, LogKind::AssistantDelta { msg: msg("m1"), text: "placing".into() });
        append(
            &mut log,
            None,
            2,
            LogKind::ToolUse { msg: msg("m1"), call: call("c1"), verb: Verb::Place, args: serde_json::json!({}) },
        );
        append(
            &mut log,
            None,
            3,
            LogKind::ToolUse { msg: msg("m1"), call: call("c2"), verb: Verb::Tune, args: serde_json::json!({}) },
        );
        let mut tx = BTreeMap::new();
        tx.insert(call("c1"), TxRecord { applied: true, diff: Some("+ text …".into()) });
        let fixes = orphan_repairs(&log, &tx);
        assert_eq!(fixes.len(), 3);
        for f in fixes {
            append(&mut log, None, 4, f);
        }
        assert!(orphan_repairs(&log, &tx).is_empty());
        assert!(verify_chain(&log).is_ok());
    }

    #[test]
    fn pairing() {
        let u = WireMessage {
            role: WireRole::Assistant,
            blocks: vec![WireBlock::ToolUse { id: call("a"), name: "look".into(), input: serde_json::json!({}) }],
            cache_breakpoint: false,
        };
        let r = WireMessage {
            role: WireRole::Tool,
            blocks: vec![WireBlock::ToolResult { id: call("a"), content: "ok".into(), is_error: false }],
            cache_breakpoint: false,
        };
        assert!(check_pairing(&[u.clone(), r]).is_ok());
        assert_eq!(check_pairing(&[u]), Err(PairingError::Dangling("a".into())));
    }
}
