//! Gate 3 (09 §4): every committed taste patch re-applied and verified present in the compiled
//! IR. A patch whose target vanished is `F_TASTE_MISSING`; an orphaned one blocks done until the
//! user re-attaches or drops it (`F_TASTE_ORPHANED`).

use std::collections::BTreeMap;

use cue_contracts::codes::Code;
use cue_contracts::critic::{Finding, GateNo};
use cue_contracts::doc::taste::{PatchSet, PatchStatus, PatchTarget};
use cue_contracts::ids::{BeatId, NodeId, PatchId};
use cue_doc::patch::PatchOutcome;

use crate::{Scene, finding};

/// What a patch promises about a node, checkable in the IR (the last patch to set a value wins).
#[derive(Debug, Clone, PartialEq)]
enum Expect {
    Scale(f64),
    Rotation(f64),
    Size(f64),
    In(String),
    Out(String),
}

fn key(e: &Expect) -> &'static str {
    match e {
        Expect::Scale(_) => "scale",
        Expect::Rotation(_) => "rotation",
        Expect::Size(_) => "size",
        Expect::In(_) => "in",
        Expect::Out(_) => "out",
    }
}

/// Run gate 3.
#[must_use]
pub fn review(s: &Scene<'_>) -> Vec<Finding> {
    let ir = s.ir;
    let fallback = ir.beats.first().map(|b| b.id.clone());
    let beat_for = |target: &PatchTarget| -> Option<BeatId> {
        match target {
            PatchTarget::Node { node } => Some(node.beat()),
            _ => fallback.clone(),
        }
    };
    let mut out = Vec::new();
    let mut expect: BTreeMap<(NodeId, &'static str), (PatchId, Expect)> = BTreeMap::new();
    for (id, outcome) in s.outcomes {
        let Some(p) = s.patches.iter().find(|p| &p.id == id) else { continue };
        let Some(beat) = beat_for(&p.target) else { continue };
        match outcome {
            PatchOutcome::TargetMissing => out.push(finding(
                GateNo::Taste,
                Code::FTasteMissing,
                &beat,
                None,
                None,
                format!("taste patch {id} targets something no longer in the document"),
                format!("re-apply {id} to the beat's matching node"),
            )),
            PatchOutcome::Skipped(PatchStatus::Orphaned) => out.push(finding(
                GateNo::Taste,
                Code::FTasteOrphaned,
                &beat,
                None,
                None,
                format!("taste patch {id} is orphaned"),
                format!("the user re-attaches or drops {id}"),
            )),
            PatchOutcome::Skipped(_) => {}
            PatchOutcome::Applied { nodes } => {
                for n in nodes {
                    if ir.node(n).is_none() {
                        out.push(finding(
                            GateNo::Taste,
                            Code::FTasteMissing,
                            &n.beat(),
                            Some(n),
                            None,
                            format!("{n} carries taste patch {id} but is not in the compiled cut"),
                            format!("re-apply {id}; never undo it"),
                        ));
                        continue;
                    }
                    for set in &p.sets {
                        let e = match set {
                            PatchSet::Scale { value } => Expect::Scale(*value),
                            PatchSet::Rotation { deg } => Expect::Rotation(*deg),
                            PatchSet::Size { value } => Expect::Size(*value),
                            PatchSet::In { name } => Expect::In(name.as_str().to_owned()),
                            PatchSet::Out { name } => Expect::Out(name.as_str().to_owned()),
                            _ => continue,
                        };
                        expect.insert((n.clone(), key(&e)), (id.clone(), e));
                    }
                }
            }
        }
    }
    for ((node, _), (id, e)) in expect {
        let Some(n) = ir.node(&node) else { continue };
        let held = match &e {
            Expect::Scale(v) => (n.scale - v).abs() < 1e-9,
            Expect::Rotation(v) => (n.rotation - v).abs() < 1e-9,
            Expect::Size(v) => n.size.is_some_and(|s| (s - v).abs() < 1e-9),
            Expect::In(v) => n.enter.as_ref().is_some_and(|p| &p.name == v),
            Expect::Out(v) => n.exit.as_ref().is_some_and(|p| &p.name == v),
        };
        if !held {
            out.push(finding(
                GateNo::Taste,
                Code::FTasteMissing,
                &node.beat(),
                Some(&node),
                None,
                format!("{node} lost taste patch {id} ({} {e:?})", key(&e)),
                format!("re-apply {id}; treat it as a constraint"),
            ));
        }
    }
    out
}
