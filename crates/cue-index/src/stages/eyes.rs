//! Stage 7: the eyes layer (02 §7).
//!
//! One structured call per shot to the eyes provider (Antigravity over ACP by default, the
//! Gemini API or Groq with a key; `CUE_EYES=acp|gemini-api|groq` picks one), with the proxy sampled at 2 fps and the shot's beats as text, so the
//! answer comes back keyed by beat. Answers are cached under `hash(media, provider, model,
//! prompt_version, shot span)` and never re-asked unless one of those changes.
//!
//! The eyes layer is one field among many: when no provider is reachable (offline, out of quota,
//! signed out), every beat gets `eyes local="…"` from local detectors over the stage-6 tracks
//! (raised hands, pointing, open palms from the hand and shoulder boxes; leaning in or back from
//! the growth of the face box), and `eyes_upgrade` is set so a later run re-asks the provider
//! and silently upgrades those beats. An answer that stays invalid after the repair turn marks
//! the shot's beats `failed`.
//!
//! Props come back as a box on one named frame; each becomes a `prop.<name>` track by
//! normalised cross-correlation of that patch over the shot's frames.

use std::collections::{BTreeMap, HashMap};

use async_trait::async_trait;
use cue_contracts::critic::{ClipRef, ShotsAnswer, ShotsRequest};
use cue_contracts::index::{StageId, TrackSample};
use cue_contracts::traits::{EyesError, EyesProvider, IndexError, IndexStage, ProgressSink, StageContext};
use cue_media::ff;
use sha2::{Digest, Sha256};

use super::beats::{Seg, segment};
use super::probe::PROXY;
use super::shots::{analysis_plane, frame_count, proxy_info};
use super::{check, store};
use crate::eyes::{AcpEyes, GeminiApiEyes, GroqEyes};
use crate::store::{Shot, Store, Word};
use crate::vision::Plane;

/// Bump when the prompt or the answer schema changes: every cached answer is re-asked.
pub const PROMPT_VERSION: u32 = 1;
/// Frames per second sent to the provider (02 §7).
pub const EYES_FPS: f64 = 2.0;
/// Cross-correlation below which a prop is lost on a frame.
const NCC_MIN: f32 = 0.55;

/// The eyes providers, in fallback order, as the environment configures them:
/// `CUE_OFFLINE=1` or `CUE_EYES=local` → none (local detectors only); otherwise Antigravity
/// when `agy` is installed, then the Gemini API when `GEMINI_API_KEY` is set.
#[must_use]
pub fn providers_from_env() -> Vec<Box<dyn EyesProvider>> {
    let off = std::env::var("CUE_OFFLINE").is_ok_and(|v| v == "1")
        || std::env::var("CUE_EYES").is_ok_and(|v| v.eq_ignore_ascii_case("local"));
    if off {
        return Vec::new();
    }
    let mut v: Vec<Box<dyn EyesProvider>> = Vec::new();
    let want = std::env::var("CUE_EYES").unwrap_or_default().to_ascii_lowercase();
    let only = |name: &str| want.is_empty() || want == name;
    if only("acp")
        && let Some(a) = AcpEyes::detect()
    {
        v.push(Box::new(a));
    }
    if only("gemini-api")
        && let Some(g) = GeminiApiEyes::from_env()
    {
        v.push(Box::new(g));
    }
    if only("groq")
        && let Some(g) = GroqEyes::from_env()
    {
        v.push(Box::new(g));
    }
    v
}

/// The stage.
pub struct Eyes {
    pub providers: Vec<Box<dyn EyesProvider>>,
}

impl std::fmt::Debug for Eyes {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Eyes").field("providers", &self.providers.iter().map(|p| p.id()).collect::<Vec<_>>()).finish()
    }
}

/// One beat's eyes row: `(beat, source, text, cache key)`.
type Row = (String, String, String, String);

fn cache_key(media: &str, provider: &str, shot: &Shot) -> String {
    let mut h = Sha256::new();
    h.update(format!("{media}|{provider}|v{PROMPT_VERSION}|{:.3}-{:.3}", shot.start, shot.end));
    h.finalize().iter().take(12).map(|b| format!("{b:02x}")).collect()
}

/// The beats of a shot: those whose midpoint falls in it.
fn beats_in<'a>(segs: &'a [Seg], shot: &Shot) -> Vec<&'a Seg> {
    segs.iter().filter(|s| (shot.start..shot.end).contains(&(0.5 * (s.start + s.end)))).collect()
}

fn beat_line(s: &Seg, words: &[Word]) -> String {
    let text: Vec<&str> = words[s.words.clone()].iter().map(|w| w.text.as_str()).collect();
    format!("{} {:.2}-{:.2} \"{}\"", s.id.as_str(), s.start, s.end, text.join(" "))
}

/// The beat's eyes text from the provider answer, in the spec's register:
/// `leans in, raises right index finger at ATTENTION; holds a coffee mug in left hand`.
#[must_use]
pub fn answer_text(a: &ShotsAnswer, beat: &str) -> String {
    let mut parts: Vec<String> = Vec::new();
    if let Some(b) = a.beats.iter().find(|b| b.beat.as_str() == beat) {
        let g: Vec<String> = b
            .gestures
            .iter()
            .map(|g| match &g.word {
                Some(w) if !w.trim().is_empty() => format!("{} at {}", g.kind.trim(), w.trim().to_uppercase()),
                _ => g.kind.trim().to_owned(),
            })
            .collect();
        if !g.is_empty() {
            parts.push(g.join(", "));
        }
        if !b.expressions.is_empty() {
            parts.push(b.expressions.join(", "));
        }
        if !b.on_screen_text.is_empty() {
            parts.push(format!("text on screen: {}", b.on_screen_text.join(" / ")));
        }
    }
    let props: Vec<String> = a.props.iter().filter(|p| p.beat.as_str() == beat).map(|p| format!("shows {}", p.name)).collect();
    if !props.is_empty() {
        parts.push(props.join(", "));
    }
    if parts.is_empty() {
        parts.push(a.scene.clone());
    }
    parts.join("; ").replace('"', "'")
}

/// `prop.<kebab>` for a prop name (anchor segments are kebab-case).
#[must_use]
pub fn prop_anchor(name: &str) -> String {
    let slug: String = name
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect::<String>()
        .split('-')
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    match slug.chars().next() {
        None => "prop.object".into(),
        Some(c) if c.is_ascii_digit() => format!("prop.n{slug}"),
        Some(_) => format!("prop.{slug}"),
    }
}

// ── local detectors ─────────────────────────────────────────────────────────────────────────

fn center(r: &[f32; 4]) -> (f32, f32) {
    (r[0] + 0.5 * r[2], r[1] + 0.5 * r[3])
}

/// Per-frame boxes of an anchor, keyed by frame (confident samples only).
type Boxes = BTreeMap<u32, [f32; 4]>;

fn boxes(st: &Store, anchor: &str, f0: u32, f1: u32) -> Result<Boxes, IndexError> {
    Ok(st.track(anchor, f0, f1)?.into_iter().filter(|s| s.conf >= 0.5).map(|s| (s.frame, s.rect)).collect())
}

/// What the local detectors see in one beat (02 §7 fallback).
#[derive(Debug, Clone, PartialEq, Default)]
pub struct LocalSight {
    pub notes: Vec<String>,
}

/// The word spoken at time `t`, upper-cased.
fn word_at(words: &[Word], seg: &Seg, t: f64) -> Option<String> {
    words[seg.words.clone()]
        .iter()
        .min_by(|a, b| {
            let d = |w: &Word| if (w.start..=w.end).contains(&t) { 0.0 } else { (w.start - t).abs().min((w.end - t).abs()) };
            d(a).total_cmp(&d(b))
        })
        .map(|w| w.text.trim_matches(|c: char| !c.is_alphanumeric() && c != '\'').to_uppercase())
}

/// Gestures from the hand, shoulder and face boxes over one beat.
pub fn local_sight(st: &Store, seg: &Seg, words: &[Word], fps: f64) -> Result<LocalSight, IndexError> {
    let f0 = (seg.start * fps).floor().max(0.0) as u32;
    let f1 = (seg.end * fps).ceil() as u32 + 1;
    let hl = boxes(st, "subject.hand.l", f0, f1)?;
    let hr = boxes(st, "subject.hand.r", f0, f1)?;
    let sl = boxes(st, "subject.shoulder.l", f0, f1)?;
    let sr = boxes(st, "subject.shoulder.r", f0, f1)?;
    let face = boxes(st, "subject.face", f0, f1)?;
    let frames = (f1 - f0).max(1) as f32;
    let mut out = LocalSight::default();
    let at = |f: u32| f64::from(f) / fps;

    // raised hand / pointing, per side: (raised frames, pointing frames, frame of the extreme)
    for (side, hand) in [("left", &hl), ("right", &hr)] {
        let (mut raised, mut point) = (0u32, 0u32);
        let mut top: Option<(u32, f32)> = None;
        let mut far: Option<(u32, f32)> = None;
        for (f, h) in hand {
            let (Some(a), Some(b)) = (sl.get(f), sr.get(f)) else { continue };
            let (ax, ay) = center(a);
            let (bx, by) = center(b);
            let width = (ax - bx).abs().max(0.02);
            let (hx, hy) = center(h);
            let shoulder_y = 0.5 * (ay + by);
            let mid_x = 0.5 * (ax + bx);
            if hy < shoulder_y - 0.15 * width {
                raised += 1;
                if top.is_none_or(|(_, y)| hy < y) {
                    top = Some((*f, hy));
                }
            }
            let reach = (hx - mid_x).abs() / width;
            if reach > 1.3 && hy < shoulder_y + 0.9 * width {
                point += 1;
                if far.is_none_or(|(_, r)| reach > r) {
                    far = Some((*f, reach));
                }
            }
        }
        if raised as f32 / frames >= 0.2
            && let Some((f, _)) = top
        {
            out.notes.push(match word_at(words, seg, at(f)) {
                Some(w) => format!("raises {side} hand at {w}"),
                None => format!("raises {side} hand"),
            });
        } else if point as f32 / frames >= 0.2
            && let Some((f, _)) = far
        {
            out.notes.push(match word_at(words, seg, at(f)) {
                Some(w) => format!("points {side} at {w}"),
                None => format!("points {side}"),
            });
        }
    }

    // open palms: both hands out wide at chest height or above
    let mut wide = 0u32;
    let mut widest: Option<(u32, f32)> = None;
    for (f, a) in &hl {
        let (Some(b), Some(s1), Some(s2)) = (hr.get(f), sl.get(f), sr.get(f)) else { continue };
        let sw = (center(s1).0 - center(s2).0).abs().max(0.02);
        let span = (center(a).0 - center(b).0).abs() / sw;
        let chest = 0.5 * (center(s1).1 + center(s2).1) + 1.2 * sw;
        if span > 1.8 && center(a).1 < chest && center(b).1 < chest {
            wide += 1;
            if widest.is_none_or(|(_, s)| span > s) {
                widest = Some((*f, span));
            }
        }
    }
    if wide as f32 / frames >= 0.2
        && let Some((f, _)) = widest
    {
        out.notes.push(match word_at(words, seg, at(f)) {
            Some(w) => format!("opens palms at {w}"),
            None => "opens palms".into(),
        });
    }

    // lean: the face box grows (in) or shrinks (back) across the beat
    if face.len() >= 6 {
        let v: Vec<f32> = face.values().map(|r| r[3]).collect();
        let k = (v.len() / 3).max(1);
        let a = v[..k].iter().sum::<f32>() / k as f32;
        let b = v[v.len() - k..].iter().sum::<f32>() / k as f32;
        let r = b / a.max(1e-3);
        if r > 1.12 {
            out.notes.insert(0, "leans in".into());
        } else if r < 0.89 {
            out.notes.insert(0, "leans back".into());
        }
    }
    Ok(out)
}

// ── prop tracks ─────────────────────────────────────────────────────────────────────────────

/// Normalised cross-correlation of `tpl` placed at `(x, y)` in `p`.
fn ncc(p: &Plane, tpl: &Plane, x: isize, y: isize) -> f32 {
    let n = (tpl.w * tpl.h) as f32;
    let (mut sa, mut sb, mut saa, mut sbb, mut sab) = (0f32, 0f32, 0f32, 0f32, 0f32);
    for ty in 0..tpl.h {
        for tx in 0..tpl.w {
            let a = p.at(x + tx as isize, y + ty as isize);
            let b = tpl.v[ty * tpl.w + tx];
            sa += a;
            sb += b;
            saa += a * a;
            sbb += b * b;
            sab += a * b;
        }
    }
    let cov = sab - sa * sb / n;
    let va = (saa - sa * sa / n).max(0.0);
    let vb = (sbb - sb * sb / n).max(0.0);
    if va < 1e-6 || vb < 1e-6 { 0.0 } else { cov / (va * vb).sqrt() }
}

fn crop(p: &Plane, x: usize, y: usize, w: usize, h: usize) -> Plane {
    let mut out = Plane::new(w, h);
    for yy in 0..h {
        for xx in 0..w {
            out.v[yy * w + xx] = p.at((x + xx) as isize, (y + yy) as isize);
        }
    }
    out
}

/// Track a normalised box from frame `seed` across `planes` (the shot's analysis planes,
/// indexed from `first`), searching around the last position.
#[must_use]
pub fn track_patch(planes: &[Plane], first: u32, seed: u32, rect: [f64; 4]) -> Vec<TrackSample> {
    let Some(p0) = planes.get(seed.saturating_sub(first) as usize) else { return Vec::new() };
    let (w, h) = (p0.w as f64, p0.h as f64);
    let bw = ((rect[2] * w).round() as usize).clamp(4, p0.w);
    let bh = ((rect[3] * h).round() as usize).clamp(4, p0.h);
    let x0 = ((rect[0] * w).round() as usize).min(p0.w - bw);
    let y0 = ((rect[1] * h).round() as usize).min(p0.h - bh);
    // the template, at most ~24 px on its long side for speed
    let step = (bw.max(bh) / 24).max(1);
    let tpl = crop(p0, x0, y0, bw, bh).down(step);
    let small: Vec<Plane> = planes.iter().map(|p| p.down(step)).collect();
    let radius = (tpl.w.max(tpl.h) as isize / 2).max(3);
    let mut out = vec![None; planes.len()];
    let s = seed.saturating_sub(first) as usize;
    out[s] = Some(TrackSample {
        frame: seed,
        rect: [rect[0] as f32, rect[1] as f32, rect[2] as f32, rect[3] as f32],
        conf: 1.0,
    });
    for dir in [1isize, -1] {
        let (mut cx, mut cy) = ((x0 / step) as isize, (y0 / step) as isize);
        let mut k = s as isize + dir;
        while k >= 0 && (k as usize) < small.len() {
            let p = &small[k as usize];
            let mut best = (f32::MIN, cx, cy);
            for dy in -radius..=radius {
                for dx in -radius..=radius {
                    let (x, y) = (cx + dx, cy + dy);
                    if x < 0 || y < 0 || x as usize + tpl.w > p.w || y as usize + tpl.h > p.h {
                        continue;
                    }
                    let c = ncc(p, &tpl, x, y);
                    if c > best.0 {
                        best = (c, x, y);
                    }
                }
            }
            if best.0 < NCC_MIN {
                break;
            }
            (cx, cy) = (best.1, best.2);
            out[k as usize] = Some(TrackSample {
                frame: first + k as u32,
                rect: [
                    (cx as f64 * step as f64 / w) as f32,
                    (cy as f64 * step as f64 / h) as f32,
                    rect[2] as f32,
                    rect[3] as f32,
                ],
                conf: best.0,
            });
            k += dir;
        }
    }
    out.into_iter().flatten().collect()
}

// ── the stage ───────────────────────────────────────────────────────────────────────────────

/// What one shot's eyes came to.
enum Outcome {
    Answer { key: String, answer: ShotsAnswer },
    Failed { key: String, error: String },
    Local,
}

impl Eyes {
    fn ask(&self, req: &ShotsRequest, media: &str, shot: &Shot, st: &Store) -> Result<Outcome, IndexError> {
        for p in &self.providers {
            let key = cache_key(media, p.id(), shot);
            if let Some(answer) = st.meta_json::<ShotsAnswer>(&format!("eyes_answer.{key}"))? {
                return Ok(Outcome::Answer { key, answer });
            }
            match pollster::block_on(p.describe_shots(req.clone())) {
                Ok(answer) => return Ok(Outcome::Answer { key, answer }),
                Err(EyesError::InvalidJson(e)) => return Ok(Outcome::Failed { key, error: e }),
                // quota, sign-in, offline, provider trouble: the next provider, then local
                Err(_) => {}
            }
        }
        Ok(Outcome::Local)
    }
}

#[async_trait]
impl IndexStage for Eyes {
    fn id(&self) -> StageId {
        StageId::Eyes
    }

    fn models(&self) -> &[&'static str] {
        &[]
    }

    /// Done, unless some beats fell back to local and a provider is configured now: then the
    /// stage runs again to upgrade them (02 §7).
    fn is_done(&self, ctx: &StageContext) -> bool {
        Store::open(&ctx.index_dir).is_ok_and(|s| {
            s.is_done(StageId::Eyes)
                && (self.providers.is_empty() || s.meta("eyes_upgrade").ok().flatten().as_deref() != Some("1"))
        })
    }

    #[allow(clippy::too_many_lines)]
    async fn run(&self, ctx: &StageContext, progress: &dyn ProgressSink) -> Result<(), IndexError> {
        let mut st = store(ctx)?;
        let (info, fps) = proxy_info(&st)?;
        let n = frame_count(&info, fps) as u32;
        let rate = fps.as_f64();
        let words = st.words()?;
        let segs = segment(&st)?;
        let shots = st.shots()?;
        let media = ctx.media_hash.to_string();
        let proxy = st.file(PROXY).to_string_lossy().into_owned();
        let mut rows: Vec<Row> = Vec::new();
        let mut answers: Vec<(String, ShotsAnswer)> = Vec::new();
        let mut scenes: Vec<(u32, String)> = Vec::new();
        let mut props: Vec<(String, Vec<TrackSample>)> = Vec::new();
        let mut upgrade = false;
        let mut reader = ff::VideoReader::open(&st.file(PROXY)).map_err(|e| IndexError::Media(e.to_string()))?;
        for (k, shot) in shots.iter().enumerate() {
            check(progress)?;
            let beats = beats_in(&segs, shot);
            if beats.is_empty() {
                continue;
            }
            let req = ShotsRequest {
                shot: format!("s{:02}", shot.idx + 1),
                clip: ClipRef { path: proxy.clone(), fps: EYES_FPS, start_s: shot.start, end_s: shot.end },
                beats: beats.iter().map(|s| beat_line(s, &words)).collect(),
                prompt_version: PROMPT_VERSION,
            };
            match self.ask(&req, &media, shot, &st)? {
                Outcome::Answer { key, answer } => {
                    for b in &beats {
                        rows.push((b.id.as_str().to_owned(), "provider".into(), answer_text(&answer, b.id.as_str()), key.clone()));
                    }
                    scenes.push((shot.idx, answer.scene.clone()));
                    // props: track each from its named frame over the shot
                    let f0 = (shot.start * rate).round() as u32;
                    let f1 = ((shot.end * rate).round() as u32).min(n);
                    if !answer.props.is_empty() && f1 > f0 {
                        let mut planes = Vec::with_capacity((f1 - f0) as usize);
                        for f in f0..f1 {
                            let fr = reader.frame_at(fps.frame_start(i64::from(f))).map_err(|e| IndexError::Media(e.to_string()))?;
                            planes.push(analysis_plane(&fr));
                        }
                        for p in &answer.props {
                            let seed = ((p.frame_s * rate).round() as u32).clamp(f0, f1 - 1);
                            props.push((prop_anchor(&p.name), track_patch(&planes, f0, seed, p.rect)));
                        }
                    }
                    answers.push((key, answer));
                }
                Outcome::Failed { key, error } => {
                    for b in &beats {
                        rows.push((b.id.as_str().to_owned(), "failed".into(), error.chars().take(200).collect(), key.clone()));
                    }
                }
                Outcome::Local => {
                    upgrade = true;
                    for b in &beats {
                        let sight = local_sight(&st, b, &words, rate)?;
                        let text = if sight.notes.is_empty() { "no clear gesture".into() } else { sight.notes.join(", ") };
                        rows.push((b.id.as_str().to_owned(), "local".into(), text, "local".into()));
                    }
                }
            }
            progress.progress(StageId::Eyes, 100.0 * (k + 1) as f64 / shots.len().max(1) as f64);
        }
        // beats outside every shot (none in practice) still get a local note
        let seen: std::collections::HashSet<String> = rows.iter().map(|r| r.0.clone()).collect();
        for s in &segs {
            if !seen.contains(s.id.as_str()) {
                let sight = local_sight(&st, s, &words, rate)?;
                let text = if sight.notes.is_empty() { "no clear gesture".into() } else { sight.notes.join(", ") };
                rows.push((s.id.as_str().to_owned(), "local".into(), text, "local".into()));
            }
        }
        // merge prop sightings of one name across shots
        let mut merged: HashMap<String, Vec<TrackSample>> = HashMap::new();
        for (a, s) in props {
            merged.entry(a).or_default().extend(s);
        }
        st.commit_stage(StageId::Eyes, |tx| {
            Store::put_eyes(tx, &rows)?;
            tx.execute("DELETE FROM tracks WHERE anchor LIKE 'prop.%'", []).map_err(|e| IndexError::Storage(e.to_string()))?;
            for (anchor, mut samples) in merged {
                samples.sort_by_key(|s| s.frame);
                samples.dedup_by_key(|s| s.frame);
                Store::put_tracks(tx, &anchor, &samples)?;
            }
            for (key, a) in &answers {
                Store::set_meta(tx, &format!("eyes_answer.{key}"), &serde_json::to_string(a).map_err(|e| IndexError::Storage(e.to_string()))?)?;
            }
            Store::set_meta(tx, "eyes_scenes", &serde_json::to_string(&scenes).map_err(|e| IndexError::Storage(e.to_string()))?)?;
            Store::set_meta(tx, "eyes_upgrade", if upgrade { "1" } else { "0" })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use cue_contracts::critic::{BeatEyes, Gesture, PropSighting};
    use cue_contracts::ids::BeatId;

    #[test]
    fn answer_text_reads_like_the_spec() {
        let b = BeatId::parse("b07").unwrap();
        let a = ShotsAnswer {
            beats: vec![BeatEyes {
                beat: b.clone(),
                gestures: vec![
                    Gesture { kind: "leans in".into(), beat: b.clone(), word: None },
                    Gesture { kind: "raises right index finger".into(), beat: b.clone(), word: Some("attention".into()) },
                ],
                expressions: vec![],
                on_screen_text: vec![],
            }],
            props: vec![PropSighting { name: "coffee mug".into(), beat: b, frame_s: 1.0, rect: [0.1, 0.5, 0.2, 0.2] }],
            scene: "kitchen, one speaker".into(),
        };
        assert_eq!(answer_text(&a, "b07"), "leans in, raises right index finger at ATTENTION; shows coffee mug");
        assert_eq!(answer_text(&a, "b08"), "kitchen, one speaker");
        assert_eq!(prop_anchor("Coffee Mug!"), "prop.coffee-mug");
        assert!(cue_contracts::ids::Anchor::parse(&prop_anchor("Coffee Mug!")).is_ok());
    }

    #[test]
    fn a_patch_is_followed_across_frames() {
        // a bright textured square drifting 2 px right per frame over a gradient
        let (w, h) = (120usize, 80usize);
        let planes: Vec<Plane> = (0..10)
            .map(|k| {
                let mut p = Plane::new(w, h);
                for y in 0..h {
                    for x in 0..w {
                        p.v[y * w + x] = x as f32 / w as f32 * 0.3;
                    }
                }
                for y in 30..46 {
                    for x in 0..16 {
                        p.v[y * w + 20 + 2 * k + x] = if (x / 4 + y / 4) % 2 == 0 { 0.95 } else { 0.6 };
                    }
                }
                p
            })
            .collect();
        let rect = [20.0 / w as f64, 30.0 / h as f64, 16.0 / w as f64, 16.0 / h as f64];
        let t = track_patch(&planes, 100, 100, rect);
        assert_eq!(t.len(), 10);
        let last = t.last().unwrap();
        assert_eq!(last.frame, 109);
        assert!((last.rect[0] * w as f32 - 38.0).abs() <= 1.0, "{:?}", last.rect);
        assert!(last.conf > 0.9);
    }
}
