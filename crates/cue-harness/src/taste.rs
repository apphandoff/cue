//! Taste layers (04 §6): `taste/pending.kdl`, `taste/layer.kdl`, `taste/layer.log` per space and
//! `~/.cue/taste/<template>.kdl` for graduated template-scope patches.
//!
//! Patches are relative and target stable ids, so the compiler re-applies them after every
//! regeneration (template layer < space layer < pending). When a re-index changes the beats
//! themselves, [`lineage`] maps old beats to new ones by their word ids (index word ids never
//! change) and [`TasteStore::retarget`] moves each patch after its anchor word.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use cue_contracts::doc::scene::parse_scene;
use cue_contracts::doc::taste::{Axis2, Patch, PatchScope, PatchSet, PatchStatus, PatchTarget, TasteLayer, parse_taste};
use cue_contracts::ids::{BeatId, CommitId, NodeId, PatchId, SpaceId, WordId};
use cue_contracts::index::BeatRecord;
use cue_contracts::time::TimeRef;
use cue_contracts::traits::{LineageKind, Retarget, TasteError, TasteStore};
use cue_doc::print::{beat_time, q};

use crate::space::write_atomic;

fn num(v: f64) -> String {
    let s = format!("{v:.4}");
    let s = s.trim_end_matches('0').trim_end_matches('.');
    if s.is_empty() || s == "-" { "0".into() } else { s.to_owned() }
}

fn set_line(s: &PatchSet) -> String {
    let tr = |t: &TimeRef| match t {
        TimeRef::Beat(b) => beat_time(b),
        TimeRef::Absolute { at } => format!("{}{}", at.value, serde_json::to_value(at.unit).ok().and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default()),
    };
    match s {
        PatchSet::Position { axis, delta } => {
            format!("position.{}={}", if *axis == Axis2::X { "x" } else { "y" }, q(&format!("{}{}", if *delta >= 0.0 { "+" } else { "" }, num(*delta))))
        }
        PatchSet::Size { value } => format!("size={}", q(&num(*value))),
        PatchSet::Scale { value } => format!("scale={}", q(&num(*value))),
        PatchSet::Rotation { deg } => format!("rotation={}", q(&num(*deg))),
        PatchSet::At { time } => format!("at={}", q(&tr(time))),
        PatchSet::Until { time } => format!("until={}", q(&tr(time))),
        PatchSet::Look { name } => format!("look={}", q(name.as_str())),
        PatchSet::In { name } => format!("in={}", q(name.as_str())),
        PatchSet::Out { name } => format!("out={}", q(name.as_str())),
        PatchSet::Curve { name } => format!("curve={}", q(name.as_str())),
        PatchSet::Res { res } => format!("res={}", q(res.as_ref())),
        PatchSet::Slot { name, text } => format!("slot.{name}={}", q(text)),
        PatchSet::Anchor { anchor } => format!("anchor={}", q(anchor)),
        PatchSet::Dial { name, value } => format!("dial.{name}={}", q(&num(*value))),
    }
}

/// Print a taste layer in `taste.kdl` syntax.
#[must_use]
pub fn print_taste(l: &TasteLayer) -> String {
    let mut out = String::new();
    for p in &l.patches {
        out.push_str(&format!("patch {}", q(p.id.as_str())));
        if let Some(c) = &p.commit {
            out.push_str(&format!(" commit={}", q(c.as_str())));
        }
        out.push_str(&format!(" scope={}", q(if p.scope == PatchScope::Space { "space" } else { "template" })));
        let st = match p.status {
            PatchStatus::Active => "active",
            PatchStatus::Orphaned => "orphaned",
            PatchStatus::Dropped => "dropped",
        };
        out.push_str(&format!(" status={} {{\n", q(st)));
        let t = match &p.target {
            PatchTarget::Node { node } => node.to_string(),
            PatchTarget::Role { role } => format!("role:{}", serde_json::to_value(role).ok().and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default()),
            PatchTarget::Archetype { archetype } => format!("archetype:{archetype}"),
        };
        out.push_str(&format!("    target {}\n", q(&t)));
        if let Some(w) = &p.anchor_word {
            out.push_str(&format!("    anchor word={}\n", q(w.as_str())));
        }
        for s in &p.sets {
            out.push_str(&format!("    set {}\n", set_line(s)));
        }
        if let Some(w) = &p.why {
            out.push_str(&format!("    why {}\n", q(w)));
        }
        out.push_str("}\n");
    }
    out
}

/// The plain-English sidebar line of a patch (04 §6 commit step 1).
#[must_use]
pub fn describe(p: &Patch) -> String {
    let what = match &p.target {
        PatchTarget::Node { node } => format!("{} in beat {}", node.role(), node.beat().as_str().trim_start_matches('b').trim_start_matches('0')),
        PatchTarget::Role { role } => format!("every {}", serde_json::to_value(role).ok().and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default()),
        PatchTarget::Archetype { archetype } => format!("every {archetype} beat"),
    };
    let acts: Vec<String> = p
        .sets
        .iter()
        .map(|s| match s {
            PatchSet::Position { axis: Axis2::Y, delta } => format!("moved {} {}", if *delta < 0.0 { "up" } else { "down" }, if delta.abs() <= 0.05 + 1e-9 { "a bit" } else { "a lot" }),
            PatchSet::Position { axis: Axis2::X, delta } => format!("moved {} {}", if *delta < 0.0 { "left" } else { "right" }, if delta.abs() <= 0.05 + 1e-9 { "a bit" } else { "a lot" }),
            PatchSet::Size { .. } | PatchSet::Scale { .. } => "resized".into(),
            PatchSet::Rotation { .. } => "turned".into(),
            PatchSet::At { .. } | PatchSet::Until { .. } => "retimed".into(),
            PatchSet::Look { name } | PatchSet::In { name } | PatchSet::Out { name } | PatchSet::Curve { name } => format!("switched to {name}"),
            PatchSet::Res { res } => format!("swapped in {res}"),
            PatchSet::Slot { name, text } => format!("changed {name} to \"{text}\""),
            PatchSet::Anchor { anchor } => format!("attached to {anchor}"),
            PatchSet::Dial { name, .. } => format!("turned {name}"),
        })
        .collect();
    let mut s = format!("{} {what}", acts.join(", "));
    if let Some(c) = s.get_mut(0..1) {
        c.make_ascii_uppercase();
    }
    s
}

/// Beat lineage between two indexes of the same media (04 §6, 02 §3 id rules): where each
/// old beat's words went.
#[must_use]
pub fn lineage(old: &[BeatRecord], new: &[BeatRecord]) -> Vec<(BeatId, LineageKind)> {
    let mut word_beat: HashMap<&WordId, &BeatId> = HashMap::new();
    for b in new {
        for w in &b.words {
            word_beat.insert(&w.id, &b.beat);
        }
    }
    let new_ids: HashMap<&BeatId, &BeatRecord> = new.iter().map(|b| (&b.beat, b)).collect();
    let mut out = Vec::new();
    for b in old {
        // where this beat's words went, and how many to each
        let mut m: BTreeMap<&BeatId, usize> = BTreeMap::new();
        for w in &b.words {
            if let Some(nb) = word_beat.get(&w.id) {
                *m.entry(*nb).or_default() += 1;
            }
        }
        let kind = match m.len() {
            // no words survive; a wordless beat (b-roll, a pause) survives by its id
            0 if b.words.is_empty() && new_ids.contains_key(&b.beat) => LineageKind::Kept,
            0 => LineageKind::Removed,
            1 => {
                let (nb, n) = m.iter().next().map(|(k, v)| (*k, *v)).unwrap_or((&b.beat, 0));
                if nb != &b.beat {
                    LineageKind::Merged { survivor: nb.clone() }
                } else {
                    let same_span = new_ids.get(nb).is_some_and(|x| (x.t.start - b.t.start).abs() < 1e-3 && (x.t.end - b.t.end).abs() < 1e-3);
                    if n == b.words.len() && same_span && new_ids.get(nb).is_some_and(|x| x.words.len() == n) {
                        LineageKind::Kept
                    } else {
                        LineageKind::Boundaries
                    }
                }
            }
            _ => LineageKind::Split { into: m.keys().map(|k| (*k).clone()).collect() },
        };
        out.push((b.beat.clone(), kind));
    }
    out
}

/// The current beat records of a space.
pub type RecordsFn = Box<dyn Fn(&SpaceId) -> Vec<BeatRecord> + Send + Sync>;

/// The file-backed taste store of every space under `spaces_root`.
pub struct FileTaste {
    pub spaces_root: PathBuf,
    /// The current beat records of a space (to follow anchor words through a split).
    pub records: RecordsFn,
    lock: Mutex<()>,
}

impl std::fmt::Debug for FileTaste {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FileTaste").field("spaces_root", &self.spaces_root).finish_non_exhaustive()
    }
}

fn st(e: impl std::fmt::Display) -> TasteError {
    TasteError::Storage(e.to_string())
}

/// Read a taste file (empty when it does not exist).
pub fn read_layer(p: &Path) -> Result<TasteLayer, TasteError> {
    match std::fs::read_to_string(p) {
        Ok(src) => {
            let r = parse_taste(&src);
            match r.doc {
                Some(l) if !r.diagnostics.has_errors() => Ok(l),
                _ => Err(TasteError::Invalid(format!(
                    "{}: {}",
                    p.display(),
                    r.diagnostics.errors().map(|d| d.message.clone()).collect::<Vec<_>>().join("; ")
                ))),
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(TasteLayer { patches: vec![] }),
        Err(e) => Err(st(format!("{}: {e}", p.display()))),
    }
}

impl FileTaste {
    pub fn new(spaces_root: PathBuf, records: RecordsFn) -> FileTaste {
        FileTaste { spaces_root, records, lock: Mutex::new(()) }
    }

    fn dir(&self, s: &SpaceId) -> PathBuf {
        self.spaces_root.join(s.as_str()).join("taste")
    }

    fn write(&self, p: &Path, l: &TasteLayer) -> Result<(), TasteError> {
        // never write a file the parser would refuse
        let src = print_taste(l);
        let back = parse_taste(&src);
        if back.diagnostics.has_errors() {
            return Err(TasteError::Invalid(back.diagnostics.errors().map(|d| d.message.clone()).collect::<Vec<_>>().join("; ")));
        }
        write_atomic(p, src.as_bytes()).map_err(st)
    }

    /// The next free patch id across pending and layer.
    pub fn next_patch_id(&self, s: &SpaceId) -> Result<PatchId, TasteError> {
        let n = [self.pending(s)?, self.layer(s)?]
            .iter()
            .flat_map(|l| l.patches.iter())
            .filter_map(|p| p.id.as_str().trim_start_matches('p').parse::<u32>().ok())
            .max()
            .unwrap_or(0);
        PatchId::parse(&format!("p{:03}", n + 1)).map_err(st)
    }

    fn scene_nodes(&self, s: &SpaceId) -> Vec<NodeId> {
        std::fs::read_to_string(self.spaces_root.join(s.as_str()).join("scene.kdl"))
            .ok()
            .and_then(|src| parse_scene(&src).doc)
            .map(|d| d.nodes().map(|n| n.id.clone()).collect())
            .unwrap_or_default()
    }
}

/// The node in `beat` with the same role (and index) as `node`, if the scene has one.
fn same_role(nodes: &[NodeId], node: &NodeId, beat: &BeatId) -> Option<NodeId> {
    let rest = node.as_str().split_once('.').map_or("", |(_, r)| r);
    let want = format!("{}.{rest}", beat.as_str());
    nodes.iter().find(|n| n.as_str() == want).cloned()
}

fn prop_key(s: &PatchSet) -> String {
    match s {
        PatchSet::Position { axis, .. } => format!("position.{axis:?}"),
        PatchSet::Slot { name, .. } => format!("slot.{name}"),
        PatchSet::Dial { name, .. } => format!("dial.{name}"),
        other => serde_json::to_value(other).ok().and_then(|v| v.get("prop").and_then(|p| p.as_str().map(str::to_owned))).unwrap_or_default(),
    }
}

impl TasteStore for FileTaste {
    fn pending(&self, space: &SpaceId) -> Result<TasteLayer, TasteError> {
        read_layer(&self.dir(space).join("pending.kdl"))
    }

    fn layer(&self, space: &SpaceId) -> Result<TasteLayer, TasteError> {
        read_layer(&self.dir(space).join("layer.kdl"))
    }

    fn add_pending(&self, space: &SpaceId, mut patch: Patch) -> Result<PatchId, TasteError> {
        let _g = self.lock.lock().map_err(st)?;
        if patch.commit.is_some() {
            return Err(TasteError::Committed(patch.id.to_string()));
        }
        if self.layer(space)?.patches.iter().any(|p| p.id == patch.id) {
            return Err(TasteError::Committed(patch.id.to_string()));
        }
        // capture the anchor word: the first word of the target's beat
        if patch.anchor_word.is_none()
            && let PatchTarget::Node { node } = &patch.target
        {
            let beat = node.beat();
            patch.anchor_word = (self.records)(space).iter().find(|r| r.beat == beat).and_then(|r| r.words.first().map(|w| w.id.clone()));
        }
        let mut pend = self.pending(space)?;
        let id = patch.id.clone();
        match pend.patches.iter_mut().find(|p| p.id == id) {
            Some(p) => *p = patch,
            None => pend.patches.push(patch),
        }
        self.write(&self.dir(space).join("pending.kdl"), &pend)?;
        Ok(id)
    }

    fn commit(&self, space: &SpaceId, whys: &BTreeMap<PatchId, String>) -> Result<(CommitId, Vec<String>), TasteError> {
        let _g = self.lock.lock().map_err(st)?;
        let pend = self.pending(space)?;
        if pend.patches.is_empty() {
            return Err(TasteError::NothingPending);
        }
        let mut layer = self.layer(space)?;
        let n = layer.patches.iter().filter_map(|p| p.commit.as_ref()).filter_map(|c| c.as_str().trim_start_matches('c').parse::<u32>().ok()).max().unwrap_or(0);
        let commit = CommitId::parse(&format!("c{:03}", n + 1)).map_err(st)?;
        let mut lines = Vec::new();
        let mut ids = Vec::new();
        for mut p in pend.patches {
            p.commit = Some(commit.clone());
            p.scope = PatchScope::Space;
            p.status = PatchStatus::Active;
            if let Some(w) = whys.get(&p.id) {
                p.why = Some(w.clone());
            }
            lines.push(describe(&p));
            ids.push(p.id.to_string());
            layer.patches.push(p);
        }
        self.write(&self.dir(space).join("layer.kdl"), &layer)?;
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
        let mut log = std::fs::read_to_string(self.dir(space).join("layer.log")).unwrap_or_default();
        log.push_str(&format!("{} {now} {} {}\n", commit.as_str(), ids.join(","), serde_json::to_string(&lines).map_err(st)?));
        write_atomic(&self.dir(space).join("layer.log"), log.as_bytes()).map_err(st)?;
        std::fs::remove_file(self.dir(space).join("pending.kdl")).map_err(st)?;
        Ok((commit, lines))
    }

    fn discard(&self, space: &SpaceId) -> Result<(), TasteError> {
        let _g = self.lock.lock().map_err(st)?;
        match std::fs::remove_file(self.dir(space).join("pending.kdl")) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Err(TasteError::NothingPending),
            Err(e) => Err(st(e)),
        }
    }

    fn retarget(&self, space: &SpaceId, lineage: &[(BeatId, LineageKind)]) -> Result<Vec<(PatchId, Retarget)>, TasteError> {
        let _g = self.lock.lock().map_err(st)?;
        let mut layer = self.layer(space)?;
        let records = (self.records)(space);
        let nodes = self.scene_nodes(space);
        let word_beat: HashMap<&WordId, &BeatId> = records.iter().flat_map(|r| r.words.iter().map(move |w| (&w.id, &r.beat))).collect();
        let nearest = |b: &BeatId| -> Option<BeatId> {
            let k: i64 = b.as_str().trim_start_matches('b').trim_end_matches(|c: char| c.is_ascii_alphabetic()).parse().ok()?;
            records
                .iter()
                .min_by_key(|r| (r.beat.as_str().trim_start_matches('b').trim_end_matches(|c: char| c.is_ascii_alphabetic()).parse::<i64>().unwrap_or(i64::MAX) - k).abs())
                .map(|r| r.beat.clone())
        };
        let mut out = Vec::new();
        for p in &mut layer.patches {
            if p.status != PatchStatus::Active || p.scope != PatchScope::Space {
                continue;
            }
            let PatchTarget::Node { node } = &p.target else { continue };
            let beat = node.beat();
            let Some((_, kind)) = lineage.iter().find(|(b, _)| *b == beat) else { continue };
            let dest = match kind {
                LineageKind::Kept | LineageKind::Boundaries => {
                    out.push((p.id.clone(), Retarget::Unchanged));
                    continue;
                }
                LineageKind::Split { into } => p
                    .anchor_word
                    .as_ref()
                    .and_then(|w| word_beat.get(w).map(|b| (*b).clone()))
                    .filter(|b| into.contains(b))
                    .or_else(|| into.first().cloned()),
                LineageKind::Merged { survivor } => Some(survivor.clone()),
                LineageKind::Removed => None,
            };
            let r = match dest {
                Some(d) if d == beat => Retarget::Unchanged,
                Some(d) => match same_role(&nodes, node, &d) {
                    Some(to) => {
                        p.target = PatchTarget::Node { node: to.clone() };
                        Retarget::Moved { to }
                    }
                    None => {
                        p.status = PatchStatus::Orphaned;
                        Retarget::Orphaned { suggestion: Some(d) }
                    }
                },
                None => {
                    p.status = PatchStatus::Orphaned;
                    let s = p.anchor_word.as_ref().and_then(|w| word_beat.get(w).map(|b| (*b).clone())).or_else(|| nearest(&beat));
                    Retarget::Orphaned { suggestion: s }
                }
            };
            out.push((p.id.clone(), r));
        }
        // two active patches on one property of one node: the later commit wins
        let mut last: HashMap<(String, String), PatchId> = HashMap::new();
        for p in &layer.patches {
            if p.status != PatchStatus::Active {
                continue;
            }
            let PatchTarget::Node { node } = &p.target else { continue };
            for s in &p.sets {
                let key = (node.to_string(), prop_key(s));
                if let Some(prev) = last.insert(key, p.id.clone())
                    && prev != p.id
                {
                    match out.iter_mut().find(|(id, _)| *id == prev) {
                        Some(e) => e.1 = Retarget::Overridden { by: p.id.clone() },
                        None => out.push((prev, Retarget::Overridden { by: p.id.clone() })),
                    }
                }
            }
        }
        self.write(&self.dir(space).join("layer.kdl"), &layer)?;
        Ok(out)
    }

    fn reattach(&self, space: &SpaceId, patch: &PatchId, beat: &BeatId) -> Result<(), TasteError> {
        let _g = self.lock.lock().map_err(st)?;
        let mut layer = self.layer(space)?;
        let nodes = self.scene_nodes(space);
        let p = layer.patches.iter_mut().find(|p| &p.id == patch).ok_or_else(|| TasteError::NotFound(patch.to_string()))?;
        let PatchTarget::Node { node } = &p.target else {
            return Err(TasteError::Invalid("template patches target roles, not beats".into()));
        };
        let to = same_role(&nodes, node, beat).ok_or_else(|| TasteError::Invalid(format!("{beat} has no {} node", node.role())))?;
        p.target = PatchTarget::Node { node: to };
        p.status = PatchStatus::Active;
        p.anchor_word = (self.records)(space).iter().find(|r| &r.beat == beat).and_then(|r| r.words.first().map(|w| w.id.clone()));
        self.write(&self.dir(space).join("layer.kdl"), &layer)
    }

    fn drop_patch(&self, space: &SpaceId, patch: &PatchId) -> Result<(), TasteError> {
        let _g = self.lock.lock().map_err(st)?;
        let mut layer = self.layer(space)?;
        let p = layer.patches.iter_mut().find(|p| &p.id == patch).ok_or_else(|| TasteError::NotFound(patch.to_string()))?;
        p.status = PatchStatus::Dropped;
        self.write(&self.dir(space).join("layer.kdl"), &layer)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fixtures_round_trip() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../contracts/fixtures/taste/valid");
        let mut n = 0;
        for e in std::fs::read_dir(dir).unwrap() {
            let src = std::fs::read_to_string(e.unwrap().path()).unwrap();
            let a = parse_taste(&src).doc.unwrap();
            let printed = print_taste(&a);
            let b = parse_taste(&printed);
            assert!(!b.diagnostics.has_errors(), "{printed}\n{:?}", b.diagnostics);
            assert_eq!(b.doc.unwrap(), a, "{printed}");
            n += 1;
        }
        assert!(n >= 1);
    }
}
