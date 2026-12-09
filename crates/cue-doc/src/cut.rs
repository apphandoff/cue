//! The cut (01 §2 `timeline.cut`, 02 §3): kept beats from the index, laid end to end on the
//! output timeline, snapped to word gaps with padding, pauses trimmed by pacing. Beat-relative
//! times resolve through this map, so a re-cut re-anchors everything for free.

use std::collections::BTreeMap;

use cue_contracts::doc::scene::{Cut, Pacing};
use cue_contracts::ids::BeatId;
use cue_contracts::index::BeatRecord;
use cue_contracts::time::{BeatClock, Fps, Ticks, WordPoint};
use serde::{Deserialize, Serialize};

/// One beat's placement.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CutSeg {
    pub beat: BeatId,
    /// Source span (seconds → ticks) including padding.
    pub src_start: Ticks,
    pub src_end: Ticks,
    /// Where the segment starts on the output timeline.
    pub out_start: Ticks,
}

impl CutSeg {
    #[must_use]
    pub fn out_end(&self) -> Ticks {
        self.out_start + (self.src_end - self.src_start)
    }
    /// Map a source time inside this segment to output time (clamped to the segment).
    #[must_use]
    pub fn map(&self, src: Ticks) -> Ticks {
        let s = src.0.clamp(self.src_start.0, self.src_end.0);
        Ticks(self.out_start.0 + (s - self.src_start.0))
    }
}

/// The compiled cut plus the beat facts needed to resolve times.
#[derive(Debug, Clone, PartialEq)]
pub struct CutPlan {
    pub segs: Vec<CutSeg>,
    pub fps: Fps,
    beats: BTreeMap<BeatId, BeatRecord>,
}

/// How much of the pause before a beat each pacing keeps (02 §3: dramatic pauses keep ≤ 300 ms).
fn kept_pause_ms(pacing: Pacing, pause_ms: u32, dramatic: bool) -> u32 {
    let cap = match pacing {
        Pacing::Snappy => 80,
        Pacing::Natural => 180,
        Pacing::Storytelling => 300,
    };
    let cap = if dramatic { cap.max(300) } else { cap };
    pause_ms.min(cap)
}

fn secs(t: f64) -> Ticks {
    Ticks::from_secs_f64(t)
}

impl CutPlan {
    /// Compile the cut. Beats appear in index order; `drop` removes, `keep` forces a beat in
    /// even if the template would drop it (no automatic drops are made here: dropping is a
    /// storyboard decision expressed through `tune("timeline", {drop})`).
    #[must_use]
    pub fn compile(records: &[BeatRecord], cut: Option<&Cut>, fps: Fps) -> CutPlan {
        let pacing = cut.map_or(Pacing::Natural, |c| c.pacing);
        let padding = cut.and_then(|c| c.padding).map_or(Ticks::from_ms(25.0), |d| d.ticks(fps));
        let dropped: Vec<&BeatId> = cut.map(|c| c.drop.iter().collect()).unwrap_or_default();
        let mut segs = Vec::new();
        let mut out = Ticks::ZERO;
        let mut prev_breath_dramatic = false;
        for r in records {
            if dropped.contains(&&r.beat) {
                prev_breath_dramatic = r.breath.dramatic;
                continue;
            }
            let pause = kept_pause_ms(pacing, r.pause_before_ms, prev_breath_dramatic);
            let first_word = r.words.first().map_or(r.t.start, |w| w.t.start);
            let last_word = r.words.last().map_or(r.t.end, |w| w.t.end);
            let mut src_start = secs(first_word) - padding - Ticks::from_ms(f64::from(pause));
            let src_end = secs(last_word) + padding;
            if let Some(prev) = segs.last() {
                let prev: &CutSeg = prev;
                // never re-use source the previous beat already showed
                if src_start < prev.src_end && prev.src_end < src_end {
                    src_start = prev.src_end;
                }
            }
            src_start = Ticks(src_start.0.max(0));
            // snap the segment length to whole output frames (closed-GOP splicing, 01 §10)
            let tpf = fps.ticks_per_frame();
            let len = ((src_end.0 - src_start.0) + tpf / 2) / tpf * tpf;
            let src_end = Ticks(src_start.0 + len.max(tpf));
            segs.push(CutSeg { beat: r.beat.clone(), src_start, src_end, out_start: out });
            out = out + (src_end - src_start);
            prev_breath_dramatic = r.breath.dramatic;
        }
        CutPlan { segs, fps, beats: records.iter().map(|r| (r.beat.clone(), r.clone())).collect() }
    }

    /// Total output duration.
    #[must_use]
    pub fn duration(&self) -> Ticks {
        self.segs.last().map_or(Ticks::ZERO, CutSeg::out_end)
    }

    /// Output frame count.
    #[must_use]
    pub fn frames(&self) -> i64 {
        let tpf = self.fps.ticks_per_frame();
        (self.duration().0 + tpf - 1) / tpf
    }

    #[must_use]
    pub fn seg(&self, beat: &BeatId) -> Option<&CutSeg> {
        self.segs.iter().find(|s| &s.beat == beat)
    }

    #[must_use]
    pub fn record(&self, beat: &BeatId) -> Option<&BeatRecord> {
        self.beats.get(beat)
    }

    /// Is the beat known to the index at all (even if dropped from the cut)?
    #[must_use]
    pub fn knows(&self, beat: &BeatId) -> bool {
        self.beats.contains_key(beat)
    }

    /// The beat that is on screen at an output time.
    #[must_use]
    pub fn beat_at(&self, t: Ticks) -> Option<&BeatId> {
        self.segs.iter().find(|s| t >= s.out_start && t < s.out_end()).map(|s| &s.beat)
    }
}

impl BeatClock for CutPlan {
    fn beat_start(&self, beat: &BeatId) -> Option<Ticks> {
        self.seg(beat).map(|s| s.out_start)
    }
    fn beat_end(&self, beat: &BeatId) -> Option<Ticks> {
        self.seg(beat).map(CutSeg::out_end)
    }
    fn beat_peak(&self, beat: &BeatId) -> Option<Ticks> {
        let seg = self.seg(beat)?;
        let r = self.beats.get(beat)?;
        Some(r.peak.as_ref().map_or(seg.out_start, |p| seg.map(secs(p.at))))
    }
    fn word(&self, beat: &BeatId, n: u32, at: WordPoint) -> Option<Ticks> {
        let seg = self.seg(beat)?;
        let r = self.beats.get(beat)?;
        let w = r.words.get(usize::try_from(n).ok()?.checked_sub(1)?)?;
        let src = match at {
            WordPoint::Start => w.t.start,
            WordPoint::End => w.t.end,
            WordPoint::Stress => w.stress_at.unwrap_or(w.t.start),
        };
        Some(seg.map(secs(src)))
    }
    fn hit(&self, beat: &BeatId, n: u32) -> Option<Ticks> {
        let seg = self.seg(beat)?;
        let hits = &self.beats.get(beat)?.hits;
        let h = match n {
            0 => hits.iter().max_by(|a, b| a.strength.total_cmp(&b.strength))?,
            n => hits.get(usize::try_from(n).ok()? - 1)?,
        };
        Some(seg.map(secs(h.at)))
    }
    fn beat_drop(&self, beat: &BeatId) -> Option<Ticks> {
        let seg = self.seg(beat)?;
        let hits = &self.beats.get(beat)?.hits;
        let best = |drops: bool| {
            hits.iter().filter(|h| h.drop || !drops).max_by(|a, b| a.strength.total_cmp(&b.strength))
        };
        Some(seg.map(secs(best(true).or_else(|| best(false))?.at)))
    }
}

impl CutPlan {
    /// A beat's audio transients in output time, with their strength (the shaders' audio).
    #[must_use]
    pub fn hits(&self, beat: &BeatId) -> Vec<(Ticks, f32)> {
        let (Some(seg), Some(r)) = (self.seg(beat), self.beats.get(beat)) else { return Vec::new() };
        r.hits.iter().map(|h| (seg.map(secs(h.at)), h.strength as f32)).collect()
    }
}
