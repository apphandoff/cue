#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
//! The space-level verbs against the real P3 index of the 60 s NASA talking-head clip
//! (`target/cue-index-fixtures`, built by `cargo xtask accept p3`). Nothing is mocked: the
//! scene compiles against real beat records and `look{render}` renders on the GPU.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use cue_contracts::ids::CallId;
use cue_contracts::verbs::{
    CloneArgs, CloneResult, HistoryArgs, LookArgs, LookResult, PlaceArgs, PlaceResult, RenderArgs, RenderResult, StoryboardArgs,
    TuneArgs, TuneResult,
};
use cue_harness::templates::Templates;
use cue_harness::verbs::Harness;
use cue_res::{FrameStore, ResDb};

fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn call(n: u32) -> CallId {
    CallId::parse(&format!("c{n:04}")).unwrap()
}

fn harness(home: &Path) -> Harness {
    let fx = root().join("target/cue-index-fixtures");
    let clip = fx.join("clip/trainlikemike_916.mp4");
    assert!(clip.is_file() && fx.join("p3-index").is_dir(), "run `cargo xtask accept p3` first: it builds the cached index");
    let frames = FrameStore::new(home.join("frames")).unwrap();
    let res = Arc::new(ResDb::open(&home.join("res"), frames, None).unwrap());
    let templates = Templates { roots: vec![root().join("templates")], library: root().join("library") };
    let mut h = Harness::new(home, templates, res).unwrap();
    h.index_root = fx.join("p3-index");
    h.models = cue_index::models::default_root();
    h
}

fn args<T: serde::de::DeserializeOwned>(v: serde_json::Value) -> T {
    serde_json::from_value(v).unwrap()
}

#[test]
fn p5_space_verbs_on_the_real_clip() {
    let home = tempfile::tempdir().unwrap();
    let hx = harness(home.path());
    let clip = root().join("target/cue-index-fixtures/clip/trainlikemike_916.mp4");
    let media = hx.import_media(&clip).unwrap();
    assert!(hx.index_root.join(media.as_str().trim_start_matches("blob:")).is_dir(), "{media} is the indexed clip");

    // clone: raw space, scene compiled from the index
    let t = Instant::now();
    let a: CloneArgs = args(serde_json::json!({ "template": "@raw", "name": "Train like Mike", "media": [media.as_str()] }));
    let (id, env) = hx.clone_space(&call(1), &a, None).unwrap();
    assert!(env.is_well_formed() && env.ok, "{env:?}");
    let cr: CloneResult = serde_json::from_value(env.check.clone().unwrap()).unwrap();
    let header = cr.beats_header.clone().unwrap();
    assert!(header.starts_with("video duration="), "{header}");
    assert!(!cr.components.is_empty(), "raw spaces see every component");
    println!("P5_CLONE {id} in {:.2}s, {} components, header: {}", t.elapsed().as_secs_f64(), cr.components.len(), header.trim());

    let o = hx.open(&id).unwrap();
    let records = hx.records(&o).unwrap();
    assert!(records.len() >= 8, "{} beats", records.len());
    let scene = o.space.read("scene.kdl").unwrap().unwrap();
    let ir = hx.compile(&o, &scene, &records).unwrap_or_else(|d| panic!("{scene}\n{d:?}"));
    assert_eq!(ir.beats.len(), records.len());

    // look{beats}: header + compact records
    let mut engine = cue_core::compositor::Engine::new(&hx.templates.library).unwrap();
    let la: LookArgs = args(serde_json::json!({ "q": { "beats": "all" } }));
    let env = hx.look(&o, &mut engine, &call(2), &la).unwrap();
    let lr: LookResult = serde_json::from_value(env.check.unwrap()).unwrap();
    let text = lr.text.unwrap();
    assert!(text.contains(records[0].beat.as_str()), "{text}");

    // look{render}: three real GPU frames of one beat, stored as frame URIs
    let b = records[records.len() / 2].beat.clone();
    let t = Instant::now();
    let la: LookArgs = args(serde_json::json!({ "q": { "render": b.as_str() } }));
    let env = hx.look(&o, &mut engine, &call(3), &la).unwrap();
    let lr: LookResult = serde_json::from_value(env.check.unwrap()).unwrap();
    assert_eq!(lr.frames.len(), 3);
    let img = image::open(hx.frames().path(&lr.frames[0])).unwrap().to_rgb8();
    assert_eq!(img.height(), 960);
    let lum: Vec<f64> = img.pixels().map(|p| f64::from(p[0]) * 0.2126 + f64::from(p[1]) * 0.7152 + f64::from(p[2]) * 0.0722).collect();
    let mean = lum.iter().sum::<f64>() / lum.len() as f64;
    let var = lum.iter().map(|l| (l - mean).powi(2)).sum::<f64>() / lum.len() as f64;
    assert!(var.sqrt() > 12.0, "the render is real footage, not a flat frame (σ {:.1})", var.sqrt());
    println!("P5_LOOK render {b} 3 frames in {:.2}s (σ {:.1})", t.elapsed().as_secs_f64(), var.sqrt());

    // look{sheet}: 2 beats × 3 frames from the footage
    let la: LookArgs = args(serde_json::json!({ "q": { "sheet": [records[0].beat.as_str(), records[1].beat.as_str()] } }));
    let env = hx.look(&o, &mut engine, &call(4), &la).unwrap();
    let lr: LookResult = serde_json::from_value(env.check.unwrap()).unwrap();
    let sheet = image::open(hx.frames().path(&lr.frames[0])).unwrap();
    // 3 columns × 2 rows of 180×320 cells with 4 px gutters
    assert_eq!((sheet.width(), sheet.height()), (3 * 184 + 4, 2 * 324 + 4));

    // storyboard: unknown beat refused, write + set + approve
    let bad: StoryboardArgs = args(serde_json::json!({ "op": { "write": [ { "beat": "b99", "archetype": "raw" } ] } }));
    let e = hx.storyboard(&o, None, &call(5), &bad).unwrap_err();
    assert_eq!(e.code.as_str(), "E_BEAT_MISSING", "{e:?}");
    assert!(o.space.read("storyboard.kdl").unwrap().is_none(), "nothing written on failure");
    let lines: Vec<_> = records.iter().map(|r| serde_json::json!({ "beat": r.beat.as_str(), "archetype": "raw" })).collect();
    let w: StoryboardArgs = args(serde_json::json!({ "op": { "write": lines } }));
    let env = hx.storyboard(&o, None, &call(6), &w).unwrap();
    assert!(env.ok && env.diff.as_deref().is_some_and(|d| d.contains("+storyboard")), "{env:?}");
    let ap: StoryboardArgs = args(serde_json::json!({ "op": { "status": "approved" } }));
    hx.storyboard(&o, None, &call(7), &ap).unwrap();
    assert!(o.space.read("storyboard.kdl").unwrap().unwrap().contains("status=\"approved\""));

    // history: two edits, undo one, branch, compare
    let edited = scene.replacen("amount=0.03", "amount=0.05", 1);
    o.space.commit_scene(&edited).unwrap();
    let ha: HistoryArgs = args(serde_json::json!({ "op": { "undo": 1 } }));
    let env = hx.history(&o, &call(8), &ha).unwrap();
    assert!(env.diff.as_deref().is_some_and(|d| d.contains("-") && d.contains("amount=0.05")), "{env:?}");
    assert_eq!(o.space.read("scene.kdl").unwrap().unwrap(), scene);
    let hb: HistoryArgs = args(serde_json::json!({ "op": { "branch": "alt" } }));
    hx.history(&o, &call(9), &hb).unwrap();
    assert_eq!(o.space.branch().unwrap(), "alt");

    // idempotency record + log chain
    hx.record(&o, None, "history", &env).unwrap();
    assert!(o.space.db.tx_result(&call(8)).unwrap().is_some());
    println!("P5_HARNESS ok: {} beats, storyboard approved, history undo/branch", records.len());

    // ── place: a label in the free zone, then one pinned on the face ──────────────────────
    let b5 = records[5].beat.clone();
    let t = Instant::now();
    let pa: PlaceArgs = args(serde_json::json!({ "beat": b5.as_str(), "component": "tape-label", "slots": { "text": "NEW RULE" } }));
    let env = hx.place(&o, &mut engine, &call(20), &pa).unwrap();
    assert!(env.ok && env.diff.as_deref().is_some_and(|d| d.contains("+    component")), "{env:?}");
    let pr: PlaceResult = serde_json::from_value(env.check.unwrap()).unwrap();
    let id = pr.ids[0].clone();
    let keep = root().join("target/cue-harness-check");
    std::fs::create_dir_all(&keep).unwrap();
    std::fs::copy(hx.frames().path(&pr.check.frame), keep.join("place.webp")).unwrap();
    assert_eq!(id.as_str(), format!("{}.tape-label", b5.as_str()));
    assert!(!pr.check.collisions.iter().any(|c| c.with == "face"), "a zone:best label avoids the face: {:?}", pr.check.collisions);
    assert!(pr.check.legibility >= 3.0, "display text ≥ 3:1, got {}", pr.check.legibility);
    println!("P5_PLACE {id} in {:.2}s: collisions {:?}, legibility {:.2}:1", t.elapsed().as_secs_f64(), pr.check.collisions, pr.check.legibility);

    let pf: PlaceArgs = args(serde_json::json!({ "beat": b5.as_str(), "component": "tape-label", "slots": { "text": "ON THE FACE" }, "at": { "anchor": "subject.face" } }));
    let env = hx.place(&o, &mut engine, &call(21), &pf).unwrap();
    let pr2: PlaceResult = serde_json::from_value(env.check.unwrap()).unwrap();
    assert_eq!(pr2.ids[0].as_str(), format!("{}.tape-label.2", b5.as_str()));
    assert!(pr2.check.collisions.iter().any(|c| c.with == "face"), "a label pinned to the face collides: {:?}", pr2.check.collisions);
    println!("P5_PLACE_FACE {}: collisions {:?}", pr2.ids[0], pr2.check.collisions);

    let bad: PlaceArgs = args(serde_json::json!({ "beat": b5.as_str(), "component": "tape-label", "slots": { "words": "x" } }));
    let e = hx.place(&o, &mut engine, &call(22), &bad).unwrap_err();
    assert_eq!((e.code.as_str(), e.path.as_deref()), ("E_ARGS", Some("/slots/words")), "{e:?}");

    // ── tune: clamp an out-of-range dial, move the label, re-aim the camera, pace the cut ──
    let before_bad = o.space.read("scene.kdl").unwrap().unwrap();
    let tz: TuneArgs = args(serde_json::json!({ "target": id.as_str(), "dials": { "anchor": "zone:top" } }));
    let e = hx.tune(&o, &mut engine, &call(28), &tz).unwrap_err();
    assert_eq!(e.code.as_str(), "E_UNRESOLVED_ANCHOR", "{e:?}");
    assert!(e.errors.iter().any(|d| !d.alternatives.is_empty()), "the refusal names the free zones: {e:?}");
    assert_eq!(o.space.read("scene.kdl").unwrap().unwrap(), before_bad, "nothing written on failure");
    let ta: TuneArgs = args(serde_json::json!({ "target": id.as_str(), "dials": { "tilt": 30, "anchor": "frame.center" } }));
    let env = hx.tune(&o, &mut engine, &call(23), &ta).unwrap();
    let tr: TuneResult = serde_json::from_value(env.check.unwrap()).unwrap();
    assert!(tr.check.clamped.iter().any(|c| c.starts_with("tilt: 30 → 8")), "{:?}", tr.check.clamped);
    let scene = o.space.read("scene.kdl").unwrap().unwrap();
    let doc = cue_contracts::doc::scene::parse_scene(&scene).doc.unwrap();
    let n = doc.nodes().find(|n| n.id == id).unwrap();
    let cue_contracts::doc::node::NodeBody::Component { dials, .. } = &n.body else { panic!("{n:?}") };
    assert_eq!(dials.get("tilt"), Some(&8.0), "{scene}");
    assert_eq!(n.place.anchor.as_ref().map(|a| a.as_str()), Some("frame.center"));
    let tc: TuneArgs = args(serde_json::json!({ "target": format!("camera:{}", b5.as_str()), "dials": { "amount": 0.06 } }));
    let env = hx.tune(&o, &mut engine, &call(24), &tc).unwrap();
    assert!(env.diff.as_deref().is_some_and(|d| d.contains("amount=0.06")), "{env:?}");
    let tt: TuneArgs = args(serde_json::json!({ "target": "timeline", "dials": { "pacing": "snappy" } }));
    hx.tune(&o, &mut engine, &call(25), &tt).unwrap();
    assert!(o.space.read("scene.kdl").unwrap().unwrap().contains("pacing=\"snappy\""));
    let tbad: TuneArgs = args(serde_json::json!({ "target": id.as_str(), "dials": { "x": 0.5 } }));
    let e = hx.tune(&o, &mut engine, &call(26), &tbad).unwrap_err();
    assert_eq!(e.path.as_deref(), Some("/dials/x"), "{e:?}");

    // ── taste: a pending patch, commit, re-applied by every compile ───────────────────────
    use cue_contracts::doc::taste::{PatchStatus, PatchTarget};
    use cue_contracts::traits::{LineageKind, Retarget, TasteStore};
    use cue_harness::taste::{FileTaste, lineage, read_layer};
    let current = Arc::new(std::sync::Mutex::new(records.clone()));
    let cur = current.clone();
    let taste = FileTaste::new(hx.spaces_root.clone(), Box::new(move |_| cur.lock().unwrap().clone()));
    let sid = o.space.id().unwrap();
    let patch = |pid: &str, target: &str, sets: &str| {
        // parsed with a placeholder anchor, then cleared: add_pending captures the real one
        let src = format!("patch \"{pid}\" scope=\"space\" {{\n    target \"{target}\"\n    anchor word=\"w0000\"\n{sets}}}\n");
        let r = cue_contracts::doc::taste::parse_taste(&src);
        assert!(!r.diagnostics.has_errors(), "{src}\n{:?}", r.diagnostics);
        let mut p = r.doc.unwrap().patches.remove(0);
        p.anchor_word = None;
        p
    };
    let ir_before = hx.compile(&o, &o.space.read("scene.kdl").unwrap().unwrap(), &records).unwrap();
    let off = |ir: &cue_doc::ir::Ir, id: &str| ir.nodes.iter().find(|n| n.id.as_str() == id).map(|n| (n.offset, n.size)).unwrap();
    taste.add_pending(&sid, patch("p001", id.as_str(), "    set position.y=\"-0.05\"\n")).unwrap();
    let pend = taste.pending(&sid).unwrap();
    assert_eq!(pend.patches[0].anchor_word.as_ref(), records[5].words.first().map(|w| &w.id), "anchor word captured");
    let (ir_t, _, outcomes) = hx.compile_full(&o, &o.space.read("scene.kdl").unwrap().unwrap(), &records).unwrap();
    assert!(matches!(outcomes[0].1, cue_doc::patch::PatchOutcome::Applied { .. }), "{outcomes:?}");
    let (o0, o1) = (off(&ir_before, id.as_str()), off(&ir_t, id.as_str()));
    assert!((o1.0[1] - o0.0[1] + 0.05).abs() < 1e-9, "pending edits apply: {o0:?} -> {o1:?}");
    let whys = std::collections::BTreeMap::from([(pend.patches[0].id.clone(), "keep labels off the treadmills".to_owned())]);
    let (c, lines) = taste.commit(&sid, &whys).unwrap();
    assert_eq!(c.as_str(), "c001");
    assert!(lines[0].starts_with("Moved up a bit tape-label in beat 6"), "{lines:?}");
    assert!(taste.pending(&sid).unwrap().patches.is_empty());
    let layer = read_layer(&o.space.path("taste/layer.kdl")).unwrap();
    assert_eq!(layer.patches[0].why.as_deref(), Some("keep labels off the treadmills"));
    // a regeneration of the scene still carries the committed patch
    let ir_r = hx.compile(&o, &o.space.read("scene.kdl").unwrap().unwrap(), &records).unwrap();
    assert_eq!(off(&ir_r, id.as_str()), o1);

    // later commits: one on a beat that merges away, one on a removed beat, an override
    taste.add_pending(&sid, patch("p002", "b11.cam", "    set dial.amount=\"0.05\"\n")).unwrap();
    taste.add_pending(&sid, patch("p003", "b09.cam", "    set curve=\"snap-settle\"\n")).unwrap();
    taste.add_pending(&sid, patch("p004", id.as_str(), "    set position.y=\"-0.02\"\n")).unwrap();
    taste.commit(&sid, &std::collections::BTreeMap::new()).unwrap();

    // a re-index that splits b06, merges b11 into b10 and loses b09 (word ids never change)
    let mut new = records.clone();
    let i6 = new.iter().position(|r| r.beat.as_str() == "b06").unwrap();
    let mut b06a = new[i6].clone();
    let half = new[i6].words.len() / 2;
    b06a.beat = cue_contracts::ids::BeatId::parse("b06a").unwrap();
    b06a.words = new[i6].words.split_off(half);
    new.insert(i6 + 1, b06a);
    let i11 = new.iter().position(|r| r.beat.as_str() == "b11").unwrap();
    let moved = new.remove(i11).words;
    let i10 = new.iter().position(|r| r.beat.as_str() == "b10").unwrap();
    new[i10].words.extend(moved);
    new.retain(|r| r.beat.as_str() != "b09");
    let lin = lineage(&records, &new);
    let kind = |b: &str| lin.iter().find(|(x, _)| x.as_str() == b).map(|(_, k)| k.clone()).unwrap();
    assert!(matches!(kind("b06"), LineageKind::Split { ref into } if into.len() == 2), "{:?}", kind("b06"));
    assert!(matches!(kind("b11"), LineageKind::Merged { ref survivor } if survivor.as_str() == "b10"), "{:?}", kind("b11"));
    assert_eq!(kind("b09"), LineageKind::Removed);
    assert_eq!(kind("b10"), LineageKind::Boundaries);
    assert_eq!(kind("b01"), LineageKind::Kept);
    *current.lock().unwrap() = new;
    let rt = taste.retarget(&sid, &lin).unwrap();
    let got = |p: &str| rt.iter().find(|(x, _)| x.as_str() == p).map(|(_, r)| r.clone()).unwrap();
    assert_eq!(got("p001"), Retarget::Overridden { by: cue_contracts::ids::PatchId::parse("p004").unwrap() }, "{rt:?}");
    assert_eq!(got("p004"), Retarget::Unchanged, "its anchor word stayed in b06: {rt:?}");
    assert_eq!(got("p002"), Retarget::Moved { to: cue_contracts::ids::NodeId::parse("b10.cam").unwrap() }, "{rt:?}");
    assert!(matches!(got("p003"), Retarget::Orphaned { suggestion: Some(_) }), "{rt:?}");
    let layer = read_layer(&o.space.path("taste/layer.kdl")).unwrap();
    let p3 = layer.patches.iter().find(|p| p.id.as_str() == "p003").unwrap();
    assert_eq!(p3.status, PatchStatus::Orphaned, "orphans are kept, never deleted");
    taste.reattach(&sid, &p3.id, &cue_contracts::ids::BeatId::parse("b08").unwrap()).unwrap();
    taste.drop_patch(&sid, &cue_contracts::ids::PatchId::parse("p002").unwrap()).unwrap();
    let layer = read_layer(&o.space.path("taste/layer.kdl")).unwrap();
    let st = |p: &str| layer.patches.iter().find(|x| x.id.as_str() == p).unwrap().clone();
    assert_eq!((st("p003").status, st("p003").target), (PatchStatus::Active, PatchTarget::Node { node: cue_contracts::ids::NodeId::parse("b08.cam").unwrap() }));
    assert_eq!(st("p002").status, PatchStatus::Dropped);
    *current.lock().unwrap() = records.clone();
    println!("P5_TASTE commit c001 + c002, lineage split/merge/remove/boundaries, retarget {rt:?}");

    // ── render{draft}: the whole reel through the shared export path ────────────────────
    let t = Instant::now();
    let ra: RenderArgs = args(serde_json::json!({ "mode": "draft" }));
    let env = hx.render(&o, &mut engine, &call(27), &ra, &[]).unwrap();
    let rr: RenderResult = serde_json::from_value(env.check.unwrap()).unwrap();
    assert_eq!(rr.round, 1);
    let mp4 = hx.render_path(&o, "draft-1.mp4");
    let info = cue_media::ff::probe(&mp4).unwrap();
    assert_eq!((info.width, info.height), (540, 960));
    assert!(info.duration.as_secs_f64() > 20.0, "{:?}", info.duration);
    println!("P5_RENDER draft {} ({:.1}s of video) in {:.1}s", rr.video, info.duration.as_secs_f64(), t.elapsed().as_secs_f64());
}
