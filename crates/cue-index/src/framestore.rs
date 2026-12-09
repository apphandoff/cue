//! A lossless per-frame plane container for the matte (8-bit alpha) and depth (16-bit) streams
//! (02 §9). Each frame is a grayscale PNG (deflate with per-row prediction), indexed by an
//! offset table at the end, so any frame is one seek away (the compositor reads mattes at
//! arbitrary times) and the file is written once, front to back, then renamed into place.
//!
//! The spec stores these as lossless AV1; the LGPL FFmpeg build cue links has no lossless AV1
//! encoder, and PNG frames are exactly as lossless, deterministic, and randomly accessible.
//!
//! Layout: `CUEPLANE` magic, u32 version, u32 width, u32 height, u32 bit depth, then the PNG
//! frames, then `frames × (u32 frame index, u64 offset, u32 length)`, then u32 frame count and
//! u64 table offset.

use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use cue_contracts::traits::IndexError;

const MAGIC: &[u8; 8] = b"CUEPLANE";

fn io(e: impl std::fmt::Display) -> IndexError {
    IndexError::Storage(e.to_string())
}

/// Writes frames in increasing index order.
pub struct PlaneWriter {
    file: std::fs::File,
    tmp: PathBuf,
    dst: PathBuf,
    w: u32,
    h: u32,
    depth: u32,
    at: u64,
    table: Vec<(u32, u64, u32)>,
}

impl std::fmt::Debug for PlaneWriter {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PlaneWriter").field("dst", &self.dst).field("frames", &self.table.len()).finish()
    }
}

impl PlaneWriter {
    /// `depth` is 8 or 16.
    pub fn create(dst: &Path, w: u32, h: u32, depth: u32) -> Result<PlaneWriter, IndexError> {
        let tmp = dst.with_extension("part");
        let mut file = std::fs::File::create(&tmp).map_err(io)?;
        file.write_all(MAGIC).map_err(io)?;
        for v in [1u32, w, h, depth] {
            file.write_all(&v.to_le_bytes()).map_err(io)?;
        }
        Ok(PlaneWriter { file, tmp, dst: dst.to_owned(), w, h, depth, at: 24, table: Vec::new() })
    }

    fn png(&self, bytes: &[u8]) -> Result<Vec<u8>, IndexError> {
        let mut out = Vec::new();
        {
            let mut enc = png::Encoder::new(&mut out, self.w, self.h);
            enc.set_color(png::ColorType::Grayscale);
            enc.set_depth(if self.depth == 16 { png::BitDepth::Sixteen } else { png::BitDepth::Eight });
            enc.set_compression(png::Compression::Fast);
            let mut wr = enc.write_header().map_err(io)?;
            wr.write_image_data(bytes).map_err(io)?;
        }
        Ok(out)
    }

    /// An 8-bit frame (`w × h` bytes).
    pub fn push_u8(&mut self, frame: u32, v: &[u8]) -> Result<(), IndexError> {
        self.push_raw(frame, v)
    }

    /// A 16-bit frame (`w × h` values, stored big-endian as PNG requires).
    pub fn push_u16(&mut self, frame: u32, v: &[u16]) -> Result<(), IndexError> {
        let b: Vec<u8> = v.iter().flat_map(|x| x.to_be_bytes()).collect();
        self.push_raw(frame, &b)
    }

    fn push_raw(&mut self, frame: u32, raw: &[u8]) -> Result<(), IndexError> {
        let per = (self.w * self.h * self.depth / 8) as usize;
        if raw.len() != per {
            return Err(IndexError::Storage(format!("plane frame is {} bytes, expected {per}", raw.len())));
        }
        if self.table.last().is_some_and(|(f, _, _)| *f >= frame) {
            return Err(IndexError::Storage("plane frames are written in increasing order".into()));
        }
        let p = self.png(raw)?;
        self.file.write_all(&p).map_err(io)?;
        self.table.push((frame, self.at, p.len() as u32));
        self.at += p.len() as u64;
        Ok(())
    }

    /// Write the index, sync, and rename into place.
    pub fn finish(mut self) -> Result<u32, IndexError> {
        let table_at = self.at;
        for (f, o, l) in &self.table {
            self.file.write_all(&f.to_le_bytes()).map_err(io)?;
            self.file.write_all(&o.to_le_bytes()).map_err(io)?;
            self.file.write_all(&l.to_le_bytes()).map_err(io)?;
        }
        self.file.write_all(&(self.table.len() as u32).to_le_bytes()).map_err(io)?;
        self.file.write_all(&table_at.to_le_bytes()).map_err(io)?;
        self.file.sync_all().map_err(io)?;
        drop(self.file);
        std::fs::rename(&self.tmp, &self.dst).map_err(io)?;
        Ok(self.table.len() as u32)
    }
}

/// Random access to a plane file.
#[derive(Debug)]
pub struct PlaneReader {
    file: std::fs::File,
    pub w: u32,
    pub h: u32,
    pub depth: u32,
    /// `(frame, offset, length)`, sorted by frame.
    pub table: Vec<(u32, u64, u32)>,
}

impl PlaneReader {
    pub fn open(path: &Path) -> Result<PlaneReader, IndexError> {
        let mut file = std::fs::File::open(path).map_err(io)?;
        let mut head = [0u8; 24];
        file.read_exact(&mut head).map_err(io)?;
        if &head[..8] != MAGIC {
            return Err(IndexError::Storage(format!("{} is not a plane file", path.display())));
        }
        let u = |i: usize| u32::from_le_bytes([head[i], head[i + 1], head[i + 2], head[i + 3]]);
        let (w, h, depth) = (u(12), u(16), u(20));
        file.seek(SeekFrom::End(-12)).map_err(io)?;
        let mut tail = [0u8; 12];
        file.read_exact(&mut tail).map_err(io)?;
        let n = u32::from_le_bytes([tail[0], tail[1], tail[2], tail[3]]) as usize;
        let at = u64::from_le_bytes([tail[4], tail[5], tail[6], tail[7], tail[8], tail[9], tail[10], tail[11]]);
        file.seek(SeekFrom::Start(at)).map_err(io)?;
        let mut t = vec![0u8; n * 16];
        file.read_exact(&mut t).map_err(io)?;
        let table = t
            .as_chunks::<16>()
            .0
            .iter()
            .map(|c| {
                (
                    u32::from_le_bytes([c[0], c[1], c[2], c[3]]),
                    u64::from_le_bytes([c[4], c[5], c[6], c[7], c[8], c[9], c[10], c[11]]),
                    u32::from_le_bytes([c[12], c[13], c[14], c[15]]),
                )
            })
            .collect();
        Ok(PlaneReader { file, w, h, depth, table })
    }

    fn raw(&mut self, frame: u32) -> Result<Option<Vec<u8>>, IndexError> {
        let Ok(i) = self.table.binary_search_by_key(&frame, |e| e.0) else { return Ok(None) };
        let (_, off, len) = self.table[i];
        self.file.seek(SeekFrom::Start(off)).map_err(io)?;
        let mut b = vec![0u8; len as usize];
        self.file.read_exact(&mut b).map_err(io)?;
        let dec = png::Decoder::new(std::io::Cursor::new(b));
        let mut r = dec.read_info().map_err(io)?;
        let mut out = vec![0u8; r.output_buffer_size().unwrap_or(0)];
        let info = r.next_frame(&mut out).map_err(io)?;
        out.truncate(info.buffer_size());
        Ok(Some(out))
    }

    /// An 8-bit frame, if stored.
    pub fn u8_frame(&mut self, frame: u32) -> Result<Option<Vec<u8>>, IndexError> {
        self.raw(frame)
    }

    /// A 16-bit frame, if stored.
    pub fn u16_frame(&mut self, frame: u32) -> Result<Option<Vec<u16>>, IndexError> {
        Ok(self.raw(frame)?.map(|b| b.as_chunks::<2>().0.iter().map(|c| u16::from_be_bytes([c[0], c[1]])).collect()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_is_lossless_and_random_access() {
        let dir = std::env::temp_dir().join(format!("cue-plane-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("m.plane");
        let mut w = PlaneWriter::create(&p, 7, 5, 8).unwrap();
        let frames: Vec<Vec<u8>> = (0..4).map(|k| (0..35).map(|i| ((i * 37 + k * 11) % 256) as u8).collect()).collect();
        for (k, f) in frames.iter().enumerate() {
            w.push_u8(k as u32 * 3, f).unwrap();
        }
        assert_eq!(w.finish().unwrap(), 4);
        let mut r = PlaneReader::open(&p).unwrap();
        assert_eq!(r.u8_frame(6).unwrap().unwrap(), frames[2]);
        assert_eq!(r.u8_frame(0).unwrap().unwrap(), frames[0]);
        assert!(r.u8_frame(1).unwrap().is_none());
        let p16 = dir.join("d.plane");
        let mut w = PlaneWriter::create(&p16, 3, 2, 16).unwrap();
        w.push_u16(0, &[0, 1, 65535, 300, 4000, 12]).unwrap();
        w.finish().unwrap();
        assert_eq!(PlaneReader::open(&p16).unwrap().u16_frame(0).unwrap().unwrap(), vec![0, 1, 65535, 300, 4000, 12]);
        let _ = std::fs::remove_dir_all(dir);
    }
}
