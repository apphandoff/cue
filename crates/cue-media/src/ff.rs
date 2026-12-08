//! FFmpeg (8.1 LGPL) through `ffmpeg-next`: probe, frame-accurate decode (BT.709 NV12 native or
//! RGBA8), audio decode
//! to 48 kHz stereo f32, and hardware encode (NVENC → QSV → AMF → MediaFoundation) to MP4
//! with closed GOPs and AAC audio.

use std::path::Path;
use std::sync::Once;

use cue_contracts::media::{CpuFrame, EncodeSettings, FrameDesc, MediaInfo, PixelFormat, RateControl, VideoCodec};
use cue_contracts::time::Ticks;
use ff::format::Pixel;
use ff::software::scaling::{Context as Scaler, Flags};
use ffmpeg_next as ff;

use crate::audio::{RATE, Stereo};
use crate::hwdec::{self, HwDecode};

/// Which decoder a reader uses.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DecodePref {
    /// Hardware (D3D11VA, then D3D12VA) with the software fallback; `CUE_HWDEC=off` forces
    /// software.
    Auto,
    Software,
    Hardware(HwDecode),
}

/// A media failure (mirrors `cue_contracts::traits::MediaError`).
pub use cue_contracts::traits::MediaError;

static INIT: Once = Once::new();

fn init() {
    INIT.call_once(|| {
        let _ = ff::init();
        ff::util::log::set_level(ff::util::log::Level::Error);
    });
}

fn err(e: impl std::fmt::Display) -> MediaError {
    MediaError::Io(e.to_string())
}

/// Probe a file.
pub fn probe(path: &Path) -> Result<MediaInfo, MediaError> {
    init();
    let ictx = ff::format::input(path).map_err(|e| MediaError::Open(format!("{}: {e}", path.display())))?;
    let v = ictx.streams().best(ff::media::Type::Video).ok_or_else(|| MediaError::Open("no video stream".into()))?;
    let vdec =
        ff::codec::context::Context::from_parameters(v.parameters()).map_err(err)?.decoder().video().map_err(err)?;
    let fr = v.avg_frame_rate();
    let audio = ictx.streams().best(ff::media::Type::Audio);
    let (acodec, arate, ach) = match &audio {
        Some(a) => {
            let d = ff::codec::context::Context::from_parameters(a.parameters())
                .map_err(err)?
                .decoder()
                .audio()
                .map_err(err)?;
            (Some(format!("{:?}", d.id()).to_lowercase()), d.rate(), d.channels())
        }
        None => (None, 0, 0),
    };
    let dur = if ictx.duration() > 0 { ictx.duration() as f64 / f64::from(ff::ffi::AV_TIME_BASE) } else { 0.0 };
    let r = v.rate();
    Ok(MediaInfo {
        duration: Ticks::from_secs_f64(dur),
        width: vdec.width(),
        height: vdec.height(),
        fps_num: fr.numerator().max(0) as u32,
        fps_den: fr.denominator().max(1) as u32,
        video_codec: format!("{:?}", vdec.id()).to_lowercase(),
        audio_codec: acodec,
        audio_rate: arate,
        audio_channels: ach,
        rotation_deg: 0,
        vfr: r != fr,
    })
}

/// Whether a decoded frame is BT.709 limited-range 8-bit 4:2:0 (unspecified matrices follow
/// the player convention: HD and up is BT.709).
fn nv12_native(f: &ff::frame::Video) -> bool {
    let fmt_ok = matches!(f.format(), Pixel::NV12 | Pixel::YUV420P);
    let even = f.width().is_multiple_of(2) && f.height().is_multiple_of(2);
    let matrix_ok = match f.color_space() {
        ff::color::Space::BT709 => true,
        ff::color::Space::Unspecified => f.height() >= 720 || f.width() >= 1280,
        _ => false,
    };
    let range_ok = !matches!(f.color_range(), ff::color::Range::JPEG);
    fmt_ok && even && matrix_ok && range_ok
}

/// A frame-accurate video reader. Sequential reads decode forward; a backwards or far jump
/// seeks to the preceding keyframe and decodes up to the target.
pub struct VideoReader {
    path: std::path::PathBuf,
    hw: Option<HwDecode>,
    /// Frames that came out of the hardware decoder.
    pub hw_frames: u64,
    ictx: ff::format::context::Input,
    stream: usize,
    dec: ff::decoder::Video,
    tb: f64,
    scaler: Option<(Scaler, u32, u32)>,
    last: Option<(i64, CpuFrame)>,
    /// The first decoded frame past the last target (look-ahead; never dropped).
    pending: Option<(i64, CpuFrame)>,
    eof: bool,
}

impl std::fmt::Debug for VideoReader {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("VideoReader").field("stream", &self.stream).finish_non_exhaustive()
    }
}

impl VideoReader {
    /// Open with hardware decode where available (`DecodePref::Auto`).
    pub fn open(path: &Path) -> Result<VideoReader, MediaError> {
        Self::open_with(path, DecodePref::Auto)
    }

    pub fn open_with(path: &Path, pref: DecodePref) -> Result<VideoReader, MediaError> {
        init();
        let ictx = ff::format::input(path).map_err(|e| MediaError::Open(format!("{}: {e}", path.display())))?;
        let st =
            ictx.streams().best(ff::media::Type::Video).ok_or_else(|| MediaError::Open("no video stream".into()))?;
        let stream = st.index();
        let tb = f64::from(st.time_base());
        let order: Vec<HwDecode> = match pref {
            DecodePref::Software => Vec::new(),
            DecodePref::Hardware(k) => vec![k],
            DecodePref::Auto if std::env::var("CUE_HWDEC").as_deref() == Ok("off") => Vec::new(),
            DecodePref::Auto => HwDecode::ORDER.to_vec(),
        };
        let mut opened = None;
        for kind in order {
            let mut ctx = ff::codec::context::Context::from_parameters(st.parameters()).map_err(err)?;
            if !hwdec::attach(&mut ctx, kind) {
                continue;
            }
            if let Ok(dec) = ctx.decoder().video() {
                opened = Some((dec, Some(kind)));
                break;
            }
        }
        let (dec, hw) = match opened {
            Some(x) => x,
            None => {
                let mut ctx = ff::codec::context::Context::from_parameters(st.parameters()).map_err(err)?;
                ctx.set_threading(ff::threading::Config { kind: ff::threading::Type::Frame, count: 0 });
                (ctx.decoder().video().map_err(|e| MediaError::Unsupported(e.to_string()))?, None)
            }
        };
        Ok(VideoReader {
            path: path.to_path_buf(),
            hw,
            hw_frames: 0,
            ictx,
            stream,
            dec,
            tb,
            scaler: None,
            last: None,
            pending: None,
            eof: false,
        })
    }

    /// The decoder in use: `d3d11va`, `d3d12va` or `software`.
    #[must_use]
    pub fn backend(&self) -> &'static str {
        self.hw.map_or("software", HwDecode::name)
    }

    /// The native output of the reader: BT.709 limited-range 8-bit 4:2:0 sources (every HD
    /// camera and phone clip) come out as tightly packed NV12 with no colour maths (a plane
    /// repack), and the engine converts them on the GPU. Anything else (SD BT.601, full-range,
    /// 10-bit, odd sizes, RGB codecs) is converted to RGBA8 by swscale, bit-exact.
    fn convert(&mut self, f: &ff::frame::Video) -> Result<CpuFrame, MediaError> {
        let (w, h) = (f.width(), f.height());
        let pts = Ticks::from_secs_f64(f.pts().unwrap_or(0) as f64 * self.tb);
        if nv12_native(f) {
            let (wu, hu) = (w as usize, h as usize);
            let mut data = vec![0u8; wu * hu * 3 / 2];
            let ys = f.stride(0);
            let y = f.data(0);
            for r in 0..hu {
                data[r * wu..r * wu + wu].copy_from_slice(&y[r * ys..r * ys + wu]);
            }
            let base = wu * hu;
            if f.format() == Pixel::NV12 {
                let s1 = f.stride(1);
                let uv = f.data(1);
                for r in 0..hu / 2 {
                    data[base + r * wu..base + r * wu + wu].copy_from_slice(&uv[r * s1..r * s1 + wu]);
                }
            } else {
                let (s1, s2) = (f.stride(1), f.stride(2));
                let (u, v) = (f.data(1), f.data(2));
                for r in 0..hu / 2 {
                    let row = &mut data[base + r * wu..base + r * wu + wu];
                    let (ur, vr) = (&u[r * s1..r * s1 + wu / 2], &v[r * s2..r * s2 + wu / 2]);
                    for (i, pair) in row.as_chunks_mut::<2>().0.iter_mut().enumerate() {
                        *pair = [ur[i], vr[i]];
                    }
                }
            }
            return Ok(CpuFrame { desc: FrameDesc { w, h, format: PixelFormat::Nv12 }, stride: w, pts, data });
        }
        let need = match &self.scaler {
            Some((_, sw, sh)) => *sw != w || *sh != h,
            None => true,
        };
        if need {
            // exact, deterministic conversion: point-free bicubic is not needed at 1:1
            let s =
                Scaler::get(f.format(), w, h, Pixel::RGBA, w, h, Flags::BITEXACT | Flags::ACCURATE_RND | Flags::POINT)
                    .map_err(err)?;
            self.scaler = Some((s, w, h));
        }
        let mut out = ff::frame::Video::empty();
        if let Some((s, _, _)) = &mut self.scaler {
            s.run(f, &mut out).map_err(err)?;
        }
        let stride = out.stride(0);
        let src = out.data(0);
        let mut data = Vec::with_capacity((w * h * 4) as usize);
        for y in 0..h as usize {
            data.extend_from_slice(&src[y * stride..y * stride + w as usize * 4]);
        }
        Ok(CpuFrame { desc: FrameDesc { w, h, format: PixelFormat::Rgba8 }, stride: w * 4, pts, data })
    }

    /// The frame displayed at `t` (the last frame whose pts ≤ t). A hardware decoder that fails
    /// mid-stream is replaced by the software decoder once, and the read retried (01 §12).
    pub fn frame_at(&mut self, t: Ticks) -> Result<CpuFrame, MediaError> {
        match self.frame_at_inner(t) {
            Err(e) if self.hw.is_some() => {
                let mut sw = VideoReader::open_with(&self.path, DecodePref::Software).map_err(|_| e)?;
                sw.hw_frames = self.hw_frames;
                *self = sw;
                self.frame_at_inner(t)
            }
            r => r,
        }
    }

    fn frame_at_inner(&mut self, t: Ticks) -> Result<CpuFrame, MediaError> {
        let target = (t.as_secs_f64() / self.tb + 1e-6).floor() as i64;
        let need_seek = match (&self.last, &self.pending) {
            (Some((p, f)), _) if *p == target => return Ok(f.clone()),
            (Some((p, _)), _) => target < *p || (target - *p) as f64 * self.tb > 2.0,
            (None, Some((p, _))) => target < *p,
            (None, None) => true,
        };
        if need_seek {
            self.seek(target)?;
        }
        let mut best: Option<(i64, CpuFrame)> = self.last.take().filter(|(p, _)| *p <= target);
        loop {
            if let Some((p, f)) = self.pending.take() {
                if p <= target {
                    best = Some((p, f));
                } else {
                    self.pending = Some((p, f.clone()));
                    let out = best.unwrap_or((p, f));
                    self.last = Some(out.clone());
                    return Ok(out.1);
                }
            }
            let mut decoded = ff::frame::Video::empty();
            match self.dec.receive_frame(&mut decoded) {
                Ok(()) => {
                    let pts = decoded.pts().unwrap_or(0);
                    let f = if hwdec::is_hw_frame(&decoded) {
                        self.hw_frames += 1;
                        let sw =
                            hwdec::transfer(&decoded).map_err(|e| MediaError::Decode { at: t, msg: e.to_string() })?;
                        self.convert(&sw)?
                    } else {
                        self.convert(&decoded)?
                    };
                    self.pending = Some((pts, f));
                    continue;
                }
                Err(ff::Error::Other { errno: ff::util::error::EAGAIN }) => {}
                Err(ff::Error::Eof) => {
                    self.eof = true;
                    let out = best.ok_or(MediaError::Decode { at: t, msg: "past the end".into() })?;
                    self.last = Some(out.clone());
                    return Ok(out.1);
                }
                Err(e) => return Err(MediaError::Decode { at: t, msg: e.to_string() }),
            }
            // feed the next packet of our stream
            let mut fed = false;
            for (s, p) in self.ictx.packets() {
                if s.index() == self.stream {
                    self.dec.send_packet(&p).map_err(|e| MediaError::Decode { at: t, msg: e.to_string() })?;
                    fed = true;
                    break;
                }
            }
            if !fed {
                let _ = self.dec.send_eof();
            }
        }
    }

    fn seek(&mut self, target: i64) -> Result<(), MediaError> {
        let ts = (target as f64 * self.tb * f64::from(ff::ffi::AV_TIME_BASE)) as i64;
        self.ictx.seek(ts, ..ts).map_err(err)?;
        self.dec.flush();
        self.last = None;
        self.pending = None;
        self.eof = false;
        Ok(())
    }
}

/// Decode a file's audio to 48 kHz stereo f32 (the timeline axis is sample-accurate, 01 §1).
pub fn read_audio(path: &Path) -> Result<Stereo, MediaError> {
    init();
    let mut ictx = ff::format::input(path).map_err(|e| MediaError::Open(format!("{}: {e}", path.display())))?;
    let Some(st) = ictx.streams().best(ff::media::Type::Audio) else { return Ok(Stereo::default()) };
    let idx = st.index();
    let mut dec =
        ff::codec::context::Context::from_parameters(st.parameters()).map_err(err)?.decoder().audio().map_err(err)?;
    let mut rs = ff::software::resampling::Context::get(
        dec.format(),
        dec.channel_layout(),
        dec.rate(),
        ff::format::Sample::F32(ff::format::sample::Type::Packed),
        ff::ChannelLayout::STEREO,
        RATE,
    )
    .map_err(err)?;
    let mut out = Stereo::default();
    let mut frame = ff::frame::Audio::empty();
    let mut push = |dec: &mut ff::decoder::Audio,
                    rs: &mut ff::software::resampling::Context,
                    out: &mut Stereo|
     -> Result<(), MediaError> {
        while dec.receive_frame(&mut frame).is_ok() {
            let mut conv = ff::frame::Audio::empty();
            rs.run(&frame, &mut conv).map_err(err)?;
            let n = conv.samples() * 2;
            let bytes = conv.data(0);
            out.s
                .extend(bytes[..n * 4].as_chunks::<4>().0.iter().map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])));
        }
        Ok(())
    };
    for (s, p) in ictx.packets() {
        if s.index() == idx {
            dec.send_packet(&p).map_err(err)?;
            push(&mut dec, &mut rs, &mut out)?;
        }
    }
    let _ = dec.send_eof();
    push(&mut dec, &mut rs, &mut out)?;
    Ok(out)
}

/// One encoded video packet, in the encoder's time base (frame units).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct RawPacket {
    pub pts: i64,
    pub dts: i64,
    pub key: bool,
    #[serde(skip)]
    pub data: Vec<u8>,
}

/// The hardware encoders tried in order, then the MediaFoundation fallback.
pub const H264_ENCODERS: [&str; 4] = ["h264_nvenc", "h264_qsv", "h264_amf", "h264_mf"];

/// An MP4 writer with a hardware H.264/HEVC encoder and AAC audio.
pub struct Mp4Writer {
    octx: ff::format::context::Output,
    venc: ff::encoder::Video,
    aenc: Option<ff::encoder::Audio>,
    vst: usize,
    ast: usize,
    scaler: Scaler,
    vtb: ff::Rational,
    atb: ff::Rational,
    frames: u32,
    apts: i64,
    abuf: Vec<f32>,
    pub backend: String,
    /// When set, every encoded video packet is also kept here (the GOP splice cache).
    pub record: Option<Vec<RawPacket>>,
    /// Stream-copied packets waiting for the encoder's output to pass their dts.
    copies: std::collections::VecDeque<RawPacket>,
}

impl std::fmt::Debug for Mp4Writer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Mp4Writer")
            .field("backend", &self.backend)
            .field("frames", &self.frames)
            .finish_non_exhaustive()
    }
}

impl Mp4Writer {
    /// Open an encoder for `settings`, trying hardware encoders first.
    pub fn create(path: &Path, s: &EncodeSettings, with_audio: bool) -> Result<Mp4Writer, MediaError> {
        init();
        let mut octx = ff::format::output(path).map_err(|e| MediaError::Encode(format!("{}: {e}", path.display())))?;
        let names: &[&str] = match s.codec {
            VideoCodec::H264 => &H264_ENCODERS,
            VideoCodec::Hevc => &["hevc_nvenc", "hevc_qsv", "hevc_amf", "hevc_mf"],
            VideoCodec::ProRes => &["prores_ks"],
            VideoCodec::Av1 => &["av1_nvenc", "av1_qsv", "av1_amf"],
        };
        let fps = ff::Rational::new(s.fps.as_f64().round() as i32 * 1000, 1000);
        let fps = if (s.fps.as_f64() - s.fps.as_f64().round()).abs() > 1e-6 {
            ff::Rational::new((s.fps.as_f64() * 1001.0).round() as i32, 1001)
        } else {
            fps
        };
        let vtb = fps.invert();
        let mut last_err = String::new();
        let mut opened = None;
        for name in names {
            let Some(codec) = ff::encoder::find_by_name(name) else { continue };
            let mut enc = match ff::codec::context::Context::new_with_codec(codec).encoder().video() {
                Ok(e) => e,
                Err(e) => {
                    last_err = e.to_string();
                    continue;
                }
            };
            enc.set_width(s.width);
            enc.set_height(s.height);
            enc.set_format(Pixel::NV12);
            enc.set_time_base(vtb);
            enc.set_frame_rate(Some(fps));
            enc.set_gop(s.gop);
            enc.set_max_b_frames(usize::from(s.b_frames));
            if s.rec709 {
                // the GPU output transform writes BT.709 limited range: say so in the stream
                enc.set_colorspace(ff::color::Space::BT709);
                enc.set_color_range(ff::color::Range::MPEG);
            }
            if octx.format().flags().contains(ff::format::Flags::GLOBAL_HEADER) {
                enc.set_flags(ff::codec::Flags::GLOBAL_HEADER);
            }
            let mut opts = ff::Dictionary::new();
            match s.rate {
                RateControl::Cbr { kbps } => {
                    enc.set_bit_rate(kbps as usize * 1000);
                    enc.set_max_bit_rate(kbps as usize * 1000);
                    opts.set("rc", "cbr");
                }
                RateControl::Cq { q } => {
                    // constant QP: a closed GOP's bits depend only on its own frames, so a GOP
                    // spliced from the cache is the GOP a fresh encode would write (01 §10)
                    opts.set("rc", "constqp");
                    opts.set("qp", &q.to_string());
                    opts.set("rc_mode", "CQP");
                    opts.set("global_quality", &q.to_string());
                    opts.set("qp_i", &q.to_string());
                    opts.set("qp_p", &q.to_string());
                }
            }
            if s.closed_gop {
                opts.set("forced-idr", "1");
            }
            if s.low_latency {
                opts.set("delay", "0");
                opts.set("zerolatency", "1");
            }
            match enc.open_as_with(codec, opts) {
                Ok(v) => {
                    opened = Some((v, (*name).to_owned(), codec));
                    break;
                }
                Err(e) => last_err = format!("{name}: {e}"),
            }
        }
        let Some((venc, backend, codec)) = opened else {
            return Err(MediaError::Encode(format!("no encoder opened ({last_err})")));
        };
        let mut vs = octx.add_stream(codec).map_err(err)?;
        vs.set_parameters(&venc);
        vs.set_time_base(vtb);
        let vst = vs.index();
        let (aenc, ast, atb) = if with_audio {
            let codec =
                ff::encoder::find(ff::codec::Id::AAC).ok_or_else(|| MediaError::Encode("no AAC encoder".into()))?;
            let mut a = ff::codec::context::Context::new_with_codec(codec).encoder().audio().map_err(err)?;
            a.set_rate(RATE as i32);
            a.set_channel_layout(ff::ChannelLayout::STEREO);
            a.set_format(ff::format::Sample::F32(ff::format::sample::Type::Planar));
            a.set_bit_rate(192_000);
            a.set_time_base(ff::Rational::new(1, RATE as i32));
            if octx.format().flags().contains(ff::format::Flags::GLOBAL_HEADER) {
                a.set_flags(ff::codec::Flags::GLOBAL_HEADER);
            }
            let a = a.open_as(codec).map_err(err)?;
            let mut st = octx.add_stream(codec).map_err(err)?;
            st.set_parameters(&a);
            st.set_time_base(ff::Rational::new(1, RATE as i32));
            (Some(a), st.index(), ff::Rational::new(1, RATE as i32))
        } else {
            (None, 0, ff::Rational::new(1, RATE as i32))
        };
        octx.write_header().map_err(err)?;
        let scaler = Scaler::get(
            Pixel::RGBA,
            s.width,
            s.height,
            Pixel::NV12,
            s.width,
            s.height,
            Flags::BITEXACT | Flags::ACCURATE_RND | Flags::BICUBIC,
        )
        .map_err(err)?;
        Ok(Mp4Writer {
            octx,
            venc,
            aenc,
            vst,
            ast,
            scaler,
            vtb,
            atb,
            frames: 0,
            apts: 0,
            abuf: Vec::new(),
            backend,
            record: None,
            copies: std::collections::VecDeque::new(),
        })
    }

    fn write_copy(&mut self, c: &RawPacket) -> Result<(), MediaError> {
        let mut p = ff::Packet::copy(&c.data);
        p.set_pts(Some(c.pts));
        p.set_dts(Some(c.dts));
        p.set_duration(1);
        if c.key {
            p.set_flags(ff::packet::Flags::KEY);
        }
        p.set_stream(self.vst);
        let otb = self.octx.stream(self.vst).map_or(self.vtb, |s| s.time_base());
        p.rescale_ts(self.vtb, otb);
        p.write_interleaved(&mut self.octx).map_err(err)
    }

    /// Write queued stream copies whose dts precede `before` (all of them for `None`).
    fn flush_copies(&mut self, before: Option<i64>) -> Result<(), MediaError> {
        while let Some(c) = self.copies.front() {
            if before.is_some_and(|b| c.dts >= b) {
                break;
            }
            if let Some(c) = self.copies.pop_front() {
                self.write_copy(&c)?;
            }
        }
        Ok(())
    }

    /// Splice previously encoded packets (a closed GOP) into the stream without re-encoding
    /// (01 §10). They are written in dts order with the encoder's own output.
    pub fn push_encoded(&mut self, pkts: Vec<RawPacket>) {
        self.copies.extend(pkts);
        self.copies.make_contiguous().sort_by_key(|c| c.dts);
    }

    fn drain_video(&mut self) -> Result<(), MediaError> {
        let mut p = ff::Packet::empty();
        while self.venc.receive_packet(&mut p).is_ok() {
            self.flush_copies(p.dts())?;
            if let Some(rec) = &mut self.record {
                rec.push(RawPacket {
                    pts: p.pts().unwrap_or(0),
                    dts: p.dts().unwrap_or(0),
                    key: p.is_key(),
                    data: p.data().map(<[u8]>::to_vec).unwrap_or_default(),
                });
            }
            // every frame lasts one frame: without it the MP4 muxer gives the last sample zero
            // duration and its edit list discards the final frame
            p.set_duration(1);
            p.set_stream(self.vst);
            let otb = self.octx.stream(self.vst).map_or(self.vtb, |s| s.time_base());
            p.rescale_ts(self.vtb, otb);
            p.write_interleaved(&mut self.octx).map_err(err)?;
        }
        Ok(())
    }

    fn drain_audio(&mut self) -> Result<(), MediaError> {
        let Some(a) = &mut self.aenc else { return Ok(()) };
        let mut p = ff::Packet::empty();
        while a.receive_packet(&mut p).is_ok() {
            p.set_stream(self.ast);
            let otb = self.octx.stream(self.ast).map_or(self.atb, |s| s.time_base());
            p.rescale_ts(self.atb, otb);
            p.write_interleaved(&mut self.octx).map_err(err)?;
        }
        Ok(())
    }

    /// Encode one RGBA8 frame.
    pub fn push_frame(&mut self, f: &CpuFrame, force_idr: bool) -> Result<(), MediaError> {
        let mut src = ff::frame::Video::new(Pixel::RGBA, f.desc.w, f.desc.h);
        let stride = src.stride(0);
        {
            let dst = src.data_mut(0);
            for y in 0..f.desc.h as usize {
                let s = y * f.stride as usize;
                dst[y * stride..y * stride + f.desc.w as usize * 4]
                    .copy_from_slice(&f.data[s..s + f.desc.w as usize * 4]);
            }
        }
        let mut nv = ff::frame::Video::empty();
        self.scaler.run(&src, &mut nv).map_err(err)?;
        nv.set_pts(Some(i64::from(self.frames)));
        if force_idr {
            nv.set_kind(ff::picture::Type::I);
        }
        self.venc.send_frame(&nv).map_err(|e| MediaError::Encode(e.to_string()))?;
        self.frames += 1;
        self.drain_video()
    }

    /// Encode one NV12 frame (Y plane then interleaved UV plane, tightly packed), as produced by
    /// the engine's GPU output transform: no CPU colour conversion on the export path.
    pub fn push_nv12(&mut self, f: &CpuFrame, force_idr: bool) -> Result<(), MediaError> {
        let at = i64::from(self.frames);
        self.push_nv12_at(f, force_idr, at)
    }

    /// Encode one NV12 frame at output frame index `index` (frames between spliced GOPs).
    pub fn push_nv12_at(&mut self, f: &CpuFrame, force_idr: bool, index: i64) -> Result<(), MediaError> {
        let (w, h) = (f.desc.w as usize, f.desc.h as usize);
        if f.data.len() < w * h * 3 / 2 {
            return Err(MediaError::Encode("short NV12 frame".into()));
        }
        let mut nv = ff::frame::Video::new(Pixel::NV12, f.desc.w, f.desc.h);
        let ys = nv.stride(0);
        for y in 0..h {
            nv.data_mut(0)[y * ys..y * ys + w].copy_from_slice(&f.data[y * w..y * w + w]);
        }
        let uvs = nv.stride(1);
        let base = w * h;
        for y in 0..h / 2 {
            nv.data_mut(1)[y * uvs..y * uvs + w].copy_from_slice(&f.data[base + y * w..base + y * w + w]);
        }
        nv.set_pts(Some(index));
        if force_idr {
            nv.set_kind(ff::picture::Type::I);
        }
        self.venc.send_frame(&nv).map_err(|e| MediaError::Encode(e.to_string()))?;
        self.frames += 1;
        self.drain_video()
    }

    /// Count spliced frames into the frame total.
    pub fn count_spliced(&mut self, n: u32) {
        self.frames += n;
    }

    /// Convert RGBA8 to NV12 with swscale (reference conversion for tests and stills).
    pub fn rgba_to_nv12(&mut self, f: &CpuFrame) -> Result<Vec<u8>, MediaError> {
        let mut src = ff::frame::Video::new(Pixel::RGBA, f.desc.w, f.desc.h);
        let stride = src.stride(0);
        for y in 0..f.desc.h as usize {
            let s = y * f.stride as usize;
            src.data_mut(0)[y * stride..y * stride + f.desc.w as usize * 4]
                .copy_from_slice(&f.data[s..s + f.desc.w as usize * 4]);
        }
        let mut nv = ff::frame::Video::empty();
        self.scaler.run(&src, &mut nv).map_err(err)?;
        let (w, h) = (f.desc.w as usize, f.desc.h as usize);
        let mut out = Vec::with_capacity(w * h * 3 / 2);
        for y in 0..h {
            out.extend_from_slice(&nv.data(0)[y * nv.stride(0)..y * nv.stride(0) + w]);
        }
        for y in 0..h / 2 {
            out.extend_from_slice(&nv.data(1)[y * nv.stride(1)..y * nv.stride(1) + w]);
        }
        Ok(out)
    }

    /// Queue interleaved stereo samples.
    pub fn push_audio(&mut self, s: &[f32]) -> Result<(), MediaError> {
        self.abuf.extend_from_slice(s);
        self.flush_audio(false)
    }

    fn flush_audio(&mut self, last: bool) -> Result<(), MediaError> {
        let Some(a) = &mut self.aenc else { return Ok(()) };
        let n = a.frame_size().max(1) as usize;
        while self.abuf.len() >= n * 2 || (last && !self.abuf.is_empty()) {
            let take = (n * 2).min(self.abuf.len());
            let chunk: Vec<f32> = self.abuf.drain(..take).collect();
            let mut fr = ff::frame::Audio::new(
                ff::format::Sample::F32(ff::format::sample::Type::Planar),
                n,
                ff::ChannelLayout::STEREO,
            );
            fr.set_rate(RATE);
            for ch in 0..2 {
                let plane = fr.plane_mut::<f32>(ch);
                for (i, v) in plane.iter_mut().enumerate() {
                    *v = chunk.get(i * 2 + ch).copied().unwrap_or(0.0);
                }
            }
            fr.set_pts(Some(self.apts));
            self.apts += n as i64;
            if let Some(a) = &mut self.aenc {
                a.send_frame(&fr).map_err(err)?;
            }
            self.drain_audio()?;
        }
        Ok(())
    }

    /// Flush encoders and write the trailer.
    pub fn finish(self) -> Result<(u32, String), MediaError> {
        self.finish_recorded().map(|(n, b, _)| (n, b))
    }

    /// Flush, write the trailer and hand back the recorded packets (when recording).
    pub fn finish_recorded(mut self) -> Result<(u32, String, Vec<RawPacket>), MediaError> {
        self.venc.send_eof().map_err(err)?;
        self.drain_video()?;
        self.flush_copies(None)?;
        self.flush_audio(true)?;
        if let Some(a) = &mut self.aenc {
            a.send_eof().map_err(err)?;
        }
        self.drain_audio()?;
        self.octx.write_trailer().map_err(err)?;
        Ok((self.frames, self.backend, self.record.take().unwrap_or_default()))
    }
}
