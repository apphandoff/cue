//! Stage 2 (02 §2): speech recognition.
//!
//! **Default: Groq** ([`transcribe_groq`]): Whisper large-v3-turbo on the user's own Groq keys
//! returns words with their own timestamps, so no model runs on this machine; stage 3 keeps
//! those times. Media longer than [`GROQ_CHUNK_S`] goes up in chunks cut at quiet points.
//!
//! **Opt-in: on this machine** (`CUE_ASR=local`, for offline work): Whisper large-v3-turbo on
//! ONNX Runtime, described below, with stage 3's wav2vec2 alignment after it.
//!
//! The encoder (2.5 GB of fp32 weights) runs on DirectML; the 4-layer decoder runs on the CPU,
//! where a single-token step costs less than the upload it would need on the GPU. Decoding is
//! greedy with the reference timestamp rules (timestamps in pairs, never decreasing, a
//! timestamp forced when their total probability beats any text token, the first timestamp
//! ≤ 1 s) and the reference long-form seek: a 30 s window advances to its last complete
//! segment. A window whose no-speech probability is high and whose text is unlikely is
//! silence, not words.
//!
//! Word times here are the segment's, spread by length; stage 3 replaces them with aligned
//! ones. Each word keeps its mean token probability as `conf`.

use std::collections::HashMap;
use std::path::Path;

use async_trait::async_trait;
use cue_contracts::index::StageId;
use cue_contracts::traits::{IndexError, IndexStage, ProgressSink, StageContext};
use ort::session::{Session, SessionInputValue};
use ort::value::DynValue;

use super::probe::audio16;
use super::{check, fetch, store};
use crate::dsp::LogMel;
use crate::models::ModelStore;
use crate::onnx::{self, Ep, inf};
use crate::store::{Store, Word};

pub const MODELS: &[&str] = &[
    "asr-whisper-turbo-encoder",
    "asr-whisper-turbo-encoder-data",
    "asr-whisper-turbo-decoder",
    "asr-whisper-tokenizer",
];
const N_MELS: usize = 128;
const WINDOW: usize = LogMel::SAMPLES;
/// Samples per timestamp step (20 ms at 16 kHz).
const TS_SAMPLES: usize = 320;
const MAX_TOKENS: usize = 224;
/// `suppress_tokens` of the pinned model's generation config (non-speech symbols).
const SUPPRESS: &[u32] = &[
    1, 2, 7, 8, 9, 10, 14, 25, 26, 27, 28, 29, 31, 58, 59, 60, 61, 62, 63, 90, 91, 92, 93, 359, 503, 522, 542, 873,
    893, 902, 918, 922, 931, 1350, 1853, 1982, 2460, 2627, 3246, 3253, 3268, 3536, 3846, 3961, 4183, 4667, 6585, 6647,
    7273, 9061, 9383, 10428, 10929, 11938, 12033, 12331, 12562, 13793, 14157, 14635, 15265, 15618, 16553, 16604, 18362,
    18956, 20075, 21675, 22520, 26130, 26161, 26435, 28279, 29464, 31650, 32302, 32470, 36865, 42863, 47425, 49870,
    50254,
];

/// The byte-level BPE vocabulary, decode direction only, plus the special tokens by name.
#[derive(Debug)]
pub struct Tokenizer {
    pieces: HashMap<u32, Vec<u8>>,
    pub eot: u32,
    pub sot: u32,
    pub transcribe: u32,
    pub no_timestamps: u32,
    pub no_speech: u32,
    pub ts_begin: u32,
    /// Language token id → code (`en`).
    pub languages: Vec<(u32, String)>,
}

/// GPT-2's byte ↔ printable-unicode table, inverted.
fn unicode_to_byte() -> HashMap<char, u8> {
    let mut bs: Vec<u32> = (u32::from(b'!')..=u32::from(b'~')).chain(0xA1..=0xAC).chain(0xAE..=0xFF).collect();
    let mut cs = bs.clone();
    let mut n = 0;
    for b in 0..256u32 {
        if !bs.contains(&b) {
            bs.push(b);
            cs.push(256 + n);
            n += 1;
        }
    }
    bs.iter().zip(&cs).filter_map(|(b, c)| char::from_u32(*c).map(|ch| (ch, *b as u8))).collect()
}

impl Tokenizer {
    pub fn load(path: &Path) -> Result<Tokenizer, IndexError> {
        let src =
            std::fs::read_to_string(path).map_err(|e| IndexError::Inference(format!("{}: {e}", path.display())))?;
        let j: serde_json::Value = serde_json::from_str(&src).map_err(inf)?;
        let table = unicode_to_byte();
        let mut pieces = HashMap::new();
        let vocab =
            j["model"]["vocab"].as_object().ok_or_else(|| IndexError::Inference("tokenizer: no vocab".into()))?;
        for (tok, id) in vocab {
            if let Some(id) = id.as_u64() {
                pieces.insert(id as u32, tok.chars().filter_map(|c| table.get(&c).copied()).collect());
            }
        }
        let mut special = HashMap::new();
        for t in j["added_tokens"].as_array().into_iter().flatten() {
            if let (Some(id), Some(c)) = (t["id"].as_u64(), t["content"].as_str()) {
                special.insert(c.to_owned(), id as u32);
            }
        }
        let get = |name: &str| {
            special.get(name).copied().ok_or_else(|| IndexError::Inference(format!("tokenizer: no {name}")))
        };
        let (sot, translate) = (get("<|startoftranscript|>")?, get("<|translate|>")?);
        let mut languages: Vec<(u32, String)> = special
            .iter()
            .filter(|(c, id)| {
                **id > sot
                    && **id < translate
                    && c.starts_with("<|")
                    && c.ends_with("|>")
                    && c[2..c.len() - 2].chars().all(|ch| ch.is_ascii_lowercase())
            })
            .map(|(c, id)| (*id, c[2..c.len() - 2].to_owned()))
            .collect();
        languages.sort();
        Ok(Tokenizer {
            pieces,
            eot: get("<|endoftext|>")?,
            sot,
            transcribe: get("<|transcribe|>")?,
            no_timestamps: get("<|notimestamps|>")?,
            no_speech: get("<|nospeech|>")?,
            ts_begin: get("<|0.00|>")?,
            languages,
        })
    }

    #[must_use]
    pub fn bytes(&self, id: u32) -> &[u8] {
        self.pieces.get(&id).map_or(&[], Vec::as_slice)
    }

    #[must_use]
    pub fn is_text(&self, id: u32) -> bool {
        id < self.eot
    }
}

/// A transcribed word before alignment.
#[derive(Debug, Clone, PartialEq)]
struct RawWord {
    bytes: Vec<u8>,
    logp: Vec<f32>,
}

/// One decoded segment: absolute times and its words.
#[derive(Debug, Clone, PartialEq)]
struct Segment {
    start: f64,
    end: f64,
    words: Vec<RawWord>,
}

fn log_softmax(x: &[f32]) -> Vec<f32> {
    let m = x.iter().copied().fold(f32::NEG_INFINITY, f32::max);
    let lse = m + x.iter().map(|v| (v - m).exp()).sum::<f32>().ln();
    x.iter().map(|v| v - lse).collect()
}

/// The decoder's key/value cache, by output name.
/// The decoder's key/value cache. The cross-attention half is computed from the encoder output
/// on the first step and reused for the whole window: the merged decoder's cache branch does not
/// return it again (its `present.*.encoder.*` outputs are not the cross-attention keys), so
/// feeding those back would decode with no view of the audio.
#[derive(Default)]
struct Cache {
    cross: Vec<(String, DynValue)>,
    own: Vec<(String, DynValue)>,
}

impl Cache {
    fn is_empty(&self) -> bool {
        self.own.is_empty()
    }
}

/// The Whisper model pair.
pub struct Whisper {
    encoder: Session,
    encoder_gpu: bool,
    encoder_path: std::path::PathBuf,
    decoder: Session,
    dec_inputs: Vec<String>,
    tok: Tokenizer,
    mel: LogMel,
}

impl std::fmt::Debug for Whisper {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Whisper").field("encoder_gpu", &self.encoder_gpu).finish_non_exhaustive()
    }
}

impl Whisper {
    pub fn load(models: &ModelStore) -> Result<Whisper, IndexError> {
        let dir = models.bundle(MODELS).map_err(super::model_err)?;
        let encoder_path = dir.join("encoder_model.onnx");
        // One encoder pass is a single multi-second GPU dispatch: on small GPUs (the GTX 1050 Ti
        // target) it trips the Windows GPU watchdog and removes the device for the whole
        // process, so the encoder runs on the CPU unless `CUE_ASR_EP=gpu` opts in.
        let ep = if std::env::var("CUE_ASR_EP").is_ok_and(|v| v == "gpu") { Ep::Gpu } else { Ep::Cpu };
        let (encoder, encoder_gpu) = onnx::session(&encoder_path, ep)?;
        let (decoder, _) = onnx::session(&dir.join("decoder_model_merged.onnx"), Ep::Cpu)?;
        let dec_inputs = decoder.inputs().iter().map(|o| o.name().to_owned()).collect();
        let tok = Tokenizer::load(&dir.join("tokenizer.json"))?;
        Ok(Whisper { encoder, encoder_gpu, encoder_path, decoder, dec_inputs, tok, mel: LogMel::new(N_MELS) })
    }

    #[must_use]
    pub fn tokenizer(&self) -> &Tokenizer {
        &self.tok
    }

    /// Encode one 30 s window. A DirectML run that fails (video memory) retries on the CPU.
    fn encode(&mut self, audio: &[f32]) -> Result<DynValue, IndexError> {
        let feats = self.mel.compute(audio);
        let run = |s: &mut Session, feats: Vec<f32>| -> Result<DynValue, IndexError> {
            let input = onnx::tensor_f32(&[1, N_MELS, LogMel::FRAMES], feats)?;
            let name = s.outputs().first().map(|o| o.name().to_owned()).unwrap_or_default();
            let mut outs = s.run(ort::inputs![input]).map_err(inf)?;
            outs.remove(&name).ok_or_else(|| IndexError::Inference("encoder: no output".into()))
        };
        match run(&mut self.encoder, feats.clone()) {
            Ok(v) => Ok(v),
            Err(e) if self.encoder_gpu => {
                eprintln!("cue-index: Whisper encoder on DirectML failed ({e}); continuing on the CPU");
                let (s, _) = onnx::session(&self.encoder_path, Ep::Cpu)?;
                self.encoder = s;
                self.encoder_gpu = false;
                run(&mut self.encoder, feats)
            }
            Err(e) => Err(e),
        }
    }

    /// Run the decoder on `ids` with the cache `past` (empty for the first step); returns the
    /// log-probabilities of the last position and the new cache.
    fn step(&mut self, enc: &DynValue, ids: &[u32], past: Cache) -> Result<(Vec<f32>, Cache), IndexError> {
        let first = past.is_empty();
        let Cache { cross, own } = past;
        let mut by_name: HashMap<String, DynValue> = own.into_iter().collect();
        let mut inputs: Vec<(std::borrow::Cow<'_, str>, SessionInputValue<'_>)> =
            Vec::with_capacity(self.dec_inputs.len());
        let mut owned: Vec<(String, DynValue)> = Vec::new();
        for name in &self.dec_inputs {
            match name.as_str() {
                "input_ids" => {
                    let t = onnx::tensor_i64(&[1, ids.len()], ids.iter().map(|v| i64::from(*v)).collect())?;
                    owned.push((name.clone(), t.into_dyn()));
                }
                "encoder_hidden_states" => {}
                "use_cache_branch" => owned.push((name.clone(), onnx::tensor_bool(&[1], vec![!first])?.into_dyn())),
                n if n.starts_with("past_key_values.") => {
                    let present = n.replacen("past_key_values.", "present.", 1);
                    if !first && n.contains(".encoder.") {
                        // passed by reference below
                        continue;
                    }
                    match by_name.remove(&present) {
                        Some(v) if !first => owned.push((name.clone(), v)),
                        _ => owned.push((name.clone(), onnx::tensor_f32(&[1, 20, 0, 64], Vec::new())?.into_dyn())),
                    }
                }
                other => return Err(IndexError::Inference(format!("decoder input {other} is not understood"))),
            }
        }
        for name in &self.dec_inputs {
            if name == "encoder_hidden_states" {
                inputs.push((std::borrow::Cow::Owned(name.clone()), SessionInputValue::from(enc)));
            }
        }
        for (n, v) in &owned {
            inputs.push((std::borrow::Cow::Owned(n.clone()), SessionInputValue::from(v)));
        }
        if !first {
            for (present, v) in &cross {
                let n = present.replacen("present.", "past_key_values.", 1);
                inputs.push((std::borrow::Cow::Owned(n), SessionInputValue::from(v)));
            }
        }
        let mut outs = self.decoder.run(inputs).map_err(inf)?;
        let logits = {
            let v = outs.get("logits").ok_or_else(|| IndexError::Inference("decoder: no logits".into()))?;
            let (shape, data) = v.try_extract_tensor::<f32>().map_err(inf)?;
            let vocab = shape.last().copied().unwrap_or(0).max(0) as usize;
            let seq = shape.get(1).copied().unwrap_or(1).max(1) as usize;
            log_softmax(&data[(seq - 1) * vocab..seq * vocab])
        };
        let keys: Vec<String> = outs.keys().filter(|k| k.starts_with("present.")).map(str::to_owned).collect();
        let mut cache = Cache { cross: if first { Vec::new() } else { cross }, own: Vec::new() };
        for k in keys {
            let enc_kv = k.contains(".encoder.");
            if enc_kv && !first {
                continue;
            }
            if let Some(v) = outs.remove(&k) {
                if enc_kv { cache.cross.push((k, v)) } else { cache.own.push((k, v)) }
            }
        }
        Ok((logits, cache))
    }

    /// The spoken language of a window (argmax over the language tokens after SOT) and the
    /// no-speech probability.
    fn language(&mut self, enc: &DynValue) -> Result<(u32, String, f32), IndexError> {
        let (lp, _) = self.step(enc, &[self.tok.sot], Cache::default())?;
        let no_speech = lp.get(self.tok.no_speech as usize).map_or(0.0, |v| v.exp());
        let best = self
            .tok
            .languages
            .iter()
            .max_by(|a, b| lp[a.0 as usize].total_cmp(&lp[b.0 as usize]))
            .cloned()
            .ok_or_else(|| IndexError::Inference("no language tokens".into()))?;
        Ok((best.0, best.1, no_speech))
    }

    /// Apply the timestamp and suppression rules to `lp` given the sampled tokens so far.
    fn rules(&self, lp: &mut [f32], sampled: &[u32]) {
        let t = &self.tok;
        let ninf = f32::NEG_INFINITY;
        for s in SUPPRESS {
            if let Some(v) = lp.get_mut(*s as usize) {
                *v = ninf;
            }
        }
        // specials other than EOT and timestamps never appear in text
        for v in lp.iter_mut().take(t.ts_begin as usize).skip(t.eot as usize + 1) {
            *v = ninf;
        }
        if sampled.is_empty() {
            lp[220] = ninf; // a leading blank
            lp[t.eot as usize] = ninf;
            // the first token is a timestamp ≤ 1.00 s
            for v in lp.iter_mut().take(t.ts_begin as usize) {
                *v = ninf;
            }
            for v in lp.iter_mut().skip(t.ts_begin as usize + 51) {
                *v = ninf;
            }
            return;
        }
        let is_ts = |id: u32| id >= t.ts_begin;
        let last = sampled[sampled.len() - 1];
        let last_ts = is_ts(last);
        let pen_ts = sampled.len() < 2 || is_ts(sampled[sampled.len() - 2]);
        if last_ts {
            if pen_ts {
                // a segment just closed: text (or the end) comes next
                for v in lp.iter_mut().skip(t.ts_begin as usize) {
                    *v = ninf;
                }
            } else {
                // an open segment's end: a timestamp (or the end)
                for v in lp.iter_mut().take(t.eot as usize) {
                    *v = ninf;
                }
            }
        }
        // timestamps never decrease
        if let Some(prev) = sampled.iter().rev().find(|id| is_ts(**id)) {
            let floor = if last_ts && !pen_ts { *prev } else { *prev + 1 };
            for v in lp.iter_mut().take(floor as usize).skip(t.ts_begin as usize) {
                *v = ninf;
            }
        }
        // when the timestamps together beat every text token, a timestamp it is
        let ts = &lp[t.ts_begin as usize..];
        let m = ts.iter().copied().fold(ninf, f32::max);
        if m > ninf {
            let lse = m + ts.iter().map(|v| (v - m).exp()).sum::<f32>().ln();
            let text_max = lp[..t.ts_begin as usize].iter().copied().fold(ninf, f32::max);
            if lse > text_max {
                for v in lp.iter_mut().take(t.ts_begin as usize) {
                    *v = ninf;
                }
            }
        }
    }

    /// Greedy decode of one window; returns the sampled tokens and their log-probabilities.
    fn decode(&mut self, enc: &DynValue, lang: u32) -> Result<(Vec<u32>, Vec<f32>), IndexError> {
        let prompt = [self.tok.sot, lang, self.tok.transcribe];
        let (mut lp, mut cache) = self.step(enc, &prompt, Cache::default())?;
        let mut toks = Vec::new();
        let mut lps = Vec::new();
        loop {
            self.rules(&mut lp, &toks);
            let (id, p) =
                lp.iter().enumerate().fold((0usize, f32::NEG_INFINITY), |b, (i, v)| if *v > b.1 { (i, *v) } else { b });
            let id = id as u32;
            if id == self.tok.eot || toks.len() >= MAX_TOKENS {
                break;
            }
            toks.push(id);
            lps.push(p);
            // a loop: the last 8 tokens repeat the 8 before them, twice
            let n = toks.len();
            if n >= 24 && toks[n - 8..] == toks[n - 16..n - 8] && toks[n - 16..n - 8] == toks[n - 24..n - 16] {
                toks.truncate(n - 16);
                lps.truncate(n - 16);
                break;
            }
            let (next, c) = self.step(enc, &[id], cache)?;
            lp = next;
            cache = c;
        }
        Ok((toks, lps))
    }

    /// Split a window's tokens into segments (absolute times) and the samples consumed.
    fn segments(&self, toks: &[u32], lps: &[f32], offset_s: f64, window: usize) -> (Vec<Segment>, usize) {
        let t = &self.tok;
        let is_ts = |id: u32| id >= t.ts_begin;
        let time = |id: u32| f64::from(id - t.ts_begin) * 0.02;
        let mut segs = Vec::new();
        let mut cur: Option<(f64, Vec<RawWord>)> = None;
        let mut last_closed_ts: Option<u32> = None;
        let mut i = 0;
        while i < toks.len() {
            let id = toks[i];
            if is_ts(id) {
                match cur.take() {
                    None => cur = Some((time(id), Vec::new())),
                    Some((s, words)) => {
                        if !words.is_empty() {
                            segs.push(Segment { start: offset_s + s, end: offset_s + time(id), words });
                        }
                        last_closed_ts = Some(id);
                        // a closing timestamp may be followed by an opening one
                        if i + 1 < toks.len() && is_ts(toks[i + 1]) {
                            cur = Some((time(toks[i + 1]), Vec::new()));
                            i += 1;
                        }
                    }
                }
            } else if t.is_text(id) {
                let (_, words) = cur.get_or_insert((0.0, Vec::new()));
                let b = t.bytes(id);
                if words.is_empty() || b.first() == Some(&b' ') {
                    words.push(RawWord { bytes: Vec::new(), logp: Vec::new() });
                }
                if let Some(w) = words.last_mut() {
                    w.bytes.extend_from_slice(b);
                    w.logp.push(lps[i]);
                }
            }
            i += 1;
        }
        // an unterminated last segment is decoded again from its start in the next window
        let consumed = match (cur, last_closed_ts) {
            (Some((s, words)), Some(_)) if !words.is_empty() => {
                ((s / 0.02).round() as usize * TS_SAMPLES).max(TS_SAMPLES)
            }
            (Some((s, words)), None) if !words.is_empty() => {
                // no complete segment at all: keep the text, end at the window
                segs.push(Segment { start: offset_s + s, end: offset_s + window as f64 / 16_000.0, words });
                window
            }
            _ => match last_closed_ts {
                Some(ts)
                    if toks.last().is_some_and(|l| is_ts(*l)) && toks.len() >= 2 && !is_ts(toks[toks.len() - 2]) =>
                {
                    // ended on a single timestamp: the rest of the window is silence
                    let _ = ts;
                    window
                }
                Some(ts) => (((ts - t.ts_begin) as usize) * TS_SAMPLES).clamp(TS_SAMPLES, window),
                None => window,
            },
        };
        (segs, consumed.min(window))
    }

    /// Transcribe 16 kHz mono audio.
    pub fn transcribe(
        &mut self,
        audio: &[f32],
        progress: &dyn ProgressSink,
    ) -> Result<(Vec<Word>, String), IndexError> {
        let mut seek = 0usize;
        let mut segs: Vec<Segment> = Vec::new();
        let mut language: Option<(u32, String)> = None;
        while seek + TS_SAMPLES * 5 < audio.len() {
            let window = (audio.len() - seek).min(WINDOW);
            let enc = self.encode(&audio[seek..seek + window])?;
            let (lang_id, lang, no_speech) = self.language(&enc)?;
            let lang_id = match &language {
                Some((id, _)) => *id,
                None => {
                    language = Some((lang_id, lang));
                    lang_id
                }
            };
            let (toks, lps) = self.decode(&enc, lang_id)?;
            let text_lp: Vec<f32> =
                toks.iter().zip(&lps).filter(|(t, _)| self.tok.is_text(**t)).map(|(_, p)| *p).collect();
            let avg = if text_lp.is_empty() { -10.0 } else { text_lp.iter().sum::<f32>() / text_lp.len() as f32 };
            if no_speech > 0.6 && avg < -1.0 {
                seek += window;
            } else {
                let (s, used) = self.segments(&toks, &lps, seek as f64 / 16_000.0, window);
                segs.extend(s);
                seek += used;
            }
            progress.progress(StageId::Asr, 10.0 + 85.0 * (seek.min(audio.len()) as f64 / audio.len() as f64));
            check(progress)?;
        }
        let mut words = Vec::new();
        for s in &segs {
            let raw: Vec<(String, String, f64)> = s
                .words
                .iter()
                .filter_map(|w| {
                    let text = String::from_utf8_lossy(&w.bytes).trim().to_owned();
                    let core: &str = text.trim_end_matches(|c: char| c.is_ascii_punctuation() && c != '\'');
                    let punct = text[core.len()..].to_owned();
                    let core = core.trim_start_matches(|c: char| c.is_ascii_punctuation() && c != '\'').to_owned();
                    let conf = f64::from(w.logp.iter().sum::<f32>() / w.logp.len().max(1) as f32).exp();
                    (!core.is_empty()).then_some((core, punct, conf))
                })
                .collect();
            let chars: usize = raw.iter().map(|w| w.0.chars().count() + 1).sum();
            let mut at = s.start;
            let per = (s.end - s.start).max(0.0) / chars.max(1) as f64;
            for (text, punct, conf) in raw {
                let d = (text.chars().count() + 1) as f64 * per;
                words.push(Word { idx: words.len() as u32, text, start: at, end: at + d, conf, punct });
                at += d;
            }
        }
        Ok((words, language.map_or_else(|| "en".to_owned(), |l| l.1)))
    }
}

/// Where stage 2 gets its words (`CUE_ASR`): Groq unless the user opts into the on-device
/// model with `CUE_ASR=local`. With neither a Groq key nor that opt-in the stage defers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AsrBackend {
    Groq,
    Local,
}

impl AsrBackend {
    #[must_use]
    pub fn from_env() -> AsrBackend {
        match std::env::var("CUE_ASR").as_deref().map(str::trim) {
            Ok("local") => AsrBackend::Local,
            _ => AsrBackend::Groq,
        }
    }
}

#[derive(Debug)]
pub struct Asr {
    pub models: ModelStore,
    pub backend: AsrBackend,
}

impl Asr {
    #[must_use]
    pub fn new(models: ModelStore) -> Asr {
        Asr { models, backend: AsrBackend::from_env() }
    }
}

/// Longest audio one Groq request carries (16-bit 16 kHz mono WAV: 19.2 MB, under the 25 MB cap).
pub const GROQ_CHUNK_S: f64 = 600.0;
/// A chunk ends at the quietest 100 ms of its last 15 s, so no word is cut in two.
const GROQ_SEEK_S: f64 = 15.0;

/// Chunk boundaries (sample indices) for `audio` at 16 kHz.
#[must_use]
pub fn groq_chunks(audio: &[f32], max_s: f64) -> Vec<(usize, usize)> {
    let max = (max_s * 16_000.0) as usize;
    let seek = (GROQ_SEEK_S * 16_000.0) as usize;
    let win = 1_600usize;
    let mut out = Vec::new();
    let mut a = 0usize;
    while audio.len() - a > max {
        let lo = a + max - seek.min(max / 2);
        let hi = a + max - win;
        let mut best = (f32::MAX, hi);
        let mut k = lo;
        while k <= hi {
            let e: f32 = audio[k..k + win].iter().map(|v| v * v).sum();
            if e < best.0 {
                best = (e, k + win / 2);
            }
            k += win / 4;
        }
        out.push((a, best.1));
        a = best.1;
    }
    out.push((a, audio.len()));
    out
}

fn split_punct(raw: &str) -> (String, String) {
    let t = raw.trim();
    let core = t.trim_end_matches(|c: char| c.is_ascii_punctuation() && c != '\'');
    let punct = t[core.len()..].to_owned();
    (core.trim_start_matches(|c: char| c.is_ascii_punctuation() && c != '\'').to_owned(), punct)
}

fn norm(s: &str) -> String {
    s.chars().filter(|c| c.is_alphanumeric() || *c == '\'').flat_map(char::to_lowercase).collect()
}

/// Groq's words with the punctuation of their segment's text, offset to the media's time.
/// Segments that are silence by Whisper's own rule (no-speech > 0.6 and mean log-probability
/// < −1) are dropped with their words; each word's `conf` is its segment's mean probability.
#[must_use]
pub fn words_from_transcript(t: &crate::groq::Transcript, offset: f64) -> Vec<Word> {
    let kept: Vec<&crate::groq::GSegment> =
        t.segments.iter().filter(|s| !(s.no_speech_prob > 0.6 && s.avg_logprob < -1.0)).collect();
    let mut out: Vec<Word> = Vec::new();
    let seg_of = |mid: f64| kept.iter().position(|s| mid >= s.start - 0.05 && mid <= s.end + 0.05);
    let tokens: Vec<Vec<&str>> = kept.iter().map(|s| s.text.split_whitespace().collect()).collect();
    let mut cursor: Vec<usize> = vec![0; kept.len()];
    for w in &t.words {
        let (text, mut punct) = split_punct(&w.word);
        if text.is_empty() {
            continue;
        }
        let si = seg_of(0.5 * (w.start + w.end));
        if si.is_none() && !t.segments.is_empty() {
            continue;
        }
        let mut conf = 1.0;
        if let Some(si) = si {
            conf = kept[si].avg_logprob.exp().clamp(0.0, 1.0);
            let n = norm(&text);
            let toks = &tokens[si];
            let from = cursor[si];
            let hit = (from..(from + 4).min(toks.len())).find(|j| {
                let tn = norm(toks[*j]);
                tn == n || (!n.is_empty() && tn.starts_with(&n))
            });
            if let Some(j) = hit {
                if norm(toks[j]) == n && punct.is_empty() {
                    punct = split_punct(toks[j]).1;
                }
                cursor[si] = j + 1;
            }
        }
        out.push(Word {
            idx: out.len() as u32,
            text,
            start: offset + w.start.max(0.0),
            end: offset + w.end.max(w.start).max(0.0),
            conf,
            punct,
        });
    }
    out
}

fn groq_err(e: crate::groq::GroqError) -> IndexError {
    use crate::groq::GroqError as G;
    match e {
        G::NoKeys | G::Offline(_) | G::Auth => IndexError::Deferred(format!("asr: {e}")),
        G::RateLimited { .. } => IndexError::Deferred(format!("asr: {e}")),
        other => IndexError::Inference(format!("asr: {other}")),
    }
}

/// Stage 2 over Groq: chunked 16-bit WAV uploads, word and segment timestamps.
pub fn transcribe_groq(audio: &[f32], offline: bool, progress: &dyn ProgressSink) -> Result<(Vec<Word>, String, String), IndexError> {
    if offline {
        return Err(IndexError::Deferred("asr: offline (CUE_OFFLINE=1); set CUE_ASR=local to transcribe on this machine".into()));
    }
    let pool = crate::groq::GroqPool::shared().ok_or_else(|| {
        IndexError::Deferred("asr: no Groq API key; set GROQ_API_KEYS, or CUE_ASR=local to transcribe on this machine".into())
    })?;
    let model = std::env::var("CUE_GROQ_ASR_MODEL").unwrap_or_else(|_| crate::groq::ASR_MODEL.to_owned());
    let forced = std::env::var("CUE_ASR_LANGUAGE").ok().filter(|l| !l.trim().is_empty());
    let chunks = groq_chunks(audio, GROQ_CHUNK_S);
    let mut words: Vec<Word> = Vec::new();
    let mut language = forced.clone().unwrap_or_default();
    for (k, (a, b)) in chunks.iter().enumerate() {
        check(progress)?;
        let wav = crate::groq::wav16(&audio[*a..*b], 16_000);
        let t = pool.transcribe(&wav, &model, forced.as_deref().or((!language.is_empty()).then_some(language.as_str()))).map_err(groq_err)?;
        if language.is_empty() && !t.language.is_empty() {
            language = crate::groq::language_code(&t.language);
        }
        for mut w in words_from_transcript(&t, *a as f64 / 16_000.0) {
            w.idx = words.len() as u32;
            words.push(w);
        }
        progress.progress(StageId::Asr, 5.0 + 90.0 * (k + 1) as f64 / chunks.len() as f64);
    }
    if language.is_empty() {
        language = "en".into();
    }
    Ok((words, language, model))
}

#[async_trait]
impl IndexStage for Asr {
    fn id(&self) -> StageId {
        StageId::Asr
    }

    fn models(&self) -> &[&'static str] {
        match self.backend {
            AsrBackend::Local => MODELS,
            AsrBackend::Groq => &[],
        }
    }

    fn is_done(&self, ctx: &StageContext) -> bool {
        Store::open(&ctx.index_dir).is_ok_and(|s| s.is_done(StageId::Asr))
    }

    async fn run(&self, ctx: &StageContext, progress: &dyn ProgressSink) -> Result<(), IndexError> {
        let mut st = store(ctx)?;
        let audio = audio16(&st)?;
        let (words, lang, backend) = match self.backend {
            AsrBackend::Groq => {
                let (w, l, model) = transcribe_groq(&audio, self.models.offline, progress)?;
                (w, l, format!("groq:{model}"))
            }
            AsrBackend::Local => {
                fetch(&self.models, MODELS, StageId::Asr, progress)?;
                let mut w = Whisper::load(&self.models)?;
                let (words, lang) = w.transcribe(&audio, progress)?;
                let enc = if w.encoder_gpu { "directml" } else { "cpu" };
                (words, lang, format!("local:whisper-large-v3-turbo/{enc}"))
            }
        };
        st.commit_stage(StageId::Asr, |tx| {
            Store::put_words(tx, &words)?;
            Store::set_meta(tx, "language", &lang)?;
            Store::set_meta(tx, "asr_backend", &backend)
        })
    }
}
