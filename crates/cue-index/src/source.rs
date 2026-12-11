//! The index as the engine's media source: per-frame subject mattes from stage 6 and anchor
//! tracks for the solver, so a compiled document renders against what the index measured.
//!
//! - [`IndexLocator`] implements the exporter's [`Locator`]: media files, rig part folders, the
//!   media's content hash, and the subject matte at any source time (R8, proxy resolution; the
//!   compositor scales and refines it). The compositor asks only for frames where a subject
//!   card sits in front of something (`side="behind"`); the first such request in a chunk
//!   computes that chunk ([`crate::matte`]), and nothing else is ever matted.
//! - [`IndexTracks`] implements the solver's [`Tracks`] for one media: the centre of an anchor's
//!   box at a source time, linearly interpolated between proxy frames, `None` where the anchor
//!   was not confidently seen.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use cue_contracts::ids::{ContentHash, MediaRef, ResRef};
use cue_contracts::media::{CpuFrame, FrameDesc, PixelFormat};
use cue_contracts::time::Ticks;
use cue_contracts::traits::IndexError;
use cue_core::solver::Tracks;
use cue_media::export::Locator;

use crate::matte::Matter;
use crate::models::ModelStore;
use crate::stages::person::ANCHORS;
use crate::stages::shots::proxy_info;
use crate::store::Store;

/// One indexed media file.
#[derive(Debug, Clone)]
pub struct Indexed {
    pub path: PathBuf,
    pub hash: ContentHash,
    pub index_dir: PathBuf,
}

/// Media, parts and mattes for the exporter, from the index.
#[derive(Debug)]
pub struct IndexLocator {
    media: HashMap<String, Indexed>,
    /// Root of `@res:` part sets (`<root>/<set>/`).
    parts_root: PathBuf,
    matter: Matter,
    /// Compute a missing matte chunk on request (default); off, only computed chunks are served.
    lazy: bool,
    /// The last depth frame read: (index folder, stored frame, R8 frame). Depth is stored at
    /// 2 Hz, so consecutive output frames almost always share one.
    depth_last: std::sync::Mutex<Option<(PathBuf, u32, CpuFrame)>>,
}

impl IndexLocator {
    #[must_use]
    pub fn new(parts_root: PathBuf, models: ModelStore) -> IndexLocator {
        IndexLocator {
            media: HashMap::new(),
            parts_root,
            matter: Matter::new(models),
            lazy: true,
            depth_last: std::sync::Mutex::new(None),
        }
    }

    /// Serve only mattes that were already computed.
    #[must_use]
    pub fn without_lazy_mattes(mut self) -> IndexLocator {
        self.lazy = false;
        self
    }

    /// Register a media ref (as the document names it) with its file and index folder.
    pub fn add(&mut self, m: &MediaRef, path: &Path, hash: ContentHash, index_dir: &Path) {
        self.media
            .insert(m.as_str().to_owned(), Indexed { path: path.to_owned(), hash, index_dir: index_dir.to_owned() });
    }

    /// The matte computer, to compute chunks ahead of an export (`ensure_secs`).
    #[must_use]
    pub fn matter(&self) -> &Matter {
        &self.matter
    }

    /// The depth frame at or before `src_t` (the plane holds one every half second), as R8.
    fn depth_at(&self, ix: &Indexed, src_t: Ticks) -> Result<Option<CpuFrame>, IndexError> {
        let st = Store::open(&ix.index_dir)?;
        let (_, fps) = proxy_info(&st)?;
        let path = st.file(crate::stages::person::DEPTH);
        drop(st);
        if !path.is_file() {
            return Ok(None);
        }
        let f = (src_t.as_secs_f64() * fps.as_f64()).floor().max(0.0) as u32;
        let mut r = crate::framestore::PlaneReader::open(&path)?;
        let at = r.table.partition_point(|e| e.0 <= f);
        let Some(&(stored, _, _)) = r.table.get(at.saturating_sub(1)) else { return Ok(None) };
        if let Ok(g) = self.depth_last.lock()
            && let Some((p, s, fr)) = g.as_ref()
            && *p == ix.index_dir
            && *s == stored
        {
            return Ok(Some(fr.clone()));
        }
        let Some(d) = r.u16_frame(stored)? else { return Ok(None) };
        let data: Vec<u8> = d.iter().map(|v| (v >> 8) as u8).collect();
        let fr = CpuFrame { desc: FrameDesc { w: r.w, h: r.h, format: PixelFormat::R8 }, stride: r.w, pts: src_t, data };
        if let Ok(mut g) = self.depth_last.lock() {
            *g = Some((ix.index_dir.clone(), stored, fr.clone()));
        }
        Ok(Some(fr))
    }

    fn matte_at(&self, ix: &Indexed, src_t: Ticks) -> Result<Option<CpuFrame>, IndexError> {
        let st = Store::open(&ix.index_dir)?;
        let (info, fps) = proxy_info(&st)?;
        let last = (crate::stages::shots::frame_count(&info, fps) as u32).saturating_sub(1);
        drop(st);
        let f = ((src_t.as_secs_f64() * fps.as_f64()).floor().max(0.0) as u32).min(last);
        Ok(self.matter.frame(&ix.index_dir, f, self.lazy)?.map(|(w, h, data)| CpuFrame {
            desc: FrameDesc { w, h, format: PixelFormat::R8 },
            stride: w,
            pts: src_t,
            data,
        }))
    }
}

impl Locator for IndexLocator {
    fn media(&self, m: &MediaRef) -> Option<PathBuf> {
        self.media.get(m.as_str()).map(|i| i.path.clone())
    }

    fn part_dir(&self, set: &ResRef) -> Option<PathBuf> {
        Some(self.parts_root.join(set.as_str().strip_prefix("@res:")?))
    }

    fn matte(&self, m: &MediaRef, src_t: Ticks) -> Option<CpuFrame> {
        let ix = self.media.get(m.as_str())?;
        match self.matte_at(ix, src_t) {
            Ok(f) => f,
            Err(e) => {
                eprintln!("cue-index: no matte for {} at {:.3} s: {e}", m.as_str(), src_t.as_secs_f64());
                None
            }
        }
    }

    fn identity(&self, m: &MediaRef) -> Option<ContentHash> {
        self.media.get(m.as_str()).map(|i| i.hash.clone())
    }

    fn depth(&self, m: &MediaRef, src_t: Ticks) -> Option<CpuFrame> {
        let ix = self.media.get(m.as_str())?;
        match self.depth_at(ix, src_t) {
            Ok(f) => f,
            Err(e) => {
                eprintln!("cue-index: no depth for {} at {:.3} s: {e}", m.as_str(), src_t.as_secs_f64());
                None
            }
        }
    }
}

/// Anchor tracks of one media for the solver.
#[derive(Debug, Clone)]
pub struct IndexTracks {
    fps: f64,
    tracks: HashMap<String, Vec<Option<[f32; 4]>>>,
    /// The picture inside any letterbox bars, normalised `[x, y, w, h]`.
    content: [f64; 4],
    /// The picture's display aspect (w/h after rotation).
    aspect: f64,
    fingerprint: ContentHash,
}

impl IndexTracks {
    /// Every stage-6 anchor, every `source.text.*` and `prop.*` track of the media, and its
    /// letterbox content box.
    pub fn load(index_dir: &Path) -> Result<IndexTracks, IndexError> {
        let st = Store::open(index_dir)?;
        let (info, fps) = proxy_info(&st)?;
        let n = crate::stages::shots::frame_count(&info, fps);
        let (w, h) = (f64::from(info.width.max(1)), f64::from(info.height.max(1)));
        let aspect = if info.rotation_deg.rem_euclid(180) == 90 { h / w } else { w / h };
        let mut names: Vec<String> = ANCHORS.iter().map(|a| (*a).to_owned()).collect();
        names.extend(st.anchors()?.into_iter().filter(|a| a.starts_with("prop.") || a.starts_with("source.text.")));
        let content: [f64; 4] = st.meta_json("content_box")?.unwrap_or([0.0, 0.0, 1.0, 1.0]);
        let mut tracks = HashMap::new();
        let mut h = sha2::Sha256::new();
        use sha2::Digest;
        for a in names {
            let mut v = vec![None; n];
            for s in st.track(&a, 0, n as u32)? {
                if s.conf >= 0.5
                    && let Some(slot) = v.get_mut(s.frame as usize)
                {
                    *slot = Some(s.rect);
                    h.update(s.frame.to_le_bytes());
                    for x in s.rect {
                        h.update(x.to_le_bytes());
                    }
                }
            }
            h.update(a.as_bytes());
            tracks.insert(a, v);
        }
        for x in content {
            h.update(x.to_le_bytes());
        }
        let hex: String = h.finalize().iter().map(|b| format!("{b:02x}")).collect();
        let fingerprint = ContentHash::parse(&hex).map_err(|e| IndexError::Storage(e.to_string()))?;
        Ok(IndexTracks { fps: fps.as_f64(), tracks, content, aspect, fingerprint })
    }

    /// The tracked box of an anchor at source time `src_t` (normalised `[x, y, w, h]`, nearest
    /// frame), or `None` when it was not seen there.
    #[must_use]
    pub fn rect(&self, anchor: &str, src_t: Ticks) -> Option<[f64; 4]> {
        let v = self.tracks.get(anchor)?;
        let i = ((src_t.as_secs_f64() * self.fps).round().max(0.0) as usize).min(v.len().saturating_sub(1));
        v.get(i)?.map(|r| r.map(f64::from))
    }

    /// The anchors tracked in this media, sorted.
    #[must_use]
    pub fn anchors(&self) -> Vec<&str> {
        let mut v: Vec<&str> = self.tracks.keys().map(String::as_str).collect();
        v.sort_unstable();
        v
    }

    /// How many frames of `anchor` were seen.
    #[must_use]
    pub fn seen(&self, anchor: &str) -> usize {
        self.tracks.get(anchor).map_or(0, |v| v.iter().flatten().count())
    }
}

impl Tracks for IndexTracks {
    fn at(&self, anchor: &str, src_t: Ticks) -> Option<[f64; 2]> {
        let v = self.tracks.get(anchor)?;
        let x = (src_t.as_secs_f64() * self.fps).max(0.0);
        let i = (x.floor() as usize).min(v.len().saturating_sub(1));
        let c = |r: &[f32; 4]| [f64::from(r[0] + 0.5 * r[2]), f64::from(r[1] + 0.5 * r[3])];
        let a = v.get(i)?.as_ref()?;
        match v.get(i + 1).and_then(Option::as_ref) {
            Some(b) => {
                let k = x - i as f64;
                let (ca, cb) = (c(a), c(b));
                Some([ca[0] + (cb[0] - ca[0]) * k, ca[1] + (cb[1] - ca[1]) * k])
            }
            None => Some(c(a)),
        }
    }

    fn rect(&self, anchor: &str, src_t: Ticks) -> Option<[f64; 4]> {
        IndexTracks::rect(self, anchor, src_t)
    }
    fn content(&self) -> [f64; 4] {
        self.content
    }
    fn source_aspect(&self) -> Option<f64> {
        Some(self.aspect)
    }
    fn names(&self) -> Vec<String> {
        self.anchors().into_iter().map(str::to_owned).collect()
    }
    fn fingerprint(&self) -> ContentHash {
        self.fingerprint.clone()
    }
}
