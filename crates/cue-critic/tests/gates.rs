//! The critic over a real compiled document (cue-doc's fixtures, the real library and fonts):
//! a seeded multi-defect cut must raise each defect exactly where it was planted, and the clean
//! cut must raise none of them. Gates 2 and 3 run their pure halves on real IR.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

#[path = "../../cue-doc/tests/common/mod.rs"]
mod common;

use common::*;
use cue_contracts::codes::Code;
use cue_contracts::critic::{CompareAnswer, GateNo, IdeaGrade, Relative};
use cue_contracts::doc::node::AnimProp;
use cue_contracts::doc::values::Drift;
use cue_contracts::ids::{BeatId, ContentHash, NodeId};
use cue_contracts::time::Ticks;
use cue_core::fonts::FontLibrary;
use cue_core::solver::Tracks;
use cue_critic::{Frame, FrameSource, Scene};
use cue_doc::compile::DocCompiler;
use cue_doc::ir::{Ir, IrEase, IrMotion, IrValue};
use cue_doc::resolve::Ctx;

/// A tracked face sitting in the upper middle of the source, a body band under it.
struct Subject;

impl Tracks for Subject {
    fn at(&self, anchor: &str, t: Ticks) -> Option<[f64; 2]> {
        self.rect(anchor, t).map(|r| [r[0] + r[2] / 2.0, r[1] + r[3] / 2.0])
    }
    fn rect(&self, anchor: &str, _t: Ticks) -> Option<[f64; 4]> {
        match anchor {
            "subject.face" => Some([0.36, 0.22, 0.28, 0.18]),
            "subject.body.b1" => Some([0.25, 0.45, 0.5, 0.4]),
            "subject.chest" => Some([0.35, 0.5, 0.3, 0.15]),
            _ => None,
        }
    }
    fn names(&self) -> Vec<String> {
        vec!["subject.face".into(), "subject.body.b1".into()]
    }
    fn fingerprint(&self) -> ContentHash {
        ContentHash::of(b"critic.test.subject")
    }
}

/// A render whose every pixel is the template's ink: no text can read against it.
struct InkWall;

impl FrameSource for InkWall {
    fn frame(&self, _t: Ticks) -> Option<Frame> {
        let (w, h) = (108u32, 192u32);
        Some(Frame { w, h, rgba: [0xF4, 0xF1, 0xEA, 0xFF].repeat((w * h) as usize) })
    }
}

const BODY: &str = r#"
beat "b05" {
    camera "b05.cam" rig="push" amount=0.03 curve="glide" drift="breath"
    text "b05.over" role="caption" slot="right on the face" anchor="subject.face" in="float" out="fade"
}
beat "b06" {
    camera "b06.cam" rig="push" amount=0.03 curve="glide" drift="breath"
    text "b06.top" role="caption" slot="up in the ui" anchor="frame.center" offset="+0.00,+0.46" in="float" out="fade"
}
beat "b07" {
    camera "b07.cam" rig="push" amount=0.03 curve="glide" drift="breath"
    text "b07.word" role="caption" slot="attention" anchor="frame.center" offset="+0.00,+0.33" in="float" out="fade"
}
beat "b11" {
    camera "b11.cam" rig="push" amount=0.03 curve="glide" drift="breath"
}
"#;

fn compile() -> (Ir, cue_doc::Library, Vec<cue_contracts::index::BeatRecord>) {
    let lib = library();
    let style = style("arthur");
    let records = records();
    let res = FileRes::new();
    let reg = registry(&[]);
    let ctx = Ctx { lib: &lib, style: &style, records: &records, res: &res, registry: &reg };
    let src = format!("{HEADER}\n{BODY}");
    let ir = DocCompiler::new().compile_src(&src, &ctx, 0).unwrap_or_else(|d| panic!("{d:?}")).ir;
    (ir, lib, records)
}

fn fonts() -> FontLibrary {
    FontLibrary::load(&root().join("library/fonts")).unwrap()
}

fn review(ir: &Ir, lib: &cue_doc::Library, records: &[cue_contracts::index::BeatRecord], frames: Option<&dyn FrameSource>) -> Vec<cue_contracts::critic::Finding> {
    let fonts = fonts();
    let s = Scene { ir, lib, fonts: &fonts, tracks: &Subject, records, frames, patches: &[], outcomes: &[] };
    cue_critic::analytic::review(&s)
}

fn has(f: &[cue_contracts::critic::Finding], code: Code, node: Option<&str>, beat: &str) -> bool {
    f.iter().any(|x| {
        x.code == code && x.beat.as_str() == beat && node.is_none_or(|n| x.node.as_ref().is_some_and(|y| y.as_str() == n))
    })
}

#[test]
fn a_seeded_multi_defect_cut_fails_exactly_where_it_was_seeded() {
    let (mut ir, lib, records) = compile();
    let clean = review(&ir, &lib, &records, None);
    for code in [Code::FSlop, Code::FDead, Code::FOffbeat, Code::FContrast] {
        assert!(!clean.iter().any(|f| f.code == code), "clean cut raised {code}: {clean:#?}");
    }
    assert!(!has(&clean, Code::FCollision, Some("b07.word"), "b07"), "{clean:#?}");

    // seed: a linear slide, a pop 5 frames late, a dead locked-off beat
    let fps = ir.fps;
    let b07 = ir.beats.iter().find(|b| b.id.as_str() == "b07").unwrap().clone();
    let rec = records.iter().find(|r| r.beat.as_str() == "b07").unwrap();
    let stress = rec.words.iter().find_map(|w| w.stress_at).unwrap();
    let stress_out = b07.span.start + (Ticks::from_secs_f64(stress) - b07.src.start);
    let late = stress_out + Ticks(fps.ticks_per_frame() * 5);
    for n in &mut ir.nodes {
        if n.id == NodeId::parse("b07.word").unwrap() {
            n.motions.push(IrMotion::Animate {
                prop: AnimProp::Position,
                from: None,
                to: IrValue::Rel { dx: 0.1, dy: 0.0 },
                ease: IrEase::ConstantSpeed,
                start: n.span.start,
                dur: Ticks::from_secs_f64(0.4),
            });
            if let Some(p) = n.enter.as_mut() {
                p.start = late;
            }
        }
    }
    for b in &mut ir.beats {
        if b.id.as_str() == "b11" {
            b.camera.authored = None;
            b.camera.drift = Drift::None { reason: "locked-off".into() };
        }
    }
    let f = review(&ir, &lib, &records, Some(&InkWall));
    assert!(f.iter().all(cue_contracts::critic::Finding::is_well_formed));
    assert!(has(&f, Code::FCollision, Some("b05.over"), "b05"), "text on the face: {f:#?}");
    assert!(has(&f, Code::FSafe, Some("b06.top"), "b06"), "text in the UI zone: {f:#?}");
    assert!(has(&f, Code::FSlop, Some("b07.word"), "b07"), "linear slide: {f:#?}");
    let off = f.iter().find(|x| x.code == Code::FOffbeat).expect("late pop");
    assert!(off.reason.contains("+5f") && off.fix_hint.contains("b07.word(2).stress"), "{off:?}");
    assert!(has(&f, Code::FDead, None, "b11"), "locked-off empty beat: {f:#?}");
    assert!(has(&f, Code::FContrast, Some("b07.word"), "b07"), "ink on ink: {f:#?}");
    assert!(!has(&f, Code::FDead, None, "b07"), "a breathing camera is never dead");
}

#[test]
fn eyes_review_the_hook_and_touched_beats_and_weak_answers_become_findings() {
    let (ir, _, _) = compile();
    let picked = cue_critic::eyes::select(&ir, &[], 7);
    let all: Vec<BeatId> = ir.beats.iter().map(|b| b.id.clone()).collect();
    // b11 has no visual node: raw, never reviewed; the hook's first three are
    assert!(!picked.iter().any(|b| b.as_str() == "b11"));
    assert_eq!(&picked[..3], &all[..3]);
    assert_eq!(picked, cue_critic::eyes::select(&ir, &[], 7), "seeded, reproducible");
    let touched = vec![BeatId::parse("b11").unwrap()];
    assert!(cue_critic::eyes::select(&ir, &touched, 7).contains(&touched[0]));

    let weak = CompareAnswer {
        alive: Relative::Weaker,
        craft: Relative::Equal,
        idea: IdeaGrade::Fine,
        matches_style: true,
        weakest_moment_s: 0.6,
        fix: "slam the word in with overshoot and punch the camera 3%".into(),
    };
    let f = cue_critic::eyes::verdict(&all[0], 10.0, &weak).unwrap();
    assert!(f.is_well_formed() && f.gate == GateNo::Eyes && f.code == Code::FWeak);
    assert_eq!(f.span, Some([10.6, 11.1]));
    let strong = CompareAnswer { alive: Relative::Stronger, idea: IdeaGrade::Inspired, ..weak };
    assert!(cue_critic::eyes::verdict(&all[0], 10.0, &strong).is_none());
}

#[test]
fn taste_reports_a_patch_the_ir_lost_and_an_orphan() {
    use cue_contracts::doc::taste::{Patch, PatchScope, PatchSet, PatchStatus, PatchTarget};
    use cue_contracts::ids::PatchId;
    use cue_doc::patch::PatchOutcome;
    let (ir, lib, records) = compile();
    let node = NodeId::parse("b07.word").unwrap();
    let patch = |id: &str, status, sets| Patch {
        id: PatchId::parse(id).unwrap(),
        commit: None,
        scope: PatchScope::Space,
        status,
        target: PatchTarget::Node { node: node.clone() },
        anchor_word: None,
        sets,
        why: None,
    };
    let kept = ir.node(&node).unwrap().scale;
    let patches = vec![
        patch("p0001", PatchStatus::Active, vec![PatchSet::Scale { value: kept }]),
        patch("p0002", PatchStatus::Active, vec![PatchSet::Rotation { deg: 7.0 }]),
        patch("p0003", PatchStatus::Orphaned, vec![]),
    ];
    let outcomes = vec![
        (patches[0].id.clone(), PatchOutcome::Applied { nodes: vec![node.clone()] }),
        (patches[1].id.clone(), PatchOutcome::Applied { nodes: vec![node.clone()] }),
        (patches[2].id.clone(), PatchOutcome::Skipped(PatchStatus::Orphaned)),
    ];
    let fonts = fonts();
    let s = Scene { ir: &ir, lib: &lib, fonts: &fonts, tracks: &Subject, records: &records, frames: None, patches: &patches, outcomes: &outcomes };
    let f = cue_critic::taste::review(&s);
    assert!(f.iter().all(cue_contracts::critic::Finding::is_well_formed));
    assert_eq!(f.iter().filter(|x| x.code == Code::FTasteOrphaned).count(), 1);
    let lost: Vec<_> = f.iter().filter(|x| x.code == Code::FTasteMissing).collect();
    assert_eq!(lost.len(), 1, "{f:#?}");
    assert!(lost[0].reason.contains("p0002"), "the kept scale holds, the rotation was lost");
}
