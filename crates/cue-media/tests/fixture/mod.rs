//! Shared cue-media test fixtures: real clips made once with FFmpeg, and a `Locator` over them.
#![allow(dead_code, clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::path::{Path, PathBuf};
use std::process::Command;

use crate::common::root;
use cue_contracts::ids::{MediaRef, ResRef};
use cue_contracts::media::{CpuFrame, FrameDesc, PixelFormat};
use cue_contracts::time::Ticks;
use cue_core::compositor::load_png;
use cue_media::export::Locator;

/// Make a 20 s 540×960 30 fps fixture with a 220 Hz "voice" once, with the first video encoder
/// in `encoders` that works.
pub fn make_clip(name: &str, encoders: &[&[&str]]) -> PathBuf {
    let dir = root().join("target/cue-media-fixtures");
    std::fs::create_dir_all(&dir).unwrap();
    let p = dir.join(name);
    if p.exists() {
        return p;
    }
    for enc in encoders {
        let ok = Command::new("ffmpeg")
            .args([
                "-y",
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc2=size=540x960:rate=30:duration=20",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=220:sample_rate=48000:duration=20",
            ])
            .args(*enc)
            .args(["-g", "30", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest"])
            .arg(&p)
            .status()
            .expect("ffmpeg on PATH (source env.sh)")
            .success();
        if ok {
            return p;
        }
    }
    panic!("fixture clip {name}: no encoder in {encoders:?} worked");
}

/// The main fixture: H.264, like every phone and camera clip (hardware encoders first, then
/// MediaFoundation, which every Windows has).
pub fn clip() -> PathBuf {
    make_clip(
        "clip_h264.mp4",
        &[
            &["-c:v", "h264_nvenc", "-rc", "constqp", "-qp", "18"],
            &["-c:v", "h264_qsv", "-global_quality", "18"],
            &["-c:v", "h264_amf", "-rc", "cqp", "-qp_i", "18", "-qp_p", "18"],
            &["-c:v", "h264_mf", "-b:v", "8M"],
        ],
    )
}

/// An MPEG-4 Part 2 clip: a codec no D3D11VA/D3D12VA profile decodes (the software fallback).
pub fn clip_mpeg4() -> PathBuf {
    make_clip("clip_mpeg4.mp4", &[&["-c:v", "mpeg4", "-q:v", "3"]])
}

pub struct Loc {
    pub clip: PathBuf,
}

impl Locator for Loc {
    fn media(&self, _m: &MediaRef) -> Option<PathBuf> {
        Some(self.clip.clone())
    }
    fn part_dir(&self, set: &ResRef) -> Option<PathBuf> {
        Some(
            Path::new(env!("CARGO_MANIFEST_DIR"))
                .join("../cue-core/tests/assets")
                .join(set.as_str().strip_prefix("@res:")?),
        )
    }
    fn identity(&self, m: &MediaRef) -> Option<cue_contracts::ids::ContentHash> {
        cue_media::export::file_identity(m, &self.clip)
    }
    fn depth(&self, _m: &MediaRef, _t: Ticks) -> Option<CpuFrame> {
        // the fixture clip is not indexed: no depth plane
        None
    }
    fn matte(&self, _m: &MediaRef, _t: Ticks) -> Option<CpuFrame> {
        // the fixture's matte is one still (the index's per-frame matte arrives with P3); decode
        // it once, as the index's matte cache would
        static MATTE: std::sync::OnceLock<Option<CpuFrame>> = std::sync::OnceLock::new();
        MATTE
            .get_or_init(|| {
                let f =
                    load_png(&Path::new(env!("CARGO_MANIFEST_DIR")).join("../cue-core/tests/assets/footage/matte.png"))
                        .ok()?;
                let data: Vec<u8> = f.data.as_chunks::<4>().0.iter().map(|p| p[0]).collect();
                Some(CpuFrame {
                    desc: FrameDesc { w: f.desc.w, h: f.desc.h, format: PixelFormat::R8 },
                    stride: f.desc.w,
                    pts: Ticks::ZERO,
                    data,
                })
            })
            .clone()
    }
}
