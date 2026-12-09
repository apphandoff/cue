//! `cue-craft <jobs.json> [res-root] [curves-dir]`: run craft jobs (one job or an array) and
//! print each result as JSON. Outputs go under `res-root` (default `target/v1-smoke/res`), new
//! curves into `curves-dir` (default `<res-root>/curves`); the library at `CUE_LIBRARY`
//! (default `library`) is what fits are matched against.
#![deny(clippy::todo, clippy::unimplemented)]

use std::path::PathBuf;

use cue_contracts::craft::CraftJob;
use cue_harness::craft::{CraftCtx, run};

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(file) = args.first() else {
        eprintln!("usage: cue-craft <jobs.json> [res-root] [curves-dir]");
        std::process::exit(2);
    };
    let src = std::fs::read_to_string(file).unwrap_or_else(|e| {
        eprintln!("{file}: {e}");
        std::process::exit(2);
    });
    let jobs: Vec<CraftJob> = match serde_json::from_str::<Vec<CraftJob>>(&src) {
        Ok(v) => v,
        Err(_) => match serde_json::from_str::<CraftJob>(&src) {
            Ok(j) => vec![j],
            Err(e) => {
                eprintln!("{file}: {e}");
                std::process::exit(2);
            }
        },
    };
    let res_root = PathBuf::from(args.get(1).map_or("target/v1-smoke/res", String::as_str));
    let curves_dir = args.get(2).map_or_else(|| res_root.join("curves"), PathBuf::from);
    let lib_dir = std::env::var("CUE_LIBRARY").unwrap_or_else(|_| "library".into());
    let library = cue_doc::library::Library::load(std::path::Path::new(&lib_dir)).unwrap_or_else(|e| {
        eprintln!("library: {e:?}");
        std::process::exit(2);
    });
    let cx = CraftCtx { res_root, curves_dir, library: &library, tracks: None, db: None };
    let mut failed = false;
    for j in &jobs {
        match run(j, &cx) {
            Ok(r) => println!("{}", serde_json::to_string(&r).unwrap_or_default()),
            Err(e) => {
                failed = true;
                eprintln!("{}: {e}", j.name().as_str());
            }
        }
    }
    if failed {
        std::process::exit(1);
    }
}
