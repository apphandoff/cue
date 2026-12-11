//! P3 acceptance (11 §5 P3): the index against real providers and models on real media.
//! Nothing is mocked. They run through `cargo xtask accept p3`, and every one is bounded: a
//! short clip or a content-hash-cached index, and a hard deadline on every child process.
//!
//! Transcription is Groq by default. Without a Groq key the tests that need words say so and
//! run the explicit opt-in on-device path (`CUE_ASR=local`) instead, printing which ran.
//!
//! - word times: Windows SAPI speaks known text and reports every word's audio offset; word
//!   starts must land within ±2 frames (30 fps).
//! - the Groq key pool against the real API: a refused key is retired and reported; with the
//!   user's keys, a refused key fails over to a good one.
//! - the full index of a 60 s 9:16 talking-head clip (cached by content hash): beat records,
//!   anchors, the eyes layer, no matte computed at index time, and a lazily computed matte for
//!   one beat that is temporally stable (flicker ≤ 0.04).
//! - offline first run (8 s clip): network and model stages defer, the rest completes; then
//!   the job resumes and completes without redoing finished stages.
//! - first-run download: sha256-verified, a corrupted file is re-fetched, a wrong checksum is
//!   rejected.
//! - a killed `cue-indexd` (8 s clip) resumes from its last finished stage.
//! - the real-clip export: real beat records compile into a document that exports from the
//!   60 s source, matting only the beat whose text sits behind the subject.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

#[path = "../../cue-doc/tests/common/mod.rs"]
mod common;

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus, Stdio};
use std::sync::atomic::AtomicBool;
use std::sync::mpsc;
use std::time::{Duration, Instant, SystemTime};

use cue_contracts::ids::{JobId, MediaRef};
use cue_contracts::index::{BeatRecord, EyesSource, IndexProgress, StageId, StageState};
use cue_contracts::traits::{IndexReader, IndexStage, ProgressSink};
use cue_index::groq::{self, GroqError, GroqPool};
use cue_index::job;
use cue_index::matte::{self, Matter};
use cue_index::models::ModelStore;
use cue_index::reader::StoreReader;
use cue_index::stages::{align, asr, beats::BeatBuild, eyes, person, probe, prosody, shots};
use cue_index::store::Store;

fn root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn fixtures() -> PathBuf {
    let d = root().join("target/cue-index-fixtures");
    std::fs::create_dir_all(&d).unwrap();
    d
}

#[cfg_attr(not(windows), allow(dead_code))]
struct Quiet;
impl ProgressSink for Quiet {
    fn progress(&self, _: StageId, _: f64) {}
    fn keep_going(&self) -> bool {
        true
    }
}

const SOURCE_URL: &str =
    "https://upload.wikimedia.org/wikipedia/commons/6/60/Train_Like_An_Astronaut%2C_Train_Like_Mike_Kick-Off.webm";

/// The 60 s 1080×1920 talking-head fixture: NASA's public-domain "Train Like An Astronaut"
/// kick-off (Wikimedia Commons), 5–65 s, centre-cropped to 9:16.
fn clip60() -> PathBuf {
    let out = fixtures().join("clip/trainlikemike_916.mp4");
    if out.exists() {
        return out;
    }
    let src = fixtures().join("src/trainlikemike.webm");
    if !src.exists() {
        std::fs::create_dir_all(src.parent().unwrap()).unwrap();
        let resp = ureq::get(SOURCE_URL).header("User-Agent", "cue-tests/1.0").call().expect("fetch the fixture");
        let bytes = resp.into_body().with_config().limit(200 << 20).read_to_vec().unwrap();
        std::fs::write(&src, bytes).unwrap();
    }
    std::fs::create_dir_all(out.parent().unwrap()).unwrap();
    let ok = Command::new("ffmpeg")
        .args(["-v", "error", "-y", "-ss", "5", "-t", "60", "-i"])
        .arg(&src)
        .args(["-vf", "crop=405:720:437:0,scale=1080:1920:flags=lanczos,setsar=1", "-r", "24"])
        .args(["-c:v", "h264_nvenc", "-preset", "p5", "-b:v", "8M", "-pix_fmt", "yuv420p"])
        .args(["-c:a", "aac", "-b:a", "160k", "-ar", "48000"])
        .arg(&out)
        .status()
        .expect("ffmpeg on PATH (source env.sh)")
        .success();
    assert!(ok, "could not cut the fixture clip");
    out
}

/// Eight seconds of the fixture where the subject is on camera and speaking (18–26 s:
/// "But before I do that, I'd like to talk to you about physical fitness…"), re-cut so it
/// starts on a key frame.
fn clip_talk() -> PathBuf {
    let out = fixtures().join("clip/trainlikemike_916_talk8s.mp4");
    if !out.exists() {
        let ok = Command::new("ffmpeg")
            .args(["-v", "error", "-y", "-ss", "18", "-t", "8", "-i"])
            .arg(clip60())
            .args(["-c:v", "h264_nvenc", "-preset", "p5", "-b:v", "8M", "-pix_fmt", "yuv420p"])
            .args(["-c:a", "aac", "-b:a", "160k", "-ar", "48000"])
            .arg(&out)
            .status()
            .unwrap()
            .success();
        assert!(ok);
    }
    out
}

fn models() -> ModelStore {
    job::model_store(cue_index::models::default_root()).unwrap()
}

fn fresh(dir: &str) -> PathBuf {
    let d = fixtures().join(dir);
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    d
}

/// Groq when the user has a key, else the explicit on-device opt-in (said out loud).
fn backend() -> asr::AsrBackend {
    if GroqPool::shared().is_some() {
        asr::AsrBackend::Groq
    } else {
        println!("P3_NOTE no Groq key (GROQ_API_KEYS): words come from the opt-in on-device path (CUE_ASR=local)");
        asr::AsrBackend::Local
    }
}

fn stages_with(models: &ModelStore, eyes: Vec<Box<dyn cue_contracts::traits::EyesProvider>>) -> Vec<Box<dyn IndexStage>> {
    vec![
        Box::new(probe::ProbeProxy),
        Box::new(asr::Asr { models: models.clone(), backend: backend() }),
        Box::new(align::Align { models: models.clone() }),
        Box::new(prosody::Prosody),
        Box::new(shots::ShotsMotion),
        Box::new(person::PersonGeometry { models: models.clone() }),
        Box::new(eyes::Eyes { providers: eyes }),
        Box::new(BeatBuild),
    ]
}

fn state(p: &IndexProgress, s: StageId) -> StageState {
    p.stages.iter().find(|(id, _)| *id == s).map(|(_, st)| st.clone()).unwrap()
}

fn mtime(p: &Path) -> SystemTime {
    std::fs::metadata(p).unwrap().modified().unwrap()
}

/// Run a child whose stdout is JSON lines, always draining the pipe (a full pipe blocks the
/// child forever), calling `line` on each; `line` returning true kills the child. Past
/// `deadline` the child is killed and the test fails: no test waits forever.
fn run_child(mut cmd: Command, deadline: Duration, mut line: impl FnMut(&serde_json::Value) -> bool) -> (ExitStatus, bool) {
    let mut child = cmd.stdout(Stdio::piped()).stderr(Stdio::null()).spawn().unwrap();
    let out = child.stdout.take().unwrap();
    let (tx, rx) = mpsc::channel::<String>();
    let pump = std::thread::spawn(move || {
        for l in BufReader::new(out).lines().map_while(Result::ok) {
            if tx.send(l).is_err() {
                break;
            }
        }
    });
    let start = Instant::now();
    let mut killed = false;
    loop {
        match rx.recv_timeout(Duration::from_millis(200)) {
            Ok(l) => {
                if !killed
                    && let Ok(v) = serde_json::from_str::<serde_json::Value>(&l)
                    && line(&v)
                {
                    child.kill().unwrap();
                    killed = true;
                }
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        if start.elapsed() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            panic!("the child ran past its {:.0} s deadline", deadline.as_secs_f64());
        }
    }
    let status = child.wait().unwrap();
    let _ = pump.join();
    (status, killed)
}

// ── alignment ───────────────────────────────────────────────────────────────────────────────

const SAY: &str = r#"param([string]$Text, [string]$Out, [int]$Rate, [string]$Voice)
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
if ($Voice) { $s.SelectVoice($Voice) }
$fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$s.SetOutputToWaveFile($Out, $fmt)
$s.Rate = $Rate
Register-ObjectEvent -InputObject $s -EventName SpeakProgress -SourceIdentifier sp | Out-Null
$s.Speak($Text)
$s.SetOutputToNull()
Get-Event -SourceIdentifier sp | ForEach-Object { $e = $_.SourceEventArgs; "{0}`t{1}" -f $e.AudioPosition.TotalSeconds, $e.Text }
Unregister-Event -SourceIdentifier sp
"#;

/// Speak `text` with SAPI; returns 16 kHz mono samples and each word's start.
fn sapi(text: &str, name: &str, rate: i32, voice: &str) -> (Vec<f32>, Vec<(f64, String)>) {
    let dir = fixtures().join("tts");
    std::fs::create_dir_all(&dir).unwrap();
    let script = dir.join("say.ps1");
    std::fs::write(&script, SAY).unwrap();
    let wav = dir.join(format!("{name}.wav"));
    let out = Command::new("powershell")
        .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"])
        .arg(&script)
        .arg("-Text")
        .arg(text)
        .arg("-Out")
        .arg(&wav)
        .arg("-Rate")
        .arg(rate.to_string())
        .arg("-Voice")
        .arg(voice)
        .output()
        .expect("powershell");
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let mut words: Vec<(f64, String)> = String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|l| {
            let (t, w) = l.split_once('\t')?;
            Some((t.trim().replace(',', ".").parse().ok()?, w.trim().to_owned()))
        })
        .collect();
    words.sort_by(|a, b| a.0.total_cmp(&b.0));
    let b = std::fs::read(&wav).unwrap();
    // RIFF: find the data chunk
    let mut i = 12;
    let mut samples = Vec::new();
    while i + 8 <= b.len() {
        let id = &b[i..i + 4];
        let len = u32::from_le_bytes([b[i + 4], b[i + 5], b[i + 6], b[i + 7]]) as usize;
        if id == b"data" {
            let end = (i + 8 + len).min(b.len());
            samples = b[i + 8..end].as_chunks::<2>().0.iter().map(|c| f32::from(i16::from_le_bytes(*c)) / 32768.0).collect();
            break;
        }
        i += 8 + len + (len & 1);
    }
    assert!(!samples.is_empty());
    (samples, words)
}

fn norm(w: &str) -> String {
    w.chars().filter(|c| c.is_alphanumeric()).collect::<String>().to_lowercase()
}

/// Pair `got` words with truth words in order by text.
#[cfg_attr(not(windows), allow(dead_code))]
fn pair(truth: &[(f64, String)], got: &[(f64, String)]) -> Vec<(f64, f64)> {
    let mut out = Vec::new();
    let mut j = 0;
    for (t, w) in truth {
        let w = norm(w);
        if let Some(k) = (j..got.len().min(j + 4)).find(|k| norm(&got[*k].1) == w) {
            out.push((*t, got[k].0));
            j = k + 1;
        }
    }
    out
}

fn pct(v: &mut [f64], q: f64) -> f64 {
    v.sort_by(f64::total_cmp);
    v[((v.len() - 1) as f64 * q).round() as usize]
}

#[test]
#[ignore = "real provider or models: run by `cargo xtask accept p3`"]
#[cfg(windows)]
fn p3_alignment_within_two_frames() {
    // the CTC latency constant of the on-device path was calibrated on the David passages;
    // Zira's voice and texts are held out
    let passages = [
        ("a", "The problem is attention. Most people scroll past in three seconds, and then they never come back. So the first frame has to earn the second one.", 0, "Microsoft David Desktop"),
        ("b", "Every morning at six, Mike runs four miles before work. He says training like an astronaut changed how he eats, sleeps and thinks about his body.", 1, "Microsoft David Desktop"),
        ("c", "If you remember one number from this video, make it seventy. Seventy percent of viewers decide in the first breath whether they will stay.", -1, "Microsoft David Desktop"),
        ("d", "Nobody tells you that the hardest part of a marathon is the week before it. You taper, you rest, and your legs feel worse than ever.", 0, "Microsoft Zira Desktop"),
        ("e", "Here is the trick our editors use: cut on the breath, not on the word. Watch what happens to the rhythm when you do.", 1, "Microsoft Zira Desktop"),
        ("f", "Space is quiet, but the station never is. Fans hum all day, pumps click at night, and you learn to sleep through all of it.", -1, "Microsoft Zira Desktop"),
    ];
    let be = backend();
    // the on-device path is the heavy one: one calibration and one held-out passage bound it
    let picked: Vec<_> = match be {
        asr::AsrBackend::Groq => passages.to_vec(),
        asr::AsrBackend::Local => passages.iter().filter(|p| p.0 == "a" || p.0 == "d").copied().collect(),
    };
    let m = models();
    let mut local = match be {
        asr::AsrBackend::Groq => None,
        asr::AsrBackend::Local => {
            let whisper = asr::Whisper::load(&m).unwrap();
            for id in align::MODELS {
                m.ensure(id, &mut |_, _| {}).unwrap();
            }
            let (aligner, _) =
                cue_index::onnx::session(&m.path(align::MODELS[0]).unwrap(), cue_index::onnx::Ep::Gpu).unwrap();
            let vocab = align::load_vocab(&m.path(align::MODELS[1]).unwrap()).unwrap();
            Some((whisper, aligner, vocab))
        }
    };
    let label = match be {
        asr::AsrBackend::Groq => "groq",
        asr::AsrBackend::Local => "local whisper + wav2vec2",
    };
    let frame = 2.0 / 30.0;
    let (mut errs, mut total, mut matched) = (Vec::new(), 0usize, 0usize);
    let mut signed: Vec<f64> = Vec::new();
    let t0 = Instant::now();
    for (name, text, rate, voice) in picked {
        let (audio, truth) = sapi(text, name, rate, voice);
        let words = match local.as_mut() {
            None => {
                let (words, lang, _) = asr::transcribe_groq(&audio, false, &Quiet).unwrap();
                assert_eq!(lang, "en");
                words
            }
            Some((whisper, aligner, vocab)) => {
                let (words, lang) = whisper.transcribe(&audio, &Quiet).unwrap();
                assert_eq!(lang, "en");
                let em = align::emissions(aligner, &audio, &Quiet).unwrap();
                let (aligned, units, ok) = align::align(&em, &words, vocab);
                assert!(ok, "the aligner fell back to ASR times on passage {name}");
                assert!(!units.is_empty());
                aligned
            }
        };
        println!("passage {name}: {}", words.iter().map(|w| format!("{}{}", w.text, w.punct)).collect::<Vec<_>>().join(" "));
        let got: Vec<(f64, String)> = words.iter().map(|w| (w.start, w.text.clone())).collect();
        let p = pair(&truth, &got);
        total += truth.len();
        matched += p.len();
        errs.extend(p.iter().map(|(t, g)| (g - t).abs()));
        signed.extend(p.iter().map(|(t, g)| g - t));
        let sb: Vec<f64> = p.iter().map(|(t, g)| g - t).collect();
        println!("P3_ALIGN_PASSAGE {name} ({voice}) bias {:+.0} ms", 1000.0 * sb.iter().sum::<f64>() / sb.len().max(1) as f64);
    }
    let bias = signed.iter().sum::<f64>() / signed.len().max(1) as f64;
    let within = errs.iter().filter(|e| **e <= frame).count() as f64 / errs.len() as f64;
    let (med, p95, max) = (pct(&mut errs, 0.5), pct(&mut errs, 0.95), pct(&mut errs, 1.0));
    println!(
        "P3_ALIGN [{label}] {:.1}% of word starts within ±2 frames@30 ({matched}/{total} words matched); median {:.0} ms p95 {:.0} ms max {:.0} ms, bias {:+.0} ms; {:.1} s",
        within * 100.0,
        med * 1000.0,
        p95 * 1000.0,
        max * 1000.0,
        bias * 1000.0,
        t0.elapsed().as_secs_f64()
    );
    assert!(matched * 10 >= total * 9, "only {matched}/{total} words recognised");
    assert!(within >= 0.95, "{:.1}% within ±2 frames", within * 100.0);
}

// ── the Groq key pool against the real API ──────────────────────────────────────────────────

#[test]
#[ignore = "network: run by `cargo xtask accept p3`"]
fn p3_groq_pool_against_the_real_api() {
    // a key Groq never issued: the real API refuses it, the pool retires it and says so
    let bogus = "gsk_cueAcceptanceTestNotARealKey0000000000000000000000";
    let pool = GroqPool::new(vec![bogus.into()]).unwrap();
    let wav = groq::wav16(&vec![0.0; 16_000], 16_000);
    let t = Instant::now();
    let e = pool.transcribe(&wav, groq::ASR_MODEL, Some("en")).unwrap_err();
    assert_eq!(e, GroqError::Auth, "{e}");
    assert_eq!(pool.size(), (1, 0), "the refused key is retired");
    println!("P3_GROQ_AUTH a refused key is retired and reported ({e}) in {:.1} s", t.elapsed().as_secs_f64());
    let keys = groq::keys_from_env();
    if keys.is_empty() {
        println!("P3_GROQ_KEYS BLOCKED: no GROQ_API_KEYS on this machine; failover to a real key and Groq word times are unverified here");
        return;
    }
    // the user's keys behind the refused one: the request fails over and transcribes
    let n = keys.len();
    let mut ks = vec![bogus.to_owned()];
    ks.extend(keys);
    let pool = GroqPool::new(ks).unwrap();
    let (audio, truth) = sapi(
        "Space is quiet, but the station never is. Fans hum all day, pumps click at night.",
        "groq-pool",
        0,
        "Microsoft Zira Desktop",
    );
    let t = Instant::now();
    let tr = pool.transcribe(&groq::wav16(&audio, 16_000), groq::ASR_MODEL, Some("en")).unwrap();
    let words = asr::words_from_transcript(&tr, 0.0);
    assert!(words.len() * 10 >= truth.len() * 9, "{} words of {}", words.len(), truth.len());
    assert!(words.windows(2).all(|w| w[0].start <= w[1].start));
    assert_eq!(pool.size(), (n + 1, n));
    println!(
        "P3_GROQ_KEYS {n} key(s): failed over past the refused key; {} words in {:.1} s: {}",
        words.len(),
        t.elapsed().as_secs_f64(),
        words.iter().map(|w| format!("{}{}", w.text, w.punct)).collect::<Vec<_>>().join(" ")
    );
}

// ── the full index ──────────────────────────────────────────────────────────────────────────

/// Index the 60 s fixture into `target/cue-index-fixtures/p3-index` (cached by content hash:
/// only stages whose code changed run again) and return its records.
struct IndexOutcome {
    ctx: cue_contracts::traits::StageContext,
    seconds: f64,
}

fn index60(force: bool) -> (IndexOutcome, Vec<BeatRecord>) {
    let root = fixtures().join("p3-index");
    if force {
        let _ = std::fs::remove_dir_all(&root);
    }
    let m = models();
    let ctx = job::context(&clip60(), &root, m.root(), JobId::parse("p3-full").unwrap()).unwrap();
    let t = Instant::now();
    let stages = stages_with(&m, eyes::providers_from_env());
    let p = job::run(&ctx, &stages, &|_: &IndexProgress| {}, &AtomicBool::new(false)).unwrap();
    assert!(job::complete(&p), "{:#?}", p.stages);
    let reader = StoreReader::new(root.clone(), None);
    let records = reader.beats(&ctx.media).unwrap();
    (IndexOutcome { ctx, seconds: t.elapsed().as_secs_f64() }, records)
}

/// The beat a keyword goes behind: the most headroom among beats with a peak word and a chest.
fn hero(records: &[BeatRecord]) -> Option<&BeatRecord> {
    records
        .iter()
        .filter(|r| r.peak.is_some() && r.anchors.iter().any(|a| a.as_str() == "subject.chest"))
        .max_by(|a, b| a.headroom.value.total_cmp(&b.headroom.value))
}

#[test]
#[ignore = "real models: run by `cargo xtask accept p3`"]
fn p3_full_index_of_a_real_clip() {
    let (out, records) = index60(std::env::var("CUE_P3_FRESH").as_deref() == Ok("1"));
    let st = Store::open(&out.ctx.index_dir).unwrap();
    // beats cover the speech, 1.2–3.0 s each where words allow
    assert!(records.len() >= 12, "{} beats", records.len());
    let words: usize = records.iter().map(|r| r.words.len()).sum();
    assert!(words >= 100, "{words} words in 60 s of speech");
    let align_source = st.meta("align_source").unwrap().unwrap_or_default();
    assert!(matches!(align_source.as_str(), "groq" | "wav2vec2"), "align_source {align_source}");
    for w in records.windows(2) {
        assert!(w[0].t.end <= w[1].t.start + 1e-6, "{} overlaps {}", w[0].beat.as_str(), w[1].beat.as_str());
    }
    // a beat whose frames hold a person (the silhouette anchor on most of them) carries its
    // subject and face (the clip opens on a 12 s title sequence with nobody in it)
    let (info, fps) = shots::proxy_info(&st).unwrap();
    let n_frames = shots::frame_count(&info, fps) as u32;
    let has_person = |r: &BeatRecord| {
        let (a, b) = ((r.t.start * fps.as_f64()) as u32, (r.t.end * fps.as_f64()) as u32);
        let seen = st.track("subject.silhouette", a, b).unwrap().iter().filter(|s| s.conf >= 0.5).count() as u32;
        b > a && seen * 2 > b - a
    };
    let people: Vec<&BeatRecord> = records.iter().filter(|r| has_person(r)).collect();
    let with_face = people.iter().filter(|r| r.anchors.iter().any(|a| a.as_str() == "subject.face")).count();
    let with_subject = people.iter().filter(|r| r.subject.is_some()).count();
    let eyes_provider = records.iter().filter(|r| r.eyes.as_ref().is_some_and(|e| e.source == EyesSource::Provider)).count();
    let eyes_local = records.iter().filter(|r| r.eyes.as_ref().is_some_and(|e| e.source == EyesSource::Local)).count();
    let compact: String = records.iter().map(BeatRecord::compact).collect::<Vec<_>>().join("\n");
    let tokens = compact.len() / 4;
    std::fs::write(fixtures().join("p3-beats.txt"), &compact).unwrap();
    // the matte is lazy: one beat asks, and only its chunks are computed
    let h = hero(&records).expect("a beat with a peak word and a chest anchor");
    let m = Matter::new(models());
    let t = Instant::now();
    let computed = m.ensure_secs(&out.ctx.index_dir, h.t.start, h.t.end).unwrap();
    let matte_s = t.elapsed().as_secs_f64();
    let chunks = matte::chunks(&out.ctx.index_dir).unwrap();
    let total_chunks = n_frames.div_ceil(matte::CHUNK) as usize;
    let span = ((h.t.start * fps.as_f64()) as u32, (h.t.end * fps.as_f64()) as u32);
    let mf = st.matte_frames().unwrap();
    let mut fl: Vec<f64> =
        (span.0..=span.1).filter_map(|f| mf.get(&f)).filter(|m| m.coverage > 0.01).map(|m| f64::from(m.flicker)).collect();
    assert!(!fl.is_empty(), "no subject in the matte of {}", h.beat.as_str());
    let mean = fl.iter().sum::<f64>() / fl.len() as f64;
    let p95 = pct(&mut fl, 0.95);
    println!(
        "P3_INDEX {} beats, {words} words (align {align_source}), subject on {with_subject}/{n} and face on {with_face}/{n} beats with a person ({} without), eyes provider {eyes_provider} local {eyes_local}, ~{tokens} tokens, {:.0} s",
        records.len(),
        records.len() - people.len(),
        out.seconds,
        n = people.len()
    );
    println!(
        "P3_MATTE lazy: beat {} ({:.2}-{:.2} s) → {computed} chunk(s) computed in {matte_s:.1} s; {} of {total_chunks} chunks of the clip exist; flicker (subject frames) mean {mean:.4} p95 {p95:.4}",
        h.beat.as_str(),
        h.t.start,
        h.t.end,
        chunks.len()
    );
    assert!(mean <= 0.04, "matte flicker score {mean:.4} (≤ 0.04)");
    let needed: Vec<u32> = (span.0 / matte::CHUNK..=span.1 / matte::CHUNK).collect();
    assert!(needed.iter().all(|k| chunks.contains_key(k)), "the beat's chunks {needed:?} exist");
    assert!(chunks.len() * 4 <= total_chunks, "{} of {total_chunks} chunks matted: not lazy", chunks.len());
    assert!(people.len() * 2 >= records.len(), "a person in {} of {} beats", people.len(), records.len());
    assert_eq!(with_subject, people.len(), "subject record on {with_subject}/{} beats with a person", people.len());
    assert!(with_face * 10 >= people.len() * 9, "face anchor on {with_face}/{}", people.len());
    assert_eq!(eyes_provider + eyes_local, records.len(), "every beat carries an eyes field");
    assert!(tokens <= 3000, "~{tokens} tokens for 60 s (02: about 2,000)");
}

// ── offline first run ───────────────────────────────────────────────────────────────────────

#[test]
#[ignore = "real models: run by `cargo xtask accept p3`"]
fn p3_offline_first_run_defers_then_completes() {
    let t = Instant::now();
    let idx = fresh("p3-offline");
    let empty = fresh("p3-offline-models");
    let lock = {
        let parsed = cue_contracts::cfg::models_lock::parse_lock(job::MODELS_LOCK);
        parsed.doc.unwrap()
    };
    let mut offline = ModelStore::new(empty, &lock);
    offline.offline = true;
    let clip = clip_talk();
    let ctx = job::context(&clip, &idx, offline.root(), JobId::parse("p3-offline-1").unwrap()).unwrap();
    let p = job::run(&ctx, &stages_with(&offline, Vec::new()), &|_: &IndexProgress| {}, &AtomicBool::new(false)).unwrap();
    for s in [StageId::ProbeProxy, StageId::Prosody, StageId::ShotsMotion] {
        assert_eq!(state(&p, s), StageState::Done, "{s:?}");
    }
    for s in [StageId::Asr, StageId::Align, StageId::PersonGeometry, StageId::Eyes, StageId::BeatBuild] {
        assert!(matches!(state(&p, s), StageState::Deferred { .. }), "{s:?}: {:?}", state(&p, s));
    }
    assert!(!job::complete(&p));
    let proxy_t = mtime(&ctx.index_dir.join(probe::PROXY));
    // the models land: the same job resumes and completes, without redoing stage 1
    let m = models();
    let ctx2 = job::context(&clip, &idx, m.root(), JobId::parse("p3-offline-2").unwrap()).unwrap();
    let p2 = job::run(&ctx2, &stages_with(&m, Vec::new()), &|_: &IndexProgress| {}, &AtomicBool::new(false)).unwrap();
    assert!(job::complete(&p2), "{:#?}", p2.stages);
    assert_eq!(mtime(&ctx.index_dir.join(probe::PROXY)), proxy_t, "stage 1 ran again");
    let beats = Store::open(&ctx.index_dir).unwrap().beats().unwrap();
    assert!(!beats.is_empty());
    assert!(beats.iter().all(|b| b.eyes.as_ref().is_some_and(|e| e.source == EyesSource::Local)));
    println!("P3_OFFLINE_TIME {:.1} s", t.elapsed().as_secs_f64());
    println!(
        "P3_OFFLINE deferred 5 stages offline (ASR: {}), completed {} beats when back online",
        match state(&p, StageId::Asr) {
            StageState::Deferred { waiting_for } => waiting_for,
            other => format!("{other:?}"),
        },
        beats.len()
    );
}

// ── first-run download ──────────────────────────────────────────────────────────────────────

#[test]
#[ignore = "network: run by `cargo xtask accept p3`"]
fn p3_download_is_checksum_verified() {
    let dir = fresh("p3-download");
    let parsed = cue_contracts::cfg::models_lock::parse_lock(job::MODELS_LOCK);
    let lock = parsed.doc.unwrap();
    let store = ModelStore::new(dir.clone(), &lock);
    let id = "face-yunet";
    let mut seen = (0u64, 0u64);
    let p = store.ensure(id, &mut |d, t| seen = (d, t)).unwrap();
    let want = store.model(id).unwrap().clone();
    assert_eq!(cue_index::models::sha256_file(&p).unwrap(), want.sha256.as_str());
    assert_eq!(seen.0, want.bytes);
    // a corrupted file is noticed and fetched again
    std::fs::write(&p, b"not a model").unwrap();
    assert!(!store.verified(id).unwrap());
    let p = store.ensure(id, &mut |_, _| {}).unwrap();
    assert_eq!(cue_index::models::sha256_file(&p).unwrap(), want.sha256.as_str());
    // a lock whose checksum does not match what the mirrors serve is refused
    let bad_src = job::MODELS_LOCK.replace(want.sha256.as_str(), &"0".repeat(64));
    let bad = cue_contracts::cfg::models_lock::parse_lock(&bad_src).doc.unwrap();
    let bad_store = ModelStore::new(fresh("p3-download-bad"), &bad);
    let err = bad_store.ensure(id, &mut |_, _| {}).unwrap_err();
    assert!(!bad_store.verified(id).unwrap(), "{err}");
    println!("P3_DOWNLOAD {id}: {} bytes, sha256 verified; corruption re-fetched; wrong checksum refused ({err})", want.bytes);
}

// ── crash and resume ────────────────────────────────────────────────────────────────────────

#[test]
#[ignore = "real models: run by `cargo xtask accept p3`"]
fn p3_killed_worker_resumes() {
    let t = Instant::now();
    let idx = fresh("p3-crash");
    let clip = clip_talk();
    let bin = env!("CARGO_BIN_EXE_cue-indexd");
    let local = backend() == asr::AsrBackend::Local;
    let cmd = |job: &str| {
        let mut c = Command::new(bin);
        c.args(["index"]).arg(&clip).args(["--job", job]).env("CUE_INDEX_DIR", &idx).env("CUE_EYES", "local");
        if local {
            c.env("CUE_ASR", "local");
        }
        c
    };
    // run until stage 5 is under way, then kill the worker
    let mut killed_in = None;
    let (_, killed) = run_child(cmd("p3-crash-1"), Duration::from_secs(300), |v| {
        let running = v["stages"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|s| s[1]["state"] == "running")
            .and_then(|s| s[0].as_str().map(str::to_owned));
        if running.as_deref() == Some("shots-motion") {
            killed_in = running;
            true
        } else {
            false
        }
    });
    assert!(killed, "the worker finished before it could be killed");
    assert_eq!(killed_in.as_deref(), Some("shots-motion"));
    let hash = job::hash_file(&clip).unwrap();
    let dir = idx.join(hash.as_str());
    let st = Store::open(&dir).unwrap();
    for s in [StageId::ProbeProxy, StageId::Asr, StageId::Align, StageId::Prosody] {
        assert!(st.is_done(s), "{s:?} committed before the kill");
    }
    assert!(!st.is_done(StageId::ShotsMotion));
    let proxy_t = mtime(&dir.join(probe::PROXY));
    let words_before = st.words().unwrap();
    drop(st);
    // a new worker resumes from stage 5; its progress lines are drained as it runs
    let mut lines = 0usize;
    let (status, _) = run_child(cmd("p3-crash-2"), Duration::from_secs(300), |_| {
        lines += 1;
        false
    });
    assert_eq!(status.code(), Some(0), "the resumed job completes");
    let st = Store::open(&dir).unwrap();
    assert_eq!(mtime(&dir.join(probe::PROXY)), proxy_t, "stage 1 ran again");
    assert_eq!(st.words().unwrap(), words_before, "stages 2–3 ran again");
    assert!(st.is_done(StageId::BeatBuild));
    let crashes = st.job_started("p3-crash-probe").unwrap();
    st.job_finished("p3-crash-probe").unwrap();
    assert_eq!(crashes, 1, "the killed job is counted as one crash");
    println!(
        "P3_RESUME killed in shots-motion; resumed from stage 5 to {} beats ({lines} progress lines drained); 1 crash recorded; {:.1} s",
        st.beats().unwrap().len(),
        t.elapsed().as_secs_f64()
    );
}

// ── the eyes provider ───────────────────────────────────────────────────────────────────────

#[test]
#[ignore = "the user's eyes provider: run by `cargo xtask accept p3`"]
fn p3_eyes_provider_answers_a_shot() {
    let providers = eyes::providers_from_env();
    if providers.is_empty() {
        println!("P3_EYES no provider installed (agy, GEMINI_API_KEY or GROQ_API_KEYS): local detectors only");
        return;
    }
    let clip = clip_talk();
    for p in &providers {
        let req = cue_contracts::critic::ShotsRequest {
            shot: "s01".into(),
            clip: cue_contracts::critic::ClipRef { path: clip.to_string_lossy().into_owned(), fps: 2.0, start_s: 0.0, end_s: 5.0 },
            beats: vec![
                "b01 0.20-2.10 \"But before I do that I'd like to talk to you about\"".into(),
                "b02 2.36-4.80 \"physical fitness and how we get ourselves ready\"".into(),
            ],
            prompt_version: eyes::PROMPT_VERSION,
        };
        let t = Instant::now();
        let a = pollster::block_on(p.describe_shots(req)).unwrap();
        a.validate().unwrap();
        assert!(!a.scene.trim().is_empty());
        println!(
            "P3_EYES {} answered in {:.1} s: scene \"{}\", {} beat notes, {} props",
            p.id(),
            t.elapsed().as_secs_f64(),
            a.scene,
            a.beats.len(),
            a.props.len()
        );
    }
}

// ── the real-clip export (the P2 gate that needed P3) ──────────────────────────────────────

#[test]
#[ignore = "real models + GPU: run by `cargo xtask accept p3`"]
fn p3_real_clip_export_from_real_beats() {
    use cue_core::compositor::Engine;
    use cue_doc::compile::DocCompiler;
    use cue_doc::resolve::Ctx;
    use cue_index::source::{IndexLocator, IndexTracks};
    use cue_media::audio::MixSettings;
    use cue_media::export::export;

    let (out, records) = index60(false);
    let media = MediaRef::parse(&format!("blob:{}", out.ctx.media_hash)).unwrap();
    let doc = scene_for(&records, &media);
    std::fs::write(fixtures().join("p3-scene.kdl"), &doc).unwrap();
    let (lib, style, res, reg) = (common::library(), common::style("arthur"), common::FileRes::new(), common::registry(&[]));
    let ctx = Ctx { lib: &lib, style: &style, records: &records, res: &res, registry: &reg };
    let ir = match DocCompiler::new().compile_src(&doc, &ctx, 0) {
        Ok(c) => c.ir,
        Err(e) => panic!("the generated scene does not compile: {:#?}\n{doc}", e),
    };
    let before = matte::chunks(&out.ctx.index_dir).unwrap().len();
    let mut loc = IndexLocator::new(root().join("crates/cue-core/tests/assets"), models());
    loc.add(&media, &clip60(), out.ctx.media_hash.clone(), &out.ctx.index_dir);
    let tracks = IndexTracks::load(&out.ctx.index_dir).unwrap();
    assert!(tracks.seen("subject.chest") > 0);
    let mut engine = Engine::new(&root().join("library")).unwrap();
    let path = fixtures().join("p3-export.mp4");
    let (rep, _) = export(&ir, &mut engine, &loc, &tracks, &path, None, &MixSettings::default()).unwrap();
    let info = cue_media::ff::probe(&path).unwrap();
    let secs = info.duration.as_secs_f64();
    let after = matte::chunks(&out.ctx.index_dir).unwrap();
    let st = Store::open(&out.ctx.index_dir).unwrap();
    let (pinfo, fps) = shots::proxy_info(&st).unwrap();
    let total_chunks = (shots::frame_count(&pinfo, fps) as u32).div_ceil(matte::CHUNK) as usize;
    let h = hero(&records).expect("a hero beat");
    let span = ((h.t.start * fps.as_f64()) as u32 / matte::CHUNK, (h.t.end * fps.as_f64()) as u32 / matte::CHUNK);
    println!(
        "P3_EXPORT_MATTE behind-text beat {}: {} chunk(s) existed before, {} after, of {total_chunks}",
        h.beat.as_str(),
        before,
        after.len()
    );
    assert!((span.0..=span.1).all(|k| after.contains_key(&k)), "the hero beat was matted");
    assert!(after.len() * 4 <= total_chunks, "{} of {total_chunks} chunks matted: not lazy", after.len());
    println!(
        "P3_EXPORT {} beats ({:.1} s of the 60 s source) → {} frames {}x{} {:.2} s in {:.1} s ({:.2}x realtime) via {}",
        records.len(),
        records.iter().map(|r| r.t.end - r.t.start).sum::<f64>(),
        rep.frames,
        info.width,
        info.height,
        secs,
        rep.seconds,
        secs / rep.seconds,
        rep.backend
    );
    assert_eq!((info.width, info.height), (1080, 1920));
    // the word-grid cut trims the pauses between beats: the export is exactly the compiled
    // document, and it keeps every beat's speech
    assert_eq!(i64::from(rep.frames), ir.frames, "exported {} of {} frames", rep.frames, ir.frames);
    let speech: f64 = records.iter().map(|r| r.t.end - r.t.start).sum();
    assert!(secs + 0.5 >= speech, "{secs:.2} s exported for {speech:.2} s of beats");
    assert!((secs - ir.frames as f64 / ir.fps.as_f64()).abs() < 0.1, "{secs:.2} s vs the document");
}

/// A document over the real records: every beat gets a camera; the [`hero`] beat gets the
/// keyword behind the subject on its peak word (the only matte the export computes).
fn scene_for(records: &[BeatRecord], media: &MediaRef) -> String {
    let end = records.last().map_or(60.0, |r| r.t.end).min(60.0);
    let ts = |s: f64| format!("00:00:{:02}.{:03}", s.floor() as u32, ((s - s.floor()) * 1000.0).round() as u32 % 1000);
    let mut doc = format!(
        "cue version=1 canvas=\"1080x1920\" fps=30 template=\"arthur@3\"\n\ntimeline {{\n    source \"clip_a\" media=\"{}\" in=\"00:00:00.000\" out=\"{}\"\n    cut grid=\"words\" pacing=\"snappy\"\n}}\n",
        media.as_str(),
        if end >= 60.0 { "00:01:00.000".into() } else { ts(end) }
    );
    let hero = hero(records).map(|r| r.beat.clone());
    for r in records {
        let b = r.beat.as_str();
        doc.push_str(&format!("\nbeat \"{b}\" archetype=\"raw\" {{\n    camera \"{b}.cam\" rig=\"push\" amount=0.03 curve=\"glide\" drift=\"breath\"\n"));
        if hero.as_ref() == Some(&r.beat) {
            let word = r
                .peak
                .as_ref()
                .and_then(|p| r.words.iter().find(|w| w.id == p.word))
                .map(|w| norm(&w.text))
                .unwrap_or_default();
            doc.push_str(&format!(
                "    matte \"{b}.subject\" of=\"clip_a.person\" z=0\n    text \"{b}.keyword\" role=\"serif-accent\" slot=\"{word}\" anchor=\"subject.chest\" side=\"behind\" \\\n        in=\"rack-focus\" out=\"float\" look=\"smart-overshoot\" size=0.62 offset=\"+0.00,+0.06\"\n"
            ));
        }
        doc.push_str("}\n");
    }
    doc
}
