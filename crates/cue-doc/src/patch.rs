//! Document edits: structural edits used by the verbs, taste-patch re-application (04 §6, gate 3
//! in 09 §4), and the KDL diff every verb returns (05 §1).

use cue_contracts::doc::node::{Node, NodeBody, SlotValue};
use cue_contracts::doc::scene::SceneDoc;
use cue_contracts::doc::taste::{Axis2, Patch, PatchScope, PatchSet, PatchStatus, PatchTarget, TasteLayer};
use cue_contracts::doc::values::Ease;
use cue_contracts::ids::{Anchor, BeatId, NodeId, PatchId};
use cue_contracts::time::TimeRef;

use crate::print::print_scene;

/// Why an edit failed.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum EditError {
    #[error("node {0} not found")]
    NotFound(String),
    #[error("beat {0} has no block")]
    NoBeat(String),
    #[error("node {0} already exists")]
    Exists(String),
}

fn find_mut<'a>(nodes: &'a mut [Node], id: &NodeId) -> Option<&'a mut Node> {
    for n in nodes {
        if &n.id == id {
            return Some(n);
        }
        if let Some(c) = find_mut(&mut n.children, id) {
            return Some(c);
        }
    }
    None
}

/// Mutable access to a node anywhere in the document.
pub fn node_mut<'a>(doc: &'a mut SceneDoc, id: &NodeId) -> Option<&'a mut Node> {
    for b in &mut doc.beats {
        if let Some(n) = find_mut(&mut b.nodes, id) {
            return Some(n);
        }
    }
    find_mut(&mut doc.floating, id)
}

/// Insert a node into its beat (the beat named by its id).
pub fn insert_node(doc: &mut SceneDoc, n: Node) -> Result<(), EditError> {
    if doc.nodes().any(|x| x.id == n.id) {
        return Err(EditError::Exists(n.id.to_string()));
    }
    let beat = n.id.beat();
    match doc.beats.iter_mut().find(|b| b.id == beat) {
        Some(b) => {
            b.nodes.push(n);
            Ok(())
        }
        None => Err(EditError::NoBeat(beat.to_string())),
    }
}

fn remove_from(nodes: &mut Vec<Node>, id: &NodeId) -> Option<Node> {
    if let Some(i) = nodes.iter().position(|n| &n.id == id) {
        return Some(nodes.remove(i));
    }
    for n in nodes.iter_mut() {
        if let Some(x) = remove_from(&mut n.children, id) {
            return Some(x);
        }
    }
    None
}

/// Remove a node (and its children).
pub fn remove_node(doc: &mut SceneDoc, id: &NodeId) -> Result<Node, EditError> {
    for b in &mut doc.beats {
        if let Some(n) = remove_from(&mut b.nodes, id) {
            return Ok(n);
        }
    }
    remove_from(&mut doc.floating, id).ok_or_else(|| EditError::NotFound(id.to_string()))
}

/// The unified KDL diff of a document change (what verbs return as `diff`).
#[must_use]
pub fn diff(before: &SceneDoc, after: &SceneDoc) -> String {
    text_diff(&print_scene(before), &print_scene(after))
}

/// The unified diff of two printed documents.
#[must_use]
pub fn text_diff(a: &str, b: &str) -> String {
    similar::TextDiff::from_lines(a, b).unified_diff().context_radius(1).header("scene.kdl", "scene.kdl").to_string()
}

/// What happened to one patch during re-application.
#[derive(Debug, Clone, PartialEq)]
pub enum PatchOutcome {
    Applied {
        nodes: Vec<NodeId>,
    },
    /// The target does not exist in this document: gate 3 reports it (`F_TASTE_MISSING`).
    TargetMissing,
    /// Orphaned patches wait for the user; dropped ones are history.
    Skipped(PatchStatus),
}

fn apply_set(n: &mut Node, s: &PatchSet) {
    match s {
        PatchSet::Position { axis, delta } => {
            let mut o = n.place.offset.unwrap_or([0.0, 0.0]);
            match axis {
                Axis2::X => o[0] += delta,
                Axis2::Y => o[1] += delta,
            }
            n.place.offset = Some(o);
        }
        PatchSet::Size { value } => n.place.size = Some(*value),
        PatchSet::Scale { value } => n.place.scale = Some(*value),
        PatchSet::Rotation { deg } => n.place.rotation = Some(*deg),
        PatchSet::At { time: TimeRef::Beat(t) } => n.timing.at = Some(t.clone()),
        PatchSet::Until { time: TimeRef::Beat(t) } => n.timing.until = Some(t.clone()),
        // absolute times never parse into a patch (E_PATCH_ABSOLUTE)
        PatchSet::At { .. } | PatchSet::Until { .. } => {}
        PatchSet::Look { name } => n.style.look = Some(name.clone()),
        PatchSet::In { name } => n.style.in_ = Some(name.clone()),
        PatchSet::Out { name } => n.style.out = Some(name.clone()),
        PatchSet::Curve { name } => {
            for m in &mut n.motion {
                use cue_contracts::doc::node::{MotionKind, RigVerb};
                let e = match &mut m.kind {
                    MotionKind::Animate { ease, .. } | MotionKind::FollowPath { ease, .. } => Some(ease),
                    MotionKind::Rig(
                        RigVerb::Hinge { ease, .. }
                        | RigVerb::SnapToSocket { ease, .. }
                        | RigVerb::MaskFill { ease, .. }
                        | RigVerb::SplitWipe { ease, .. },
                    ) => Some(ease),
                    _ => None,
                };
                if let Some(e) = e
                    && matches!(e, Ease::Curve { .. })
                {
                    *e = Ease::Curve { name: name.clone() };
                }
            }
            if let NodeBody::Camera(c) = &mut n.body {
                use cue_contracts::doc::node::Rig;
                if let Rig::Push { ease, .. }
                | Rig::Pull { ease, .. }
                | Rig::Truck { ease, .. }
                | Rig::Orbit { ease, .. } = &mut c.rig
                {
                    *ease = Ease::Curve { name: name.clone() };
                }
            }
        }
        PatchSet::Res { res } => {
            if let NodeBody::Plate { image, .. } | NodeBody::Prop { image, .. } = &mut n.body {
                *image = cue_contracts::doc::node::ImageRef::Res { res: res.clone() };
            }
        }
        PatchSet::Slot { name, text } => match &mut n.body {
            NodeBody::Text { slot, .. } => *slot = text.clone(),
            NodeBody::Component { slots, .. } => {
                slots.insert(name.clone(), SlotValue::One(text.clone()));
            }
            _ => {}
        },
        PatchSet::Anchor { anchor } => {
            if anchor == "frame" {
                n.place.anchor = None;
            } else if let Ok(a) = Anchor::parse(anchor) {
                n.place.anchor = Some(a);
            }
        }
        PatchSet::Dial { name, value } => {
            if let NodeBody::Component { dials, .. } = &mut n.body {
                dials.insert(name.clone(), *value);
            }
        }
    }
}

fn targets(doc: &SceneDoc, t: &PatchTarget) -> Vec<NodeId> {
    match t {
        PatchTarget::Node { node } => doc.nodes().filter(|n| &n.id == node).map(|n| n.id.clone()).collect(),
        PatchTarget::Role { role } => doc
            .nodes()
            .filter(|n| matches!(&n.body, NodeBody::Text { role: r, .. } if r == role))
            .map(|n| n.id.clone())
            .collect(),
        PatchTarget::Archetype { archetype } => {
            let beats: Vec<&BeatId> =
                doc.beats.iter().filter(|b| b.archetype.as_ref() == Some(archetype)).map(|b| &b.id).collect();
            doc.nodes().filter(|n| beats.contains(&&n.id.beat())).map(|n| n.id.clone()).collect()
        }
    }
}

/// Re-apply taste patches in commit order (04 §6 precedence: template layer before space layer;
/// within a layer, later commits win). Returns each patch's outcome for gate 3.
pub fn apply_patches(doc: &mut SceneDoc, layers: &[&TasteLayer]) -> Vec<(PatchId, PatchOutcome)> {
    let mut out = Vec::new();
    let mut ordered: Vec<&Patch> = layers.iter().flat_map(|l| l.patches.iter()).collect();
    // template scope first, then space scope; stable within each
    ordered.sort_by_key(|p| match p.scope {
        PatchScope::Template => 0,
        PatchScope::Space => 1,
    });
    for p in ordered {
        if p.status != PatchStatus::Active {
            out.push((p.id.clone(), PatchOutcome::Skipped(p.status)));
            continue;
        }
        let ids = targets(doc, &p.target);
        if ids.is_empty() {
            out.push((p.id.clone(), PatchOutcome::TargetMissing));
            continue;
        }
        for id in &ids {
            if let Some(n) = node_mut(doc, id) {
                for s in &p.sets {
                    apply_set(n, s);
                }
            }
        }
        out.push((p.id.clone(), PatchOutcome::Applied { nodes: ids }));
    }
    out
}
