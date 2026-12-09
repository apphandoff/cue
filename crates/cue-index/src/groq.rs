//! Groq (OpenAI-compatible REST) behind a pool of the user's own API keys: speech-to-text with
//! word timestamps for stage 2, and chat with images for the eyes layer.
//!
//! **Keys.** `GROQ_API_KEYS` (separated by commas, semicolons or whitespace), `GROQ_API_KEY`,
//! and the file `CUE_GROQ_KEYS_FILE` (default `~/.cue/groq-keys`, one key per line, `#`
//! comments), deduplicated in that order. One pool per process, so every caller shares the
//! cool-downs.
//!
//! **Scheduling.** Requests go round-robin over the keys. A 429 cools its key for the
//! `retry-after` the server sent (else the `x-ratelimit-reset-*` it sent, else an exponential
//! backoff of 2ⁿ s up to 60 s) and the request moves to the next key at once; 401/403 retire a
//! key for the life of the process; 5xx and dropped connections back off the same way. When
//! every key is cooling, the request waits for the first one to come back, at most
//! `CUE_GROQ_MAX_WAIT_S` (default 300 s) in all, then fails as rate-limited with the wait it
//! would have needed. Two transport failures in a row mean the network is down: offline.
//!
//! Only the user's own keys are used, and only api.groq.com is contacted (00 invariant 9).

use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Deserialize;

pub const BASE: &str = "https://api.groq.com/openai/v1";
/// Speech-to-text default (`CUE_GROQ_ASR_MODEL` overrides; `whisper-large-v3` is the other).
pub const ASR_MODEL: &str = "whisper-large-v3-turbo";
/// Vision chat default (`CUE_GROQ_VISION_MODEL` overrides).
pub const VISION_MODEL: &str = "qwen/qwen3.8-27b";
/// Images one vision request may carry (the model's limit).
pub const MAX_IMAGES: usize = 3;
const BACKOFF_CAP_S: f64 = 60.0;

/// Why a Groq call failed.
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
pub enum GroqError {
    #[error("no Groq API key (set GROQ_API_KEYS)")]
    NoKeys,
    #[error("api.groq.com unreachable: {0}")]
    Offline(String),
    #[error("every Groq key is rate-limited for at least {retry_after_s:.0} s")]
    RateLimited { retry_after_s: f64 },
    #[error("every Groq key was refused (401/403)")]
    Auth,
    #[error("request too large for Groq: {0}")]
    TooLarge(String),
    #[error("Groq: {0}")]
    Api(String),
}

#[derive(Debug, Clone)]
struct Slot {
    key: String,
    cool_until: Option<Instant>,
    retired: bool,
    strikes: u32,
}

/// The process-wide key pool.
#[derive(Debug)]
pub struct GroqPool {
    slots: Mutex<Vec<Slot>>,
    cursor: AtomicUsize,
    max_wait: Duration,
}

/// Every key the environment names, deduplicated, in order.
#[must_use]
pub fn keys_from_env() -> Vec<String> {
    let mut raw: Vec<String> = Vec::new();
    let split = |s: &str| -> Vec<String> {
        s.split(|c: char| c == ',' || c == ';' || c.is_whitespace()).map(str::trim).filter(|k| !k.is_empty()).map(str::to_owned).collect()
    };
    if let Ok(v) = std::env::var("GROQ_API_KEYS") {
        raw.extend(split(&v));
    }
    if let Ok(v) = std::env::var("GROQ_API_KEY") {
        raw.extend(split(&v));
    }
    let file = std::env::var_os("CUE_GROQ_KEYS_FILE").map(PathBuf::from).or_else(|| {
        std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")).map(|h| PathBuf::from(h).join(".cue").join("groq-keys"))
    });
    if let Some(text) = file.and_then(|f| std::fs::read_to_string(f).ok()) {
        for line in text.lines() {
            let line = line.split('#').next().unwrap_or("").trim();
            raw.extend(split(line));
        }
    }
    let mut out: Vec<String> = Vec::new();
    for k in raw {
        if !out.contains(&k) {
            out.push(k);
        }
    }
    out
}

/// A duration as Groq writes it in `x-ratelimit-reset-*`: `2m59.56s`, `7.66s`, `1h2m`, `120ms`.
#[must_use]
pub fn parse_reset(s: &str) -> Option<f64> {
    let s = s.trim();
    if let Ok(v) = s.parse::<f64>() {
        return Some(v);
    }
    let (mut total, mut num, mut any) = (0.0f64, String::new(), false);
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c.is_ascii_digit() || c == '.' {
            num.push(c);
            continue;
        }
        let v: f64 = num.parse().ok()?;
        num.clear();
        let unit = match c {
            'h' => 3600.0,
            'm' if chars.peek() == Some(&'s') => {
                chars.next();
                0.001
            }
            'm' => 60.0,
            's' => 1.0,
            _ => return None,
        };
        total += v * unit;
        any = true;
    }
    (any && num.is_empty()).then_some(total)
}

/// What one HTTP attempt came back with.
#[derive(Debug)]
pub struct Reply {
    pub status: u16,
    pub body: String,
    /// `retry-after`, else the larger of the `x-ratelimit-reset-*` headers, in seconds.
    pub retry_after_s: Option<f64>,
}

impl GroqPool {
    /// A pool over `keys` (empty → `None`).
    #[must_use]
    pub fn new(keys: Vec<String>) -> Option<GroqPool> {
        if keys.is_empty() {
            return None;
        }
        let max_wait = std::env::var("CUE_GROQ_MAX_WAIT_S").ok().and_then(|v| v.parse::<f64>().ok()).unwrap_or(300.0);
        Some(GroqPool {
            slots: Mutex::new(keys.into_iter().map(|key| Slot { key, cool_until: None, retired: false, strikes: 0 }).collect()),
            cursor: AtomicUsize::new(0),
            max_wait: Duration::from_secs_f64(max_wait.max(0.0)),
        })
    }

    /// The process-wide pool from the environment, if any key is set.
    #[must_use]
    pub fn shared() -> Option<&'static GroqPool> {
        static POOL: OnceLock<Option<GroqPool>> = OnceLock::new();
        POOL.get_or_init(|| GroqPool::new(keys_from_env())).as_ref()
    }

    /// Keys in the pool, and how many are still usable.
    #[must_use]
    pub fn size(&self) -> (usize, usize) {
        self.slots.lock().map_or((0, 0), |s| (s.len(), s.iter().filter(|k| !k.retired).count()))
    }

    /// The next key to use: round-robin over keys that are neither retired nor cooling. `Err`
    /// carries how long until one is free (`None` when every key is retired).
    fn pick(&self, now: Instant) -> Result<(usize, String), Option<Duration>> {
        let slots = self.slots.lock().map_err(|_| None)?;
        let n = slots.len();
        let start = self.cursor.fetch_add(1, Ordering::Relaxed);
        for k in 0..n {
            let i = (start + k) % n;
            let s = &slots[i];
            if !s.retired && s.cool_until.is_none_or(|t| t <= now) {
                return Ok((i, s.key.clone()));
            }
        }
        let soonest = slots.iter().filter(|s| !s.retired).filter_map(|s| s.cool_until).min();
        Err(soonest.map(|t| t.saturating_duration_since(now)))
    }

    fn update(&self, i: usize, f: impl FnOnce(&mut Slot)) {
        if let Ok(mut s) = self.slots.lock()
            && let Some(slot) = s.get_mut(i)
        {
            f(slot);
        }
    }

    fn cool(&self, i: usize, now: Instant, hint: Option<f64>) {
        self.update(i, |s| {
            s.strikes += 1;
            let backoff = 2f64.powi(s.strikes.min(6) as i32).min(BACKOFF_CAP_S);
            let wait = hint.filter(|h| *h > 0.0).unwrap_or(backoff);
            s.cool_until = Some(now + Duration::from_secs_f64(wait));
        });
    }

    /// Run one request with failover: `send(key)` makes one HTTP attempt with that key.
    pub fn call(&self, mut send: impl FnMut(&str) -> Result<Reply, GroqError>) -> Result<String, GroqError> {
        let began = Instant::now();
        let (total, _) = self.size();
        let mut transport_fails = 0u32;
        let mut attempts = 0usize;
        loop {
            let now = Instant::now();
            let (i, key) = match self.pick(now) {
                Ok(p) => p,
                Err(None) => return Err(GroqError::Auth),
                Err(Some(wait)) => {
                    if began.elapsed() + wait > self.max_wait {
                        return Err(GroqError::RateLimited { retry_after_s: wait.as_secs_f64() });
                    }
                    std::thread::sleep(wait);
                    continue;
                }
            };
            attempts += 1;
            if attempts > 4 * total.max(1) + 8 {
                return Err(GroqError::Api("too many failed attempts".into()));
            }
            let reply = match send(&key) {
                Ok(r) => r,
                Err(GroqError::Offline(e)) => {
                    transport_fails += 1;
                    self.cool(i, now, None);
                    if transport_fails >= 2 {
                        return Err(GroqError::Offline(e));
                    }
                    continue;
                }
                Err(e) => return Err(e),
            };
            transport_fails = 0;
            match reply.status {
                200..=299 => {
                    self.update(i, |s| {
                        s.strikes = 0;
                        s.cool_until = None;
                    });
                    return Ok(reply.body);
                }
                429 => self.cool(i, now, reply.retry_after_s),
                401 | 403 => self.update(i, |s| s.retired = true),
                413 => return Err(GroqError::TooLarge(snippet(&reply.body))),
                500..=599 => self.cool(i, now, reply.retry_after_s),
                s => return Err(GroqError::Api(format!("HTTP {s}: {}", snippet(&reply.body)))),
            }
        }
    }
}

fn snippet(s: &str) -> String {
    s.chars().take(300).collect()
}

/// A ureq agent with a global timeout that hands non-2xx statuses back as replies.
pub fn agent(timeout_s: u64) -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(timeout_s)))
        .http_status_as_error(false)
        .build()
        .into()
}

/// A transport failure as a pool error.
pub fn transport(e: ureq::Error) -> GroqError {
    match e {
        ureq::Error::HostNotFound | ureq::Error::ConnectionFailed | ureq::Error::Timeout(_) | ureq::Error::Io(_) => {
            GroqError::Offline(e.to_string())
        }
        other => GroqError::Api(other.to_string()),
    }
}

/// Read one HTTP response into a [`Reply`].
pub fn reply(resp: ureq::http::Response<ureq::Body>) -> Result<Reply, GroqError> {
    let status = resp.status().as_u16();
    let h = |name: &str| resp.headers().get(name).and_then(|v| v.to_str().ok()).and_then(parse_reset);
    let retry_after_s = h("retry-after").or_else(|| match (h("x-ratelimit-reset-requests"), h("x-ratelimit-reset-tokens")) {
        (Some(a), Some(b)) if status == 429 => Some(a.max(b)),
        (a, b) if status == 429 => a.or(b),
        _ => None,
    });
    let body = resp.into_body().read_to_string().map_err(|e| GroqError::Offline(e.to_string()))?;
    Ok(Reply { status, body, retry_after_s })
}

// ── speech to text ───────────────────────────────────────────────────────────────────────────

/// One word as Groq times it.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct GWord {
    pub word: String,
    pub start: f64,
    pub end: f64,
}

/// One segment with its quality fields.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct GSegment {
    pub start: f64,
    pub end: f64,
    pub text: String,
    #[serde(default)]
    pub avg_logprob: f64,
    #[serde(default)]
    pub no_speech_prob: f64,
}

/// A `verbose_json` transcription.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct Transcript {
    #[serde(default)]
    pub language: String,
    #[serde(default)]
    pub segments: Vec<GSegment>,
    #[serde(default)]
    pub words: Vec<GWord>,
}

/// Mono 16-bit PCM WAV of `samples` at `rate`.
#[must_use]
pub fn wav16(samples: &[f32], rate: u32) -> Vec<u8> {
    let data_len = (samples.len() * 2) as u32;
    let mut out = Vec::with_capacity(44 + samples.len() * 2);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_len).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&rate.to_le_bytes());
    out.extend_from_slice(&(rate * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_len.to_le_bytes());
    for s in samples {
        out.extend_from_slice(&((s.clamp(-1.0, 1.0) * 32767.0).round() as i16).to_le_bytes());
    }
    out
}

/// A multipart/form-data body: text fields then one file.
fn multipart(boundary: &str, fields: &[(&str, &str)], file: (&str, &str, &[u8])) -> Vec<u8> {
    let mut b = Vec::new();
    for (k, v) in fields {
        b.extend_from_slice(format!("--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n").as_bytes());
    }
    let (name, mime, bytes) = file;
    b.extend_from_slice(
        format!("--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{name}\"\r\nContent-Type: {mime}\r\n\r\n")
            .as_bytes(),
    );
    b.extend_from_slice(bytes);
    b.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    b
}

impl GroqPool {
    /// Transcribe one WAV with word and segment timestamps.
    pub fn transcribe(&self, wav: &[u8], model: &str, language: Option<&str>) -> Result<Transcript, GroqError> {
        let boundary = "cue-groq-7f3a9c1e5b";
        let mut fields: Vec<(&str, &str)> = vec![
            ("model", model),
            ("response_format", "verbose_json"),
            ("temperature", "0"),
            ("timestamp_granularities[]", "word"),
            ("timestamp_granularities[]", "segment"),
        ];
        if let Some(l) = language {
            fields.push(("language", l));
        }
        let body = multipart(boundary, &fields, ("audio.wav", "audio/wav", wav));
        let agent = agent(600);
        let text = self.call(|key| {
            let resp = agent
                .post(&format!("{BASE}/audio/transcriptions"))
                .header("authorization", &format!("Bearer {key}"))
                .header("content-type", &format!("multipart/form-data; boundary={boundary}"))
                .send(body.as_slice())
                .map_err(transport)?;
            reply(resp)
        })?;
        serde_json::from_str(&text).map_err(|e| GroqError::Api(format!("transcript: {e}: {}", snippet(&text))))
    }

    /// One chat completion (OpenAI messages, images as `data:` URLs); the answer text.
    pub fn chat(&self, model: &str, messages: &serde_json::Value, json: bool) -> Result<String, GroqError> {
        let mut body = serde_json::json!({
            "model": model,
            "messages": messages,
            "temperature": 0.2,
            "max_completion_tokens": 2048,
        });
        if json && let Some(o) = body.as_object_mut() {
            o.insert("response_format".into(), serde_json::json!({"type": "json_object"}));
        }
        let bytes = serde_json::to_vec(&body).map_err(|e| GroqError::Api(e.to_string()))?;
        let agent = agent(300);
        let text = self.call(|key| {
            let resp = agent
                .post(&format!("{BASE}/chat/completions"))
                .header("authorization", &format!("Bearer {key}"))
                .header("content-type", "application/json")
                .send(bytes.as_slice())
                .map_err(transport)?;
            reply(resp)
        })?;
        let v: serde_json::Value = serde_json::from_str(&text).map_err(|e| GroqError::Api(e.to_string()))?;
        let out = v["choices"][0]["message"]["content"].as_str().unwrap_or_default();
        Ok(strip_think(out))
    }
}

/// Drop `<think>…</think>` blocks a reasoning model may put before its answer.
#[must_use]
pub fn strip_think(s: &str) -> String {
    let mut out = String::new();
    let mut rest = s;
    while let Some(a) = rest.find("<think>") {
        out.push_str(&rest[..a]);
        match rest[a..].find("</think>") {
            Some(b) => rest = &rest[a + b + "</think>".len()..],
            None => {
                rest = "";
            }
        }
    }
    out.push_str(rest);
    out.trim().to_owned()
}

/// Whisper's language names (what `verbose_json` returns) to ISO 639-1.
#[must_use]
pub fn language_code(name: &str) -> String {
    let n = name.trim().to_ascii_lowercase();
    if n.len() == 2 {
        return n;
    }
    let table = [
        ("english", "en"), ("spanish", "es"), ("french", "fr"), ("german", "de"), ("italian", "it"),
        ("portuguese", "pt"), ("dutch", "nl"), ("russian", "ru"), ("hindi", "hi"), ("japanese", "ja"),
        ("chinese", "zh"), ("korean", "ko"), ("arabic", "ar"), ("turkish", "tr"), ("polish", "pl"),
        ("ukrainian", "uk"), ("swedish", "sv"), ("indonesian", "id"), ("vietnamese", "vi"), ("urdu", "ur"),
        ("bengali", "bn"), ("tamil", "ta"), ("telugu", "te"), ("marathi", "mr"), ("punjabi", "pa"),
    ];
    table.iter().find(|(k, _)| *k == n).map_or(n, |(_, c)| (*c).to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reset_headers_parse() {
        assert_eq!(parse_reset("2"), Some(2.0));
        assert!((parse_reset("2m59.56s").unwrap() - 179.56).abs() < 1e-9);
        assert!((parse_reset("7.66s").unwrap() - 7.66).abs() < 1e-9);
        assert!((parse_reset("120ms").unwrap() - 0.12).abs() < 1e-9);
        assert_eq!(parse_reset("1h2m"), Some(3720.0));
        assert_eq!(parse_reset("soon"), None);
    }

    fn ok(body: &str) -> Result<Reply, GroqError> {
        Ok(Reply { status: 200, body: body.into(), retry_after_s: None })
    }

    fn status(s: u16, retry: Option<f64>) -> Result<Reply, GroqError> {
        Ok(Reply { status: s, body: String::new(), retry_after_s: retry })
    }

    /// The scheduler alone (no network): round-robin, 429 failover with cool-down, retiring
    /// refused keys, and the bounded wait when every key is cooling.
    #[test]
    fn pool_rotates_fails_over_and_bounds_its_wait() {
        let pool = GroqPool::new(vec!["a".into(), "b".into(), "c".into()]).unwrap();
        let mut seen = Vec::new();
        for _ in 0..3 {
            pool.call(|k| {
                seen.push(k.to_owned());
                ok("x")
            })
            .unwrap();
        }
        assert_eq!(seen, ["a", "b", "c"], "round-robin");
        // key a is rate-limited for 30 s: the same request moves on to b
        let mut tried = Vec::new();
        pool.call(|k| {
            tried.push(k.to_owned());
            if k == "a" { status(429, Some(30.0)) } else { ok("x") }
        })
        .unwrap();
        assert_eq!(tried, ["a", "b"]);
        // a stays cooling: the next calls skip it
        let mut next = Vec::new();
        for _ in 0..4 {
            pool.call(|k| {
                next.push(k.to_owned());
                ok("x")
            })
            .unwrap();
        }
        assert!(!next.contains(&"a".to_owned()), "{next:?}");
        // c is refused for good
        let mut t3: Vec<String> = Vec::new();
        for _ in 0..3 {
            pool.call(|k| {
                t3.push(k.to_owned());
                if k == "c" { status(401, None) } else { ok("x") }
            })
            .unwrap();
        }
        assert!(t3.contains(&"c".to_owned()), "{t3:?}");
        assert_eq!(pool.size(), (3, 2));
        // never offered again
        let mut t4: Vec<String> = Vec::new();
        for _ in 0..4 {
            pool.call(|k| {
                t4.push(k.to_owned());
                ok("x")
            })
            .unwrap();
        }
        assert!(!t4.contains(&"c".to_owned()), "{t4:?}");
        // b now rate-limited past the wait budget while a still cools: rate-limited, no hang
        let short = GroqPool { max_wait: Duration::from_millis(50), ..GroqPool::new(vec!["p".into(), "q".into()]).unwrap() };
        let e = short.call(|_| status(429, Some(120.0))).unwrap_err();
        assert!(matches!(e, GroqError::RateLimited { retry_after_s } if retry_after_s > 100.0), "{e:?}");
        // every key refused: auth
        let dead = GroqPool::new(vec!["x".into()]).unwrap();
        assert_eq!(dead.call(|_| status(403, None)).unwrap_err(), GroqError::Auth);
        // the network is down: offline after two transport failures, not an endless retry
        let off = GroqPool::new(vec!["x".into(), "y".into(), "z".into()]).unwrap();
        let mut n = 0;
        let e = off
            .call(|_| {
                n += 1;
                Err(GroqError::Offline("dns".into()))
            })
            .unwrap_err();
        assert!(matches!(e, GroqError::Offline(_)) && n == 2, "{e:?} after {n}");
    }

    #[test]
    fn wav_header_is_canonical() {
        let w = wav16(&[0.0, 1.0, -1.0], 16_000);
        assert_eq!(&w[0..4], b"RIFF");
        assert_eq!(w.len(), 44 + 6);
        assert_eq!(u32::from_le_bytes([w[24], w[25], w[26], w[27]]), 16_000);
        assert_eq!(i16::from_le_bytes([w[46], w[47]]), 32767);
    }

    #[test]
    fn think_blocks_and_language_names() {
        assert_eq!(strip_think("<think>a {b}</think>\n{\"ok\":1}"), "{\"ok\":1}");
        assert_eq!(language_code("English"), "en");
        assert_eq!(language_code("en"), "en");
    }
}
