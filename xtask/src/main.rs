//! `cargo xtask` — the build harness (11 §5).
//!
//! * `cargo xtask contracts [--check]` regenerates `contracts/` from `cue-contracts`, or fails
//!   when the committed outputs drift from the Rust types.
//! * `cargo xtask accept <phase>` runs a phase's automated acceptance suite against the real
//!   crates and prints a pass/fail table for `STATE.md`.
#![deny(clippy::todo, clippy::unimplemented)]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};
use std::time::Instant;

use clap::{Parser, Subcommand};

#[derive(Parser)]
#[command(name = "xtask", about = "cue build harness")]
struct Cli {
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Regenerate the committed contract outputs (or verify them with --check).
    Contracts {
        #[arg(long)]
        check: bool,
    },
    /// Run a phase's acceptance suite: p1, p2, …
    Accept { phase: String },
    /// Fail if any crate contains a stub marker (todo!, unimplemented!, "not implemented").
    Lint,
}

fn root() -> PathBuf {
    let here = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    here.parent().map_or(here.clone(), Path::to_path_buf)
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    let ok = match cli.cmd {
        Cmd::Contracts { check } => contracts(check),
        Cmd::Accept { phase } => accept(&phase),
        Cmd::Lint => lint().is_ok(),
    };
    if ok { ExitCode::SUCCESS } else { ExitCode::FAILURE }
}

fn contracts(check: bool) -> bool {
    let dir = root().join("contracts");
    let files = match cue_contracts::export::generate() {
        Ok(f) => f,
        Err(e) => {
            eprintln!("contracts: generation failed: {e}");
            return false;
        }
    };
    if !check {
        for (rel, body) in &files {
            let p = dir.join(rel);
            if let Some(parent) = p.parent()
                && let Err(e) = fs::create_dir_all(parent)
            {
                eprintln!("contracts: {}: {e}", parent.display());
                return false;
            }
            if let Err(e) = fs::write(&p, body) {
                eprintln!("contracts: {}: {e}", p.display());
                return false;
            }
        }
        // remove generated files that no longer exist
        for sub in ["schema", "catalog"] {
            if let Ok(rd) = fs::read_dir(dir.join(sub)) {
                for e in rd.flatten() {
                    let rel = format!("{sub}/{}", e.file_name().to_string_lossy());
                    if !files.contains_key(&rel) {
                        let _ = fs::remove_file(e.path());
                    }
                }
            }
        }
        println!("contracts: wrote {} files under contracts/", files.len());
        return true;
    }
    let mut drift = 0;
    for (rel, body) in &files {
        let p = dir.join(rel);
        match fs::read_to_string(&p) {
            Ok(committed) if committed.replace("\r\n", "\n") == *body => {}
            Ok(committed) => {
                drift += 1;
                eprintln!("contracts --check: {rel} drifted from the Rust types");
                let diff = similar::TextDiff::from_lines(committed.as_str(), body.as_str());
                for (i, line) in diff.unified_diff().context_radius(2).to_string().lines().enumerate() {
                    if i >= 30 {
                        eprintln!("  …");
                        break;
                    }
                    eprintln!("  {line}");
                }
            }
            Err(_) => {
                drift += 1;
                eprintln!("contracts --check: {rel} is missing (run `cargo xtask contracts`)");
            }
        }
    }
    for sub in ["schema", "catalog"] {
        if let Ok(rd) = fs::read_dir(dir.join(sub)) {
            for e in rd.flatten() {
                let rel = format!("{sub}/{}", e.file_name().to_string_lossy());
                if !files.contains_key(&rel) {
                    drift += 1;
                    eprintln!("contracts --check: {rel} is committed but no longer generated");
                }
            }
        }
    }
    if drift == 0 {
        println!("contracts --check: {} files match", files.len());
        true
    } else {
        eprintln!("contracts --check: {drift} file(s) drifted; contract changes need an amendment (11 §5)");
        false
    }
}

const STUB_MARKERS: &[&str] = &["todo!(", "unimplemented!(", "panic!(\"not implemented", "not yet implemented"];

/// 01 §13 "one allocator": every GPU texture and buffer is leased from `GpuPool`, so nothing in
/// the crates calls `create_texture`/`create_buffer` except the pool itself.
fn one_allocator() -> Result<(), Vec<String>> {
    let pool = root().join("crates").join("cue-core").join("src").join("gpu.rs");
    let mut bad = Vec::new();
    let mut stack = vec![root().join("crates")];
    while let Some(d) = stack.pop() {
        let Ok(rd) = fs::read_dir(&d) else { continue };
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() {
                if p.file_name().is_some_and(|n| n != "target" && n != "tests") {
                    stack.push(p);
                }
            } else if p.extension().is_some_and(|x| x == "rs")
                && p != pool
                && let Ok(src) = fs::read_to_string(&p)
            {
                for (i, line) in src.lines().enumerate() {
                    if line.contains(".create_texture(") || line.contains(".create_buffer(") {
                        bad.push(format!("{}:{}", p.display(), i + 1));
                    }
                }
            }
        }
    }
    if bad.is_empty() { Ok(()) } else { Err(bad) }
}

fn lint() -> Result<(), ()> {
    let mut bad = Vec::new();
    let mut stack = vec![root().join("crates"), root().join("xtask").join("src")];
    while let Some(d) = stack.pop() {
        let Ok(rd) = fs::read_dir(&d) else { continue };
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() {
                if p.file_name().is_some_and(|n| n != "target") {
                    stack.push(p);
                }
            } else if p.extension().is_some_and(|x| x == "rs")
                && let Ok(src) = fs::read_to_string(&p)
            {
                for (i, line) in src.lines().enumerate() {
                    // the marker list itself is data, not a stub
                    if line.contains("STUB_MARKERS") || line.trim_start().starts_with("const STUB") {
                        continue;
                    }
                    if STUB_MARKERS.iter().any(|m| line.contains(m)) && !p.ends_with("xtask/src/main.rs") {
                        bad.push(format!("{}:{}: {}", p.display(), i + 1, line.trim()));
                    }
                }
            }
        }
    }
    if bad.is_empty() {
        println!("lint: no stub markers");
        Ok(())
    } else {
        for b in &bad {
            eprintln!("lint: stub marker: {b}");
        }
        Err(())
    }
}

struct Step {
    name: &'static str,
    ok: bool,
    detail: String,
    secs: f64,
}

fn run(cmd: &mut Command) -> (bool, String) {
    match cmd.output() {
        Ok(o) => {
            let mut text = String::from_utf8_lossy(&o.stdout).into_owned();
            text.push_str(&String::from_utf8_lossy(&o.stderr));
            (o.status.success(), text)
        }
        Err(e) => (false, format!("could not start {:?}: {e}", cmd.get_program())),
    }
}

fn cargo() -> Command {
    let mut c = Command::new(std::env::var("CARGO").unwrap_or_else(|_| "cargo".into()));
    c.current_dir(root());
    c
}

fn summarize_tests(out: &str) -> String {
    let mut passed = 0u32;
    let mut failed = 0u32;
    for l in out.lines() {
        if let Some(rest) = l.strip_prefix("test result: ") {
            for part in rest.split(';') {
                let part = part.trim();
                let num = |s: &str| s.split_whitespace().next().and_then(|n| n.parse::<u32>().ok()).unwrap_or(0);
                if part.ends_with("passed") || part.starts_with("ok.") || part.starts_with("FAILED.") {
                    let p = part.trim_start_matches("ok.").trim_start_matches("FAILED.").trim();
                    if p.ends_with("passed") {
                        passed += num(p);
                    }
                } else if part.ends_with("failed") {
                    failed += num(part);
                }
            }
        }
    }
    let first_fail: Vec<&str> =
        out.lines().filter(|l| l.starts_with("test ") && l.ends_with("FAILED")).take(5).collect();
    if first_fail.is_empty() {
        format!("{passed} pass · {failed} fail")
    } else {
        format!("{passed} pass · {failed} fail · first: {}", first_fail.join(", "))
    }
}

fn npm() -> Command {
    // npm is a .cmd shim on Windows
    if cfg!(windows) {
        let mut c = Command::new("cmd");
        c.args(["/C", "npm"]);
        c
    } else {
        Command::new("npm")
    }
}

fn ts_check() -> (bool, String) {
    let dir = root().join("contracts").join("ts");
    if !dir.join("node_modules").join("typescript").exists() {
        let (ok, out) = run(npm().args(["install", "--no-audit", "--no-fund", "--silent"]).current_dir(&dir));
        if !ok {
            return (false, format!("npm install failed: {}", out.lines().last().unwrap_or_default()));
        }
    }
    let (ok, out) = run(npm().args(["run", "--silent", "typecheck"]).current_dir(&dir));
    let errors = out.lines().filter(|l| l.contains("error TS")).count();
    if ok {
        (true, "tsc --noEmit strict: 0 errors".into())
    } else {
        (
            false,
            format!(
                "tsc: {errors} error(s); first: {}",
                out.lines().find(|l| l.contains("error TS")).unwrap_or(out.lines().last().unwrap_or_default())
            ),
        )
    }
}

/// One P3 acceptance test (real models, `--ignored`), reported by its measurement line.
/// Run one ignored P3 test; its detail is every output line carrying one of `tags` (a line
/// saying BLOCKED reports what this machine could not verify).
fn p3_test(name: &str, tags: &[&str]) -> (bool, String) {
    let (ok, out) = run(cargo().args([
        "test",
        "--release",
        "-p",
        "cue-index",
        "--test",
        "p3",
        name,
        "--",
        "--ignored",
        "--nocapture",
        "--exact",
    ]));
    let found: Vec<String> =
        out.lines().filter(|l| tags.iter().any(|t| l.contains(t))).map(|l| l.trim().to_owned()).collect();
    let line = (!found.is_empty()).then(|| found.join(" · "));
    match (ok, line) {
        (true, Some(l)) => (true, l),
        (true, None) => (false, format!("{name} passed without its {} measurement", tags.join("/"))),
        (false, l) => {
            let why = out
                .lines()
                .find(|l| l.contains("panicked") || l.starts_with("error"))
                .map(str::trim)
                .unwrap_or("failed");
            let next = out.lines().skip_while(|l| !l.contains("panicked")).nth(1).unwrap_or_default().trim();
            (false, format!("{}{why} {next}", l.map(|l| format!("{l}; ")).unwrap_or_default()))
        }
    }
}

/// One test of a crate's integration suite, reported by its measurement lines (`tags`).
fn tagged_test(pkg: &str, test: &str, name: &str, ignored: bool, tags: &[&str]) -> (bool, String) {
    let mut c = cargo();
    c.args(["test", "-p", pkg, "--test", test, name, "--", "--nocapture", "--exact"]);
    if ignored {
        c.arg("--ignored");
    }
    let (ok, out) = run(&mut c);
    let found: Vec<String> = out.lines().filter(|l| tags.iter().any(|t| l.contains(t))).map(|l| l.trim().to_owned()).collect();
    match (ok, found.is_empty()) {
        (true, false) => (true, found.join(" · ")),
        (true, true) => (false, format!("{name} passed without its {} line", tags.join("/"))),
        (false, _) => {
            let why = out.lines().find(|l| l.contains("panicked") || l.starts_with("error")).map(str::trim).unwrap_or("failed");
            let next = out.lines().skip_while(|l| !l.contains("panicked")).nth(1).unwrap_or_default().trim();
            (false, format!("{why} {next}"))
        }
    }
}

fn accept(phase: &str) -> bool {
    let started = Instant::now();
    let mut steps: Vec<Step> = Vec::new();
    let mut step = |name: &'static str, f: &mut dyn FnMut() -> (bool, String)| {
        let t = Instant::now();
        let (ok, detail) = f();
        println!("[{}] {name}: {detail}", if ok { "pass" } else { "FAIL" });
        steps.push(Step { name, ok, detail, secs: t.elapsed().as_secs_f64() });
    };
    match phase {
        "p1" => {
            step("stub lint", &mut || (lint().is_ok(), "todo!/unimplemented!/not-implemented markers".into()));
            step("clippy -D warnings (cue-contracts, xtask)", &mut || {
                let (ok, out) = run(cargo().args([
                    "clippy",
                    "-p",
                    "cue-contracts",
                    "-p",
                    "xtask",
                    "--all-targets",
                    "--",
                    "-D",
                    "warnings",
                ]));
                let n = out.lines().filter(|l| l.starts_with("error") || l.starts_with("warning")).count();
                (ok, if ok { "clean".into() } else { format!("{n} diagnostics") })
            });
            step("unit + golden + Run FSM property tests", &mut || {
                let (ok, out) = run(cargo().args(["test", "-p", "cue-contracts", "--", "--test-threads=8"]));
                (ok, summarize_tests(&out))
            });
            step("contracts --check", &mut || {
                let ok = contracts(true);
                (
                    ok,
                    if ok {
                        "committed schemas, TS bindings and catalogs match".into()
                    } else {
                        "drift (see above)".into()
                    },
                )
            });
            step("TS bindings type-check", &mut ts_check);
        }
        "p2" => {
            step("P1 suite still green (contracts, goldens, FSM)", &mut || {
                let (ok, out) = run(cargo().args(["test", "-p", "cue-contracts"]));
                (ok, summarize_tests(&out))
            });
            step("clippy -D warnings (engine crates)", &mut || {
                let (ok, out) = run(cargo().args([
                    "clippy",
                    "-p",
                    "cue-doc",
                    "-p",
                    "cue-core",
                    "-p",
                    "cue-media",
                    "--all-targets",
                    "--",
                    "-D",
                    "warnings",
                ]));
                let n = out.lines().filter(|l| l.starts_with("error")).count();
                (ok, if ok { "clean".into() } else { format!("{n} errors") })
            });
            step("cue-doc: resolution, incremental, printer, patches", &mut || {
                let (ok, out) = run(cargo().args(["test", "--release", "-p", "cue-doc"]));
                (ok, summarize_tests(&out))
            });
            step("incremental compile ≤ 50 ms", &mut || {
                let (ok, out) = run(cargo().args([
                    "test",
                    "--release",
                    "-p",
                    "cue-doc",
                    "--test",
                    "compile",
                    "p2_incremental",
                    "--",
                    "--ignored",
                    "--nocapture",
                ]));
                (ok, out.lines().find(|l| l.contains("P2_INCREMENTAL")).unwrap_or("no measurement").trim().to_owned())
            });
            step("cue-core: solver, fonts (fallback goldens), GPU determinism", &mut || {
                let (ok, out) = run(cargo().args(["test", "--release", "-p", "cue-core"]));
                (ok, summarize_tests(&out))
            });
            step(
                "cue-media: HW decode + fallback, proxies, export + determinism, audio, frozen traits, preview stream",
                &mut || {
                    let (ok, out) = run(cargo().args(["test", "--release", "-p", "cue-media"]));
                    (ok, summarize_tests(&out))
                },
            );
            step("export speed 1080x1920 (gate needs RTX-3060 class + CUE_PERF_GATE=1)", &mut || {
                let (ok, out) = run(cargo().args([
                    "test",
                    "--release",
                    "-p",
                    "cue-media",
                    "--test",
                    "media",
                    "p2_full",
                    "--",
                    "--ignored",
                    "--nocapture",
                ]));
                let line =
                    out.lines().find(|l| l.contains("P2_EXPORT_SPEED")).unwrap_or("no measurement").trim().to_owned();
                // the gate is ≥ 3× realtime (60 s in ≤ 20 s, 01 §10); CUE_PERF_GATE=1 also makes
                // the test itself assert it (the RTX-3060-class runner)
                let factor = line
                    .split_whitespace()
                    .nth(1)
                    .and_then(|x| x.trim_end_matches('x').parse::<f64>().ok())
                    .unwrap_or(0.0);
                let gated = std::env::var("CUE_PERF_GATE").as_deref() == Ok("1");
                (ok && factor >= 3.0, if gated { format!("{line}; gated") } else { line })
            });
            step(
                "one allocator: GPU textures and buffers only through GpuPool (01 §13)",
                &mut || match one_allocator() {
                    Ok(()) => (true, "create_texture/create_buffer only in cue-core/src/gpu.rs".into()),
                    Err(bad) => (false, bad.join("; ")),
                },
            );
            step("10-minute GPU budget soak (01 §13)", &mut || {
                let mut c = cargo();
                c.args(["test", "--release", "-p", "cue-media", "--test", "soak", "p2_gpu_budget", "--", "--ignored"])
                    .args(["--nocapture"]);
                if std::env::var_os("CUE_SOAK_SECS").is_none() {
                    c.env("CUE_SOAK_SECS", "600");
                }
                let (ok, out) = run(&mut c);
                (ok, out.lines().find(|l| l.contains("P2_SOAK")).unwrap_or("no measurement").trim().to_owned())
            });
            step("60 s export from a real 60 s clip with index records", &mut || {
                p3_test("p3_real_clip_export_from_real_beats", &["P3_EXPORT ", "P3_EXPORT_MATTE"])
            });
        }
        "p3" => {
            step("clippy -D warnings (cue-index)", &mut || {
                let (ok, out) =
                    run(cargo().args(["clippy", "-p", "cue-index", "--all-targets", "--", "-D", "warnings"]));
                let n = out.lines().filter(|l| l.starts_with("error")).count();
                (ok, if ok { "clean".into() } else { format!("{n} errors") })
            });
            step("cue-index unit tests (DSP, flow, plane store, segmentation, eyes parsing)", &mut || {
                let (ok, out) = run(cargo().args(["test", "--release", "-p", "cue-index", "--lib", "--bins"]));
                (ok, summarize_tests(&out))
            });
            step("first-run model download, sha256-verified", &mut || {
                p3_test("p3_download_is_checksum_verified", &["P3_DOWNLOAD"])
            });
            step("Groq key pool against the real API (refused key retired; failover with the user's keys)", &mut || {
                p3_test("p3_groq_pool_against_the_real_api", &["P3_GROQ_AUTH", "P3_GROQ_KEYS"])
            });
            step("word starts within ±2 frames (SAPI ground truth; Groq, or the on-device opt-in without a key)", &mut || {
                p3_test("p3_alignment_within_two_frames", &["P3_ALIGN ", "P3_NOTE"])
            });
            step("full index of a real 60 s clip (cached): beats, anchors, eyes; lazy matte flicker ≤ 0.04", &mut || {
                p3_test("p3_full_index_of_a_real_clip", &["P3_INDEX", "P3_MATTE"])
            });
            step("eyes providers answer a shot (the user's own sign-in / keys)", &mut || {
                p3_test("p3_eyes_provider_answers_a_shot", &["P3_EYES"])
            });
            step("offline first run defers, then completes (8 s clip)", &mut || {
                p3_test("p3_offline_first_run_defers_then_completes", &["P3_OFFLINE "])
            });
            step("killed cue-indexd resumes from its last finished stage (8 s clip, pipes drained)", &mut || {
                p3_test("p3_killed_worker_resumes", &["P3_RESUME"])
            });
            step("60 s real-clip export from real beat records (the P2 gate)", &mut || {
                p3_test("p3_real_clip_export_from_real_beats", &["P3_EXPORT ", "P3_EXPORT_MATTE"])
            });
        }
        "p4" => {
            step("clippy -D warnings (cue-doc, cue-core)", &mut || {
                let (ok, out) = run(cargo().args([
                    "clippy",
                    "-p",
                    "cue-doc",
                    "-p",
                    "cue-core",
                    "--all-targets",
                    "--",
                    "-D",
                    "warnings",
                ]));
                let n = out.lines().filter(|l| l.starts_with("error")).count();
                (ok, if ok { "clean".into() } else { format!("{n} errors") })
            });
            step("kit manifests + layouts (cue-doc lib)", &mut || {
                let (ok, out) = run(cargo().args(["test", "-p", "cue-doc", "--lib"]));
                (ok, summarize_tests(&out))
            });
            step("kit rasters, odometer, cursor (cue-core lib)", &mut || {
                let (ok, out) = run(cargo().args(["test", "-p", "cue-core", "--lib"]));
                (ok, summarize_tests(&out))
            });
            step("13 primitives, 5 rig verbs, 5 materials rendered deterministically", &mut || {
                let (ok, out) = run(cargo().args(["test", "-p", "cue-core", "--test", "kit", "--", "--nocapture"]));
                let found: Vec<&str> = out.lines().filter(|l| l.contains("P4_")).map(str::trim).collect();
                (ok, if found.is_empty() { summarize_tests(&out) } else { found.join(" · ") })
            });
        }
        "p5" => {
            step("clippy -D warnings (cue-agents, cue-harness)", &mut || {
                let (ok, out) = run(cargo().args(["clippy", "-p", "cue-agents", "-p", "cue-harness", "--all-targets", "--", "-D", "warnings"]));
                let n = out.lines().filter(|l| l.starts_with("error")).count();
                (ok, if ok { "clean".into() } else { format!("{n} errors") })
            });
            step("executor, projection, ACP/native wire, manifests (cue-agents lib)", &mut || {
                let (ok, out) = run(cargo().args(["test", "-p", "cue-agents", "--lib"]));
                (ok, summarize_tests(&out))
            });
            step("Run FSM restart + abort repair the log", &mut || tagged_test("cue-agents", "p5", "p5_restart_and_abort_repair_the_log", false, &["P5_FSM"]));
            step("MCP server over stdio", &mut || tagged_test("cue-agents", "p5", "p5_mcp_server_speaks_the_11_verbs", false, &["P5_MCP"]));
            step("space verbs on the real clip (clone…render, taste, lineage)", &mut || {
                let (ok, out) = run(cargo().args(["test", "-p", "cue-harness", "--test", "verbs"]));
                (ok, summarize_tests(&out))
            });
            step("canvas Half 1: meaning-triad from diagram-morph", &mut || {
                tagged_test("cue-harness", "canvas", "p5_canvas_half1_builds_a_component_the_benchmark_way", false, &["P5_CANVAS"])
            });
            step("M3: Antigravity ACP drives clone→storyboard→place→render", &mut || {
                tagged_test("cue-agents", "p5", "p5_m3_antigravity_clone_storyboard_place_render", true, &["P5_M3"])
            });
            step("Claude Code ACP adapter", &mut || tagged_test("cue-agents", "p5", "p5_claude_code_acp_adapter", true, &["P5_CLAUDE"]));
        }
        "p6" => {
            step("clippy -D warnings (engine, harness, agents)", &mut || {
                let (ok, out) = run(cargo().args([
                    "clippy", "-p", "cue-core", "-p", "cue-doc", "-p", "cue-res", "-p", "cue-harness", "-p", "cue-agents", "--all-targets", "--", "-D", "warnings",
                ]));
                let n = out.lines().filter(|l| l.starts_with("error")).count();
                (ok, if ok { "clean".into() } else { format!("{n} errors") })
            });
            step("text blocks + imported line art (cue-core lib)", &mut || {
                let (ok, out) = run(cargo().args(["test", "-p", "cue-core", "--lib"]));
                (ok, summarize_tests(&out))
            });
            step("M4: @template:arthur clones, its effects place + render on the real clip", &mut || {
                tagged_test("cue-harness", "arthur", "p6_arthur_effects_place_and_render_on_the_real_clip", false, &["P6_CLONE", "P6_ARTHUR"])
            });
            step("M4: Antigravity builds a full arthur reel with zero compile errors", &mut || {
                tagged_test("cue-agents", "p5", "p6_m4_antigravity_builds_an_arthur_reel", true, &["P6_M4"])
            });
        }
        other => {
            let known = ["p6", "p7", "p8"];
            let msg = if known.contains(&other) {
                format!("phase {other} has no acceptance suite yet: its crates are not built (see STATE.md)")
            } else {
                format!("unknown phase {other:?}; phases are p1..p8")
            };
            step("phase", &mut || (false, msg.clone()));
        }
    }
    let ok = steps.iter().all(|s| s.ok);
    println!();
    println!("accept {phase}: {} in {:.1}s", if ok { "PASS" } else { "FAIL" }, started.elapsed().as_secs_f64());
    println!("| step | result | detail | time |");
    println!("|---|---|---|---|");
    for s in &steps {
        println!("| {} | {} | {} | {:.1}s |", s.name, if s.ok { "pass" } else { "FAIL" }, s.detail, s.secs);
    }
    ok
}
