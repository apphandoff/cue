#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, clippy::result_large_err)]
//! `canvas` Half 1 on the real clip (05 §4): the spec's benchmark build of `meaning-triad`
//! forked from `diagram-morph`, previewed on the GPU, saved, then placed like any component.
//! The type system's refusals are checked on the same draft: freehand paths, linear curves,
//! unknown lights, and Half 2's sources that need v1.0 adapters.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use cue_contracts::ids::CallId;
use cue_contracts::verbs::{CanvasArgs, CloneArgs, PlaceArgs, VerbError};
use cue_harness::templates::Templates;
use cue_harness::verbs::{Envelope, Harness, Open};
use cue_res::{FrameStore, ResDb};
use serde_json::{Value, json};

fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn harness(home: &Path) -> Harness {
    let fx = root().join("target/cue-index-fixtures");
    assert!(fx.join("clip/trainlikemike_916.mp4").is_file() && fx.join("p3-index").is_dir(), "run `cargo xtask accept p3` first: it builds the cached index");
    let frames = FrameStore::new(home.join("frames")).unwrap();
    let res = Arc::new(ResDb::open(&home.join("res"), frames, None).unwrap());
    let templates = Templates { roots: vec![root().join("templates")], library: root().join("library") };
    let mut h = Harness::new(home, templates, res).unwrap();
    h.index_root = fx.join("p3-index");
    h.models = cue_index::models::default_root();
    h
}

fn call(n: u32) -> CallId {
    CallId::parse(&format!("k{n:04}")).unwrap()
}

fn op(v: Value) -> CanvasArgs {
    serde_json::from_value(json!({ "op": v })).unwrap_or_else(|e| panic!("{v}: {e}"))
}

struct Run<'a> {
    hx: &'a Harness,
    o: Open,
    engine: cue_core::compositor::Engine,
    n: u32,
}

impl Run<'_> {
    fn canvas(&mut self, v: Value) -> Result<Envelope, VerbError> {
        self.n += 1;
        let a = op(v);
        let preview = matches!(a.op, cue_contracts::verbs::CanvasOp::CanvasPreview(_));
        self.hx.canvas(&self.o, if preview { Some(&mut self.engine) } else { None }, &call(self.n), &a)
    }

    fn ok(&mut self, v: Value) -> Envelope {
        self.canvas(v.clone()).unwrap_or_else(|e| panic!("{v}: {} {} ({:?})", e.code.as_str(), e.hint, e.errors))
    }

    fn err(&mut self, v: Value) -> VerbError {
        match self.canvas(v.clone()) {
            Ok(env) => panic!("{v} should fail, got {:?}", env.check),
            Err(e) => e,
        }
    }
}

#[test]
fn p5_canvas_half1_builds_a_component_the_benchmark_way() {
    let home = root().join("target/p5-canvas-home");
    let _ = std::fs::remove_dir_all(&home);
    let hx = harness(&home);
    let clip = root().join("target/cue-index-fixtures/clip/trainlikemike_916.mp4");
    let media = hx.import_media(&clip).unwrap();
    let a: CloneArgs = serde_json::from_value(json!({ "template": "@raw", "name": "Canvas bench", "media": [media.as_str()] })).unwrap();
    let (id, _) = hx.clone_space(&call(0), &a, None).unwrap();
    let o = hx.open(&id).unwrap();
    let engine = cue_core::compositor::Engine::new(&hx.templates.library).unwrap();
    let mut r = Run { hx: &hx, o, engine, n: 0 };
    let t = Instant::now();

    // no draft yet
    assert_eq!(r.err(json!({ "slot": "label", "kind": "text" })).code.as_str(), "E_ARGS");
    // a kit primitive cannot be shadowed
    assert_eq!(r.err(json!({ "new": "diagram-morph" })).code.as_str(), "E_DUP_ID");

    // 05 §4 benchmark 0:16–0:21: six calls, no geometry
    let env = r.ok(json!({ "new": "meaning-triad", "from": "diagram-morph" }));
    let src = env.check.as_ref().unwrap()["diff"].as_str().unwrap().to_owned();
    let doc = cue_contracts::doc::component::parse_component(&src).doc.unwrap_or_else(|| panic!("{src}"));
    assert_eq!((doc.id.as_str(), doc.origin, doc.from.as_ref().map(|f| f.as_str())), ("meaning-triad", cue_contracts::doc::component::Origin::Canvas, Some("diagram-morph")));
    assert!(env.check.as_ref().unwrap()["line"].as_str().unwrap().contains("points"), "the fork inherits the primitive's slots: {}", env.check.as_ref().unwrap()["line"]);
    r.ok(json!({ "dial": "facet-depth", "range": "0..1", "default": 0.6 }));
    r.ok(json!({ "light": "window-soft" }));
    r.ok(json!({ "material": "flat" }));
    let pv = r.ok(json!({ "preview": { "beat": "b09" } }));
    let frame = pv.check.as_ref().unwrap()["frames"][0].as_str().unwrap().to_owned();
    assert!(frame.starts_with("cue://frame/"), "{frame}");

    // the type system's refusals; none of them touches the draft
    let before = std::fs::read_to_string(r.o.space.path(".cue/canvas/meaning-triad.kdl")).unwrap();
    let segs: Vec<Vec<f64>> = (0..13).map(|i| vec![f64::from(i) * 0.01, 0.0, 0.1, 0.1, 0.2, 0.2]).collect();
    let free = r.err(json!({ "draw": { "kind": "path", "spec": { "segments": segs, "stroke": "ink", "width": 2, "z": "front" } }, "layer": "figure" }));
    assert_eq!(free.code.as_str(), "E_CANVAS_FREEHAND", "{free:?}");
    let lin = r.err(json!({ "dial": "ease", "range": "curve", "default": "linear" }));
    assert!(lin.code.as_str().starts_with("E_SLOP") || lin.code.as_str() == "E_BAD_VALUE", "{lin:?}");
    let light = r.err(json!({ "light": "window-sofft" }));
    assert_eq!(light.did_you_mean.as_deref(), Some("window-soft"));
    let art = r.err(json!({ "art": { "subject": "a calm head", "parts": ["head", "lid"], "material": "chalk-ink" } }));
    assert_eq!(art.code.as_str(), "E_NOT_ENABLED");
    assert_eq!(std::fs::read_to_string(r.o.space.path(".cue/canvas/meaning-triad.kdl")).unwrap(), before, "refused ops write nothing");

    // a named-generator draw is fine (a ring behind the triad)
    r.ok(json!({ "draw": { "kind": "shape", "spec": { "generator": "ring", "radius": 0.22, "stroke": "accent", "width": 3, "z": "back" } }, "layer": "halo" }));
    r.ok(json!({ "animate": { "layer": "halo", "prop": "opacity", "curve": "glide", "from": 0, "to": 1, "over": "beat*0.4" } }));
    r.ok(json!({ "save": { "enable_in_space": true } }));
    assert!(r.o.space.path("components/meaning-triad.kdl").is_file());
    let calls = r.n;

    // then it places like any component, and its pieces render through its material
    let p: PlaceArgs = serde_json::from_value(json!({ "beat": "b09", "component": "meaning-triad", "slots": { "points": ["Coherence", "Significance", "Purpose"] } })).unwrap();
    let placed = hx.place(&r.o, &mut r.engine, &call(99), &p).unwrap_or_else(|e| panic!("place: {} {} {:?}", e.code.as_str(), e.hint, e.errors));
    assert!(placed.ok);
    let scene = r.o.space.read("scene.kdl").unwrap().unwrap();
    assert!(scene.contains("use=\"meaning-triad\""), "{scene}");
    let records = hx.records(&r.o).unwrap();
    let ir = hx.compile(&r.o, &scene, &records).unwrap();
    let inst = ir.nodes.iter().find(|n| n.id.as_str().ends_with(".meaning-triad")).expect("the instance compiles");
    assert_eq!(inst.material.as_ref().map(|m| m.0.as_str()), Some("flat"), "the component's material reaches the instance");
    let pieces = inst.children.len();
    assert!(pieces >= 3, "diagram-morph's engine geometry is drawn: {pieces} pieces");
    assert!(inst.children.iter().filter(|c| c.material.is_some()).count() >= 3, "kit pieces inherit the material");
    println!(
        "P5_CANVAS meaning-triad from diagram-morph · {calls} canvas calls · preview {frame} · freehand/linear/typo/art refused, draft untouched · saved + placed on b09 · {pieces} pieces in material flat · {:.1}s",
        t.elapsed().as_secs_f64()
    );
}
