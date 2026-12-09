//! Compile-time analysis over the resolved IR: the dead-frame check (01 §4, `W_DEAD_HOLD`) and
//! the event bus (01 §11, `events.jsonl`).

use cue_contracts::codes::{Code, Diagnostic, Diagnostics};
use cue_contracts::doc::values::Drift;
use cue_contracts::ids::BeatId;
use cue_contracts::media::{BusEvent, BusKind};
use cue_contracts::time::Ticks;

use crate::ir::{IrBeat, IrKind, IrMotion, IrNode, IrTransition, Span};

/// Is this node alive for its whole visible span (continuous ambient motion)?
fn always_alive(n: &IrNode) -> bool {
    n.motions.iter().any(|m| matches!(m, IrMotion::Wiggle { .. } | IrMotion::Float { .. } | IrMotion::Track { .. }))
        || n.material.as_ref().is_some_and(|(_, m)| m.boil.as_ref().is_some_and(|b| b.strength > 0.0))
        || matches!(&n.kind, IrKind::Shape { vector, .. } if vector.boil.is_some_and(|b| b > 0.0))
        || matches!(&n.kind, IrKind::Matte { .. })
        || n.anchor.as_ref().is_some_and(|a| a.zone.is_none() && a.name.as_str().starts_with("subject"))
}

fn moving_windows(n: &IrNode, out: &mut Vec<Span>) {
    if always_alive(n) {
        out.push(n.span);
    }
    for p in [&n.enter, &n.exit].into_iter().flatten() {
        out.push(Span { start: p.start, end: p.start + p.dur });
    }
    for m in &n.motions {
        if let Some(s) = m.active() {
            out.push(s);
        }
    }
    for c in &n.children {
        moving_windows(c, out);
    }
}

/// Windows longer than `hold_max` where the camera and every visible node are motionless.
#[must_use]
pub fn dead_holds(beats: &[IrBeat], nodes: &[IrNode], transitions: &[IrTransition], hold_max: Ticks) -> Diagnostics {
    let mut diags = Diagnostics::default();
    for b in beats {
        if !matches!(b.camera.drift, Drift::None { .. }) {
            continue; // breathing camera: the frame is never dead
        }
        let mut moving: Vec<Span> = Vec::new();
        for n in nodes.iter().filter(|n| n.beat == b.id) {
            moving_windows(n, &mut moving);
        }
        for t in transitions.iter().filter(|t| t.from == b.id || t.to == b.id) {
            moving.push(Span { start: t.at - Ticks::from_ms(150.0), end: t.at + Ticks::from_ms(150.0) });
        }
        moving.sort_by_key(|s| s.start);
        // sweep for gaps inside the beat
        let mut cursor = b.span.start;
        let mut gaps = Vec::new();
        for s in &moving {
            if s.end <= cursor {
                continue;
            }
            if s.start > cursor {
                gaps.push(Span { start: cursor, end: s.start.min(b.span.end) });
            }
            cursor = cursor.max(s.end);
            if cursor >= b.span.end {
                break;
            }
        }
        if cursor < b.span.end {
            gaps.push(Span { start: cursor, end: b.span.end });
        }
        for g in gaps {
            if g.end - g.start > hold_max {
                diags.push(
                    Diagnostic::new(
                        Code::WDeadHold,
                        format!(
                            "{:.2}s with nothing moving ({:.2}–{:.2}s)",
                            (g.end - g.start).as_secs_f64(),
                            g.start.as_secs_f64(),
                            g.end.as_secs_f64()
                        ),
                    )
                    .at(b.id.to_string()),
                );
            }
        }
    }
    diags
}

fn push(out: &mut Vec<BusEvent>, t: Ticks, beat: &BeatId, node: Option<&IrNode>, kind: BusKind) {
    out.push(BusEvent { t, beat: beat.clone(), node: node.map(|n| n.id.clone()), kind });
}

fn node_events(n: &IrNode, out: &mut Vec<BusEvent>) {
    let caption = matches!(n.kind, IrKind::Text { .. });
    if let Some(p) = &n.enter {
        push(
            out,
            p.start + Ticks(p.dur.0 / 2),
            &n.beat,
            Some(n),
            if caption { BusKind::CaptionIn } else { BusKind::Hit },
        );
    } else if caption {
        push(out, n.span.start, &n.beat, Some(n), BusKind::CaptionIn);
    }
    if caption {
        push(out, n.span.end, &n.beat, Some(n), BusKind::CaptionOut);
    }
    if matches!(n.kind, IrKind::Instance { .. }) {
        push(out, n.span.start, &n.beat, Some(n), BusKind::StateChange);
    }
    for m in &n.motions {
        match m {
            IrMotion::Hinge { start, dur, .. } => push(out, *start + *dur, &n.beat, Some(n), BusKind::RigOpen),
            IrMotion::SnapToSocket { start, dur, .. } => push(out, *start + *dur, &n.beat, Some(n), BusKind::RigSnap),
            IrMotion::MaskFill { start, .. } => push(out, *start, &n.beat, Some(n), BusKind::RigFill),
            IrMotion::SplitWipe { start, .. } => push(out, *start, &n.beat, Some(n), BusKind::RigSplit),
            _ => {}
        }
    }
    for c in &n.children {
        node_events(c, out);
    }
}

/// The event bus for a compiled graph, sorted by time then beat then node (deterministic).
#[must_use]
pub fn events(beats: &[IrBeat], nodes: &[IrNode], transitions: &[IrTransition]) -> Vec<BusEvent> {
    let mut out = Vec::new();
    for b in beats {
        push(&mut out, b.span.start, &b.id, None, BusKind::SceneEnter);
        for (t, _) in &b.hits {
            push(&mut out, *t, &b.id, None, BusKind::Transient);
        }
    }
    for t in transitions {
        out.push(BusEvent { t: t.at, beat: t.to.clone(), node: Some(t.id.clone()), kind: BusKind::Transition });
    }
    for n in nodes {
        node_events(n, &mut out);
    }
    out.sort_by(|a, b| {
        a.t.cmp(&b.t)
            .then_with(|| a.beat.cmp(&b.beat))
            .then_with(|| {
                a.node.as_ref().map(|n| n.as_str().to_owned()).cmp(&b.node.as_ref().map(|n| n.as_str().to_owned()))
            })
            .then_with(|| format!("{:?}", a.kind).cmp(&format!("{:?}", b.kind)))
    });
    out
}
