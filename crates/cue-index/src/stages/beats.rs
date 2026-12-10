//! Stage 8 (02 §3–§6): beat records, editability with its reasons, and stable free zones.
//!
//! **Segmentation (02 §3).** The transcript splits at sentence and clause punctuation, at
//! pauses over 180 ms, and at a pitch reset across a short gap. Spans under 1.2 s merge into
//! the neighbour across the shorter pause; spans over 3.0 s split at their strongest internal
//! pause (never leaving a piece under 1.2 s when another split exists). Boundaries snap to the
//! word gap with 25 ms of padding. Ids run `b01…`; on a re-cut a beat keeps the id of the old
//! beat that holds ≥ 60 % of its words, and new beats take the previous id plus a letter
//! (`b07a`). Without speech, beats come from shots split at spectral-flux onsets.
//!
//! **Free zones (02 §6).** Per sampled frame, occupancy = the silhouette anchor ∪ hands (+8 % of the frame
//! height) ∪ face safe box (face +25 %) ∪ the reels UI safe area (top 12 %, bottom 20 %, right
//! 12 %) on a 32 × 56 grid; the free cells common to every sampled frame of the beat are the
//! stable ones, and up to three largest empty rectangles are reported with the contrast
//! available for light and for dark text.

use std::collections::{BTreeMap, HashMap};

use async_trait::async_trait;
use cue_contracts::ids::{Anchor, BeatId, WordId};
use cue_contracts::index::{
    BeatRecord, BeatsHeader, Breath as BreathRec, Busy, Energy, EyesRec, EyesSource, Framing, FreeZone, Headroom,
    Level, Peak, SecSpan, StageId, SubjectRec, TrackSample, Transient, WordRec,
};
use cue_contracts::media::CpuFrame;
use cue_contracts::traits::{IndexError, IndexStage, ProgressSink, StageContext};
use cue_media::ff;

use super::person::ANCHORS;
use super::probe::PROXY;
use super::shots::{frame_count, proxy_info};
use super::{check, store};
use crate::store::{Breath, MotionFrame, ProsodyFrame, Shot, Store, Unit, Word, ZoneRow};
use crate::vision;

pub const MIN_BEAT: f64 = 1.2;
pub const MAX_BEAT: f64 = 3.0;
const PAD: f64 = 0.025;
const GRID_SHORT: usize = 32;
const GRID_LONG: usize = 56;

/// A beat before its record is built.
#[derive(Debug, Clone, PartialEq)]
pub struct Seg {
    pub id: BeatId,
    pub start: f64,
    pub end: f64,
    /// Word index range (empty without speech).
    pub words: std::ops::Range<usize>,
}

fn st_of(f0: f32, median: f32) -> f32 {
    12.0 * (f0 / median).log2()
}

fn median(mut v: Vec<f32>) -> Option<f32> {
    if v.is_empty() {
        return None;
    }
    v.sort_by(f32::total_cmp);
    Some(v[v.len() / 2])
}

/// Mean voiced f0 over `[a, b)` seconds.
fn f0_over(pros: &[ProsodyFrame], a: f64, b: f64) -> Option<f32> {
    let (i0, i1) = (((a * 100.0).floor().max(0.0)) as usize, ((b * 100.0).ceil().max(0.0)) as usize);
    let v: Vec<f32> = pros.get(i0..i1.min(pros.len()))?.iter().filter(|f| f.voiced).map(|f| f.f0).collect();
    (!v.is_empty()).then(|| v.iter().sum::<f32>() / v.len() as f32)
}

fn db(x: f32) -> f32 {
    20.0 * x.max(1e-9).log10()
}

/// Spans of word indices, cut at clause cues.
fn clauses(words: &[Word], pros: &[ProsodyFrame]) -> Vec<std::ops::Range<usize>> {
    let voiced: Vec<f32> = pros.iter().filter(|f| f.voiced).map(|f| f.f0).collect();
    let med = median(voiced).unwrap_or(150.0);
    let mut spans = Vec::new();
    let mut s = 0;
    for i in 0..words.len() {
        let last = i + 1 == words.len();
        let cut = last || {
            let w = &words[i];
            let gap = words[i + 1].start - w.end;
            let punct = w.punct.contains(['.', '?', '!', ',', ';', ':']);
            let reset = gap > 0.08 && {
                let a = f0_over(pros, w.end - 0.12, w.end);
                let b = f0_over(pros, words[i + 1].start, words[i + 1].start + 0.12);
                matches!((a, b), (Some(a), Some(b)) if st_of(b, med) - st_of(a, med) >= 3.0)
            };
            punct || gap > 0.18 || reset
        };
        if cut {
            spans.push(s..i + 1);
            s = i + 1;
        }
    }
    spans
}

fn span_dur(words: &[Word], r: &std::ops::Range<usize>) -> f64 {
    words[r.end - 1].end - words[r.start].start
}

/// Merge short spans and split long ones (02 §3 step 2).
fn shape(words: &[Word], mut spans: Vec<std::ops::Range<usize>>) -> Vec<std::ops::Range<usize>> {
    // merge: the shortest span under MIN joins the neighbour across the shorter pause
    loop {
        if spans.len() < 2 {
            break;
        }
        let Some((k, _)) = spans
            .iter()
            .enumerate()
            .filter(|(_, r)| span_dur(words, r) < MIN_BEAT)
            .min_by(|a, b| span_dur(words, a.1).total_cmp(&span_dur(words, b.1)))
        else {
            break;
        };
        let gap_l = (k > 0).then(|| words[spans[k].start].start - words[spans[k - 1].end - 1].end);
        let gap_r = (k + 1 < spans.len()).then(|| words[spans[k + 1].start].start - words[spans[k].end - 1].end);
        let left = match (gap_l, gap_r) {
            (Some(l), Some(r)) => l <= r,
            (Some(_), None) => true,
            _ => false,
        };
        if left {
            let r = spans.remove(k);
            spans[k - 1].end = r.end;
        } else {
            let r = spans.remove(k + 1);
            spans[k].end = r.end;
        }
    }
    // split: long spans at their strongest internal pause
    let mut out = Vec::new();
    let mut stack: Vec<std::ops::Range<usize>> = spans.into_iter().rev().collect();
    while let Some(r) = stack.pop() {
        if span_dur(words, &r) <= MAX_BEAT || r.len() < 2 {
            out.push(r);
            continue;
        }
        let mid = 0.5 * (words[r.start].start + words[r.end - 1].end);
        let cands: Vec<(usize, f64, bool)> = (r.start + 1..r.end)
            .map(|j| {
                let gap = words[j].start - words[j - 1].end;
                let ok = span_dur(words, &(r.start..j)) >= MIN_BEAT && span_dur(words, &(j..r.end)) >= MIN_BEAT;
                (j, gap, ok)
            })
            .collect();
        let pick = cands
            .iter()
            .filter(|c| c.2)
            .max_by(|a, b| {
                a.1.total_cmp(&b.1).then_with(|| {
                    // equal pauses: the one nearer the middle
                    (words[b.0].start - mid).abs().total_cmp(&(words[a.0].start - mid).abs())
                })
            })
            .or_else(|| {
                cands.iter().min_by(|a, b| (words[a.0].start - mid).abs().total_cmp(&(words[b.0].start - mid).abs()))
            })
            .map(|c| c.0);
        match pick {
            Some(j) => {
                stack.push(j..r.end);
                stack.push(r.start..j);
            }
            None => out.push(r),
        }
    }
    out
}

/// Beats without speech: shots split at spectral-flux onsets into 1.2–3.0 s pieces.
fn silent_spans(shots: &[Shot], pros: &[ProsodyFrame], dur: f64) -> Vec<(f64, f64)> {
    let mut out = Vec::new();
    let shots: Vec<(f64, f64)> =
        if shots.is_empty() { vec![(0.0, dur)] } else { shots.iter().map(|s| (s.start, s.end)).collect() };
    for (a, b) in shots {
        let mut stack = vec![(a, b)];
        while let Some((s, e)) = stack.pop() {
            if e - s <= MAX_BEAT {
                out.push((s, e));
                continue;
            }
            // the strongest onset with ≥ MIN on both sides
            let lo = ((s + MIN_BEAT) * 100.0) as usize;
            let hi = ((e - MIN_BEAT) * 100.0) as usize;
            let best = (lo..hi.min(pros.len()))
                .max_by(|x, y| pros[*x].flux.total_cmp(&pros[*y].flux))
                .map_or(0.5 * (s + e), |k| k as f64 / 100.0);
            stack.push((best, e));
            stack.push((s, best));
        }
    }
    out.sort_by(|x, y| x.0.total_cmp(&y.0));
    // merge pieces under MIN into the previous one
    let mut merged: Vec<(f64, f64)> = Vec::new();
    for p in out {
        match merged.last_mut() {
            Some(l) if p.1 - p.0 < MIN_BEAT || l.1 - l.0 < MIN_BEAT => l.1 = p.1,
            _ => merged.push(p),
        }
    }
    merged
}

/// Next free id after `prev` (`b07` → `b07a` → `b07b` … → `b07az`).
fn suffixed(prev: Option<&BeatId>, used: &std::collections::BTreeSet<String>) -> Result<BeatId, IndexError> {
    let base = prev
        .map_or_else(|| "b00".to_owned(), |p| p.as_str().trim_end_matches(|c: char| c.is_ascii_lowercase()).to_owned());
    let b = base.as_str();
    ('a'..='z')
        .flat_map(|a| std::iter::once(format!("{b}{a}")).chain(('a'..='z').map(move |c| format!("{b}{a}{c}"))))
        .find(|s| !used.contains(s))
        .ok_or_else(|| IndexError::Storage(format!("no free beat id after {base}")))
        .and_then(|s| BeatId::parse(&s).map_err(|e| IndexError::Storage(e.to_string())))
}

/// The beat segmentation of the store's words (or shots without speech), with ids stable
/// against the beats already stored.
pub fn segment(st: &Store) -> Result<Vec<Seg>, IndexError> {
    let words = st.words()?;
    let pros = st.prosody()?;
    let dur: f64 = st.meta("audio_seconds")?.and_then(|s| s.parse().ok()).unwrap_or(0.0);
    let prev = st.beats()?;
    if words.is_empty() {
        let shots = st.shots()?;
        let spans = silent_spans(&shots, &pros, dur);
        return Ok(spans
            .iter()
            .enumerate()
            .filter_map(|(k, (a, b))| {
                BeatId::parse(&format!("b{:02}", k + 1)).ok().map(|id| Seg { id, start: *a, end: *b, words: 0..0 })
            })
            .collect());
    }
    let spans = shape(&words, clauses(&words, &pros));
    // times: snap to the word gap with padding, never overlapping
    let mut segs: Vec<(f64, f64, std::ops::Range<usize>)> =
        spans.iter().map(|r| ((words[r.start].start - PAD).max(0.0), words[r.end - 1].end + PAD, r.clone())).collect();
    for k in 1..segs.len() {
        if segs[k].0 < segs[k - 1].1 {
            let m = 0.5 * (words[segs[k].2.start].start + words[segs[k - 1].2.end - 1].end);
            segs[k - 1].1 = m;
            segs[k].0 = m;
        }
    }
    // ids: fresh, or inherited by word survival
    let fresh = prev.is_empty();
    let key = |w: &Word| (w.text.to_lowercase(), (w.start * 10.0).round() as i64);
    let old_words: Vec<(BeatId, Vec<(String, i64)>)> = prev
        .iter()
        .map(|b| {
            (
                b.beat.clone(),
                b.words.iter().map(|w| (w.text.to_lowercase(), (w.t.start * 10.0).round() as i64)).collect(),
            )
        })
        .collect();
    let mut used = std::collections::BTreeSet::new();
    let mut ids: Vec<Option<BeatId>> = vec![None; segs.len()];
    if !fresh {
        for (k, s) in segs.iter().enumerate() {
            let mine: Vec<(String, i64)> = words[s.2.clone()].iter().map(key).collect();
            let best = old_words
                .iter()
                .filter(|(id, _)| !used.contains(id.as_str()))
                .map(|(id, ow)| {
                    let shared =
                        ow.iter().filter(|w| mine.iter().any(|m| m.0 == w.0 && (m.1 - w.1).abs() <= 2)).count();
                    (id, shared as f64 / ow.len().max(1) as f64)
                })
                .max_by(|a, b| a.1.total_cmp(&b.1));
            if let Some((id, frac)) = best
                && frac >= 0.6
            {
                used.insert(id.as_str().to_owned());
                ids[k] = Some(id.clone());
            }
        }
    }
    let mut out = Vec::with_capacity(segs.len());
    let mut last: Option<BeatId> = None;
    for (k, (a, b, r)) in segs.into_iter().enumerate() {
        let id = match ids[k].take() {
            Some(id) => id,
            None if fresh => {
                BeatId::parse(&format!("b{:02}", k + 1)).map_err(|e| IndexError::Storage(e.to_string()))?
            }
            None => {
                let id = suffixed(last.as_ref(), &used)?;
                used.insert(id.as_str().to_owned());
                id
            }
        };
        last = Some(id.clone());
        out.push(Seg { id, start: a, end: b, words: r });
    }
    Ok(out)
}

/// Per-word stress: `(excursion in semitones, onset of the stressed syllable, energy over the
/// median voiced level in dB)`.
fn stress(words: &[Word], units: &[Unit], pros: &[ProsodyFrame]) -> Vec<Option<(f32, f64, f32)>> {
    let voiced: Vec<f32> = pros.iter().filter(|f| f.voiced).map(|f| f.f0).collect();
    let med = median(voiced).unwrap_or(150.0);
    let med_db = median(pros.iter().filter(|f| f.voiced).map(|f| db(f.rms)).collect()).unwrap_or(-30.0);
    let mut by_word: HashMap<u32, Vec<&Unit>> = HashMap::new();
    for u in units {
        by_word.entry(u.word).or_default().push(u);
    }
    words
        .iter()
        .map(|w| {
            // syllables: (onset, end); a word without units is one syllable
            let mut syl: BTreeMap<u32, (f64, f64)> = BTreeMap::new();
            match by_word.get(&w.idx) {
                Some(us) => {
                    for u in us {
                        let e = syl.entry(u.syllable).or_insert((u.start, u.end));
                        e.0 = e.0.min(u.start);
                        e.1 = e.1.max(u.end);
                    }
                }
                None => {
                    syl.insert(0, (w.start, w.end));
                }
            }
            syl.values()
                .filter_map(|(a, b)| {
                    let f = f0_over(pros, *a, (*b).max(a + 0.03))?;
                    let (i0, i1) = ((a * 100.0) as usize, ((b * 100.0) as usize).max((a * 100.0) as usize + 1));
                    let e = pros.get(i0..i1.min(pros.len()))?.iter().map(|p| db(p.rms)).fold(f32::MIN, f32::max);
                    Some((st_of(f, med), *a, e - med_db))
                })
                .max_by(|x, y| x.0.total_cmp(&y.0))
        })
        .collect()
}

/// The audio transients of a media from its 10 ms prosody frames (v1 §2.5): peaks of the
/// spectral flux (log-magnitude, half-wave rectified) over an adaptive threshold (the local
/// median over ±0.25 s plus 1.5 × the media's flux deviation), local maxima within ±50 ms,
/// 80 ms apart at least, and audible (10 dB over the room). Strength is relative to the
/// media's own 95th-percentile peak. A drop is a strong onset (≥ 0.6) after a held pause
/// (≥ 0.25 s quiet) or after a build (the RMS rising ≥ 4 dB over the preceding 0.6 s).
#[must_use]
pub fn transients(pros: &[ProsodyFrame]) -> Vec<Transient> {
    let n = pros.len();
    if n < 20 {
        return Vec::new();
    }
    let flux: Vec<f32> = pros.iter().map(|p| p.flux).collect();
    let quiet_floor = {
        let mut v: Vec<f32> = pros.iter().map(|p| db(p.rms)).collect();
        v.sort_by(f32::total_cmp);
        v[v.len() / 10]
    };
    let med_all = median(flux.clone()).unwrap_or(0.0);
    let dev = median(flux.iter().map(|f| (f - med_all).abs()).collect()).unwrap_or(0.0).max(1e-4);
    let mut cands: Vec<(usize, f32)> = Vec::new();
    for t in 1..n - 1 {
        let (a, b) = (t.saturating_sub(25), (t + 26).min(n));
        let local = median(flux[a..b].to_vec()).unwrap_or(0.0);
        let thr = local + 1.5 * dev * 1.4826;
        let (w0, w1) = (t.saturating_sub(5), (t + 6).min(n));
        let is_max = flux[w0..w1].iter().all(|f| *f <= flux[t]);
        if flux[t] > thr && is_max && db(pros[t].rms.max(pros[(t + 2).min(n - 1)].rms)) > quiet_floor + 10.0 {
            // within 80 ms of the last one: the stronger of the two stands
            match cands.last_mut() {
                Some(last) if t - last.0 < 8 => {
                    if flux[t] > flux[last.0] {
                        *last = (t, flux[t] - local);
                    }
                }
                _ => cands.push((t, flux[t] - local)),
            }
        }
    }
    let mut peaks: Vec<f32> = cands.iter().map(|c| c.1).collect();
    peaks.sort_by(f32::total_cmp);
    let p95 = peaks.get((peaks.len() * 95 / 100).min(peaks.len().saturating_sub(1))).copied().unwrap_or(1.0).max(1e-4);
    cands
        .into_iter()
        .map(|(t, v)| {
            let strength = f64::from((v / p95).clamp(0.0, 1.0));
            let quiet_before = (t.saturating_sub(25)..t).all(|i| db(pros[i].rms) < quiet_floor + 8.0) && t >= 25;
            let build = t >= 60 && {
                let e0 = (t - 60..t - 40).map(|i| db(pros[i].rms)).sum::<f32>() / 20.0;
                let e1 = (t - 20..t).map(|i| db(pros[i].rms)).sum::<f32>() / 20.0;
                e1 - e0 >= 4.0
            };
            Transient { at: t as f64 / 100.0, strength, drop: strength >= 0.6 && (quiet_before || build) }
        })
        .collect()
}

/// The transients of `[a, b)`: the strongest six, in time order.
#[must_use]
pub fn hits_in(all: &[Transient], a: f64, b: f64) -> Vec<Transient> {
    let mut v: Vec<Transient> = all.iter().filter(|h| h.at >= a && h.at < b).cloned().collect();
    v.sort_by(|x, y| y.strength.total_cmp(&x.strength));
    v.truncate(6);
    v.sort_by(|x, y| x.at.total_cmp(&y.at));
    v
}

/// The energy shape of `[a, b)` from the 10 ms RMS.
fn energy(pros: &[ProsodyFrame], a: f64, b: f64) -> Energy {
    let (i0, i1) = ((a * 100.0) as usize, ((b * 100.0) as usize).min(pros.len()));
    if i1 <= i0 + 6 {
        return Energy::Flat;
    }
    let e: Vec<f32> = pros[i0..i1].iter().map(|p| db(p.rms)).collect();
    let n = e.len();
    let third = |k: usize| {
        let s = &e[k * n / 3..(k + 1) * n / 3];
        // the loud part of a third (speech has gaps): its 75th percentile
        let mut v = s.to_vec();
        v.sort_by(f32::total_cmp);
        v[(v.len() * 3 / 4).min(v.len() - 1)]
    };
    let (e1, e2, e3) = (third(0), third(1), third(2));
    let (pk, pv) = e.iter().enumerate().fold((0, f32::MIN), |b, (i, v)| if *v > b.1 { (i, *v) } else { b });
    let at = pk * 3 / n;
    let range = e1.max(e2).max(e3) - e1.min(e2).min(e3);
    if range < 3.0 && pv - e1.max(e3) < 4.0 {
        return Energy::Flat;
    }
    match at {
        1 if pv - e1 >= 4.0 && pv - e3 >= 4.0 => Energy::Hit,
        2 if e3 >= e1 + 3.0 => Energy::RiseHit,
        0 if e3 <= e1 - 3.0 => Energy::HitRelease,
        _ if e3 >= e1 + 3.0 => Energy::Rise,
        _ if e3 <= e1 - 3.0 => Energy::Release,
        _ if pv - e1.max(e3) >= 4.0 => Energy::Hit,
        _ => Energy::Flat,
    }
}

/// Largest all-true rectangle `(x, y, w, h)` in a `gw × gh` grid (histogram method).
#[must_use]
pub fn largest_rect(free: &[bool], gw: usize, gh: usize) -> Option<(usize, usize, usize, usize)> {
    let mut heights = vec![0usize; gw];
    let mut best: Option<(usize, usize, usize, usize)> = None;
    let area = |r: &(usize, usize, usize, usize)| r.2 * r.3;
    for y in 0..gh {
        for x in 0..gw {
            heights[x] = if free[y * gw + x] { heights[x] + 1 } else { 0 };
        }
        let mut stack: Vec<usize> = Vec::new();
        for x in 0..=gw {
            let h = if x < gw { heights[x] } else { 0 };
            while let Some(&top) = stack.last() {
                if heights[top] <= h {
                    break;
                }
                stack.pop();
                let left = stack.last().map_or(0, |l| l + 1);
                let r = (left, y + 1 - heights[top], x - left, heights[top]);
                if best.is_none_or(|b| area(&r) > area(&b)) {
                    best = Some(r);
                }
            }
            stack.push(x);
        }
    }
    best.filter(|b| area(b) > 0)
}

/// A zone's name from its position.
fn zone_name(r: [f64; 4]) -> String {
    let (cx, cy) = (r[0] + r[2] / 2.0, r[1] + r[3] / 2.0);
    let v = if cy < 0.36 {
        "top"
    } else if cy > 0.64 {
        "lower"
    } else {
        ""
    };
    let h = if r[2] > 0.6 {
        ""
    } else if cx < 0.4 {
        "left"
    } else if cx > 0.6 {
        "right"
    } else {
        "center"
    };
    match (v, h) {
        ("lower", "") => "lower-third".into(),
        ("", "") => "middle".into(),
        ("", h) => h.into(),
        (v, "") => v.into(),
        (v, h) => format!("{v}-{h}"),
    }
}

/// WCAG relative luminance of an sRGB value (0–1).
fn lin(c: f32) -> f32 {
    if c <= 0.04045 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) }
}

fn level(v: f64, lo: f64, hi: f64) -> Level {
    if v < lo {
        Level::Low
    } else if v < hi {
        Level::Medium
    } else {
        Level::High
    }
}

fn framing(face_h: f64) -> Framing {
    if face_h >= 0.45 {
        Framing::ECU
    } else if face_h >= 0.28 {
        Framing::CU
    } else if face_h >= 0.16 {
        Framing::MCU
    } else if face_h >= 0.08 {
        Framing::MS
    } else {
        Framing::WS
    }
}

/// The free zones of frames `f0..=f1` (02 §6): the grid minus the platform UI bands, the body
/// (the silhouette and depth-body anchors, never the lazily computed matte, so a beat record
/// never depends on which mattes exist), the hands and the face with air, the source's own text (`source.text.*`,
/// v1 §2.5) and its letterbox bars; then the three largest rectangles, each with the contrast
/// of `still` under it. Also returns the hand boxes seen (for the gesture check).
#[must_use]
#[allow(clippy::too_many_lines)]
pub fn free_zones(
    tracks: &BTreeMap<String, Vec<Option<TrackSample>>>,
    content: [f64; 4],
    f0: usize,
    f1: usize,
    pw: usize,
    ph: usize,
    still: &CpuFrame,
) -> (Vec<FreeZone>, Vec<[f32; 4]>) {
    let (gw, gh) = if ph >= pw { (GRID_SHORT, GRID_LONG) } else { (GRID_LONG, GRID_SHORT) };
    let sample: Vec<usize> = (f0..=f1).collect();
    let mut free = vec![true; gw * gh];
    let ui = |x: usize, y: usize| {
        let (fx, fy) = ((x as f64 + 0.5) / gw as f64, (y as f64 + 0.5) / gh as f64);
        fy < 0.12 || fy > 0.80 || fx > 0.88
    };
    // outside the picture: the letterbox bars
    let bar = |x: usize, y: usize| {
        let (fx, fy) = ((x as f64 + 0.5) / gw as f64, (y as f64 + 0.5) / gh as f64);
        fx < content[0] || fy < content[1] || fx > content[0] + content[2] || fy > content[1] + content[3]
    };
    for y in 0..gh {
        for x in 0..gw {
            if ui(x, y) || bar(x, y) {
                free[y * gw + x] = false;
            }
        }
    }
    let mark = |free: &mut Vec<bool>, r: [f32; 4], grow_x: f64, grow_y: f64| {
        let x0 = f64::from(r[0]) - grow_x;
        let y0 = f64::from(r[1]) - grow_y;
        let x1 = f64::from(r[0] + r[2]) + grow_x;
        let y1 = f64::from(r[1] + r[3]) + grow_y;
        for y in 0..gh {
            for x in 0..gw {
                let (cx0, cy0) = (x as f64 / gw as f64, y as f64 / gh as f64);
                let (cx1, cy1) = ((x + 1) as f64 / gw as f64, (y + 1) as f64 / gh as f64);
                if cx1 > x0 && cx0 < x1 && cy1 > y0 && cy0 < y1 {
                    free[y * gw + x] = false;
                }
            }
        }
    };
    let get = |a: &str, f: usize| tracks.get(a).and_then(|v| v.get(f)).and_then(Option::as_ref).filter(|s| s.conf >= 0.5);
    let text: Vec<&String> = tracks.keys().filter(|a| a.starts_with("source.text.")).collect();
    let mut hand_boxes: Vec<[f32; 4]> = Vec::new();
    if ph > pw {
        mark(&mut free, [0.29, 0.40, 0.43, 0.40], 0.02, 0.02);
    }
    for f in &sample {
        for name in ["subject.head", "subject.body", "subject.chest", "subject.torso", "prop.mic", "prop.microphone"] {
            if let Some(s) = get(name, *f) {
                mark(&mut free, s.rect, 0.018, 0.012);
            }
        }
        let bands = (1..=super::person::BODY_BANDS).map(|k| format!("subject.body.b{k}"));
        for body in std::iter::once("subject.silhouette".to_owned()).chain(bands) {
            if let Some(s) = get(&body, *f) {
                mark(&mut free, s.rect, 0.0, 0.0);
            }
        }
        for hand in ["subject.hand.l", "subject.hand.r"] {
            if let Some(s) = get(hand, *f) {
                mark(&mut free, s.rect, 0.08 * ph as f64 / pw as f64, 0.08);
                hand_boxes.push(s.rect);
            }
        }
        if let Some(s) = get("subject.face", *f) {
            mark(&mut free, s.rect, f64::from(s.rect[2]) * 0.125, f64::from(s.rect[3]) * 0.125);
        }
        // burned-in text, with a margin of a third of its height
        for a in &text {
            if let Some(Some(s)) = tracks.get(*a).and_then(|v| v.get(*f)) {
                let m = f64::from(s.rect[3]) / 3.0;
                mark(&mut free, s.rect, m * ph as f64 / pw as f64, m);
            }
        }
    }
    let mut zones = Vec::new();
    let mut grid = free.clone();
    for _ in 0..3 {
        let Some((x, y, w, h)) = largest_rect(&grid, gw, gh) else { break };
        let area = (w * h) as f64 / (gw * gh) as f64 * 100.0;
        if area < 2.0 {
            break;
        }
        for yy in y..y + h {
            for xx in x..x + w {
                grid[yy * gw + xx] = false;
            }
        }
        let rect = [x as f64 / gw as f64, y as f64 / gh as f64, w as f64 / gw as f64, h as f64 / gh as f64];
        let (sw, sh) = (still.desc.w as usize, still.desc.h as usize);
        let (px0, py0) = ((rect[0] * sw as f64) as usize, (rect[1] * sh as f64) as usize);
        let (px1, py1) = (((rect[0] + rect[2]) * sw as f64) as usize, ((rect[1] + rect[3]) * sh as f64) as usize);
        let (mut lum, mut n) = (0.0f64, 0usize);
        for py in (py0..py1.min(sh)).step_by(2) {
            for px in (px0..px1.min(sw)).step_by(2) {
                let [r, g, bl] = vision::rgb_at(still, px, py);
                lum += f64::from(0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(bl));
                n += 1;
            }
        }
        let y_bg = if n > 0 { lum / n as f64 } else { 0.5 };
        zones.push(FreeZone {
            name: zone_name(rect),
            area_pct: area,
            rect,
            contrast_light: 1.05 / (y_bg + 0.05),
            contrast_dark: (y_bg + 0.05) / 0.05,
        });
    }
    (zones, hand_boxes)
}

/// Every track of a media by frame, keyed by anchor.
pub type TrackMap = BTreeMap<String, Vec<Option<TrackSample>>>;

/// Every track of a media by frame, as stage 8 reads them: the stage-6 anchors, the source's
/// text and the `prop.*` tracks; and its content box.
///
/// # Errors
/// The store does not read.
pub fn all_tracks(
    st: &Store,
    frames: usize,
) -> Result<(TrackMap, [f64; 4]), IndexError> {
    let mut tracks = BTreeMap::new();
    let extra = st.anchors()?.into_iter().filter(|a| a.starts_with("prop.") || a.starts_with("source.text."));
    for a in ANCHORS.iter().map(|a| (*a).to_owned()).chain(extra) {
        let m = track_map(st, &a, frames)?;
        tracks.insert(a, m);
    }
    let content = st.meta_json("content_box")?.unwrap_or([0.0, 0.0, 1.0, 1.0]);
    Ok((tracks, content))
}

/// Track samples of an anchor by frame.
fn track_map(st: &Store, anchor: &str, n: usize) -> Result<Vec<Option<TrackSample>>, IndexError> {
    let mut v = vec![None; n];
    for s in st.track(anchor, 0, n as u32)? {
        if let Some(slot) = v.get_mut(s.frame as usize) {
            *slot = Some(s);
        }
    }
    Ok(v)
}

#[derive(Debug, Default)]
pub struct BeatBuild;

/// Everything stage 8 reads.
struct Inputs {
    words: Vec<Word>,
    units: Vec<Unit>,
    pros: Vec<ProsodyFrame>,
    breaths: Vec<Breath>,
    shots: Vec<Shot>,
    motion: Vec<MotionFrame>,
    eyes: HashMap<String, (String, String)>,
    /// Stage-6 anchors plus the eyes layer's `prop.*` tracks.
    tracks: BTreeMap<String, Vec<Option<TrackSample>>>,
    /// The picture inside the letterbox bars (stage 6).
    content: [f64; 4],
    fps: f64,
    frames: usize,
    pw: usize,
    ph: usize,
    duration: f64,
    language: String,
}

impl BeatBuild {
    #[allow(clippy::too_many_lines)]
    fn build(
        st: &Store,
        inp: &Inputs,
        segs: &[Seg],
        progress: &dyn ProgressSink,
    ) -> Result<(Vec<BeatRecord>, Vec<ZoneRow>), IndexError> {
        let fr = |t: f64| ((t * inp.fps).floor().max(0.0) as usize).min(inp.frames.saturating_sub(1));
        let stress = stress(&inp.words, &inp.units, &inp.pros);
        let all_hits = transients(&inp.pros);
        let mut reader = ff::VideoReader::open(&st.file(PROXY)).map_err(|e| IndexError::Media(e.to_string()))?;
        let mut beats = Vec::with_capacity(segs.len());
        let mut zones_out = Vec::new();
        for (k, sg) in segs.iter().enumerate() {
            let (a, b) = (sg.start, sg.end);
            let (f0, f1) = (fr(a), fr(b).max(fr(a)));
            let mid = 0.5 * (a + b);
            let shot = inp.shots.iter().position(|s| mid >= s.start && mid < s.end).unwrap_or(0);
            // ── words, stress, peak ──
            let ws = &inp.words[sg.words.clone()];
            let mut cands: Vec<(usize, f32, f64, f32)> = ws
                .iter()
                .enumerate()
                .filter_map(|(j, w)| stress[w.idx as usize].map(|(s, at, e)| (j, s, at, e)))
                .filter(|(_, s, _, e)| *s >= 3.0 && *e >= -2.0)
                .collect();
            cands.sort_by(|x, y| y.1.total_cmp(&x.1));
            cands.truncate(((ws.len() as f64 * 0.35).ceil() as usize).max(1));
            let words: Vec<WordRec> = ws
                .iter()
                .enumerate()
                .map(|(j, w)| {
                    let s = cands.iter().find(|c| c.0 == j);
                    let next_gap = inp.words.get(w.idx as usize + 1).map_or(0.0, |n| n.start - w.end);
                    Ok(WordRec {
                        id: WordId::parse(&format!("w{:04}", w.idx)).map_err(|e| IndexError::Storage(e.to_string()))?,
                        text: w.text.clone(),
                        t: SecSpan { start: w.start, end: w.end },
                        stress_st: s.map(|c| f64::from(c.1)),
                        stress_at: s.map(|c| c.2),
                        pause_after: w.punct.contains([',', '.', ';', ':', '?', '!']) || next_gap > 0.18,
                    })
                })
                .collect::<Result<_, IndexError>>()?;
            let peak = cands.first().map(|c| Peak {
                word: words[c.0].id.clone(),
                at: c.2,
                strength: f64::from((c.1 / 12.0 * 0.6 + (c.3 / 10.0).max(0.0) * 0.4).clamp(0.0, 1.0)),
            });
            let prev_end = k.checked_sub(1).map_or(0.0, |p| segs[p].end);
            let pause_before_ms = if k == 0 { 0 } else { ((a - prev_end).max(0.0) * 1000.0).round() as u32 };
            let next_start = segs.get(k + 1).map_or(inp.duration, |n| n.start);
            let gap_after = next_start - b;
            let breath_after =
                inp.breaths.iter().any(|br| br.kind == "breath" && br.start < next_start && br.end > b - 0.05);
            let breath = BreathRec {
                after: breath_after || gap_after >= 0.3,
                dramatic: gap_after >= 0.45 && k + 1 < segs.len(),
            };
            let energy = energy(&inp.pros, a, b);
            // ── subject ──
            let face = &inp.tracks["subject.face"];
            let head = &inp.tracks["subject.head"];
            let seen: Vec<&TrackSample> = face[f0..=f1].iter().flatten().filter(|s| s.conf >= 0.5).collect();
            let subject = if seen.len() * 2 >= (f1 - f0 + 1) {
                let face_h = seen.iter().map(|s| f64::from(s.rect[3])).sum::<f64>() / seen.len() as f64;
                let cx = seen.iter().map(|s| f64::from(s.rect[0] + s.rect[2] / 2.0)).sum::<f64>() / seen.len() as f64;
                let pos = if cx < 0.35 {
                    "left"
                } else if cx < 0.45 {
                    "center-left"
                } else if cx <= 0.55 {
                    "center"
                } else if cx <= 0.65 {
                    "center-right"
                } else {
                    "right"
                };
                let hs: Vec<&TrackSample> = head[f0..=f1].iter().flatten().collect();
                let moving = match (hs.first(), hs.last()) {
                    (Some(s0), Some(s1)) if hs.len() > 1 => {
                        let dt = (f64::from(s1.frame) - f64::from(s0.frame)).max(1.0) / inp.fps;
                        let vx = f64::from((s1.rect[0] + s1.rect[2] / 2.0) - (s0.rect[0] + s0.rect[2] / 2.0)) / dt;
                        let grow = f64::from(s1.rect[3]) / f64::from(s0.rect[3]).max(1e-3);
                        if grow > 1.1 {
                            "lean-in".to_owned()
                        } else if grow < 0.9 {
                            "lean-back".to_owned()
                        } else if vx.abs() < 0.02 {
                            "still".to_owned()
                        } else {
                            format!(
                                "sway-{} {}",
                                if vx < 0.0 { "left" } else { "right" },
                                if vx.abs() < 0.08 { "slow" } else { "fast" }
                            )
                        }
                    }
                    _ => "still".to_owned(),
                };
                Some(SubjectRec { framing: framing(face_h), face_h, pos: pos.into(), moving })
            } else {
                None
            };
            // ── free zones ──
            // the beat's middle frame, for the background contrast under each zone
            let still = reader
                .frame_at(cue_contracts::time::Ticks::from_secs_f64(mid))
                .map_err(|e| IndexError::Media(e.to_string()))?;
            let (zones, hand_boxes) = free_zones(&inp.tracks, inp.content, f0, f1, inp.pw, inp.ph, &still);
            // ── busy, headroom ──
            let sh = inp.shots.get(shot);
            let bg = sh.map_or(0.5, |s| s.bg_busy);
            let mot: Vec<&MotionFrame> =
                inp.motion.get(f0..=f1.min(inp.motion.len().saturating_sub(1))).into_iter().flatten().collect();
            let subj_motion = mot.iter().map(|m| f64::from(m.mag)).sum::<f64>() / mot.len().max(1) as f64;
            let cam = mot.iter().map(|m| f64::from(m.cam_dx.hypot(m.cam_dy))).sum::<f64>() / mot.len().max(1) as f64;
            let best_contrast = zones.iter().map(|z| z.contrast_light.max(z.contrast_dark)).fold(0.0, f64::max);
            let busy = Busy {
                bg: level(bg, 0.35, 0.6),
                motion: level(subj_motion + cam, 0.05, 0.15),
                contrast_at_free: if zones.is_empty() { Level::Low } else { level(best_contrast, 4.5, 7.0) },
            };
            let mut parts: Vec<(f64, String)> = Vec::new();
            match zones.first() {
                Some(z) => {
                    parts.push((0.3 * (z.area_pct / 25.0).min(1.0), format!("clean {} {:.0}%", z.name, z.area_pct)))
                }
                None => parts.push((-0.1, "no stable free zone".into())),
            }
            if cam < 0.03 {
                parts.push((0.15, "static camera".into()));
            } else if cam > 0.12 {
                parts.push((-0.1, "fast camera".into()));
            }
            match subject.as_ref().map(|s| s.framing) {
                Some(Framing::MCU | Framing::CU | Framing::ECU) => parts.push((0.15, "large face".into())),
                Some(Framing::WS) => parts.push((-0.1, "small face".into())),
                _ => {}
            }
            if busy.contrast_at_free == Level::High {
                parts.push((0.1, "high contrast in zone".into()));
            }
            if breath.dramatic {
                parts.push((0.1, "dramatic pause".into()));
            }
            if busy.bg == Level::High {
                parts.push((-0.15, "busy background".into()));
            }
            if subj_motion > 0.15 {
                parts.push((-0.1, "fast subject motion".into()));
            }
            if let Some(z) = zones.first() {
                let crossing = hand_boxes
                    .iter()
                    .filter(|h| {
                        let (hx0, hy0, hx1, hy1) =
                            (f64::from(h[0]), f64::from(h[1]), f64::from(h[0] + h[2]), f64::from(h[1] + h[3]));
                        hx1 > z.rect[0] && hx0 < z.rect[0] + z.rect[2] && hy1 > z.rect[1] && hy0 < z.rect[1] + z.rect[3]
                    })
                    .count();
                if crossing * 5 > (f0..=f1).step_by(3).count() {
                    parts.push((-0.1, format!("hands cross {}", z.name)));
                }
            }
            let value = (0.3 + parts.iter().map(|p| p.0).sum::<f64>()).clamp(0.0, 1.0);
            let mut ranked = parts.clone();
            ranked.sort_by(|x, y| y.0.abs().total_cmp(&x.0.abs()));
            let reasons = ranked.iter().take(3).map(|p| p.1.clone()).collect::<Vec<_>>().join(", ");
            // ── matte stability, anchors, eyes ──
            // mattes are lazy (crate::matte): their stability is known once a beat asks for one
            let matte_unstable: Vec<SecSpan> = Vec::new();
            let mut anchors = Vec::new();
            for (a, tr) in &inp.tracks {
                let total = f1 - f0 + 1;
                let low =
                    (f0..=f1).filter(|f| tr.get(*f).and_then(|s| s.as_ref()).is_none_or(|s| s.conf < 0.5)).count();
                if total > 0
                    && low * 5 <= total
                    && let Ok(an) = Anchor::parse(a)
                {
                    anchors.push(an);
                }
            }
            let eyes = inp.eyes.get(sg.id.as_str()).map(|(src, text)| EyesRec {
                source: match src.as_str() {
                    "provider" => EyesSource::Provider,
                    "local" => EyesSource::Local,
                    _ => EyesSource::Failed,
                },
                text: text.clone(),
            });
            for z in &zones {
                zones_out.push(ZoneRow {
                    beat: sg.id.as_str().to_owned(),
                    name: z.name.clone(),
                    rect: z.rect,
                    area: z.area_pct,
                    contrast_light: z.contrast_light,
                    contrast_dark: z.contrast_dark,
                });
            }
            beats.push(BeatRecord {
                beat: sg.id.clone(),
                t: SecSpan { start: a, end: b },
                shot: format!("s{:02}", shot + 1),
                speaker: None,
                words,
                pause_before_ms,
                peak,
                energy,
                breath,
                subject,
                free: zones,
                busy,
                headroom: Headroom { value, reasons },
                eyes,
                matte_unstable,
                anchors,
                hits: hits_in(&all_hits, a, b),
            });
            progress.progress(StageId::BeatBuild, 10.0 + 85.0 * (k + 1) as f64 / segs.len().max(1) as f64);
            check(progress)?;
        }
        Ok((beats, zones_out))
    }
}

#[async_trait]
impl IndexStage for BeatBuild {
    fn id(&self) -> StageId {
        StageId::BeatBuild
    }

    fn models(&self) -> &[&'static str] {
        &[]
    }

    fn is_done(&self, ctx: &StageContext) -> bool {
        Store::open(&ctx.index_dir).is_ok_and(|s| s.is_done(StageId::BeatBuild))
    }

    async fn run(&self, ctx: &StageContext, progress: &dyn ProgressSink) -> Result<(), IndexError> {
        let mut st = store(ctx)?;
        let (info, fps) = proxy_info(&st)?;
        let frames = frame_count(&info, fps);
        let (tracks, content) = all_tracks(&st, frames)?;
        let inp = Inputs {
            words: st.words()?,
            units: st.units()?,
            pros: st.prosody()?,
            breaths: st.breaths()?,
            shots: st.shots()?,
            motion: st.motion()?,
            eyes: st.eyes()?.into_iter().map(|(b, s, t, _)| (b, (s, t))).collect(),
            tracks,
            content,
            fps: fps.as_f64(),
            frames,
            pw: info.width as usize,
            ph: info.height as usize,
            duration: st.meta("audio_seconds")?.and_then(|s| s.parse().ok()).unwrap_or(info.duration.as_secs_f64()),
            language: st.meta("language")?.unwrap_or_else(|| "en".into()),
        };
        let segs = segment(&st)?;
        progress.progress(StageId::BeatBuild, 10.0);
        let (beats, zones) = Self::build(&st, &inp, &segs, progress)?;
        let mut counts: HashMap<Framing, usize> = HashMap::new();
        for b in &beats {
            if let Some(s) = &b.subject {
                *counts.entry(s.framing).or_default() += 1;
            }
        }
        let header = BeatsHeader {
            duration_s: inp.duration,
            speakers: u32::from(!inp.words.is_empty()),
            music_under_voice: false,
            framing: counts.into_iter().max_by_key(|(f, c)| (*c, *f as u8)).map_or(Framing::MS, |(f, _)| f),
            language: inp.language.clone(),
            beats: beats.len() as u32,
        };
        st.commit_stage(StageId::BeatBuild, |tx| Store::put_beats(tx, &header, &beats, &zones))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn w(idx: u32, text: &str, s: f64, e: f64, punct: &str) -> Word {
        Word { idx, text: text.into(), start: s, end: e, conf: 0.9, punct: punct.into() }
    }

    #[test]
    fn beats_are_one_thought_between_1_2_and_3_seconds() {
        // "so here's the thing. most people never train, they just hope. and hope is not a plan"
        let words = vec![
            w(0, "so", 0.0, 0.2, ""),
            w(1, "here's", 0.25, 0.5, ""),
            w(2, "the", 0.55, 0.65, ""),
            w(3, "thing", 0.7, 1.25, "."),
            w(4, "most", 1.65, 1.95, ""),
            w(5, "people", 2.00, 2.35, ""),
            w(6, "never", 2.40, 2.70, ""),
            w(7, "train", 2.75, 3.15, ","),
            w(8, "they", 3.25, 3.40, ""),
            w(9, "just", 3.45, 3.65, ""),
            w(10, "hope", 3.70, 4.10, "."),
            w(11, "and", 4.65, 4.80, ""),
            w(12, "hope", 4.85, 5.15, ""),
            w(13, "is", 5.20, 5.30, ""),
            w(14, "not", 5.35, 5.60, ""),
            w(15, "a", 5.65, 5.70, ""),
            w(16, "plan", 5.75, 6.25, "."),
        ];
        let spans = shape(&words, clauses(&words, &[]));
        for r in &spans {
            let d = span_dur(&words, r);
            assert!((MIN_BEAT..=MAX_BEAT).contains(&d), "{r:?} is {d:.2}s in {spans:?}");
        }
        assert_eq!(spans.first().map(|r| r.start), Some(0));
        assert_eq!(spans.last().map(|r| r.end), Some(words.len()));
        // the sentence break after "thing" (0.4 s) survives as a beat boundary
        assert!(spans.iter().any(|r| r.start == 4), "{spans:?}");
    }

    #[test]
    fn largest_rectangle_and_names() {
        let (gw, gh) = (6, 5);
        let mut g = vec![false; gw * gh];
        for y in 1..4 {
            for x in 2..6 {
                g[y * gw + x] = true;
            }
        }
        g[0] = true;
        assert_eq!(largest_rect(&g, gw, gh), Some((2, 1, 4, 3)));
        assert_eq!(zone_name([0.6, 0.1, 0.3, 0.2]), "top-right");
        assert_eq!(zone_name([0.05, 0.7, 0.9, 0.15]), "lower-third");
    }

    #[test]
    fn a_clap_after_a_pause_is_a_drop() {
        let quiet = ProsodyFrame { f0: 0.0, rms: 0.0005, flux: 0.01, voiced: false };
        let talk = |k: usize| ProsodyFrame { f0: 120.0, rms: 0.05, flux: 0.02 + 0.005 * (k % 3) as f32, voiced: true };
        let mut p: Vec<ProsodyFrame> = (0..100).map(talk).collect();
        p.extend(std::iter::repeat_n(quiet, 40));
        p.push(ProsodyFrame { f0: 0.0, rms: 0.3, flux: 0.9, voiced: false });
        p.extend((0..60).map(talk));
        let h = transients(&p);
        let clap = h.iter().find(|t| (t.at - 1.40).abs() < 0.015).expect("the clap");
        assert!(clap.drop && clap.strength > 0.9, "{h:?}");
        assert!(h.iter().all(|t| t.at < 1.0 || (t.at - 1.40).abs() < 0.015 || t.at > 1.45), "{h:?}");
        assert_eq!(hits_in(&h, 1.3, 1.5).len(), 1);
    }

    #[test]
    fn energy_shapes() {
        let mk = |db: &[f32]| -> Vec<ProsodyFrame> {
            db.iter().map(|d| ProsodyFrame { f0: 150.0, rms: 10f32.powf(d / 20.0), flux: 0.0, voiced: true }).collect()
        };
        let rise: Vec<f32> = (0..90).map(|i| -40.0 + i as f32 * 0.2).collect();
        assert!(matches!(energy(&mk(&rise), 0.0, 0.9), Energy::Rise | Energy::RiseHit));
        let flat = vec![-30.0f32; 90];
        assert_eq!(energy(&mk(&flat), 0.0, 0.9), Energy::Flat);
        let mut hit = vec![-35.0f32; 90];
        for v in &mut hit[40..50] {
            *v = -20.0;
        }
        assert_eq!(energy(&mk(&hit), 0.0, 0.9), Energy::Hit);
    }
}
