//! The sandboxed script tool: a Python script for craft the fixed tools do not cover (a
//! generative pattern, a bespoke diagram, a LUT fitted from a still). It runs isolated (`-I`:
//! no user site, no `PYTHON*` environment), with a scrubbed environment, its working folder set
//! to a fresh output folder, a time limit, and a fixed audit-hook prelude that refuses the
//! network, subprocesses, native code loading and any write outside `CUE_OUT`. Audit hooks
//! cannot be removed once installed, so the script cannot lift them.

use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// Installed before the script runs; the script follows on the next line.
pub const PRELUDE: &str = r#"import sys, os
def __cue_sandbox():
    out = os.path.realpath(os.environ["CUE_OUT"])
    deny_mods = {"socket", "_socket", "ssl", "_ssl", "subprocess", "_posixsubprocess", "multiprocessing",
                 "ctypes", "_ctypes", "cffi", "_winapi", "winreg", "msvcrt", "pty", "urllib.request",
                 "http.client", "ftplib", "smtplib", "telnetlib", "webbrowser"}
    deny_ev = ("socket.", "subprocess.", "os.system", "os.exec", "os.posix_spawn", "os.spawn",
               "os.fork", "os.startfile", "os.kill", "ctypes.", "winreg.", "_winapi.", "os.putenv",
               "os.unsetenv")
    w_flags = os.O_WRONLY | os.O_RDWR | os.O_APPEND | os.O_CREAT | os.O_TRUNC
    def inside(p):
        try:
            r = os.path.realpath(os.fsdecode(p))
        except Exception:
            return False
        return r == out or r.startswith(out + os.sep)
    def hook(ev, args):
        if ev == "import" and args and (args[0] in deny_mods or str(args[0]).split(".")[0] in ("ctypes", "_ctypes")):
            raise PermissionError("cue sandbox: import of " + str(args[0]) + " is not allowed")
        if ev.startswith(deny_ev):
            raise PermissionError("cue sandbox: " + ev + " is not allowed")
        if ev == "open":
            path, mode, flags = args
            writes = (isinstance(flags, int) and flags & w_flags) or (isinstance(mode, str) and any(c in mode for c in "wax+"))
            if writes and isinstance(path, (str, bytes, os.PathLike)) and not inside(path):
                raise PermissionError("cue sandbox: writes go to CUE_OUT only")
        if ev in ("os.remove", "os.rename", "os.mkdir", "os.rmdir", "os.chmod", "os.link", "os.symlink",
                  "os.truncate", "os.utime", "shutil.rmtree", "shutil.copyfile", "shutil.move"):
            for a in args[:2]:
                if isinstance(a, (str, bytes, os.PathLike)) and not inside(a):
                    raise PermissionError("cue sandbox: " + ev + " outside CUE_OUT")
    sys.addaudithook(hook)
    import random
    random.seed(int(os.environ.get("CUE_SEED", "0")))
__cue_sandbox()
del __cue_sandbox
"#;

/// What a script left behind.
#[derive(Debug)]
pub struct ScriptRun {
    pub files: Vec<PathBuf>,
    pub log: String,
}

/// The Python interpreter: `CUE_PYTHON`, else `python3` / `python` / `py -3` on the PATH.
fn python() -> Option<Vec<String>> {
    if let Ok(p) = std::env::var("CUE_PYTHON")
        && !p.is_empty()
    {
        return Some(vec![p]);
    }
    for c in [vec!["python3"], vec!["python"], vec!["py", "-3"]] {
        let ok = Command::new(c[0]).args(&c[1..]).arg("-c").arg("import sys").stdout(Stdio::null()).stderr(Stdio::null()).status();
        if ok.is_ok_and(|s| s.success()) {
            return Some(c.into_iter().map(str::to_owned).collect());
        }
    }
    None
}

/// Run `source` sandboxed with `out` as its only writable folder.
///
/// # Errors
/// No interpreter, the script failed or broke a sandbox rule, or it ran past its time.
pub fn run(source: &str, out: &Path, timeout_s: u32, seed: u64) -> Result<ScriptRun, String> {
    let py = python().ok_or("no Python interpreter (set CUE_PYTHON or put python on the PATH)")?;
    std::fs::create_dir_all(out).map_err(|e| format!("{}: {e}", out.display()))?;
    let out = out.canonicalize().map_err(|e| format!("{}: {e}", out.display()))?;
    // the interpreter compares plain paths: drop Windows' verbatim prefix
    let out = PathBuf::from(out.display().to_string().trim_start_matches(r"\\?\"));
    let script = out.join(".cue-script.py");
    std::fs::write(&script, format!("{PRELUDE}{source}\n")).map_err(|e| e.to_string())?;
    let mut cmd = Command::new(&py[0]);
    cmd.args(&py[1..])
        .arg("-I")
        .arg("-B")
        .arg(&script)
        .current_dir(&out)
        .env_clear()
        .env("CUE_OUT", &out)
        .env("CUE_SEED", seed.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // the interpreter's own DLL lookup needs the system root on Windows
    for k in ["SYSTEMROOT", "WINDIR", "PATH", "LOCALAPPDATA", "APPDATA"] {
        if let Ok(v) = std::env::var(k) {
            cmd.env(k, v);
        }
    }
    let mut child = cmd.spawn().map_err(|e| format!("{}: {e}", py[0]))?;
    let pipe = |r: Option<Box<dyn std::io::Read + Send>>| {
        std::thread::spawn(move || {
            let mut s = String::new();
            if let Some(mut r) = r {
                let _ = r.read_to_string(&mut s);
            }
            s
        })
    };
    let so = pipe(child.stdout.take().map(|x| Box::new(x) as Box<dyn std::io::Read + Send>));
    let se = pipe(child.stderr.take().map(|x| Box::new(x) as Box<dyn std::io::Read + Send>));
    let limit = Duration::from_secs(u64::from(if timeout_s == 0 { 30 } else { timeout_s.clamp(1, 120) }));
    let start = Instant::now();
    let status = loop {
        if let Some(s) = child.try_wait().map_err(|e| e.to_string())? {
            break Some(s);
        }
        if start.elapsed() > limit {
            let _ = child.kill();
            let _ = child.wait();
            break None;
        }
        std::thread::sleep(Duration::from_millis(25));
    };
    let _ = std::fs::remove_file(&script);
    let (stdout, stderr) = (so.join().unwrap_or_default(), se.join().unwrap_or_default());
    let tail = |s: &str| s.lines().rev().take(20).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n");
    let Some(status) = status else {
        return Err(format!("the script ran past {} s and was stopped", limit.as_secs()));
    };
    if !status.success() {
        return Err(format!("the script failed ({status}):\n{}", tail(&stderr)));
    }
    let mut files: Vec<PathBuf> = std::fs::read_dir(&out)
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| p.is_file() && p.extension().and_then(|x| x.to_str()).is_some_and(|x| matches!(x, "svg" | "png" | "cube")))
        .collect();
    files.sort();
    Ok(ScriptRun { files, log: tail(&format!("{stdout}{stderr}")) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_sandbox_writes_inside_and_refuses_the_rest() {
        if python().is_none() {
            return;
        }
        let d = tempfile::tempdir().unwrap_or_else(|e| panic!("{e}"));
        let ok = run(
            "open('dot.svg','w').write('<svg viewBox=\"0 0 10 10\"><path d=\"M1 1 L9 9\"/></svg>')\nprint('made')",
            d.path(),
            20,
            1,
        )
        .unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(ok.files.len(), 1);
        assert!(ok.log.contains("made"));
        let outside = d.path().parent().unwrap_or(d.path()).join("cue-escape.txt");
        let src = format!("open(r'{}','w').write('x')", outside.display());
        assert!(run(&src, &d.path().join("b"), 20, 1).is_err_and(|e| e.contains("CUE_OUT")));
        assert!(!outside.exists());
        assert!(run("import socket", &d.path().join("c"), 20, 1).is_err_and(|e| e.contains("sandbox")));
        assert!(run("import os\nos.system('echo hi')", &d.path().join("e"), 20, 1).is_err_and(|e| e.contains("sandbox")));
        assert!(run("while True: pass", &d.path().join("f"), 1, 1).is_err_and(|e| e.contains("stopped")));
    }
}
