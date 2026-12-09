#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
//! `@template:arthur` on the real clip (11 M4): the template clones with its curated kit
//! imported (grade, paper, wall, line art), every arthur effect places on a real beat with
//! zero compile errors, and each beat renders on the GPU. The frames are kept under
//! `target/p6-arthur/` for eyes.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use cue_contracts::ids::CallId;
use cue_contracts::verbs::{CloneArgs, CloneResult, LookArgs, LookResult, PlaceArgs, PlaceResult};
use cue_harness::templates::Templates;
use cue_harness::verbs::Harness;
use cue_res::{FrameStore, ResDb};
use serde_json::json;

fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn call(n: u32) -> CallId {
    CallId::parse(&format!("a{n:04}")).unwrap()
}

fn harness(home: &Path) -> Harness {
    let fx = root().join("target/cue-index-fixtures");
    assert!(
        fx.join("clip/trainlikemike_916.mp4").is_file() && fx.join("p3-index").is_dir(),
        "run `cargo xtask accept p3` first: it builds the cached index"
    );
    let frames = FrameStore::new(home.join("frames")).unwrap();
    let res = Arc::new(ResDb::open(&home.join("res"), frames, None).unwrap());
    let templates = Templates { roots: vec![root().join("templates")], library: root().join("library") };
    let mut h = Harness::new(home, templates, res).unwrap();
    h.index_root = fx.join("p3-index");
    h.models = cue_index::models::default_root();
    h
}

#[test]
fn p6_arthur_effects_place_and_render_on_the_real_clip() {
    let home = root().join("target/p6-arthur-home");
    let _ = std::fs::remove_dir_all(&home);
    let keep = root().join("target/p6-arthur");
    let _ = std::fs::remove_dir_all(&keep);
    std::fs::create_dir_all(&keep).unwrap();
    let hx = harness(&home);
    let clip = root().join("target/cue-index-fixtures/clip/trainlikemike_916.mp4");
    let media = hx.import_media(&clip).unwrap();
    let t = Instant::now();

    let a: CloneArgs = serde_json::from_value(
        json!({ "template": "@template:arthur", "name": "Arthur M4", "media": [media.as_str()] }),
    )
    .unwrap();
    let (id, env) = hx
        .clone_space(&call(0), &a, None)
        .unwrap_or_else(|e| panic!("clone: {} {} {:?}", e.code.as_str(), e.hint, e.errors));
    let cr: CloneResult = serde_json::from_value(env.check.unwrap()).unwrap();
    let names: Vec<&str> = cr.components.iter().map(|c| c.id.as_str()).collect();
    for c in [
        "keyword-caption",
        "line-caption",
        "behind-word",
        "split-depth-title",
        "counter-geometry",
        "step-sequence",
        "illustration-arthur",
        "painting-cutaway",
    ] {
        assert!(names.contains(&c), "{c} is enabled in arthur: {names:?}");
    }
    let o = hx.open(&id).unwrap();
    let mut engine = cue_core::compositor::Engine::new(&hx.templates.library).unwrap();
    let records = hx.records(&o).unwrap();
    let scene = o.space.read("scene.kdl").unwrap().unwrap();
    hx.compile(&o, &scene, &records)
        .unwrap_or_else(|d| panic!("the cloned arthur scene compiles (grade resolves): {d:?}"));
    println!(
        "P6_CLONE @template:arthur → {id}: {} beats, {} components in {:.1}s",
        records.len(),
        cr.components.len(),
        t.elapsed().as_secs_f64()
    );

    let plan = [
        ("b06", json!({ "component": "split-depth-title", "slots": { "back": "SPACE", "front": "station" } })),
        (
            "b07",
            json!({ "component": "counter-geometry", "slots": { "number": "38", "caption": "Expeditions 37 and 38" } }),
        ),
        ("b08", json!({ "component": "behind-word", "slots": { "word": "before" } })),
        (
            "b09",
            json!({ "component": "keyword-caption", "slots": { "text": "physical fitness, and how we get ready", "key": "fitness" } }),
        ),
        (
            "b10",
            json!({ "component": "step-sequence", "slots": { "items": ["Strength", "Endurance", "Balance"], "big": "3" } }),
        ),
        ("b11", json!({ "component": "line-caption", "slots": { "text": "for a long duration space flight" } })),
        (
            "b12",
            json!({ "component": "illustration-arthur", "slots": { "drawing": "@res:illustrations/mountain-path", "label": "a long climb" } }),
        ),
    ];
    let mut n = 1;
    for (beat, spec) in plan {
        let mut v = spec.clone();
        v["beat"] = json!(beat);
        let comp = v["component"].as_str().unwrap().to_owned();
        let pa: PlaceArgs = serde_json::from_value(v).unwrap();
        let tp = Instant::now();
        let env = hx
            .place(&o, &mut engine, &call(n), &pa)
            .unwrap_or_else(|e| panic!("place {comp} on {beat}: {} {} {:?}", e.code.as_str(), e.hint, e.errors));
        n += 1;
        assert!(env.ok, "{env:?}");
        let pr: PlaceResult = serde_json::from_value(env.check.unwrap()).unwrap();
        std::fs::copy(hx.frames().path(&pr.check.frame), keep.join(format!("{beat}-{comp}.webp"))).unwrap();
        let la: LookArgs = serde_json::from_value(json!({ "q": { "render": beat } })).unwrap();
        let lr: LookResult =
            serde_json::from_value(hx.look(&o, &mut engine, &call(n), &la).unwrap().check.unwrap()).unwrap();
        n += 1;
        for (i, f) in lr.frames.iter().enumerate() {
            std::fs::copy(hx.frames().path(f), keep.join(format!("{beat}-{comp}-{i}.webp"))).unwrap();
        }
        println!(
            "P6_PLACE {comp} on {beat} in {:.1}s: collisions {:?}, legibility {:.2}:1, {} frames",
            tp.elapsed().as_secs_f64(),
            pr.check.collisions.iter().map(|c| c.with.as_str()).collect::<Vec<_>>(),
            pr.check.legibility,
            lr.frames.len()
        );
    }
    let scene = o.space.read("scene.kdl").unwrap().unwrap();
    std::fs::write(keep.join("scene.kdl"), &scene).unwrap();
    let ir = hx.compile(&o, &scene, &records).unwrap_or_else(|d| panic!("{d:?}"));
    let instances = ir.nodes.iter().filter(|n| matches!(n.kind, cue_doc::ir::IrKind::Instance { .. })).count();
    assert!(instances >= 7, "{instances} instances compile");
    println!(
        "P6_ARTHUR 7 effects placed + rendered, scene compiles with {instances} instances, {:.1}s",
        t.elapsed().as_secs_f64()
    );
}
