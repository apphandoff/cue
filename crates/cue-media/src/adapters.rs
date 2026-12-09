//! The frozen engine traits (`cue_contracts::traits`, 11 §5 P1) over the real engine and FFmpeg:
//! [`FfDecoder`] is the `MediaDecoder` (hardware decode with the software fallback, the audio,
//! the intra proxies), [`FfEncoder`] the `MediaEncoder` (an MP4 export, or the low-latency
//! packet stream of the preview), [`EngineRenderer`] the `Renderer` (one compiled graph for
//! preview and export, 00 invariant 2), and [`ChannelSink`] / [`FileSink`] the `PreviewSink`s
//! fed by [`PreviewStream`], which enforces the 6-packet window and drops to the next IDR when
//! the consumer falls behind (01 §10).

use std::collections::BTreeMap;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, Sender, SyncSender, TrySendError, channel, sync_channel};

use cue_contracts::ids::{ContentHash, MediaRef, ResRef};
use cue_contracts::media::{
    AudioBuffer, CpuFrame, EncodeSettings, EncodedPacket, FrameDesc, HwBackend, HwCaps, MediaInfo, PixelFormat,
    Quality, RateControl, VideoCodec,
};
use cue_contracts::time::{Fps, TICKS_PER_SECOND, Ticks};
use cue_contracts::traits::{
    EncodeReport, GpuBudget, MediaDecoder, MediaEncoder, PREVIEW_WINDOW_PACKETS, PreviewSink, RenderError,
    RenderedFrame, Renderer, SinkError, SinkStatus, StreamId,
};
use cue_core::compositor::{Engine, EngineError, Frame};
use cue_core::gpu::GpuError;
use cue_core::solver::Tracks;
use cue_doc::ir::Ir;

use crate::audio::{MixSettings, Stereo, integrated_lufs, true_peak_db};
use crate::export::{FileSource, Locator, programme_audio};
use crate::ff::{self, Mp4Writer, PacketEncoder, VideoReader, read_audio};
use crate::hwdec::{self, HwDecode};

const MIB: u64 = 1 << 20;

// ── decode ─────────────────────────────────────────────────────────────────────────────────

struct Opened {
    path: PathBuf,
    reader: VideoReader,
    audio: Option<Stereo>,
}

/// `MediaDecoder` over FFmpeg: D3D11VA, then D3D12VA, then the threaded software decoder, per
/// stream and transparently (01 §12). Proxies made here are remembered, so `open(path, true)`
/// reads a clip's proxy once it exists (cards preview from the proxy, 01 §13).
pub struct FfDecoder {
    adapter: String,
    vram_budget_mb: u32,
    next: u32,
    streams: BTreeMap<u32, Opened>,
    proxies: BTreeMap<PathBuf, PathBuf>,
    caps: OnceLock<HwCaps>,
}

impl std::fmt::Debug for FfDecoder {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FfDecoder").field("adapter", &self.adapter).field("streams", &self.streams.len()).finish()
    }
}

impl FfDecoder {
    /// A decoder reporting `adapter` and its VRAM budget in [`MediaDecoder::caps`].
    #[must_use]
    pub fn new(adapter: impl Into<String>, vram_budget_mb: u32) -> FfDecoder {
        FfDecoder {
            adapter: adapter.into(),
            vram_budget_mb,
            next: 1,
            streams: BTreeMap::new(),
            proxies: BTreeMap::new(),
            caps: OnceLock::new(),
        }
    }

    /// A decoder for the engine's adapter and OS budget.
    #[must_use]
    pub fn for_engine(engine: &Engine) -> FfDecoder {
        FfDecoder::new(engine.gpu.info.name.clone(), (engine.budget.os_budget / MIB) as u32)
    }

    /// Record a proxy made elsewhere (by the index, 02 stage 1).
    pub fn register_proxy(&mut self, original: &Path, proxy: &Path) {
        self.proxies.insert(original.to_path_buf(), proxy.to_path_buf());
    }

    /// The proxy of a clip, when one is known.
    #[must_use]
    pub fn proxy_of(&self, original: &Path) -> Option<&Path> {
        self.proxies.get(original).map(PathBuf::as_path)
    }

    /// The decode backend of an open stream: `d3d11va`, `d3d12va` or `software`.
    #[must_use]
    pub fn backend(&self, stream: StreamId) -> Option<&'static str> {
        self.streams.get(&stream.0).map(|o| o.reader.backend())
    }

    /// The file an open stream reads (the proxy when one was preferred and exists).
    #[must_use]
    pub fn stream_path(&self, stream: StreamId) -> Option<&Path> {
        self.streams.get(&stream.0).map(|o| o.path.as_path())
    }

    fn opened(&mut self, stream: StreamId) -> Result<&mut Opened, ff::MediaError> {
        self.streams.get_mut(&stream.0).ok_or_else(|| ff::MediaError::Open(format!("stream {} is not open", stream.0)))
    }
}

fn hw_caps(adapter: &str, vram_budget_mb: u32) -> HwCaps {
    // decode: libavcodec's hwaccel for the codec and a D3D11VA device that really opens (the
    // contract names no D3D12VA backend: it is the in-process fallback behind D3D11VA)
    let d3d11 = hwdec::device_available(HwDecode::D3d11va);
    let decode = [
        (VideoCodec::H264, ffmpeg_next::codec::Id::H264),
        (VideoCodec::Hevc, ffmpeg_next::codec::Id::HEVC),
        (VideoCodec::Av1, ffmpeg_next::codec::Id::AV1),
    ]
    .into_iter()
    .filter(|(_, id)| d3d11 && hwdec::decoder_supports(*id, HwDecode::D3d11va))
    .map(|(c, _)| (c, HwBackend::D3d11va))
    .collect();
    let encode = ff::working_encoders()
        .into_iter()
        .map(|(c, name)| {
            let b = if name.ends_with("_nvenc") {
                HwBackend::Nvenc
            } else if name.ends_with("_qsv") {
                HwBackend::Qsv
            } else if name.ends_with("_amf") {
                HwBackend::Amf
            } else {
                // MediaFoundation: the OS picks the transform, cue cannot tell it is hardware
                HwBackend::Software
            };
            (c, b)
        })
        .collect();
    HwCaps { adapter: adapter.to_owned(), vram_budget_mb, decode, encode }
}

impl MediaDecoder for FfDecoder {
    fn probe(&self, path: &Path) -> Result<MediaInfo, ff::MediaError> {
        ff::probe(path)
    }

    fn open(&mut self, path: &Path, prefer_proxy: bool) -> Result<StreamId, ff::MediaError> {
        let file = match self.proxies.get(path) {
            Some(p) if prefer_proxy && p.exists() => p.clone(),
            _ => path.to_path_buf(),
        };
        let reader = VideoReader::open(&file)?;
        let id = self.next;
        self.next += 1;
        self.streams.insert(id, Opened { path: file, reader, audio: None });
        Ok(StreamId(id))
    }

    fn frame_at(&mut self, stream: StreamId, t: Ticks) -> Result<CpuFrame, ff::MediaError> {
        self.opened(stream)?.reader.frame_at(t)
    }

    fn audio(&mut self, stream: StreamId, start: Ticks, frames: usize) -> Result<AudioBuffer, ff::MediaError> {
        let o = self.opened(stream)?;
        if o.audio.is_none() {
            o.audio = Some(read_audio(&o.path)?);
        }
        let pcm = o.audio.as_ref().map_or(&[][..], |a| a.s.as_slice());
        Ok(AudioBuffer { start, channels: 2, samples: slice_stereo(pcm, start, frames) })
    }

    fn make_proxy(&mut self, path: &Path, out: &Path, height: u32) -> Result<MediaInfo, ff::MediaError> {
        let info = ff::make_proxy(path, out, height)?;
        self.proxies.insert(path.to_path_buf(), out.to_path_buf());
        Ok(info)
    }

    fn close(&mut self, stream: StreamId) {
        self.streams.remove(&stream.0);
    }

    fn caps(&self) -> HwCaps {
        self.caps.get_or_init(|| hw_caps(&self.adapter, self.vram_budget_mb)).clone()
    }
}

/// `frames` interleaved stereo frames of `pcm` from `start` (48 kHz), silence past either end.
fn slice_stereo(pcm: &[f32], start: Ticks, frames: usize) -> Vec<f32> {
    let mut out = vec![0.0f32; frames * 2];
    let s0 = start.sample();
    for (i, o) in out.as_chunks_mut::<2>().0.iter_mut().enumerate() {
        let at = s0 + i as i64;
        if at >= 0 {
            let k = at as usize * 2;
            if let Some(p) = pcm.get(k..k + 2) {
                o.copy_from_slice(p);
            }
        }
    }
    out
}

// ── encode ─────────────────────────────────────────────────────────────────────────────────

enum EncState {
    Idle,
    File { writer: Box<Mp4Writer>, path: PathBuf, fps: Fps, w: u32, h: u32, audio: Stereo, fit: ff::Fit },
    Packets { enc: PacketEncoder, bytes: u64, fps: Fps },
}

/// `MediaEncoder` over FFmpeg. `begin` with an output path writes an MP4 (closed GOPs, AAC
/// when the encoder was made `with_audio`); without one it is the preview's packet encoder,
/// whose `push_frame` returns each frame's packet as soon as it is encoded. Frames of any size
/// in RGBA8 or NV12 are fitted to the stream.
pub struct FfEncoder {
    with_audio: bool,
    state: EncState,
    /// Packets the preview encoder still held at `finish` (none with zero-latency settings).
    pub tail: Vec<EncodedPacket>,
}

impl std::fmt::Debug for FfEncoder {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("FfEncoder").field("with_audio", &self.with_audio).finish_non_exhaustive()
    }
}

impl FfEncoder {
    /// An encoder whose MP4 exports carry an audio track.
    #[must_use]
    pub fn new(with_audio: bool) -> FfEncoder {
        FfEncoder { with_audio, state: EncState::Idle, tail: Vec::new() }
    }

    /// The encoder in use (`h264_nvenc`, …), once begun.
    #[must_use]
    pub fn backend(&self) -> Option<&str> {
        match &self.state {
            EncState::Idle => None,
            EncState::File { writer, .. } => Some(&writer.backend),
            EncState::Packets { enc, .. } => Some(enc.backend()),
        }
    }
}

impl MediaEncoder for FfEncoder {
    fn begin(&mut self, settings: &EncodeSettings, out: Option<&Path>) -> Result<(), ff::MediaError> {
        self.tail.clear();
        self.state = EncState::Idle;
        self.state = match out {
            Some(path) => EncState::File {
                writer: Box::new(Mp4Writer::create(path, settings, self.with_audio)?),
                path: path.to_path_buf(),
                fps: settings.fps,
                w: settings.width,
                h: settings.height,
                audio: Stereo::default(),
                fit: ff::Fit::default(),
            },
            None => EncState::Packets { enc: PacketEncoder::open(settings)?, bytes: 0, fps: settings.fps },
        };
        Ok(())
    }

    fn push_frame(&mut self, frame: &CpuFrame, force_idr: bool) -> Result<Vec<EncodedPacket>, ff::MediaError> {
        match &mut self.state {
            EncState::Idle => Err(ff::MediaError::Encode("push_frame before begin".into())),
            EncState::File { writer, w, h, fit, .. } => {
                let nv = fit.nv12(frame, *w, *h)?;
                writer.push_nv12(&nv, force_idr)?;
                Ok(Vec::new())
            }
            EncState::Packets { enc, bytes, .. } => {
                let pk = enc.push(frame, force_idr)?;
                *bytes += pk.iter().map(|p| p.bytes.len() as u64).sum::<u64>();
                Ok(pk)
            }
        }
    }

    fn push_audio(&mut self, audio: &AudioBuffer) -> Result<(), ff::MediaError> {
        match &mut self.state {
            EncState::File { writer, audio: acc, .. } if self.with_audio => {
                if audio.channels != 2 {
                    return Err(ff::MediaError::Encode(format!(
                        "{} audio channels, the master is stereo",
                        audio.channels
                    )));
                }
                writer.push_audio(&audio.samples)?;
                acc.s.extend_from_slice(&audio.samples);
                Ok(())
            }
            EncState::File { .. } => Err(ff::MediaError::Encode("this export was begun without an audio track".into())),
            EncState::Packets { .. } => {
                Err(ff::MediaError::Encode("the preview stream carries no audio (the view plays the mix)".into()))
            }
            EncState::Idle => Err(ff::MediaError::Encode("push_audio before begin".into())),
        }
    }

    fn finish(&mut self) -> Result<EncodeReport, ff::MediaError> {
        match std::mem::replace(&mut self.state, EncState::Idle) {
            EncState::Idle => Err(ff::MediaError::Encode("finish before begin".into())),
            EncState::File { writer, path, fps, audio, .. } => {
                let (frames, backend) = writer.finish()?;
                let bytes = std::fs::metadata(&path).map_err(|e| ff::MediaError::Io(e.to_string()))?.len();
                let (lufs, tp) = if audio.s.is_empty() {
                    (f64::NEG_INFINITY, f64::NEG_INFINITY)
                } else {
                    (integrated_lufs(&audio), true_peak_db(&audio))
                };
                Ok(EncodeReport {
                    path: path.display().to_string(),
                    bytes,
                    frames,
                    seconds: f64::from(frames) / fps.as_f64(),
                    backend,
                    loudness_lufs: lufs,
                    true_peak_db: tp,
                })
            }
            EncState::Packets { mut enc, bytes, fps } => {
                self.tail = enc.flush()?;
                let frames = enc.frames();
                Ok(EncodeReport {
                    path: String::new(),
                    bytes: bytes + self.tail.iter().map(|p| p.bytes.len() as u64).sum::<u64>(),
                    frames: frames as u32,
                    seconds: frames as f64 / fps.as_f64(),
                    backend: enc.backend().to_owned(),
                    loudness_lufs: f64::NEG_INFINITY,
                    true_peak_db: f64::NEG_INFINITY,
                })
            }
        }
    }
}

/// Preview encoder settings (01 §10): H.264, no B-frames, no lookahead, CBR scaled from 4 Mbps
/// at 540×960 to 12 Mbps at 1080×1920, an IDR every 2 s (and on every seek, by the stream).
#[must_use]
pub fn preview_settings(w: u32, h: u32, fps: Fps) -> EncodeSettings {
    let px = f64::from(w) * f64::from(h);
    let (lo, hi) = (540.0 * 960.0, 1080.0 * 1920.0);
    let kbps = if px <= lo { 4000.0 * px / lo } else { 4000.0 + 8000.0 * ((px - lo) / (hi - lo)).min(1.5) };
    EncodeSettings {
        codec: VideoCodec::H264,
        width: w,
        height: h,
        fps,
        ten_bit: false,
        rate: RateControl::Cbr { kbps: kbps.round().max(500.0) as u32 },
        gop: (fps.as_f64() * 2.0).round() as u32,
        b_frames: 0,
        low_latency: true,
        closed_gop: true,
        rec709: true,
    }
}

// ── preview sinks ──────────────────────────────────────────────────────────────────────────

/// The engine end of a preview channel (the app forwards it onto the view's Tauri channel):
/// a bounded 6-packet window; a full window reports `DropToIdr` instead of blocking.
#[derive(Debug)]
pub struct ChannelSink {
    tx: SyncSender<EncodedPacket>,
    stills: Sender<CpuFrame>,
    closed: Arc<AtomicBool>,
}

/// The consumer end of a preview channel. Dropping it closes the stream.
#[derive(Debug)]
pub struct PreviewReceiver {
    pub packets: Receiver<EncodedPacket>,
    pub stills: Receiver<CpuFrame>,
    closed: Arc<AtomicBool>,
}

impl Drop for PreviewReceiver {
    fn drop(&mut self) {
        self.closed.store(true, Ordering::Release);
    }
}

/// A preview channel with the contract's window ([`PREVIEW_WINDOW_PACKETS`]).
#[must_use]
pub fn preview_channel() -> (ChannelSink, PreviewReceiver) {
    let (tx, packets) = sync_channel(PREVIEW_WINDOW_PACKETS);
    let (stx, stills) = channel();
    let closed = Arc::new(AtomicBool::new(false));
    (ChannelSink { tx, stills: stx, closed: closed.clone() }, PreviewReceiver { packets, stills, closed })
}

fn check_still(frame: &CpuFrame) -> Result<(), SinkError> {
    let need = frame.stride as usize * frame.desc.h as usize;
    if frame.desc.format != PixelFormat::Rgba8 || frame.stride < frame.desc.w * 4 || frame.data.len() < need {
        return Err(SinkError::BadStill);
    }
    Ok(())
}

impl PreviewSink for ChannelSink {
    fn push(&mut self, packet: EncodedPacket) -> Result<SinkStatus, SinkError> {
        if self.is_closed() {
            return Err(SinkError::Closed);
        }
        match self.tx.try_send(packet) {
            Ok(()) => Ok(SinkStatus::Accepted),
            Err(TrySendError::Full(_)) => Ok(SinkStatus::DropToIdr),
            Err(TrySendError::Disconnected(_)) => {
                self.closed.store(true, Ordering::Release);
                Err(SinkError::Closed)
            }
        }
    }

    fn push_still(&mut self, frame: &CpuFrame) -> Result<(), SinkError> {
        check_still(frame)?;
        if self.is_closed() {
            return Err(SinkError::Closed);
        }
        self.stills.send(frame.clone()).map_err(|_| {
            self.closed.store(true, Ordering::Release);
            SinkError::Closed
        })
    }

    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }
}

/// A sink that writes the stream to disk: packets as an Annex-B elementary stream (playable
/// and decodable as is), stills as PNG beside it. It never falls behind.
#[derive(Debug)]
pub struct FileSink {
    out: Option<std::io::BufWriter<std::fs::File>>,
    still_dir: PathBuf,
    pub packets: u64,
    pub stills: u32,
}

impl FileSink {
    pub fn create(stream: &Path) -> Result<FileSink, ff::MediaError> {
        let io = |e: std::io::Error| ff::MediaError::Io(e.to_string());
        if let Some(d) = stream.parent() {
            std::fs::create_dir_all(d).map_err(io)?;
        }
        let f = std::fs::File::create(stream).map_err(io)?;
        Ok(FileSink {
            out: Some(std::io::BufWriter::new(f)),
            still_dir: stream.with_extension("stills"),
            packets: 0,
            stills: 0,
        })
    }

    /// Flush and close the stream file.
    pub fn close(&mut self) -> Result<(), ff::MediaError> {
        if let Some(mut o) = self.out.take() {
            o.flush().map_err(|e| ff::MediaError::Io(e.to_string()))?;
        }
        Ok(())
    }
}

impl PreviewSink for FileSink {
    fn push(&mut self, packet: EncodedPacket) -> Result<SinkStatus, SinkError> {
        let o = self.out.as_mut().ok_or(SinkError::Closed)?;
        o.write_all(&packet.bytes).map_err(|_| SinkError::Closed)?;
        self.packets += 1;
        Ok(SinkStatus::Accepted)
    }

    fn push_still(&mut self, frame: &CpuFrame) -> Result<(), SinkError> {
        check_still(frame)?;
        std::fs::create_dir_all(&self.still_dir).map_err(|_| SinkError::Closed)?;
        let path = self.still_dir.join(format!("still-{:05}.png", self.stills));
        let f = std::fs::File::create(path).map_err(|_| SinkError::Closed)?;
        let mut enc = png::Encoder::new(std::io::BufWriter::new(f), frame.desc.w, frame.desc.h);
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Eight);
        let mut wr = enc.write_header().map_err(|_| SinkError::Closed)?;
        let row = frame.desc.w as usize * 4;
        let mut px = Vec::with_capacity(row * frame.desc.h as usize);
        for y in 0..frame.desc.h as usize {
            let s = y * frame.stride as usize;
            px.extend_from_slice(&frame.data[s..s + row]);
        }
        wr.write_image_data(&px).map_err(|_| SinkError::Closed)?;
        self.stills += 1;
        Ok(())
    }

    fn is_closed(&self) -> bool {
        self.out.is_none()
    }
}

// ── the preview producer ───────────────────────────────────────────────────────────────────

/// What the preview stream did with one frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Pushed {
    /// Its packets went to the sink.
    Sent { packets: usize, keyframe: bool },
    /// Dropped while waiting for the next IDR (the consumer fell behind).
    Dropped,
    /// Sent as a raw RGBA8 still (no working encoder).
    Raw,
    /// Skipped by the raw fallback's 30 fps cap.
    Capped,
}

/// Counters of a preview stream.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct PreviewStats {
    pub frames: u64,
    pub packets: u64,
    pub dropped: u64,
    pub forced_idr: u64,
    pub recreated: u32,
    pub raw: u64,
}

/// The engine side of the preview transport (01 §10): frames in, encoded packets out to a
/// sink, never stalling. Past the sink's window it drops packets until an IDR, and forces that
/// IDR on the very next frame; every seek is an IDR. An encoder that fails mid-stream is
/// re-created once, then the stream falls back to raw RGBA8 stills at card resolution, capped
/// at 30 fps (01 §12).
pub struct PreviewStream {
    settings: EncodeSettings,
    encoder: Box<dyn MediaEncoder>,
    sink: Box<dyn PreviewSink>,
    raw: bool,
    dropping: bool,
    recreated: bool,
    last_raw: Option<Ticks>,
    fit: ff::Fit,
    pub stats: PreviewStats,
}

impl std::fmt::Debug for PreviewStream {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PreviewStream").field("raw", &self.raw).field("stats", &self.stats).finish_non_exhaustive()
    }
}

impl PreviewStream {
    /// Begin the encoder in packet mode; with no working encoder the stream starts raw.
    pub fn new(
        settings: EncodeSettings,
        mut encoder: Box<dyn MediaEncoder>,
        sink: Box<dyn PreviewSink>,
    ) -> PreviewStream {
        let raw = encoder.begin(&settings, None).is_err();
        PreviewStream {
            settings,
            encoder,
            sink,
            raw,
            dropping: false,
            recreated: false,
            last_raw: None,
            fit: ff::Fit::default(),
            stats: PreviewStats::default(),
        }
    }

    /// Whether the stream fell back to raw stills.
    #[must_use]
    pub fn is_raw(&self) -> bool {
        self.raw
    }

    fn push_raw(&mut self, frame: &CpuFrame) -> Result<Pushed, SinkError> {
        let min_gap = TICKS_PER_SECOND / 30;
        if self.last_raw.is_some_and(|l| frame.pts.0 - l.0 < min_gap && frame.pts.0 >= l.0) {
            return Ok(Pushed::Capped);
        }
        let rgba = self.fit.rgba(frame, self.settings.width, self.settings.height).map_err(|_| SinkError::BadStill)?;
        self.sink.push_still(&rgba)?;
        self.last_raw = Some(frame.pts);
        self.stats.raw += 1;
        Ok(Pushed::Raw)
    }

    /// Offer one rendered frame (any size, RGBA8 or NV12). `seek` marks a discontinuity: the
    /// frame becomes an IDR.
    pub fn push(&mut self, frame: &CpuFrame, seek: bool) -> Result<Pushed, SinkError> {
        if self.sink.is_closed() {
            return Err(SinkError::Closed);
        }
        self.stats.frames += 1;
        if self.raw {
            return self.push_raw(frame);
        }
        let force = seek || self.dropping;
        if force {
            self.stats.forced_idr += 1;
        }
        let packets = match self.encoder.push_frame(frame, force) {
            Ok(p) => p,
            Err(_) if !self.recreated => {
                // busy or lost: re-create once, then the raw fallback
                self.recreated = true;
                self.stats.recreated += 1;
                let again =
                    self.encoder.begin(&self.settings, None).and_then(|()| self.encoder.push_frame(frame, true));
                match again {
                    Ok(p) => p,
                    Err(_) => {
                        self.raw = true;
                        return self.push_raw(frame);
                    }
                }
            }
            Err(_) => {
                self.raw = true;
                return self.push_raw(frame);
            }
        };
        let mut sent = 0;
        let mut key = false;
        for p in packets {
            if self.dropping && !p.keyframe {
                self.stats.dropped += 1;
                continue;
            }
            let k = p.keyframe;
            match self.sink.push(p)? {
                SinkStatus::Accepted => {
                    if k {
                        self.dropping = false;
                    }
                    key |= k;
                    sent += 1;
                    self.stats.packets += 1;
                }
                SinkStatus::DropToIdr => {
                    self.dropping = true;
                    self.stats.dropped += 1;
                }
            }
        }
        Ok(if sent == 0 { Pushed::Dropped } else { Pushed::Sent { packets: sent, keyframe: key } })
    }

    /// An exact still (pause, edit-mode selection): lossless RGBA8 of the same frame.
    pub fn still(&mut self, frame: &CpuFrame) -> Result<(), SinkError> {
        let rgba = self.fit.rgba(frame, frame.desc.w, frame.desc.h).map_err(|_| SinkError::BadStill)?;
        self.sink.push_still(&rgba)
    }

    /// Close the encoder; returns its report and any packets it still held.
    pub fn finish(mut self) -> Result<(EncodeReport, PreviewStats), ff::MediaError> {
        if self.raw {
            return Ok((
                EncodeReport {
                    path: String::new(),
                    bytes: 0,
                    frames: self.stats.raw as u32,
                    seconds: 0.0,
                    backend: "raw".into(),
                    loudness_lufs: f64::NEG_INFINITY,
                    true_peak_db: f64::NEG_INFINITY,
                },
                self.stats,
            ));
        }
        let report = self.encoder.finish()?;
        Ok((report, self.stats))
    }
}

// ── render ─────────────────────────────────────────────────────────────────────────────────

/// Proxies in place of originals, for preview renders (01 §13 proxy policy). Identities differ
/// from the originals', so the tile cache never serves a proxy frame to an export.
pub struct ProxyLocator<'l> {
    inner: &'l dyn Locator,
    proxies: BTreeMap<String, PathBuf>,
}

impl std::fmt::Debug for ProxyLocator<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProxyLocator").field("proxies", &self.proxies).finish_non_exhaustive()
    }
}

impl<'l> ProxyLocator<'l> {
    #[must_use]
    pub fn new(inner: &'l dyn Locator) -> Self {
        ProxyLocator { inner, proxies: BTreeMap::new() }
    }

    /// Read `media` from `proxy` in preview.
    pub fn insert(&mut self, media: &MediaRef, proxy: PathBuf) {
        self.proxies.insert(media.as_str().to_owned(), proxy);
    }
}

impl Locator for ProxyLocator<'_> {
    fn media(&self, m: &MediaRef) -> Option<PathBuf> {
        self.proxies.get(m.as_str()).cloned().or_else(|| self.inner.media(m))
    }
    fn part_dir(&self, set: &ResRef) -> Option<PathBuf> {
        self.inner.part_dir(set)
    }
    fn matte(&self, m: &MediaRef, src_t: Ticks) -> Option<CpuFrame> {
        self.inner.matte(m, src_t)
    }
    fn depth(&self, m: &MediaRef, src_t: Ticks) -> Option<CpuFrame> {
        self.inner.depth(m, src_t)
    }
    fn identity(&self, m: &MediaRef) -> Option<ContentHash> {
        let id = self.inner.identity(m)?;
        Some(if self.proxies.contains_key(m.as_str()) {
            ContentHash::of(format!("proxy|{}", id.as_str()).as_bytes())
        } else {
            id
        })
    }
}

fn render_error(e: EngineError) -> RenderError {
    match e {
        EngineError::Asset(m) => RenderError::AssetMissing(m),
        EngineError::Gpu(GpuError::Device(m)) if m.to_lowercase().contains("lost") => RenderError::DeviceLost,
        other => RenderError::Internal(other.to_string()),
    }
}

fn rendered(f: Frame) -> Result<RenderedFrame, RenderError> {
    // the engine's frame hash is BLAKE3-256 of the exact pixels, 64 lowercase hex like SHA-256
    let hash = ContentHash::parse(&f.hash.0).map_err(|e| RenderError::Internal(e.to_string()))?;
    Ok(RenderedFrame { index: f.index, frame: f.pixels, hash })
}

/// `Renderer` over the engine: preview and export render the same compiled IR through the same
/// engine and shaders (00 invariant 2); preview reads proxies where the [`ProxyLocator`] has
/// them, export always the originals.
pub struct EngineRenderer<'l> {
    pub engine: &'l mut Engine,
    locator: &'l dyn Locator,
    tracks: &'l dyn Tracks,
    originals: FileSource<'l>,
    proxies: Option<FileSource<'l>>,
    mix: MixSettings,
    audio: Option<(ContentHash, Stereo)>,
}

impl std::fmt::Debug for EngineRenderer<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EngineRenderer").field("proxies", &self.proxies.is_some()).finish_non_exhaustive()
    }
}

impl<'l> EngineRenderer<'l> {
    #[must_use]
    pub fn new(
        engine: &'l mut Engine,
        locator: &'l dyn Locator,
        proxies: Option<&'l ProxyLocator<'l>>,
        tracks: &'l dyn Tracks,
        mix: MixSettings,
    ) -> Self {
        EngineRenderer {
            engine,
            locator,
            tracks,
            originals: FileSource::new(locator),
            proxies: proxies.map(|p| FileSource::new(p as &dyn Locator)),
            mix,
            audio: None,
        }
    }

    fn frame(&mut self, ir: &Ir, frame: i64, out: FrameDesc, quality: Quality) -> Result<Frame, RenderError> {
        if frame < 0 || frame >= ir.frames {
            return Err(RenderError::OutOfRange(frame));
        }
        let media: &FileSource<'l> = match (quality, &self.proxies) {
            (Quality::Preview, Some(p)) => p,
            _ => &self.originals,
        };
        let r = match out.format {
            PixelFormat::Rgba8 => self.engine.render(ir, frame, out.w, out.h, media, self.tracks),
            PixelFormat::Nv12 => self.engine.render_nv12(ir, frame, out.w, out.h, media, self.tracks),
            other => return Err(RenderError::Internal(format!("the engine renders RGBA8 or NV12, not {other:?}"))),
        };
        r.map_err(render_error)
    }
}

/// The identity of everything a graph's audio mix reads.
fn audio_key(ir: &Ir) -> Result<ContentHash, RenderError> {
    let j = serde_json::to_vec(ir).map_err(|e| RenderError::Internal(e.to_string()))?;
    Ok(ContentHash::of(&j))
}

impl Renderer for EngineRenderer<'_> {
    type Graph = Ir;

    fn render(
        &mut self,
        graph: &Ir,
        frame: i64,
        out: FrameDesc,
        quality: Quality,
    ) -> Result<RenderedFrame, RenderError> {
        rendered(self.frame(graph, frame, out, quality)?)
    }

    /// Export renders the canvas, preview the card (half the canvas), as NV12 straight from the
    /// GPU output transform; the encoder fits it to its stream. A packet encoder's output has
    /// nowhere to go from here: stream previews through [`PreviewStream`].
    fn render_into(
        &mut self,
        graph: &Ir,
        frame: i64,
        quality: Quality,
        encoder: &mut dyn MediaEncoder,
    ) -> Result<(), RenderError> {
        let (w, h) = match quality {
            Quality::Export => (graph.canvas[0], graph.canvas[1]),
            Quality::Preview => (graph.canvas[0] / 4 * 2, graph.canvas[1] / 4 * 2),
        };
        let f = self.frame(graph, frame, FrameDesc { w, h, format: PixelFormat::Nv12 }, quality)?;
        let packets = encoder
            .push_frame(&f.pixels, false)
            .map_err(|e| RenderError::Internal(format!("encode frame {frame}: {e}")))?;
        if packets.is_empty() {
            Ok(())
        } else {
            Err(RenderError::Internal("render_into needs a file encoder; packets belong to a PreviewStream".into()))
        }
    }

    /// The mastered programme (ducked, normalised to −14 LUFS, limited to −1 dBTP), mixed once
    /// per graph and sliced: `frames` 48 kHz stereo sample frames from `start`.
    fn mix_audio(&mut self, graph: &Ir, start: Ticks, frames: usize) -> Result<AudioBuffer, RenderError> {
        let key = audio_key(graph)?;
        if self.audio.as_ref().is_none_or(|(k, _)| *k != key) {
            let p =
                programme_audio(graph, self.locator, &self.mix).map_err(|e| RenderError::Internal(e.to_string()))?;
            self.audio = Some((key, p.audio));
        }
        let pcm = self.audio.as_ref().map_or(&[][..], |(_, a)| a.s.as_slice());
        Ok(AudioBuffer { start, channels: 2, samples: slice_stereo(pcm, start, frames) })
    }

    fn budget(&self) -> GpuBudget {
        let b = &self.engine.budget;
        let mb = |v: u64| u32::try_from(v / MIB).unwrap_or(u32::MAX);
        GpuBudget {
            os_budget_mb: mb(b.os_budget),
            cap_mb: mb(b.cap()),
            used_mb: mb(self.engine.pool.resident_bytes()),
            ladder_step: self.engine.pressure() as u8,
        }
    }
}
