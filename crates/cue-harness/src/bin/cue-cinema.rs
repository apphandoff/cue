//! Batch editor for indexed footage. Reads typed editor calls and persists the compiled scene.
#![deny(clippy::todo, clippy::unimplemented)]
use cue_contracts::verbs::{RenderMode, VerbCall};
use cue_harness::smoke::Smoke;
use std::{path::Path, time::Instant};
fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = std::env::args().skip(1).collect();
    let [clip, index, calls, out] = args.as_slice() else {
        return Err("cue-cinema CLIP INDEX CALLS.json OUT_DIR".into());
    };
    let mut commands: Vec<VerbCall> = serde_json::from_slice(&std::fs::read(calls)?)?;
    let Some(VerbCall::Render(render)) = commands.pop() else { return Err("last call must be render".into()) };
    if !render.beats.is_empty() {
        return Err("batch export requires the complete timeline".into());
    }
    let mut edits = Vec::new();
    for cmd in commands {
        let VerbCall::Place(p) = cmd else { return Err("expected place".into()) };
        edits.push(p);
    }
    let dir = Path::new(out);
    std::fs::create_dir_all(dir)?;
    let mut editor =
        Smoke::open(Path::new(clip), Path::new(index), Path::new("library"), Path::new("templates/arthur"), dir, 2.)?;
    editor.grade("resources/luts/warm-gallery.cube");
    let (src, ir) = editor.place_all(&edits)?;
    std::fs::write(dir.join("scene.kdl"), src)?;
    eprintln!("{} calls, {} frames", edits.len() + 1, ir.frames);
    let start = Instant::now();
    match render.mode {
        RenderMode::Draft => {
            for a in &edits {
                let img = editor.render(&ir, a.beat.as_str(), 0.5, ir.canvas[1])?;
                img.save(dir.join(format!("{}-{}.png", a.beat, a.component)))?;
                eprintln!("{} at {:.2}s", a.component, start.elapsed().as_secs_f64());
            }
        }
        RenderMode::Final => editor.export(&ir, &dir.join("render.mp4"))?,
    }
    eprintln!("rendered in {:.2}s", start.elapsed().as_secs_f64());
    Ok(())
}
