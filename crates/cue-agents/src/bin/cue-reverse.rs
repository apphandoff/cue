//! `cue-reverse`: run the Toolsmith (`/reverse`, 08) from the command line.
//!
//! ```text
//! cue-reverse [--provider groq] [--model <id>] [--mode finished|pairs|tutorial|pack]
//!             [--target <slug>] [--budget <calls>] [--run <id>] <input…>
//! ```
//!
//! Each input is indexed first when it has no index yet (the sibling `cue-indexd`); proofs
//! render on the first input. The run lives in `~/.cue/reverse/<run>/`: `journal.jsonl` (the
//! sequenced events, one JSON line each, also echoed to stdout), `template/` (the draft the
//! interface's accept button copies to `templates/<slug>/`) and `frames/` (every proof).
//! Re-running with the same `--run` resumes it. `missing-capabilities.md` is `~/.cue`'s.
#![deny(clippy::todo, clippy::unimplemented, clippy::unwrap_used, clippy::panic)]

use std::path::{Path, PathBuf};

use cue_agents::paths::Paths;
use cue_agents::providers::main_provider;
use cue_agents::reverse::ModelBrain;
use cue_contracts::ids::{Name, SpaceId};
use cue_contracts::reverse::{ReverseInput, ReverseMode, ReverseRequest};
use cue_reverse::{Forge, ForgePaths, Journal};

fn arg(args: &mut Vec<String>, flag: &str) -> Option<String> {
    let i = args.iter().position(|a| a == flag)?;
    if i + 1 >= args.len() {
        return None;
    }
    let v = args.remove(i + 1);
    args.remove(i);
    Some(v)
}

fn ensure_indexed(paths: &Paths, media: &Path) -> Result<(), String> {
    let hash = cue_index::job::hash_file(media).map_err(|e| e.to_string())?;
    let dir = paths.index_root.join(hash.as_str());
    if cue_index::source::IndexTracks::load(&dir).is_ok() {
        return Ok(());
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let indexd = exe.with_file_name(if cfg!(windows) { "cue-indexd.exe" } else { "cue-indexd" });
    eprintln!("cue-reverse: indexing {} …", media.display());
    let st = std::process::Command::new(&indexd)
        .arg("index")
        .arg(media)
        .env("CUE_INDEX_DIR", &paths.index_root)
        .env("CUE_MODELS_DIR", &paths.models)
        .stdout(std::process::Stdio::null())
        .status()
        .map_err(|e| format!("{}: {e} (build it: cargo build -p cue-index --bin cue-indexd)", indexd.display()))?;
    if st.success() { Ok(()) } else { Err(format!("indexing {} did not finish ({st})", media.display())) }
}

fn run() -> Result<(), String> {
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let provider = arg(&mut args, "--provider").unwrap_or_else(|| "groq".into());
    let model = arg(&mut args, "--model");
    let mode = match arg(&mut args, "--mode").as_deref().unwrap_or("finished") {
        "finished" => ReverseMode::Finished,
        "pairs" => ReverseMode::Pairs,
        "tutorial" => ReverseMode::Tutorial,
        "pack" => ReverseMode::Pack,
        m => return Err(format!("--mode {m}: finished, pairs, tutorial or pack")),
    };
    let budget: u32 = arg(&mut args, "--budget").map_or(Ok(0), |b| b.parse().map_err(|_| format!("--budget {b}")))?;
    let target = arg(&mut args, "--target");
    let run_id = arg(&mut args, "--run");
    let inputs: Vec<PathBuf> = args.iter().map(PathBuf::from).collect();
    let first = inputs.first().ok_or("give at least one reference video")?.clone();
    let target = target
        .unwrap_or_else(|| cue_reverse::forge::slug(&first.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default()));
    let target = Name::parse(&target).map_err(|e| e.to_string())?;
    let run_id = run_id.unwrap_or_else(|| format!("{}-{}", target.as_str(), std::process::id()));
    let paths = Paths::from_env();
    for i in &inputs {
        ensure_indexed(&paths, i)?;
    }
    let dir = paths.home.join("reverse").join(&run_id);
    let forge_paths = ForgePaths {
        clip: first,
        index_root: paths.index_root.clone(),
        library: paths.repo.join("library"),
        draft: dir.join("template"),
        frames: dir.join("frames"),
        gaps: paths.home.join("missing-capabilities.md"),
    };
    let mut forge = Forge::open(forge_paths.clone(), target.clone()).map_err(|e| e.to_string())?;
    let mut journal = Journal::open(&dir, &run_id).map_err(|e| e.to_string())?;
    journal.listen(Box::new(|e| println!("{}", serde_json::to_string(e).unwrap_or_default())));
    let req = ReverseRequest {
        mode,
        inputs: inputs.iter().map(|p| ReverseInput { path: p.display().to_string(), note: None }).collect(),
        target: Some(target),
        budget,
    };
    let p = main_provider(&paths, &provider)?;
    let space = SpaceId::parse(&format!("reverse-{run_id}")).map_err(|e| e.to_string())?;
    let is_acp = cue_agents::providers::load_all(&paths)?.iter().any(|m| {
        m.provider.id.as_str() == provider && matches!(m.provider.kind, cue_contracts::cfg::provider::ProviderKind::Acp)
    });
    let mut brain: Box<dyn cue_reverse::Brain> = if is_acp {
        Box::new(cue_agents::reverse::AcpBrain::new(
            p,
            space,
            model,
            forge_paths,
            req.target.clone().ok_or("missing target")?,
            dir.clone(),
        )?)
    } else {
        Box::new(ModelBrain::new(p, space, model))
    };
    eprintln!("cue-reverse: run {run_id} in {}", dir.display());
    let template =
        pollster::block_on(cue_reverse::run(&req, &mut forge, &mut journal, &mut *brain)).map_err(|e| e.to_string())?;
    eprintln!("cue-reverse: template draft at {template}");
    Ok(())
}

fn main() {
    if let Err(e) = run() {
        eprintln!("cue-reverse: {e}");
        std::process::exit(1);
    }
}
