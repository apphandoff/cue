//! Media types at the engine boundary: frames, packets, probe info, encode settings and audio
//! buffers. GPU resources never cross a crate boundary; these are the CPU-visible contracts.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::time::{Fps, Ticks};

/// Pixel formats that cross the boundary.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum PixelFormat {
    Rgba8,
    Rgba16f,
    Nv12,
    /// 10-bit 4:2:0 (P010).
    P010,
    R8,
    R16,
}

impl PixelFormat {
    /// Bytes for a w×h frame, tightly packed.
    #[must_use]
    pub const fn frame_bytes(self, w: u32, h: u32) -> usize {
        let px = w as usize * h as usize;
        match self {
            PixelFormat::Rgba8 => px * 4,
            PixelFormat::Rgba16f => px * 8,
            PixelFormat::Nv12 => px + px / 2,
            PixelFormat::P010 => (px + px / 2) * 2,
            PixelFormat::R8 => px,
            PixelFormat::R16 => px * 2,
        }
    }
}

/// A frame's shape.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct FrameDesc {
    pub w: u32,
    pub h: u32,
    pub format: PixelFormat,
}

/// A CPU frame (exact stills, readbacks, raw fallback, decode output on software paths).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CpuFrame {
    pub desc: FrameDesc,
    /// Row stride in bytes of the first plane.
    pub stride: u32,
    pub pts: Ticks,
    pub data: Vec<u8>,
}

impl CpuFrame {
    /// Is the buffer large enough for its description?
    #[must_use]
    pub fn is_consistent(&self) -> bool {
        self.stride as usize >= self.desc.w as usize * bpp_first_plane(self.desc.format)
            && self.data.len()
                >= self
                    .desc
                    .format
                    .frame_bytes(self.desc.w, self.desc.h)
                    .min(self.stride as usize * self.desc.h as usize)
    }
}

const fn bpp_first_plane(f: PixelFormat) -> usize {
    match f {
        PixelFormat::Rgba8 => 4,
        PixelFormat::Rgba16f => 8,
        PixelFormat::Nv12 | PixelFormat::R8 => 1,
        PixelFormat::P010 | PixelFormat::R16 => 2,
    }
}

/// One encoded preview or export packet (01 §10).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncodedPacket {
    pub seq: u64,
    pub pts: Ticks,
    pub keyframe: bool,
    pub bytes: Vec<u8>,
}

impl EncodedPacket {
    /// Wire layout on the Tauri channel: `seq u64 LE | pts i64 LE | flags u8 | payload`.
    #[must_use]
    pub fn to_wire(&self) -> Vec<u8> {
        let mut v = Vec::with_capacity(17 + self.bytes.len());
        v.extend_from_slice(&self.seq.to_le_bytes());
        v.extend_from_slice(&self.pts.0.to_le_bytes());
        v.push(u8::from(self.keyframe));
        v.extend_from_slice(&self.bytes);
        v
    }
    /// Parse the wire layout.
    #[must_use]
    pub fn from_wire(b: &[u8]) -> Option<EncodedPacket> {
        if b.len() < 17 {
            return None;
        }
        let seq = u64::from_le_bytes(b[0..8].try_into().ok()?);
        let pts = i64::from_le_bytes(b[8..16].try_into().ok()?);
        Some(EncodedPacket { seq, pts: Ticks(pts), keyframe: b[16] & 1 == 1, bytes: b[17..].to_vec() })
    }
}

/// Video codecs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum VideoCodec {
    H264,
    Hevc,
    ProRes,
    Av1,
}

/// Hardware encoder/decoder backends.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum HwBackend {
    Nvenc,
    Nvdec,
    Qsv,
    Amf,
    D3d11va,
    VideoToolbox,
    Software,
}

/// What the machine can do, probed on first run and cached (10 §10).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct HwCaps {
    pub adapter: String,
    pub vram_budget_mb: u32,
    pub decode: Vec<(VideoCodec, HwBackend)>,
    pub encode: Vec<(VideoCodec, HwBackend)>,
}

/// Probe result for one media file.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct MediaInfo {
    pub duration: Ticks,
    pub width: u32,
    pub height: u32,
    /// The source frame rate as a rational.
    pub fps_num: u32,
    pub fps_den: u32,
    pub video_codec: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub audio_codec: Option<String>,
    pub audio_rate: u32,
    pub audio_channels: u16,
    pub rotation_deg: i32,
    /// Variable frame rate source (needs conforming at proxy time).
    pub vfr: bool,
}

/// Render quality: one graph, two clocks (00 invariant 2). Only resolution and proxies differ.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum Quality {
    Preview,
    Export,
}

/// Rate control.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "mode", rename_all = "lowercase")]
pub enum RateControl {
    Cbr { kbps: u32 },
    Cq { q: u8 },
}

/// Encoder settings for preview streams and exports.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct EncodeSettings {
    pub codec: VideoCodec,
    pub width: u32,
    pub height: u32,
    pub fps: Fps,
    /// 10-bit output (export) or 8-bit (preview).
    pub ten_bit: bool,
    pub rate: RateControl,
    /// IDR interval in frames (preview: every 2 s; export: closed GOPs).
    pub gop: u32,
    pub b_frames: u8,
    pub low_latency: bool,
    pub closed_gop: bool,
    /// Rec.709 out.
    pub rec709: bool,
}

impl EncodeSettings {
    /// The preview stream at a card size (01 §10): H.264, no B-frames, CBR, IDR every 2 s.
    #[must_use]
    pub fn preview(width: u32, height: u32, fps: Fps) -> Self {
        let kbps = if u64::from(width) * u64::from(height) >= 1080 * 1920 { 12_000 } else { 4_000 };
        Self {
            codec: VideoCodec::H264,
            width,
            height,
            fps,
            ten_bit: false,
            rate: RateControl::Cbr { kbps },
            gop: (fps.as_f64() * 2.0).round() as u32,
            b_frames: 0,
            low_latency: true,
            closed_gop: true,
            rec709: true,
        }
    }
}

/// Interleaved f32 audio at 48 kHz.
#[derive(Debug, Clone, PartialEq)]
pub struct AudioBuffer {
    pub start: Ticks,
    pub channels: u16,
    pub samples: Vec<f32>,
}

impl AudioBuffer {
    #[must_use]
    pub fn frames(&self) -> usize {
        if self.channels == 0 { 0 } else { self.samples.len() / self.channels as usize }
    }
}

/// An event on the engine bus (01 §11), emitted at compile time into `events.jsonl`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct BusEvent {
    pub t: Ticks,
    pub beat: crate::ids::BeatId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub node: Option<crate::ids::NodeId>,
    pub kind: BusKind,
}

/// Bus event kinds. v1.5 sfx subscribes here with no foundation change.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum BusKind {
    /// An audio transient of the source (v1 §2.5): shaders ring on it (`audio_energy()`).
    Transient,
    CaptionIn,
    CaptionOut,
    SceneEnter,
    Transition,
    Hit,
    StateChange,
    #[serde(rename = "rig.open")]
    RigOpen,
    #[serde(rename = "rig.snap")]
    RigSnap,
    #[serde(rename = "rig.fill")]
    RigFill,
    #[serde(rename = "rig.split")]
    RigSplit,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn packet_wire_roundtrip() {
        let p = EncodedPacket { seq: 7, pts: Ticks(8000), keyframe: true, bytes: vec![0, 0, 1, 0x65] };
        assert_eq!(EncodedPacket::from_wire(&p.to_wire()), Some(p));
    }

    #[test]
    fn preview_settings() {
        let s = EncodeSettings::preview(540, 960, Fps::F30);
        assert_eq!(s.gop, 60);
        assert_eq!(s.b_frames, 0);
        assert!(matches!(s.rate, RateControl::Cbr { kbps: 4000 }));
    }
}
