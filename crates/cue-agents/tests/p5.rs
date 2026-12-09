#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
//! P5 acceptance: the harness around the main model, against real processes and the real P3
//! index of the 60 s talking-head clip. Nothing is mocked: the MCP server is the built
//! `cue-mcp` over stdio, the agents are the installed `agy acp` and `claude-agent-acp`, the
//! renders are real GPU exports.
//!
//! The live tests (`--ignored`) need the agents signed in and `ffmpeg` on PATH; each prints one
//! `P5_…` measurement line that `cargo xtask accept p5` reports.

use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Instant;

use cue_agents::exec::Executor;
use cue_agents::paths::Paths;
use cue_agents::providers::main_provider;
use cue_agents::runs::RunDriver;
use cue_contracts::ids::{CallId, MsgId, RunId};
use cue_contracts::log::LogKind;
use cue_contracts::run::{AbortReason, Outcome, RunState};
use cue_contracts::verbs::Verb;
use cue_harness::space::Space;
use serde_json::{Value, json};

fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..").canonicalize().unwrap()
}

fn fixtures() -> PathBuf {
    let fx = root().join("target/cue-index-fixtures");
    assert!(fx.join("clip/trainlikemike_916.mp4").is_file() && fx.join("p3-index").is_dir(), "run `cargo xtask accept p3` first: it builds the cached index");
    fx
}

/// A fresh installation under `target/<name>`.
fn paths(name: &str) -> Paths {
    let home = root().join("target").join(name);
    let _ = std::fs::remove_dir_all(&home);
    std::fs::create_dir_all(&home).unwrap();
    Paths { home, repo: root(), index_root: fixtures().join("p3-index"), models: cue_index::models::default_root() }
}

fn driver(p: &Paths, provider: &str) -> RunDriver {
    let hx = Arc::new(p.harness().unwrap());
    let exec = Arc::new(Executor::new(hx, None, vec![]));
    let mut d = RunDriver::new(exec, main_provider(p, provider).unwrap(), p.clone(), 200_000).unwrap();
    d.mcp = vec![env!("CARGO_BIN_EXE_cue-mcp").to_owned()];
    d
}

#[test]
fn p5_restart_and_abort_repair_the_log() {
    let p = paths("p5-fsm");
    let d = driver(&p, "antigravity");
    let space = d.space().unwrap();
    let run = RunId::parse("r-crash").unwrap();
    let msg = MsgId::parse("m-crash").unwrap();
    let call = CallId::parse("c-crash").unwrap();
    // a run that was streaming a tool call when the app died
    space.db.append(Some(&run), LogKind::UserMessage { text: "place a label".into(), attachments: vec![] }).unwrap();
    for e in [cue_contracts::run::RunEvent::UserMessage { run: run.clone() }, cue_contracts::run::RunEvent::RequestSent { msg: msg.clone() }] {
        d.step(&space, &e).unwrap();
    }
    space.db.append(Some(&run), LogKind::AssistantDelta { msg: msg.clone(), text: "Placing".into() }).unwrap();
    space.db.append(Some(&run), LogKind::ToolUse { msg: msg.clone(), call: call.clone(), verb: Verb::Place, args: json!({}) }).unwrap();
    let after = d.recover().unwrap();
    assert!(matches!(&after, RunState::Failed { recoverable: true, error, .. } if error.code.as_str() == "R_APP_CLOSED"), "{after:?}");
    let log = space.db.events().unwrap();
    let result = log.iter().find_map(|e| match &e.payload {
        LogKind::ToolResult { call: c, aborted, is_error, .. } if c == &call => Some((*aborted, *is_error)),
        _ => None,
    });
    assert_eq!(result, Some((true, true)), "the dangling tool_use is answered as aborted");
    assert!(log.iter().any(|e| matches!(&e.payload, LogKind::AssistantDone { msg: m, .. } if m == &msg)), "the half-streamed message is closed");
    assert!(cue_contracts::log::verify_chain(&log).is_ok(), "the log's hash chain holds");
    // recovery is idempotent
    let n = log.len();
    d.recover().unwrap();
    assert_eq!(space.db.events().unwrap().len(), n);

    // abort from an active state settles to idle and clears the active run
    space.db.append(Some(&run), LogKind::UserMessage { text: "go on".into(), attachments: vec![] }).unwrap();
    d.step(&space, &cue_contracts::run::RunEvent::Resume).unwrap();
    assert_eq!(space.db.meta("run.active").unwrap().as_deref(), Some("r-crash"));
    assert_eq!(d.abort(AbortReason::User).unwrap(), RunState::Idle);
    assert_eq!(space.db.run_state().unwrap(), RunState::Idle);
    assert_eq!(space.db.meta("run.active").unwrap().as_deref(), Some(""));
    let states: Vec<&str> = space.db.events().unwrap().iter().filter_map(|e| if let LogKind::RunState { state } = &e.payload { Some(state.name()) } else { None }).collect();
    assert_eq!(states, ["running", "streaming", "failed", "running", "aborting", "idle"]);
    println!("P5_FSM restart → failed(app_closed) + 1 orphan answered + message closed · abort → idle · chain verified");
}

/// One JSON-RPC exchange with a `cue-mcp` child.
struct Mcp {
    child: std::process::Child,
    out: BufReader<std::process::ChildStdout>,
}

impl Mcp {
    fn spawn(p: &Paths, space: Option<&str>) -> Mcp {
        let mut c = Command::new(env!("CARGO_BIN_EXE_cue-mcp"));
        if let Some(s) = space {
            c.args(["--space", s]);
        }
        let mut child = c.envs(p.env()).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit()).spawn().unwrap();
        let out = BufReader::new(child.stdout.take().unwrap());
        Mcp { child, out }
    }

    fn call(&mut self, id: u64, method: &str, params: Value) -> Value {
        let line = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        let stdin = self.child.stdin.as_mut().unwrap();
        writeln!(stdin, "{line}").unwrap();
        stdin.flush().unwrap();
        loop {
            let mut s = String::new();
            assert!(self.out.read_line(&mut s).unwrap() > 0, "cue-mcp closed");
            let v: Value = serde_json::from_str(&s).unwrap();
            if v.get("id") == Some(&json!(id)) {
                return v;
            }
        }
    }

    fn close(mut self) {
        drop(self.child.stdin.take());
        let _ = self.child.wait();
    }
}

#[test]
fn p5_mcp_server_speaks_the_11_verbs() {
    let p = paths("p5-mcp");
    let hx = p.harness().unwrap();
    let draft = hx.create_draft("auto").unwrap();
    let mut m = Mcp::spawn(&p, Some(&draft));
    let init = m.call(1, "initialize", json!({ "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "p5", "version": "0" } }));
    assert_eq!(init["result"]["serverInfo"]["name"], "cue");
    let tools = m.call(2, "tools/list", json!({}));
    let names: Vec<&str> = tools["result"]["tools"].as_array().unwrap().iter().filter_map(|t| t["name"].as_str()).collect();
    assert_eq!(names.len(), 11, "{names:?}");
    for v in Verb::ALL {
        assert!(names.contains(&v.as_str()), "{} is exposed", v.as_str());
    }
    // a malformed call is answered with a typed, repairable error and is logged
    let bad = m.call(3, "tools/call", json!({ "name": "look", "arguments": { "what": "beats" } }));
    assert_eq!(bad["result"]["isError"], true);
    let env: Value = serde_json::from_str(bad["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(env["error"]["code"], "E_ARGS");
    assert!(env["error"]["hint"].as_str().unwrap().contains('q'), "the hint names the right field: {env}");
    // nothing outside the 11 verbs
    let shell = m.call(4, "tools/call", json!({ "name": "shell", "arguments": { "cmd": "dir" } }));
    assert_eq!(shell["result"]["isError"], true);
    let unknown = m.call(5, "fs/read", json!({}));
    assert_eq!(unknown["error"]["code"], -32601);
    let res = m.call(6, "resources/list", json!({}));
    assert_eq!(res["result"]["resources"].as_array().unwrap().len(), 4);
    m.close();
    let space = Space::open(&p.home.join("spaces").join(&draft)).unwrap();
    let logged = space.db.events().unwrap().iter().filter(|e| matches!(e.payload, LogKind::ToolResult { is_error: true, .. })).count();
    assert_eq!(logged, 1, "the invalid look call is in the canonical log; the unknown tool never reached a verb");
    println!("P5_MCP stdio · 11 tools · E_ARGS with repair hint · no shell/fs · 4 resources · calls logged");
}

/// The verbs that succeeded in a space's log, in order.
fn ok_verbs(space: &Space) -> Vec<Verb> {
    let log = space.db.events().unwrap();
    let mut uses: BTreeMap<CallId, Verb> = BTreeMap::new();
    let mut out = Vec::new();
    for e in &log {
        match &e.payload {
            LogKind::ToolUse { call, verb, .. } => {
                uses.insert(call.clone(), *verb);
            }
            LogKind::ToolResult { call, is_error: false, .. } => {
                if let Some(v) = uses.get(call) {
                    out.push(*v);
                }
            }
            _ => {}
        }
    }
    out
}

fn framemd5(mp4: &Path) -> String {
    let out = Command::new("ffmpeg").args(["-v", "error", "-i"]).arg(mp4).args(["-map", "0:v", "-f", "framemd5", "-"]).output().expect("ffmpeg on PATH");
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).lines().filter(|l| !l.starts_with('#')).collect::<Vec<_>>().join("\n")
}

/// Run `cue-run` (the real binary) and return its report line.
fn cue_run(p: &Paths, args: &[&str]) -> Value {
    let out = Command::new(env!("CARGO_BIN_EXE_cue-run")).args(args).envs(p.env()).env("CUE_MCP", env!("CARGO_BIN_EXE_cue-mcp")).output().unwrap();
    let stdout = String::from_utf8_lossy(&out.stdout);
    for l in stdout.lines().filter(|l| l.contains(" tool.")) {
        println!("  {}", l.chars().take(160).collect::<String>());
    }
    assert!(out.status.success(), "cue-run failed: {}", String::from_utf8_lossy(&out.stderr));
    serde_json::from_str(stdout.lines().last().unwrap()).unwrap()
}

#[test]
#[ignore = "live: needs `agy` signed in (Antigravity), a GPU and ffmpeg"]
fn p5_m3_antigravity_clone_storyboard_place_render() {
    let p = paths("p5-m3");
    let clip = fixtures().join("clip/trainlikemike_916.mp4");
    let t = Instant::now();
    let report = cue_run(&p, &[
        "--provider", "antigravity", "--approve-gates", "--media", clip.to_str().unwrap(),
        "Make a vertical short from the attached clip with the @raw template. Use cue's tools only: clone a space from the clip, look at its beats, write a storyboard, place one tape-label on a beat where the speaker states the key idea, then render a draft. Keep going until the draft render is started.",
    ]);
    let secs = t.elapsed().as_secs_f64();
    let outcome: Outcome = serde_json::from_value(report["state"]["outcome"].clone()).unwrap_or_else(|_| panic!("the run ended without an outcome: {report}"));
    let Outcome::Exported { video, open_findings } = outcome else { panic!("the run did not export: {report}") };
    let sid = report["space"].as_str().unwrap();
    let space = Space::open(&p.home.join("spaces").join(sid)).unwrap();
    let verbs = ok_verbs(&space);
    let pos = |v: Verb| verbs.iter().position(|x| *x == v).unwrap_or_else(|| panic!("no successful {} in {verbs:?}", v.as_str()));
    assert!(pos(Verb::Clone) < pos(Verb::Storyboard) && pos(Verb::Storyboard) < pos(Verb::Place) && pos(Verb::Place) < pos(Verb::Render), "{verbs:?}");
    let scene = space.read("scene.kdl").unwrap().unwrap();
    let placed = scene.lines().filter(|l| l.trim_start().starts_with("component \"b")).count();
    assert!(placed >= 1, "the agent placed a component:\n{scene}");
    // determinism: the agent's export and a fresh export of the same document decode to the
    // same frames
    let rel = video.rsplit('/').next().unwrap();
    let agent_mp4 = space.path(".cue/renders").join(rel);
    let mut m = Mcp::spawn(&p, Some(sid));
    let r = m.call(1, "tools/call", json!({ "name": "render", "arguments": { "mode": "draft" } }));
    assert_eq!(r["result"]["isError"], false, "{r}");
    m.close();
    let mut renders: Vec<PathBuf> = std::fs::read_dir(space.path(".cue/renders")).unwrap().filter_map(|e| e.ok().map(|e| e.path())).filter(|p| p.extension().is_some_and(|x| x == "mp4")).collect();
    renders.sort();
    let again = renders.iter().find(|p| **p != agent_mp4).expect("a second draft");
    let (a, b) = (framemd5(&agent_mp4), framemd5(again));
    assert_eq!(a, b, "the same document exports the same frames");
    let frames = a.lines().count();
    let calls = verbs.len();
    println!("P5_M3 antigravity · {calls} verbs ok ({}) · {placed} placed · exported {video} · {open_findings} open findings · {frames} frames identical on re-export · {secs:.0}s", verbs.iter().map(|v| v.as_str()).collect::<Vec<_>>().join("→"));
}

#[test]
#[ignore = "live: needs `claude-agent-acp` and a signed-in Claude Code"]
fn p5_claude_code_acp_adapter() {
    let p = paths("p5-claude");
    let clip = fixtures().join("clip/trainlikemike_916.mp4");
    let t = Instant::now();
    let report = cue_run(&p, &[
        "--provider", "claude-code", "--media", clip.to_str().unwrap(),
        "Use cue's tools only. Clone a space from the attached clip with the @raw template, then look at beat b05. Then stop.",
    ]);
    assert_eq!(report["state"]["state"], "done", "{report}");
    let space = Space::open(&p.home.join("spaces").join(report["space"].as_str().unwrap())).unwrap();
    let verbs = ok_verbs(&space);
    assert!(verbs.contains(&Verb::Clone) && verbs.contains(&Verb::Look), "{verbs:?}");
    let text: usize = space.db.events().unwrap().iter().filter(|e| matches!(e.payload, LogKind::AssistantDelta { .. })).count();
    assert!(text > 0, "the agent's reply streamed into the log");
    println!("P5_CLAUDE claude-agent-acp · {} verbs ok ({}) · {text} streamed deltas · {:.0}s", verbs.len(), verbs.iter().map(|v| v.as_str()).collect::<Vec<_>>().join("→"), t.elapsed().as_secs_f64());
}

#[test]
#[ignore = "live: needs `agy` signed in (Antigravity), a GPU and ffmpeg"]
fn p6_m4_antigravity_builds_an_arthur_reel() {
    let p = paths("p6-m4");
    let clip = fixtures().join("clip/trainlikemike_916.mp4");
    let t = Instant::now();
    let report = cue_run(&p, &[
        "--provider", "antigravity", "--approve-gates", "--media", clip.to_str().unwrap(),
        "Make a vertical reel from the attached clip with the @template:arthur template. Use cue's tools only: clone a space from the clip with @template:arthur, read the style it returns, look at the beats, write a storyboard that follows arthur's archetypes, then place arthur's effects on the beats that earn them (captions on most beats, a behind-word on the hook, and at least one each of keyword-caption, counter-geometry, step-sequence and illustration-arthur where they fit; for an illustration use find to pick a drawing). Fix any refusal the tools return. Then render a draft. Keep going until the draft render is started.",
    ]);
    let secs = t.elapsed().as_secs_f64();
    let outcome: Outcome = serde_json::from_value(report["state"]["outcome"].clone()).unwrap_or_else(|_| panic!("the run ended without an outcome: {report}"));
    let Outcome::Exported { video, open_findings } = outcome else { panic!("the run did not export: {report}") };
    let sid = report["space"].as_str().unwrap();
    let space = Space::open(&p.home.join("spaces").join(sid)).unwrap();
    let toml = std::fs::read_to_string(space.path("space.toml")).unwrap();
    assert!(toml.contains("@template:arthur"), "the space is an arthur space:\n{toml}");
    // M4: the final document compiles with zero errors (the export is its proof) and uses
    // arthur's effects, not just captions
    let scene = space.read("scene.kdl").unwrap().unwrap();
    let used: std::collections::BTreeSet<&str> = scene
        .lines()
        .filter(|l| l.trim_start().starts_with("component \"b"))
        .filter_map(|l| l.split("use=\"").nth(1)?.split('"').next())
        .collect();
    let placed = scene.lines().filter(|l| l.trim_start().starts_with("component \"b")).count();
    let arthur = ["keyword-caption", "line-caption", "behind-word", "split-depth-title", "counter-geometry", "step-sequence", "illustration-arthur", "painting-cutaway"];
    let kinds = used.iter().filter(|u| arthur.contains(u)).count();
    assert!(placed >= 6 && kinds >= 4, "a full reel uses ≥ 4 arthur effects across ≥ 6 beats: {used:?}\n{scene}");
    let verbs = ok_verbs(&space);
    let frames = {
        let rel = video.rsplit('/').next().unwrap();
        framemd5(&space.path(".cue/renders").join(rel)).lines().count()
    };
    println!(
        "P6_M4 antigravity · @template:arthur · {} verbs ok · {placed} placed, {kinds} arthur effects {used:?} · exported {video} ({frames} frames) · {open_findings} open findings · {secs:.0}s",
        verbs.len()
    );
}
