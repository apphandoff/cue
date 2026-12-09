//! The frame store behind `cue://frame/<hash>.<webp|png>` (05 §1: frames never travel inline).
//! Content-addressed: the name is the sha256 of the encoded bytes, so the same pixels are
//! stored once and a URI always means the same image.

use std::path::{Path, PathBuf};

use cue_contracts::ids::FrameUri;
use image::{ImageEncoder, RgbaImage};
use sha2::{Digest, Sha256};

use crate::ResErr;

/// Where frame URIs live on disk (`~/.cue/frames` by default).
#[derive(Debug, Clone)]
pub struct FrameStore {
    dir: PathBuf,
}

impl FrameStore {
    pub fn new(dir: impl Into<PathBuf>) -> Result<FrameStore, ResErr> {
        let dir = dir.into();
        std::fs::create_dir_all(&dir).map_err(|e| ResErr::Storage(format!("{}: {e}", dir.display())))?;
        Ok(FrameStore { dir })
    }

    #[must_use]
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn put_bytes(&self, bytes: &[u8], ext: &str) -> Result<FrameUri, ResErr> {
        let hex: String = Sha256::digest(bytes).iter().take(16).map(|b| format!("{b:02x}")).collect();
        let name = format!("{hex}.{ext}");
        let path = self.dir.join(&name);
        if !path.exists() {
            let tmp = self.dir.join(format!("{name}.tmp{}", std::process::id()));
            std::fs::write(&tmp, bytes).map_err(|e| ResErr::Storage(format!("{}: {e}", tmp.display())))?;
            std::fs::rename(&tmp, &path).map_err(|e| ResErr::Storage(format!("{}: {e}", path.display())))?;
        }
        FrameUri::parse(&format!("cue://frame/{name}")).map_err(|e| ResErr::Storage(e.to_string()))
    }

    /// Store RGBA pixels as lossless WebP.
    pub fn put_webp(&self, img: &RgbaImage) -> Result<FrameUri, ResErr> {
        let mut out = Vec::new();
        image::codecs::webp::WebPEncoder::new_lossless(&mut out)
            .write_image(img.as_raw(), img.width(), img.height(), image::ExtendedColorType::Rgba8)
            .map_err(|e| ResErr::Storage(format!("webp: {e}")))?;
        self.put_bytes(&out, "webp")
    }

    /// Store RGBA pixels as PNG (bit-exact frames for comparisons).
    pub fn put_png(&self, img: &RgbaImage) -> Result<FrameUri, ResErr> {
        let mut out = Vec::new();
        image::codecs::png::PngEncoder::new(&mut out)
            .write_image(img.as_raw(), img.width(), img.height(), image::ExtendedColorType::Rgba8)
            .map_err(|e| ResErr::Storage(format!("png: {e}")))?;
        self.put_bytes(&out, "png")
    }

    /// The file behind a URI.
    #[must_use]
    pub fn path(&self, uri: &FrameUri) -> PathBuf {
        self.dir.join(uri.as_str().trim_start_matches("cue://frame/"))
    }

    /// Read a stored frame back.
    pub fn load(&self, uri: &FrameUri) -> Result<RgbaImage, ResErr> {
        let p = self.path(uri);
        Ok(image::open(&p).map_err(|e| ResErr::NotFound(format!("{}: {e}", p.display())))?.to_rgba8())
    }
}

/// Fit inside `max × max`, keeping the aspect (never upscales).
#[must_use]
pub fn fit(img: &RgbaImage, max: u32) -> RgbaImage {
    let (w, h) = img.dimensions();
    if w <= max && h <= max {
        return img.clone();
    }
    let s = f64::from(max) / f64::from(w.max(h));
    let (nw, nh) = (((f64::from(w) * s).round() as u32).max(1), ((f64::from(h) * s).round() as u32).max(1));
    image::imageops::resize(img, nw, nh, image::imageops::FilterType::Triangle)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn content_addressed_round_trip() {
        let dir = std::env::temp_dir().join(format!("cue-frames-test-{}", std::process::id()));
        let fs = FrameStore::new(&dir).unwrap_or_else(|e| unreachable!("{e}"));
        let img = RgbaImage::from_fn(31, 17, |x, y| image::Rgba([x as u8 * 8, y as u8 * 15, 7, 200]));
        let a = fs.put_webp(&img).unwrap_or_else(|e| unreachable!("{e}"));
        let b = fs.put_webp(&img).unwrap_or_else(|e| unreachable!("{e}"));
        assert_eq!(a, b);
        assert_eq!(fs.load(&a).unwrap_or_else(|e| unreachable!("{e}")), img, "lossless");
        let p = fs.put_png(&img).unwrap_or_else(|e| unreachable!("{e}"));
        assert!(p.as_str().ends_with(".png"));
        assert_eq!(fit(&RgbaImage::new(1000, 500), 256).dimensions(), (256, 128));
        let _ = std::fs::remove_dir_all(dir);
    }
}
