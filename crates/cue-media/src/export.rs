//! The export path (01 §10): the same compiled graph the preview runs, rendered frame by frame at
//! full size, hardware-encoded with closed GOPs, with the audio lanes laid out on the cut, ducked,
//! loudness-normalised and limited.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Instant;

use cue_contracts::doc::node::Lane;
use cue_contracts::ids::{MediaRef, ResRef};
use cue_contracts::media::{CpuFrame, EncodeSettings, Quality, RateControl, VideoCodec};
use cue_contracts::time::Ticks;
use cue_contracts::traits::{EncodeReport, MediaError};
use cue_core::compositor::{Engine, Media, load_png};
use cue_core::solver::Tracks;
use cue_doc::ir::Ir;

use crate::audio::{MixSettings, RATE, Stereo, integrated_lufs, master, mix, true_peak_db};
use crate::ff::{Mp4Writer, VideoReader, read_audio};

/// Resolves media refs and resources to files (the blob store and the Resource DB own this).
pub trait Locator: Send + Sync {
    fn media(&self, m: &MediaRef) -> Option<PathBuf>;
    fn part_dir(&self, set: &ResRef) -> Option<PathBuf>;
    /// The subject matte for a media at a source time (index stage 6), R8.
    fn matte(&self, m: &MediaRef, src_t: Ticks) -> Option<CpuFrame>;
}

/// `Media` for the compositor, backed by real decoders (one per media file).
pub struct FileSource<'l> {
    pub locator: &'l dyn Locator,
    readers: Mutex<BTreeMap<String, VideoReader>>,
}

impl std::fmt::Debug for FileSource<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FileSource").finish_non_exhaustive()
    }
}

impl<'l> FileSource<'l> {
    #[must_use]
    pub fn new(locator: &'l dyn Locator) -> Self {
        Self { locator, readers: Mutex::new(BTreeMap::new()) }
    }
}

impl Media for FileSource<'_> {
    fn footage(&self, m: &MediaRef, src_t: Ticks) -> Option<CpuFrame> {
        let path = self.locator.media(m)?;
        let mut rs = self.readers.lock().ok()?;
        if !rs.contains_key(m.as_str()) {
            rs.insert(m.as_str().to_owned(), VideoReader::open(&path).ok()?);
        }
        rs.get_mut(m.as_str())?.frame_at(src_t).ok()
    }
    fn matte(&self, m: &MediaRef, src_t: Ticks) -> Option<CpuFrame> {
        self.locator.matte(m, src_t)
    }
    fn part_texture(&self, set: &ResRef, file: &str) -> Option<CpuFrame> {
        load_png(&self.locator.part_dir(set)?.join(file)).ok()
    }
}

/// Lay a lane's source audio onto the output timeline through the cut (voice follows its
/// source spans; music plays continuously from its own start).
#[must_use]
pub fn voice_on_cut(ir: &Ir, src: &Stereo) -> Stereo {
    let total = (ir.frames * ir.fps.ticks_per_frame()) as f64 / 240_000.0;
    let n = (total * f64::from(RATE)).round() as usize;
    let mut out = Stereo { s: vec![0.0; n * 2] };
    for b in &ir.beats {
        let o0 = b.span.start.sample().max(0) as usize;
        let s0 = b.src.start.sample().max(0) as usize;
        let len = (b.span.end.sample() - b.span.start.sample()).max(0) as usize;
        // 3 ms fades at every cut point: no clicks
        let fade = (RATE as usize * 3) / 1000;
        for i in 0..len {
            let (oi, si) = (o0 + i, s0 + i);
            if oi >= n || si * 2 + 1 >= src.s.len() {
                break;
            }
            let g = (i.min(len - 1 - i).min(fade) as f32 / fade as f32).min(1.0);
            out.s[oi * 2] = src.s[si * 2] * g;
            out.s[oi * 2 + 1] = src.s[si * 2 + 1] * g;
        }
    }
    out
}

/// Export settings at full resolution (01 §10): H.264, closed GOP, CQ.
#[must_use]
pub fn export_settings(ir: &Ir) -> EncodeSettings {
    EncodeSettings {
        codec: VideoCodec::H264,
        width: ir.canvas[0],
        height: ir.canvas[1],
        fps: ir.fps,
        ten_bit: false,
        rate: RateControl::Cq { q: 19 },
        gop: (ir.fps.as_f64() * 2.0).round() as u32,
        b_frames: 0,
        low_latency: false,
        closed_gop: true,
        rec709: true,
    }
}

/// Render and encode a whole IR. Returns the report and the hash of every rendered frame (the
/// determinism record: two exports compare frame hashes, not container bytes).
pub fn export(
    ir: &Ir,
    engine: &mut Engine,
    locator: &dyn Locator,
    tracks: &dyn Tracks,
    out: &Path,
    size: Option<(u32, u32)>,
    mix_set: &MixSettings,
) -> Result<(EncodeReport, Vec<String>), MediaError> {
    let started = Instant::now();
    let (w, h) = size.unwrap_or((ir.canvas[0], ir.canvas[1]));
    let mut settings = export_settings(ir);
    settings.width = w;
    settings.height = h;
    // audio: voice from the timeline source through the cut, music lanes from the start
    let mut voice = Stereo::default();
    let mut music = Stereo::default();
    let mut music_gain = 0.0;
    for a in &ir.audio {
        let Some(path) = locator.media(&a.media) else { continue };
        let pcm = read_audio(&path)?;
        match (a.lane, &a.id) {
            (Lane::Voice, None) => voice = voice_on_cut(ir, &pcm),
            (Lane::Music, _) | (Lane::Voice, Some(_)) => {
                music = pcm;
                music_gain = a.gain_db;
            }
        }
    }
    let n = voice.frames().max(1);
    music.s.resize(n * 2, 0.0);
    let (mixed, _) = mix(&voice, &music, music_gain, mix_set);
    let mastered = master(mixed, mix_set);
    let lufs = integrated_lufs(&mastered);
    let tp = true_peak_db(&mastered);
    let with_audio = !mastered.s.iter().all(|v| *v == 0.0);
    let mut writer = Mp4Writer::create(out, &settings, with_audio)?;
    let src = FileSource::new(locator);
    let mut hashes = Vec::with_capacity(ir.frames as usize);
    let spf = (f64::from(RATE) / ir.fps.as_f64()) as usize;
    for f in 0..ir.frames {
        let frame = engine.render_nv12(ir, f, w, h, &src, tracks).map_err(|e| MediaError::Encode(e.to_string()))?;
        hashes.push(frame.hash.to_string());
        let idr = f % i64::from(settings.gop) == 0;
        writer.push_nv12(&frame.pixels, idr)?;
        if with_audio {
            let a0 = (f as usize * spf * 2).min(mastered.s.len());
            let a1 = ((f as usize + 1) * spf * 2).min(mastered.s.len());
            writer.push_audio(&mastered.s[a0..a1])?;
        }
    }
    let (frames, backend) = writer.finish()?;
    let bytes = std::fs::metadata(out).map(|m| m.len()).unwrap_or(0);
    let _ = Quality::Export;
    Ok((
        EncodeReport {
            path: out.display().to_string(),
            bytes,
            frames,
            seconds: started.elapsed().as_secs_f64(),
            backend,
            loudness_lufs: if lufs.is_finite() { lufs } else { -70.0 },
            true_peak_db: tp,
        },
        hashes,
    ))
}
