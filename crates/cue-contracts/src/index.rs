//! The beat record (02 §4): how a model sees a 60-second video in about 2,000 tokens. Also the
//! index stage ids, progress and track samples shared by `cue-index`, `cue-indexd` and the UI.

use std::fmt::Write as _;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::ids::{Anchor, BeatId, JobId, WordId};

/// A span in seconds on the source (records are for reading, not identity: beats are keys).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct SecSpan {
    pub start: f64,
    pub end: f64,
}

impl SecSpan {
    #[must_use]
    pub fn dur(self) -> f64 {
        self.end - self.start
    }
}

/// One spoken word with its timing and stress.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct WordRec {
    pub id: WordId,
    pub text: String,
    pub t: SecSpan,
    /// Pitch excursion of the stressed syllable in semitones, when stressed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub stress_st: Option<f64>,
    /// Onset of the stressed syllable (phoneme grid, 02 stage 3).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub stress_at: Option<f64>,
    /// A clause break (` · `) follows this word.
    #[serde(default)]
    pub pause_after: bool,
}

/// Emphasis peak.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Peak {
    pub word: WordId,
    pub at: f64,
    pub strength: f64,
}

/// An audio transient in a beat (v1 §2.5): an onset in the source's audio (a plosive, a clap, a
/// kick) that hits, punches and smears snap to, at its exact audio frame.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Transient {
    /// Source seconds.
    pub at: f64,
    /// 0..1, relative to the media's own loudest onsets.
    pub strength: f64,
    /// A drop: a strong onset after a build or out of a held pause.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[specta(optional)]
    pub drop: bool,
}

/// Energy shape over a beat.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
pub enum Energy {
    #[serde(rename = "flat")]
    Flat,
    #[serde(rename = "rise")]
    Rise,
    #[serde(rename = "hit")]
    Hit,
    #[serde(rename = "release")]
    Release,
    #[serde(rename = "rise→hit")]
    RiseHit,
    #[serde(rename = "hit→release")]
    HitRelease,
}

impl Energy {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Energy::Flat => "flat",
            Energy::Rise => "rise",
            Energy::Hit => "hit",
            Energy::Release => "release",
            Energy::RiseHit => "rise→hit",
            Energy::HitRelease => "hit→release",
        }
    }
}

/// Breath after the beat.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Breath {
    pub after: bool,
    /// A pause worth keeping (the cut keeps up to 300 ms).
    pub dramatic: bool,
}

/// Shot framing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
pub enum Framing {
    ECU,
    CU,
    MCU,
    MS,
    WS,
}

/// The subject in this beat.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct SubjectRec {
    pub framing: Framing,
    /// Face height as a fraction of frame height.
    pub face_h: f64,
    /// `center-left`, `right` …
    pub pos: String,
    /// `sway-left slow`, `still` …
    pub moving: String,
}

/// A stable free zone (02 §6).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct FreeZone {
    /// Named by position: `top-right`, `right`, `lower-third`.
    pub name: String,
    /// Percent of frame area.
    pub area_pct: f64,
    /// Normalised [x, y, w, h], origin top-left (index data, never authored).
    pub rect: [f64; 4],
    /// Mean contrast ratio available for light and for dark text.
    pub contrast_light: f64,
    pub contrast_dark: f64,
}

/// Low / medium / high.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    Low,
    Medium,
    High,
}

impl Level {
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Level::Low => "low",
            Level::Medium => "medium",
            Level::High => "high",
        }
    }
}

/// How busy the frame is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Busy {
    pub bg: Level,
    pub motion: Level,
    pub contrast_at_free: Level,
}

/// Editability: a number always shipped with its reasons (02 §5).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Headroom {
    pub value: f64,
    pub reasons: String,
}

/// Where the eyes field came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum EyesSource {
    /// The eyes provider (Gemini by default).
    Provider,
    /// Local detectors, queued for upgrade.
    Local,
    /// The eyes call failed after its repair retry.
    Failed,
}

/// The eyes layer: one field among many.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct EyesRec {
    pub source: EyesSource,
    pub text: String,
}

/// One compact beat record.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct BeatRecord {
    pub beat: BeatId,
    pub t: SecSpan,
    pub shot: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub speaker: Option<u32>,
    pub words: Vec<WordRec>,
    #[serde(default)]
    pub pause_before_ms: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub peak: Option<Peak>,
    pub energy: Energy,
    pub breath: Breath,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub subject: Option<SubjectRec>,
    pub free: Vec<FreeZone>,
    pub busy: Busy,
    pub headroom: Headroom,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub eyes: Option<EyesRec>,
    /// Spans where the matte is unstable (`side="behind"` refused, 01 §15).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub matte_unstable: Vec<SecSpan>,
    /// Anchors tracked with enough confidence to be offered.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub anchors: Vec<Anchor>,
    /// The beat's audio transients, in time order (`b07.hit`, `b07.hit(n)`, `b07.drop`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub hits: Vec<Transient>,
}

impl BeatRecord {
    /// The compact text form the model reads (02 §4), 25–45 tokens per beat.
    #[must_use]
    pub fn compact(&self) -> String {
        let mut s = String::new();
        let _ =
            writeln!(s, "beat \"{}\" t=\"{:.2}-{:.2}\" shot=\"{}\" {{", self.beat, self.t.start, self.t.end, self.shot);
        let mut words = String::new();
        let mut stress = Vec::new();
        for (i, w) in self.words.iter().enumerate() {
            if i > 0 {
                words.push(' ');
            }
            if let Some(st) = w.stress_st {
                words.push_str(&w.text.to_uppercase());
                stress.push(format!("{}:{:+}st", w.text.to_uppercase(), st.round() as i64));
            } else {
                words.push_str(&w.text);
            }
            if w.pause_after && i + 1 < self.words.len() {
                words.push_str(" ·");
            }
        }
        let _ = write!(s, "  words \"{words}\"");
        if !stress.is_empty() {
            let _ = write!(s, " stress=\"{}\"", stress.join(" "));
        }
        if self.pause_before_ms > 0 {
            let _ = write!(s, " pause-before={}ms", self.pause_before_ms);
        }
        s.push('\n');
        if let Some(p) = &self.peak {
            let text = self.words.iter().find(|w| w.id == p.word).map_or("?".to_owned(), |w| w.text.to_uppercase());
            let _ = writeln!(s, "  peak word=\"{text}\" at=\"{:.2}\" strength={:.2}", p.at, p.strength);
        }
        let _ = writeln!(s, "  energy \"{}\"", self.energy.as_str());
        if !self.hits.is_empty() {
            let at: Vec<String> =
                self.hits.iter().map(|h| format!("{:.2}{}", h.at, if h.drop { "!" } else { "" })).collect();
            let _ = writeln!(s, "  hits \"{}\"", at.join(" "));
        }
        if self.breath.after {
            let _ = writeln!(s, "  breath after=true dramatic={}", self.breath.dramatic);
        }
        if let Some(sub) = &self.subject {
            let _ = writeln!(
                s,
                "  subject framing=\"{:?}\" face=\"{:.2}h\" pos=\"{}\" moving=\"{}\"",
                sub.framing, sub.face_h, sub.pos, sub.moving
            );
        }
        if !self.free.is_empty() {
            let zones: Vec<String> = self.free.iter().map(|z| format!("\"{} {:.0}%\"", z.name, z.area_pct)).collect();
            let _ = writeln!(s, "  free {}", zones.join(" "));
        }
        let _ = writeln!(
            s,
            "  busy bg=\"{}\" motion=\"{}\" contrast-at-free=\"{}\"",
            self.busy.bg.as_str(),
            self.busy.motion.as_str(),
            self.busy.contrast_at_free.as_str()
        );
        let _ = writeln!(s, "  headroom {:.2} reasons=\"{}\"", self.headroom.value, self.headroom.reasons);
        if let Some(e) = &self.eyes {
            match e.source {
                EyesSource::Provider => {
                    let _ = writeln!(s, "  eyes \"{}\"", e.text);
                }
                EyesSource::Local => {
                    let _ = writeln!(s, "  eyes local=\"{}\"", e.text);
                }
                EyesSource::Failed => {}
            }
        }
        s.push('}');
        s
    }
}

/// The header that precedes the records (≈ 200 tokens).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct BeatsHeader {
    pub duration_s: f64,
    pub speakers: u32,
    pub music_under_voice: bool,
    pub framing: Framing,
    pub language: String,
    pub beats: u32,
}

/// The eight index stages (02 §2).
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, JsonSchema, specta::Type,
)]
#[serde(rename_all = "kebab-case")]
pub enum StageId {
    ProbeProxy,
    Asr,
    Align,
    Prosody,
    ShotsMotion,
    PersonGeometry,
    Eyes,
    BeatBuild,
}

impl StageId {
    pub const ALL: [StageId; 8] = [
        StageId::ProbeProxy,
        StageId::Asr,
        StageId::Align,
        StageId::Prosody,
        StageId::ShotsMotion,
        StageId::PersonGeometry,
        StageId::Eyes,
        StageId::BeatBuild,
    ];
    /// 1-based stage number.
    #[must_use]
    pub const fn number(self) -> u8 {
        match self {
            StageId::ProbeProxy => 1,
            StageId::Asr => 2,
            StageId::Align => 3,
            StageId::Prosody => 4,
            StageId::ShotsMotion => 5,
            StageId::PersonGeometry => 6,
            StageId::Eyes => 7,
            StageId::BeatBuild => 8,
        }
    }
    /// Stages that must finish first.
    #[must_use]
    pub const fn depends_on(self) -> &'static [StageId] {
        match self {
            StageId::ProbeProxy => &[],
            StageId::Asr => &[StageId::ProbeProxy],
            StageId::Align => &[StageId::Asr],
            StageId::Prosody => &[StageId::ProbeProxy],
            StageId::ShotsMotion => &[StageId::ProbeProxy],
            StageId::PersonGeometry => &[StageId::ShotsMotion],
            StageId::Eyes => &[StageId::ShotsMotion, StageId::Asr],
            StageId::BeatBuild => &[StageId::Align, StageId::Prosody, StageId::ShotsMotion],
        }
    }
}

/// A stage's state in a job.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum StageState {
    Pending,
    Running {
        pct: f64,
    },
    Done,
    /// Waiting on a model download or the network; never a failure (02 §2).
    Deferred {
        waiting_for: String,
    },
    Failed {
        error: String,
        attempts: u32,
    },
}

/// Progress of one index job.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct IndexProgress {
    pub job: JobId,
    pub media_name: String,
    pub stages: Vec<(StageId, StageState)>,
    pub pct: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub eta_s: Option<f64>,
}

/// One tracked anchor sample (02 §6), smoothed, with confidence.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct TrackSample {
    pub frame: u32,
    /// Normalised box [x, y, w, h].
    pub rect: [f32; 4],
    pub conf: f32,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compact_record_is_small() {
        let w = |id: &str, t: &str, st: Option<f64>, pause: bool| WordRec {
            id: WordId::parse(id).unwrap(),
            text: t.into(),
            t: SecSpan { start: 0.0, end: 0.1 },
            stress_st: st,
            stress_at: None,
            pause_after: pause,
        };
        let r = BeatRecord {
            beat: BeatId::parse("b07").unwrap(),
            t: SecSpan { start: 12.4, end: 14.95 },
            shot: "s03".into(),
            speaker: None,
            words: vec![
                w("w0140", "the", None, false),
                w("w0141", "problem", Some(7.0), false),
                w("w0142", "is", None, true),
                w("w0143", "attention", Some(11.0), false),
            ],
            pause_before_ms: 420,
            peak: Some(Peak { word: WordId::parse("w0143").unwrap(), at: 14.21, strength: 0.86 }),
            energy: Energy::RiseHit,
            breath: Breath { after: true, dramatic: true },
            subject: Some(SubjectRec {
                framing: Framing::MCU,
                face_h: 0.34,
                pos: "center-left".into(),
                moving: "sway-left slow".into(),
            }),
            free: vec![],
            busy: Busy { bg: Level::Low, motion: Level::Low, contrast_at_free: Level::High },
            headroom: Headroom { value: 0.78, reasons: "clean wall right, static camera, large face".into() },
            eyes: Some(EyesRec { source: EyesSource::Provider, text: "leans in at ATTENTION".into() }),
            matte_unstable: vec![],
            anchors: vec![],
            hits: vec![Transient { at: 3.6, strength: 0.9, drop: true }],
        };
        let c = r.compact();
        assert!(c.contains("words \"the PROBLEM is · ATTENTION\""), "{c}");
        assert!(c.contains("stress=\"PROBLEM:+7st ATTENTION:+11st\""), "{c}");
        assert!(c.contains("hits \"3.60!\""), "{c}");
        assert!(c.split_whitespace().count() < 80);
    }
}
