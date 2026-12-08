//! `models.lock.toml`: every local model, pinned by version, URLs, sha256, size and license
//! (00, local models and binaries).

use std::collections::BTreeSet;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::codes::{Code, Diagnostic, Diagnostics};
use crate::doc::scene::Parsed;
use crate::ids::ContentHash;

/// One pinned model.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct LockedModel {
    pub id: String,
    pub version: String,
    /// The index stage (`index.6`) or subsystem (`canvas`, `critic`, `res`) that loads it.
    pub stage: String,
    pub required: bool,
    /// Exported to TypeScript as `number` (models are far below 2^53 bytes).
    #[specta(type = specta_typescript::Number)]
    pub bytes: u64,
    pub sha256: ContentHash,
    pub urls: Vec<String>,
    pub license: String,
}

/// The lock file.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ModelsLock {
    #[serde(rename = "model")]
    pub models: Vec<LockedModel>,
}

/// Licenses that may not ship inside cue (the model is swapped before release, 00).
pub const NON_SHIPPABLE_LICENSES: &[&str] = &["GPL-3.0", "AGPL-3.0", "CC-BY-NC-4.0", "CC-BY-NC-SA-4.0"];

impl LockedModel {
    #[must_use]
    pub fn shippable(&self) -> bool {
        !NON_SHIPPABLE_LICENSES.contains(&self.license.as_str())
    }
}

fn err(msg: impl Into<String>, at: &str) -> Diagnostic {
    Diagnostic::new(Code::LockSchema, msg).at(at.to_owned())
}

/// Semantic checks.
#[must_use]
pub fn check_lock(l: &ModelsLock) -> Diagnostics {
    let mut d = Diagnostics::default();
    let mut ids = BTreeSet::new();
    let mut hashes = BTreeSet::new();
    for m in &l.models {
        let at = format!("model {}", m.id);
        if m.id.is_empty() || !crate::ids::is_kebab_ident(&m.id) {
            d.push(err("id is kebab-case", &at));
        }
        if !ids.insert(m.id.as_str()) {
            d.push(err("model id listed twice", &at));
        }
        if !hashes.insert(m.sha256.as_str()) {
            d.push(err("two entries share a sha256", &at));
        }
        let ver_ok = !m.version.is_empty()
            && m.version.split('.').all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'));
        if !ver_ok {
            d.push(err(format!("version {:?} is dotted (1.0.3)", m.version), &at));
        }
        let stage_ok =
            m.stage.strip_prefix("index.").is_some_and(|n| n.parse::<u8>().is_ok_and(|n| (1..=8).contains(&n)))
                || matches!(m.stage.as_str(), "canvas" | "critic" | "res" | "asset-gate");
        if !stage_ok {
            d.push(err(format!("stage {:?} is index.1..index.8, canvas, critic, res or asset-gate", m.stage), &at));
        }
        if m.bytes == 0 {
            d.push(err("bytes is the exact file size", &at));
        }
        if m.urls.is_empty() {
            d.push(err("urls lists at least one https URL (primary, then mirrors)", &at));
        }
        for u in &m.urls {
            if !u.starts_with("https://") {
                d.push(err(format!("url {u:?} is https"), &at));
            }
        }
        if m.license.trim().is_empty() {
            d.push(err("license is the SPDX id", &at));
        }
    }
    d
}

/// Parse and validate `models.lock.toml`.
#[must_use]
pub fn parse_lock(src: &str) -> Parsed<ModelsLock> {
    let mut diags = Diagnostics::default();
    let l = match toml::from_str::<ModelsLock>(src) {
        Ok(l) => Some(l),
        Err(e) => {
            let line = e
                .span()
                .map(|s| src.as_bytes()[..s.start.min(src.len())].iter().filter(|&&b| b == b'\n').count() as u32 + 1);
            diags.push(Diagnostic::new(Code::LockSchema, e.message().to_owned()).pos(line.map(|l| (l, 1))));
            None
        }
    };
    if let Some(l) = &l {
        diags.extend(check_lock(l));
    }
    let doc = if diags.has_errors() { None } else { l };
    Parsed { doc, diagnostics: diags }
}
