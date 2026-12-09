//! P4 acceptance (11 §5): every craft-kit primitive (01 §9), every rig verb (01 §6) and every
//! material preset (01 §8.1) renders its benchmark moment (05 §4) from hand-written KDL with
//! zero warnings, on the real GPU, bit-identically twice, alive in time.
//!
//! Frames go to `target/cue-frames/kit/` for a human look; each check is a few small renders.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

#[path = "../../cue-doc/tests/common/mod.rs"]
mod common;

use std::path::{Path, PathBuf};
use std::time::Instant;

use common::*;
use cue_contracts::ids::{ContentHash, MediaRef, ResRef};
use cue_contracts::index::BeatRecord;
use cue_contracts::media::{CpuFrame, FrameDesc, PixelFormat};
use cue_contracts::time::Ticks;
use cue_core::compositor::{Engine, Media, load_png};
use cue_core::solver::NoTracks;
use cue_core::tiles::InputIdentity;
use cue_doc::compile::DocCompiler;
use cue_doc::resolve::{Ctx, Registry};

const W: u32 = 216;
const H: u32 = 384;

struct KitMedia;

fn asset(rel: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/assets").join(rel)
}

impl InputIdentity for KitMedia {
    fn media_identity(&self, _m: &MediaRef) -> Option<ContentHash> {
        std::fs::read(asset("footage/frame.png")).ok().map(|b| ContentHash::of(&b))
    }
}

impl Media for KitMedia {
    fn footage(&self, _m: &MediaRef, _t: Ticks) -> Option<CpuFrame> {
        load_png(&asset("footage/frame.png")).ok()
    }
    fn depth(&self, _m: &MediaRef, _t: Ticks) -> Option<CpuFrame> {
        // the fixture frame has no depth plane
        None
    }
    fn matte(&self, _m: &MediaRef, _t: Ticks) -> Option<CpuFrame> {
        let f = load_png(&asset("footage/matte.png")).ok()?;
        let data: Vec<u8> = f.data.as_chunks::<4>().0.iter().map(|p| p[0]).collect();
        Some(CpuFrame {
            desc: FrameDesc { w: f.desc.w, h: f.desc.h, format: PixelFormat::R8 },
            stride: f.desc.w,
            pts: Ticks::ZERO,
            data,
        })
    }
    fn part_texture(&self, set: &ResRef, file: &str) -> Option<CpuFrame> {
        let rel = set.as_str().strip_prefix("@res:")?;
        let stem = file.split('.').next()?;
        load_png(&asset(rel).join(format!("{stem}.png"))).ok()
    }
}

/// `n` beats of four words each, 2.6 s apart.
fn kit_records(n: usize) -> Vec<BeatRecord> {
    let tracked = ["subject.head", "subject.face", "subject.chest", "subject.torso", "subject.silhouette"];
    (0..n)
        .map(|i| {
            beat(
                &format!("b{:02}", i + 1),
                1.0 + 2.6 * i as f64,
                &[("one", 0.5, true), ("two", 0.5, false), ("three", 0.6, true), ("four", 0.6, false)],
                10 + 10 * i as u32,
                &tracked,
                &[("top-right", 36.0)],
            )
        })
        .collect()
}

const HEADER: &str = "cue version=1 canvas=\"1080x1920\" fps=30 template=\"@raw\"\n\ntimeline {\n    source \"clip_a\" media=\"blob:4b227777d4dd1fc61c6f884f48641d02b4d121d3fd328cb08b5531fcacdabf8a\" in=\"00:00:00.000\" out=\"00:01:30.000\"\n    cut grid=\"words\" pacing=\"snappy\"\n}\n";

/// The kit benchmark: one beat per primitive, written by hand, no coordinates anywhere.
const KIT: [(&str, &str); 13] = [
    ("tape-label", r#"component "b01.tag" use="tape-label" anchor="frame.center" {
        slots text="NEW RULE"
        dials tilt=-4
    }"#),
    ("odometer", r#"component "b02.count" use="odometer" anchor="frame.center" {
        slots number="1,250" from="0"
    }"#),
    ("frame-wrap", r#"component "b03.frame" use="frame-wrap" anchor="frame.center" {
        slots image="@res:paintings/the-monk" finish="gold"
    }"#),
    ("particles-air", r#"component "b04.air" use="particles-air" anchor="frame.center" band="air" {
        slots kind="dust"
        dials density=0.8
    }"#),
    ("graph-line", r#"component "b05.graph" use="graph-line" anchor="frame.center" {
        slots series="1|1.4|1.2|2.6|3.1|5.8" label="+480%"
    }"#),
    ("type-cursor", r#"component "b06.search" use="type-cursor" anchor="frame.center" {
        slots text="how to focus" select="focus"
        dials cps=24
    }"#),
    ("orbit-ring", r#"component "b07.orbit" use="orbit-ring" anchor="frame.center" {
        slots {
            center "ME"
            badges "Sleep" "Train" "Read" "Fast"
        }
        dials rings=2
    }"#),
    ("diagram-morph", r#"component "b08.triad" use="diagram-morph" anchor="frame.center" {
        slots {
            points "Coherence" "Significance" "Purpose"
        }
    }"#),
    ("matrix-2x2", r#"component "b09.grid" use="matrix-2x2" anchor="frame.center" {
        slots {
            cells "Urgent" "Plan" "Delegate" "Drop"
            meter "4" "2" "3"
        }
        slots x-axis="Importance" y-axis="Urgency"
    }"#),
    ("callout-measure", r#"component "b10.measure" use="callout-measure" anchor="frame.center" {
        slots {
            labels "18 cm" "1.4 kg"
        }
    }"#),
    ("timeline-rail", r#"component "b11.rail" use="timeline-rail" anchor="frame.center" {
        slots {
            events "1969 Moon" "1989 Web" "2007 Phone" "2023 Models"
            cards "@res:props/torn-photo" "@res:props/torn-photo-b" "@res:props/torn-photo" "@res:props/torn-photo-b"
        }
    }"#),
    ("path-draw", r#"component "b12.ribbon" use="path-draw" anchor="frame.center" {
        slots path="s-curve" label="the long way"
    }"#),
    ("halo-dial", r#"component "b13.halo" use="halo-dial" anchor="subject.head" side="behind" {
        dials ticks=48
    }"#),
];

fn doc(beats: &[String]) -> String {
    let mut s = HEADER.to_owned();
    for b in beats {
        s.push('\n');
        s.push_str(b);
        s.push('\n');
    }
    s
}

fn kit_beat(i: usize, body: &str) -> String {
    format!("beat \"b{:02}\" archetype=\"raw\" {{\n    {body}\n}}", i + 1)
}

struct Bench {
    engine: Engine,
    lib: cue_doc::Library,
    style: cue_contracts::cfg::style::StyleCue,
    res: FileRes,
    reg: Registry,
}

impl Bench {
    fn new() -> Bench {
        let mut reg = Registry::with_kit();
        assert_eq!(reg.components.len(), 13, "all thirteen manifests register");
        reg.add(&fixture("component/valid/mind-open.kdl")).unwrap();
        Bench {
            engine: Engine::new(&root().join("library")).expect("a GPU adapter and the library"),
            lib: library(),
            style: raw_style(),
            res: FileRes::new(),
            reg,
        }
    }

    /// Compile with zero errors and zero warnings.
    fn compile(&self, src: &str, records: &[BeatRecord]) -> cue_doc::Ir {
        let ctx = Ctx { lib: &self.lib, style: &self.style, records, res: &self.res, registry: &self.reg };
        let out = DocCompiler::new().compile_src(src, &ctx, 0).unwrap_or_else(|d| panic!("{d:#?}\n{src}"));
        assert!(out.warnings.0.is_empty(), "warnings: {:#?}", out.warnings);
        out.ir
    }

    fn frame(&mut self, ir: &cue_doc::Ir, beat: &str, into: f64) -> cue_core::compositor::Frame {
        let b = ir.beats.iter().find(|b| b.id.as_str() == beat).unwrap();
        let tpf = ir.fps.ticks_per_frame();
        let f = (b.span.start.0 + ((b.span.end.0 - b.span.start.0) as f64 * into) as i64) / tpf;
        let fr = self.engine.render(ir, f, W, H, &KitMedia, &NoTracks).unwrap();
        assert!(fr.warnings.is_empty(), "{beat}: render warnings {:?}", fr.warnings);
        fr
    }
}

fn save(name: &str, f: &cue_core::compositor::Frame) {
    let dir = root().join("target/cue-frames/kit");
    std::fs::create_dir_all(&dir).unwrap();
    let file = std::fs::File::create(dir.join(format!("{name}.png"))).unwrap();
    let mut enc = png::Encoder::new(std::io::BufWriter::new(file), f.pixels.desc.w, f.pixels.desc.h);
    enc.set_color(png::ColorType::Rgba);
    enc.set_depth(png::BitDepth::Eight);
    enc.write_header().unwrap().write_image_data(&f.pixels.data).unwrap();
}

/// Mean absolute per-channel difference of two frames (0..255).
fn diff(a: &cue_core::compositor::Frame, b: &cue_core::compositor::Frame) -> f64 {
    let s: u64 = a.pixels.data.iter().zip(&b.pixels.data).map(|(x, y)| u64::from(x.abs_diff(*y))).sum();
    s as f64 / a.pixels.data.len() as f64
}

#[test]
fn p4_every_kit_primitive_renders_its_benchmark_moment() {
    let t0 = Instant::now();
    let mut bench = Bench::new();
    let records = kit_records(KIT.len());
    let with: Vec<String> = KIT.iter().enumerate().map(|(i, (_, b))| kit_beat(i, b)).collect();
    let ir = bench.compile(&doc(&with), &records);
    // the same document without any primitive: what the footage alone looks like
    let bare: Vec<String> = (0..KIT.len()).map(|i| kit_beat(i, "")).collect();
    let bare_ir = bench.compile(&doc(&bare), &records);
    let mut report = Vec::new();
    for (i, (name, _)) in KIT.iter().enumerate() {
        let beat = format!("b{:02}", i + 1);
        let mid = bench.frame(&ir, &beat, 0.55);
        bench.engine.clear_tiles();
        let again = bench.frame(&ir, &beat, 0.55);
        assert_eq!(mid.hash, again.hash, "{name}: deterministic (00 invariant 3)");
        let early = bench.frame(&ir, &beat, 0.12);
        let late = bench.frame(&ir, &beat, 0.9);
        assert_ne!(early.hash, late.hash, "{name}: alive in time");
        let base = bench.frame(&bare_ir, &beat, 0.55);
        let d = diff(&mid, &base);
        assert!(d > 0.2, "{name}: the primitive draws (mean diff {d:.3} vs footage alone)");
        for (tag, f) in [("a", &early), ("b", &mid), ("c", &late)] {
            save(&format!("{beat}-{name}-{tag}"), f);
        }
        report.push(format!("{name}: Δ {d:.2} · {}", &mid.hash.0[..12]));
    }
    eprintln!("P4_KIT {} primitives in {:.1} s\n  {}", KIT.len(), t0.elapsed().as_secs_f64(), report.join("\n  "));
}

#[test]
fn p4_rig_verbs_move_parts_from_one_line_each() {
    let mut bench = Bench::new();
    let records = kit_records(5);
    let part = |id: &str, name: &str, z: &str, verb: &str| {
        format!(
            "part \"{id}\" set=\"@res:parts/calm-head\" name=\"{name}\" material=\"chalk-ink\" z=\"{z}\" anchor=\"frame.center\" {{\n        {verb}\n    }}"
        )
    };
    let still = |id: &str, name: &str, z: &str| {
        format!("part \"{id}\" set=\"@res:parts/calm-head\" name=\"{name}\" material=\"chalk-ink\" z=\"{z}\" anchor=\"frame.center\"")
    };
    let verbs = [
        ("hinge", "lid", "hinge pivot=\"lid.hinge\" angle=-38 curve=\"smart-overshoot\" at=\"b01.word(2).stress\""),
        ("float", "brain", "float amp=0.015 freq=0.45"),
        ("snap_to_socket", "brain", "snap_to_socket from=\"brain.center\" to=\"head_base.eye-socket\" curve=\"snap-settle\" at=\"b03.word(2).stress\""),
        ("mask_fill", "head_base", "mask_fill gradient=\"accent>accent-2\" level=\"0..0.8\" edge=\"cloud\" curve=\"molten\" at=\"b04.start\""),
        ("split_wipe", "head_base", "split_wipe axis=\"x\" at=0.5 a=\"ink\" b=\"accent-2\" curve=\"glide\" at=\"b05.word(2).stress\""),
    ];
    let beats: Vec<String> = verbs
        .iter()
        .enumerate()
        .map(|(i, (_, name, verb))| {
            let b = format!("b{:02}", i + 1);
            let base = if *name == "head_base" { String::new() } else { still(&format!("{b}.head"), "head_base", "subject") };
            kit_beat(i, &format!("{base}\n    {}", part(&format!("{b}.rig"), name, "subject+0.01", verb)))
        })
        .collect();
    let ir = bench.compile(&doc(&beats), &records);
    for (i, (verb, _, _)) in verbs.iter().enumerate() {
        let beat = format!("b{:02}", i + 1);
        let early = bench.frame(&ir, &beat, 0.02);
        let late = bench.frame(&ir, &beat, 0.95);
        bench.engine.clear_tiles();
        let late2 = bench.frame(&ir, &beat, 0.95);
        assert_eq!(late.hash, late2.hash, "{verb}: deterministic");
        let d = diff(&early, &late);
        assert!(d > 0.05, "{verb}: the part moved or repainted (Δ {d:.3})");
        save(&format!("rig-{verb}-a"), &early);
        save(&format!("rig-{verb}-b"), &late);
        eprintln!("P4_RIG {verb}: Δ {d:.2}");
    }
}

#[test]
fn p4_material_presets_lock_a_part_to_the_palette_five_ways() {
    let mut bench = Bench::new();
    let records = kit_records(5);
    let mats = ["riso", "halftone", "stipple", "chalk-ink", "flat"];
    let beats: Vec<String> = mats
        .iter()
        .enumerate()
        .map(|(i, m)| {
            kit_beat(
                i,
                &format!(
                    "part \"b{:02}.head\" set=\"@res:parts/calm-head\" name=\"head_base\" material=\"{m}\" z=\"subject\" anchor=\"frame.center\"",
                    i + 1
                ),
            )
        })
        .collect();
    let ir = bench.compile(&doc(&beats), &records);
    let mut hashes = Vec::new();
    let mut frames = Vec::new();
    for (i, m) in mats.iter().enumerate() {
        let f = bench.frame(&ir, &format!("b{:02}", i + 1), 0.5);
        save(&format!("material-{m}"), &f);
        hashes.push(f.hash.0.clone());
        frames.push(f);
    }
    for i in 0..mats.len() {
        for j in i + 1..mats.len() {
            let d = diff(&frames[i], &frames[j]);
            assert!(d > 0.2, "{} vs {}: materials must look different (Δ {d:.3})", mats[i], mats[j]);
        }
    }
    eprintln!("P4_MATERIALS {} distinct presets", mats.len());
}

