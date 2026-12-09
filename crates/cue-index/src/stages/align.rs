//! Stage 3 (02 §2): word times.
//!
//! When stage 2 ran on Groq (the default), Groq's Whisper already timed every word and those
//! times are kept: no model runs here (`align_source = groq`). Everything below is the opt-in
//! on-device path (`CUE_ASR=local`), forced alignment of the transcript to the audio.
//!
//! wav2vec2-base-960h emits character posteriors on a 20 ms grid; a CTC Viterbi pass forces the
//! transcript through them. The spec names a phoneme aligner: this one aligns characters
//! instead (no grapheme-to-phoneme model is needed, and word boundaries, which is what the
//! ±2-frame gate measures, come out the same). Syllables are vowel groups of the spelling.
//!
//! The trellis is **banded**: each word may only occupy frames within 1.5 s of where the ASR
//! put it, so a 10-minute file costs what a few seconds would, and a long music intro cannot
//! pull words into it. A word with nothing to align (`1,000`, `%`) is a wildcard that takes
//! the best non-blank character on each of its frames. A band too tight to hold a path is
//! widened, then dropped.

use std::collections::HashMap;

use async_trait::async_trait;
use cue_contracts::index::StageId;
use cue_contracts::traits::{IndexError, IndexStage, ProgressSink, StageContext};
use ort::session::Session;

use super::probe::audio16;
use super::{check, fetch, store};
use crate::models::ModelStore;
use crate::onnx::{self, Ep, inf};
use crate::store::{Store, Unit, Word};

pub const MODELS: &[&str] = &["align-wav2vec2", "align-wav2vec2-vocab"];
/// Samples per emission frame (20 ms).
pub const HOP: usize = 320;
const CHUNK: usize = 16_000 * 20;
const CONTEXT: usize = HOP * 25;
const BAND_S: f64 = 1.5;
/// The emission latency of the pinned wav2vec2-base-960h CTC head: a character's posterior
/// spikes one frame, with nothing before it, about 50 ms after the sound begins. Measured against
/// Windows SAPI ground truth (every word's audio offset as the synthesiser placed it): +55,
/// +45, +49 ms on three passages in one voice (the calibration), and +43, +37, +55 ms on three
/// held-out passages in another voice. Every aligned time is moved earlier by it.
pub const CTC_LAG_S: f64 = 0.050;

/// Per-frame log-probabilities over the vocabulary, on the global 20 ms grid.
#[derive(Debug, Clone, PartialEq)]
pub struct Emissions {
    pub frames: usize,
    pub vocab: usize,
    pub lp: Vec<f32>,
}

impl Emissions {
    #[must_use]
    pub fn at(&self, t: usize, k: usize) -> f32 {
        self.lp[t * self.vocab + k]
    }
}

fn log_softmax_rows(x: &mut [f32], vocab: usize) {
    for row in x.chunks_exact_mut(vocab) {
        let m = row.iter().copied().fold(f32::NEG_INFINITY, f32::max);
        let lse = m + row.iter().map(|v| (v - m).exp()).sum::<f32>().ln();
        row.iter_mut().for_each(|v| *v -= lse);
    }
}

/// Run the acoustic model over the audio in 20 s chunks with 0.5 s of context each side.
pub fn emissions(s: &mut Session, audio: &[f32], progress: &dyn ProgressSink) -> Result<Emissions, IndexError> {
    let frames = audio.len() / HOP;
    let mut out: Vec<f32> = Vec::new();
    let mut vocab = 0usize;
    let mut a = 0usize;
    while a < frames * HOP {
        let lo = a.saturating_sub(CONTEXT);
        let hi = (a + CHUNK + CONTEXT).min(audio.len());
        let mut x = audio[lo..hi].to_vec();
        if x.len() < 800 {
            x.resize(800, 0.0);
        }
        // the feature extractor's normalisation: zero mean, unit variance per input
        let mean = x.iter().map(|v| f64::from(*v)).sum::<f64>() / x.len() as f64;
        let var = x.iter().map(|v| (f64::from(*v) - mean).powi(2)).sum::<f64>() / x.len() as f64;
        let sd = (var + 1e-7).sqrt();
        x.iter_mut().for_each(|v| *v = ((f64::from(*v) - mean) / sd) as f32);
        let len = x.len();
        let t = onnx::tensor_f32(&[1, len], x)?;
        let outs = s.run(ort::inputs![t]).map_err(inf)?;
        let (shape, mut data) = onnx::out_f32(&outs, "logits")?;
        let (n, v) = (shape.get(1).copied().unwrap_or(0), shape.get(2).copied().unwrap_or(0));
        vocab = v;
        log_softmax_rows(&mut data, v);
        // local frame k sits at sample lo + k·HOP; keep the frames of [a, a + CHUNK)
        let first = (a - lo) / HOP;
        let want = (CHUNK / HOP).min(frames - a / HOP);
        for k in first..first + want {
            let src = k.min(n.saturating_sub(1));
            out.extend_from_slice(&data[src * v..(src + 1) * v]);
        }
        a += CHUNK;
        progress.progress(StageId::Align, 10.0 + 60.0 * (a.min(frames * HOP) as f64 / (frames * HOP).max(1) as f64));
        super::check(progress)?;
    }
    Ok(Emissions { frames, vocab, lp: out })
}

/// The CTC label of a character (`A`–`Z`, `'`), uppercase-folded and accent-stripped.
fn label(c: char, vocab: &HashMap<char, usize>) -> Option<usize> {
    let c = match c {
        'à' | 'á' | 'â' | 'ä' | 'ã' | 'å' => 'a',
        'è' | 'é' | 'ê' | 'ë' => 'e',
        'ì' | 'í' | 'î' | 'ï' => 'i',
        'ò' | 'ó' | 'ô' | 'ö' | 'õ' => 'o',
        'ù' | 'ú' | 'û' | 'ü' => 'u',
        'ç' => 'c',
        'ñ' => 'n',
        '’' | '‘' => '\'',
        c => c,
    };
    vocab.get(&c.to_ascii_uppercase()).copied()
}

/// One state of the extended label sequence.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Lab {
    Blank,
    Tok(usize),
    /// Any non-blank label (a word with nothing to align).
    Wild,
}

/// The forced path: for each extended state, the frames it occupied.
#[derive(Debug, Clone, PartialEq)]
pub struct Path {
    /// `(word, char index within the word or usize::MAX for a wildcard, first frame, last frame)`.
    pub spans: Vec<(usize, usize, usize, usize)>,
}

/// Banded CTC Viterbi. `words[i]` is the label sequence of word i (empty for a wildcard) and
/// `bands[i]` the frames the word may occupy.
#[must_use]
pub fn force(
    em: &Emissions,
    words: &[Vec<usize>],
    bands: &[(usize, usize)],
    blank: usize,
    sep: Option<usize>,
) -> Option<Path> {
    let t_n = em.frames;
    if t_n == 0 || words.is_empty() {
        return None;
    }
    // the extended sequence: blank (label blank)*; the word separator `|` counts as a blank (the
    // model emits it in some gaps and not others, so it must never be required)
    let mut labs: Vec<(Lab, usize, usize)> = Vec::new(); // (label, word, char)
    let mut band: Vec<(usize, usize)> = Vec::new();
    let push = |labs: &mut Vec<(Lab, usize, usize)>,
                band: &mut Vec<(usize, usize)>,
                l: Lab,
                w: usize,
                c: usize,
                b: (usize, usize)| {
        labs.push((l, w, c));
        band.push(b);
    };
    for (i, w) in words.iter().enumerate() {
        let (lo, hi) = bands[i];
        let prev_lo = if i == 0 { 0 } else { bands[i - 1].0 };
        push(&mut labs, &mut band, Lab::Blank, i, usize::MAX, (if i == 0 { 0 } else { prev_lo }, hi));
        if w.is_empty() {
            push(&mut labs, &mut band, Lab::Wild, i, usize::MAX - 2, (lo, hi));
        }
        for (c, k) in w.iter().enumerate() {
            push(&mut labs, &mut band, Lab::Tok(*k), i, c, (lo, hi));
            if c + 1 < w.len() {
                push(&mut labs, &mut band, Lab::Blank, i, usize::MAX, (lo, hi));
            }
        }
    }
    let last_lo = bands[words.len() - 1].0;
    push(&mut labs, &mut band, Lab::Blank, words.len(), usize::MAX, (last_lo, t_n - 1));
    if let Some(b) = band.last_mut() {
        b.1 = t_n - 1;
    }
    if let Some(b) = band.first_mut() {
        b.0 = 0;
    }
    let s_n = labs.len();
    let emit = |s: usize, t: usize| -> f32 {
        match labs[s].0 {
            Lab::Blank => sep.map_or(em.at(t, blank), |k| em.at(t, blank).max(em.at(t, k))),
            Lab::Tok(k) => em.at(t, k),
            Lab::Wild => (0..em.vocab)
                .filter(|k| *k != blank && Some(*k) != sep)
                .map(|k| em.at(t, k))
                .fold(f32::NEG_INFINITY, f32::max),
        }
    };
    // scores per state over its band; backpointers as step sizes 0/1/2
    let ninf = f32::NEG_INFINITY;
    let mut score: Vec<Vec<f32>> = band.iter().map(|(lo, hi)| vec![ninf; hi.saturating_sub(*lo) + 1]).collect();
    let mut back: Vec<Vec<u8>> = band.iter().map(|(lo, hi)| vec![0u8; hi.saturating_sub(*lo) + 1]).collect();
    let get = |score: &Vec<Vec<f32>>, s: usize, t: usize| -> f32 {
        let (lo, hi) = band[s];
        if t < lo || t > hi { ninf } else { score[s][t - lo] }
    };
    for t in 0..t_n {
        for s in 0..s_n {
            let (lo, hi) = band[s];
            if t < lo || t > hi {
                continue;
            }
            let e = emit(s, t);
            let (best, step) = if t == 0 {
                (if s <= 1 { 0.0 } else { ninf }, 0u8)
            } else {
                let mut b = (get(&score, s, t - 1), 0u8);
                if s >= 1 {
                    let v = get(&score, s - 1, t - 1);
                    if v > b.0 {
                        b = (v, 1);
                    }
                }
                // skip a blank between two different non-blank labels
                if s >= 2 && labs[s].0 != Lab::Blank && labs[s - 2].0 != labs[s].0 {
                    let v = get(&score, s - 2, t - 1);
                    if v > b.0 {
                        b = (v, 2);
                    }
                }
                b
            };
            if best > ninf {
                score[s][t - lo] = best + e;
                back[s][t - lo] = step;
            }
        }
    }
    let end_a = get(&score, s_n - 1, t_n - 1);
    let end_b = get(&score, s_n - 2, t_n - 1);
    let mut s = if end_a >= end_b { s_n - 1 } else { s_n - 2 };
    if get(&score, s, t_n - 1) == ninf {
        return None;
    }
    let mut occ: Vec<Option<(usize, usize)>> = vec![None; s_n];
    let mut t = t_n - 1;
    loop {
        let o = occ[s].get_or_insert((t, t));
        o.0 = t;
        if t == 0 {
            break;
        }
        let step = back[s][t - band[s].0] as usize;
        s -= step;
        t -= 1;
    }
    let spans = labs
        .iter()
        .zip(&occ)
        .filter(|((l, _, _), _)| *l != Lab::Blank)
        .filter_map(|((_, w, c), o)| o.map(|(a, b)| (*w, *c, a, b)))
        .collect();
    Some(Path { spans })
}

/// Vowel-group syllable index of each character of a word.
#[must_use]
pub fn syllables(word: &str) -> Vec<u32> {
    let v = |c: char| matches!(c.to_ascii_lowercase(), 'a' | 'e' | 'i' | 'o' | 'u' | 'y');
    let cs: Vec<char> = word.chars().collect();
    let mut out = vec![0u32; cs.len()];
    let mut groups = 0u32;
    let mut i = 0;
    let mut starts = Vec::new();
    while i < cs.len() {
        if v(cs[i]) {
            starts.push(i);
            while i < cs.len() && v(cs[i]) {
                i += 1;
            }
            groups += 1;
        } else {
            i += 1;
        }
    }
    // a silent final `e` does not make a syllable (`make`)
    if groups > 1 && cs.last().is_some_and(|c| c.eq_ignore_ascii_case(&'e')) && starts.last() == Some(&(cs.len() - 1)) {
        starts.pop();
    }
    // syllable k begins at the consonant before its vowel group (k ≥ 1)
    let bounds: Vec<usize> =
        starts.iter().enumerate().map(|(k, s)| if k == 0 { 0 } else { s.saturating_sub(1) }).collect();
    for (i, o) in out.iter_mut().enumerate() {
        *o = bounds.iter().filter(|b| **b <= i).count().saturating_sub(1) as u32;
    }
    out
}

/// Align `words` (ASR times) to the emissions: new word times and character units.
#[must_use]
pub fn align(em: &Emissions, words: &[Word], vocab: &HashMap<char, usize>) -> (Vec<Word>, Vec<Unit>, bool) {
    let blank = vocab.get(&'\u{0}').copied().unwrap_or(0);
    let sep = vocab.get(&'|').copied();
    let labels: Vec<Vec<usize>> =
        words.iter().map(|w| w.text.chars().filter_map(|c| label(c, vocab)).collect()).collect();
    let fr = |s: f64| ((s / 0.02).round().max(0.0) as usize).min(em.frames.saturating_sub(1));
    let mut path = None;
    for widen in [1.0, 3.0] {
        let bands: Vec<(usize, usize)> =
            words.iter().map(|w| (fr(w.start - BAND_S * widen), fr(w.end + BAND_S * widen))).collect();
        path = force(em, &labels, &bands, blank, sep);
        if path.is_some() {
            break;
        }
    }
    if path.is_none() {
        let all = vec![(0, em.frames.saturating_sub(1)); words.len()];
        path = force(em, &labels, &all, blank, sep);
    }
    let Some(path) = path else { return (words.to_vec(), Vec::new(), false) };
    let mut out = words.to_vec();
    let mut units = Vec::new();
    let sec = |f: usize| (f as f64 * 0.02 - CTC_LAG_S).max(0.0);
    for (wi, w) in out.iter_mut().enumerate() {
        let sp: Vec<&(usize, usize, usize, usize)> = path.spans.iter().filter(|s| s.0 == wi).collect();
        if let (Some(a), Some(b)) = (sp.iter().map(|s| s.2).min(), sp.iter().map(|s| s.3).max()) {
            w.start = sec(a);
            w.end = sec(b + 1);
        }
        let syl = syllables(&w.text);
        let alignable: Vec<(usize, char)> =
            w.text.chars().enumerate().filter(|(_, c)| label(*c, vocab).is_some()).collect();
        for s in sp.iter().filter(|s| s.1 < usize::MAX - 2) {
            if let Some((ci, ch)) = alignable.get(s.1) {
                units.push(Unit {
                    word: w.idx,
                    unit: ch.to_string(),
                    start: sec(s.2),
                    end: sec(s.3 + 1),
                    syllable: syl.get(*ci).copied().unwrap_or(0),
                });
            }
        }
    }
    // words must not overlap after alignment
    for i in 1..out.len() {
        if out[i].start < out[i - 1].end {
            let mid = 0.5 * (out[i].start + out[i - 1].end);
            out[i - 1].end = mid;
            out[i].start = mid;
        }
    }
    (out, units, true)
}

/// The CTC vocabulary: character → label (`<pad>` as `\0`, the blank).
pub fn load_vocab(path: &std::path::Path) -> Result<HashMap<char, usize>, IndexError> {
    let src = std::fs::read_to_string(path).map_err(|e| IndexError::Inference(e.to_string()))?;
    let m: HashMap<String, usize> = serde_json::from_str(&src).map_err(inf)?;
    Ok(m.into_iter()
        .filter_map(|(k, v)| match k.as_str() {
            "<pad>" => Some(('\u{0}', v)),
            k if k.chars().count() == 1 => k.chars().next().map(|c| (c, v)),
            _ => None,
        })
        .collect())
}

#[derive(Debug)]
pub struct Align {
    pub models: ModelStore,
}

#[async_trait]
impl IndexStage for Align {
    fn id(&self) -> StageId {
        StageId::Align
    }

    fn models(&self) -> &[&'static str] {
        if super::asr::AsrBackend::from_env() == super::asr::AsrBackend::Local { MODELS } else { &[] }
    }

    fn is_done(&self, ctx: &StageContext) -> bool {
        Store::open(&ctx.index_dir).is_ok_and(|s| s.is_done(StageId::Align))
    }

    async fn run(&self, ctx: &StageContext, progress: &dyn ProgressSink) -> Result<(), IndexError> {
        let mut st = store(ctx)?;
        let words = st.words()?;
        let lang = st.meta("language")?.unwrap_or_default();
        if st.meta("asr_backend")?.is_some_and(|b| b.starts_with("groq")) {
            // Groq's Whisper timed every word itself: those times stand, nothing runs here
            return st.commit_stage(StageId::Align, |tx| {
                Store::put_units(tx, &[])?;
                Store::set_meta(tx, "align_source", if words.is_empty() { "none" } else { "groq" })
            });
        }
        if words.is_empty() || lang != "en" {
            // nothing to align, or a language the character model does not cover: ASR times
            return st.commit_stage(StageId::Align, |tx| {
                Store::put_units(tx, &[])?;
                Store::set_meta(tx, "align_source", if words.is_empty() { "none" } else { "asr" })
            });
        }
        fetch(&self.models, MODELS, StageId::Align, progress)?;
        let audio = audio16(&st)?;
        let (mut s, _) = onnx::session(&self.models.path(MODELS[0]).map_err(super::model_err)?, Ep::Gpu)?;
        let vocab = load_vocab(&self.models.path(MODELS[1]).map_err(super::model_err)?)?;
        let em = emissions(&mut s, &audio, progress)?;
        drop(s);
        check(progress)?;
        let (aligned, units, ok) = align(&em, &words, &vocab);
        progress.progress(StageId::Align, 95.0);
        st.commit_stage(StageId::Align, |tx| {
            Store::put_words(tx, &aligned)?;
            Store::put_units(tx, &units)?;
            Store::set_meta(tx, "align_source", if ok { "wav2vec2" } else { "asr" })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn syllables_of_common_words() {
        assert_eq!(*syllables("attention").iter().max().unwrap(), 2);
        assert_eq!(*syllables("make").iter().max().unwrap(), 0);
        assert_eq!(*syllables("problem").iter().max().unwrap(), 1);
    }

    /// A synthetic emission where "AB" sits at frames 10–14 and "C" at 30–33: the forced path
    /// must find exactly those frames, inside generous bands.
    #[test]
    fn viterbi_recovers_known_frames() {
        let vocab = 6; // 0 blank, 1 sep, 2 A, 3 B, 4 C
        let frames = 50;
        let mut lp = vec![(0.02f32).ln(); frames * vocab];
        let set = |lp: &mut Vec<f32>, t: usize, k: usize| {
            for j in 0..vocab {
                lp[t * vocab + j] = if j == k { (0.9f32).ln() } else { (0.02f32).ln() };
            }
        };
        for t in 0..frames {
            set(&mut lp, t, 0);
        }
        for t in 10..12 {
            set(&mut lp, t, 2);
        }
        for t in 12..15 {
            set(&mut lp, t, 3);
        }
        set(&mut lp, 20, 1);
        for t in 30..34 {
            set(&mut lp, t, 4);
        }
        let em = Emissions { frames, vocab, lp };
        let p = force(&em, &[vec![2, 3], vec![4]], &[(0, 30), (15, 49)], 0, Some(1)).unwrap();
        let w0: Vec<_> = p.spans.iter().filter(|s| s.0 == 0).collect();
        let w1: Vec<_> = p.spans.iter().filter(|s| s.0 == 1).collect();
        assert_eq!((w0.iter().map(|s| s.2).min(), w0.iter().map(|s| s.3).max()), (Some(10), Some(14)), "{p:?}");
        assert_eq!((w1.iter().map(|s| s.2).min(), w1.iter().map(|s| s.3).max()), (Some(30), Some(33)), "{p:?}");
    }
}
