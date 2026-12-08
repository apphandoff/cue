//! cue-doc compile tests: resolution errors with codes and alternatives, determinism,
//! incremental invalidation, dead holds, components, presets, the printer round trip and
//! taste-patch re-application.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

mod common;

use std::collections::BTreeSet;

use common::*;
use cue_contracts::codes::Code;
use cue_contracts::doc::scene::parse_scene;
use cue_contracts::doc::taste::parse_taste;
use cue_contracts::ids::NodeId;
use cue_contracts::media::BusKind;
use cue_doc::compile::DocCompiler;
use cue_doc::ir::{IrKind, IrMotion};
use cue_doc::patch::{PatchOutcome, apply_patches, diff};
use cue_doc::print::print_scene;
use cue_doc::resolve::{Ctx, Registry};

struct World {
    lib: cue_doc::Library,
    style: cue_contracts::cfg::style::StyleCue,
    records: Vec<cue_contracts::index::BeatRecord>,
    res: FileRes,
    reg: Registry,
}

impl World {
    fn arthur() -> Self {
        Self {
            lib: library(),
            style: style("arthur"),
            records: records(),
            res: FileRes::new(),
            reg: registry(&["illustration-arthur", "step-sequence", "mind-open"]),
        }
    }
    fn ctx(&self) -> Ctx<'_> {
        Ctx { lib: &self.lib, style: &self.style, records: &self.records, res: &self.res, registry: &self.reg }
    }
}

fn codes(src: &str, w: &World) -> BTreeSet<Code> {
    match DocCompiler::new().compile_src(src, &w.ctx(), 0) {
        Ok(c) => c.warnings.0.iter().map(|d| d.code).collect(),
        Err(d) => d.errors().map(|d| d.code).collect(),
    }
}

fn scene(body: &str) -> String {
    format!("{HEADER}\n{body}")
}

#[test]
fn arthur_golden_compiles_deterministically() {
    let w = World::arthur();
    let src = fixture("scene/valid/arthur-b07.kdl");
    let a = DocCompiler::new().compile_src(&src, &w.ctx(), 0).unwrap_or_else(|d| panic!("{d:?}"));
    let b = DocCompiler::new().compile_src(&src, &w.ctx(), 0).unwrap();
    assert_eq!(a.ir.graph_hash, b.ir.graph_hash, "the same inputs give the same graph");
    let kw = a.ir.node(&NodeId::parse("b07.keyword").unwrap()).unwrap();
    assert!((kw.z - (-0.05)).abs() < 1e-12, "text behind the person sits at subject − 0.05");
    assert_eq!(kw.offset, [0.0, 0.06]);
    assert!(matches!(&kw.kind, IrKind::Text { font, .. } if font.family == "Instrument Serif" && font.italic));
    assert_eq!(kw.enter.as_ref().map(|p| p.name.as_str()), Some("rack-focus"));
    assert_eq!(a.ir.transitions.len(), 1);
    assert_eq!(a.ir.beats.len(), 4, "every index beat in the cut gets a camera");
    assert!(a.ir.events.iter().any(|e| e.kind == BusKind::Transition));
    assert!(a.ir.events.windows(2).all(|p| p[0].t <= p[1].t), "the bus is time-ordered");
    // the cut is frame-aligned
    for b in &a.ir.beats {
        assert_eq!((b.span.end.0 - b.span.start.0) % a.ir.fps.ticks_per_frame(), 0);
    }
}

#[test]
fn resolution_errors_have_codes_and_alternatives() {
    let w = World::arthur();
    let cases: &[(&str, Code)] = &[
        ("beat \"b07\" {\n    text \"b07.k\" role=\"handwriting\" slot=\"x\" zone=\"best\"\n}\n", Code::RoleMissing),
        (
            "beat \"b07\" {\n    text \"b07.k\" role=\"caption\" slot=\"x\" zone=\"best\" tint=\"gold\"\n}\n",
            Code::TokenMissing,
        ),
        (
            "beat \"b07\" {\n    part \"b07.p\" set=\"@res:parts/calm-head\" name=\"lid\" material=\"riso-blue\" z=\"subject\"\n}\n",
            Code::MaterialMissing,
        ),
        ("beat \"b07\" {\n    camera \"b07.cam\" rig=\"push\" curve=\"molten\"\n}\n", Code::CurveMissing),
        (
            "beat \"b07\" {\n    text \"b07.k\" role=\"caption\" slot=\"x\" anchor=\"subject.knee\"\n}\n",
            Code::UnresolvedAnchor,
        ),
        (
            "beat \"b07\" {\n    text \"b07.k\" role=\"caption\" slot=\"x\" zone=\"bottom-left\"\n}\n",
            Code::UnresolvedAnchor,
        ),
        (
            "beat \"b07\" {\n    plate \"b07.bg\" res=\"@res:paintings/nowhere\" z=\"far\" light=\"gallery-cone\"\n}\n",
            Code::ResMissing,
        ),
        (
            "beat \"b07\" {\n    part \"b07.p\" set=\"@res:parts/calm-head\" name=\"jaw\" material=\"chalk-ink\" z=\"subject\"\n}\n",
            Code::PartMissing,
        ),
        (
            "beat \"b07\" {\n    part \"b07.p\" set=\"@res:parts/calm-head\" name=\"lid\" material=\"chalk-ink\" z=\"subject\" {\n        hinge pivot=\"lid.elbow\" angle=-30\n    }\n}\n",
            Code::PivotMissing,
        ),
        ("beat \"b07\" {\n    component \"b07.c\" use=\"orbit-ring\" anchor=\"zone:best\"\n}\n", Code::NotEnabled),
        ("beat \"b42\" {\n    text \"b42.k\" role=\"caption\" slot=\"x\" zone=\"best\"\n}\n", Code::BeatMissing),
        (
            "beat \"b07\" {\n    text \"b07.k\" role=\"caption\" slot=\"x\" zone=\"best\" at=\"b07.word(9)\"\n}\n",
            Code::TimeExpr,
        ),
        (
            "beat \"b07\" {\n    text \"b07.k\" role=\"caption\" slot=\"x\" zone=\"best\" in=\"slam\"\n}\n",
            Code::BadValue,
        ),
        (
            "beat \"b07\" {\n    plate \"b07.bg\" res=\"@res:paintings/wanderer\" z=\"far\" light=\"neon-sign\"\n}\n",
            Code::BadValue,
        ),
    ];
    for (body, want) in cases {
        let got = codes(&scene(body), &w);
        assert_eq!(got, BTreeSet::from([*want]), "{body}");
    }
    // alternatives point at what does exist
    let err = DocCompiler::new()
        .compile_src(
            &scene("beat \"b07\" {\n    text \"b07.k\" role=\"caption\" slot=\"x\" anchor=\"subject.knee\"\n}\n"),
            &w.ctx(),
            0,
        )
        .unwrap_err();
    let d = err.errors().next().unwrap();
    assert!(
        d.alternatives.iter().any(|a| a == "subject.chest") && d.alternatives.iter().any(|a| a == "zone:best"),
        "{d:?}"
    );
}

#[test]
fn unstable_matte_refuses_behind() {
    let mut w = World::arthur();
    w.records[2].matte_unstable = vec![cue_contracts::index::SecSpan { start: 13.0, end: 13.4 }];
    let got = codes(
        &scene(
            "beat \"b07\" {\n    text \"b07.k\" role=\"caption\" slot=\"x\" anchor=\"subject.chest\" side=\"behind\"\n}\n",
        ),
        &w,
    );
    assert_eq!(got, BTreeSet::from([Code::MatteUnstable]));
    let ok = codes(
        &scene(
            "beat \"b07\" {\n    text \"b07.k\" role=\"caption\" slot=\"x\" anchor=\"subject.chest\" side=\"front\"\n}\n",
        ),
        &w,
    );
    assert!(ok.iter().all(|c| c.kind() == cue_contracts::codes::CodeKind::Warning));
}

#[test]
fn incremental_recompile_touches_one_node_and_its_frames() {
    let w = World::arthur();
    let src = fixture("scene/valid/arthur-b07.kdl");
    let mut c = DocCompiler::new();
    let first = c.compile_src(&src, &w.ctx(), 0).unwrap();
    assert_eq!(first.reused, 0);
    let edited = src.replace("size=0.62", "size=0.58");
    let second = c.compile_src(&edited, &w.ctx(), 0).unwrap();
    assert_eq!(second.rebuilt, 1, "only b07.keyword is re-resolved");
    assert_eq!(second.reused, first.rebuilt - 1);
    let b07 = second.ir.beats.iter().find(|b| b.id.as_str() == "b07").unwrap();
    let tpf = second.ir.fps.ticks_per_frame();
    let (s, e) = (b07.span.start.0 / tpf, (b07.span.end.0 + tpf - 1) / tpf);
    assert_eq!(second.invalidated.len(), 1);
    assert!(
        second.invalidated[0].start >= s && second.invalidated[0].end <= e,
        "{:?} within {s}..{e}",
        second.invalidated
    );
    assert_ne!(first.ir.graph_hash, second.ir.graph_hash);
    // unchanged nodes keep their content hash (the tile cache key)
    let bg = |ir: &cue_doc::Ir| ir.node(&NodeId::parse("b07.bg").unwrap()).unwrap().hash.clone();
    assert_eq!(bg(&first.ir), bg(&second.ir));
    // a context change (new resource epoch) recompiles everything
    let third = c.compile_src(&edited, &w.ctx(), 1).unwrap();
    assert_eq!(third.reused, 0);
}

#[test]
fn frozen_camera_with_static_content_warns_dead_hold() {
    let w = World::arthur();
    let frozen = "beat \"b07\" {\n    camera \"b07.cam\" rig=\"push\" amount=0 drift=\"none\" reason=\"locked-off reveal\"\n    plate \"b07.bg\" res=\"@res:paintings/wanderer\" z=\"far\" light=\"gallery-cone\"\n}\n";
    let c = DocCompiler::new().compile_src(&scene(frozen), &w.ctx(), 0).unwrap();
    assert!(
        c.warnings.0.iter().any(|d| d.code == Code::WDeadHold && d.at.as_deref() == Some("b07")),
        "{:?}",
        c.warnings
    );
    let alive = frozen.replace(
        "light=\"gallery-cone\"\n",
        "light=\"gallery-cone\" {\n        wiggle prop=\"position\" freq=0.3 amp=0.004\n    }\n",
    );
    let c = DocCompiler::new().compile_src(&scene(&alive), &w.ctx(), 0).unwrap();
    assert!(!c.warnings.0.iter().any(|d| d.code == Code::WDeadHold), "{:?}", c.warnings);
}

#[test]
fn components_instantiate_with_slots_dials_and_stagger() {
    let w = World::arthur();
    let body = "beat \"b05\" {\n    component \"b05.steps\" use=\"step-sequence\" anchor=\"subject.chest\" {\n        slots {\n            items \"scroll\" \"stop\" \"look\"\n        }\n        dials size=2.0\n    }\n}\n";
    let c = DocCompiler::new().compile_src(&scene(body), &w.ctx(), 0).unwrap_or_else(|d| panic!("{d:?}"));
    let inst = c.ir.node(&NodeId::parse("b05.steps").unwrap()).unwrap();
    assert!(matches!(inst.kind, IrKind::Instance { ref component, .. } if component == "step-sequence"));
    let ids: Vec<String> = inst.children.iter().map(|n| n.id.to_string()).collect();
    assert_eq!(ids, ["b05.steps-big", "b05.steps-line.1", "b05.steps-line.2", "b05.steps-line.3"]);
    let texts: Vec<String> = inst
        .children
        .iter()
        .filter_map(|n| match &n.kind {
            IrKind::Text { text, .. } => Some(text.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(&texts[1..], ["scroll", "stop", "look"]);
    // stagger: each line starts later than the previous
    let starts: Vec<i64> = inst.children[1..].iter().map(|n| n.span.start.0).collect();
    assert!(starts.windows(2).all(|p| p[0] < p[1]), "{starts:?}");
    // dial clamped with a warning
    assert!(c.warnings.0.iter().any(|d| d.code == Code::WDialClamped));
    // missing required slot
    let missing = "beat \"b05\" {\n    component \"b05.steps\" use=\"step-sequence\" anchor=\"subject.chest\"\n}\n";
    assert_eq!(codes(&scene(missing), &w), BTreeSet::from([Code::MissingField]));
}

#[test]
fn rigged_parts_resolve_pivots_and_emit_rig_events() {
    let w = World::arthur();
    let body = "beat \"b11\" archetype=\"illustration\" {\n    part \"b11.lid\" set=\"@res:parts/calm-head\" name=\"lid\" material=\"chalk-ink\" z=\"subject+0.01\" {\n        hinge pivot=\"lid.hinge\" angle=-38 curve=\"smart-overshoot\" at=\"b11.word(1).stress\"\n    }\n    part \"b11.brain\" set=\"@res:parts/calm-head\" name=\"brain\" material=\"chalk-ink\" z=\"subject\" {\n        float amp=0.015 freq=0.45\n    }\n}\n";
    let c = DocCompiler::new().compile_src(&scene(body), &w.ctx(), 0).unwrap_or_else(|d| panic!("{d:?}"));
    let lid = c.ir.node(&NodeId::parse("b11.lid").unwrap()).unwrap();
    assert!(matches!(lid.motions[0], IrMotion::Hinge { pivot, .. } if (pivot[0] - 0.18).abs() < 1e-12));
    assert!(c.ir.events.iter().any(|e| e.kind == BusKind::RigOpen && e.node.as_ref() == Some(&lid.id)));
    let brain = c.ir.node(&NodeId::parse("b11.brain").unwrap()).unwrap();
    let again = DocCompiler::new().compile_src(&scene(body), &w.ctx(), 0).unwrap();
    let brain2 = again.ir.node(&brain.id).unwrap();
    let (IrMotion::Float { seed: s1, .. }, IrMotion::Float { seed: s2, .. }) = (&brain.motions[0], &brain2.motions[0])
    else {
        panic!()
    };
    assert_eq!(s1, s2, "seeds come from hash(node_id, param)");
}

#[test]
fn printer_round_trips_every_valid_scene() {
    let dir = root().join("contracts/fixtures/scene/valid");
    for e in std::fs::read_dir(dir).unwrap().flatten() {
        let src = std::fs::read_to_string(e.path()).unwrap();
        let a = parse_scene(&src).doc.unwrap();
        let printed = print_scene(&a);
        let b = parse_scene(&printed);
        assert!(b.ok(), "{}:\n{printed}\n{:?}", e.path().display(), b.diagnostics);
        let mut b = b.doc.unwrap();
        let mut a2 = a.clone();
        for d in [&mut a2, &mut b] {
            for bt in &mut d.beats {
                for n in &mut bt.nodes {
                    zero(n);
                }
            }
            for n in &mut d.floating {
                zero(n);
            }
        }
        assert_eq!(a2, b, "{}", e.path().display());
        assert_eq!(print_scene(&b), printed, "printing is idempotent");
    }
}

fn zero(n: &mut cue_contracts::doc::node::Node) {
    n.line = 0;
    for c in &mut n.children {
        zero(c);
    }
}

#[test]
fn taste_patches_reapply_and_report_missing_targets() {
    let src = fixture("scene/valid/arthur-b07.kdl");
    let mut doc = parse_scene(&src).doc.unwrap();
    let before = doc.clone();
    let layer = parse_taste(&fixture("taste/valid/layer.kdl")).doc.unwrap();
    let out = apply_patches(&mut doc, &[&layer]);
    let kw = doc.nodes().find(|n| n.id.as_str() == "b07.keyword").unwrap();
    assert_eq!(kw.place.offset, Some([0.0, 0.12]), "relative offsets accumulate onto the anchored rest");
    assert_eq!(kw.place.size, Some(0.58));
    assert!(matches!(out[0].1, PatchOutcome::Applied { .. }));
    assert!(out.iter().any(|(_, o)| matches!(o, PatchOutcome::Skipped(_))), "the orphaned patch waits for the user");
    assert!(out.iter().any(|(_, o)| matches!(o, PatchOutcome::TargetMissing)), "b05.counter is not in this document");
    let d = diff(&before, &doc);
    assert!(d.contains("-") && d.contains("size=0.58"), "{d}");
}

/// P2 budget: a one-node diff recompiles in ≤ 50 ms (01 §2, 11 §5 P2). Release builds only.
#[test]
#[ignore = "timing: run in release by `cargo xtask accept p2`"]
fn p2_incremental_compile_budget() {
    let w = World::arthur();
    let src = fixture("scene/valid/arthur-b07.kdl");
    let mut c = DocCompiler::new();
    c.compile_src(&src, &w.ctx(), 0).unwrap();
    let mut worst = std::time::Duration::ZERO;
    for i in 0..20 {
        let edited = src.replace("size=0.62", &format!("size=0.{}", 40 + i));
        let t = std::time::Instant::now();
        let r = c.compile_src(&edited, &w.ctx(), 0).unwrap();
        worst = worst.max(t.elapsed());
        assert_eq!(r.rebuilt, 1);
    }
    println!("P2_INCREMENTAL_COMPILE worst {worst:?}");
    assert!(worst <= std::time::Duration::from_millis(50), "{worst:?}");
}

/// `[optics].lut` resolves through the template folder into the IR (content-hashed, so a regrade
/// invalidates every frame); a LUT that does not resolve is E_RES_MISSING, not an ungraded film.
#[test]
fn template_lut_resolves_or_is_res_missing() {
    let mut w = World::arthur();
    let src = fixture("scene/valid/arthur-b07.kdl");
    assert_eq!(w.style.header.optics.lut.as_deref(), Some("resources/luts/warm-gallery.cube"));
    w.style.header.optics.lut = None;
    let plain = DocCompiler::new().compile_src(&src, &w.ctx(), 0).unwrap().ir;
    assert!(plain.lut.is_none());
    w.style.header.optics.lut = Some("resources/luts/warm-gallery.cube".into());
    let mut c = DocCompiler::new();
    c.compile_src(&src, &w.ctx(), 0).unwrap();
    let graded = c.last().unwrap().clone();
    assert!(graded.lut.as_ref().is_some_and(|l| l.path.ends_with("warm-gallery.cube")));
    assert_ne!(plain.graph_hash, graded.graph_hash);
    let inv = cue_doc::compile::invalidation(&plain, &graded);
    assert_eq!(inv.iter().map(|r| r.end - r.start).sum::<i64>(), graded.frames, "a regrade touches every frame");
    w.style.header.optics.lut = Some("resources/luts/missing.cube".into());
    assert!(codes(&src, &w).contains(&Code::ResMissing));
}
