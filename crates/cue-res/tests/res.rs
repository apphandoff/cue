//! Resource DB acceptance (04 §4) against real files and the real embedding models: a template
//! kit imported from its manifest, `find` retrieving by what a picture shows (the one-liners
//! never contain the query's words), lexical search with no models, scope rules, thumbnails,
//! and the compiler's `Resources` over a space scope.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use cue_contracts::doc::node::ImageRef;
use cue_contracts::ids::ResRef;
use cue_contracts::traits::{ResOrigin, ResScope, ResourceError, ResourceStore};
use cue_contracts::verbs::{FindOpts, ResKind};
use cue_doc::resolve::Resources;
use cue_res::import::import_template;
use cue_res::space::{SpaceRes, scope};
use cue_res::{Embedder, FrameStore, ResDb};

fn here() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).to_path_buf()
}

const MANIFEST: &str = r#"
[[res]]
file = "paintings/wanderer.jpg"
line = "Friedrich, 1818, romantic oil on canvas, blue-grey"
tags = ["romantic", "german"]
license = "public-domain"

[[res]]
file = "paintings/monk-by-the-sea.jpg"
line = "Friedrich, 1810, romantic oil on canvas, muted grey-green"
tags = ["romantic", "german"]
license = "public-domain"

[[res]]
file = "paintings/starry-night.jpg"
line = "Van Gogh, Saint-Remy, 1889, oil on canvas"
tags = ["post-impressionist"]
license = "public-domain"

[[res]]
file = "paintings/sunflowers.jpg"
line = "Van Gogh, Arles series, 1889, oil on canvas"
tags = ["post-impressionist"]
license = "public-domain"

[[res]]
file = "paintings/great-wave.jpg"
line = "Hokusai, Edo period woodblock print, Prussian blue"
tags = ["ukiyo-e", "japanese"]
license = "public-domain"

[[res]]
file = "parts/calm-head"
line = "a calm head in three parts: base, lid, brain"
tags = ["rig"]
license = "cue"
"#;

/// A template folder with the real paintings and a real part set.
fn template(dir: &Path, manifest: &str) {
    let res = dir.join("resources");
    std::fs::create_dir_all(res.join("paintings")).unwrap();
    for f in ["wanderer", "monk-by-the-sea", "starry-night", "sunflowers", "great-wave"] {
        std::fs::copy(here().join(format!("tests/assets/{f}.jpg")), res.join(format!("paintings/{f}.jpg"))).unwrap();
    }
    let parts = here().join("../cue-core/tests/parts/calm-head");
    std::fs::create_dir_all(res.join("parts/calm-head")).unwrap();
    for e in std::fs::read_dir(&parts).unwrap() {
        let p = e.unwrap().path();
        std::fs::copy(&p, res.join("parts/calm-head").join(p.file_name().unwrap())).unwrap();
    }
    std::fs::write(res.join("resources.toml"), manifest).unwrap();
}

fn top(db: &ResDb, s: &ResScope, q: &str) -> (String, f64) {
    let hits = db.find(s, q, &FindOpts { kind: Some(ResKind::Painting), n: Some(5), ..FindOpts::default() }).unwrap();
    eprintln!("  {q:?} → {:?}", hits.iter().map(|h| (h.res.as_str(), h.score)).collect::<Vec<_>>());
    let h = hits.first().unwrap_or_else(|| panic!("nothing for {q:?}"));
    (h.res.to_string(), h.score)
}

#[test]
fn p5_resource_db_finds_by_pixels_and_words() {
    let tmp = tempfile::tempdir().unwrap();
    let tpl = tmp.path().join("arthur");
    template(&tpl, MANIFEST);
    let frames = FrameStore::new(tmp.path().join("frames")).unwrap();
    let emb = Arc::new(Embedder::default_store().unwrap());
    let db = ResDb::open(&tmp.path().join("res"), frames.clone(), Some(emb)).unwrap();
    assert!(db.vec_version().unwrap().starts_with('v'), "sqlite-vec is loaded");

    let t0 = Instant::now();
    let rep = import_template(&db, "tpl_arthur_v3", &tpl).unwrap();
    let import_s = t0.elapsed().as_secs_f64();
    assert_eq!(rep.imported, 6);
    assert!(rep.refs.contains(&"@res:paintings/great-wave".to_owned()) && rep.refs.contains(&"@res:parts/calm-head".to_owned()));
    // idempotent: the same refs, no duplicate rows
    let t1 = Instant::now();
    assert_eq!(import_template(&db, "tpl_arthur_v3", &tpl).unwrap().refs, rep.refs);
    let reimport_s = t1.elapsed().as_secs_f64();
    assert_eq!(db.count("tpl_arthur_v3").unwrap(), 6);
    assert_eq!(db.embed_pending().unwrap().embedded, 0, "everything was embedded on import");

    // by what the picture shows: none of these words are in the one-liners or tags
    let s = scope("space:ep12", Some("tpl_arthur_v3"));
    let cases = [
        ("a man standing on a rocky peak above a sea of fog", "@res:paintings/wanderer"),
        ("yellow flowers in a vase", "@res:paintings/sunflowers"),
        ("a huge ocean wave crashing over boats", "@res:paintings/great-wave"),
        ("night sky full of swirling stars over a village", "@res:paintings/starry-night"),
        ("a tiny lonely figure on an empty beach under a vast sky", "@res:paintings/monk-by-the-sea"),
    ];
    let t2 = Instant::now();
    for (q, want) in cases {
        let (got, score) = top(&db, &s, q);
        assert_eq!(got, want, "{q}");
        assert!(score > 0.0 && score <= 1.0);
    }
    let find_ms = t2.elapsed().as_secs_f64() * 1000.0 / cases.len() as f64;
    // by words: the artist's name is only in the line
    assert_eq!(top(&db, &s, "hokusai print").0, "@res:paintings/great-wave");

    // filters and the hit shape
    let parts = db.find(&s, "a head that opens", &FindOpts { kind: Some(ResKind::PartSet), ..FindOpts::default() }).unwrap();
    assert_eq!(parts.len(), 1);
    assert_eq!(parts[0].res.as_str(), "@res:parts/calm-head");
    assert!(frames.path(&parts[0].thumb).is_file(), "thumbnail on disk");
    let land = db
        .find(&s, "painting", &FindOpts { aspect: Some(cue_contracts::verbs::Aspect::Landscape), n: Some(12), ..FindOpts::default() })
        .unwrap();
    assert!(land.iter().all(|h| ["@res:paintings/monk-by-the-sea", "@res:paintings/starry-night", "@res:paintings/great-wave"].contains(&h.res.as_str())));
    assert!(!land.is_empty());
    let th = frames.load(&db.thumb(&ResRef::parse("@res:paintings/wanderer").unwrap()).unwrap()).unwrap();
    assert!(th.width() <= 256 && th.height() == 256.min(th.height()) && th.height() > 0);

    // scope: another space's key is invisible
    let other = scope("space:other", Some("tpl_kallaway_v1"));
    assert!(matches!(
        db.get(&other, &ResRef::parse("@res:paintings/wanderer").unwrap()),
        Err(ResourceError::OutOfScope(_))
    ));
    assert!(db.find(&other, "a huge ocean wave", &FindOpts::default()).unwrap().is_empty());
    assert!(matches!(db.get(&s, &ResRef::parse("@res:paintings/mona-lisa").unwrap()), Err(ResourceError::NotFound(_))));

    // put: an imported file is copied into the blob store and findable in the space's key
    let put = db
        .put("space:ep12", &tpl.join("resources/paintings/sunflowers.jpg"), ResKind::Plate, "user upload, still life", ResOrigin::Imported, "user")
        .unwrap();
    assert_eq!(put.as_str(), "@res:plates/sunflowers");
    let rec = db.get(&s, &ResRef::parse("@res:plate/sunflowers").unwrap()).unwrap();
    assert!(rec.path.contains("blobs") && rec.key == "space:ep12" && rec.origin == ResOrigin::Imported);

    // the compiler's view
    let sr = SpaceRes { db: Arc::new(db), scope: s.clone(), template_dir: Some(tpl.clone()), library_dir: here().join("../../library") };
    let img = sr.image(&ImageRef::Res { res: ResRef::parse("@res:paintings/wanderer").unwrap() }).unwrap();
    assert_eq!((img.w, img.h, img.alpha), (330, 423, false));
    let set = sr.part_set(&ResRef::parse("@res:parts/calm-head").unwrap()).unwrap();
    assert_eq!(set.parts.len(), 3);
    assert!(sr.image(&ImageRef::Res { res: ResRef::parse("@res:parts/calm-head").unwrap() }).is_none(), "a part set is not an image");
    assert!(sr.template_file("resources/resources.toml").is_some() && sr.template_file("../x").is_none());

    eprintln!("P5_RES import 6 in {import_s:.1} s (re-import {reimport_s:.2} s), find {find_ms:.0} ms/query, 5/5 by pixels");
}

#[test]
fn p5_resource_db_lexical_without_models_and_strict_manifest() {
    let tmp = tempfile::tempdir().unwrap();
    let tpl = tmp.path().join("t");
    template(&tpl, MANIFEST);
    let db = ResDb::open(&tmp.path().join("res"), FrameStore::new(tmp.path().join("frames")).unwrap(), None).unwrap();
    import_template(&db, "k", &tpl).unwrap();
    assert_eq!(db.embed_pending().unwrap(), cue_res::db::EmbedReport { embedded: 0, deferred: 6 });
    let s = ResScope { keys: vec!["k".into()] };
    assert_eq!(top(&db, &s, "Hokusai").0, "@res:paintings/great-wave");
    assert!(db.find(&s, "  ", &FindOpts::default()).is_err());

    // a file the manifest forgot fails the import, naming it
    let t2 = tmp.path().join("t2");
    template(&t2, MANIFEST);
    std::fs::copy(here().join("tests/assets/wanderer.jpg"), t2.join("resources/paintings/extra.jpg")).unwrap();
    let e = import_template(&db, "k2", &t2).unwrap_err().to_string();
    assert!(e.contains("paintings/extra.jpg"), "{e}");
    // a listed file that is missing too
    let t3 = tmp.path().join("t3");
    template(&t3, &format!("{MANIFEST}\n[[res]]\nfile = \"paintings/gone.jpg\"\nline = \"x\"\nlicense = \"x\"\n"));
    let e = import_template(&db, "k3", &t3).unwrap_err().to_string();
    assert!(e.contains("paintings/gone.jpg"), "{e}");
}
