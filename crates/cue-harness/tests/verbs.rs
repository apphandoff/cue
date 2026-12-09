#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
//! The space-level verbs against the real P3 index of the 60 s NASA talking-head clip
//! (`target/cue-index-fixtures`, built by `cargo xtask accept p3`). Nothing is mocked: the
//! scene compiles against real beat records and `look{render}` renders on the GPU.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use cue_contracts::ids::CallId;
use cue_contracts::verbs::{CloneArgs, CloneResult, HistoryArgs, LookArgs, LookResult, StoryboardArgs};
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
    let (id, env) = hx.clone_space(&call(1), &a).unwrap();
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
}
