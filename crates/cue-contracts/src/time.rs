//! The time model (01 §1): a 1/240000 s master tick, beat-relative authoring, and the
//! frame rates the tick divides evenly.

use std::fmt;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::ids::BeatId;

/// Master timebase: ticks per second. Divides evenly into every supported frame rate.
pub const TICKS_PER_SECOND: i64 = 240_000;
/// Audio sample rate on the same axis (5 ticks per sample).
pub const AUDIO_RATE: i64 = 48_000;

/// A point or span on the master timeline, in 1/240000 s.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Default, Serialize, Deserialize, JsonSchema, specta::Type,
)]
#[serde(transparent)]
#[specta(transparent)]
pub struct Ticks(#[specta(type = specta_typescript::Number)] pub i64);

impl Ticks {
    pub const ZERO: Ticks = Ticks(0);
    #[must_use]
    pub fn from_secs_f64(s: f64) -> Ticks {
        Ticks((s * TICKS_PER_SECOND as f64).round() as i64)
    }
    #[must_use]
    pub fn from_ms(ms: f64) -> Ticks {
        Ticks((ms * (TICKS_PER_SECOND as f64 / 1000.0)).round() as i64)
    }
    #[must_use]
    pub fn as_secs_f64(self) -> f64 {
        self.0 as f64 / TICKS_PER_SECOND as f64
    }
    /// The audio sample index at this tick (exact: 5 ticks per sample).
    #[must_use]
    pub fn sample(self) -> i64 {
        self.0.div_euclid(TICKS_PER_SECOND / AUDIO_RATE)
    }
}

impl std::ops::Add for Ticks {
    type Output = Ticks;
    fn add(self, o: Ticks) -> Ticks {
        Ticks(self.0 + o.0)
    }
}
impl std::ops::Sub for Ticks {
    type Output = Ticks;
    fn sub(self, o: Ticks) -> Ticks {
        Ticks(self.0 - o.0)
    }
}

/// The closed set of output frame rates. Each one is an integer number of ticks per frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
pub enum Fps {
    #[serde(rename = "23.976")]
    F23_976,
    #[serde(rename = "24")]
    F24,
    #[serde(rename = "25")]
    F25,
    #[serde(rename = "29.97")]
    F29_97,
    #[serde(rename = "30")]
    F30,
    #[serde(rename = "48")]
    F48,
    #[serde(rename = "50")]
    F50,
    #[serde(rename = "59.94")]
    F59_94,
    #[serde(rename = "60")]
    F60,
    #[serde(rename = "120")]
    F120,
}

impl Fps {
    pub const ALL: [Fps; 10] =
        [Fps::F23_976, Fps::F24, Fps::F25, Fps::F29_97, Fps::F30, Fps::F48, Fps::F50, Fps::F59_94, Fps::F60, Fps::F120];

    /// Exact ticks per frame.
    #[must_use]
    pub const fn ticks_per_frame(self) -> i64 {
        match self {
            Fps::F23_976 => 10_010,
            Fps::F24 => 10_000,
            Fps::F25 => 9_600,
            Fps::F29_97 => 8_008,
            Fps::F30 => 8_000,
            Fps::F48 => 5_000,
            Fps::F50 => 4_800,
            Fps::F59_94 => 4_004,
            Fps::F60 => 4_000,
            Fps::F120 => 2_000,
        }
    }
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Fps::F23_976 => "23.976",
            Fps::F24 => "24",
            Fps::F25 => "25",
            Fps::F29_97 => "29.97",
            Fps::F30 => "30",
            Fps::F48 => "48",
            Fps::F50 => "50",
            Fps::F59_94 => "59.94",
            Fps::F60 => "60",
            Fps::F120 => "120",
        }
    }
    /// Parse `30`, `29.97`, `23.976`.
    #[must_use]
    pub fn parse(s: &str) -> Option<Fps> {
        Fps::ALL.into_iter().find(|f| f.as_str() == s)
    }
    /// From a numeric KDL value.
    #[must_use]
    pub fn from_f64(v: f64) -> Option<Fps> {
        Fps::ALL.into_iter().find(|f| (f.as_f64() - v).abs() < 1e-3)
    }
    #[must_use]
    pub fn as_f64(self) -> f64 {
        TICKS_PER_SECOND as f64 / self.ticks_per_frame() as f64
    }
    /// The tick at which frame `n` starts.
    #[must_use]
    pub fn frame_start(self, n: i64) -> Ticks {
        Ticks(n * self.ticks_per_frame())
    }
    /// The frame that contains tick `t`.
    #[must_use]
    pub fn frame_at(self, t: Ticks) -> i64 {
        t.0.div_euclid(self.ticks_per_frame())
    }
}

/// The unit an author wrote a duration in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum DurUnit {
    Ms,
    S,
    /// Output frames.
    F,
}

/// A duration as authored (`120ms`, `2f`, `1.2s`). Resolved to ticks once the fps is known.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Dur {
    pub value: f64,
    pub unit: DurUnit,
}

impl Dur {
    #[must_use]
    pub fn ticks(self, fps: Fps) -> Ticks {
        match self.unit {
            DurUnit::Ms => Ticks::from_ms(self.value),
            DurUnit::S => Ticks::from_secs_f64(self.value),
            DurUnit::F => Ticks((self.value * fps.ticks_per_frame() as f64).round() as i64),
        }
    }
    /// Parse `120ms`, `1.2s`, `2f`. Signs are not part of a duration.
    pub fn parse(s: &str) -> Result<Dur, TimeError> {
        let s = s.trim();
        let (num, unit) = if let Some(n) = s.strip_suffix("ms") {
            (n, DurUnit::Ms)
        } else if let Some(n) = s.strip_suffix('s') {
            (n, DurUnit::S)
        } else if let Some(n) = s.strip_suffix('f') {
            (n, DurUnit::F)
        } else {
            return Err(TimeError::new(s, "a duration has a unit: ms, s or f"));
        };
        let value: f64 = num.parse().map_err(|_| TimeError::new(s, "a duration is a number followed by ms, s or f"))?;
        if !value.is_finite() || value < 0.0 || num.starts_with('+') || num.starts_with('-') {
            return Err(TimeError::new(s, "a duration is a finite, unsigned number"));
        }
        Ok(Dur { value, unit })
    }
}

impl fmt::Display for Dur {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let u = match self.unit {
            DurUnit::Ms => "ms",
            DurUnit::S => "s",
            DurUnit::F => "f",
        };
        write!(f, "{}{u}", self.value)
    }
}

/// A time expression failed to parse.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("`{got}`: {reason}")]
pub struct TimeError {
    pub got: String,
    pub reason: &'static str,
}

impl TimeError {
    fn new(got: &str, reason: &'static str) -> Self {
        Self { got: got.to_owned(), reason }
    }
}

/// Where inside a word a time points.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum WordPoint {
    Start,
    /// The stressed syllable's onset (from the phoneme grid, 02 §2 stage 3).
    Stress,
    End,
}

/// A named point inside a beat.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "point", rename_all = "lowercase")]
pub enum BeatPoint {
    Start,
    End,
    /// The beat's emphasis peak (02 §4 `peak`).
    Peak,
    /// The n-th spoken word of the beat (1-based).
    Word {
        n: u32,
        at: WordPoint,
    },
    /// An audio transient of the beat (v1 §2.5): `b07.hit` is the strongest, `b07.hit(n)` the
    /// n-th in time (1-based, `n` = 0 is the strongest).
    Hit { n: u32 },
    /// The beat's drop: its strongest onset after a build or out of a pause, else its
    /// strongest transient.
    Drop,
}

/// A signed offset.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Offset {
    pub negative: bool,
    pub dur: Dur,
}

/// `b07+120ms`, `b07.word(3).stress-2f`, `b07.end`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct BeatTime {
    pub beat: BeatId,
    pub point: BeatPoint,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub offsets: Vec<Offset>,
}

/// A time reference as written in a document.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum TimeRef {
    /// Beat-relative: re-anchors for free when the cut changes.
    Beat(BeatTime),
    /// An absolute timeline time. Legal only in canvas components (01 §1).
    Absolute { at: Dur },
}

impl TimeRef {
    /// Parse a time reference. Absolute times parse (so the validator can reject them with
    /// `E_ABSOLUTE_TIME` and a hint), beat-relative ones parse fully.
    pub fn parse(s: &str) -> Result<TimeRef, TimeError> {
        let s = s.trim();
        if s.is_empty() {
            return Err(TimeError::new(s, "empty time"));
        }
        if !s.starts_with('b') {
            // absolute: 12.4s, 400ms, 00:00:12.400
            if s.contains(':') {
                let t = parse_timecode(s)?;
                return Ok(TimeRef::Absolute { at: Dur { value: t.as_secs_f64(), unit: DurUnit::S } });
            }
            return Ok(TimeRef::Absolute { at: Dur::parse(s)? });
        }
        // split base from offsets at the first + or - that follows the base
        let bytes = s.as_bytes();
        let mut depth = 0usize;
        let mut split = s.len();
        for (i, &b) in bytes.iter().enumerate() {
            match b {
                b'(' => depth += 1,
                b')' => depth = depth.saturating_sub(1),
                b'+' | b'-' if depth == 0 && i > 0 => {
                    // a `-` inside a kebab name never occurs in a base (beats + points have none)
                    split = i;
                    break;
                }
                _ => {}
            }
        }
        let (base, rest) = s.split_at(split);
        let mut segs = base.split('.');
        let beat_s = segs.next().unwrap_or_default();
        let beat = BeatId::parse(beat_s).map_err(|_| TimeError::new(s, "a time starts with a beat id (b07)"))?;
        let point = match segs.next() {
            None | Some("start") => BeatPoint::Start,
            Some("end") => BeatPoint::End,
            Some("peak") => BeatPoint::Peak,
            Some("hit") => BeatPoint::Hit { n: 0 },
            Some("drop") => BeatPoint::Drop,
            Some(w) if w.starts_with("hit(") && w.ends_with(')') => {
                let n: u32 =
                    w[4..w.len() - 1].parse().map_err(|_| TimeError::new(s, "hit(n) takes a positive integer"))?;
                if n == 0 {
                    return Err(TimeError::new(s, "hits are counted from 1 (`hit` alone is the strongest)"));
                }
                BeatPoint::Hit { n }
            }
            Some(w) if w.starts_with("word(") && w.ends_with(')') => {
                let n: u32 =
                    w[5..w.len() - 1].parse().map_err(|_| TimeError::new(s, "word(n) takes a positive integer"))?;
                if n == 0 {
                    return Err(TimeError::new(s, "words are counted from 1"));
                }
                let at = match segs.next() {
                    None | Some("start") => WordPoint::Start,
                    Some("stress") => WordPoint::Stress,
                    Some("end") => WordPoint::End,
                    Some(_) => {
                        return Err(TimeError::new(s, "a word point is start, stress or end"));
                    }
                };
                BeatPoint::Word { n, at }
            }
            Some(_) => {
                return Err(TimeError::new(
                    s,
                    "a beat point is start, end, peak, hit, hit(n), drop or word(n)[.stress|.start|.end]",
                ));
            }
        };
        if segs.next().is_some() {
            return Err(TimeError::new(s, "too many segments in the time base"));
        }
        let mut offsets = Vec::new();
        let mut rest = rest;
        while !rest.is_empty() {
            let negative = match rest.as_bytes()[0] {
                b'+' => false,
                b'-' => true,
                _ => return Err(TimeError::new(s, "offsets start with + or -")),
            };
            let body = &rest[1..];
            let end = body.find(['+', '-']).unwrap_or(body.len());
            let dur = Dur::parse(&body[..end])?;
            offsets.push(Offset { negative, dur });
            rest = &body[end..];
        }
        Ok(TimeRef::Beat(BeatTime { beat, point, offsets }))
    }

    #[must_use]
    pub fn is_absolute(&self) -> bool {
        matches!(self, TimeRef::Absolute { .. })
    }
}

/// Parse a media timecode `HH:MM:SS.mmm` or `MM:SS.mmm` (source in/out points).
pub fn parse_timecode(s: &str) -> Result<Ticks, TimeError> {
    let parts: Vec<&str> = s.split(':').collect();
    if parts.len() < 2 || parts.len() > 3 {
        return Err(TimeError::new(s, "a timecode is HH:MM:SS.mmm"));
    }
    let mut secs = 0.0f64;
    for (i, p) in parts.iter().enumerate() {
        let last = i == parts.len() - 1;
        let v: f64 = p.parse().map_err(|_| TimeError::new(s, "timecode fields are numbers"))?;
        if v < 0.0 || (!last && p.contains('.')) || (i > 0 && v >= 60.0) {
            return Err(TimeError::new(s, "timecode fields are HH:MM:SS.mmm with MM, SS < 60"));
        }
        secs = secs * 60.0 + v;
    }
    Ok(Ticks::from_secs_f64(secs))
}

/// Resolve a beat time against concrete beat facts from the index.
pub trait BeatClock {
    fn beat_start(&self, beat: &BeatId) -> Option<Ticks>;
    fn beat_end(&self, beat: &BeatId) -> Option<Ticks>;
    fn beat_peak(&self, beat: &BeatId) -> Option<Ticks>;
    fn word(&self, beat: &BeatId, n: u32, at: WordPoint) -> Option<Ticks>;
    /// An audio transient of the beat (`n` = 0: the strongest; else the n-th in time).
    fn hit(&self, beat: &BeatId, n: u32) -> Option<Ticks>;
    /// The beat's drop.
    fn beat_drop(&self, beat: &BeatId) -> Option<Ticks>;
}

impl BeatTime {
    /// Resolve against an index clock. `None` when the beat or word does not exist.
    pub fn resolve(&self, clock: &dyn BeatClock, fps: Fps) -> Option<Ticks> {
        let base = match self.point {
            BeatPoint::Start => clock.beat_start(&self.beat)?,
            BeatPoint::End => clock.beat_end(&self.beat)?,
            BeatPoint::Peak => clock.beat_peak(&self.beat)?,
            BeatPoint::Word { n, at } => clock.word(&self.beat, n, at)?,
            BeatPoint::Hit { n } => clock.hit(&self.beat, n)?,
            BeatPoint::Drop => clock.beat_drop(&self.beat)?,
        };
        Some(self.offsets.iter().fold(base, |t, o| {
            let d = o.dur.ticks(fps);
            if o.negative { t - d } else { t + d }
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fps_divides_evenly() {
        for f in Fps::ALL {
            let tpf = f.ticks_per_frame();
            // the declared rate is exact within rounding of its decimal name
            assert!((TICKS_PER_SECOND as f64 / tpf as f64 - f.as_f64()).abs() < 1e-9);
        }
        assert_eq!(Fps::from_f64(29.97), Some(Fps::F29_97));
    }

    #[test]
    fn beat_relative_times() {
        let t = TimeRef::parse("b07.word(3).stress-2f").map_err(|e| e.to_string());
        let Ok(TimeRef::Beat(bt)) = t else { panic!("{t:?}") };
        assert_eq!(bt.point, BeatPoint::Word { n: 3, at: WordPoint::Stress });
        assert_eq!(bt.offsets.len(), 1);
        assert!(bt.offsets[0].negative);
        assert!(matches!(TimeRef::parse("b07+120ms+2f"), Ok(TimeRef::Beat(b)) if b.offsets.len() == 2));
        assert!(matches!(TimeRef::parse("b07.end"), Ok(TimeRef::Beat(BeatTime { point: BeatPoint::End, .. }))));
        assert!(matches!(TimeRef::parse("12.4s"), Ok(TimeRef::Absolute { .. })));
        assert!(TimeRef::parse("b07.word(0)").is_err());
        assert!(TimeRef::parse("b07+12").is_err());
        assert!(TimeRef::parse("b07.middle").is_err());
    }

    #[test]
    fn timecodes() {
        assert_eq!(parse_timecode("00:00:01.200"), Ok(Ticks(288_000)));
        assert!(parse_timecode("00:61:00").is_err());
    }
}
