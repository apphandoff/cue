//! The tool executor (03 §12): every verb call, from any provider, goes through here.
//!
//! 1. **Validate** against the verb's schema (`VerbCall::decode` + `validate`): no side effect,
//!    a structured `E_ARGS`.
//! 2. **Loop guard**: the same invalid call three times in a run is `E_REPEATED`.
//! 3. **Execute** atomically. `render` and `index` return a job at once and finish on a worker
//!    (their deadlines are 1 s); the result arrives in the log as `job` + `findings` events.
//! 4. **Budget** the result: over the verb's token budget the head (60 %) and tail (40 %) are
//!    kept by whole lines and the full text spills to `.cue/spill/<sha256>.json`.
//! 5. **Record** it under its `call_id` (a retry returns the recorded result) and append it to
//!    the canonical log.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use cue_contracts::codes::Code;
use cue_contracts::ids::{CallId, JobId, MsgId, RunId, SpillUri};
use cue_contracts::log::LogKind;
use cue_contracts::traits::CriticGate;
use cue_contracts::verbs::{Verb, VerbCall, VerbError, VerbResult};
use cue_core::compositor::Engine;
use cue_harness::verbs::{Envelope, Harness, Open, fail};
use serde_json::Value;
use sha2::{Digest, Sha256};

/// Characters per token for budgeting (a conservative estimate for JSON and KDL).
pub const CHARS_PER_TOKEN: usize = 4;

/// The executor of one session: a harness, the GPU engine (created on first use), the space
/// the session acts in, the loop guard and the critic gates `render` runs.
pub struct Executor {
    pub hx: Arc<Harness>,
    engine: Arc<Mutex<Option<Engine>>>,
    space: Mutex<Option<String>>,
    invalid: Mutex<HashMap<String, u32>>,
    gates: Arc<Vec<Box<dyn CriticGate>>>,
    /// Set by an abort: no new verb starts.
    pub cancelled: AtomicBool,
    workers: Mutex<Vec<std::thread::JoinHandle<()>>>,
}

impl std::fmt::Debug for Executor {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Executor").field("space", &self.space).finish_non_exhaustive()
    }
}

fn err_env(call: &CallId, e: VerbError) -> Envelope {
    VerbResult::failure(call.clone(), e)
}

/// Head (60 %) and tail (40 %) of `text` by whole lines within `budget` characters.
#[must_use]
pub fn head_tail(text: &str, budget: usize) -> (String, String) {
    let lines: Vec<&str> = text.lines().collect();
    let (hb, tb) = (budget * 3 / 5, budget * 2 / 5);
    let mut head = String::new();
    let mut i = 0;
    while i < lines.len() && head.len() + lines[i].len() < hb {
        head.push_str(lines[i]);
        head.push('\n');
        i += 1;
    }
    let mut tail: Vec<&str> = Vec::new();
    let mut used = 0;
    let mut j = lines.len();
    while j > i && used + lines[j - 1].len() < tb {
        used += lines[j - 1].len() + 1;
        tail.push(lines[j - 1]);
        j -= 1;
    }
    tail.reverse();
    (head, tail.join("\n"))
}

impl Executor {
    pub fn new(hx: Arc<Harness>, space: Option<String>, gates: Vec<Box<dyn CriticGate>>) -> Executor {
        Executor {
            hx,
            engine: Arc::new(Mutex::new(None)),
            space: Mutex::new(space),
            invalid: Mutex::new(HashMap::new()),
            gates: Arc::new(gates),
            cancelled: AtomicBool::new(false),
            workers: Mutex::new(Vec::new()),
        }
    }

    /// The space this session acts in.
    #[must_use]
    pub fn space(&self) -> Option<String> {
        self.space.lock().ok().and_then(|s| s.clone())
    }

    pub fn set_space(&self, id: &str) {
        if let Ok(mut s) = self.space.lock() {
            *s = Some(id.to_owned());
        }
    }

    /// Wait for every background job (render, index) to finish.
    pub fn join_workers(&self) {
        let hs: Vec<_> = self.workers.lock().map(|mut w| w.drain(..).collect()).unwrap_or_default();
        for h in hs {
            let _ = h.join();
        }
    }

    fn with_engine<T>(&self, f: impl FnOnce(&mut Engine) -> Result<T, VerbError>) -> Result<T, VerbError> {
        let mut g = self.engine.lock().map_err(|_| fail(Code::Internal, None, "engine lock poisoned"))?;
        if g.is_none() {
            *g = Some(Engine::new(&self.hx.templates.library).map_err(|e| fail(Code::Internal, None, format!("GPU engine: {e}")))?);
        }
        match g.as_mut() {
            Some(e) => f(e),
            None => Err(fail(Code::Internal, None, "no engine")),
        }
    }

    /// Execute one tool call. `msg` is the assistant message that issued it; `log_use` writes
    /// the `tool_use` event (the native loop logs its own before executing).
    pub fn call(&self, run: Option<&RunId>, msg: Option<&MsgId>, call: &CallId, name: &str, args: Value, log_use: bool) -> Envelope {
        let started = Instant::now();
        let Some(verb) = Verb::ALL.iter().copied().find(|v| v.as_str() == name) else {
            let mut e = fail(Code::Args, Some("/name"), format!("cue has 11 tools: {}", Verb::ALL.map(Verb::as_str).join(", ")));
            e.got = Some(Value::String(name.to_owned()));
            return err_env(call, e);
        };
        // idempotency: a retried call id returns the recorded result
        let mut o = self.space().and_then(|id| self.hx.open(&id).ok());
        if let Some(o) = &o
            && let Ok(Some(v)) = o.space.db.tx_result(call)
            && let Ok(env) = serde_json::from_value::<Envelope>(v)
        {
            return env;
        }
        if log_use && let Some(o) = &o {
            let m = msg.cloned().or_else(|| MsgId::parse(&format!("m-{}", call.as_str())).ok());
            if let Some(m) = m {
                let _ = o.space.db.append(run, LogKind::ToolUse { msg: m, call: call.clone(), verb, args: args.clone() });
            }
        }
        if self.cancelled.load(Ordering::SeqCst) {
            let env = err_env(call, fail(Code::Aborted, None, "the run was aborted; nothing was applied"));
            self.finish(o.as_ref(), run, verb, &env);
            return env;
        }
        let guard_key = format!("{}|{name}|{}", run.map_or("", RunId::as_str), args);
        let decoded = VerbCall::decode(verb, args).and_then(|c| c.validate().map(|()| c));
        let vc = match decoded {
            Ok(c) => c,
            Err(e) => {
                let n = self.invalid.lock().map(|mut m| {
                    let n = m.entry(guard_key).or_insert(0);
                    *n += 1;
                    *n
                });
                let e = if n.unwrap_or(0) >= 3 {
                    let mut r = fail(Code::Repeated, e.path.as_deref(), format!("third identical invalid call; last diagnosis: {}. Change approach.", e.hint));
                    r.errors = e.errors;
                    r
                } else {
                    e
                };
                let env = err_env(call, e);
                self.finish(o.as_ref(), run, verb, &env);
                return env;
            }
        };
        let res = self.dispatch(&mut o, run, call, vc);
        let env = match res {
            Ok(env) => env,
            Err(e) => err_env(call, e),
        };
        let env = self.budget(o.as_ref(), verb, env);
        self.finish(o.as_ref(), run, verb, &env);
        let ms = started.elapsed().as_millis();
        if ms > u128::from(verb.deadline_ms()) {
            eprintln!("cue-agents: {name} took {ms} ms (deadline {} ms)", verb.deadline_ms());
        }
        env
    }

    fn finish(&self, o: Option<&Open>, run: Option<&RunId>, verb: Verb, env: &Envelope) {
        if let Some(o) = o
            && let Err(e) = self.hx.record(o, run, verb.as_str(), env)
        {
            eprintln!("cue-agents: could not record {}: {e}", env.call_id);
        }
    }

    fn need(o: &mut Option<Open>) -> Result<&mut Open, VerbError> {
        o.as_mut().ok_or_else(|| fail(Code::NotFound, None, "no space yet: clone one first"))
    }

    fn dispatch(&self, o: &mut Option<Open>, run: Option<&RunId>, call: &CallId, vc: VerbCall) -> Result<Envelope, VerbError> {
        let hx = &self.hx;
        match vc {
            VerbCall::Clone(a) => {
                let adopt = self.space();
                let (id, env) = hx.clone_space(call, &a, adopt.as_deref())?;
                self.set_space(&id);
                *o = Some(hx.open(&id)?);
                Ok(env)
            }
            VerbCall::Find(a) => hx.find(Self::need(o)?, call, &a),
            VerbCall::Storyboard(a) => hx.storyboard(Self::need(o)?, run, call, &a),
            VerbCall::Ask(a) => hx.ask(Self::need(o)?, run, call, &a),
            VerbCall::History(a) => hx.history(Self::need(o)?, call, &a),
            VerbCall::Look(a) => {
                let o = Self::need(o)?;
                self.with_engine(|e| hx.look(o, e, call, &a))
            }
            VerbCall::Place(a) => {
                let o = Self::need(o)?;
                self.with_engine(|e| hx.place(o, e, call, &a))
            }
            VerbCall::Tune(a) => {
                let o = Self::need(o)?;
                self.with_engine(|e| hx.tune(o, e, call, &a))
            }
            VerbCall::Canvas(a) => {
                let o = Self::need(o)?;
                // only preview renders: the other ops never wake the GPU
                if matches!(a.op, cue_contracts::verbs::CanvasOp::CanvasPreview(_)) {
                    self.with_engine(|e| hx.canvas(o, Some(e), call, &a))
                } else {
                    hx.canvas(o, None, call, &a)
                }
            }
            VerbCall::Index(a) => {
                let o = Self::need(o)?;
                let (env, pending) = hx.index(o, call, &a)?;
                if let Some(job) = env.job.clone() {
                    self.spawn_index(o, run, &job, pending)?;
                }
                Ok(env)
            }
            VerbCall::Render(a) => {
                let o = Self::need(o)?;
                // cheap checks now; the export runs on a worker and reports through the log
                let records = hx.records(o)?;
                for (i, b) in a.beats.iter().enumerate() {
                    if !records.iter().any(|r| &r.beat == b) {
                        return Err(fail(Code::BeatMissing, Some(&format!("/beats/{i}")), format!("no beat {b}")));
                    }
                }
                let job = JobId::parse(&format!("render-{}", call.as_str())).map_err(|e| fail(Code::Internal, None, e.to_string()))?;
                o.space.db.append(run, LogKind::Job { job: job.clone(), verb: Verb::Render, done: false })?;
                let (hx2, engine, gates, id, call2, run2, job2) =
                    (self.hx.clone(), self.engine.clone(), self.gates.clone(), o.space.toml.id.clone(), call.clone(), run.cloned(), job.clone());
                let h = std::thread::spawn(move || render_job(&hx2, &engine, &gates, &id, &call2, run2.as_ref(), &job2, &a));
                if let Ok(mut w) = self.workers.lock() {
                    w.push(h);
                }
                let mut env = VerbResult::success(call.clone(), serde_json::json!({ "job": job.as_str(), "status": "rendering" }), None);
                env.job = Some(job);
                Ok(env)
            }
        }
    }

    fn spawn_index(&self, o: &Open, run: Option<&RunId>, job: &JobId, pending: Vec<PathBuf>) -> Result<(), VerbError> {
        let exe = std::env::var_os("CUE_INDEXD").map(PathBuf::from).or_else(|| {
            let me = std::env::current_exe().ok()?;
            let p = me.with_file_name(format!("cue-indexd{}", std::env::consts::EXE_SUFFIX));
            p.is_file().then_some(p)
        });
        let exe = exe.ok_or_else(|| fail(Code::Internal, None, "cue-indexd is not installed next to cue (set CUE_INDEXD)"))?;
        o.space.db.append(run, LogKind::Job { job: job.clone(), verb: Verb::Index, done: false })?;
        let (db_path, index_root, models, job, run) =
            (o.space.path(".cue/space.sqlite"), self.hx.index_root.clone(), self.hx.models.clone(), job.clone(), run.cloned());
        let h = std::thread::spawn(move || {
            let mut ok = true;
            for p in pending {
                let st = std::process::Command::new(&exe)
                    .args([std::ffi::OsStr::new("index"), p.as_os_str(), std::ffi::OsStr::new("--job"), std::ffi::OsStr::new(job.as_str())])
                    .env("CUE_INDEX_DIR", &index_root)
                    .env("CUE_MODELS_DIR", &models)
                    .stdout(std::process::Stdio::null())
                    .status();
                ok &= st.is_ok_and(|s| s.success());
            }
            if let Ok(db) = cue_harness::spacedb::SpaceDb::open(&db_path) {
                let _ = db.append(run.as_ref(), LogKind::Job { job: job.clone(), verb: Verb::Index, done: true });
                if !ok {
                    let _ = db.append(run.as_ref(), LogKind::Error { code: Code::IndexPending, message: format!("{job}: some stage deferred or failed; it resumes on the next index") });
                }
            }
        });
        if let Ok(mut w) = self.workers.lock() {
            w.push(h);
        }
        Ok(())
    }

    /// Cap a result at the verb's budget; spill the full text (03 §12 step 4).
    fn budget(&self, o: Option<&Open>, verb: Verb, mut env: Envelope) -> Envelope {
        let Some(check) = &env.check else { return env };
        let text = match check {
            Value::Object(m) if m.len() == 1 && m.contains_key("text") => m["text"].as_str().unwrap_or_default().to_owned(),
            v => serde_json::to_string_pretty(v).unwrap_or_default(),
        };
        let budget = verb.result_budget_tokens() as usize * CHARS_PER_TOKEN;
        if text.len() <= budget {
            return env;
        }
        let Some(o) = o else { return env };
        let sha: String = Sha256::digest(text.as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
        let path = o.space.path(".cue/spill").join(format!("{sha}.json"));
        if cue_harness::space::write_atomic(&path, text.as_bytes()).is_err() {
            return env;
        }
        let Ok(uri) = SpillUri::parse(&format!("cue://space/{}/spill/{sha}", o.space.toml.id)) else { return env };
        let (head, tail) = head_tail(&text, budget);
        let lines = text.lines().count();
        let frames = check.get("frames").cloned();
        let mut short = serde_json::json!({ "head": head, "tail": tail });
        if let (Some(f), Some(m)) = (frames, short.as_object_mut()) {
            m.insert("frames".into(), f);
        }
        env.check = Some(short);
        env.truncated = Some(true);
        env.spill = Some(uri.clone());
        env.summary = Some(format!("{lines} lines, {} bytes; the middle is at {uri}: read it with look{{spill, range}}", text.len()));
        env
    }
}

/// The background half of `render`: export, critic gates, then the result in the log.
#[allow(clippy::too_many_arguments)]
fn render_job(
    hx: &Harness,
    engine: &Mutex<Option<Engine>>,
    gates: &[Box<dyn CriticGate>],
    space: &str,
    call: &CallId,
    run: Option<&RunId>,
    job: &JobId,
    a: &cue_contracts::verbs::RenderArgs,
) {
    let out = (|| -> Result<Envelope, VerbError> {
        let o = hx.open(space)?;
        let mut g = engine.lock().map_err(|_| fail(Code::Internal, None, "engine lock poisoned"))?;
        if g.is_none() {
            *g = Some(Engine::new(&hx.templates.library).map_err(|e| fail(Code::Internal, None, format!("GPU engine: {e}")))?);
        }
        let e = g.as_mut().ok_or_else(|| fail(Code::Internal, None, "no engine"))?;
        hx.render(&o, e, call, a, gates)
    })();
    let Ok(o) = hx.open(space) else { return };
    match out {
        Ok(env) => {
            if let Some(c) = &env.check
                && let Ok(r) = serde_json::from_value::<cue_contracts::verbs::RenderResult>(c.clone())
            {
                let _ = o.space.db.append(run, LogKind::Findings { findings: r.findings.clone() });
                let _ = o.space.db.set_meta(&format!("job.{job}"), &serde_json::to_string(&r).unwrap_or_default());
            }
        }
        Err(e) => {
            let _ = o.space.db.append(run, LogKind::Error { code: e.code, message: format!("{job}: {}", e.hint) });
        }
    }
    let _ = o.space.db.append(run, LogKind::Job { job: job.clone(), verb: Verb::Render, done: true });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn head_and_tail_keep_whole_lines() {
        let text: String = (0..100).map(|i| format!("line {i:03}\n")).collect();
        let (h, t) = head_tail(&text, 200);
        assert!(h.starts_with("line 000\n") && h.lines().all(|l| l.len() == 8));
        assert!(t.ends_with("line 099") && t.lines().all(|l| l.len() == 8));
        assert!(h.len() <= 120 && t.len() <= 80);
    }
}
