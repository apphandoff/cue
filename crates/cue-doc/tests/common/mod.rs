//! Shared fixtures for cue-doc tests: the real library, real styles, file-backed resources with
//! real content hashes, and index beat records shaped exactly like `cue-index` writes them.
#![allow(dead_code, clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::fs;
use std::path::{Path, PathBuf};

use cue_contracts::cfg::style::{StyleCue, parse_style};
use cue_contracts::doc::node::ImageRef;
use cue_contracts::doc::parts::{PartSet, parse_parts};
use cue_contracts::ids::{Anchor, BeatId, ContentHash, ResRef, WordId};
use cue_contracts::index::{
    BeatRecord, Breath, Busy, Energy, Framing, FreeZone, Headroom, Level, Peak, SecSpan, SubjectRec, WordRec,
};
use cue_doc::ir::ResolvedRes;
use cue_doc::library::Library;
use cue_doc::resolve::{Registry, Resources};

pub fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

pub fn library() -> Library {
    Library::load(&root().join("library")).unwrap()
}

pub fn style(name: &str) -> StyleCue {
    let src =
        fs::read_to_string(root().join("contracts/fixtures/style/valid").join(format!("{name}.style.cue"))).unwrap();
    let p = parse_style(&src);
    assert!(p.ok(), "{:?}", p.diagnostics);
    p.doc.unwrap()
}

pub fn raw_style() -> StyleCue {
    let src = fs::read_to_string(root().join("library/raw.style.cue")).unwrap();
    let p = parse_style(&src);
    assert!(p.ok(), "{:?}", p.diagnostics);
    p.doc.unwrap()
}

pub fn fixture(rel: &str) -> String {
    fs::read_to_string(root().join("contracts/fixtures").join(rel)).unwrap()
}

/// Resources backed by files under `tests/assets/<kind>/<slug>.png`, hashed from their bytes.
pub struct FileRes {
    pub dir: PathBuf,
}

impl FileRes {
    pub fn new() -> Self {
        Self { dir: root().join("crates/cue-doc/tests/assets") }
    }
    fn png(&self, rel: &str) -> Option<ResolvedRes> {
        let p = self.dir.join(rel);
        let bytes = fs::read(&p).ok()?;
        // PNG IHDR: width and height at bytes 16..24
        let w = u32::from_be_bytes(bytes.get(16..20)?.try_into().ok()?);
        let h = u32::from_be_bytes(bytes.get(20..24)?.try_into().ok()?);
        Some(ResolvedRes { hash: ContentHash::of(&bytes), path: p.display().to_string(), w, h, alpha: true })
    }
}

impl Resources for FileRes {
    fn image(&self, r: &ImageRef) -> Option<ResolvedRes> {
        let rel = match r {
            ImageRef::Res { res } => res.as_str().strip_prefix("@res:")?.to_owned(),
            ImageRef::Asset { asset } => asset.as_str().strip_prefix("@asset:")?.to_owned(),
        };
        self.png(&format!("{rel}.png"))
    }
    fn vector(&self, r: &ResRef) -> Option<ResolvedRes> {
        self.png(&format!("{}.png", r.as_str().strip_prefix("@res:")?))
    }
    fn part_set(&self, r: &ResRef) -> Option<PartSet> {
        let rel = r.as_str().strip_prefix("@res:")?;
        let src = fs::read_to_string(self.dir.join(rel).join("parts.kdl")).ok()?;
        parse_parts(&src).doc
    }
    fn template_file(&self, rel: &str) -> Option<ResolvedRes> {
        let p = self.dir.join("template").join(rel);
        let bytes = fs::read(&p).ok()?;
        Some(ResolvedRes { hash: ContentHash::of(&bytes), path: p.display().to_string(), w: 0, h: 0, alpha: false })
    }
}

fn word(id: u32, text: &str, start: f64, end: f64, stress: Option<f64>) -> WordRec {
    WordRec {
        id: WordId::parse(&format!("w{id:04}")).unwrap(),
        text: text.into(),
        t: SecSpan { start, end },
        stress_st: stress,
        stress_at: stress.map(|_| start + (end - start) * 0.3),
        pause_after: false,
    }
}

/// One beat record. `words` are (text, duration, stressed) laid end to end from `start`.
pub fn beat(
    id: &str,
    start: f64,
    words: &[(&str, f64, bool)],
    first_word_id: u32,
    anchors: &[&str],
    zones: &[(&str, f64)],
) -> BeatRecord {
    let mut t = start;
    let mut ws = Vec::new();
    for (i, (w, d, s)) in words.iter().enumerate() {
        ws.push(word(first_word_id + i as u32, w, t, t + d, s.then_some(7.0)));
        t += d + 0.04;
    }
    let peak = ws.iter().find(|w| w.stress_st.is_some()).map(|w| Peak {
        word: w.id.clone(),
        at: w.stress_at.unwrap_or(w.t.start),
        strength: 0.8,
    });
    BeatRecord {
        beat: BeatId::parse(id).unwrap(),
        t: SecSpan { start, end: t },
        shot: "s01".into(),
        speaker: None,
        words: ws,
        pause_before_ms: 120,
        peak,
        energy: Energy::RiseHit,
        breath: Breath { after: true, dramatic: false },
        subject: Some(SubjectRec {
            framing: Framing::MCU,
            face_h: 0.34,
            pos: "center-left".into(),
            moving: "sway-left slow".into(),
        }),
        free: zones
            .iter()
            .map(|(n, a)| FreeZone {
                name: (*n).into(),
                area_pct: *a,
                rect: [0.55, 0.1, 0.4, 0.3],
                contrast_light: 6.0,
                contrast_dark: 3.1,
            })
            .collect(),
        busy: Busy { bg: Level::Low, motion: Level::Low, contrast_at_free: Level::High },
        headroom: Headroom { value: 0.78, reasons: "clean wall right, static camera, large face".into() },
        eyes: None,
        matte_unstable: vec![],
        anchors: anchors.iter().map(|a| Anchor::parse(a).unwrap()).collect(),
        hits: vec![],
    }
}

/// Records for the arthur fixtures: b05, b06, b07, b11.
pub fn records() -> Vec<BeatRecord> {
    let tracked =
        ["subject.head", "subject.face", "subject.chest", "subject.torso", "subject.hand.r", "subject.silhouette"];
    vec![
        beat(
            "b05",
            8.0,
            &[("it", 0.15, false), ("takes", 0.3, true), ("three", 0.3, true), ("seconds", 0.5, false)],
            90,
            &tracked,
            &[("top-right", 38.0), ("right", 30.0)],
        ),
        beat(
            "b06",
            10.0,
            &[("and", 0.2, false), ("then", 0.3, false), ("they", 0.25, false), ("scroll", 0.45, true)],
            120,
            &tracked,
            &[("top-right", 35.0)],
        ),
        beat(
            "b07",
            12.4,
            &[("the", 0.2, false), ("problem", 0.5, true), ("is", 0.2, false), ("attention", 0.7, true)],
            140,
            &tracked,
            &[("top-right", 38.0), ("right", 30.0)],
        ),
        beat(
            "b11",
            15.0,
            &[("calm", 0.4, true), ("your", 0.2, false), ("mind", 0.6, true)],
            160,
            &tracked,
            &[("top-right", 33.0)],
        ),
    ]
}

pub fn registry(names: &[&str]) -> Registry {
    let mut r = Registry::default();
    for n in names {
        let src = fixture(&format!("component/valid/{n}.kdl"));
        r.add(&src).unwrap_or_else(|d| panic!("{n}: {d:?}"));
    }
    r
}

pub const HEADER: &str = "cue version=1 canvas=\"1080x1920\" fps=30 template=\"arthur@3\"\n\ntimeline {\n    source \"clip_a\" media=\"blob:4b227777d4dd1fc61c6f884f48641d02b4d121d3fd328cb08b5531fcacdabf8a\" in=\"00:00:00.000\" out=\"00:00:30.000\"\n    cut grid=\"words\" pacing=\"snappy\"\n}\n";
