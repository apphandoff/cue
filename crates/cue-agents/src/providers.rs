//! Provider manifests (`providers/<id>.toml`, 03 §2): adding a provider never touches code.
//! A manifest is parsed strictly, checked semantically ([`check_manifest`]) and turned into a
//! [`MainProvider`]: `acp` → [`AcpProvider`], `native` → [`NativeProvider`].

use std::path::Path;
use std::sync::Arc;

use cue_contracts::cfg::provider::{ProviderKind, ProviderManifest, check_manifest};
use cue_contracts::traits::MainProvider;

use crate::acp::AcpProvider;
use crate::native::NativeProvider;
use crate::paths::Paths;

/// Parse and check one manifest.
pub fn parse(text: &str, at: &str) -> Result<ProviderManifest, String> {
    let m: ProviderManifest = toml::from_str(text).map_err(|e| format!("{at}: E_MANIFEST_SCHEMA {e}"))?;
    let d = check_manifest(&m);
    if d.has_errors() {
        let msgs: Vec<String> = d.errors().map(|e| format!("{e:?}")).collect();
        return Err(format!("{at}: {}", msgs.join("; ")));
    }
    if format!("{}.toml", m.provider.id) != Path::new(at).file_name().and_then(|f| f.to_str()).unwrap_or_default() {
        return Err(format!("{at}: E_MANIFEST_SCHEMA the file is named after its id ({}.toml)", m.provider.id));
    }
    Ok(m)
}

/// Every manifest in `<repo>/providers`, sorted by id.
pub fn load_all(paths: &Paths) -> Result<Vec<ProviderManifest>, String> {
    let dir = paths.repo.join("providers");
    let mut out = Vec::new();
    for e in std::fs::read_dir(&dir).map_err(|e| format!("{}: {e}", dir.display()))? {
        let p = e.map_err(|e| e.to_string())?.path();
        if p.extension().and_then(|x| x.to_str()) == Some("toml") {
            let text = std::fs::read_to_string(&p).map_err(|e| format!("{}: {e}", p.display()))?;
            out.push(parse(&text, &p.display().to_string())?);
        }
    }
    out.sort_by(|a, b| a.provider.id.as_str().cmp(b.provider.id.as_str()));
    Ok(out)
}

/// One provider by id.
pub fn main_provider(paths: &Paths, id: &str) -> Result<Arc<dyn MainProvider>, String> {
    let all = load_all(paths)?;
    let known: Vec<String> = all.iter().map(|m| m.provider.id.as_str().to_owned()).collect();
    let m = all.into_iter().find(|m| m.provider.id.as_str() == id).ok_or_else(|| format!("no provider {id}; known: {}", known.join(", ")))?;
    Ok(match m.provider.kind {
        ProviderKind::Acp => {
            let log = paths.home.join("logs").join(format!("{id}.log"));
            Arc::new(AcpProvider::new(m, paths.env(), Some(log)))
        }
        ProviderKind::Native => Arc::new(NativeProvider::new(m)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn built_in_manifests_load() {
        let repo = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let paths = Paths { home: repo.join("target/tmp-home"), repo: repo.clone(), index_root: repo.join("target/i"), models: repo.join("target/m") };
        let all = load_all(&paths).unwrap();
        let ids: Vec<&str> = all.iter().map(|m| m.provider.id.as_str()).collect();
        assert_eq!(ids, ["antigravity", "claude-code", "codex", "deepseek", "groq"]);
        assert!(parse("[provider]\nid=\"x\"\nkind=\"native\"\nauth=[\"api_key\"]\nroles=[\"main\"]\nvision=\"none\"\nmodels=[\"m\"]\n[limits]\nretry={max=1,backoff_ms=[1]}", "x.toml").is_err());
    }
}
