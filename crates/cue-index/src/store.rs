//! The index store (02 §9): one `index.sqlite` per media content hash, shared across spaces,
//! beside the stage artefacts (`proxy.mp4`, `audio16k.f32`, the matte and depth streams).
//!
//! Every stage commits its rows and its `stages` row in **one transaction**, after renaming its
//! artefacts into place, so a stage is either fully there or not at all: a killed `cue-indexd`
//! resumes from the last finished stage (02 §10).

use std::path::{Path, PathBuf};

use cue_contracts::index::{BeatRecord, BeatsHeader, StageId, StageState, TrackSample};
use cue_contracts::traits::IndexError;
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};

/// Bump when a stage's output format or algorithm changes: a stage recorded with an older
/// version is run again (the content-hash cache never serves stale results).
#[must_use]
pub const fn stage_version(s: StageId) -> u32 {
    match s {
        StageId::ProbeProxy => 1,
        // 2: the cross-attention cache is kept for the window; the encoder runs on the CPU
        // (the Groq default writes the same rows; `asr_backend` says which ran)
        StageId::Asr => 2,
        // 2: the CTC emission latency is corrected
        StageId::Align => 2,
        StageId::Prosody => 1,
        StageId::ShotsMotion => 1,
        // 3: faces on a 640 × 640 letterbox; edge-band motion refinement in the stabiliser
        // 4: no matte (lazy, per chunk: crate::matte); pose crops follow the face and the last pose
        // 5: source furniture (burned-in text tracks, the letterbox content box)
        StageId::PersonGeometry => 5,
        StageId::Eyes => 1,
        // 2: free zones keep clear of the source's own text and its letterbox bars
        StageId::BeatBuild => 2,
    }
}

const SCHEMA: &str = r"
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS stages (
    stage TEXT PRIMARY KEY, version INTEGER NOT NULL, state TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, updated REAL NOT NULL);
CREATE TABLE IF NOT EXISTS words (
    idx INTEGER PRIMARY KEY, text TEXT NOT NULL, start REAL NOT NULL, end REAL NOT NULL,
    conf REAL NOT NULL, punct TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS phonemes (
    word INTEGER NOT NULL, unit TEXT NOT NULL, start REAL NOT NULL, end REAL NOT NULL,
    syllable INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS prosody (
    frame INTEGER PRIMARY KEY, f0 REAL NOT NULL, rms REAL NOT NULL, flux REAL NOT NULL,
    voiced INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS breaths (start REAL NOT NULL, end REAL NOT NULL, kind TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS shots (
    idx INTEGER PRIMARY KEY, start REAL NOT NULL, end REAL NOT NULL,
    cam_dx REAL NOT NULL, cam_dy REAL NOT NULL, cam_zoom REAL NOT NULL, subject_motion REAL NOT NULL,
    bg_busy REAL NOT NULL);
CREATE TABLE IF NOT EXISTS motion (
    frame INTEGER PRIMARY KEY, cam_dx REAL NOT NULL, cam_dy REAL NOT NULL, mag REAL NOT NULL,
    edges REAL NOT NULL, entropy REAL NOT NULL);
CREATE TABLE IF NOT EXISTS tracks (
    frame INTEGER NOT NULL, anchor TEXT NOT NULL, x REAL NOT NULL, y REAL NOT NULL,
    w REAL NOT NULL, h REAL NOT NULL, conf REAL NOT NULL, PRIMARY KEY (anchor, frame));
CREATE TABLE IF NOT EXISTS matte_chunks (k INTEGER PRIMARY KEY, version INTEGER NOT NULL, file TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS matte_frames (
    frame INTEGER PRIMARY KEY, flicker REAL NOT NULL, coverage REAL NOT NULL, unstable INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS zones (
    beat TEXT NOT NULL, name TEXT NOT NULL, x REAL NOT NULL, y REAL NOT NULL, w REAL NOT NULL,
    h REAL NOT NULL, area REAL NOT NULL, contrast_light REAL NOT NULL, contrast_dark REAL NOT NULL);
CREATE TABLE IF NOT EXISTS beats (idx INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, record TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS eyes (
    beat TEXT PRIMARY KEY, source TEXT NOT NULL, text TEXT NOT NULL, cache_key TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY, crashes INTEGER NOT NULL DEFAULT 0, started REAL NOT NULL, finished REAL);
";

/// A word as the ASR stage wrote it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Word {
    pub idx: u32,
    pub text: String,
    pub start: f64,
    pub end: f64,
    pub conf: f64,
    /// Punctuation that followed the word in the transcript (`,` `.` `?`).
    pub punct: String,
}

/// An aligned unit (a character of the word, 20 ms CTC grid) and its syllable.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Unit {
    pub word: u32,
    pub unit: String,
    pub start: f64,
    pub end: f64,
    pub syllable: u32,
}

/// One 10 ms prosody frame.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct ProsodyFrame {
    pub f0: f32,
    pub rms: f32,
    pub flux: f32,
    pub voiced: bool,
}

/// A breath or pause.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Breath {
    pub start: f64,
    pub end: f64,
    /// `breath` (an audible inhale) or `pause` (silence).
    pub kind: String,
}

/// A shot with its summarised camera and subject motion.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Shot {
    pub idx: u32,
    pub start: f64,
    pub end: f64,
    /// Mean camera translation, frame widths/heights per second.
    pub cam_dx: f64,
    pub cam_dy: f64,
    /// Mean zoom rate (scale change per second).
    pub cam_zoom: f64,
    /// Mean residual (non-camera) motion, frame heights per second.
    pub subject_motion: f64,
    /// Background busyness 0–1 (edge density and entropy).
    pub bg_busy: f64,
}

/// Per-frame motion and texture statistics at proxy resolution.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct MotionFrame {
    pub cam_dx: f32,
    pub cam_dy: f32,
    /// Mean residual flow magnitude, frame heights per second.
    pub mag: f32,
    /// Edge density 0–1.
    pub edges: f32,
    /// Luma histogram entropy over 64 bins, 0–1 (bits / 6).
    pub entropy: f32,
}

/// Per-frame matte statistics (02 §2 stage 6).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct MatteFrame {
    pub flicker: f32,
    pub coverage: f32,
    pub unstable: bool,
}

/// A free zone of a beat as stored.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ZoneRow {
    pub beat: String,
    pub name: String,
    pub rect: [f64; 4],
    pub area: f64,
    pub contrast_light: f64,
    pub contrast_dark: f64,
}

fn db(e: impl std::fmt::Display) -> IndexError {
    IndexError::Storage(e.to_string())
}

fn now() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0.0, |d| d.as_secs_f64())
}

fn stage_key(s: StageId) -> String {
    serde_json::to_value(s).ok().and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default()
}

/// The index of one media file.
#[derive(Debug)]
pub struct Store {
    conn: Connection,
    dir: PathBuf,
}

impl Store {
    /// Open (creating) `<dir>/index.sqlite`.
    pub fn open(dir: &Path) -> Result<Store, IndexError> {
        std::fs::create_dir_all(dir).map_err(db)?;
        let conn = Connection::open(dir.join("index.sqlite")).map_err(db)?;
        // WAL: the editor reads while the worker writes; a crash leaves the last commit intact
        conn.pragma_update(None, "journal_mode", "WAL").map_err(db)?;
        conn.pragma_update(None, "synchronous", "NORMAL").map_err(db)?;
        conn.busy_timeout(std::time::Duration::from_secs(10)).map_err(db)?;
        conn.execute_batch(SCHEMA).map_err(db)?;
        Ok(Store { conn, dir: dir.to_path_buf() })
    }

    #[must_use]
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// The path of an artefact of this index.
    #[must_use]
    pub fn file(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }

    /// Whether `s` finished at its current version.
    pub fn is_done(&self, s: StageId) -> bool {
        self.conn
            .query_row("SELECT version, state FROM stages WHERE stage = ?1", params![stage_key(s)], |r| {
                Ok((r.get::<_, u32>(0)?, r.get::<_, String>(1)?))
            })
            .optional()
            .ok()
            .flatten()
            .is_some_and(|(v, st)| {
                v == stage_version(s)
                    && serde_json::from_str::<StageState>(&st).is_ok_and(|x| matches!(x, StageState::Done))
            })
    }

    /// The recorded state of a stage.
    pub fn state(&self, s: StageId) -> Result<(StageState, u32), IndexError> {
        let row = self
            .conn
            .query_row("SELECT state, attempts, version FROM stages WHERE stage = ?1", params![stage_key(s)], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, u32>(1)?, r.get::<_, u32>(2)?))
            })
            .optional()
            .map_err(db)?;
        Ok(match row {
            Some((st, attempts, v)) if v == stage_version(s) => {
                (serde_json::from_str(&st).unwrap_or(StageState::Pending), attempts)
            }
            _ => (StageState::Pending, 0),
        })
    }

    /// Record a non-final state (running, deferred, failed).
    pub fn set_state(&self, s: StageId, st: &StageState) -> Result<(), IndexError> {
        let failed = matches!(st, StageState::Failed { .. });
        self.conn
            .execute(
                "INSERT INTO stages (stage, version, state, attempts, updated) VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(stage) DO UPDATE SET version = ?2, state = ?3,
                   attempts = stages.attempts + ?4, updated = ?5",
                params![
                    stage_key(s),
                    stage_version(s),
                    serde_json::to_string(st).map_err(db)?,
                    u32::from(failed),
                    now()
                ],
            )
            .map_err(db)?;
        Ok(())
    }

    /// Commit a stage: `write` fills its tables inside the transaction that marks it done.
    pub fn commit_stage(
        &mut self,
        s: StageId,
        write: impl FnOnce(&Transaction<'_>) -> Result<(), IndexError>,
    ) -> Result<(), IndexError> {
        let tx = self.conn.transaction().map_err(db)?;
        write(&tx)?;
        tx.execute(
            "INSERT INTO stages (stage, version, state, attempts, updated) VALUES (?1, ?2, ?3, 0, ?4)
             ON CONFLICT(stage) DO UPDATE SET version = ?2, state = ?3, updated = ?4",
            params![stage_key(s), stage_version(s), serde_json::to_string(&StageState::Done).map_err(db)?, now()],
        )
        .map_err(db)?;
        tx.commit().map_err(db)
    }

    // ── meta ────────────────────────────────────────────────────────────────────────────────

    pub fn set_meta(tx: &Transaction<'_>, key: &str, value: &str) -> Result<(), IndexError> {
        tx.execute("INSERT OR REPLACE INTO meta (key, value) VALUES (?1, ?2)", params![key, value]).map_err(db)?;
        Ok(())
    }

    pub fn meta(&self, key: &str) -> Result<Option<String>, IndexError> {
        self.conn.query_row("SELECT value FROM meta WHERE key = ?1", params![key], |r| r.get(0)).optional().map_err(db)
    }

    /// A JSON meta value.
    pub fn meta_json<T: for<'de> Deserialize<'de>>(&self, key: &str) -> Result<Option<T>, IndexError> {
        self.meta(key)?.map(|s| serde_json::from_str(&s).map_err(db)).transpose()
    }

    // ── words and units ─────────────────────────────────────────────────────────────────────

    pub fn put_words(tx: &Transaction<'_>, words: &[Word]) -> Result<(), IndexError> {
        tx.execute("DELETE FROM words", []).map_err(db)?;
        let mut st = tx
            .prepare("INSERT INTO words (idx, text, start, end, conf, punct) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
            .map_err(db)?;
        for w in words {
            st.execute(params![w.idx, w.text, w.start, w.end, w.conf, w.punct]).map_err(db)?;
        }
        Ok(())
    }

    pub fn words(&self) -> Result<Vec<Word>, IndexError> {
        let mut st =
            self.conn.prepare("SELECT idx, text, start, end, conf, punct FROM words ORDER BY idx").map_err(db)?;
        st.query_map([], |r| {
            Ok(Word {
                idx: r.get(0)?,
                text: r.get(1)?,
                start: r.get(2)?,
                end: r.get(3)?,
                conf: r.get(4)?,
                punct: r.get(5)?,
            })
        })
        .map_err(db)?
        .collect::<Result<_, _>>()
        .map_err(db)
    }

    pub fn put_units(tx: &Transaction<'_>, units: &[Unit]) -> Result<(), IndexError> {
        tx.execute("DELETE FROM phonemes", []).map_err(db)?;
        let mut st = tx
            .prepare("INSERT INTO phonemes (word, unit, start, end, syllable) VALUES (?1, ?2, ?3, ?4, ?5)")
            .map_err(db)?;
        for u in units {
            st.execute(params![u.word, u.unit, u.start, u.end, u.syllable]).map_err(db)?;
        }
        Ok(())
    }

    pub fn units(&self) -> Result<Vec<Unit>, IndexError> {
        let mut st =
            self.conn.prepare("SELECT word, unit, start, end, syllable FROM phonemes ORDER BY start").map_err(db)?;
        st.query_map([], |r| {
            Ok(Unit { word: r.get(0)?, unit: r.get(1)?, start: r.get(2)?, end: r.get(3)?, syllable: r.get(4)? })
        })
        .map_err(db)?
        .collect::<Result<_, _>>()
        .map_err(db)
    }

    // ── prosody ─────────────────────────────────────────────────────────────────────────────

    pub fn put_prosody(tx: &Transaction<'_>, frames: &[ProsodyFrame], breaths: &[Breath]) -> Result<(), IndexError> {
        tx.execute("DELETE FROM prosody", []).map_err(db)?;
        tx.execute("DELETE FROM breaths", []).map_err(db)?;
        let mut st =
            tx.prepare("INSERT INTO prosody (frame, f0, rms, flux, voiced) VALUES (?1, ?2, ?3, ?4, ?5)").map_err(db)?;
        for (i, f) in frames.iter().enumerate() {
            st.execute(params![i as i64, f.f0, f.rms, f.flux, f.voiced]).map_err(db)?;
        }
        let mut st = tx.prepare("INSERT INTO breaths (start, end, kind) VALUES (?1, ?2, ?3)").map_err(db)?;
        for b in breaths {
            st.execute(params![b.start, b.end, b.kind]).map_err(db)?;
        }
        Ok(())
    }

    pub fn prosody(&self) -> Result<Vec<ProsodyFrame>, IndexError> {
        let mut st = self.conn.prepare("SELECT f0, rms, flux, voiced FROM prosody ORDER BY frame").map_err(db)?;
        st.query_map([], |r| Ok(ProsodyFrame { f0: r.get(0)?, rms: r.get(1)?, flux: r.get(2)?, voiced: r.get(3)? }))
            .map_err(db)?
            .collect::<Result<_, _>>()
            .map_err(db)
    }

    pub fn breaths(&self) -> Result<Vec<Breath>, IndexError> {
        let mut st = self.conn.prepare("SELECT start, end, kind FROM breaths ORDER BY start").map_err(db)?;
        st.query_map([], |r| Ok(Breath { start: r.get(0)?, end: r.get(1)?, kind: r.get(2)? }))
            .map_err(db)?
            .collect::<Result<_, _>>()
            .map_err(db)
    }

    // ── shots and motion ────────────────────────────────────────────────────────────────────

    pub fn put_shots(tx: &Transaction<'_>, shots: &[Shot], motion: &[MotionFrame]) -> Result<(), IndexError> {
        tx.execute("DELETE FROM shots", []).map_err(db)?;
        tx.execute("DELETE FROM motion", []).map_err(db)?;
        let mut st = tx
            .prepare(
                "INSERT INTO shots (idx, start, end, cam_dx, cam_dy, cam_zoom, subject_motion, bg_busy)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            )
            .map_err(db)?;
        for s in shots {
            st.execute(params![s.idx, s.start, s.end, s.cam_dx, s.cam_dy, s.cam_zoom, s.subject_motion, s.bg_busy])
                .map_err(db)?;
        }
        let mut st = tx
            .prepare("INSERT INTO motion (frame, cam_dx, cam_dy, mag, edges, entropy) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
            .map_err(db)?;
        for (i, m) in motion.iter().enumerate() {
            st.execute(params![i as i64, m.cam_dx, m.cam_dy, m.mag, m.edges, m.entropy]).map_err(db)?;
        }
        Ok(())
    }

    pub fn shots(&self) -> Result<Vec<Shot>, IndexError> {
        let mut st = self
            .conn
            .prepare(
                "SELECT idx, start, end, cam_dx, cam_dy, cam_zoom, subject_motion, bg_busy FROM shots ORDER BY idx",
            )
            .map_err(db)?;
        st.query_map([], |r| {
            Ok(Shot {
                idx: r.get(0)?,
                start: r.get(1)?,
                end: r.get(2)?,
                cam_dx: r.get(3)?,
                cam_dy: r.get(4)?,
                cam_zoom: r.get(5)?,
                subject_motion: r.get(6)?,
                bg_busy: r.get(7)?,
            })
        })
        .map_err(db)?
        .collect::<Result<_, _>>()
        .map_err(db)
    }

    pub fn motion(&self) -> Result<Vec<MotionFrame>, IndexError> {
        let mut st =
            self.conn.prepare("SELECT cam_dx, cam_dy, mag, edges, entropy FROM motion ORDER BY frame").map_err(db)?;
        st.query_map([], |r| {
            Ok(MotionFrame {
                cam_dx: r.get(0)?,
                cam_dy: r.get(1)?,
                mag: r.get(2)?,
                edges: r.get(3)?,
                entropy: r.get(4)?,
            })
        })
        .map_err(db)?
        .collect::<Result<_, _>>()
        .map_err(db)
    }

    // ── tracks and the matte ────────────────────────────────────────────────────────────────

    pub fn put_tracks(tx: &Transaction<'_>, anchor: &str, samples: &[TrackSample]) -> Result<(), IndexError> {
        tx.execute("DELETE FROM tracks WHERE anchor = ?1", params![anchor]).map_err(db)?;
        let mut st = tx
            .prepare("INSERT INTO tracks (frame, anchor, x, y, w, h, conf) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")
            .map_err(db)?;
        for s in samples {
            st.execute(params![s.frame, anchor, s.rect[0], s.rect[1], s.rect[2], s.rect[3], s.conf]).map_err(db)?;
        }
        Ok(())
    }

    pub fn track(&self, anchor: &str, from: u32, to: u32) -> Result<Vec<TrackSample>, IndexError> {
        let mut st = self
            .conn
            .prepare(
                "SELECT frame, x, y, w, h, conf FROM tracks WHERE anchor = ?1 AND frame >= ?2 AND frame < ?3
                 ORDER BY frame",
            )
            .map_err(db)?;
        st.query_map(params![anchor, from, to], |r| {
            Ok(TrackSample { frame: r.get(0)?, rect: [r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?], conf: r.get(5)? })
        })
        .map_err(db)?
        .collect::<Result<_, _>>()
        .map_err(db)
    }

    /// The anchors with any samples.
    pub fn anchors(&self) -> Result<Vec<String>, IndexError> {
        let mut st = self.conn.prepare("SELECT DISTINCT anchor FROM tracks ORDER BY anchor").map_err(db)?;
        st.query_map([], |r| r.get(0)).map_err(db)?.collect::<Result<_, _>>().map_err(db)
    }

    /// Commit one lazily computed matte chunk (see [`crate::matte`]): its plane file and the
    /// stability of each of its frames, in one transaction.
    pub fn put_matte_chunk(&mut self, k: u32, version: u32, file: &str, frames: &[(u32, MatteFrame)]) -> Result<(), IndexError> {
        let tx = self.conn.transaction().map_err(db)?;
        {
            let mut st = tx
                .prepare("INSERT OR REPLACE INTO matte_frames (frame, flicker, coverage, unstable) VALUES (?1, ?2, ?3, ?4)")
                .map_err(db)?;
            for (i, f) in frames {
                st.execute(params![i, f.flicker, f.coverage, f.unstable]).map_err(db)?;
            }
        }
        tx.execute(
            "INSERT OR REPLACE INTO matte_chunks (k, version, file) VALUES (?1, ?2, ?3)",
            params![k, version, file],
        )
        .map_err(db)?;
        tx.commit().map_err(db)
    }

    /// Forget every matte chunk (their inputs changed); the files go too.
    pub fn clear_mattes(&self) -> Result<(), IndexError> {
        self.conn.execute_batch("DELETE FROM matte_chunks; DELETE FROM matte_frames;").map_err(db)?;
        let _ = std::fs::remove_dir_all(self.dir.join("matte"));
        Ok(())
    }

    /// The matte chunks computed so far at `version`: chunk index → plane file name.
    pub fn matte_chunks(&self, version: u32) -> Result<std::collections::BTreeMap<u32, String>, IndexError> {
        let mut st = self.conn.prepare("SELECT k, file FROM matte_chunks WHERE version = ?1").map_err(db)?;
        st.query_map(params![version], |r| Ok((r.get(0)?, r.get(1)?))).map_err(db)?.collect::<Result<_, _>>().map_err(db)
    }

    /// Stability of every matted frame (only the frames some chunk covers).
    pub fn matte_frames(&self) -> Result<std::collections::BTreeMap<u32, MatteFrame>, IndexError> {
        let mut st =
            self.conn.prepare("SELECT frame, flicker, coverage, unstable FROM matte_frames ORDER BY frame").map_err(db)?;
        st.query_map([], |r| Ok((r.get(0)?, MatteFrame { flicker: r.get(1)?, coverage: r.get(2)?, unstable: r.get(3)? })))
            .map_err(db)?
            .collect::<Result<_, _>>()
            .map_err(db)
    }

    // ── eyes ────────────────────────────────────────────────────────────────────────────────

    pub fn put_eyes(tx: &Transaction<'_>, rows: &[(String, String, String, String)]) -> Result<(), IndexError> {
        tx.execute("DELETE FROM eyes", []).map_err(db)?;
        let mut st =
            tx.prepare("INSERT INTO eyes (beat, source, text, cache_key) VALUES (?1, ?2, ?3, ?4)").map_err(db)?;
        for (b, s, t, k) in rows {
            st.execute(params![b, s, t, k]).map_err(db)?;
        }
        Ok(())
    }

    /// `(beat, source, text, cache key)` rows.
    pub fn eyes(&self) -> Result<Vec<(String, String, String, String)>, IndexError> {
        let mut st = self.conn.prepare("SELECT beat, source, text, cache_key FROM eyes ORDER BY beat").map_err(db)?;
        st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .map_err(db)?
            .collect::<Result<_, _>>()
            .map_err(db)
    }

    // ── beats ───────────────────────────────────────────────────────────────────────────────

    pub fn put_beats(
        tx: &Transaction<'_>,
        header: &BeatsHeader,
        beats: &[BeatRecord],
        zones: &[ZoneRow],
    ) -> Result<(), IndexError> {
        tx.execute("DELETE FROM beats", []).map_err(db)?;
        tx.execute("DELETE FROM zones", []).map_err(db)?;
        Self::set_meta(tx, "beats_header", &serde_json::to_string(header).map_err(db)?)?;
        let mut st = tx.prepare("INSERT INTO beats (idx, id, record) VALUES (?1, ?2, ?3)").map_err(db)?;
        for (i, b) in beats.iter().enumerate() {
            st.execute(params![i as i64, b.beat.as_str(), serde_json::to_string(b).map_err(db)?]).map_err(db)?;
        }
        let mut st = tx
            .prepare(
                "INSERT INTO zones (beat, name, x, y, w, h, area, contrast_light, contrast_dark)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
            )
            .map_err(db)?;
        for z in zones {
            st.execute(params![
                z.beat,
                z.name,
                z.rect[0],
                z.rect[1],
                z.rect[2],
                z.rect[3],
                z.area,
                z.contrast_light,
                z.contrast_dark
            ])
            .map_err(db)?;
        }
        Ok(())
    }

    pub fn beats(&self) -> Result<Vec<BeatRecord>, IndexError> {
        let mut st = self.conn.prepare("SELECT record FROM beats ORDER BY idx").map_err(db)?;
        let rows: Vec<String> = st.query_map([], |r| r.get(0)).map_err(db)?.collect::<Result<_, _>>().map_err(db)?;
        rows.iter().map(|r| serde_json::from_str(r).map_err(db)).collect()
    }

    pub fn beats_header(&self) -> Result<Option<BeatsHeader>, IndexError> {
        self.meta_json("beats_header")
    }

    // ── jobs (crash accounting, 02 §10) ─────────────────────────────────────────────────────

    /// Mark a job started; returns how many times a job for this media crashed before.
    pub fn job_started(&self, job: &str) -> Result<u32, IndexError> {
        // a job row left unfinished by an earlier worker is a crash
        self.conn
            .execute(
                "UPDATE jobs SET crashes = crashes + 1, finished = -1 WHERE finished IS NULL AND id != ?1",
                params![job],
            )
            .map_err(db)?;
        self.conn
            .execute("INSERT OR IGNORE INTO jobs (id, crashes, started) VALUES (?1, 0, ?2)", params![job, now()])
            .map_err(db)?;
        self.conn.query_row("SELECT COALESCE(SUM(crashes), 0) FROM jobs", [], |r| r.get(0)).map_err(db)
    }

    pub fn job_finished(&self, job: &str) -> Result<(), IndexError> {
        self.conn.execute("UPDATE jobs SET finished = ?2 WHERE id = ?1", params![job, now()]).map_err(db)?;
        Ok(())
    }
}

/// Write `bytes` to `path` atomically (temp file, then rename).
pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), IndexError> {
    let tmp = path.with_extension("part");
    std::fs::write(&tmp, bytes).map_err(db)?;
    std::fs::rename(&tmp, path).map_err(db)
}

/// Little-endian f32 samples to bytes.
#[must_use]
pub fn f32_bytes(s: &[f32]) -> Vec<u8> {
    s.iter().flat_map(|v| v.to_le_bytes()).collect()
}

/// Bytes to little-endian f32 samples.
#[must_use]
pub fn bytes_f32(b: &[u8]) -> Vec<f32> {
    b.as_chunks::<4>().0.iter().map(|c| f32::from_le_bytes(*c)).collect()
}
