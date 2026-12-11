//! `cue-edit`: the moving-captions choreography harness.
//!
//! ```text
//! cue-edit sheet   <clip> [from to]                        Director Sheet JSON on stdout (optional window, secs)
//! cue-edit compile <clip> <plan.json> <scene.kdl>          plan -> scene, solver report on stdout
//! cue-edit strip   <clip> <plan.json> <out.jpg> [height] [beat:secs,...]
//! cue-edit sheet-motion <clip> <plan.json> <out.jpg> [height]   every beat as a row of 5 frames
//! cue-edit strip-kdl <clip> <scene.kdl> <out.jpg> <height> <beat:secs,...>   a hand-written scene
//! cue-edit export  <clip> <plan.json> <out.mp4>            1080x1920 H.264 with the source audio
//! cue-edit export-kdl <clip> <scene.kdl> <out.mp4>         a hand-written scene, exported
//! cue-edit sheet-kdl  <clip> <scene.kdl> <out.jpg> [height] [step] [cols]   a frame every `step`
//!                                                          seconds (default 0.25) in a grid
//! ```
//!
//! The index root is `CUE_INDEX_DIR`, the library `CUE_LIBRARY` (default `library`), the
//! template folder `CUE_TEMPLATE` (default `templates/moving-captions`).

use std::path::{Path, PathBuf};
use std::time::Instant;

use cue_harness::edit::{self, Plan};
use cue_harness::smoke::{Smoke, SmokeOpts};

fn env(k: &str, d: &str) -> PathBuf {
    PathBuf::from(std::env::var_os(k).unwrap_or_else(|| d.into()))
}

fn die(msg: impl std::fmt::Display) -> ! {
    eprintln!("cue-edit: {msg}");
    std::process::exit(1);
}

fn open(clip: &Path) -> Smoke {
    let opts = SmokeOpts {
        template: Some(env("CUE_TEMPLATE", "templates/moving-captions")),
        canvas: Some([1080, 1920]),
        real_beats: true,
    };
    Smoke::open_with(
        clip,
        &env("CUE_INDEX_DIR", "target/v1-smoke/index"),
        &env("CUE_LIBRARY", "library"),
        &env("CUE_PLUGINS", "target/v1-smoke/plugins"),
        &env("CUE_RES", "target/v1-smoke/res"),
        2.0,
        &opts,
    )
    .unwrap_or_else(|e| die(format!("open: {e}")))
}

fn plan(path: &str) -> Plan {
    let src = std::fs::read_to_string(path).unwrap_or_else(|e| die(format!("{path}: {e}")));
    serde_json::from_str(&src).unwrap_or_else(|e| die(format!("{path}: {e}")))
}

fn build(smoke: &Smoke, p: &Plan) -> (String, cue_doc::ir::Ir) {
    let t0 = Instant::now();
    let style = smoke.style().clone();
    let (body, report) = edit::compile(smoke, &style, p).unwrap_or_else(|e| die(e));
    let ir = smoke.compile_scene(&body).unwrap_or_else(|e| die(format!("compile:\n{e}")));
    eprintln!(
        "cue-edit: compiled {} beats in {:.2}s; solver clean: {}",
        p.beats.len(),
        t0.elapsed().as_secs_f64(),
        report.clean()
    );
    if !report.clean() {
        eprintln!("{}", serde_json::to_string(&report).unwrap_or_default());
    }
    (body, ir)
}

fn save_jpg(img: &image::RgbaImage, out: &str) {
    let rgb = image::DynamicImage::ImageRgba8(img.clone()).to_rgb8();
    rgb.save(out).unwrap_or_else(|e| die(format!("{out}: {e}")));
}

fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    let cmd = a.first().map(String::as_str).unwrap_or("");
    let need = |n: usize| {
        if a.len() < n {
            die("usage: see the header of cue-edit.rs (sheet|compile|strip|sheet-motion|export)");
        }
    };
    match cmd {
        "sheet" => {
            need(2);
            let smoke = open(Path::new(&a[1]));
            // optional window: `cue-edit sheet <media> [from_s to_s]`
            let window = match (a.get(2).and_then(|v| v.parse().ok()), a.get(3).and_then(|v| v.parse().ok())) {
                (Some(x), Some(y)) => Some((x, y)),
                _ => None,
            };
            println!("{}", serde_json::to_string(&edit::sheet(&smoke, window)).unwrap_or_default());
        }
        "compile" => {
            need(4);
            let smoke = open(Path::new(&a[1]));
            let p = plan(&a[2]);
            let style = smoke.style().clone();
            let (body, report) = edit::compile(&smoke, &style, &p).unwrap_or_else(|e| die(e));
            smoke.compile_scene(&body).unwrap_or_else(|e| die(format!("compile:\n{e}")));
            std::fs::write(&a[3], &body).unwrap_or_else(|e| die(e));
            println!("{}", serde_json::to_string_pretty(&report).unwrap_or_default());
        }
        "strip" => {
            need(4);
            let mut smoke = open(Path::new(&a[1]));
            let p = plan(&a[2]);
            let (_, ir) = build(&smoke, &p);
            let height = a.get(4).and_then(|h| h.parse().ok()).unwrap_or(540u32);
            let frames: Vec<(String, f64)> = match a.get(5) {
                Some(list) => list
                    .split(',')
                    .filter_map(|f| {
                        let (b, t) = f.split_once(':')?;
                        Some((b.to_owned(), t.parse().ok()?))
                    })
                    .collect(),
                None => p.beats.iter().take(6).map(|b| (b.beat.clone(), 0.6)).collect(),
            };
            let t0 = Instant::now();
            let img = smoke.strip(&ir, &frames, height).unwrap_or_else(|e| die(e));
            save_jpg(&img, &a[3]);
            eprintln!("cue-edit: strip of {} frames in {:.2}s", frames.len(), t0.elapsed().as_secs_f64());
        }
        "strip-kdl" => {
            // a hand-written scene (proof sheets): media, scene.kdl, out.jpg, height, b:secs,...
            need(5);
            let mut smoke = open(Path::new(&a[1]));
            let src = std::fs::read_to_string(&a[2]).unwrap_or_else(|e| die(format!("{}: {e}", a[2])));
            let ir = smoke.compile_scene(&src).unwrap_or_else(|e| die(e));
            let height = a[4].parse().unwrap_or(540u32);
            let frames: Vec<(String, f64)> = a
                .get(5)
                .map(|l| {
                    l.split(',')
                        .filter_map(|f| {
                            let (b, t) = f.split_once(':')?;
                            Some((b.to_owned(), t.parse().ok()?))
                        })
                        .collect()
                })
                .unwrap_or_default();
            let t0 = Instant::now();
            let img = smoke.strip(&ir, &frames, height).unwrap_or_else(|e| die(e));
            save_jpg(&img, &a[3]);
            eprintln!("cue-edit: strip of {} frames in {:.2}s", frames.len(), t0.elapsed().as_secs_f64());
        }
        "sheet-motion" => {
            need(4);
            let mut smoke = open(Path::new(&a[1]));
            let p = plan(&a[2]);
            let (_, ir) = build(&smoke, &p);
            let height = a.get(4).and_then(|h| h.parse().ok()).unwrap_or(360u32);
            let t0 = Instant::now();
            let mut rows = Vec::new();
            for b in &ir.beats {
                let len = (b.span.end.0 - b.span.start.0) as f64 / cue_contracts::time::Ticks::from_secs_f64(1.0).0 as f64;
                let frames: Vec<(String, f64)> =
                    [0.03, 0.12, 0.3, 0.6, 0.92].iter().map(|k| (b.id.as_str().to_owned(), k * len)).collect();
                rows.push(smoke.strip(&ir, &frames, height).unwrap_or_else(|e| die(e)));
            }
            let w = rows.iter().map(image::RgbaImage::width).max().unwrap_or(1);
            let gap = 6u32;
            let h = rows.iter().map(|r| r.height() + gap).sum::<u32>();
            let mut out = image::RgbaImage::from_pixel(w, h.max(1), image::Rgba([12, 12, 14, 255]));
            let mut y = 0i64;
            for r in &rows {
                image::imageops::overlay(&mut out, r, 0, y);
                y += i64::from(r.height() + gap);
            }
            save_jpg(&out, &a[3]);
            eprintln!("cue-edit: motion sheet of {} beats in {:.2}s", rows.len(), t0.elapsed().as_secs_f64());
        }
        "export" => {
            need(4);
            let mut smoke = open(Path::new(&a[1]));
            let p = plan(&a[2]);
            let (scene, ir) = build(&smoke, &p);
            let kdl = Path::new(&a[3]).with_extension("kdl");
            let _ = std::fs::write(&kdl, scene);
            let t0 = Instant::now();
            smoke.export(&ir, Path::new(&a[3])).unwrap_or_else(|e| die(format!("export: {e}")));
            eprintln!("cue-edit: exported {} in {:.1}s", a[3], t0.elapsed().as_secs_f64());
        }
        "export-kdl" => {
            need(4);
            let mut smoke = open(Path::new(&a[1]));
            let src = std::fs::read_to_string(&a[2]).unwrap_or_else(|e| die(format!("{}: {e}", a[2])));
            let ir = smoke.compile_scene(&src).unwrap_or_else(|e| die(e));
            let t0 = Instant::now();
            smoke.export(&ir, Path::new(&a[3])).unwrap_or_else(|e| die(format!("export: {e}")));
            eprintln!("cue-edit: exported {} in {:.1}s", a[3], t0.elapsed().as_secs_f64());
        }
        "sheet-kdl" => {
            // the whole timeline sampled every `step` seconds: what a reviewer scrubs through
            need(4);
            let mut smoke = open(Path::new(&a[1]));
            let src = std::fs::read_to_string(&a[2]).unwrap_or_else(|e| die(format!("{}: {e}", a[2])));
            let ir = smoke.compile_scene(&src).unwrap_or_else(|e| die(e));
            let height = a.get(4).and_then(|h| h.parse().ok()).unwrap_or(320u32);
            let step: f64 = a.get(5).and_then(|h| h.parse().ok()).unwrap_or(0.25);
            let cols: usize = a.get(6).and_then(|h| h.parse().ok()).unwrap_or(12);
            let sec = |t: cue_contracts::time::Ticks| t.as_secs_f64();
            let end = ir.beats.last().map_or(0.0, |b| sec(b.span.end));
            let mut frames: Vec<(String, f64)> = Vec::new();
            let mut t = 0.0;
            while t < end - 1e-6 {
                if let Some(b) = ir.beats.iter().find(|b| sec(b.span.start) <= t + 1e-9 && t < sec(b.span.end)) {
                    frames.push((b.id.as_str().to_owned(), t - sec(b.span.start)));
                }
                t += step;
            }
            let t0 = Instant::now();
            let mut rows = Vec::new();
            for chunk in frames.chunks(cols.max(1)) {
                rows.push(smoke.strip(&ir, chunk, height).unwrap_or_else(|e| die(e)));
            }
            let w = rows.iter().map(image::RgbaImage::width).max().unwrap_or(1);
            let gap = 4u32;
            let h = rows.iter().map(|r| r.height() + gap).sum::<u32>();
            let mut out = image::RgbaImage::from_pixel(w, h.max(1), image::Rgba([12, 12, 14, 255]));
            let mut y = 0i64;
            for r in &rows {
                image::imageops::overlay(&mut out, r, 0, y);
                y += i64::from(r.height() + gap);
            }
            save_jpg(&out, &a[3]);
            eprintln!("cue-edit: {} frames every {step}s in {:.1}s", frames.len(), t0.elapsed().as_secs_f64());
        }
        _ => die("usage: cue-edit sheet|compile|strip|strip-kdl|sheet-motion|sheet-kdl|export|export-kdl ..."),
    }
}
