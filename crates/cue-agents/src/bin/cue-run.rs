//! `cue-run`: drive one run from the command line through any provider manifest.
//!
//! ```text
//! cue-run [--provider antigravity] [--space <id>] [--model <id>] [--approve-gates] [--media <clip>] <message…>
//! ```
//!
//! The run's events stream to stdout (`seq kind …`) while it runs; the last line is the run
//! report as JSON. `--approve-gates` answers every gate with its first option (the user's
//! standing approval for an unattended run); without it a gate ends the command, and the
//! space stays suspended until a later `cue-run --space <id> --answer <gate>=<option>`.
#![deny(clippy::todo, clippy::unimplemented, clippy::unwrap_used, clippy::panic)]

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use cue_agents::events::Subscription;
use cue_agents::exec::Executor;
use cue_agents::paths::Paths;
use cue_agents::providers::main_provider;
use cue_agents::runs::RunDriver;
use cue_contracts::ids::GateId;
use cue_contracts::ipc::EventBody;
use cue_contracts::run::{GateAnswer, RunState};
use cue_harness::space::Space;

fn arg(args: &mut Vec<String>, flag: &str) -> Option<String> {
    let i = args.iter().position(|a| a == flag)?;
    if i + 1 >= args.len() {
        return None;
    }
    let v = args.remove(i + 1);
    args.remove(i);
    Some(v)
}

fn flag(args: &mut Vec<String>, flag: &str) -> bool {
    match args.iter().position(|a| a == flag) {
        Some(i) => {
            args.remove(i);
            true
        }
        None => false,
    }
}

fn run() -> Result<(), String> {
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let provider = arg(&mut args, "--provider").unwrap_or_else(|| "antigravity".into());
    let space = arg(&mut args, "--space");
    let model = arg(&mut args, "--model");
    let answer = arg(&mut args, "--answer");
    let approve = flag(&mut args, "--approve-gates");
    let media = arg(&mut args, "--media");
    let mut message = args.join(" ");
    let paths = Paths::from_env();
    let hx = Arc::new(paths.harness()?);
    if let Some(m) = media {
        // the clip enters the content-addressed store; the model sees only its blob id
        let blob = hx.import_media(std::path::Path::new(&m)).map_err(|e| e.to_string())?;
        message.push_str(&format!("

Attached media: {blob}"));
    }
    let exec = Arc::new(Executor::new(hx.clone(), space, cue_harness::critic::gates_from_env(hx)));
    let p = main_provider(&paths, &provider)?;
    let window = 200_000;
    let mut d = RunDriver::new(exec.clone(), p, paths, window)?;
    d.model = model;
    let recovered = d.recover()?;
    if !matches!(recovered, RunState::Idle) {
        eprintln!("cue-run: space state {}", recovered.name());
    }
    let sp = d.space()?;
    let id = sp.id().map_err(|e| e.to_string())?;
    eprintln!("cue-run: space {id} · provider {provider}");
    // follow the log in a second handle while the run drives
    let stop = Arc::new(AtomicBool::new(false));
    let follower = {
        let stop = stop.clone();
        let root = sp.root.clone();
        let from = sp.db.last_seq().map_err(|e| e.to_string())?;
        std::thread::spawn(move || {
            let Ok(s) = Space::open(&root) else { return };
            let Ok((mut sub, first)) = Subscription::new(&s, from) else { return };
            let print = |evs: Vec<cue_contracts::ipc::CueEvent>| {
                for e in evs {
                    let line = match &e.body {
                        EventBody::MsgDelta { text, .. } => format!("text {}", text.replace('\n', " ")),
                        EventBody::ToolStart { verb, call } => format!("tool.start {} {call}", verb.as_str()),
                        EventBody::ToolResult { ok, summary, .. } => format!("tool.result ok={ok} {summary}"),
                        EventBody::RunState { state } => format!("run {}", state.name()),
                        EventBody::RenderProgress { job, pct } => format!("render {job} {pct}"),
                        EventBody::CriticFindings { findings } => format!("findings {}", findings.len()),
                        EventBody::GateOpen { gate } => format!("gate.open {} {}", gate.id, gate.question),
                        EventBody::Error { code, message } => format!("error {code} {message}"),
                        other => serde_json::to_string(other).unwrap_or_default(),
                    };
                    println!("{:>5} {line}", e.seq.0);
                }
            };
            print(first);
            loop {
                let done = stop.load(Ordering::SeqCst);
                if let Ok(evs) = sub.poll(&s) {
                    print(evs);
                }
                if done {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(200));
            }
        })
    };
    let mut report = match answer {
        Some(a) => {
            let (g, o) = a.split_once('=').ok_or("--answer <gate>=<option>")?;
            d.answer(&GateId::parse(g).map_err(|e| e.to_string())?, GateAnswer { chosen: vec![o.to_owned()], note: None, files: vec![] })?
        }
        None if message.trim().is_empty() => return Err("usage: cue-run [--provider id] [--space id] [--model id] [--approve-gates] <message>".into()),
        None => d.send(&message)?,
    };
    while approve && let RunState::AwaitingApproval { gate, .. } = &report.state {
        let g = sp.db.gate(gate).map_err(|e| e.to_string())?.ok_or("gate vanished")?;
        let first = g.options.first().ok_or("a gate with no options")?.id.clone();
        eprintln!("cue-run: approving gate {gate} with {first}");
        report = d.answer(gate, GateAnswer { chosen: vec![first], note: Some("standing approval (--approve-gates)".into()), files: vec![] })?;
    }
    exec.join_workers();
    stop.store(true, Ordering::SeqCst);
    let _ = follower.join();
    println!("{}", serde_json::json!({ "space": id.as_str(), "run": report.run.as_ref().map(|r| r.as_str()), "state": report.state, "turns": report.turns }));
    Ok(())
}

fn main() {
    if let Err(e) = run() {
        eprintln!("cue-run: {e}");
        std::process::exit(1);
    }
}
