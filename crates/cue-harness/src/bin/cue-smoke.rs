//! `cue-smoke <clip> <body.kdl> <beat:into,...> <out dir> [height]`: render a few frames of a
//! scene body on an indexed clip with synthetic beats (v1 smoke checks). The index root is
//! `CUE_INDEX_DIR` (default `target/v1-smoke/index`), plugins resolve from `CUE_PLUGINS`
//! (default `target/v1-smoke/plugins`), the library from `CUE_LIBRARY` (default `library`).

use std::path::PathBuf;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.len() < 4 {
        eprintln!("usage: cue-smoke <clip> <body.kdl> <beat:into,...> <out dir> [height]");
        std::process::exit(2);
    }
    let env = |k: &str, d: &str| PathBuf::from(std::env::var_os(k).unwrap_or_else(|| d.into()));
    let body = match std::fs::read_to_string(&args[1]) {
        Ok(b) => b,
        Err(e) => {
            eprintln!("{}: {e}", args[1]);
            std::process::exit(2);
        }
    };
    let frames: Vec<(String, f64)> = args[2]
        .split(',')
        .filter_map(|f| {
            let (b, t) = f.split_once(':')?;
            Some((b.to_owned(), t.parse().ok()?))
        })
        .collect();
    let height = args.get(4).and_then(|h| h.parse().ok()).unwrap_or(960u32);
    let name = PathBuf::from(&args[1]).file_stem().map_or_else(|| "smoke".into(), |s| s.to_string_lossy().into_owned());
    let t0 = std::time::Instant::now();
    let mut smoke = match cue_harness::smoke::Smoke::open(
        &PathBuf::from(&args[0]),
        &env("CUE_INDEX_DIR", "target/v1-smoke/index"),
        &env("CUE_LIBRARY", "library"),
        &env("CUE_PLUGINS", "target/v1-smoke/plugins"),
        &env("CUE_RES", "target/v1-smoke/res"),
        2.0,
    ) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("open: {e}");
            std::process::exit(1);
        }
    };
    if let Ok(l) = std::env::var("CUE_LUT")
        && !l.is_empty()
    {
        smoke.grade(&l);
    }
    if std::env::var("CUE_CRITIC").is_ok_and(|v| v == "1") {
        match smoke.critique(&body) {
            Ok(f) => {
                for x in f {
                    eprintln!("critic: {}", serde_json::to_string(&x).unwrap_or_default());
                }
            }
            Err(e) => eprintln!("critic: {e}"),
        }
    }
    let fr: Vec<(&str, f64)> = frames.iter().map(|(b, t)| (b.as_str(), *t)).collect();
    match smoke.shots(&body, &fr, height, &PathBuf::from(&args[3]), &name) {
        Ok(paths) => {
            for p in paths {
                println!("{}", p.display());
            }
            eprintln!("cue-smoke: {} frames in {:.1}s", fr.len(), t0.elapsed().as_secs_f64());
        }
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    }
}
