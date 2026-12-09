//! `cue-indexd`: the index worker, a separate process so a crash in a model runtime never takes
//! the editor down (02 §2). Jobs are resumable: each stage commits atomically, and a restarted
//! worker continues from the last finished stage.
//!
//! Modes:
//! - `cue-indexd index <media> [--job <id>]`: run one job to the end, one JSON progress line per
//!   update on stdout; exit 0 when every stage is done, 3 when some stage is deferred or failed.
//! - `cue-indexd matte <media> <from s> <to s>`: compute the subject matte of that span of an
//!   indexed media (mattes are otherwise lazy: [`cue_index::matte`]); exit 0 when it exists.
//! - `cue-indexd serve`: JSON lines on stdin (`{"cmd":"index","job":"j1","path":"…"}`,
//!   `{"cmd":"matte","job":"m1","path":"…","from":3.2,"to":5.9}`, `{"cmd":"cancel","job":"j1"}`,
//!   `{"cmd":"shutdown"}`), events on stdout
//!   (`{"event":"index.progress",…}`, `{"event":"index.ready","job":"j1"}`,
//!   `{"event":"index.error","job":"j1","error":"…"}`). Jobs run one at a time, in order.
//!
//! `CUE_INDEX_DIR`, `CUE_MODELS_DIR`, `CUE_OFFLINE=1` and `CUE_EYES` configure it.
#![deny(clippy::todo, clippy::unimplemented, clippy::unwrap_used, clippy::panic)]

use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, mpsc};

use cue_contracts::ids::JobId;
use cue_contracts::index::IndexProgress;
use cue_index::job;

/// The job running now, with its cancel flag.
type Running = Option<(JobId, Arc<AtomicBool>)>;

fn emit(v: &serde_json::Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{v}");
    let _ = out.flush();
}

fn progress_event(p: &IndexProgress) -> serde_json::Value {
    let mut v = serde_json::to_value(p).unwrap_or_default();
    if let Some(o) = v.as_object_mut() {
        o.insert("event".into(), "index.progress".into());
    }
    v
}

fn run_one(path: &std::path::Path, job_id: JobId, cancel: &AtomicBool) -> Result<IndexProgress, String> {
    let models = job::model_store(cue_index::models::default_root()).map_err(|e| e.to_string())?;
    let ctx = job::context(path, &job::index_root(), models.root(), job_id).map_err(|e| e.to_string())?;
    let stages = job::default_stages(&models);
    let sink = |p: &IndexProgress| emit(&progress_event(p));
    job::run(&ctx, &stages, &sink, cancel).map_err(|e| e.to_string())
}

fn matte(path: &std::path::Path, from: f64, to: f64) -> Result<usize, String> {
    let models = job::model_store(cue_index::models::default_root()).map_err(|e| e.to_string())?;
    let hash = job::hash_file(path).map_err(|e| e.to_string())?;
    let dir = job::index_root().join(hash.as_str());
    cue_index::matte::Matter::new(models).ensure_secs(&dir, from, to).map_err(|e| e.to_string())
}

fn default_job(path: &std::path::Path) -> Result<JobId, String> {
    let stem: String = path
        .file_stem()
        .map(|s| s.to_string_lossy().chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.')).take(64).collect())
        .unwrap_or_default();
    let ts = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis());
    JobId::parse(&format!("index-{}-{ts}", if stem.is_empty() { "media" } else { &stem })).map_err(|e| e.to_string())
}

fn one_shot(args: &[String]) -> i32 {
    let Some(path) = args.first().map(PathBuf::from) else {
        eprintln!("usage: cue-indexd index <media> [--job <id>]");
        return 2;
    };
    let job_id = match args.iter().position(|a| a == "--job").and_then(|i| args.get(i + 1)) {
        Some(j) => JobId::parse(j).map_err(|e| e.to_string()),
        None => default_job(&path),
    };
    let job_id = match job_id {
        Ok(j) => j,
        Err(e) => {
            eprintln!("{e}");
            return 2;
        }
    };
    let cancel = AtomicBool::new(false);
    match run_one(&path, job_id.clone(), &cancel) {
        Ok(p) if job::complete(&p) => {
            emit(&serde_json::json!({"event": "index.ready", "job": job_id}));
            0
        }
        Ok(_) => 3,
        Err(e) => {
            emit(&serde_json::json!({"event": "index.error", "job": job_id, "error": e}));
            1
        }
    }
}

fn matte_cmd(args: &[String]) -> i32 {
    let (Some(path), Some(from), Some(to)) = (
        args.first().map(PathBuf::from),
        args.get(1).and_then(|v| v.parse::<f64>().ok()),
        args.get(2).and_then(|v| v.parse::<f64>().ok()),
    ) else {
        eprintln!("usage: cue-indexd matte <media> <from s> <to s>");
        return 2;
    };
    match matte(&path, from, to) {
        Ok(n) => {
            emit(&serde_json::json!({"event": "matte.ready", "from": from, "to": to, "chunks_computed": n}));
            0
        }
        Err(e) => {
            emit(&serde_json::json!({"event": "matte.error", "error": e}));
            1
        }
    }
}

/// Work the serve loop queues, in order.
enum Work {
    Index(JobId, PathBuf),
    Matte(JobId, PathBuf, f64, f64),
}

fn serve() -> i32 {
    let (tx, rx) = mpsc::channel::<Work>();
    let current: Arc<Mutex<Running>> = Arc::new(Mutex::new(None));
    let cancelled: Arc<Mutex<Vec<JobId>>> = Arc::new(Mutex::new(Vec::new()));
    let worker = {
        let current = Arc::clone(&current);
        let cancelled = Arc::clone(&cancelled);
        std::thread::spawn(move || {
            for work in rx {
                let (id, path) = match work {
                    Work::Matte(id, path, from, to) => {
                        match matte(&path, from, to) {
                            Ok(n) => emit(&serde_json::json!({"event": "matte.ready", "job": id, "chunks_computed": n})),
                            Err(e) => emit(&serde_json::json!({"event": "matte.error", "job": id, "error": e})),
                        }
                        continue;
                    }
                    Work::Index(id, path) => (id, path),
                };
                if cancelled.lock().is_ok_and(|c| c.contains(&id)) {
                    continue;
                }
                let flag = Arc::new(AtomicBool::new(false));
                if let Ok(mut c) = current.lock() {
                    *c = Some((id.clone(), Arc::clone(&flag)));
                }
                match run_one(&path, id.clone(), &flag) {
                    Ok(p) if job::complete(&p) => emit(&serde_json::json!({"event": "index.ready", "job": id})),
                    Ok(_) => {}
                    Err(e) => emit(&serde_json::json!({"event": "index.error", "job": id, "error": e})),
                }
                if let Ok(mut c) = current.lock() {
                    *c = None;
                }
            }
        })
    };
    for line in std::io::stdin().lock().lines().map_while(Result::ok) {
        let Ok(cmd) = serde_json::from_str::<serde_json::Value>(&line) else {
            emit(&serde_json::json!({"event": "index.error", "error": format!("not JSON: {line}")}));
            continue;
        };
        let job_of = || cmd["job"].as_str().and_then(|j| JobId::parse(j).ok());
        match cmd["cmd"].as_str() {
            Some("index") => match (job_of(), cmd["path"].as_str()) {
                (Some(j), Some(p)) => {
                    let _ = tx.send(Work::Index(j, PathBuf::from(p)));
                }
                _ => emit(&serde_json::json!({"event": "index.error", "error": "index needs job and path"})),
            },
            Some("matte") => match (job_of(), cmd["path"].as_str(), cmd["from"].as_f64(), cmd["to"].as_f64()) {
                (Some(j), Some(p), Some(a), Some(b)) => {
                    let _ = tx.send(Work::Matte(j, PathBuf::from(p), a, b));
                }
                _ => emit(&serde_json::json!({"event": "matte.error", "error": "matte needs job, path, from and to"})),
            },
            Some("cancel") => {
                if let Some(j) = job_of() {
                    if let Ok(c) = current.lock()
                        && let Some((id, flag)) = c.as_ref()
                        && *id == j
                    {
                        flag.store(true, Ordering::Relaxed);
                    }
                    if let Ok(mut c) = cancelled.lock() {
                        c.push(j);
                    }
                }
            }
            Some("shutdown") => break,
            _ => emit(&serde_json::json!({"event": "index.error", "error": format!("unknown command: {line}")})),
        }
    }
    if let Ok(c) = current.lock()
        && let Some((_, flag)) = c.as_ref()
    {
        flag.store(true, Ordering::Relaxed);
    }
    drop(tx);
    let _ = worker.join();
    0
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let code = match args.first().map(String::as_str) {
        Some("index") => one_shot(&args[1..]),
        Some("matte") => matte_cmd(&args[1..]),
        Some("serve") | None => serve(),
        Some(other) => {
            eprintln!("cue-indexd: unknown mode {other}; use `index <media>`, `matte <media> <from> <to>` or `serve`");
            2
        }
    };
    std::process::exit(code);
}
