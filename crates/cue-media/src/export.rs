//! The export path (01 §10): the same compiled graph the preview runs, rendered frame by frame at
//! full size, hardware-encoded with closed GOPs, with the audio lanes laid out on the cut, ducked,
//! loudness-normalised and limited.

use std::collections::{BTreeMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::mpsc::{Receiver, SyncSender, sync_channel};
use std::time::Instant;

use cue_contracts::doc::node::Lane;
use cue_contracts::ids::{MediaRef, ResRef};
use cue_contracts::media::{CpuFrame, EncodeSettings, RateControl, VideoCodec};
use cue_contracts::time::Ticks;
use cue_contracts::traits::{EncodeReport, MediaError};
use cue_core::compositor::{Engine, Frame, Media, Pending, load_png};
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

/// Frames the export decode ring reads ahead of the renderer (01 §13: 4 for export).
pub const EXPORT_RING: usize = 4;

type Decoded = (String, Ticks, Result<CpuFrame, MediaError>);

/// The decode ring (01 §13): a thread decodes the footage the plan will ask for, `EXPORT_RING`
/// frames ahead, so decoding overlaps rendering. A request the plan did not predict (a matte
/// node's own media, a skipped frame) falls back to a direct decode: the ring never changes
/// which pixels come back, only when they were decoded.
pub struct DecodeRing<'l> {
    rx: Mutex<Receiver<Decoded>>,
    buf: Mutex<VecDeque<Decoded>>,
    last: Mutex<Option<(String, Ticks, CpuFrame)>>,
    direct: FileSource<'l>,
}

impl std::fmt::Debug for DecodeRing<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DecodeRing").finish_non_exhaustive()
    }
}

/// The footage each output frame shows: `(media, source time)` in frame order, mirroring the
/// compositor's base-frame rule (the timeline source through the beat's source span).
#[must_use]
pub fn footage_plan(ir: &Ir) -> Vec<(MediaRef, Ticks)> {
    let Some(source) = ir.audio.iter().find(|a| a.id.is_none()).map(|a| a.media.clone()) else {
        return Vec::new();
    };
    let tpf = ir.fps.ticks_per_frame();
    (0..ir.frames)
        .map(|f| {
            let t = Ticks(f * tpf);
            let beat = ir.beats.iter().find(|b| b.span.contains(t)).or(ir.beats.last());
            (source.clone(), beat.map_or(t, |b| b.src.start + (t - b.span.start)))
        })
        .collect()
}

impl<'l> DecodeRing<'l> {
    /// Start the ring's decode thread inside `scope`.
    pub fn start<'s>(
        scope: &'s std::thread::Scope<'s, '_>,
        locator: &'l dyn Locator,
        plan: Vec<(MediaRef, Ticks)>,
        ahead: usize,
    ) -> DecodeRing<'l>
    where
        'l: 's,
    {
        let (tx, rx): (SyncSender<Decoded>, Receiver<Decoded>) = sync_channel(ahead.max(1));
        scope.spawn(move || {
            let mut readers: BTreeMap<String, VideoReader> = BTreeMap::new();
            let mut prev: Option<(String, Ticks)> = None;
            for (m, t) in plan {
                let key = (m.as_str().to_owned(), t);
                if prev.as_ref() == Some(&key) {
                    continue; // a held source frame: the consumer's `last` serves it
                }
                prev = Some(key);
                let res = match locator.media(&m) {
                    None => Err(MediaError::Open(format!("{m}: not located"))),
                    Some(path) => {
                        if !readers.contains_key(m.as_str()) {
                            match VideoReader::open(&path) {
                                Ok(r) => {
                                    readers.insert(m.as_str().to_owned(), r);
                                }
                                Err(e) => {
                                    if tx.send((m.as_str().to_owned(), t, Err(e))).is_err() {
                                        return;
                                    }
                                    continue;
                                }
                            }
                        }
                        match readers.get_mut(m.as_str()) {
                            Some(r) => r.frame_at(t),
                            None => Err(MediaError::Open(m.to_string())),
                        }
                    }
                };
                if tx.send((m.as_str().to_owned(), t, res)).is_err() {
                    return; // the consumer finished early
                }
            }
        });
        DecodeRing {
            rx: Mutex::new(rx),
            buf: Mutex::new(VecDeque::new()),
            last: Mutex::new(None),
            direct: FileSource::new(locator),
        }
    }

    fn take_ring(&self, m: &MediaRef, t: Ticks) -> Option<CpuFrame> {
        if let Ok(last) = self.last.lock()
            && let Some((lm, lt, f)) = last.as_ref()
            && lm == m.as_str()
            && *lt == t
        {
            return Some(f.clone());
        }
        let mut buf = self.buf.lock().ok()?;
        let rx = self.rx.lock().ok()?;
        loop {
            if let Some(i) = buf.iter().position(|(bm, bt, _)| bm == m.as_str() && *bt == t) {
                buf.drain(..i);
                let (bm, bt, res) = buf.pop_front()?;
                let f = res.ok()?;
                if let Ok(mut last) = self.last.lock() {
                    *last = Some((bm, bt, f.clone()));
                }
                return Some(f);
            }
            if buf.len() > EXPORT_RING * 2 {
                return None; // not in the plan's window
            }
            match rx.recv() {
                Ok(item) => buf.push_back(item),
                Err(_) => return None,
            }
        }
    }
}

impl Media for DecodeRing<'_> {
    fn footage(&self, m: &MediaRef, src_t: Ticks) -> Option<CpuFrame> {
        self.take_ring(m, src_t).or_else(|| self.direct.footage(m, src_t))
    }
    fn matte(&self, m: &MediaRef, src_t: Ticks) -> Option<CpuFrame> {
        self.direct.matte(m, src_t)
    }
    fn part_texture(&self, set: &ResRef, file: &str) -> Option<CpuFrame> {
        self.direct.part_texture(set, file)
    }
}

/// One unit of work for the encoder thread.
enum EncodeMsg {
    Video { frame: CpuFrame, idr: bool, index: i64 },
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

/// The mastered programme audio and its measurements.
#[derive(Debug, Clone)]
pub struct Programme {
    pub audio: Stereo,
    pub lufs: f64,
    pub true_peak_db: f64,
}

/// Lay out, duck, normalise and limit the audio lanes of an IR (01 §11): voice from the
/// timeline source through the cut, music lanes from their start. Lanes decode in parallel.
pub fn programme_audio(ir: &Ir, locator: &dyn Locator, mix_set: &MixSettings) -> Result<Programme, MediaError> {
    let lanes: Vec<(Lane, bool, f64, PathBuf)> = ir
        .audio
        .iter()
        .filter_map(|a| locator.media(&a.media).map(|p| (a.lane, a.id.is_none(), a.gain_db, p)))
        .collect();
    let decoded: Vec<Result<Stereo, MediaError>> = std::thread::scope(|sc| {
        let hs: Vec<_> = lanes.iter().map(|(_, _, _, p)| sc.spawn(move || read_audio(p))).collect();
        hs.into_iter()
            .map(|h| {
                h.join().unwrap_or_else(|_| {
                    Err(MediaError::Decode { at: Ticks::ZERO, msg: "audio decode thread panicked".into() })
                })
            })
            .collect()
    });
    let mut voice = Stereo::default();
    let mut music = Stereo::default();
    let mut music_gain = 0.0;
    for ((lane, timeline, gain, _), pcm) in lanes.iter().zip(decoded) {
        let pcm = pcm?;
        match (lane, timeline) {
            (Lane::Voice, true) => voice = voice_on_cut(ir, &pcm),
            (Lane::Music, _) | (Lane::Voice, false) => {
                music = pcm;
                music_gain = *gain;
            }
        }
    }
    let n = voice.frames().max(1);
    music.s.resize(n * 2, 0.0);
    let (mixed, _) = mix(&voice, &music, music_gain, mix_set);
    let audio = master(mixed, mix_set);
    let (lufs, tp) = std::thread::scope(|sc| {
        let l = sc.spawn(|| integrated_lufs(&audio));
        let tp = true_peak_db(&audio);
        (l.join().unwrap_or(f64::NEG_INFINITY), tp)
    });
    Ok(Programme { audio, lufs, true_peak_db: tp })
}

/// Render and encode a whole IR. Returns the report and the hash of every rendered frame (the
/// determinism record: two exports compare frame hashes, not container bytes).
///
/// Four stages overlap (01 §10): the decode ring reads ahead, the GPU renders frame N+1 while
/// frame N is read back, the encoder thread encodes frame N−1, and the programme audio is mixed
/// and mastered on its own thread, joining the encode as soon as it is ready.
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
    let prof = std::env::var_os("CUE_PROFILE").is_some();
    let (w, h) = size.unwrap_or((ir.canvas[0], ir.canvas[1]));
    let mut settings = export_settings(ir);
    settings.width = w;
    settings.height = h;
    let with_audio = ir.audio.iter().any(|a| locator.media(&a.media).is_some());
    let spf = (f64::from(RATE) / ir.fps.as_f64()) as usize;
    let gop = i64::from(settings.gop);
    let plan = footage_plan(ir);
    let (hashes, enc_result, prog) = std::thread::scope(|scope| -> Result<_, MediaError> {
        let ring = DecodeRing::start(scope, locator, plan, EXPORT_RING);
        let (atx, arx) = sync_channel::<Result<Programme, MediaError>>(1);
        let audio_job = scope.spawn(move || {
            let t = Instant::now();
            let p = programme_audio(ir, locator, mix_set);
            if prof {
                eprintln!("cue.export: audio ready after {:?}", t.elapsed());
            }
            let _ = atx.send(p.clone());
            p
        });
        let (etx, erx) = sync_channel::<EncodeMsg>(2);
        let settings_ref = &settings;
        let encoder = scope.spawn(move || -> Result<(u32, String), MediaError> {
            let t_open = Instant::now();
            let mut writer = Mp4Writer::create(out, settings_ref, with_audio)?;
            if prof {
                eprintln!("cue.encode: open {:?}", t_open.elapsed());
            }
            let mut audio: Option<Stereo> = None;
            let mut audio_upto = 0usize; // output frames whose audio is pushed
            let push_audio = |writer: &mut Mp4Writer, a: &Stereo, from: usize, to: usize| -> Result<(), MediaError> {
                let a0 = (from * spf * 2).min(a.s.len());
                let a1 = (to * spf * 2).min(a.s.len());
                if a1 > a0 { writer.push_audio(&a.s[a0..a1]) } else { Ok(()) }
            };
            let (mut busy, mut idle, mut n) = (std::time::Duration::ZERO, std::time::Duration::ZERO, 0u32);
            let mut t0 = Instant::now();
            while let Ok(EncodeMsg::Video { frame, idr, index }) = erx.recv() {
                idle += t0.elapsed();
                let t1 = Instant::now();
                writer.push_nv12(&frame, idr)?;
                if with_audio {
                    if audio.is_none()
                        && let Ok(p) = arx.try_recv()
                    {
                        audio = Some(p?.audio);
                    }
                    if let Some(a) = &audio {
                        push_audio(&mut writer, a, audio_upto, index as usize + 1)?;
                        audio_upto = index as usize + 1;
                    }
                }
                busy += t1.elapsed();
                n += 1;
                t0 = Instant::now();
            }
            if with_audio {
                if audio.is_none() {
                    let p = arx.recv().map_err(|_| MediaError::Encode("audio job ended without a result".into()))?;
                    audio = Some(p?.audio);
                }
                if let Some(a) = &audio {
                    push_audio(&mut writer, a, audio_upto, n as usize)?;
                }
            }
            if prof && n > 0 {
                eprintln!("cue.encode: {:?}/frame busy · {:?}/frame waiting for frames", busy / n, idle / n);
            }
            writer.finish()
        });
        let mut hashes = Vec::with_capacity(ir.frames as usize);
        let send = |fr: Frame, hashes: &mut Vec<String>| -> bool {
            hashes.push(fr.hash.to_string());
            let index = fr.index;
            let mut frame = fr.pixels;
            frame.desc.format = cue_contracts::media::PixelFormat::Nv12;
            etx.send(EncodeMsg::Video { frame, idr: index % gop == 0, index }).is_ok()
        };
        let mut in_flight: Option<Pending> = None;
        let mut render_err = None;
        for f in 0..ir.frames {
            let next = match engine.submit_nv12(ir, f, w, h, &ring, tracks) {
                Ok(p) => p,
                Err(e) => {
                    render_err = Some(MediaError::Encode(e.to_string()));
                    break;
                }
            };
            if let Some(prev) = in_flight.replace(next) {
                match engine.collect(prev) {
                    Ok(fr) => {
                        if !send(fr, &mut hashes) {
                            break;
                        }
                    }
                    Err(e) => {
                        render_err = Some(MediaError::Encode(e.to_string()));
                        break;
                    }
                }
            }
        }
        if render_err.is_none()
            && let Some(last) = in_flight.take()
        {
            match engine.collect(last) {
                Ok(fr) => {
                    send(fr, &mut hashes);
                }
                Err(e) => render_err = Some(MediaError::Encode(e.to_string())),
            }
        }
        drop(etx);
        let enc = encoder.join().map_err(|_| MediaError::Encode("encoder thread panicked".into()))?;
        let prog = audio_job.join().map_err(|_| MediaError::Encode("audio thread panicked".into()))?;
        if let Some(e) = render_err {
            return Err(e);
        }
        Ok((hashes, enc, prog))
    })?;
    let (frames, backend) = enc_result?;
    let prog = prog?;
    if prof {
        eprintln!("cue.export: total {:?}", started.elapsed());
    }
    let bytes = std::fs::metadata(out).map(|m| m.len()).unwrap_or(0);
    Ok((
        EncodeReport {
            path: out.display().to_string(),
            bytes,
            frames,
            seconds: started.elapsed().as_secs_f64(),
            backend,
            loudness_lufs: if prog.lufs.is_finite() { prog.lufs } else { -70.0 },
            true_peak_db: prog.true_peak_db,
        },
        hashes,
    ))
}
