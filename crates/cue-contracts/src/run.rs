//! The Run FSM (03 §10): every run has a typed state, every transition is checked against the
//! legal table, and abort settles from any active state. `transition` is pure: the harness
//! persists the transition, then performs its side effects in order.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::codes::Code;
use crate::ids::{CallId, GateId, MsgId, RunId};

/// Why a run is aborting.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum AbortReason {
    /// The user pressed stop.
    User,
    /// The user switched the main model mid-run.
    ProviderSwitch,
    /// The space was closed or deleted.
    SpaceClosed,
    /// The harness shut down cleanly.
    Shutdown,
}

/// Compaction tiers (03 §13).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum CompactionTier {
    /// Micro-pruning of old tool results (> 60% of the window).
    Tier1,
    /// Structured handoff summary (> 80% after tier 1, a provider switch, a rebuild).
    Tier2,
}

/// Why a run failed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct RunError {
    pub code: Code,
    pub message: String,
}

/// How a run ended well.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Outcome {
    /// The model ended its turn.
    Completed { summary: String },
    /// The final render passed the critic or shipped with open findings listed.
    Exported { video: String, open_findings: u32 },
}

/// The state of a space's run slot. A space has at most one active run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum RunState {
    Idle,
    /// Executing verbs, building the next request.
    Running {
        run: RunId,
        turn: u32,
    },
    /// Model tokens arriving.
    Streaming {
        run: RunId,
        turn: u32,
        msg: MsgId,
    },
    /// Suspended on a gate: no worker, no open connection held.
    AwaitingApproval {
        run: RunId,
        gate: GateId,
        turn: u32,
    },
    Aborting {
        run: RunId,
        reason: AbortReason,
    },
    Compacting {
        run: RunId,
        turn: u32,
        tier: CompactionTier,
    },
    Failed {
        run: RunId,
        error: RunError,
        recoverable: bool,
    },
    Done {
        run: RunId,
        outcome: Outcome,
    },
}

impl RunState {
    /// The run occupying the slot, if any.
    #[must_use]
    pub fn run(&self) -> Option<&RunId> {
        match self {
            RunState::Idle => None,
            RunState::Running { run, .. }
            | RunState::Streaming { run, .. }
            | RunState::AwaitingApproval { run, .. }
            | RunState::Aborting { run, .. }
            | RunState::Compacting { run, .. }
            | RunState::Failed { run, .. }
            | RunState::Done { run, .. } => Some(run),
        }
    }
    /// States in which `Abort` is legal.
    #[must_use]
    pub fn is_active(&self) -> bool {
        matches!(
            self,
            RunState::Running { .. }
                | RunState::Streaming { .. }
                | RunState::AwaitingApproval { .. }
                | RunState::Compacting { .. }
        )
    }
    #[must_use]
    pub fn is_terminal(&self) -> bool {
        matches!(self, RunState::Done { .. } | RunState::Failed { .. })
    }
    /// Structural invariants of a single state.
    #[must_use]
    pub fn well_formed(&self) -> bool {
        match self {
            RunState::Running { turn, .. }
            | RunState::Streaming { turn, .. }
            | RunState::Compacting { turn, .. }
            | RunState::AwaitingApproval { turn, .. } => *turn >= 1,
            RunState::Failed { error, .. } => !error.message.is_empty(),
            _ => true,
        }
    }
    /// The state's wire name (`run.state` events, the `runs` table).
    #[must_use]
    pub fn name(&self) -> &'static str {
        match self {
            RunState::Idle => "idle",
            RunState::Running { .. } => "running",
            RunState::Streaming { .. } => "streaming",
            RunState::AwaitingApproval { .. } => "awaiting_approval",
            RunState::Aborting { .. } => "aborting",
            RunState::Compacting { .. } => "compacting",
            RunState::Failed { .. } => "failed",
            RunState::Done { .. } => "done",
        }
    }
}

/// Why the model stopped a turn.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum StopReason {
    ToolUse,
    EndTurn,
    MaxTokens,
    /// Closed by the harness during abort or repair.
    Aborted,
}

/// Everything that can happen to a run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "event", rename_all = "snake_case")]
pub enum RunEvent {
    /// A user message starts a run (from Idle) or resumes a recoverable failure.
    UserMessage {
        run: RunId,
    },
    RequestSent {
        msg: MsgId,
    },
    Delta {
        msg: MsgId,
    },
    TurnEnd {
        stop: StopReason,
    },
    /// A gate opened while the run was executing (native) or streaming (ACP, 03 §12).
    GateOpened {
        gate: GateId,
    },
    GateResolved {
        gate: GateId,
    },
    ContextOverThreshold {
        tier: CompactionTier,
    },
    CompactionDone,
    Abort {
        reason: AbortReason,
    },
    /// Orphan repair is done and the log is consistent.
    Settled,
    /// A provider error. `attempt` counts from 1; `max` is the manifest's retry.max.
    ProviderError {
        retryable: bool,
        attempt: u32,
        max: u32,
        message: String,
    },
    Resume,
    /// A terminal run frees the session.
    Release,
    /// The run produced its final outcome outside a model turn (render job finished).
    Finished {
        outcome: Outcome,
    },
}

/// Side effects, executed in order after the transition is persisted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "effect", rename_all = "snake_case")]
pub enum Effect {
    AppendLog,
    BuildProjection,
    EmitDelta,
    /// Validate and execute the turn's tool calls (03 §12).
    ExecuteTools,
    PersistGate {
        gate: GateId,
    },
    ReleaseWorker,
    /// Native: write the answer as the tool result. ACP: send it as the next prompt.
    DeliverGateAnswer {
        gate: GateId,
    },
    Compact {
        tier: CompactionTier,
    },
    /// Drop the HTTP stream (native) or `session/cancel` (ACP).
    CancelProvider,
    /// MCP `notifications/cancelled` + a deadline for in-flight verbs.
    CancelVerbs {
        deadline_ms: u32,
    },
    RepairOrphans,
    Backoff {
        ms: u32,
    },
    RebuildProjection,
    FreeSession,
    /// An event that arrived after the run stopped caring (late delta during abort).
    Ignore,
}

/// An event that is not legal in the current state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type, thiserror::Error)]
#[error("illegal run transition: {event} in {state}")]
pub struct IllegalTransition {
    pub state: String,
    pub event: String,
}

/// A legal transition.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Transition {
    pub next: RunState,
    pub effects: Vec<Effect>,
}

/// The backoff schedule in place (03 §10): 0.5 / 2 / 8 / 30 s.
pub const BACKOFF_MS: [u32; 4] = [500, 2_000, 8_000, 30_000];
/// Abort visible within this budget.
pub const ABORT_VISIBLE_MS: u32 = 250;
/// Abort settled within this budget.
pub const ABORT_SETTLE_MS: u32 = 2_000;
/// Each in-flight verb gets this deadline on abort.
pub const ABORT_VERB_DEADLINE_MS: u32 = 1_500;

fn event_name(e: &RunEvent) -> &'static str {
    match e {
        RunEvent::UserMessage { .. } => "user_message",
        RunEvent::RequestSent { .. } => "request_sent",
        RunEvent::Delta { .. } => "delta",
        RunEvent::TurnEnd { .. } => "turn_end",
        RunEvent::GateOpened { .. } => "gate_opened",
        RunEvent::GateResolved { .. } => "gate_resolved",
        RunEvent::ContextOverThreshold { .. } => "context_over_threshold",
        RunEvent::CompactionDone => "compaction_done",
        RunEvent::Abort { .. } => "abort",
        RunEvent::Settled => "settled",
        RunEvent::ProviderError { .. } => "provider_error",
        RunEvent::Resume => "resume",
        RunEvent::Release => "release",
        RunEvent::Finished { .. } => "finished",
    }
}

fn illegal(s: &RunState, e: &RunEvent) -> IllegalTransition {
    IllegalTransition { state: s.name().to_owned(), event: event_name(e).to_owned() }
}

fn go(next: RunState, effects: Vec<Effect>) -> Result<Transition, IllegalTransition> {
    Ok(Transition { next, effects })
}

/// The legal transition table (03 §10), as a pure function.
pub fn transition(s: &RunState, e: &RunEvent) -> Result<Transition, IllegalTransition> {
    use Effect as F;
    use RunEvent as E;
    use RunState as S;
    match (s, e) {
        // ── start ──────────────────────────────────────────────────────────────────────
        (S::Idle, E::UserMessage { run }) => {
            go(S::Running { run: run.clone(), turn: 1 }, vec![F::AppendLog, F::BuildProjection])
        }

        // ── the turn loop ──────────────────────────────────────────────────────────────
        (S::Running { run, turn }, E::RequestSent { msg }) => {
            go(S::Streaming { run: run.clone(), turn: *turn, msg: msg.clone() }, vec![F::AppendLog])
        }
        (S::Streaming { msg, .. }, E::Delta { msg: m }) if m == msg => go(s.clone(), vec![F::AppendLog, F::EmitDelta]),
        (S::Streaming { run, turn, .. }, E::TurnEnd { stop: StopReason::ToolUse }) => {
            go(S::Running { run: run.clone(), turn: turn + 1 }, vec![F::AppendLog, F::ExecuteTools])
        }
        (S::Streaming { run, .. }, E::TurnEnd { stop: StopReason::EndTurn }) => go(
            S::Done { run: run.clone(), outcome: Outcome::Completed { summary: String::from("turn ended") } },
            vec![F::AppendLog],
        ),
        // a max-token stop continues the turn with a fresh request
        (S::Streaming { run, turn, .. }, E::TurnEnd { stop: StopReason::MaxTokens }) => {
            go(S::Running { run: run.clone(), turn: *turn }, vec![F::AppendLog, F::BuildProjection])
        }
        (S::Running { run, .. } | S::Streaming { run, .. }, E::Finished { outcome }) => {
            go(S::Done { run: run.clone(), outcome: outcome.clone() }, vec![F::AppendLog])
        }

        // ── gates (non-blocking) ───────────────────────────────────────────────────────
        (S::Running { run, turn } | S::Streaming { run, turn, .. }, E::GateOpened { gate }) => go(
            S::AwaitingApproval { run: run.clone(), gate: gate.clone(), turn: *turn },
            vec![F::AppendLog, F::PersistGate { gate: gate.clone() }, F::ReleaseWorker],
        ),
        (S::AwaitingApproval { run, gate, turn }, E::GateResolved { gate: g }) if g == gate => go(
            S::Running { run: run.clone(), turn: *turn },
            vec![F::AppendLog, F::DeliverGateAnswer { gate: gate.clone() }, F::BuildProjection],
        ),

        // ── compaction ─────────────────────────────────────────────────────────────────
        (S::Running { run, turn }, E::ContextOverThreshold { tier }) => go(
            S::Compacting { run: run.clone(), turn: *turn, tier: *tier },
            vec![F::AppendLog, F::Compact { tier: *tier }],
        ),
        (S::Compacting { run, turn, .. }, E::CompactionDone) => {
            go(S::Running { run: run.clone(), turn: *turn }, vec![F::AppendLog, F::BuildProjection])
        }

        // ── abort (from any active state) ──────────────────────────────────────────────
        (S::Running { run, .. } | S::Streaming { run, .. } | S::Compacting { run, .. }, E::Abort { reason }) => go(
            S::Aborting { run: run.clone(), reason: *reason },
            vec![
                F::AppendLog,
                F::CancelProvider,
                F::CancelVerbs { deadline_ms: ABORT_VERB_DEADLINE_MS },
                F::RepairOrphans,
            ],
        ),
        // a suspended run holds no provider stream and no in-flight verb
        (S::AwaitingApproval { run, .. }, E::Abort { reason }) => {
            go(S::Aborting { run: run.clone(), reason: *reason }, vec![F::AppendLog, F::RepairOrphans])
        }
        (S::Aborting { .. }, E::Settled) => go(S::Idle, vec![F::AppendLog, F::FreeSession]),
        // late arrivals while aborting are dropped, never applied
        (
            S::Aborting { .. },
            E::Delta { .. } | E::TurnEnd { .. } | E::ProviderError { .. } | E::Abort { .. } | E::RequestSent { .. },
        ) => go(s.clone(), vec![F::Ignore]),

        // ── provider errors ────────────────────────────────────────────────────────────
        (S::Running { run, .. } | S::Streaming { run, .. }, E::ProviderError { retryable, attempt, max, message }) => {
            if *retryable && attempt < max {
                let idx = (*attempt as usize).saturating_sub(1).min(BACKOFF_MS.len() - 1);
                // a retry re-sends the request from Running
                let next = match s {
                    S::Streaming { run, turn, .. } => S::Running { run: run.clone(), turn: *turn },
                    other => other.clone(),
                };
                go(next, vec![F::AppendLog, F::Backoff { ms: BACKOFF_MS[idx] }, F::RepairOrphans])
            } else {
                let code = if *retryable { Code::RetriesExhausted } else { Code::ProviderUnavailable };
                go(
                    S::Failed {
                        run: run.clone(),
                        error: RunError {
                            code,
                            message: if message.is_empty() { code.hint().to_owned() } else { message.clone() },
                        },
                        recoverable: true,
                    },
                    vec![F::AppendLog, F::CancelProvider, F::RepairOrphans],
                )
            }
        }

        // ── recovery and release ───────────────────────────────────────────────────────
        (S::Failed { run, recoverable: true, .. }, E::Resume) => {
            go(S::Running { run: run.clone(), turn: 1 }, vec![F::AppendLog, F::RebuildProjection])
        }
        (S::Failed { recoverable: true, .. }, E::UserMessage { run }) => {
            go(S::Running { run: run.clone(), turn: 1 }, vec![F::AppendLog, F::RebuildProjection])
        }
        (S::Done { .. } | S::Failed { .. }, E::Release) => go(S::Idle, vec![F::FreeSession]),

        _ => Err(illegal(s, e)),
    }
}

/// What a persisted state becomes when the app starts (03 §10): an interrupted run is repaired
/// and parked as a recoverable failure; a suspended one is restored exactly.
#[must_use]
pub fn on_restart(s: &RunState) -> Transition {
    match s {
        RunState::Running { run, .. }
        | RunState::Streaming { run, .. }
        | RunState::Compacting { run, .. }
        | RunState::Aborting { run, .. } => Transition {
            next: RunState::Failed {
                run: run.clone(),
                error: RunError { code: Code::AppClosed, message: "app closed".into() },
                recoverable: true,
            },
            effects: vec![Effect::RepairOrphans, Effect::AppendLog],
        },
        other => Transition { next: other.clone(), effects: vec![] },
    }
}

// ── gates ─────────────────────────────────────────────────────────────────────────────────

/// What suspended the run (03 §12).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum GateKind {
    /// Manual-mode `ask`.
    Ask,
    /// Manual-mode storyboard approval.
    StoryboardReview,
    /// ACP `session/request_permission`.
    Permission,
    /// Deleting a space, exporting outside `exports/`, overwriting a committed patch.
    Destructive,
    /// A taste → template merge review (04 §6).
    Merge,
}

/// One option tile.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct GateOption {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub detail: Option<String>,
}

/// The user's answer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct GateAnswer {
    pub chosen: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub files: Vec<String>,
}

/// A persisted question. No timeout; survives restarts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Gate {
    pub id: GateId,
    pub run: RunId,
    pub kind: GateKind,
    pub question: String,
    pub options: Vec<GateOption>,
    /// The tool call that opened the gate, when one did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub call: Option<CallId>,
    pub created_seq: crate::ids::Seq,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub resolved: Option<GateAnswer>,
}

impl Gate {
    /// An answer must choose among the offered options (free text rides in `note`).
    #[must_use]
    pub fn accepts(&self, a: &GateAnswer) -> bool {
        !a.chosen.is_empty() && a.chosen.iter().all(|c| self.options.iter().any(|o| &o.id == c))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rid() -> RunId {
        RunId::parse("r1").unwrap()
    }

    #[test]
    fn happy_path() {
        let mut s = RunState::Idle;
        for e in [
            RunEvent::UserMessage { run: rid() },
            RunEvent::RequestSent { msg: MsgId::parse("m1").unwrap() },
            RunEvent::Delta { msg: MsgId::parse("m1").unwrap() },
            RunEvent::TurnEnd { stop: StopReason::ToolUse },
            RunEvent::RequestSent { msg: MsgId::parse("m2").unwrap() },
            RunEvent::TurnEnd { stop: StopReason::EndTurn },
            RunEvent::Release,
        ] {
            s = transition(&s, &e).unwrap().next;
        }
        assert_eq!(s, RunState::Idle);
    }

    #[test]
    fn delta_for_another_message_is_illegal() {
        let s = RunState::Streaming { run: rid(), turn: 1, msg: MsgId::parse("m1").unwrap() };
        assert!(transition(&s, &RunEvent::Delta { msg: MsgId::parse("m2").unwrap() }).is_err());
    }

    #[test]
    fn restart_parks_interrupted_runs() {
        let s = RunState::Streaming { run: rid(), turn: 3, msg: MsgId::parse("m").unwrap() };
        assert!(matches!(on_restart(&s).next, RunState::Failed { recoverable: true, .. }));
        let g = RunState::AwaitingApproval { run: rid(), gate: GateId::parse("g").unwrap(), turn: 2 };
        assert_eq!(on_restart(&g).next, g);
    }
}
