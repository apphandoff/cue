//! Local models (00, local models and binaries): pinned in `models.lock.toml`, downloaded on
//! first use into `~/.cue/models/<sha256>/<file>` (content-addressed, never overwritten in
//! place), verified, and loaded through ONNX Runtime with DirectML.
//!
//! A download streams with HTTP range resume (a dropped connection continues where it
//! stopped), hashes while streaming (the partial file is re-hashed on resume), tries each mirror
//! in turn, writes to a temp name and renames atomically. A hash mismatch deletes the temp file
//! and moves to the next mirror. Offline (`CUE_OFFLINE=1`, or no route to any mirror) is not a
//! failure: the caller's stage is `deferred` (02 §2) and runs when the model lands.

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use cue_contracts::cfg::models_lock::{LockedModel, ModelsLock, parse_lock};
use sha2::{Digest, Sha256};

/// Why a model is not usable.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ModelError {
    #[error("model {0} is not in models.lock.toml")]
    Unknown(String),
    /// No network (or `CUE_OFFLINE=1`): the stage waits for the download.
    #[error("offline: model {0} is not downloaded yet")]
    Offline(String),
    #[error("model {id}: every mirror failed ({last})")]
    Download { id: String, last: String },
    #[error("model {id}: io: {msg}")]
    Io { id: String, msg: String },
    #[error("models.lock.toml: {0}")]
    Lock(String),
}

/// Read and validate the lock file.
pub fn load_lock(path: &Path) -> Result<ModelsLock, ModelError> {
    let src = std::fs::read_to_string(path).map_err(|e| ModelError::Lock(format!("{}: {e}", path.display())))?;
    let parsed = parse_lock(&src);
    parsed.doc.ok_or_else(|| {
        ModelError::Lock(parsed.diagnostics.0.iter().map(ToString::to_string).collect::<Vec<_>>().join("; "))
    })
}

/// The file name a model is stored and loaded under (the last segment of its first URL), so
/// files that reference each other by name (ONNX external data) sit side by side in a bundle.
#[must_use]
pub fn file_name(m: &LockedModel) -> String {
    m.urls
        .first()
        .and_then(|u| u.split('?').next())
        .and_then(|u| u.rsplit('/').next())
        .filter(|s| !s.is_empty())
        .map_or_else(|| format!("{}.bin", m.id), str::to_owned)
}

/// Whether downloads are disabled.
#[must_use]
pub fn offline() -> bool {
    std::env::var("CUE_OFFLINE").is_ok_and(|v| v == "1")
}

/// The model store.
#[derive(Debug, Clone)]
pub struct ModelStore {
    root: PathBuf,
    models: BTreeMap<String, LockedModel>,
    /// Never touch the network (tests of the offline first run; the user's offline switch).
    pub offline: bool,
}

/// The default store root: `~/.cue/models` (`CUE_MODELS_DIR` overrides).
#[must_use]
pub fn default_root() -> PathBuf {
    if let Some(d) = std::env::var_os("CUE_MODELS_DIR") {
        return PathBuf::from(d);
    }
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map_or_else(|| PathBuf::from("."), PathBuf::from);
    home.join(".cue").join("models")
}

fn io(id: &str) -> impl Fn(std::io::Error) -> ModelError + '_ {
    move |e| ModelError::Io { id: id.to_owned(), msg: e.to_string() }
}

fn hex(d: &[u8]) -> String {
    d.iter().map(|b| format!("{b:02x}")).collect()
}

/// SHA-256 of a file, streamed.
pub fn sha256_file(path: &Path) -> std::io::Result<String> {
    let mut f = std::fs::File::open(path)?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 1 << 20];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(hex(&h.finalize()))
}

impl ModelStore {
    #[must_use]
    pub fn new(root: PathBuf, lock: &ModelsLock) -> ModelStore {
        ModelStore { root, models: lock.models.iter().map(|m| (m.id.clone(), m.clone())).collect(), offline: offline() }
    }

    #[must_use]
    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn model(&self, id: &str) -> Result<&LockedModel, ModelError> {
        self.models.get(id).ok_or_else(|| ModelError::Unknown(id.to_owned()))
    }

    /// Where a model lives once downloaded.
    pub fn path(&self, id: &str) -> Result<PathBuf, ModelError> {
        let m = self.model(id)?;
        Ok(self.root.join(m.sha256.as_str()).join(file_name(m)))
    }

    /// Present with the right size, and fully hashed once since it landed (the marker records
    /// size and mtime; a changed file is hashed again and quarantined when wrong).
    pub fn verified(&self, id: &str) -> Result<bool, ModelError> {
        let m = self.model(id)?;
        let p = self.path(id)?;
        let Ok(md) = std::fs::metadata(&p) else { return Ok(false) };
        if md.len() != m.bytes {
            self.quarantine(id)?;
            return Ok(false);
        }
        let stamp = format!("{}|{:?}", md.len(), md.modified().ok());
        let marker = p.with_extension("verified");
        if std::fs::read_to_string(&marker).is_ok_and(|s| s == stamp) {
            return Ok(true);
        }
        let got = sha256_file(&p).map_err(io(id))?;
        if got != m.sha256.as_str() {
            self.quarantine(id)?;
            return Ok(false);
        }
        std::fs::write(&marker, stamp).map_err(io(id))?;
        Ok(true)
    }

    fn quarantine(&self, id: &str) -> Result<(), ModelError> {
        let p = self.path(id)?;
        if p.exists() {
            let q = p.with_extension(format!(
                "quarantine-{}",
                std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs())
            ));
            std::fs::rename(&p, q).map_err(io(id))?;
        }
        let _ = std::fs::remove_file(p.with_extension("verified"));
        Ok(())
    }

    /// The model's path, downloading it first when needed. `progress(done, total)`.
    pub fn ensure(&self, id: &str, progress: &mut dyn FnMut(u64, u64)) -> Result<PathBuf, ModelError> {
        if self.verified(id)? {
            return self.path(id);
        }
        if self.offline {
            return Err(ModelError::Offline(id.to_owned()));
        }
        let m = self.model(id)?.clone();
        let dir = self.root.join(m.sha256.as_str());
        std::fs::create_dir_all(&dir).map_err(io(id))?;
        let part = dir.join(format!("{}.part", file_name(&m)));
        let mut last = String::from("no mirror");
        let mut reachable = false;
        for url in &m.urls {
            // a transfer that drops mid-body resumes from where it stopped, as long as each
            // attempt makes progress
            let mut outcome = download(url, &part, &m, progress);
            let mut stalls = 0;
            while let Err(Fetch::Failed(_)) = &outcome {
                let before = std::fs::metadata(&part).map_or(0, |md| md.len());
                if before == 0 || before >= m.bytes || stalls >= 3 {
                    break;
                }
                outcome = download(url, &part, &m, progress);
                let after = std::fs::metadata(&part).map_or(0, |md| md.len());
                stalls = if after > before { 0 } else { stalls + 1 };
            }
            match outcome {
                Ok(()) => {
                    let dst = self.path(id)?;
                    std::fs::rename(&part, &dst).map_err(io(id))?;
                    if self.verified(id)? {
                        return Ok(dst);
                    }
                    last = format!("{url}: verification failed after rename");
                    reachable = true;
                }
                Err(Fetch::Unreachable(e)) => last = format!("{url}: {e}"),
                Err(Fetch::Failed(e)) => {
                    reachable = true;
                    last = format!("{url}: {e}");
                }
            }
        }
        if reachable {
            Err(ModelError::Download { id: id.to_owned(), last })
        } else {
            Err(ModelError::Offline(id.to_owned()))
        }
    }

    /// Hard-link a set of models side by side under their file names (ONNX external data is
    /// found by name next to its graph); returns the bundle directory.
    pub fn bundle(&self, ids: &[&str]) -> Result<PathBuf, ModelError> {
        let mut h = Sha256::new();
        for id in ids {
            h.update(self.model(id)?.sha256.as_str().as_bytes());
        }
        let dir = self.root.join("bundles").join(&hex(&h.finalize())[..16]);
        std::fs::create_dir_all(&dir).map_err(io(ids.first().copied().unwrap_or("bundle")))?;
        for id in ids {
            let src = self.path(id)?;
            let dst = dir.join(file_name(self.model(id)?));
            if !dst.exists() && std::fs::hard_link(&src, &dst).is_err() {
                std::fs::copy(&src, &dst).map_err(io(id))?;
            }
        }
        Ok(dir)
    }
}

enum Fetch {
    /// DNS, connect or TLS failure: offline for this mirror.
    Unreachable(String),
    /// The server answered but the transfer or the hash failed.
    Failed(String),
}

fn download(url: &str, part: &Path, m: &LockedModel, progress: &mut dyn FnMut(u64, u64)) -> Result<(), Fetch> {
    // resume: hash what is already there, then ask for the rest
    let mut hasher = Sha256::new();
    let mut have = 0u64;
    if let Ok(mut f) = std::fs::File::open(part) {
        let mut buf = vec![0u8; 1 << 20];
        loop {
            let n = f.read(&mut buf).map_err(|e| Fetch::Failed(e.to_string()))?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
            have += n as u64;
        }
    }
    if have > m.bytes {
        let _ = std::fs::remove_file(part);
        hasher = Sha256::new();
        have = 0;
    }
    if have < m.bytes {
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_connect(Some(std::time::Duration::from_secs(20)))
            .timeout_recv_response(Some(std::time::Duration::from_secs(60)))
            .build()
            .into();
        let mut req = agent.get(url).header("User-Agent", "cue-index");
        if have > 0 {
            req = req.header("Range", &format!("bytes={have}-"));
        }
        let resp = req.call().map_err(|e| match e {
            ureq::Error::StatusCode(c) => Fetch::Failed(format!("HTTP {c}")),
            ureq::Error::Io(_)
            | ureq::Error::HostNotFound
            | ureq::Error::ConnectionFailed
            | ureq::Error::Timeout(_) => Fetch::Unreachable(e.to_string()),
            other => Fetch::Failed(other.to_string()),
        })?;
        let resumed = resp.status().as_u16() == 206;
        if have > 0 && !resumed {
            // the server ignored the range: start over
            hasher = Sha256::new();
            have = 0;
        }
        let mut out = std::fs::OpenOptions::new()
            .create(true)
            .append(resumed)
            .write(true)
            .truncate(!resumed)
            .open(part)
            .map_err(|e| Fetch::Failed(e.to_string()))?;
        let mut body = resp.into_body();
        let mut rd = body.as_reader();
        let mut buf = vec![0u8; 1 << 20];
        let mut tick = std::time::Instant::now();
        loop {
            let n = rd.read(&mut buf).map_err(|e| Fetch::Failed(format!("after {have} bytes: {e}")))?;
            if n == 0 {
                break;
            }
            out.write_all(&buf[..n]).map_err(|e| Fetch::Failed(e.to_string()))?;
            hasher.update(&buf[..n]);
            have += n as u64;
            if tick.elapsed().as_millis() > 250 {
                progress(have, m.bytes);
                tick = std::time::Instant::now();
            }
        }
        out.flush().map_err(|e| Fetch::Failed(e.to_string()))?;
    }
    progress(have, m.bytes);
    if have != m.bytes {
        return Err(Fetch::Failed(format!("got {have} of {} bytes", m.bytes)));
    }
    let got = hex(&hasher.finalize());
    if got != m.sha256.as_str() {
        let _ = std::fs::remove_file(part);
        return Err(Fetch::Failed(format!("sha256 {got} != {}", m.sha256)));
    }
    Ok(())
}
