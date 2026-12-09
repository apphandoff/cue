//! The export path (01 §10): the same compiled graph the preview runs, rendered frame by frame at
//! full size, hardware-encoded with closed GOPs, with the audio lanes laid out on the cut, ducked,
//! loudness-normalised and limited.

use std::collections::{BTreeMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::mpsc::{Receiver, SyncSender, sync_channel};
use std::time::Instant;

use cue_contracts::doc::node::Lane;
use cue_contracts::ids::{ContentHash, MediaRef, ResRef};
use cue_contracts::media::{CpuFrame, EncodeSettings, RateControl, VideoCodec};
use cue_contracts::time::Ticks;
use cue_contracts::traits::{EncodeReport, MediaError};
use cue_core::compositor::{Engine, Frame, Media, Pending, load_png};
use cue_core::solver::Tracks;
use cue_core::tiles::InputIdentity;
use cue_doc::ir::Ir;

use crate::audio::{MixSettings, RATE, Stereo, integrated_lufs, master, mix, true_peak_db};
use crate::ff::{Mp4Writer, RawPacket, VideoReader, read_audio};

/// Resolves media refs and resources to files (the blob store and the Resource DB own this).
pub trait Locator: Send + Sync {
    fn media(&self, m: &MediaRef) -> Option<PathBuf>;
    fn part_dir(&self, set: &ResRef) -> Option<PathBuf>;
    /// The subject matte for a media at a source time (index stage 6), R8.
    fn matte(&self, m: &MediaRef, src_t: Ticks) -> Option<CpuFrame>;
    /// Relative inverse depth for a media at a source time (index stage 6), R8, near = 255.
    fn depth(&self, m: &MediaRef, src_t: Ticks) -> Option<CpuFrame>;
    /// The media's identity: its content hash (blob refs carry it; the index records it for
    /// space media). The tile cache keys frames by it.
    fn identity(&self, m: &MediaRef) -> Option<ContentHash>;
}

/// A file identity without reading the file: a `blob:` ref is its own content hash; a space file
/// is identified by `(path, length, mtime)` until the index has hashed its content.
#[must_use]
pub fn file_identity(m: &MediaRef, path: &Path) -> Option<ContentHash> {
    if let Some(h) = m.as_str().strip_prefix("blob:") {
        return Some(ContentHash::of(h.as_bytes()));
    }
    let md = std::fs::metadata(path).ok()?;
    let mt = md.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_nanos();
    Some(ContentHash::of(format!("{}|{}|{mt}", path.display(), md.len()).as_bytes()))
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

impl InputIdentity for FileSource<'_> {
    fn media_identity(&self, m: &MediaRef) -> Option<ContentHash> {
        self.locator.identity(m)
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
    fn depth(&self, m: &MediaRef, src_t: Ticks) -> Option<CpuFrame> {
        self.locator.depth(m, src_t)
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

impl InputIdentity for DecodeRing<'_> {
    fn media_identity(&self, m: &MediaRef) -> Option<ContentHash> {
        self.direct.media_identity(m)
    }
}

impl Media for DecodeRing<'_> {
    fn footage(&self, m: &MediaRef, src_t: Ticks) -> Option<CpuFrame> {
        self.take_ring(m, src_t).or_else(|| self.direct.footage(m, src_t))
    }
    fn matte(&self, m: &MediaRef, src_t: Ticks) -> Option<CpuFrame> {
        self.direct.matte(m, src_t)
    }
    fn depth(&self, m: &MediaRef, src_t: Ticks) -> Option<CpuFrame> {
        self.direct.depth(m, src_t)
    }
    fn part_texture(&self, set: &ResRef, file: &str) -> Option<CpuFrame> {
        self.direct.part_texture(set, file)
    }
}

/// One unit of work for the encoder thread.
enum EncodeMsg {
    Video {
        frame: CpuFrame,
        idr: bool,
        index: i64,
    },
    /// Stream-copy a cached closed GOP covering output frames `first..first+frames`.
    Splice {
        packets: Vec<RawPacket>,
        first: i64,
        frames: u32,
    },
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

/// What an export did, beyond the contract's report.
#[derive(Debug, Clone)]
pub struct ExportOutcome {
    pub report: EncodeReport,
    /// The determinism record: every frame's hash, in order.
    pub hashes: Vec<String>,
    /// Frames rendered and encoded this time.
    pub rendered: u32,
    /// Frames stream-copied from the encoded-GOP cache.
    pub spliced: u32,
}

/// The encoded-GOP cache (01 §10): a closed GOP's packets and frame hashes, keyed by the frame
/// keys of its frames and everything that shapes the bitstream (settings, encoder, driver). A
/// re-export after a one-beat change re-renders only the GOPs that beat touches and splices
/// the rest at their IDR boundaries.
#[derive(Debug, Clone)]
pub struct GopCache {
    pub dir: PathBuf,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct GopEntry {
    hashes: Vec<String>,
    packets: Vec<RawPacket>,
    lens: Vec<usize>,
}

impl GopCache {
    fn key(settings: &EncodeSettings, encoder: &str, driver: &str, keys: &[ContentHash]) -> ContentHash {
        let mut h = blake3::Hasher::new();
        h.update(format!("{settings:?}|{encoder}|{driver}").as_bytes());
        for k in keys {
            h.update(k.as_str().as_bytes());
        }
        ContentHash::of(h.finalize().as_bytes())
    }

    fn load(&self, key: &ContentHash) -> Option<(Vec<String>, Vec<RawPacket>)> {
        let meta = std::fs::read(self.dir.join(format!("{key}.json"))).ok()?;
        let bin = std::fs::read(self.dir.join(format!("{key}.bin"))).ok()?;
        let mut e: GopEntry = serde_json::from_slice(&meta).ok()?;
        let mut at = 0usize;
        for (p, n) in e.packets.iter_mut().zip(&e.lens) {
            p.data = bin.get(at..at + n)?.to_vec();
            at += n;
        }
        (at == bin.len()).then_some((e.hashes, e.packets))
    }

    fn store(&self, key: &ContentHash, hashes: Vec<String>, packets: Vec<RawPacket>) -> Result<(), MediaError> {
        std::fs::create_dir_all(&self.dir).map_err(err)?;
        let lens = packets.iter().map(|p| p.data.len()).collect();
        let bin: Vec<u8> = packets.iter().flat_map(|p| p.data.iter().copied()).collect();
        let meta = serde_json::to_vec(&GopEntry { hashes, packets, lens }).map_err(err)?;
        // the payload first, the index last: a torn write is a miss, never a corrupt splice
        std::fs::write(self.dir.join(format!("{key}.bin")), bin).map_err(err)?;
        std::fs::write(self.dir.join(format!("{key}.json")), meta).map_err(err)
    }
}

fn err(e: impl std::fmt::Display) -> MediaError {
    MediaError::Io(e.to_string())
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
    export_with(ir, engine, locator, tracks, out, size, mix_set, None).map(|o| (o.report, o.hashes))
}

/// [`export`] with an encoded-GOP cache.
///
/// Four stages overlap (01 §10): the decode ring reads ahead, the GPU renders frame N+1 while
/// frame N is read back, the encoder thread encodes frame N−1, and the programme audio is mixed
/// and mastered on its own thread, joining the encode as soon as it is ready. GOPs whose frames
/// are all unchanged since a cached export are stream-copied instead of rendered.
#[allow(clippy::too_many_arguments, clippy::too_many_lines)]
pub fn export_with(
    ir: &Ir,
    engine: &mut Engine,
    locator: &dyn Locator,
    tracks: &dyn Tracks,
    out: &Path,
    size: Option<(u32, u32)>,
    mix_set: &MixSettings,
    gop_cache: Option<&GopCache>,
) -> Result<ExportOutcome, MediaError> {
    let started = Instant::now();
    let prof = std::env::var_os("CUE_PROFILE").is_some();
    let (w, h) = size.unwrap_or((ir.canvas[0], ir.canvas[1]));
    let mut settings = export_settings(ir);
    settings.width = w;
    settings.height = h;
    let with_audio = ir.audio.iter().any(|a| locator.media(&a.media).is_some());
    let spf = (f64::from(RATE) / ir.fps.as_f64()) as usize;
    let gop = i64::from(settings.gop.max(1));
    let n_gops = (ir.frames + gop - 1) / gop;
    // frame keys: what the tile cache and the GOP cache agree a frame is
    let ids = FileSource::new(locator);
    let tracks_fp = tracks.fingerprint();
    let fkeys: Vec<ContentHash> = (0..ir.frames)
        .map(|f| cue_core::tiles::frame_key(ir, f, w, h, &engine.fingerprint, &ids, &tracks_fp))
        .collect();
    let driver = format!("{}|{}", engine.gpu.info.name, engine.gpu.info.driver_info);
    let (outcome_hashes, enc_result, prog, rendered, spliced) = std::thread::scope(|scope| -> Result<_, MediaError> {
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
        let (btx, brx) = sync_channel::<String>(1);
        let settings_ref = &settings;
        let record = gop_cache.is_some();
        let encoder = scope.spawn(move || -> Result<(u32, String, Vec<RawPacket>), MediaError> {
            let t_open = Instant::now();
            let mut writer = Mp4Writer::create(out, settings_ref, with_audio)?;
            if record {
                writer.record = Some(Vec::new());
            }
            let _ = btx.send(writer.backend.clone());
            if prof {
                eprintln!("cue.encode: open {:?}", t_open.elapsed());
            }
            let mut audio: Option<Stereo> = None;
            let mut audio_upto = 0usize; // output frames whose audio is pushed
            let mut total = 0usize;
            let push_audio = |writer: &mut Mp4Writer, a: &Stereo, from: usize, to: usize| -> Result<(), MediaError> {
                let a0 = (from * spf * 2).min(a.s.len());
                let a1 = (to * spf * 2).min(a.s.len());
                if a1 > a0 { writer.push_audio(&a.s[a0..a1]) } else { Ok(()) }
            };
            let (mut busy, mut idle, mut n) = (std::time::Duration::ZERO, std::time::Duration::ZERO, 0u32);
            let mut t0 = Instant::now();
            while let Ok(msg) = erx.recv() {
                idle += t0.elapsed();
                let t1 = Instant::now();
                let upto = match msg {
                    EncodeMsg::Video { frame, idr, index } => {
                        writer.push_nv12_at(&frame, idr, index)?;
                        n += 1;
                        index as usize + 1
                    }
                    EncodeMsg::Splice { packets, first, frames } => {
                        writer.push_encoded(packets);
                        writer.count_spliced(frames);
                        first as usize + frames as usize
                    }
                };
                total = total.max(upto);
                if with_audio {
                    if audio.is_none()
                        && let Ok(p) = arx.try_recv()
                    {
                        audio = Some(p?.audio);
                    }
                    // audio follows output order; frames arrive in order, so `upto` only grows
                    if let Some(a) = &audio
                        && upto > audio_upto
                    {
                        push_audio(&mut writer, a, audio_upto, upto)?;
                        audio_upto = upto;
                    }
                }
                busy += t1.elapsed();
                t0 = Instant::now();
            }
            if with_audio {
                if audio.is_none() {
                    let p = arx.recv().map_err(|_| MediaError::Encode("audio job ended without a result".into()))?;
                    audio = Some(p?.audio);
                }
                if let Some(a) = &audio {
                    push_audio(&mut writer, a, audio_upto, total)?;
                }
            }
            if prof && n > 0 {
                eprintln!("cue.encode: {:?}/frame busy · {:?}/frame waiting for frames", busy / n, idle / n);
            }
            writer.finish_recorded()
        });
        // the encoder backend shapes the bitstream: wait for it before trusting the cache
        let backend = brx.recv().ok();
        // which GOPs splice from the cache
        let mut cached: BTreeMap<i64, (Vec<String>, Vec<RawPacket>)> = BTreeMap::new();
        let mut gkeys = Vec::with_capacity(n_gops as usize);
        for g in 0..n_gops {
            let (a, b) = ((g * gop) as usize, ((g + 1) * gop).min(ir.frames) as usize);
            let k = GopCache::key(&settings, backend.as_deref().unwrap_or("?"), &driver, &fkeys[a..b]);
            if let (Some(c), Some(_)) = (gop_cache, &backend)
                && let Some(entry) = c.load(&k)
                && entry.0.len() == b - a
            {
                cached.insert(g, entry);
            }
            gkeys.push(k);
        }
        let to_render = |f: i64| !cached.contains_key(&(f / gop));
        let plan: Vec<(MediaRef, Ticks)> =
            footage_plan(ir).into_iter().enumerate().filter(|(f, _)| to_render(*f as i64)).map(|(_, x)| x).collect();
        let ring = DecodeRing::start(scope, locator, plan, EXPORT_RING);
        let mut hashes: Vec<Option<String>> = vec![None; ir.frames as usize];
        let send = |fr: Frame, hashes: &mut Vec<Option<String>>| -> bool {
            let index = fr.index;
            if let Some(slot) = hashes.get_mut(index as usize) {
                *slot = Some(fr.hash.to_string());
            }
            let frame = fr.pixels;
            etx.send(EncodeMsg::Video { frame, idr: index % gop == 0, index }).is_ok()
        };
        let mut in_flight: Option<Pending> = None;
        let mut render_err = None;
        let (mut rendered, mut spliced) = (0u32, 0u32);
        let mut f = 0i64;
        while f < ir.frames {
            if let Some((hs, pkts)) = cached.get(&(f / gop)) {
                // flush the pipeline so frames reach the encoder in order
                if let Some(prev) = in_flight.take() {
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
                for (i, hsh) in hs.iter().enumerate() {
                    if let Some(slot) = hashes.get_mut(f as usize + i) {
                        *slot = Some(hsh.clone());
                    }
                }
                let frames = hs.len() as u32;
                if etx.send(EncodeMsg::Splice { packets: pkts.clone(), first: f, frames }).is_err() {
                    break;
                }
                spliced += frames;
                f += i64::from(frames);
                continue;
            }
            let next = match engine.submit_nv12(ir, f, w, h, &ring, tracks) {
                Ok(p) => p,
                Err(e) => {
                    render_err = Some(MediaError::Encode(e.to_string()));
                    break;
                }
            };
            rendered += 1;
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
            f += 1;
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
        let hashes: Vec<String> = hashes.into_iter().map(Option::unwrap_or_default).collect();
        // store the GOPs rendered this time
        if let (Some(c), Ok((_, _, recorded))) = (gop_cache, &enc) {
            let mut by_gop: BTreeMap<i64, Vec<RawPacket>> = BTreeMap::new();
            for p in recorded {
                by_gop.entry(p.pts / gop).or_default().push(p.clone());
            }
            for (g, pkts) in by_gop {
                if cached.contains_key(&g) {
                    continue;
                }
                let (a, b) = ((g * gop) as usize, ((g + 1) * gop).min(ir.frames) as usize);
                if let (Some(k), Some(hs)) = (gkeys.get(g as usize), hashes.get(a..b))
                    && pkts.first().is_some_and(|p| p.key)
                {
                    c.store(k, hs.to_vec(), pkts)?;
                }
            }
        }
        Ok((hashes, enc, prog, rendered, spliced))
    })?;
    let (frames, backend, _) = enc_result?;
    let prog = prog?;
    if prof {
        eprintln!("cue.export: total {:?} · rendered {rendered} · spliced {spliced}", started.elapsed());
    }
    let bytes = std::fs::metadata(out).map(|m| m.len()).unwrap_or(0);
    Ok(ExportOutcome {
        report: EncodeReport {
            path: out.display().to_string(),
            bytes,
            frames,
            seconds: started.elapsed().as_secs_f64(),
            backend,
            loudness_lufs: if prog.lufs.is_finite() { prog.lufs } else { -70.0 },
            true_peak_db: prog.true_peak_db,
        },
        hashes: outcome_hashes,
        rendered,
        spliced,
    })
}
