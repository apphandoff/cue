//! Provider manifests (`providers/<id>.toml`, 03 §2). Adding a provider never touches code.

use std::collections::BTreeSet;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::codes::{Code, Diagnostic, Diagnostics};
use crate::doc::scene::Parsed;
use crate::ids::ProviderId;

/// How cue reaches the provider.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum ProviderKind {
    /// An agent CLI over the Agent Client Protocol (stdio).
    Acp,
    /// cue's own loop against an OpenAI-compatible chat-completions API.
    Native,
}

/// What a provider can serve.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, JsonSchema, specta::Type,
)]
#[serde(rename_all = "lowercase")]
pub enum ProviderRole {
    Main,
    Eyes,
    Image,
}

/// What the provider's models can see.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum Vision {
    None,
    Image,
    Video,
}

/// Effort level for eyes calls.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum Effort {
    Low,
    Medium,
    High,
}

/// `[provider]`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ProviderSection {
    pub id: ProviderId,
    pub kind: ProviderKind,
    /// The CLI for `acp` providers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub command: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub args: Vec<String>,
    /// The API base URL for `native` providers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub endpoint: Option<String>,
    /// Auth methods, in the order setup offers them (ACP `authenticate` method ids or `api_key`).
    pub auth: Vec<String>,
    pub roles: Vec<ProviderRole>,
    pub vision: Vision,
    /// Model ids are config, never code.
    pub models: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub default_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub default_eyes_model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub default_eyes_effort: Option<Effort>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub install_hint: Option<String>,
    /// Context window of the default model in tokens (compaction thresholds, 03 §13).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub context_tokens: Option<u32>,
}

/// Retry policy.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct Retry {
    pub max: u32,
    pub backoff_ms: Vec<u32>,
}

/// `[limits]`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct Limits {
    #[serde(default = "default_eyes_conc")]
    pub eyes_concurrency: u32,
    pub retry: Retry,
}

fn default_eyes_conc() -> u32 {
    3
}

/// A whole manifest.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(deny_unknown_fields)]
pub struct ProviderManifest {
    pub provider: ProviderSection,
    pub limits: Limits,
}

fn err(msg: impl Into<String>, at: &str) -> Diagnostic {
    Diagnostic::new(Code::ManifestSchema, msg).at(at.to_owned())
}

/// Semantic checks.
#[must_use]
pub fn check_manifest(m: &ProviderManifest) -> Diagnostics {
    let mut d = Diagnostics::default();
    let p = &m.provider;
    match p.kind {
        ProviderKind::Acp => {
            match &p.command {
                Some(c)
                    if !c.trim().is_empty() && !c.contains(['/', '\\'])
                        || p.command.as_deref().is_some_and(|c| std::path::Path::new(c).is_absolute()) => {}
                _ => d.push(err(
                    "an acp provider names its CLI command (a name on PATH or an absolute path)",
                    "provider.command",
                )),
            }
            if p.endpoint.is_some() {
                d.push(err("an acp provider has no endpoint; the agent owns its connection", "provider.endpoint"));
            }
        }
        ProviderKind::Native => {
            match p.endpoint.as_deref() {
                Some(e)
                    if e.starts_with("https://")
                        || e.starts_with("http://127.0.0.1")
                        || e.starts_with("http://localhost") => {}
                _ => {
                    d.push(err("a native provider has an https endpoint (or a loopback http one)", "provider.endpoint"))
                }
            }
            if p.command.is_some() {
                d.push(err("a native provider has no command", "provider.command"));
            }
            if !p.auth.iter().any(|a| a == "api_key") {
                d.push(err("a native provider authenticates with api_key (kept in the OS keychain)", "provider.auth"));
            }
        }
    }
    if p.auth.is_empty() {
        d.push(err("auth lists at least one method", "provider.auth"));
    }
    for a in &p.auth {
        if a.is_empty() || !a.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_') {
            d.push(err(format!("auth method {a:?} is [a-z0-9_-]+"), "provider.auth"));
        }
    }
    let roles: BTreeSet<_> = p.roles.iter().collect();
    if roles.is_empty() || roles.len() != p.roles.len() {
        d.push(err("roles lists main, eyes and/or image, each once", "provider.roles"));
    }
    if p.models.is_empty() {
        d.push(err("models lists at least one model id", "provider.models"));
    }
    if let Some(dm) = &p.default_model
        && !p.models.contains(dm)
    {
        d.push(err(format!("default_model {dm:?} is not in models"), "provider.default_model"));
    }
    if roles.contains(&ProviderRole::Eyes) {
        if p.vision != Vision::Video {
            d.push(err("an eyes provider sees video (vision = \"video\")", "provider.vision"));
        }
        match &p.default_eyes_model {
            Some(em) if p.models.contains(em) => {}
            Some(em) => {
                d.push(err(format!("default_eyes_model {em:?} is not in models"), "provider.default_eyes_model"))
            }
            None => d.push(err("an eyes provider names default_eyes_model", "provider.default_eyes_model")),
        }
    } else if p.default_eyes_model.is_some() || p.default_eyes_effort.is_some() {
        d.push(err("eyes defaults on a provider without the eyes role", "provider.default_eyes_model"));
    }
    if roles.contains(&ProviderRole::Image) && p.vision == Vision::None {
        d.push(err("an image provider needs at least image vision", "provider.vision"));
    }
    if let Some(h) = &p.install_hint
        && !h.starts_with("https://")
    {
        d.push(err("install_hint is an https URL", "provider.install_hint"));
    }
    if let Some(c) = p.context_tokens
        && c < 8_000
    {
        d.push(err("context_tokens is at least 8000", "provider.context_tokens"));
    }
    if !(1..=16).contains(&m.limits.eyes_concurrency) {
        d.push(err("eyes_concurrency is 1..16", "limits.eyes_concurrency"));
    }
    let r = &m.limits.retry;
    if r.max as usize != r.backoff_ms.len() || r.max > 8 {
        d.push(err("retry.backoff_ms has exactly retry.max entries (≤ 8)", "limits.retry"));
    }
    if r.backoff_ms.windows(2).any(|w| w[1] < w[0]) {
        d.push(err("retry.backoff_ms never decreases", "limits.retry"));
    }
    d
}

/// Parse and validate a provider manifest.
#[must_use]
pub fn parse_manifest(src: &str) -> Parsed<ProviderManifest> {
    let mut diags = Diagnostics::default();
    let m = match toml::from_str::<ProviderManifest>(src) {
        Ok(m) => Some(m),
        Err(e) => {
            let line = e
                .span()
                .map(|s| src.as_bytes()[..s.start.min(src.len())].iter().filter(|&&b| b == b'\n').count() as u32 + 1);
            diags.push(Diagnostic::new(Code::ManifestSchema, e.message().to_owned()).pos(line.map(|l| (l, 1))));
            None
        }
    };
    if let Some(m) = &m {
        diags.extend(check_manifest(m));
    }
    let doc = if diags.has_errors() { None } else { m };
    Parsed { doc, diagnostics: diags }
}
