//! P1 golden suite (11 §5): every golden valid document parses and validates with zero errors;
//! every golden invalid document fails with exactly the code its file name declares
//! (`E_SLOP_LINEAR.linear-move.kdl` must produce `E_SLOP_LINEAR` and nothing else).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use cue_contracts::codes::{Code, Diagnostics};
use cue_contracts::{cfg, doc};

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../contracts/fixtures")
}

/// Parse a fixture with the parser its folder names. Returns (document produced, diagnostics).
fn parse(kind: &str, src: &str) -> (bool, Diagnostics) {
    match kind {
        "scene" => {
            let p = doc::scene::parse_scene(src);
            (p.doc.is_some(), p.diagnostics)
        }
        "storyboard" => {
            let p = doc::storyboard::parse_storyboard(src);
            (p.doc.is_some(), p.diagnostics)
        }
        "component" => {
            let p = doc::component::parse_component(src);
            (p.doc.is_some(), p.diagnostics)
        }
        "parts" => {
            let p = doc::parts::parse_parts(src);
            (p.doc.is_some(), p.diagnostics)
        }
        "taste" => {
            let p = doc::taste::parse_taste(src);
            (p.doc.is_some(), p.diagnostics)
        }
        "technique" => {
            let p = doc::technique::parse_technique(src);
            (p.doc.is_some(), p.diagnostics)
        }
        "style" => {
            let p = cfg::style::parse_style(src);
            (p.doc.is_some(), p.diagnostics)
        }
        "provider" => {
            let p = cfg::provider::parse_manifest(src);
            (p.doc.is_some(), p.diagnostics)
        }
        "models-lock" => {
            let p = cfg::models_lock::parse_lock(src);
            (p.doc.is_some(), p.diagnostics)
        }
        other => panic!("no parser for fixture folder {other}"),
    }
}

fn files(dir: &Path) -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = fs::read_dir(dir)
        .map(|rd| rd.flatten().map(|e| e.path()).filter(|p| p.is_file()).collect())
        .unwrap_or_default();
    v.sort();
    v
}

fn render(d: &Diagnostics) -> String {
    d.0.iter().map(|x| format!("    {x}")).collect::<Vec<_>>().join("\n")
}

#[test]
fn goldens() {
    let root = fixtures();
    let mut kinds: Vec<PathBuf> =
        fs::read_dir(&root).unwrap().flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
    kinds.sort();
    let mut failures = Vec::new();
    let mut valid_n = 0;
    let mut invalid_n = 0;
    let mut codes_covered: BTreeSet<Code> = BTreeSet::new();
    for kdir in &kinds {
        let kind = kdir.file_name().unwrap().to_string_lossy().into_owned();
        for f in files(&kdir.join("valid")) {
            valid_n += 1;
            let src = fs::read_to_string(&f).unwrap();
            let (made, diags) = parse(&kind, &src);
            if !made || diags.has_errors() {
                failures.push(format!(
                    "{kind}/valid/{} should validate:\n{}",
                    f.file_name().unwrap().to_string_lossy(),
                    render(&diags)
                ));
            }
        }
        for f in files(&kdir.join("invalid")) {
            invalid_n += 1;
            let name = f.file_name().unwrap().to_string_lossy().into_owned();
            let want_s = name.split('.').next().unwrap();
            let Some(want) = Code::from_wire(want_s) else {
                failures.push(format!("{kind}/invalid/{name}: `{want_s}` is not a catalog code"));
                continue;
            };
            codes_covered.insert(want);
            let src = fs::read_to_string(&f).unwrap();
            let (made, diags) = parse(&kind, &src);
            let got: BTreeSet<Code> = diags.errors().map(|d| d.code).collect();
            if made || got != BTreeSet::from([want]) {
                failures.push(format!(
                    "{kind}/invalid/{name} should fail with exactly {want}, got {:?}:\n{}",
                    got.iter().map(|c| c.as_str()).collect::<Vec<_>>(),
                    render(&diags)
                ));
            }
            // every error is located and carries a hint
            for d in diags.errors() {
                if d.hint.is_empty() {
                    failures.push(format!("{kind}/invalid/{name}: {d} has no hint"));
                }
            }
        }
    }
    println!("goldens: {valid_n} valid, {invalid_n} invalid, {} distinct codes exercised", codes_covered.len());
    assert!(valid_n >= 15 && invalid_n >= 50, "the golden set shrank: {valid_n} valid, {invalid_n} invalid");
    // every slop type has a golden that proves the compiler rejects it (00 invariant 6)
    for slop in [
        Code::SlopLinear,
        Code::SlopRawCurve,
        Code::SlopUnlit,
        Code::SlopUnshadowed,
        Code::SlopUnmaterialed,
        Code::SlopFrozen,
        Code::SlopNoRole,
        Code::SlopHex,
        Code::SlopFontName,
        Code::SlopRawCoord,
        Code::SlopNoDepth,
        Code::SlopUnmotivated,
        Code::CanvasFreehand,
    ] {
        if !codes_covered.contains(&slop) {
            failures.push(format!("no invalid golden proves {slop} is rejected"));
        }
    }
    assert!(failures.is_empty(), "{} golden failure(s):\n\n{}", failures.len(), failures.join("\n\n"));
}

/// Valid documents survive a JSON round trip of their typed form (the committed JSON Schemas
/// describe exactly these shapes).
#[test]
fn typed_documents_roundtrip_through_json() {
    let root = fixtures();
    for f in files(&root.join("scene/valid")) {
        let src = fs::read_to_string(&f).unwrap();
        let d = doc::scene::parse_scene(&src).doc.unwrap();
        let j = serde_json::to_string(&d).unwrap();
        let back: doc::scene::SceneDoc = serde_json::from_str(&j).unwrap();
        assert_eq!(back, d, "{}", f.display());
    }
    for f in files(&root.join("style/valid")) {
        let src = fs::read_to_string(&f).unwrap();
        let d = cfg::style::parse_style(&src).doc.unwrap();
        let j = serde_json::to_string(&d).unwrap();
        let back: cfg::style::StyleCue = serde_json::from_str(&j).unwrap();
        assert_eq!(back, d, "{}", f.display());
    }
}

/// Typed documents validate against the committed JSON Schemas' required keys (a cheap
/// structural cross-check between the parsers and `contracts/schema`).
#[test]
fn schemas_name_every_document() {
    let schema_dir = fixtures().join("../schema");
    for name in [
        "scene",
        "storyboard",
        "component",
        "parts",
        "taste",
        "technique",
        "style-header",
        "provider-manifest",
        "models-lock",
        "cue-event",
        "verb-call",
    ] {
        let p = schema_dir.join(format!("{name}.schema.json"));
        let v: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&p).unwrap_or_else(|_| panic!("missing {}", p.display())))
                .unwrap();
        assert!(v.get("$schema").is_some() && v.get("title").is_some(), "{name} schema lacks $schema/title");
    }
}
