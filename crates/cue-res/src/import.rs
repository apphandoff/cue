//! Importing a template's curated kit (04 §1, §7): `resources/resources.toml` gives every file
//! its one-liner, tags and license; the folder it sits in gives its kind. Idempotent: a file
//! whose bytes did not change is not re-measured or re-embedded. A listed file that is missing
//! fails the import naming the file, and so does a file the manifest forgot (every resource the
//! model can find needs a one-liner).

use std::path::Path;

use cue_contracts::traits::ResOrigin;
use serde::Deserialize;

use crate::ResErr;
use crate::db::{NewResource, ResDb, folder_kind};

/// The manifest file inside `resources/`.
pub const MANIFEST: &str = "resources.toml";

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    /// Relative to `resources/`: `paintings/wanderer.png`, or a folder for part sets.
    file: String,
    line: String,
    #[serde(default)]
    tags: Vec<String>,
    license: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    #[serde(default)]
    res: Vec<Entry>,
}

/// What an import did.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ImportReport {
    pub imported: usize,
    pub refs: Vec<String>,
}

/// Files and part-set folders under `resources/<kind folder>/` (the font folder's files count,
/// fonts are resources too).
fn on_disk(res: &Path) -> Result<Vec<String>, ResErr> {
    let mut out = Vec::new();
    let rd = std::fs::read_dir(res).map_err(|e| ResErr::Storage(format!("{}: {e}", res.display())))?;
    for dir in rd.filter_map(Result::ok).map(|e| e.path()).filter(|p| p.is_dir()) {
        let folder = dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let Some(kind) = folder_kind(&folder) else { continue };
        let rd = std::fs::read_dir(&dir).map_err(|e| ResErr::Storage(format!("{}: {e}", dir.display())))?;
        for p in rd.filter_map(Result::ok).map(|e| e.path()) {
            let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            let is_set = p.is_dir() && kind == cue_contracts::verbs::ResKind::PartSet;
            let is_file = p.is_file() && !name.starts_with('.') && !name.ends_with(".kdl");
            if is_set || (is_file && kind != cue_contracts::verbs::ResKind::PartSet) {
                out.push(format!("{folder}/{name}"));
            }
        }
    }
    out.sort();
    Ok(out)
}

/// Import `<template>/resources/` under `key`.
pub fn import_template(db: &ResDb, key: &str, template_dir: &Path) -> Result<ImportReport, ResErr> {
    let res = template_dir.join("resources");
    if !res.is_dir() {
        return Ok(ImportReport::default());
    }
    let mpath = res.join(MANIFEST);
    let src = std::fs::read_to_string(&mpath)
        .map_err(|e| ResErr::NotFound(format!("{}: {e} (every resource needs a one-liner there)", mpath.display())))?;
    let m: Manifest = toml::from_str(&src).map_err(|e| ResErr::Storage(format!("{}: {e}", mpath.display())))?;
    let listed: std::collections::BTreeSet<&str> = m.res.iter().map(|e| e.file.trim_end_matches('/')).collect();
    if let Some(missing) = on_disk(&res)?.iter().find(|f| !listed.contains(f.as_str())) {
        return Err(ResErr::NotFound(format!("resources/{missing} has no entry in resources/{MANIFEST}")));
    }
    let mut rep = ImportReport::default();
    for e in &m.res {
        let rel = e.file.trim_end_matches('/');
        let path = res.join(rel);
        if !path.exists() {
            return Err(ResErr::NotFound(format!("resources/{rel}")));
        }
        let (folder, file) = rel.split_once('/').ok_or_else(|| {
            ResErr::Storage(format!("resources/{rel}: resources sit in a kind folder (paintings/, props/, …)"))
        })?;
        let kind = folder_kind(folder).ok_or_else(|| ResErr::Storage(format!("resources/{rel}: unknown kind folder")))?;
        if e.line.trim().is_empty() {
            return Err(ResErr::Storage(format!("resources/{rel}: the one-liner is empty")));
        }
        let stem = Path::new(file).file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
        let r = db.put_record(&NewResource {
            key,
            kind,
            slug: &format!("{folder}/{stem}"),
            path: &path,
            line: e.line.trim(),
            tags: &e.tags,
            origin: ResOrigin::Curated,
            license: &e.license,
        })?;
        rep.imported += 1;
        rep.refs.push(r.to_string());
    }
    Ok(rep)
}
