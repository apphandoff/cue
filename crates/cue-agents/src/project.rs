//! The wire projection (03 §11) and two-tier compaction (03 §13).
//!
//! `project(log, prefix, policy, window)` is a pure function of the canonical log. Its order
//! keeps provider prompt caches hot: the byte-stable prefix (harness preamble, tools, style
//! body, beat header) with a cache breakpoint, then a Tier-2 summary when one exists (another
//! breakpoint), then the turns, which only ever append between compactions.
//!
//! Tier 1 prunes old tool-result bodies at a single cut point (outside the last `keep_turns`
//! turns and beyond the newest `keep_results` results), only when that saves at least
//! `min_saving` of the tail. Ids and pairing survive: only bodies become stubs that point at a
//! spill the caller writes. Tier 2 is a structured handoff written from the documents.

use std::collections::BTreeMap;

use cue_contracts::ids::{CallId, MsgId, Seq, SpaceId, SpillUri};
use cue_contracts::log::{HandoffSummary, LogEvent, LogKind, ProjectionPolicy, WireBlock, WireMessage, WireRole, pruned_stub};
use cue_contracts::run::{CompactionTier, StopReason};
use cue_contracts::verbs::Verb;
use serde_json::Value;
use sha2::{Digest, Sha256};

/// Characters per token for the window estimate.
const CPT: usize = 4;

/// A projection and what it needs done.
#[derive(Debug, Clone, PartialEq)]
pub struct Projection {
    pub messages: Vec<WireMessage>,
    pub tokens: usize,
    /// Tier 1 ran: these bodies were replaced by stubs; the caller writes each to its spill.
    pub pruned: Vec<(SpillUri, String)>,
    /// Still over the tier-2 threshold after tier 1: write a handoff and re-project.
    pub needs_tier2: bool,
}

#[must_use]
pub fn tokens(msgs: &[WireMessage]) -> usize {
    msgs.iter()
        .flat_map(|m| m.blocks.iter())
        .map(|b| match b {
            WireBlock::Text { text } => text.len(),
            WireBlock::ToolUse { name, input, .. } => name.len() + input.to_string().len(),
            WireBlock::ToolResult { content, .. } => content.len() + 16,
            WireBlock::Image { uri } => uri.as_str().len(),
        })
        .sum::<usize>()
        / CPT
}

fn push(out: &mut Vec<WireMessage>, role: WireRole, b: WireBlock) {
    match out.last_mut() {
        Some(m) if m.role == role && !m.cache_breakpoint => m.blocks.push(b),
        _ => out.push(WireMessage { role, blocks: vec![b], cache_breakpoint: false }),
    }
}

/// The text a tool result shows the model: the envelope as compact JSON.
fn result_text(content: &Value) -> String {
    serde_json::to_string(content).unwrap_or_default()
}

/// Render the turns of the log (after `from`) as provider-neutral messages.
fn turns(log: &[LogEvent], from: Seq) -> (Vec<WireMessage>, BTreeMap<CallId, Verb>) {
    let mut out: Vec<WireMessage> = Vec::new();
    let mut texts: BTreeMap<MsgId, String> = BTreeMap::new();
    let mut verbs = BTreeMap::new();
    for e in log.iter().filter(|e| e.seq > from) {
        match &e.payload {
            LogKind::UserMessage { text, .. } => push(&mut out, WireRole::User, WireBlock::Text { text: text.clone() }),
            LogKind::UserNote { text } => push(&mut out, WireRole::User, WireBlock::Text { text: format!("[note from the user] {text}") }),
            LogKind::AssistantDelta { msg, text } => texts.entry(msg.clone()).or_default().push_str(text),
            LogKind::AssistantDone { msg, stop } => {
                let mut t = texts.remove(msg).unwrap_or_default();
                if *stop == StopReason::Aborted {
                    t.push_str(" [aborted]");
                }
                if !t.trim().is_empty() {
                    push(&mut out, WireRole::Assistant, WireBlock::Text { text: t });
                }
            }
            LogKind::ToolUse { call, verb, args, .. } => {
                verbs.insert(call.clone(), *verb);
                push(&mut out, WireRole::Assistant, WireBlock::ToolUse { id: call.clone(), name: verb.as_str().to_owned(), input: args.clone() });
            }
            LogKind::ToolResult { call, is_error, content, .. } => {
                push(&mut out, WireRole::Tool, WireBlock::ToolResult { id: call.clone(), content: result_text(content), is_error: *is_error });
            }
            LogKind::ImageRef { frame } => push(&mut out, WireRole::User, WireBlock::Image { uri: frame.clone() }),
            LogKind::GateResolved { gate, answer } => push(
                &mut out,
                WireRole::User,
                WireBlock::Text { text: format!("gate.resolved {}", serde_json::json!({ "gate": gate.as_str(), "answer": answer })) },
            ),
            LogKind::Findings { findings } => push(
                &mut out,
                WireRole::User,
                WireBlock::Text { text: format!("critic.findings {}", serde_json::to_string(findings).unwrap_or_default()) },
            ),
            LogKind::Job { job, verb, done: true } => {
                push(&mut out, WireRole::User, WireBlock::Text { text: format!("{}.ready job={job}", if *verb == Verb::Index { "index" } else { verb.as_str() }) });
            }
            LogKind::Error { code, message } => push(&mut out, WireRole::User, WireBlock::Text { text: format!("error {} {message}", code.as_str()) }),
            _ => {}
        }
    }
    // a message still streaming when projected (never sent: the driver projects between turns)
    (out, verbs)
}

/// Indices of turn starts (a user message after a non-user one).
fn turn_starts(msgs: &[WireMessage]) -> Vec<usize> {
    let mut v = Vec::new();
    for (i, m) in msgs.iter().enumerate() {
        if m.role == WireRole::User && (i == 0 || msgs[i - 1].role != WireRole::User) {
            v.push(i);
        }
    }
    v
}

/// Project the log for one request.
#[must_use]
pub fn project(space: &SpaceId, log: &[LogEvent], prefix: &str, policy: &ProjectionPolicy, window_tokens: usize) -> Projection {
    let mut messages = vec![WireMessage { role: WireRole::System, blocks: vec![WireBlock::Text { text: prefix.to_owned() }], cache_breakpoint: true }];
    // the latest tier-2 handoff replaces everything up to its to_seq
    let mut from = Seq(0);
    if let Some((summary, to)) = log.iter().rev().find_map(|e| match &e.payload {
        LogKind::Compaction { tier: CompactionTier::Tier2, to_seq, summary, .. } => Some((summary.clone(), *to_seq)),
        _ => None,
    }) {
        messages.push(WireMessage { role: WireRole::User, blocks: vec![WireBlock::Text { text: summary }], cache_breakpoint: true });
        from = to;
    }
    let (mut tail, verbs) = turns(log, from);
    let head_tokens = tokens(&messages);
    let mut pruned = Vec::new();
    let total = head_tokens + tokens(&tail);
    if total as f64 > policy.tier1_at * window_tokens as f64 {
        let starts = turn_starts(&tail);
        let keep_from = starts.len().checked_sub(policy.keep_turns as usize).map_or(0, |i| starts[i]);
        // the newest `keep_results` results stay whole wherever they are
        let mut results: Vec<(usize, usize)> = Vec::new();
        for (i, m) in tail.iter().enumerate() {
            for (j, b) in m.blocks.iter().enumerate() {
                if matches!(b, WireBlock::ToolResult { .. }) {
                    results.push((i, j));
                }
            }
        }
        let protect = results.len().saturating_sub(policy.keep_results as usize);
        let mut cand = Vec::new();
        for &(i, j) in results.iter().take(protect) {
            if i < keep_from {
                cand.push((i, j));
            }
        }
        let tail_tokens = tokens(&tail);
        let mut saved = 0usize;
        let mut stubs = Vec::new();
        for &(i, j) in &cand {
            if let WireBlock::ToolResult { id, content, .. } = &tail[i].blocks[j] {
                let sha: String = Sha256::digest(content.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
                let Ok(uri) = SpillUri::parse(&format!("cue://space/{space}/spill/{sha}")) else { continue };
                let t = (content.len() / CPT) as u32;
                let stub = pruned_stub(verbs.get(id).copied().unwrap_or(Verb::Look), t, &uri);
                saved += (content.len().saturating_sub(stub.len())) / CPT;
                stubs.push((i, j, stub, uri, content.clone()));
            }
        }
        if tail_tokens > 0 && saved as f64 >= policy.min_saving * tail_tokens as f64 {
            for (i, j, stub, uri, body) in stubs {
                if let WireBlock::ToolResult { content, .. } = &mut tail[i].blocks[j] {
                    *content = stub;
                }
                pruned.push((uri, body));
            }
        }
    }
    messages.extend(tail);
    let tokens = tokens(&messages);
    let needs_tier2 = tokens as f64 > policy.tier2_at * window_tokens as f64;
    Projection { messages, tokens, pruned, needs_tier2 }
}

/// The tier-2 handoff text (03 §13): written from the documents, never from memory.
#[must_use]
pub fn handoff_text(h: &HandoffSummary) -> String {
    let mut s = String::from("Handoff (the documents are the memory).\n");
    s.push_str(&format!("goal: {}\nstoryboard: {}\n", h.goal, h.storyboard_status));
    for (b, d) in &h.decisions {
        s.push_str(&format!("decision {b}: {d}\n"));
    }
    for f in &h.open_findings {
        s.push_str(&format!("open finding {} {}: {} (fix: {})\n", f.code.as_str(), f.beat, f.reason, f.fix_hint));
    }
    for t in &h.taste_constraints {
        s.push_str(&format!("taste: {t}\n"));
    }
    for g in &h.pending_gates {
        s.push_str(&format!("pending gate {g}\n"));
    }
    for j in &h.jobs_in_flight {
        s.push_str(&format!("job in flight {j}\n"));
    }
    if !h.intent_note.is_empty() {
        s.push_str(&format!("intent: {}\n", h.intent_note));
    }
    s
}

/// The seq at which a tier-2 handoff keeps the last `n` turns verbatim.
#[must_use]
pub fn tier2_cut(log: &[LogEvent], n: u32) -> Seq {
    let users: Vec<Seq> = log.iter().filter(|e| matches!(e.payload, LogKind::UserMessage { .. })).map(|e| e.seq).collect();
    match users.len().checked_sub(n as usize) {
        Some(i) if i > 0 => Seq(users[i].0 - 1),
        _ => Seq(0),
    }
}

/// OpenAI chat-completions messages for a projection (the native loop's wire format).
#[must_use]
pub fn to_openai(msgs: &[WireMessage]) -> Value {
    let mut out = Vec::new();
    for m in msgs {
        match m.role {
            WireRole::System | WireRole::User => {
                let text: Vec<String> = m
                    .blocks
                    .iter()
                    .filter_map(|b| match b {
                        WireBlock::Text { text } => Some(text.clone()),
                        WireBlock::Image { uri } => Some(format!("[frame {uri}]")),
                        _ => None,
                    })
                    .collect();
                out.push(serde_json::json!({ "role": if m.role == WireRole::System { "system" } else { "user" }, "content": text.join("\n\n") }));
            }
            WireRole::Assistant => {
                let text: String = m.blocks.iter().filter_map(|b| if let WireBlock::Text { text } = b { Some(text.as_str()) } else { None }).collect();
                let calls: Vec<Value> = m
                    .blocks
                    .iter()
                    .filter_map(|b| match b {
                        WireBlock::ToolUse { id, name, input } => Some(serde_json::json!({
                            "id": id.as_str(), "type": "function",
                            "function": { "name": name, "arguments": input.to_string() }
                        })),
                        _ => None,
                    })
                    .collect();
                let mut msg = serde_json::json!({ "role": "assistant", "content": if text.is_empty() { Value::Null } else { Value::String(text) } });
                if !calls.is_empty()
                    && let Some(o) = msg.as_object_mut()
                {
                    o.insert("tool_calls".into(), Value::Array(calls));
                }
                out.push(msg);
            }
            WireRole::Tool => {
                for b in &m.blocks {
                    if let WireBlock::ToolResult { id, content, .. } = b {
                        out.push(serde_json::json!({ "role": "tool", "tool_call_id": id.as_str(), "content": content }));
                    }
                }
            }
        }
    }
    Value::Array(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use cue_contracts::log::{append, check_pairing};

    fn id(s: &str) -> CallId {
        CallId::parse(s).unwrap()
    }

    fn convo(n: usize, body: usize) -> Vec<LogEvent> {
        let mut log = Vec::new();
        for t in 0..n {
            append(&mut log, None, 0, LogKind::UserMessage { text: format!("turn {t}"), attachments: vec![] });
            let msg = MsgId::parse(&format!("m{t:03}")).unwrap();
            append(&mut log, None, 0, LogKind::AssistantDelta { msg: msg.clone(), text: "looking".into() });
            append(&mut log, None, 0, LogKind::AssistantDone { msg: msg.clone(), stop: StopReason::ToolUse });
            let c = id(&format!("c{t:03}"));
            append(&mut log, None, 0, LogKind::ToolUse { msg, call: c.clone(), verb: Verb::Look, args: serde_json::json!({"q":{"beats":"all"}}) });
            append(&mut log, None, 0, LogKind::ToolResult { call: c, is_error: false, content: Value::String("x".repeat(body)), aborted: false, applied: None });
        }
        log
    }

    #[test]
    fn prefix_is_stable_and_only_appends() {
        let sp = SpaceId::parse("s1").unwrap();
        let p = ProjectionPolicy::default();
        let a = project(&sp, &convo(3, 100), "PREFIX", &p, 100_000);
        let b = project(&sp, &convo(4, 100), "PREFIX", &p, 100_000);
        assert!(a.messages[0].cache_breakpoint);
        assert_eq!(&b.messages[..a.messages.len()], &a.messages[..], "between compactions the projection only appends");
        check_pairing(&b.messages).unwrap();
    }

    #[test]
    fn tier1_prunes_old_bodies_keeps_pairing() {
        let sp = SpaceId::parse("s1").unwrap();
        let p = ProjectionPolicy { keep_results: 2, ..ProjectionPolicy::default() };
        let log = convo(12, 4000);
        let full = project(&sp, &log, "P", &p, 1_000_000);
        assert!(full.pruned.is_empty());
        let small = project(&sp, &log, "P", &p, 12_000);
        assert_eq!(small.pruned.len(), 10, "all but the newest 2 results (also outside the last 2 turns)");
        assert!(small.tokens < full.tokens / 3);
        check_pairing(&small.messages).unwrap();
        let stubs = small.messages.iter().flat_map(|m| m.blocks.iter()).filter(|b| matches!(b, WireBlock::ToolResult { content, .. } if content.starts_with("[pruned · look"))).count();
        assert_eq!(stubs, 10);
    }

    #[test]
    fn tier2_summary_replaces_history() {
        let sp = SpaceId::parse("s1").unwrap();
        let mut log = convo(6, 100);
        let cut = tier2_cut(&log, 3);
        append(&mut log, None, 0, LogKind::Compaction { tier: CompactionTier::Tier2, from_seq: Seq(1), to_seq: cut, summary: "SUMMARY".into() });
        let pr = project(&sp, &log, "P", &ProjectionPolicy::default(), 100_000);
        assert_eq!(pr.messages[1].blocks, vec![WireBlock::Text { text: "SUMMARY".into() }]);
        let users = pr.messages.iter().filter(|m| m.role == WireRole::User).count();
        assert_eq!(users, 4, "summary + the last 3 turns");
        check_pairing(&pr.messages).unwrap();
        let oai = to_openai(&pr.messages);
        assert!(oai.as_array().unwrap().iter().any(|m| m["role"] == "tool"));
    }
}
