//! Index jobs (02 §2, §10): the eight stages run in order over one media file, each committing
//! atomically into the per-media store, so a job is resumable at any point.
//!
//! - A stage already done at its current version is skipped (the content-hash cache: indexing
//!   the same file twice is free).
//! - A stage whose model is not downloaded, or that is offline, is `deferred`, never failed; its
//!   dependents wait. When it later completes, every stage that read its output is invalidated
//!   and runs again in the same job (stage 6 landing after an offline first run re-runs the eyes
//!   layer and the beat build).
//! - A stage left `running` by a worker that died counts a crash; after two crashes on the same
//!   file that stage is reported `failed` with the crash, instead of crashing a third time.
//! - Progress goes out as [`IndexProgress`] snapshots, throttled.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use cue_contracts::ids::{ContentHash, JobId, MediaRef};
use cue_contracts::index::{IndexProgress, StageId, StageState};
use cue_contracts::traits::{IndexError, IndexStage, ProgressSink, StageContext};
use sha2::{Digest, Sha256};

use crate::models::ModelStore;
use crate::stages::{align::Align, asr::Asr, beats::BeatBuild, eyes, person::PersonGeometry, probe::ProbeProxy, prosody::Prosody, shots::ShotsMotion};
use crate::store::Store;

/// The pinned model lock, built in.
pub const MODELS_LOCK: &str = include_str!("../../../models.lock.toml");

/// Crashes on one file after which a stage left running is reported failed.
pub const MAX_CRASHES: u32 = 2;

/// Relative cost of each stage, for the overall percentage.
fn weight(s: StageId) -> f64 {
    match s {
        StageId::ProbeProxy => 10.0,
        StageId::Asr => 12.0,
        StageId::Align => 2.0,
        StageId::Prosody => 4.0,
        StageId::ShotsMotion => 20.0,
        StageId::PersonGeometry => 26.0,
        StageId::Eyes => 16.0,
        StageId::BeatBuild => 10.0,
    }
}

/// The stages that read `s`'s output and must run again when it changes.
#[must_use]
pub fn readers_of(s: StageId) -> &'static [StageId] {
    use StageId::{Align, Asr, BeatBuild, Eyes, PersonGeometry, ProbeProxy, Prosody, ShotsMotion};
    match s {
        ProbeProxy => &[Asr, Align, Prosody, ShotsMotion, PersonGeometry, Eyes, BeatBuild],
        Asr => &[Align, Eyes, BeatBuild],
        Align | Prosody | PersonGeometry => &[Eyes, BeatBuild],
        ShotsMotion => &[PersonGeometry, Eyes, BeatBuild],
        Eyes => &[BeatBuild],
        BeatBuild => &[],
    }
}

/// `~/.cue/index` (`CUE_INDEX_DIR` overrides).
#[must_use]
pub fn index_root() -> PathBuf {
    if let Some(d) = std::env::var_os("CUE_INDEX_DIR") {
        return PathBuf::from(d);
    }
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map_or_else(|| PathBuf::from("."), PathBuf::from);
    home.join(".cue").join("index")
}

/// The content hash of a file, streamed.
pub fn hash_file(path: &Path) -> Result<ContentHash, IndexError> {
    use std::io::Read;
    let mut f = std::fs::File::open(path).map_err(|e| IndexError::Media(format!("{}: {e}", path.display())))?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf).map_err(|e| IndexError::Media(e.to_string()))?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    let hex: String = h.finalize().iter().map(|b| format!("{b:02x}")).collect();
    ContentHash::parse(&hex).map_err(|e| IndexError::Storage(e.to_string()))
}

/// The model store over the built-in lock.
pub fn model_store(root: PathBuf) -> Result<ModelStore, IndexError> {
    let parsed = cue_contracts::cfg::models_lock::parse_lock(MODELS_LOCK);
    let lock = parsed.doc.ok_or_else(|| {
        IndexError::Storage(format!(
            "models.lock.toml: {}",
            parsed.diagnostics.0.iter().map(ToString::to_string).collect::<Vec<_>>().join("; ")
        ))
    })?;
    let mut m = ModelStore::new(root, &lock);
    m.offline = crate::models::offline();
    Ok(m)
}

/// The job context for a media file: its hash, its index folder, the models folder.
pub fn context(media_path: &Path, index_root: &Path, models_dir: &Path, job: JobId) -> Result<StageContext, IndexError> {
    let media_hash = hash_file(media_path)?;
    let media = MediaRef::parse(&format!("blob:{media_hash}")).map_err(|e| IndexError::Storage(e.to_string()))?;
    let index_dir = index_root.join(media_hash.as_str());
    std::fs::create_dir_all(&index_dir).map_err(|e| IndexError::Storage(e.to_string()))?;
    Ok(StageContext {
        media,
        media_path: media_path.to_owned(),
        media_hash,
        index_dir,
        models_dir: models_dir.to_owned(),
        job,
    })
}

/// The eight stages in order, with the eyes providers the environment configures.
#[must_use]
pub fn default_stages(models: &ModelStore) -> Vec<Box<dyn IndexStage>> {
    vec![
        Box::new(ProbeProxy),
        Box::new(Asr::new(models.clone())),
        Box::new(Align { models: models.clone() }),
        Box::new(Prosody),
        Box::new(ShotsMotion),
        Box::new(PersonGeometry { models: models.clone() }),
        Box::new(eyes::Eyes { providers: eyes::providers_from_env() }),
        Box::new(BeatBuild),
    ]
}

/// Where progress goes (the daemon writes JSON lines; tests collect).
pub trait JobSink: Send + Sync {
    fn progress(&self, p: &IndexProgress);
}

impl<F: Fn(&IndexProgress) + Send + Sync> JobSink for F {
    fn progress(&self, p: &IndexProgress) {
        self(p);
    }
}

struct Tracker<'a> {
    job: JobId,
    name: String,
    states: Mutex<Vec<(StageId, StageState)>>,
    sink: &'a dyn JobSink,
    cancel: &'a AtomicBool,
    last: Mutex<(Instant, f64)>,
    started: Instant,
}

impl Tracker<'_> {
    fn snapshot(&self) -> IndexProgress {
        let states = self.states.lock().map(|s| s.clone()).unwrap_or_default();
        let total: f64 = states.iter().map(|(s, _)| weight(*s)).sum();
        let done: f64 = states
            .iter()
            .map(|(s, st)| match st {
                StageState::Done => weight(*s),
                StageState::Running { pct } => weight(*s) * pct.clamp(0.0, 100.0) / 100.0,
                _ => 0.0,
            })
            .sum();
        let pct = 100.0 * done / total.max(1e-9);
        let el = self.started.elapsed().as_secs_f64();
        let eta_s = (pct > 2.0 && pct < 100.0).then(|| el * (100.0 - pct) / pct);
        IndexProgress { job: self.job.clone(), media_name: self.name.clone(), stages: states, pct, eta_s }
    }

    fn set(&self, s: StageId, st: StageState) {
        if let Ok(mut v) = self.states.lock()
            && let Some(slot) = v.iter_mut().find(|(id, _)| *id == s)
        {
            slot.1 = st;
        }
        self.emit(true);
    }

    fn emit(&self, force: bool) {
        let snap = self.snapshot();
        if let Ok(mut l) = self.last.lock() {
            if !force && l.0.elapsed().as_millis() < 250 && (snap.pct - l.1).abs() < 1.0 {
                return;
            }
            *l = (Instant::now(), snap.pct);
        }
        self.sink.progress(&snap);
    }
}

impl ProgressSink for Tracker<'_> {
    fn progress(&self, stage: StageId, pct: f64) {
        if let Ok(mut v) = self.states.lock()
            && let Some(slot) = v.iter_mut().find(|(id, _)| *id == stage)
        {
            slot.1 = StageState::Running { pct };
        }
        self.emit(false);
    }

    fn keep_going(&self) -> bool {
        !self.cancel.load(Ordering::Relaxed)
    }
}

/// Run (or resume) a job over every stage; returns the final progress. A cancelled job leaves
/// its unfinished stages pending.
#[allow(clippy::too_many_lines)]
pub fn run(
    ctx: &StageContext,
    stages: &[Box<dyn IndexStage>],
    sink: &dyn JobSink,
    cancel: &AtomicBool,
) -> Result<IndexProgress, IndexError> {
    let st = Store::open(&ctx.index_dir)?;
    let crashes = st.job_started(ctx.job.as_str())?;
    let name = ctx.media_path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let tracker = Tracker {
        job: ctx.job.clone(),
        name,
        states: Mutex::new(stages.iter().map(|s| (s.id(), StageState::Pending)).collect()),
        sink,
        cancel,
        last: Mutex::new((Instant::now(), -1.0)),
        started: Instant::now(),
    };
    // what an earlier worker left behind
    for s in stages {
        let (state, attempts) = st.state(s.id())?;
        if s.is_done(ctx) {
            tracker.set(s.id(), StageState::Done);
        } else if matches!(state, StageState::Running { .. }) && crashes >= MAX_CRASHES {
            let failed = StageState::Failed {
                error: format!("cue-indexd crashed {crashes} times on this file in this stage"),
                attempts: attempts + 1,
            };
            st.set_state(s.id(), &failed)?;
            tracker.set(s.id(), failed);
        }
    }
    let mut failed_here: Vec<StageId> = Vec::new();
    for s in stages {
        let id = s.id();
        if cancel.load(Ordering::Relaxed) {
            break;
        }
        if s.is_done(ctx) {
            tracker.set(id, StageState::Done);
            continue;
        }
        let (state, attempts) = st.state(id)?;
        if let StageState::Failed { .. } = state
            && attempts >= MAX_CRASHES
        {
            tracker.set(id, state);
            failed_here.push(id);
            continue;
        }
        // hard dependencies must be done
        if let Some(dep) = id.depends_on().iter().find(|d| !st.is_done(**d)) {
            let w = StageState::Deferred { waiting_for: format!("stage {} ({dep:?})", dep.number()) };
            st.set_state(id, &w)?;
            tracker.set(id, w);
            continue;
        }
        tracker.set(id, StageState::Running { pct: 0.0 });
        st.set_state(id, &StageState::Running { pct: 0.0 })?;
        let out = pollster::block_on(s.run(ctx, &tracker));
        match out {
            Ok(()) => {
                tracker.set(id, StageState::Done);
                // mattes are computed from the proxy, the cuts and the flow
                if matches!(id, StageId::ProbeProxy | StageId::ShotsMotion) {
                    st.clear_mattes()?;
                }
                // everything that read this stage's output runs again
                for r in readers_of(id) {
                    if st.is_done(*r) {
                        st.set_state(*r, &StageState::Pending)?;
                        tracker.set(*r, StageState::Pending);
                    }
                }
            }
            Err(IndexError::Deferred(what)) => {
                let w = StageState::Deferred { waiting_for: what };
                st.set_state(id, &w)?;
                tracker.set(id, w);
            }
            Err(IndexError::Cancelled) => {
                st.set_state(id, &StageState::Pending)?;
                tracker.set(id, StageState::Pending);
                break;
            }
            Err(e) => {
                let f = StageState::Failed { error: e.to_string(), attempts: attempts + 1 };
                st.set_state(id, &f)?;
                tracker.set(id, f);
                failed_here.push(id);
            }
        }
    }
    let fin = tracker.snapshot();
    if !cancel.load(Ordering::Relaxed) {
        st.job_finished(ctx.job.as_str())?;
    }
    sink.progress(&fin);
    Ok(fin)
}

/// Whether every stage finished.
#[must_use]
pub fn complete(p: &IndexProgress) -> bool {
    p.stages.iter().all(|(_, s)| matches!(s, StageState::Done))
}
