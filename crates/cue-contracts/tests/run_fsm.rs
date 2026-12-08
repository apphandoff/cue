//! P1 Run FSM property tests (03 §10, 11 §5): random event sequences never reach an illegal or
//! malformed state, the run id never changes inside a run, abort from any active state settles
//! to Idle, and orphan repair is idempotent on any log the harness can produce.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeMap;

use cue_contracts::ids::{CallId, GateId, MsgId, RunId};
use cue_contracts::log::{LogKind, TxRecord, append, orphan_repairs, verify_chain};
use cue_contracts::run::{
    AbortReason, CompactionTier, Effect, Outcome, RunEvent, RunState, StopReason, on_restart, transition,
};
use cue_contracts::verbs::Verb;
use proptest::prelude::*;

fn rid(n: u8) -> RunId {
    RunId::parse(&format!("r{n}")).unwrap()
}
fn mid(n: u8) -> MsgId {
    MsgId::parse(&format!("m{n}")).unwrap()
}
fn gid(n: u8) -> GateId {
    GateId::parse(&format!("g{n}")).unwrap()
}

fn event() -> impl Strategy<Value = RunEvent> {
    prop_oneof![
        (0u8..3).prop_map(|n| RunEvent::UserMessage { run: rid(n) }),
        (0u8..3).prop_map(|n| RunEvent::RequestSent { msg: mid(n) }),
        (0u8..3).prop_map(|n| RunEvent::Delta { msg: mid(n) }),
        prop_oneof![
            Just(StopReason::ToolUse),
            Just(StopReason::EndTurn),
            Just(StopReason::MaxTokens),
            Just(StopReason::Aborted)
        ]
        .prop_map(|stop| RunEvent::TurnEnd { stop }),
        (0u8..3).prop_map(|n| RunEvent::GateOpened { gate: gid(n) }),
        (0u8..3).prop_map(|n| RunEvent::GateResolved { gate: gid(n) }),
        prop_oneof![Just(CompactionTier::Tier1), Just(CompactionTier::Tier2)]
            .prop_map(|tier| RunEvent::ContextOverThreshold { tier }),
        Just(RunEvent::CompactionDone),
        prop_oneof![
            Just(AbortReason::User),
            Just(AbortReason::ProviderSwitch),
            Just(AbortReason::SpaceClosed),
            Just(AbortReason::Shutdown)
        ]
        .prop_map(|reason| RunEvent::Abort { reason }),
        Just(RunEvent::Settled),
        (any::<bool>(), 1u32..6, 1u32..5).prop_map(|(retryable, attempt, max)| RunEvent::ProviderError {
            retryable,
            attempt,
            max,
            message: "boom".into()
        }),
        Just(RunEvent::Resume),
        Just(RunEvent::Release),
        Just(RunEvent::Finished { outcome: Outcome::Completed { summary: "ok".into() } }),
    ]
}

/// Drive the FSM, returning every state visited (illegal events leave the state unchanged,
/// exactly as the harness treats them: a typed error, never a panic).
fn drive(events: &[RunEvent]) -> Vec<RunState> {
    let mut s = RunState::Idle;
    let mut seen = vec![s.clone()];
    for e in events {
        if let Ok(t) = transition(&s, e) {
            s = t.next;
            seen.push(s.clone());
        }
    }
    seen
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 4096, .. ProptestConfig::default() })]

    #[test]
    fn never_malformed_and_run_id_is_stable(events in prop::collection::vec(event(), 0..80)) {
        let mut s = RunState::Idle;
        let mut current: Option<RunId> = None;
        for e in &events {
            match transition(&s, e) {
                Ok(t) => {
                    prop_assert!(t.next.well_formed(), "malformed {:?} after {:?} from {:?}", t.next, e, s);
                    match (&current, t.next.run()) {
                        (Some(a), Some(b)) => {
                            // a run keeps its id until the slot frees; a resumed failure may be
                            // re-entered by a new user message carrying a new run id
                            let resumed = matches!(s, RunState::Failed { .. }) && matches!(e, RunEvent::UserMessage { .. });
                            prop_assert!(a == b || resumed, "run id changed {a} → {b} on {e:?}");
                        }
                        (None, Some(_)) => prop_assert!(matches!(s, RunState::Idle), "a run appeared outside Idle"),
                        _ => {}
                    }
                    current = t.next.run().cloned();
                    // effects are coherent with the target state
                    if t.effects.contains(&Effect::FreeSession) {
                        prop_assert_eq!(&t.next, &RunState::Idle);
                    }
                    if matches!(t.next, RunState::AwaitingApproval { .. }) && !matches!(s, RunState::AwaitingApproval { .. }) {
                        prop_assert!(t.effects.contains(&Effect::ReleaseWorker), "a gate must release its worker");
                    }
                    s = t.next;
                }
                Err(err) => {
                    prop_assert_eq!(&err.state, s.name());
                }
            }
        }
    }

    #[test]
    fn abort_from_any_reachable_active_state_settles(events in prop::collection::vec(event(), 0..60)) {
        for state in drive(&events) {
            let abort = RunEvent::Abort { reason: AbortReason::User };
            match transition(&state, &abort) {
                Ok(t) => {
                    prop_assert!(state.is_active() || matches!(state, RunState::Aborting { .. }), "abort accepted in {state:?}");
                    prop_assert!(matches!(t.next, RunState::Aborting { .. }), "abort lands in Aborting");
                    if state.is_active() {
                        prop_assert!(t.effects.contains(&Effect::RepairOrphans), "abort always repairs orphans");
                    }
                    let settled = transition(&t.next, &RunEvent::Settled).unwrap();
                    prop_assert_eq!(settled.next, RunState::Idle);
                }
                Err(_) => prop_assert!(!state.is_active(), "abort refused in active state {state:?}"),
            }
        }
    }

    #[test]
    fn restart_never_leaves_a_run_mid_flight(events in prop::collection::vec(event(), 0..60)) {
        for state in drive(&events) {
            let t = on_restart(&state);
            prop_assert!(!matches!(t.next, RunState::Running { .. } | RunState::Streaming { .. } | RunState::Compacting { .. } | RunState::Aborting { .. }), "restart left {:?} mid-flight", t.next);
            if matches!(state, RunState::AwaitingApproval { .. }) {
                prop_assert_eq!(&t.next, &state, "a suspended run is restored exactly");
            }
        }
    }

    #[test]
    fn orphan_repair_is_idempotent(
        ops in prop::collection::vec((0u8..4, 0u8..6, any::<bool>()), 0..40),
        applied in prop::collection::vec(any::<bool>(), 6),
    ) {
        // build a log: deltas, tool uses, some results, some message closes
        let mut log = Vec::new();
        let mut ts = 0;
        for (op, n, flag) in &ops {
            ts += 1;
            let call = CallId::parse(&format!("c{n}")).unwrap();
            let msg = mid(*n % 3);
            let payload = match op {
                0 => LogKind::AssistantDelta { msg, text: "…".into() },
                1 => LogKind::ToolUse { msg, call, verb: Verb::Place, args: serde_json::json!({}) },
                2 if *flag => LogKind::ToolResult { call, is_error: false, content: serde_json::json!({"ok": true}), aborted: false, applied: Some(true) },
                _ => LogKind::AssistantDone { msg, stop: StopReason::ToolUse },
            };
            append(&mut log, None, ts, payload);
        }
        let mut tx = BTreeMap::new();
        for (i, a) in applied.iter().enumerate() {
            tx.insert(CallId::parse(&format!("c{i}")).unwrap(), TxRecord { applied: *a, diff: a.then(|| "+ node".to_owned()) });
        }
        for fix in orphan_repairs(&log, &tx) {
            ts += 1;
            append(&mut log, None, ts, fix);
        }
        prop_assert!(orphan_repairs(&log, &tx).is_empty(), "repair must be idempotent");
        prop_assert!(verify_chain(&log).is_ok());
        // every tool_use now has a result
        let uses: Vec<&CallId> = log.iter().filter_map(|e| match &e.payload { LogKind::ToolUse { call, .. } => Some(call), _ => None }).collect();
        for u in uses {
            prop_assert!(log.iter().any(|e| matches!(&e.payload, LogKind::ToolResult { call, .. } if call == u)), "tool_use {u} has no result");
        }
    }
}

/// Exhaustive check of the legal table on hand-built states: every (state, event) pair either
/// is legal with a well-formed target or is rejected with a typed error naming the state.
#[test]
fn table_is_total() {
    let states = vec![
        RunState::Idle,
        RunState::Running { run: rid(0), turn: 1 },
        RunState::Streaming { run: rid(0), turn: 2, msg: mid(0) },
        RunState::AwaitingApproval { run: rid(0), gate: gid(0), turn: 2 },
        RunState::Aborting { run: rid(0), reason: AbortReason::User },
        RunState::Compacting { run: rid(0), turn: 3, tier: CompactionTier::Tier1 },
        RunState::Failed {
            run: rid(0),
            error: cue_contracts::run::RunError {
                code: cue_contracts::codes::Code::RetriesExhausted,
                message: "x".into(),
            },
            recoverable: true,
        },
        RunState::Done { run: rid(0), outcome: Outcome::Completed { summary: "x".into() } },
    ];
    let events = vec![
        RunEvent::UserMessage { run: rid(1) },
        RunEvent::RequestSent { msg: mid(0) },
        RunEvent::Delta { msg: mid(0) },
        RunEvent::TurnEnd { stop: StopReason::ToolUse },
        RunEvent::TurnEnd { stop: StopReason::EndTurn },
        RunEvent::GateOpened { gate: gid(0) },
        RunEvent::GateResolved { gate: gid(0) },
        RunEvent::ContextOverThreshold { tier: CompactionTier::Tier2 },
        RunEvent::CompactionDone,
        RunEvent::Abort { reason: AbortReason::User },
        RunEvent::Settled,
        RunEvent::ProviderError { retryable: true, attempt: 1, max: 4, message: String::new() },
        RunEvent::ProviderError { retryable: true, attempt: 4, max: 4, message: String::new() },
        RunEvent::Resume,
        RunEvent::Release,
    ];
    let mut legal = 0;
    for s in &states {
        for e in &events {
            match transition(s, e) {
                Ok(t) => {
                    legal += 1;
                    assert!(t.next.well_formed(), "{s:?} + {e:?} → {:?}", t.next);
                }
                Err(err) => assert_eq!(err.state, s.name()),
            }
        }
    }
    // the table is neither empty nor permissive
    assert!(legal > 20 && legal < states.len() * events.len() / 2, "{legal} legal pairs");
}
