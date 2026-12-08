//! The frozen engine traits end to end (11 §5 P2), driven only through trait objects:
//! `MediaDecoder` (probe, intra proxy, proxy-preferring open, audio, caps), `Renderer` +
//! `MediaEncoder` (an export whose decoded frames match the engine's own render), and the
//! preview transport (`PreviewSink` behind `PreviewStream`: one packet per frame, IDRs on seek
//! and every 2 s, the 6-packet window dropping to the next IDR, exact stills, the raw fallback).
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

#[path = "../../cue-doc/tests/common/mod.rs"]
mod common;
mod fixture;

use std::path::{Path, PathBuf};
use std::process::Command;

use common::*;
use cue_contracts::media::{CpuFrame, FrameDesc, PixelFormat, Quality, VideoCodec};
use cue_contracts::time::{TICKS_PER_SECOND, Ticks};
use cue_contracts::traits::{MediaDecoder, MediaEncoder, RenderError, Renderer, SinkError};
use cue_core::compositor::Engine;
use cue_core::solver::NoTracks;
use cue_doc::compile::DocCompiler;
use cue_doc::ir::Ir;
use cue_doc::resolve::Ctx;
use cue_media::adapters::{
    EngineRenderer, FfDecoder, FfEncoder, FileSink, PreviewStream, ProxyLocator, Pushed, preview_channel,
    preview_settings,
};
use cue_media::audio::MixSettings;
use cue_media::export::{export_settings, footage_plan};
use cue_media::ff::{self, DecodePref, Fit, VideoReader};
use fixture::*;

fn out_dir() -> PathBuf {
    let d = root().join("target/cue-media-fixtures/traits");
    std::fs::create_dir_all(&d).unwrap();
    d
}

fn golden() -> Ir {
    let (lib, style, records, res, reg) = (library(), style("arthur"), records(), FileRes::new(), registry(&[]));
    let ctx = Ctx { lib: &lib, style: &style, records: &records, res: &res, registry: &reg };
    DocCompiler::new()
        .compile_src(&fixture("scene/valid/arthur-b07.kdl"), &ctx, 0)
        .unwrap_or_else(|d| panic!("{d:?}"))
        .ir
}

/// Y-plane PSNR of two packed NV12 frames of one size.
fn psnr_y(a: &[u8], b: &[u8], w: u32, h: u32) -> f64 {
    let n = (w * h) as usize;
    let mse = a[..n].iter().zip(&b[..n]).map(|(x, y)| (f64::from(*x) - f64::from(*y)).powi(2)).sum::<f64>() / n as f64;
    if mse == 0.0 { f64::INFINITY } else { 10.0 * (255.0f64 * 255.0 / mse).log10() }
}

/// Decode an Annex-B H.264 stream with the FFmpeg CLI into packed NV12 frames; `-v error`
/// output must be empty (a stream that starts at an IDR decodes cleanly).
fn decode_annex_b(path: &Path, w: u32, h: u32) -> Vec<Vec<u8>> {
    let out = Command::new("ffmpeg")
        .args(["-v", "error", "-f", "h264", "-i"])
        .arg(path)
        .args(["-f", "rawvideo", "-pix_fmt", "nv12", "-"])
        .output()
        .expect("ffmpeg on PATH (source env.sh)");
    let err = String::from_utf8_lossy(&out.stderr);
    assert!(out.status.success() && err.trim().is_empty(), "the stream decodes cleanly: {err}");
    let size = (w * h * 3 / 2) as usize;
    assert_eq!(out.stdout.len() % size, 0);
    out.stdout.chunks(size).map(<[u8]>::to_vec).collect()
}

/// NAL unit types of an Annex-B packet.
fn nal_types(b: &[u8]) -> Vec<u8> {
    let mut t = Vec::new();
    let mut i = 0;
    while i + 3 < b.len() {
        if b[i] == 0 && b[i + 1] == 0 && b[i + 2] == 1 {
            t.push(b[i + 3] & 0x1f);
            i += 3;
        } else {
            i += 1;
        }
    }
    t
}

#[test]
fn decoder_trait_object_probes_makes_proxies_and_reads_audio() {
    let clip = clip();
    let mut dec: Box<dyn MediaDecoder> = Box::new(FfDecoder::new("test adapter", 4096));
    let info = dec.probe(&clip).unwrap();
    assert_eq!((info.width, info.height), (540, 960));
    // the intra proxy (02 stage 1): half height, every frame an IDR, same grid and audio
    let proxy = out_dir().join("clip.proxy.mp4");
    let _ = std::fs::remove_file(&proxy);
    let t = std::time::Instant::now();
    let p = dec.make_proxy(&clip, &proxy, 480).unwrap();
    eprintln!("proxy: {}x{} {:.2}s in {:?}", p.width, p.height, p.duration.as_secs_f64(), t.elapsed());
    assert_eq!((p.width, p.height), (270, 480));
    assert_eq!((p.fps_num * info.fps_den), (info.fps_num * p.fps_den), "the source frame grid");
    assert!((p.duration.as_secs_f64() - info.duration.as_secs_f64()).abs() < 0.1);
    assert!(p.audio_codec.is_some(), "the proxy carries the audio");
    let keys = ff::video_keyframes(&proxy).unwrap();
    let frames = (info.duration.as_secs_f64() * 30.0).round() as usize;
    assert_eq!(keys.len(), frames, "one packet per source frame");
    assert!(keys.iter().all(|k| *k), "an intra proxy: every frame decodes alone");
    // a proxy-preferring open reads the proxy; the proxy is the picture, smaller
    let sp = dec.open(&clip, true).unwrap();
    let so = dec.open(&clip, false).unwrap();
    let at = Ticks::from_secs_f64(5.0);
    let fp = dec.frame_at(sp, at).unwrap();
    let fo = dec.frame_at(so, at).unwrap();
    assert_eq!((fp.desc.w, fp.desc.h), (270, 480));
    assert_eq!((fo.desc.w, fo.desc.h), (540, 960));
    let down = Fit::default().nv12(&fo, 270, 480).unwrap();
    let fpn = Fit::default().nv12(&fp, 270, 480).unwrap();
    let q = psnr_y(&fpn.data, &down.data, 270, 480);
    eprintln!("proxy vs downscaled original at 5 s: Y PSNR {q:.1} dB");
    assert!(q > 30.0, "the proxy shows the same frame ({q:.1} dB)");
    // audio: 48 kHz interleaved stereo from `start`, silence past the end
    let a = dec.audio(so, Ticks::from_secs_f64(1.0), 4800).unwrap();
    assert_eq!((a.channels, a.samples.len()), (2, 9600));
    let rms = (a.samples.iter().map(|s| f64::from(*s).powi(2)).sum::<f64>() / 9600.0).sqrt();
    assert!(rms > 0.05, "the 220 Hz voice is there (rms {rms:.3})");
    let tail = dec.audio(so, Ticks::from_secs_f64(30.0), 100).unwrap();
    assert!(tail.samples.iter().all(|s| *s == 0.0));
    // caps: what this machine really opens
    let caps = dec.caps();
    eprintln!("caps: {caps:?}");
    assert!(caps.encode.iter().any(|(c, _)| *c == VideoCodec::H264), "an H.264 encoder opens");
    dec.close(sp);
    assert!(dec.frame_at(sp, at).is_err(), "a closed stream is gone");
}

#[test]
fn export_through_trait_objects_matches_the_engine() {
    let loc = Loc { clip: clip() };
    let ir = golden();
    let mut engine = Engine::new(&root().join("library")).unwrap();
    let mut er = EngineRenderer::new(&mut engine, &loc, None, &NoTracks, MixSettings::default());
    let r: &mut dyn Renderer<Graph = Ir> = &mut er;
    let (w, h) = (ir.canvas[0], ir.canvas[1]);
    let mut enc: Box<dyn MediaEncoder> = Box::new(FfEncoder::new(true));
    let out = out_dir().join("trait-export.mp4");
    enc.begin(&export_settings(&ir), Some(&out)).unwrap();
    let t = std::time::Instant::now();
    for f in 0..ir.frames {
        r.render_into(&ir, f, Quality::Export, enc.as_mut()).unwrap();
    }
    let samples = (ir.frames as f64 / ir.fps.as_f64() * 48_000.0).round() as usize;
    let audio = r.mix_audio(&ir, Ticks::ZERO, samples).unwrap();
    enc.push_audio(&audio).unwrap();
    let rep = enc.finish().unwrap();
    eprintln!(
        "trait export: {} frames {w}x{h} via {} in {:?}, {} bytes, {:.1} LUFS, {:.2} dBTP",
        rep.frames,
        rep.backend,
        t.elapsed(),
        rep.bytes,
        rep.loudness_lufs,
        rep.true_peak_db
    );
    assert_eq!(i64::from(rep.frames), ir.frames);
    assert!(rep.bytes > 0 && rep.path.ends_with("trait-export.mp4"));
    assert!((rep.loudness_lufs + 14.0).abs() < 1.0, "{}", rep.loudness_lufs);
    assert!(rep.true_peak_db <= -0.9, "{}", rep.true_peak_db);
    // the file is the engine's frames: decoded, they match a fresh render within coding noise
    let mut rd = VideoReader::open_with(&out, DecodePref::Software).unwrap();
    let tpf = ir.fps.ticks_per_frame();
    for f in [0, ir.frames / 3, ir.frames - 1] {
        let decoded = rd.frame_at(Ticks(f * tpf)).unwrap();
        assert_eq!(decoded.desc.format, PixelFormat::Nv12);
        let want = r.render(&ir, f, FrameDesc { w, h, format: PixelFormat::Nv12 }, Quality::Export).unwrap();
        let q = psnr_y(&decoded.data, &want.frame.data, w, h);
        eprintln!("frame {f}: Y PSNR {q:.1} dB");
        assert!(q > 38.0, "frame {f}: {q:.1} dB");
    }
    // the same render as RGBA and NV12 has a pixel hash; out of range is typed
    let a = r.render(&ir, 3, FrameDesc { w: 270, h: 480, format: PixelFormat::Rgba8 }, Quality::Export).unwrap();
    let b = r.render(&ir, 3, FrameDesc { w: 270, h: 480, format: PixelFormat::Rgba8 }, Quality::Export).unwrap();
    assert_eq!(a.hash, b.hash, "deterministic");
    assert_eq!(
        r.render(&ir, ir.frames, FrameDesc { w: 270, h: 480, format: PixelFormat::Rgba8 }, Quality::Export).err(),
        Some(RenderError::OutOfRange(ir.frames))
    );
    // a packet encoder has no place in render_into
    let mut pk: Box<dyn MediaEncoder> = Box::new(FfEncoder::new(false));
    pk.begin(&preview_settings(540, 960, ir.fps), None).unwrap();
    assert!(matches!(r.render_into(&ir, 0, Quality::Preview, pk.as_mut()), Err(RenderError::Internal(_))));
    let b = r.budget();
    eprintln!("budget: {b:?}");
    assert!(b.cap_mb > 0 && b.used_mb > 0 && b.os_budget_mb >= b.cap_mb);
}

#[test]
fn preview_stream_is_low_latency_and_drops_to_the_next_idr() {
    let clip = clip();
    let loc = Loc { clip: clip.clone() };
    let ir = golden();
    // preview reads the intra proxy (01 §13)
    let proxy_file = out_dir().join("preview.proxy.mp4");
    if !proxy_file.exists() {
        ff::make_proxy(&clip, &proxy_file, 480).unwrap();
    }
    let mut proxies = ProxyLocator::new(&loc);
    for (m, _) in footage_plan(&ir) {
        proxies.insert(&m, proxy_file.clone());
    }
    let mut engine = Engine::new(&root().join("library")).unwrap();
    let mut er = EngineRenderer::new(&mut engine, &loc, Some(&proxies), &NoTracks, MixSettings::default());
    let r: &mut dyn Renderer<Graph = Ir> = &mut er;
    let (cw, ch) = (540, 960);
    let card = |r: &mut dyn Renderer<Graph = Ir>, f: i64| -> CpuFrame {
        r.render(&ir, f, FrameDesc { w: cw, h: ch, format: PixelFormat::Nv12 }, Quality::Preview).unwrap().frame
    };
    let settings = preview_settings(cw, ch, ir.fps);
    let gop = i64::from(settings.gop);

    // 1. a consumer that keeps up: one packet per frame, IDRs at 0, on the seek and 2 s after
    let n = ir.frames.min(gop * 2 + 10);
    let seek_at = gop / 2 + 3;
    let (sink, rx) = preview_channel();
    let consumer = std::thread::spawn(move || {
        let ps: Vec<_> = rx.packets.iter().collect();
        let stills: Vec<_> = rx.stills.try_iter().collect();
        (ps, stills)
    });
    let mut stream = PreviewStream::new(settings.clone(), Box::new(FfEncoder::new(false)), Box::new(sink));
    assert!(!stream.is_raw(), "a hardware (or MediaFoundation) encoder opened");
    let mut rendered = Vec::new();
    let t = std::time::Instant::now();
    let mut last_idr = 0;
    for f in 0..n {
        let fr = card(r, f);
        let got = stream.push(&fr, f == seek_at).unwrap();
        // every seek is an IDR, and the 2 s cadence counts from the last IDR
        let expect_key = f == 0 || f == seek_at || f - last_idr == gop;
        if expect_key {
            last_idr = f;
        }
        assert_eq!(got, Pushed::Sent { packets: 1, keyframe: expect_key }, "frame {f}: one packet, out at once");
        rendered.push(fr.data);
    }
    let per_frame = t.elapsed() / n as u32;
    let rgba = r.render(&ir, 5, FrameDesc { w: cw, h: ch, format: PixelFormat::Rgba8 }, Quality::Preview).unwrap();
    stream.still(&rgba.frame).unwrap();
    let (report, stats) = stream.finish().unwrap();
    eprintln!("preview: {n} frames via {} ({per_frame:?}/frame render+encode), {stats:?}", report.backend);
    assert_eq!((stats.dropped, stats.packets), (0, n as u64));
    let (packets, stills) = consumer.join().unwrap();
    assert_eq!(packets.len() as i64, n);
    for (i, p) in packets.iter().enumerate() {
        assert_eq!(p.seq, i as u64);
        assert_eq!(p.pts, ir.fps.frame_start(i as i64));
        if p.keyframe {
            let t = nal_types(&p.bytes);
            assert!(t.contains(&7) && t.contains(&8) && t.contains(&5), "IDR {i} carries SPS/PPS in band: {t:?}");
        }
    }
    assert_eq!(stills.len(), 1);
    assert_eq!(stills[0].data, rgba.frame.data, "the still is the exact RGBA frame");
    let es = out_dir().join("preview.h264");
    std::fs::write(&es, packets.iter().flat_map(|p| p.bytes.clone()).collect::<Vec<u8>>()).unwrap();
    let decoded = decode_annex_b(&es, cw, ch);
    assert_eq!(decoded.len() as i64, n);
    let worst = decoded.iter().zip(&rendered).map(|(d, r)| psnr_y(d, r, cw, ch)).fold(f64::INFINITY, f64::min);
    eprintln!("preview stream: worst Y PSNR {worst:.1} dB at {:?}", report.backend);
    assert!(worst > 30.0, "{worst:.1} dB");

    // 2. a consumer that stalls: the window fills, packets drop until a forced IDR gets through
    let (sink, rx) = preview_channel();
    let mut stream = PreviewStream::new(settings.clone(), Box::new(FfEncoder::new(false)), Box::new(sink));
    let frames: Vec<CpuFrame> = (0..14).map(|f| card(r, f)).collect();
    let mut outcomes = Vec::new();
    for fr in &frames[..12] {
        outcomes.push(stream.push(fr, false).unwrap());
    }
    assert!(outcomes[..6].iter().all(|o| matches!(o, Pushed::Sent { .. })), "{outcomes:?}");
    assert!(outcomes[6..].iter().all(|o| *o == Pushed::Dropped), "past the window: dropped, {outcomes:?}");
    let first: Vec<_> = rx.packets.try_iter().collect();
    assert_eq!(first.len(), 6, "the 6-packet window");
    assert_eq!(stream.push(&frames[12], false).unwrap(), Pushed::Sent { packets: 1, keyframe: true }, "next IDR");
    assert_eq!(stream.push(&frames[13], false).unwrap(), Pushed::Sent { packets: 1, keyframe: false });
    let rest: Vec<_> = rx.packets.try_iter().collect();
    assert_eq!(rest.len(), 2);
    assert!(stream.stats.forced_idr >= 6);
    let es = out_dir().join("preview-dropped.h264");
    std::fs::write(&es, first.iter().chain(&rest).flat_map(|p| p.bytes.clone()).collect::<Vec<u8>>()).unwrap();
    let decoded = decode_annex_b(&es, cw, ch);
    assert_eq!(decoded.len(), 8, "the gap is clean: the stream resumes at an IDR");
    assert!(psnr_y(&decoded[6], &frames[12].data, cw, ch) > 30.0);
    // 3. the consumer goes away: the producer is told, never blocked
    drop(rx);
    assert_eq!(stream.push(&frames[0], false), Err(SinkError::Closed));

    // 4. the file sink: the real path in tests
    let es = out_dir().join("preview-file.h264");
    let mut stream =
        PreviewStream::new(settings.clone(), Box::new(FfEncoder::new(false)), Box::new(FileSink::create(&es).unwrap()));
    for fr in &frames {
        stream.push(fr, false).unwrap();
    }
    stream.still(&rgba.frame).unwrap();
    drop(stream.finish().unwrap());
    assert_eq!(decode_annex_b(&es, cw, ch).len(), frames.len());
    assert!(es.with_extension("stills").join("still-00000.png").exists());

    // 5. no encoder for the settings (ProRes takes no NV12): raw RGBA8 stills, 30 fps cap
    let mut raw_settings = settings;
    raw_settings.codec = VideoCodec::ProRes;
    let (sink, rx) = preview_channel();
    let mut stream = PreviewStream::new(raw_settings, Box::new(FfEncoder::new(false)), Box::new(sink));
    assert!(stream.is_raw());
    let mut sixty = frames[0].clone();
    let mut kinds = Vec::new();
    for i in 0..10 {
        sixty.pts = Ticks(i * TICKS_PER_SECOND / 60);
        kinds.push(stream.push(&sixty, false).unwrap());
    }
    assert_eq!(kinds.iter().filter(|k| **k == Pushed::Raw).count(), 5, "60 fps in, 30 fps out: {kinds:?}");
    let stills: Vec<_> = rx.stills.try_iter().collect();
    assert_eq!(stills.len(), 5);
    assert!(stills.iter().all(|s| s.desc.format == PixelFormat::Rgba8 && (s.desc.w, s.desc.h) == (cw, ch)));
}
