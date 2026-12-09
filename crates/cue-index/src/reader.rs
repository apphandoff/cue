//! Read access to finished index data ([`IndexReader`]) for the compiler, the critic and `look`.
//!
//! `blob:<sha256>` media resolve straight to `<index root>/<sha256>/`; `media:<name>` refs resolve
//! through the space's media folder, hashed once and remembered.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use cue_contracts::ids::MediaRef;
use cue_contracts::index::{BeatRecord, StageId, TrackSample};
use cue_contracts::traits::{IndexError, IndexReader};

use crate::job::hash_file;
use crate::store::Store;

/// The store-backed reader.
#[derive(Debug)]
pub struct StoreReader {
    root: PathBuf,
    media_dir: Option<PathBuf>,
    hashes: Mutex<HashMap<String, String>>,
}

impl StoreReader {
    /// A reader over `<root>/<media hash>/`; `media_dir` resolves `media:<name>` refs.
    #[must_use]
    pub fn new(root: PathBuf, media_dir: Option<PathBuf>) -> StoreReader {
        StoreReader { root, media_dir, hashes: Mutex::new(HashMap::new()) }
    }

    fn dir(&self, media: &MediaRef) -> Result<PathBuf, IndexError> {
        let s = media.as_str();
        if let Some(h) = s.strip_prefix("blob:") {
            return Ok(self.root.join(h));
        }
        let name = s.strip_prefix("media:").ok_or_else(|| IndexError::Media(format!("{s} is not a media ref")))?;
        if let Some(h) = self.hashes.lock().ok().and_then(|m| m.get(name).cloned()) {
            return Ok(self.root.join(h));
        }
        let base = self.media_dir.as_deref().ok_or_else(|| IndexError::Media(format!("{s}: no space media folder")))?;
        let h = hash_file(&base.join(name))?.as_str().to_owned();
        if let Ok(mut m) = self.hashes.lock() {
            m.insert(name.to_owned(), h.clone());
        }
        Ok(self.root.join(h))
    }

    /// The store of a media file, if its index exists.
    pub fn store(&self, media: &MediaRef) -> Result<Store, IndexError> {
        let d = self.dir(media)?;
        if !d.join("index.sqlite").is_file() {
            return Err(IndexError::Storage(format!("{} is not indexed yet", media.as_str())));
        }
        Store::open(&d)
    }

    /// The index folder of a media file.
    pub fn index_dir(&self, media: &MediaRef) -> Result<PathBuf, IndexError> {
        self.dir(media)
    }

    /// The root.
    #[must_use]
    pub fn root(&self) -> &Path {
        &self.root
    }
}

impl IndexReader for StoreReader {
    fn beats(&self, media: &MediaRef) -> Result<Vec<BeatRecord>, IndexError> {
        let st = self.store(media)?;
        if !st.is_done(StageId::BeatBuild) {
            return Err(IndexError::Deferred(format!("{}: the beat build has not finished", media.as_str())));
        }
        st.beats()
    }

    fn track(&self, media: &MediaRef, anchor: &str, from_frame: u32, to_frame: u32) -> Result<Vec<TrackSample>, IndexError> {
        self.store(media)?.track(anchor, from_frame, to_frame)
    }
}
