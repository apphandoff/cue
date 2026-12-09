//! The Eyes Service providers (03 §5): the only code that shows pixels to a vision model.
//!
//! - [`AcpEyes`] (default): a headless Antigravity `agy acp` session per batch, speaking the
//!   Agent Client Protocol (JSON-RPC over stdio) with the user's own sign-in, in a temporary
//!   working directory. ACP prompts take images, not video, so a clip travels as its frames at
//!   the requested rate, each labelled with its time.
//! - [`GeminiApiEyes`]: direct REST to the Gemini API with `GEMINI_API_KEY`.
//! - [`GroqEyes`]: Groq's vision chat on the user's Groq key pool ([`crate::groq`]); the model
//!   takes three images a request, so frames travel as labelled contact sheets.
//!
//! Every call carries the answer's JSON schema and a `prompt_version`. An answer that does not
//! parse or validate gets one repair turn quoting the error; after that the call fails with
//! [`EyesError::InvalidJson`] and the caller marks the beats `eyes=failed` (03 §5). Only the
//! user's own provider is contacted (00 invariant 9).

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use base64::Engine as _;
use cue_contracts::critic::{ClipRef, CompareAnswer, CompareRequest, Health, ShotsAnswer, ShotsRequest};
use cue_contracts::time::Ticks;
use cue_contracts::traits::{EyesError, EyesProvider};
use cue_media::ff;
use serde::de::DeserializeOwned;

/// Frames of a clip as PNGs at `height` pixels, with their times.
pub fn clip_frames(clip: &ClipRef, height: u32, max: usize) -> Result<Vec<(f64, Vec<u8>)>, EyesError> {
    let me = |e: ff::MediaError| EyesError::Provider(format!("clip {}: {e}", clip.path));
    let mut reader = ff::VideoReader::open(Path::new(&clip.path)).map_err(me)?;
    let mut fit = ff::Fit::default();
    let step = 1.0 / clip.fps.max(0.1);
    let n = (((clip.end_s - clip.start_s) / step).floor() as usize + 1).clamp(1, max.max(1));
    let span = (clip.end_s - clip.start_s).max(0.0);
    let mut out = Vec::with_capacity(n);
    for k in 0..n {
        let t = if n == 1 { clip.start_s + span / 2.0 } else { clip.start_s + span * k as f64 / (n - 1) as f64 };
        let f = reader.frame_at(Ticks::from_secs_f64(t)).map_err(me)?;
        let w = ((f64::from(f.desc.w) * f64::from(height) / f64::from(f.desc.h)).round() as u32).max(2) / 2 * 2;
        let rgba = fit.rgba(&f, w, height).map_err(me)?;
        let mut png_bytes = Vec::new();
        {
            let mut enc = png::Encoder::new(&mut png_bytes, w, height);
            enc.set_color(png::ColorType::Rgba);
            enc.set_depth(png::BitDepth::Eight);
            let mut wr = enc.write_header().map_err(|e| EyesError::Provider(e.to_string()))?;
            wr.write_image_data(&rgba.data).map_err(|e| EyesError::Provider(e.to_string()))?;
        }
        out.push((t, png_bytes));
    }
    Ok(out)
}

/// One prompt: text and images, in order.
#[derive(Debug, Clone, PartialEq)]
pub enum Part {
    Text(String),
    Png(Vec<u8>),
}

/// The answer text, parsed: the first JSON object in it (models wrap answers in fences).
pub fn parse_json<T: DeserializeOwned>(text: &str) -> Result<T, String> {
    let s = text.trim();
    let s = s.strip_prefix("```json").or_else(|| s.strip_prefix("```")).unwrap_or(s);
    let s = s.strip_suffix("```").unwrap_or(s).trim();
    let start = s.find('{').ok_or("no JSON object in the answer")?;
    let end = s.rfind('}').ok_or("no JSON object in the answer")?;
    serde_json::from_str(&s[start..=end]).map_err(|e| e.to_string())
}

fn schema_of<T: schemars::JsonSchema>() -> String {
    serde_json::to_string(&schemars::schema_for!(T)).unwrap_or_default()
}

/// The stage-7 prompt (02 §7).
pub fn shots_prompt(req: &ShotsRequest, frames: &[(f64, Vec<u8>)]) -> Vec<Part> {
    let mut p = vec![Part::Text(format!(
        "You are the eyes of a video editor (prompt version {}). Do not use any tools and do not edit files. \
         Below are frames of one shot ({}) sampled at {:.0} fps, each preceded by its time in seconds. \
         The spoken beats of this shot, with times and words:\n{}\n\n\
         Report, keyed by beat id: gestures that carry meaning (point, count on fingers, lean in, open palms, shrug) \
         with the word they land on; expressions that change meaning (smirk, disbelief); on-screen text in the \
         source; props held or shown, each with a box [x, y, w, h] normalised 0-1 on one named frame time; and a \
         scene description of at most 12 words. Leave lists empty when nothing qualifies. Answer with only one \
         JSON object matching this JSON schema, no prose:\n{}",
        req.prompt_version,
        req.shot,
        req.clip.fps,
        req.beats.join("\n"),
        schema_of::<ShotsAnswer>()
    ))];
    for (t, png) in frames {
        p.push(Part::Text(format!("t={t:.2}s")));
        p.push(Part::Png(png.clone()));
    }
    p
}

/// The gate-2 prompt (09 §3).
pub fn compare_prompt(req: &CompareRequest, a: &[(f64, Vec<u8>)], b: &[(f64, Vec<u8>)]) -> Vec<Part> {
    let mut p = vec![Part::Text(format!(
        "You review a motion-graphics edit (prompt version {}). Do not use any tools. Clip A is the rendered beat \
         {} (speech: {}); clip B is a reference of the same kind. Judge A against B: is A alive (motion that \
         breathes, nothing frozen), is its craft as good (easing, layering, light, type), how strong is the idea, \
         does it match B's style, at which time in A is the weakest moment, and the one fix that matters most. \
         Answer with only one JSON object matching this JSON schema:\n{}",
        req.prompt_version,
        req.beat,
        req.speech,
        schema_of::<CompareAnswer>()
    ))];
    p.push(Part::Text("Clip A:".into()));
    for (t, png) in a {
        p.push(Part::Text(format!("A t={t:.2}s")));
        p.push(Part::Png(png.clone()));
    }
    p.push(Part::Text("Clip B:".into()));
    for (t, png) in b {
        p.push(Part::Text(format!("B t={t:.2}s")));
        p.push(Part::Png(png.clone()));
    }
    p
}

fn classify(msg: &str) -> EyesError {
    let m = msg.to_ascii_lowercase();
    if m.contains("quota") || m.contains("429") || m.contains("resource_exhausted") || m.contains("rate limit") {
        EyesError::Quota { retry_after_s: 600 }
    } else if m.contains("auth") || m.contains("sign in") || m.contains("login") || m.contains("401") || m.contains("credential") {
        EyesError::AuthExpired
    } else if m.contains("network") || m.contains("dns") || m.contains("unreachable") || m.contains("offline") || m.contains("timed out") {
        EyesError::Offline
    } else {
        EyesError::Provider(msg.to_owned())
    }
}

// ── Antigravity over ACP ──────────────────────────────────────────────────────────────────

/// Where `agy` is: `CUE_AGY`, the installer's location, then `PATH`.
#[must_use]
pub fn find_agy() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("CUE_AGY") {
        let p = PathBuf::from(p);
        return p.is_file().then_some(p);
    }
    let exe = if cfg!(windows) { "agy.exe" } else { "agy" };
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let p = PathBuf::from(local).join("agy").join("bin").join(exe);
        if p.is_file() {
            return Some(p);
        }
    }
    std::env::var_os("PATH").and_then(|path| std::env::split_paths(&path).map(|d| d.join(exe)).find(|p| p.is_file()))
}

/// A running `agy acp` with one session.
struct AcpSession {
    child: Child,
    stdin: ChildStdin,
    rx: mpsc::Receiver<serde_json::Value>,
    next: u64,
    session: String,
    _dir: TempDir,
}

/// A temporary working directory, removed on drop.
struct TempDir(PathBuf);

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

impl Drop for AcpSession {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl AcpSession {
    fn start(agy: &Path, model: &str) -> Result<AcpSession, EyesError> {
        let dir = std::env::temp_dir().join(format!(
            "cue-eyes-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos())
        ));
        std::fs::create_dir_all(&dir).map_err(|e| EyesError::Provider(e.to_string()))?;
        let dir = TempDir(dir);
        let mut child = Command::new(agy)
            .arg("acp")
            .current_dir(&dir.0)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| EyesError::Provider(format!("cannot start {}: {e}", agy.display())))?;
        let stdin = child.stdin.take().ok_or_else(|| EyesError::Provider("agy: no stdin".into()))?;
        let stdout = child.stdout.take().ok_or_else(|| EyesError::Provider("agy: no stdout".into()))?;
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&line)
                    && tx.send(v).is_err() {
                        break;
                    }
            }
        });
        let mut s = AcpSession { child, stdin, rx, next: 1, session: String::new(), _dir: dir };
        s.call(
            "initialize",
            serde_json::json!({"protocolVersion": 1, "clientCapabilities": {"fs": {"readTextFile": false, "writeTextFile": false}, "terminal": false}}),
            Duration::from_secs(60),
            &mut |_| {},
        )?;
        let cwd = s._dir.0.to_string_lossy().into_owned();
        let r = s.call("session/new", serde_json::json!({"cwd": cwd, "mcpServers": []}), Duration::from_secs(120), &mut |_| {})?;
        s.session = r["sessionId"].as_str().ok_or_else(|| EyesError::Provider("agy: no session id".into()))?.to_owned();
        let models: Vec<String> = r["models"]["availableModels"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|m| m["modelId"].as_str().map(str::to_owned))
            .collect();
        // the configured model at low effort when offered (`gemini-4-hydrogen-low`), else as is
        let want = format!("{model}-low");
        let pick = models.iter().find(|m| **m == want).or_else(|| models.iter().find(|m| **m == model));
        if let Some(m) = pick.cloned() {
            let sid = s.session.clone();
            s.call("session/set_model", serde_json::json!({"sessionId": sid, "modelId": m}), Duration::from_secs(60), &mut |_| {})?;
        }
        Ok(s)
    }

    fn send(&mut self, v: &serde_json::Value) -> Result<(), EyesError> {
        let mut line = serde_json::to_string(v).map_err(|e| EyesError::Provider(e.to_string()))?;
        line.push('\n');
        self.stdin.write_all(line.as_bytes()).and_then(|()| self.stdin.flush()).map_err(|e| EyesError::Provider(format!("agy exited: {e}")))
    }

    /// A request; notifications go to `on_update`; agent→client requests are answered (a
    /// permission request is always refused: the eyes never act).
    fn call(
        &mut self,
        method: &str,
        params: serde_json::Value,
        timeout: Duration,
        on_update: &mut dyn FnMut(&serde_json::Value),
    ) -> Result<serde_json::Value, EyesError> {
        let id = self.next;
        self.next += 1;
        self.send(&serde_json::json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))?;
        let deadline = Instant::now() + timeout;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(EyesError::Offline);
            }
            let msg = match self.rx.recv_timeout(left) {
                Ok(m) => m,
                Err(mpsc::RecvTimeoutError::Timeout) => return Err(EyesError::Offline),
                Err(mpsc::RecvTimeoutError::Disconnected) => return Err(EyesError::Provider("agy exited".into())),
            };
            match (msg.get("id"), msg.get("method")) {
                (Some(i), None) if i.as_u64() == Some(id) => {
                    if let Some(e) = msg.get("error") {
                        let text = e["message"].as_str().unwrap_or("error").to_owned();
                        let code = e["code"].as_i64().unwrap_or(0);
                        return Err(if code == -32000 { EyesError::AuthExpired } else { classify(&format!("{text} {}", e["data"])) });
                    }
                    return Ok(msg["result"].clone());
                }
                (Some(i), Some(m)) => {
                    let reply = if m == "session/request_permission" {
                        serde_json::json!({"jsonrpc": "2.0", "id": i, "result": {"outcome": {"outcome": "cancelled"}}})
                    } else {
                        serde_json::json!({"jsonrpc": "2.0", "id": i, "error": {"code": -32601, "message": "not supported by cue"}})
                    };
                    self.send(&reply)?;
                }
                (None, Some(_)) => on_update(&msg),
                _ => {}
            }
        }
    }

    /// One prompt turn; returns the agent's message text.
    fn prompt(&mut self, parts: &[Part]) -> Result<String, EyesError> {
        let blocks: Vec<serde_json::Value> = parts
            .iter()
            .map(|p| match p {
                Part::Text(t) => serde_json::json!({"type": "text", "text": t}),
                Part::Png(b) => serde_json::json!({"type": "image", "mimeType": "image/png",
                    "data": base64::engine::general_purpose::STANDARD.encode(b)}),
            })
            .collect();
        let mut text = String::new();
        let sid = self.session.clone();
        let r = self.call(
            "session/prompt",
            serde_json::json!({"sessionId": sid, "prompt": blocks}),
            Duration::from_secs(600),
            &mut |m| {
                let u = &m["params"]["update"];
                if u["sessionUpdate"] == "agent_message_chunk"
                    && let Some(t) = u["content"]["text"].as_str() {
                        text.push_str(t);
                    }
            },
        )?;
        match r["stopReason"].as_str() {
            Some("end_turn") | None => Ok(text),
            Some("refusal") => Err(EyesError::Provider("the model refused".into())),
            Some(other) if text.is_empty() => Err(classify(other)),
            Some(_) => Ok(text),
        }
    }
}

/// Ask, parse, validate; one repair turn with the error.
fn ask<T: DeserializeOwned>(
    turn: &mut dyn FnMut(&[Part]) -> Result<String, EyesError>,
    parts: Vec<Part>,
    validate: &dyn Fn(&T) -> Result<(), String>,
) -> Result<T, EyesError> {
    let first = turn(&parts)?;
    let err = match parse_json::<T>(&first).and_then(|v| validate(&v).map(|()| v)) {
        Ok(v) => return Ok(v),
        Err(e) => e,
    };
    let repair = vec![Part::Text(format!(
        "That answer was not valid: {err}. Answer again with only the corrected JSON object that matches the schema."
    ))];
    let second = turn(&repair)?;
    parse_json::<T>(&second).and_then(|v| validate(&v).map(|()| v)).map_err(EyesError::InvalidJson)
}

/// Antigravity, the default eyes.
#[derive(Debug, Clone)]
pub struct AcpEyes {
    pub agy: PathBuf,
    /// `gemini-4-hydrogen`; the `-low` effort variant is used when offered.
    pub model: String,
}

impl AcpEyes {
    #[must_use]
    pub fn detect() -> Option<AcpEyes> {
        find_agy().map(|agy| AcpEyes { agy, model: "gemini-4-hydrogen".into() })
    }
}

#[async_trait]
impl EyesProvider for AcpEyes {
    fn id(&self) -> &str {
        "antigravity"
    }

    async fn describe_shots(&self, req: ShotsRequest) -> Result<ShotsAnswer, EyesError> {
        let frames = clip_frames(&req.clip, 320, 60)?;
        let mut s = AcpSession::start(&self.agy, &self.model)?;
        ask(&mut |p| s.prompt(p), shots_prompt(&req, &frames), &ShotsAnswer::validate)
    }

    async fn compare_beats(&self, req: CompareRequest) -> Result<CompareAnswer, EyesError> {
        let a = clip_frames(&req.beat_clip, 480, 48)?;
        let b = clip_frames(&req.ref_clip, 480, 48)?;
        let mut s = AcpSession::start(&self.agy, &self.model)?;
        ask(&mut |p| s.prompt(p), compare_prompt(&req, &a, &b), &|_: &CompareAnswer| Ok(()))
    }

    async fn health(&self) -> Health {
        match AcpSession::start(&self.agy, &self.model) {
            Ok(_) => Health::Ok,
            Err(EyesError::Quota { retry_after_s }) => Health::Quota { retry_after_s },
            Err(EyesError::AuthExpired) => Health::AuthExpired,
            Err(EyesError::Offline) => Health::Offline,
            Err(e) => Health::Unavailable { reason: e.to_string() },
        }
    }
}

// ── Gemini API (REST) ─────────────────────────────────────────────────────────────────────

/// Direct Gemini REST with the user's `GEMINI_API_KEY`.
#[derive(Debug, Clone)]
pub struct GeminiApiEyes {
    key: String,
    pub model: String,
}

impl GeminiApiEyes {
    #[must_use]
    pub fn from_env() -> Option<GeminiApiEyes> {
        let key = std::env::var("GEMINI_API_KEY").ok().filter(|k| !k.trim().is_empty())?;
        let model = std::env::var("CUE_EYES_MODEL").unwrap_or_else(|_| "gemini-2.5-flash".into());
        Some(GeminiApiEyes { key, model })
    }

    fn turn(&self, history: &mut Vec<serde_json::Value>, parts: &[Part]) -> Result<String, EyesError> {
        let parts: Vec<serde_json::Value> = parts
            .iter()
            .map(|p| match p {
                Part::Text(t) => serde_json::json!({"text": t}),
                Part::Png(b) => serde_json::json!({"inline_data": {"mime_type": "image/png",
                    "data": base64::engine::general_purpose::STANDARD.encode(b)}}),
            })
            .collect();
        history.push(serde_json::json!({"role": "user", "parts": parts}));
        let body = serde_json::json!({
            "contents": history,
            "generationConfig": {"responseMimeType": "application/json", "mediaResolution": "MEDIA_RESOLUTION_LOW"}
        });
        let url = format!("https://generativelanguage.googleapis.com/v1beta/models/{}:generateContent", self.model);
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(300)))
            .http_status_as_error(false)
            .build()
            .into();
        let resp = agent
            .post(&url)
            .header("x-goog-api-key", &self.key)
            .header("content-type", "application/json")
            .send(serde_json::to_vec(&body).unwrap_or_default().as_slice())
            .map_err(|e| match e {
                ureq::Error::HostNotFound | ureq::Error::ConnectionFailed | ureq::Error::Timeout(_) | ureq::Error::Io(_) => {
                    EyesError::Offline
                }
                other => EyesError::Provider(other.to_string()),
            })?;
        let status = resp.status().as_u16();
        let text = resp.into_body().read_to_string().map_err(|e| EyesError::Provider(e.to_string()))?;
        match status {
            200 => {}
            429 => return Err(EyesError::Quota { retry_after_s: 600 }),
            401 | 403 => return Err(EyesError::AuthExpired),
            s => return Err(EyesError::Provider(format!("HTTP {s}: {}", text.chars().take(300).collect::<String>()))),
        }
        let v: serde_json::Value = serde_json::from_str(&text).map_err(|e| EyesError::Provider(e.to_string()))?;
        let out: String = v["candidates"][0]["content"]["parts"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|p| p["text"].as_str())
            .collect();
        history.push(serde_json::json!({"role": "model", "parts": [{"text": out}]}));
        Ok(out)
    }
}

#[async_trait]
impl EyesProvider for GeminiApiEyes {
    fn id(&self) -> &str {
        "gemini-api"
    }

    async fn describe_shots(&self, req: ShotsRequest) -> Result<ShotsAnswer, EyesError> {
        let frames = clip_frames(&req.clip, 320, 60)?;
        let mut h = Vec::new();
        ask(&mut |p| self.turn(&mut h, p), shots_prompt(&req, &frames), &ShotsAnswer::validate)
    }

    async fn compare_beats(&self, req: CompareRequest) -> Result<CompareAnswer, EyesError> {
        let a = clip_frames(&req.beat_clip, 480, 48)?;
        let b = clip_frames(&req.ref_clip, 480, 48)?;
        let mut h = Vec::new();
        ask(&mut |p| self.turn(&mut h, p), compare_prompt(&req, &a, &b), &|_: &CompareAnswer| Ok(()))
    }

    async fn health(&self) -> Health {
        let mut h = Vec::new();
        match self.turn(&mut h, &[Part::Text("Answer with the JSON object {\"ok\": true}.".into())]) {
            Ok(_) => Health::Ok,
            Err(EyesError::Quota { retry_after_s }) => Health::Quota { retry_after_s },
            Err(EyesError::AuthExpired) => Health::AuthExpired,
            Err(EyesError::Offline) => Health::Offline,
            Err(e) => Health::Unavailable { reason: e.to_string() },
        }
    }
}

// ── Groq ──────────────────────────────────────────────────────────────────────────────────

/// Decode a PNG to RGBA8.
fn decode_png(bytes: &[u8]) -> Result<(u32, u32, Vec<u8>), EyesError> {
    let pe = |e: png::DecodingError| EyesError::Provider(format!("png: {e}"));
    let mut dec = png::Decoder::new(std::io::Cursor::new(bytes));
    dec.set_transformations(png::Transformations::EXPAND | png::Transformations::ALPHA);
    let mut r = dec.read_info().map_err(pe)?;
    let mut buf = vec![0u8; r.output_buffer_size().unwrap_or(0)];
    let info = r.next_frame(&mut buf).map_err(pe)?;
    let (w, h) = (info.width, info.height);
    let px = (w * h) as usize;
    let data = match info.color_type {
        png::ColorType::Rgba => buf[..px * 4].to_vec(),
        png::ColorType::Rgb => buf[..px * 3].chunks(3).flat_map(|c| [c[0], c[1], c[2], 255]).collect(),
        png::ColorType::GrayscaleAlpha => buf[..px * 2].chunks(2).flat_map(|c| [c[0], c[0], c[0], c[1]]).collect(),
        _ => buf[..px].iter().flat_map(|v| [*v, *v, *v, 255]).collect(),
    };
    Ok((w, h, data))
}

/// Tile frames into one RGBA sheet, reading order, `cols` per row, cells sized to the largest.
fn sheet(frames: &[(u32, u32, Vec<u8>)]) -> Result<Vec<u8>, EyesError> {
    let n = frames.len().max(1);
    let cols = (n as f64).sqrt().ceil() as usize;
    let rows = n.div_ceil(cols);
    let cw = frames.iter().map(|f| f.0).max().unwrap_or(1) as usize;
    let ch = frames.iter().map(|f| f.1).max().unwrap_or(1) as usize;
    let gap = 4usize;
    let (sw, sh) = (cols * cw + (cols - 1) * gap, rows * ch + (rows - 1) * gap);
    let mut img = vec![0u8; sw * sh * 4];
    for px in img.chunks_mut(4) {
        px.copy_from_slice(&[255, 255, 255, 255]);
    }
    for (k, (w, h, d)) in frames.iter().enumerate() {
        let (ox, oy) = ((k % cols) * (cw + gap), (k / cols) * (ch + gap));
        for y in 0..*h as usize {
            let src = &d[y * *w as usize * 4..(y + 1) * *w as usize * 4];
            let at = ((oy + y) * sw + ox) * 4;
            img[at..at + src.len()].copy_from_slice(src);
        }
    }
    let mut out = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut out, sw as u32, sh as u32);
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Eight);
        let mut wr = enc.write_header().map_err(|e| EyesError::Provider(e.to_string()))?;
        wr.write_image_data(&img).map_err(|e| EyesError::Provider(e.to_string()))?;
    }
    Ok(out)
}

/// A prompt for a model that takes at most `max` images: every image keeps its label, and the
/// images travel as up to `max` contact sheets in order, each described cell by cell.
pub fn pack_images(parts: &[Part], max: usize) -> Result<Vec<Part>, EyesError> {
    let mut texts: Vec<String> = Vec::new();
    let mut images: Vec<(String, Vec<u8>)> = Vec::new();
    let mut i = 0;
    while i < parts.len() {
        match (&parts[i], parts.get(i + 1)) {
            (Part::Text(t), Some(Part::Png(p))) => {
                images.push((t.clone(), p.clone()));
                i += 2;
            }
            (Part::Png(p), _) => {
                images.push((format!("image {}", images.len() + 1), p.clone()));
                i += 1;
            }
            (Part::Text(t), _) => {
                texts.push(t.clone());
                i += 1;
            }
        }
    }
    if images.len() <= max {
        let mut out = vec![Part::Text(texts.join("\n"))];
        for (l, p) in images {
            out.push(Part::Text(l));
            out.push(Part::Png(p));
        }
        return Ok(out);
    }
    let per = images.len().div_ceil(max.max(1));
    let mut out = vec![Part::Text(format!(
        "{}\n\nThe frames come as {} contact sheets; each sheet is read left to right, then top to bottom.",
        texts.join("\n"),
        images.len().div_ceil(per)
    ))];
    for (k, group) in images.chunks(per).enumerate() {
        let cols = (group.len() as f64).sqrt().ceil() as usize;
        let cells: Vec<String> = group
            .iter()
            .enumerate()
            .map(|(j, (l, _))| format!("row {} col {}: {l}", j / cols + 1, j % cols + 1))
            .collect();
        let decoded = group.iter().map(|(_, p)| decode_png(p)).collect::<Result<Vec<_>, _>>()?;
        out.push(Part::Text(format!("Sheet {} ({} per row) holds: {}", k + 1, cols, cells.join("; "))));
        out.push(Part::Png(sheet(&decoded)?));
    }
    Ok(out)
}

fn groq_eyes_err(e: crate::groq::GroqError) -> EyesError {
    use crate::groq::GroqError as G;
    match e {
        G::RateLimited { retry_after_s } => EyesError::Quota { retry_after_s: retry_after_s.ceil() as u32 },
        G::Auth | G::NoKeys => EyesError::AuthExpired,
        G::Offline(_) => EyesError::Offline,
        other => EyesError::Provider(other.to_string()),
    }
}

/// Groq's vision chat on the user's key pool ([`crate::groq`]).
#[derive(Debug)]
pub struct GroqEyes {
    pool: &'static crate::groq::GroqPool,
    pub model: String,
}

impl GroqEyes {
    #[must_use]
    pub fn from_env() -> Option<GroqEyes> {
        let pool = crate::groq::GroqPool::shared()?;
        let model = std::env::var("CUE_GROQ_VISION_MODEL").unwrap_or_else(|_| crate::groq::VISION_MODEL.to_owned());
        Some(GroqEyes { pool, model })
    }

    fn turn(&self, history: &mut Vec<serde_json::Value>, parts: &[Part]) -> Result<String, EyesError> {
        let parts = pack_images(parts, crate::groq::MAX_IMAGES)?;
        let content: Vec<serde_json::Value> = parts
            .iter()
            .map(|p| match p {
                Part::Text(t) => serde_json::json!({"type": "text", "text": t}),
                Part::Png(b) => serde_json::json!({"type": "image_url", "image_url": {"url":
                    format!("data:image/png;base64,{}", base64::engine::general_purpose::STANDARD.encode(b))}}),
            })
            .collect();
        history.push(serde_json::json!({"role": "user", "content": content}));
        let out = self.pool.chat(&self.model, &serde_json::Value::Array(history.clone()), true).map_err(groq_eyes_err)?;
        history.push(serde_json::json!({"role": "assistant", "content": out}));
        Ok(out)
    }
}

#[async_trait]
impl EyesProvider for GroqEyes {
    fn id(&self) -> &str {
        "groq"
    }

    async fn describe_shots(&self, req: ShotsRequest) -> Result<ShotsAnswer, EyesError> {
        let frames = clip_frames(&req.clip, 240, 36)?;
        let mut h = Vec::new();
        ask(&mut |p| self.turn(&mut h, p), shots_prompt(&req, &frames), &ShotsAnswer::validate)
    }

    async fn compare_beats(&self, req: CompareRequest) -> Result<CompareAnswer, EyesError> {
        let a = clip_frames(&req.beat_clip, 320, 12)?;
        let b = clip_frames(&req.ref_clip, 320, 12)?;
        let mut h = Vec::new();
        ask(&mut |p| self.turn(&mut h, p), compare_prompt(&req, &a, &b), &|_: &CompareAnswer| Ok(()))
    }

    async fn health(&self) -> Health {
        let mut h = Vec::new();
        match self.turn(&mut h, &[Part::Text("Answer with the JSON object {\"ok\": true}.".into())]) {
            Ok(_) => Health::Ok,
            Err(EyesError::Quota { retry_after_s }) => Health::Quota { retry_after_s },
            Err(EyesError::AuthExpired) => Health::AuthExpired,
            Err(EyesError::Offline) => Health::Offline,
            Err(e) => Health::Unavailable { reason: e.to_string() },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn answers_parse_through_fences_and_prose() {
        let a: ShotsAnswer =
            parse_json("```json\n{\"beats\": [], \"props\": [], \"scene\": \"a gym, one speaker\"}\n```").unwrap();
        assert_eq!(a.scene, "a gym, one speaker");
        assert!(parse_json::<ShotsAnswer>("{\"beats\": [], \"scene\": \"x\", \"extra\": 1}").is_err(), "unknown fields");
        let long = ShotsAnswer { beats: vec![], props: vec![], scene: "one two three four five six seven eight nine ten eleven twelve thirteen".into() };
        assert!(long.validate().is_err());
    }

    #[test]
    fn errors_classify_for_the_fallback_chain() {
        assert!(matches!(classify("RESOURCE_EXHAUSTED: quota"), EyesError::Quota { .. }));
        assert!(matches!(classify("please sign in again"), EyesError::AuthExpired));
        assert!(matches!(classify("dns lookup failed"), EyesError::Offline));
    }
}
