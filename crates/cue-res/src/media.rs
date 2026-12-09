//! Reading a resource's pixels and facts: still images through `image`, video (b-roll) through
//! the engine's FFmpeg reader (a frame from the middle stands for the clip), and the kinds that
//! have no pixels (fonts, LUTs, music).

use std::path::Path;

use cue_contracts::time::Ticks;
use cue_contracts::verbs::ResKind;
use image::RgbaImage;

use crate::ResErr;

/// What a file is, measured.
#[derive(Debug, Clone, PartialEq)]
pub struct Facts {
    pub w: u32,
    pub h: u32,
    pub dur_ms: u32,
    pub alpha: bool,
}

/// Kinds whose resources are pictures (image embedding + thumbnail).
#[must_use]
pub fn visual(kind: ResKind) -> bool {
    !matches!(kind, ResKind::Font | ResKind::Lut | ResKind::Music | ResKind::Component)
}

fn storage(p: &Path, e: impl std::fmt::Display) -> ResErr {
    ResErr::Storage(format!("{}: {e}", p.display()))
}

/// A file's representative picture: the image itself, the middle frame of a video, the lowest
/// part of a part set (its base), or the first PNG of an illustration folder.
pub fn picture(path: &Path, kind: ResKind) -> Result<RgbaImage, ResErr> {
    if path.is_dir() {
        return dir_picture(path, kind);
    }
    if path.extension().is_some_and(|x| x.eq_ignore_ascii_case("svg")) {
        return svg_picture(path);
    }
    match kind {
        ResKind::Broll => video_frame(path),
        _ => Ok(image::open(path).map_err(|e| storage(path, e))?.to_rgba8()),
    }
}

/// Line art (`illustrations/*.svg`): parsed and refused here when malformed, so a broken
/// illustration fails the import instead of a render; its picture is the drawing in ink on
/// white, 512 px on the frame-height scale the engine uses.
fn svg_picture(path: &Path) -> Result<RgbaImage, ResErr> {
    let src = std::fs::read_to_string(path).map_err(|e| storage(path, e))?;
    let art = cue_core::kit::parse_svg(&src).map_err(|e| storage(path, e))?;
    let v = cue_contracts::doc::node::VectorProps { width: Some(3.0), ..Default::default() };
    let p = cue_core::kit::import_shape(&art, &v, false, true, (0.0, 1.0), 0.0, 512.0);
    let (w, h) = (p.raster.w, p.raster.h);
    // premultiplied white coverage → black ink over opaque white paper
    let px: Vec<u8> = p
        .raster
        .rgba
        .as_chunks::<4>()
        .0
        .iter()
        .flat_map(|c| {
            let v = 255 - c[3];
            [v, v, v, 255]
        })
        .collect();
    RgbaImage::from_raw(w, h, px).ok_or_else(|| storage(path, "raster size mismatch"))
}

fn dir_picture(dir: &Path, kind: ResKind) -> Result<RgbaImage, ResErr> {
    if kind == ResKind::PartSet {
        let src = std::fs::read_to_string(dir.join("parts.kdl")).map_err(|e| storage(dir, e))?;
        let set = cue_contracts::doc::parts::parse_parts(&src)
            .doc
            .ok_or_else(|| ResErr::Storage(format!("{}: parts.kdl does not parse", dir.display())))?;
        let base = set.parts.iter().min_by_key(|p| p.z).ok_or_else(|| storage(dir, "part set has no parts"))?;
        let png = dir.join(format!("{}.png", base.name.as_str()));
        return Ok(image::open(&png).map_err(|e| storage(&png, e))?.to_rgba8());
    }
    let mut pngs: Vec<_> = std::fs::read_dir(dir)
        .map_err(|e| storage(dir, e))?
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|x| x.eq_ignore_ascii_case("png")))
        .collect();
    pngs.sort();
    let first = pngs.first().ok_or_else(|| storage(dir, "no picture in the folder"))?;
    Ok(image::open(first).map_err(|e| storage(first, e))?.to_rgba8())
}

fn video_frame(path: &Path) -> Result<RgbaImage, ResErr> {
    let info = cue_media::ff::probe(path).map_err(|e| storage(path, e))?;
    let mut r = cue_media::ff::VideoReader::open(path).map_err(|e| storage(path, e))?;
    let f = r.frame_at(Ticks(info.duration.0 / 2)).map_err(|e| storage(path, e))?;
    let rgba = match f.desc.format {
        cue_contracts::media::PixelFormat::Rgba8 => f,
        _ => cue_media::ff::nv12_to_rgba_709(&f).map_err(|e| storage(path, e))?,
    };
    let (w, h) = (rgba.desc.w, rgba.desc.h);
    let row = w as usize * 4;
    let mut px = Vec::with_capacity(row * h as usize);
    for y in 0..h as usize {
        let at = y * rgba.stride as usize;
        px.extend_from_slice(rgba.data.get(at..at + row).ok_or_else(|| storage(path, "short frame"))?);
    }
    RgbaImage::from_raw(w, h, px).ok_or_else(|| storage(path, "frame size mismatch"))
}

/// Measure a file: size, duration, whether it has real transparency.
pub fn facts(path: &Path, kind: ResKind) -> Result<Facts, ResErr> {
    match kind {
        ResKind::Broll | ResKind::Music => {
            let info = cue_media::ff::probe(path).map_err(|e| storage(path, e))?;
            let dur_ms = (info.duration.as_secs_f64() * 1000.0).round().max(0.0) as u32;
            Ok(Facts { w: info.width, h: info.height, dur_ms, alpha: false })
        }
        k if visual(k) => {
            let img = picture(path, k)?;
            let alpha = img.pixels().any(|p| p[3] < 255);
            Ok(Facts { w: img.width(), h: img.height(), dur_ms: 0, alpha })
        }
        _ => Ok(Facts { w: 0, h: 0, dur_ms: 0, alpha: false }),
    }
}

/// The content hash of a file, or of a folder (its files' names and bytes, in name order).
pub fn hash_path(path: &Path) -> Result<cue_contracts::ids::ContentHash, ResErr> {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    if path.is_dir() {
        let mut files: Vec<_> = std::fs::read_dir(path)
            .map_err(|e| storage(path, e))?
            .filter_map(Result::ok)
            .map(|e| e.path())
            .filter(|p| p.is_file())
            .collect();
        files.sort();
        for f in files {
            h.update(f.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default().as_bytes());
            h.update([0]);
            h.update(std::fs::read(&f).map_err(|e| storage(&f, e))?);
        }
    } else {
        h.update(std::fs::read(path).map_err(|e| storage(path, e))?);
    }
    let hex: String = h.finalize().iter().map(|b| format!("{b:02x}")).collect();
    cue_contracts::ids::ContentHash::parse(&hex).map_err(|e| ResErr::Storage(e.to_string()))
}
