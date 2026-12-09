//! The event stream (03 §14): one typed stream per space, keyed by the canonical log's own
//! monotonic `seq`. `subscribe(after_seq)` replays the log after that seq and then follows it
//! live (the log is shared by every process of the space through `space.sqlite`, so following
//! is reading what was appended). A gap over [`SNAPSHOT_GAP`] sends one snapshot, then the tail.

use cue_contracts::doc::storyboard::parse_storyboard;
use cue_contracts::ids::{MsgId, Seq, SpaceId};
use cue_contracts::ipc::{ChatMessage, ChatRole, CueEvent, EventBody, SNAPSHOT_GAP, SpaceSnapshot};
use cue_contracts::log::{LogEvent, LogKind};
use cue_contracts::verbs::Verb;
use cue_harness::HarnessError;
use cue_harness::space::Space;

/// The UI event of one log event (`None` for log-only kinds: compaction, user text, …).
#[must_use]
pub fn to_event(space: &SpaceId, e: &LogEvent) -> Option<CueEvent> {
    let body = match &e.payload {
        LogKind::RunState { state } => EventBody::RunState { state: state.clone() },
        LogKind::AssistantDelta { msg, text } => EventBody::MsgDelta { msg: msg.clone(), text: text.clone() },
        LogKind::AssistantDone { msg, .. } => EventBody::MsgDone { msg: msg.clone() },
        LogKind::ToolUse { call, verb, args, .. } => {
            // the card opens with its verb; the args follow as one delta
            let _ = args;
            EventBody::ToolStart { call: call.clone(), verb: *verb }
        }
        LogKind::ToolResult { call, is_error, content, .. } => {
            let env = content.as_object();
            let get = |k: &str| env.and_then(|m| m.get(k));
            let summary = get("summary")
                .and_then(|s| s.as_str().map(str::to_owned))
                .or_else(|| get("error").and_then(|x| x.get("hint")).and_then(|h| h.as_str().map(|h| format!("error: {h}"))))
                .unwrap_or_else(|| if *is_error { "failed".into() } else { "done".into() });
            let frame = get("check")
                .and_then(|c| c.get("frame").or_else(|| c.get("check").and_then(|x| x.get("frame"))).or_else(|| c.get("frames").and_then(|f| f.get(0))))
                .and_then(|f| serde_json::from_value(f.clone()).ok());
            EventBody::ToolResult {
                call: call.clone(),
                ok: !is_error,
                summary,
                diff: get("diff").and_then(|d| d.as_str().map(str::to_owned)),
                frame,
                spill: get("spill").and_then(|s| serde_json::from_value(s.clone()).ok()),
            }
        }
        LogKind::GateOpen { gate } => EventBody::GateOpen { gate: gate.clone() },
        LogKind::GateResolved { gate, answer } => EventBody::GateResolved { gate: gate.clone(), answer: answer.clone() },
        LogKind::Findings { findings } => EventBody::CriticFindings { findings: findings.clone() },
        LogKind::Job { job, verb: Verb::Index, done: true } => EventBody::IndexReady { job: job.clone() },
        LogKind::Job { job, verb: Verb::Index, done: false } => EventBody::IndexProgress { job: job.clone(), stage: 0, pct: 0.0 },
        LogKind::Job { job, done, .. } => EventBody::RenderProgress { job: job.clone(), pct: if *done { 1.0 } else { 0.0 } },
        LogKind::Error { code, message } => EventBody::Error { code: code.as_str().to_owned(), message: message.clone() },
        _ => return None,
    };
    Some(CueEvent { seq: e.seq, space: space.clone(), run: e.run.clone(), body })
}

/// A consistent snapshot of a space as of its last seq.
pub fn snapshot(space: &Space) -> Result<SpaceSnapshot, HarnessError> {
    let log = space.db.events()?;
    let at_seq = log.last().map_or(Seq(0), |e| e.seq);
    let mut messages: Vec<ChatMessage> = Vec::new();
    let mut findings = Vec::new();
    for e in &log {
        match &e.payload {
            LogKind::UserMessage { text, .. } | LogKind::UserNote { text } => messages.push(ChatMessage {
                id: MsgId::parse(&format!("u{}", e.seq.0)).map_err(|x| HarnessError::Storage(x.to_string()))?,
                role: ChatRole::User,
                text: text.clone(),
                done: true,
            }),
            LogKind::AssistantDelta { msg, text } => match messages.iter_mut().rev().find(|m| &m.id == msg) {
                Some(m) => m.text.push_str(text),
                None => messages.push(ChatMessage { id: msg.clone(), role: ChatRole::Assistant, text: text.clone(), done: false }),
            },
            LogKind::AssistantDone { msg, .. } => {
                if let Some(m) = messages.iter_mut().rev().find(|m| &m.id == msg) {
                    m.done = true;
                }
            }
            LogKind::Findings { findings: f } => findings = f.clone(),
            _ => {}
        }
    }
    let keep = messages.len().saturating_sub(50);
    Ok(SpaceSnapshot {
        space: space.id()?,
        at_seq,
        name: space.toml.name.clone(),
        template: space.template()?,
        run: space.db.run_state()?,
        open_gates: space.db.open_gates()?,
        storyboard: space.read("storyboard.kdl")?.and_then(|s| parse_storyboard(&s).doc),
        indexing: vec![],
        open_findings: findings,
        messages: messages.split_off(keep),
        poster: None,
    })
}

/// A subscription: the replay, then whatever is appended after it.
#[derive(Debug)]
pub struct Subscription {
    space: SpaceId,
    last: Seq,
}

impl Subscription {
    /// Subscribe after `after_seq`: returns the subscription and the first batch (a snapshot
    /// and the tail when the gap is larger than [`SNAPSHOT_GAP`]).
    pub fn new(space: &Space, after_seq: Seq) -> Result<(Subscription, Vec<CueEvent>), HarnessError> {
        let id = space.id()?;
        let last = space.db.last_seq()?;
        let mut out = Vec::new();
        let from = if last.0.saturating_sub(after_seq.0) > SNAPSHOT_GAP {
            let snap = snapshot(space)?;
            let at = snap.at_seq;
            out.push(CueEvent { seq: at, space: id.clone(), run: snap.run.run().cloned(), body: EventBody::Snapshot { state: Box::new(snap) } });
            at
        } else {
            after_seq
        };
        let mut s = Subscription { space: id, last: from };
        out.extend(s.poll(space)?);
        Ok((s, out))
    }

    /// Everything appended since the last poll, in order.
    pub fn poll(&mut self, space: &Space) -> Result<Vec<CueEvent>, HarnessError> {
        let evs = space.db.events_after(self.last)?;
        if let Some(l) = evs.last() {
            self.last = l.seq;
        }
        Ok(evs.iter().filter_map(|e| to_event(&self.space, e)).collect())
    }

    #[must_use]
    pub fn last_seq(&self) -> Seq {
        self.last
    }
}
