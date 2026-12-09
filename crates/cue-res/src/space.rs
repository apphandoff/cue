//! The compiler's view of resources for one space (`cue_doc::resolve::Resources`): every
//! `@res:` reference resolves through the Resource DB within the space's scope (space-local,
//! then the template key, then the global library), never through a file path (04 §4); files
//! of the pinned template (`[optics].lut`) resolve inside its folder.
//!
//! `@asset:` references name the Asset Registry of the motion-graphics pipeline (06 §4), which
//! a reel space does not have: they stay unresolved and the compiler reports them.

use std::path::PathBuf;
use std::sync::Arc;

use cue_contracts::doc::node::ImageRef;
use cue_contracts::doc::parts::{PartSet, parse_parts};
use cue_contracts::ids::ResRef;
use cue_contracts::traits::ResScope;
use cue_contracts::verbs::ResKind;
use cue_doc::ir::ResolvedRes;
use cue_doc::resolve::Resources;

use crate::db::ResDb;
use crate::media;

/// The namespace key of the built-in library.
pub const GLOBAL_KEY: &str = "global";

/// The scope of a space: its own key, its template's key, then `global` (04 §3).
#[must_use]
pub fn scope(space_key: &str, template_key: Option<&str>) -> ResScope {
    let mut keys = vec![space_key.to_owned()];
    if let Some(k) = template_key {
        keys.push(k.to_owned());
    }
    keys.push(GLOBAL_KEY.to_owned());
    ResScope { keys }
}

/// Resources as one space sees them.
#[derive(Debug, Clone)]
pub struct SpaceRes {
    pub db: Arc<ResDb>,
    pub scope: ResScope,
    /// The pinned template's folder (`None` for `@raw`, whose files come from the library).
    pub template_dir: Option<PathBuf>,
    /// The library folder (`library/`), for `@raw` template files.
    pub library_dir: PathBuf,
}

impl SpaceRes {
    fn resolved(&self, r: &ResRef, want: &[ResKind]) -> Option<ResolvedRes> {
        let (rec, _, _) = self.db.lookup(&self.scope, r).ok()?;
        if !want.is_empty() && !want.contains(&rec.kind) {
            return None;
        }
        Some(ResolvedRes { hash: rec.hash, path: rec.path, w: rec.w, h: rec.h, alpha: rec.alpha })
    }

    /// The part-set folder of a ref (for the renderer's texture locator).
    #[must_use]
    pub fn part_dir(&self, r: &ResRef) -> Option<PathBuf> {
        let (rec, _, _) = self.db.lookup(&self.scope, r).ok()?;
        (rec.kind == ResKind::PartSet).then(|| PathBuf::from(rec.path))
    }
}

impl Resources for SpaceRes {
    fn image(&self, r: &ImageRef) -> Option<ResolvedRes> {
        match r {
            ImageRef::Res { res } => self.resolved(
                res,
                &[ResKind::Painting, ResKind::Texture, ResKind::Plate, ResKind::Prop, ResKind::Illustration],
            ),
            ImageRef::Asset { .. } => None,
        }
    }

    fn vector(&self, r: &ResRef) -> Option<ResolvedRes> {
        self.resolved(r, &[ResKind::Illustration])
    }

    fn part_set(&self, r: &ResRef) -> Option<PartSet> {
        let dir = self.part_dir(r)?;
        parse_parts(&std::fs::read_to_string(dir.join("parts.kdl")).ok()?).doc
    }

    fn template_file(&self, rel: &str) -> Option<ResolvedRes> {
        if rel.contains("..") {
            return None;
        }
        let base = self.template_dir.as_ref().unwrap_or(&self.library_dir);
        let p = base.join(rel);
        let hash = media::hash_path(&p).ok()?;
        Some(ResolvedRes { hash, path: p.display().to_string(), w: 0, h: 0, alpha: false })
    }
}
