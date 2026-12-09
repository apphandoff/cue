//! The Resource DB (04 §4): one SQLite file with the `resource` table, an FTS5 index over each
//! one-liner and its tags, and two sqlite-vec tables (text 384-d, image 768-d, cosine,
//! partitioned by namespace key). `find` fuses three rankings with reciprocal-rank fusion:
//! the query's bge embedding against the one-liners, its SigLIP text embedding against the
//! pixels, and BM25 over the words. Lexical search always works, so a fresh offline machine
//! still finds things; vectors join in once the models are on disk.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, Once};

use cue_contracts::ids::{ContentHash, FrameUri, ResRef};
use cue_contracts::traits::{ResOrigin, ResScope, ResourceRecord, ResourceStore};
use cue_contracts::verbs::{Aspect, FindHit, FindOpts, ResKind};
use rusqlite::{Connection, OptionalExtension, params};

use crate::ResErr;
use crate::embed::Embedder;
use crate::frames::{FrameStore, fit};
use crate::media;

/// The most results `find` returns (05 §1).
pub const FIND_MAX: usize = 12;
/// Rows per key and per vector table whose similarity forms the z-score population.
pub const POPULATION: usize = 4096;
/// Thumbnails fit inside this square.
pub const THUMB_EDGE: u32 = 256;

const SCHEMA: &str = "
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS resource(
    id TEXT PRIMARY KEY, key TEXT NOT NULL, kind TEXT NOT NULL, slug TEXT NOT NULL,
    path TEXT NOT NULL, hash TEXT NOT NULL, w INT NOT NULL, h INT NOT NULL, dur_ms INT NOT NULL,
    alpha INT NOT NULL, line TEXT NOT NULL, tags TEXT NOT NULL, origin TEXT NOT NULL,
    license TEXT NOT NULL, created_at INT NOT NULL, thumb TEXT, embedded INT NOT NULL DEFAULT 0,
    UNIQUE(key, slug));
CREATE INDEX IF NOT EXISTS resource_key ON resource(key, kind);
CREATE VIRTUAL TABLE IF NOT EXISTS resource_fts USING fts5(id UNINDEXED, words, tokenize = 'porter unicode61');
CREATE VIRTUAL TABLE IF NOT EXISTS resource_text_vec USING vec0(
    id TEXT PRIMARY KEY, key TEXT PARTITION KEY, kind TEXT, emb float[384] distance_metric=cosine);
CREATE VIRTUAL TABLE IF NOT EXISTS resource_image_vec USING vec0(
    id TEXT PRIMARY KEY, key TEXT PARTITION KEY, kind TEXT, emb float[768] distance_metric=cosine);
";

#[allow(unsafe_code)]
fn register_sqlite_vec() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        type Init = unsafe extern "C" fn(
            *mut rusqlite::ffi::sqlite3,
            *mut *mut std::os::raw::c_char,
            *const rusqlite::ffi::sqlite3_api_routines,
        ) -> std::os::raw::c_int;
        // SAFETY: sqlite3_vec_init has exactly the SQLite extension entry-point signature; it is
        // compiled into this binary (SQLITE_CORE) and registered before any connection opens.
        unsafe {
            let init: Init = std::mem::transmute::<*const (), Init>(sqlite_vec::sqlite3_vec_init as *const ());
            rusqlite::ffi::sqlite3_auto_extension(Some(init));
        }
    });
}

fn db_err(e: impl std::fmt::Display) -> ResErr {
    ResErr::Storage(e.to_string())
}

/// The canonical folder segment of a kind in `@res:<folder>/<slug>`.
#[must_use]
pub fn kind_folder(k: ResKind) -> &'static str {
    match k {
        ResKind::Painting => "paintings",
        ResKind::Texture => "textures",
        ResKind::Plate => "plates",
        ResKind::Prop => "props",
        ResKind::Broll => "broll",
        ResKind::Font => "fonts",
        ResKind::Lut => "luts",
        ResKind::Music => "music",
        ResKind::PartSet => "parts",
        ResKind::Component => "components",
        ResKind::Illustration => "illustrations",
    }
}

/// A folder segment in its canonical spelling (unknown folders stay as written).
#[must_use]
pub fn canon(folder: &str) -> &str {
    match folder_kind(folder) {
        Some(k) => kind_folder(k),
        None => folder,
    }
}

/// The kind a folder segment names (singular or plural).
#[must_use]
pub fn folder_kind(seg: &str) -> Option<ResKind> {
    Some(match seg {
        "painting" | "paintings" => ResKind::Painting,
        "texture" | "textures" => ResKind::Texture,
        "plate" | "plates" => ResKind::Plate,
        "prop" | "props" => ResKind::Prop,
        "broll" | "b-roll" => ResKind::Broll,
        "font" | "fonts" => ResKind::Font,
        "lut" | "luts" => ResKind::Lut,
        "music" => ResKind::Music,
        "part" | "parts" | "part-set" | "part-sets" => ResKind::PartSet,
        "component" | "components" => ResKind::Component,
        "illustration" | "illustrations" => ResKind::Illustration,
        _ => return None,
    })
}

fn kind_str(k: ResKind) -> String {
    serde_json::to_value(k).ok().and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default()
}

fn kind_of(s: &str) -> Result<ResKind, ResErr> {
    serde_json::from_value(serde_json::Value::String(s.to_owned())).map_err(|_| db_err(format!("bad kind {s}")))
}

fn origin_str(o: ResOrigin) -> &'static str {
    match o {
        ResOrigin::Curated => "curated",
        ResOrigin::Generated => "generated",
        ResOrigin::Imported => "imported",
    }
}

fn origin_of(s: &str) -> ResOrigin {
    match s {
        "generated" => ResOrigin::Generated,
        "imported" => ResOrigin::Imported,
        _ => ResOrigin::Curated,
    }
}

/// A slug segment: lower-case kebab from a file stem.
#[must_use]
pub fn slugify(stem: &str) -> String {
    let mut out = String::new();
    for c in stem.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c.to_ascii_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    out.trim_end_matches('-').to_owned()
}

fn res_id(key: &str, slug: &str) -> String {
    use sha2::{Digest, Sha256};
    let d = Sha256::digest(format!("{key}\n{slug}").as_bytes());
    format!("r_{}", d.iter().take(6).map(|b| format!("{b:02x}")).collect::<String>())
}

fn vec_bytes(v: &[f32]) -> Vec<u8> {
    v.iter().flat_map(|x| x.to_le_bytes()).collect()
}

/// What `put_record` stores.
#[derive(Debug, Clone)]
pub struct NewResource<'a> {
    pub key: &'a str,
    pub kind: ResKind,
    /// `<folder>/<name>`; the folder is normalised to the kind's canonical one.
    pub slug: &'a str,
    pub path: &'a Path,
    pub line: &'a str,
    pub tags: &'a [String],
    pub origin: ResOrigin,
    pub license: &'a str,
}

/// Counts from a maintenance pass.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct EmbedReport {
    pub embedded: usize,
    pub deferred: usize,
}

/// The Resource DB.
pub struct ResDb {
    conn: Mutex<Connection>,
    root: PathBuf,
    frames: FrameStore,
    embedder: Option<Arc<Embedder>>,
}

impl std::fmt::Debug for ResDb {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ResDb").field("root", &self.root).field("vectors", &self.embedder.is_some()).finish()
    }
}

impl ResDb {
    /// Open (or create) the DB in `root` (`res.sqlite`, `blobs/`), storing thumbnails in
    /// `frames`. With no embedder the DB is lexical-only.
    pub fn open(root: &Path, frames: FrameStore, embedder: Option<Arc<Embedder>>) -> Result<ResDb, ResErr> {
        register_sqlite_vec();
        std::fs::create_dir_all(root.join("blobs")).map_err(db_err)?;
        let conn = Connection::open(root.join("res.sqlite")).map_err(db_err)?;
        conn.busy_timeout(std::time::Duration::from_secs(10)).map_err(db_err)?;
        conn.execute_batch(SCHEMA).map_err(db_err)?;
        Ok(ResDb { conn: Mutex::new(conn), root: root.to_owned(), frames, embedder })
    }

    /// The default DB: `~/.cue/res`, frames in `~/.cue/frames`, embeddings from `~/.cue/models`.
    pub fn open_default() -> Result<ResDb, ResErr> {
        let home = cue_index::models::default_root();
        let cue = home.parent().map_or_else(|| home.clone(), Path::to_path_buf);
        let frames = FrameStore::new(cue.join("frames"))?;
        ResDb::open(&cue.join("res"), frames, Some(Arc::new(Embedder::default_store()?)))
    }

    #[must_use]
    pub fn frames(&self) -> &FrameStore {
        &self.frames
    }

    fn conn(&self) -> Result<std::sync::MutexGuard<'_, Connection>, ResErr> {
        self.conn.lock().map_err(|_| db_err("resource db lock poisoned"))
    }

    /// `sqlite-vec`'s version (proves the extension is loaded).
    pub fn vec_version(&self) -> Result<String, ResErr> {
        self.conn()?.query_row("SELECT vec_version()", [], |r| r.get(0)).map_err(db_err)
    }

    /// Store a resource (insert, or update when the bytes changed). Returns its `@res:` ref.
    pub fn put_record(&self, n: &NewResource<'_>) -> Result<ResRef, ResErr> {
        let (folder, name) = n.slug.split_once('/').unwrap_or((kind_folder(n.kind), n.slug));
        let folder = canon(folder);
        let slug = format!("{folder}/{}", slugify(name));
        let r = ResRef::parse(&format!("@res:{slug}")).map_err(|e| db_err(e.to_string()))?;
        let hash = media::hash_path(n.path)?;
        let id = res_id(n.key, &slug);
        let same: Option<String> = self
            .conn()?
            .query_row("SELECT hash FROM resource WHERE id = ?1", [&id], |r| r.get(0))
            .optional()
            .map_err(db_err)?;
        let words = format!("{} {}", n.line, n.tags.join(" "));
        if same.as_deref() == Some(hash.as_str()) {
            // bytes unchanged: only the description may have moved
            self.conn()?
                .execute(
                    "UPDATE resource SET line = ?2, tags = ?3, license = ?4 WHERE id = ?1",
                    params![id, n.line, n.tags.join(","), n.license],
                )
                .map_err(db_err)?;
            self.reindex_words(&id, &words)?;
            return Ok(r);
        }
        let f = media::facts(n.path, n.kind)?;
        let thumb = if media::visual(n.kind) {
            Some(self.frames.put_webp(&fit(&media::picture(n.path, n.kind)?, THUMB_EDGE))?.to_string())
        } else {
            None
        };
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64);
        {
            let c = self.conn()?;
            c.execute(
                "INSERT INTO resource(id,key,kind,slug,path,hash,w,h,dur_ms,alpha,line,tags,origin,license,created_at,thumb,embedded)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,0)
                 ON CONFLICT(id) DO UPDATE SET path=?5, hash=?6, w=?7, h=?8, dur_ms=?9, alpha=?10, line=?11,
                   tags=?12, origin=?13, license=?14, thumb=?16, embedded=0",
                params![
                    id,
                    n.key,
                    kind_str(n.kind),
                    slug,
                    n.path.display().to_string(),
                    hash.as_str(),
                    f.w,
                    f.h,
                    f.dur_ms,
                    f.alpha,
                    n.line,
                    n.tags.join(","),
                    origin_str(n.origin),
                    n.license,
                    now,
                    thumb
                ],
            )
            .map_err(db_err)?;
            c.execute("DELETE FROM resource_text_vec WHERE id = ?1", [&id]).map_err(db_err)?;
            c.execute("DELETE FROM resource_image_vec WHERE id = ?1", [&id]).map_err(db_err)?;
        }
        self.reindex_words(&id, &words)?;
        match self.embed_one(&id) {
            Ok(()) | Err(ResErr::EmbeddingsDeferred) => Ok(r),
            Err(e) => Err(e),
        }
    }

    fn reindex_words(&self, id: &str, words: &str) -> Result<(), ResErr> {
        let c = self.conn()?;
        c.execute("DELETE FROM resource_fts WHERE id = ?1", [id]).map_err(db_err)?;
        c.execute("INSERT INTO resource_fts(id, words) VALUES(?1, ?2)", params![id, words]).map_err(db_err)?;
        Ok(())
    }

    /// Compute and store the vectors of one resource.
    fn embed_one(&self, id: &str) -> Result<(), ResErr> {
        let Some(emb) = self.embedder.as_ref() else { return Err(ResErr::EmbeddingsDeferred) };
        let (key, kind, path, line, tags): (String, String, String, String, String) = self
            .conn()?
            .query_row("SELECT key, kind, path, line, tags FROM resource WHERE id = ?1", [id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
            })
            .map_err(db_err)?;
        let k = kind_of(&kind)?;
        let text = emb.text(&format!("{line}. {}", tags.replace(',', ", ")), false)?;
        let image = if media::visual(k) { Some(emb.image(&media::picture(Path::new(&path), k)?)?) } else { None };
        let c = self.conn()?;
        c.execute(
            "INSERT OR REPLACE INTO resource_text_vec(id, key, kind, emb) VALUES(?1, ?2, ?3, ?4)",
            params![id, key, kind, vec_bytes(&text)],
        )
        .map_err(db_err)?;
        if let Some(v) = image {
            c.execute(
                "INSERT OR REPLACE INTO resource_image_vec(id, key, kind, emb) VALUES(?1, ?2, ?3, ?4)",
                params![id, key, kind, vec_bytes(&v)],
            )
            .map_err(db_err)?;
        }
        c.execute("UPDATE resource SET embedded = 1 WHERE id = ?1", [id]).map_err(db_err)?;
        Ok(())
    }

    /// Fill in vectors deferred while the models were missing (the background catch-up).
    pub fn embed_pending(&self) -> Result<EmbedReport, ResErr> {
        let ids: Vec<String> = {
            let c = self.conn()?;
            let mut st = c.prepare("SELECT id FROM resource WHERE embedded = 0 ORDER BY id").map_err(db_err)?;
            st.query_map([], |r| r.get(0)).map_err(db_err)?.collect::<Result<_, _>>().map_err(db_err)?
        };
        let mut rep = EmbedReport::default();
        for id in ids {
            match self.embed_one(&id) {
                Ok(()) => rep.embedded += 1,
                Err(ResErr::EmbeddingsDeferred) => rep.deferred += 1,
                Err(e) => return Err(e),
            }
        }
        Ok(rep)
    }

    /// How many resources live under a key.
    pub fn count(&self, key: &str) -> Result<usize, ResErr> {
        let n: i64 = self
            .conn()?
            .query_row("SELECT count(*) FROM resource WHERE key = ?1", [key], |r| r.get(0))
            .map_err(db_err)?;
        Ok(n as usize)
    }

    fn row(r: &rusqlite::Row<'_>) -> rusqlite::Result<(ResourceRecord, String, Option<String>)> {
        let kind: String = r.get(2)?;
        let hash: String = r.get(5)?;
        let tags: String = r.get(11)?;
        let origin: String = r.get(12)?;
        let rec = ResourceRecord {
            id: r.get(0)?,
            key: r.get(1)?,
            kind: kind_of(&kind).map_err(|e| rusqlite::Error::InvalidColumnName(e.to_string()))?,
            path: r.get(4)?,
            hash: ContentHash::parse(&hash).map_err(|e| rusqlite::Error::InvalidColumnName(e.to_string()))?,
            w: r.get(6)?,
            h: r.get(7)?,
            dur_ms: r.get(8)?,
            alpha: r.get(9)?,
            line: r.get(10)?,
            tags: tags.split(',').filter(|t| !t.is_empty()).map(str::to_owned).collect(),
            origin: origin_of(&origin),
            license: r.get(13)?,
        };
        Ok((rec, r.get(3)?, r.get(15)?))
    }

    const COLS: &'static str = "id,key,kind,slug,path,hash,w,h,dur_ms,alpha,line,tags,origin,license,created_at,thumb";

    /// Resolve a ref within a scope: `@res:<id>` directly, `@res:<folder>/<slug>` in key order
    /// (the first key that has it wins).
    pub fn lookup(&self, scope: &ResScope, r: &ResRef) -> Result<(ResourceRecord, String, Option<String>), ResErr> {
        let body = r.as_str().trim_start_matches("@res:");
        if r.is_glob() {
            return Err(ResErr::NotFound(format!("{r} is a glob; pick one resource with find")));
        }
        let c = self.conn()?;
        if !body.contains('/') {
            let hit = c
                .query_row(&format!("SELECT {} FROM resource WHERE id = ?1", Self::COLS), [body], Self::row)
                .optional()
                .map_err(db_err)?
                .ok_or_else(|| ResErr::NotFound(r.to_string()))?;
            if !scope.keys.contains(&hit.0.key) {
                return Err(ResErr::OutOfScope(r.to_string()));
            }
            return Ok(hit);
        }
        let (folder, name) = body.split_once('/').unwrap_or((body, ""));
        let slug = format!("{}/{name}", canon(folder));
        for key in &scope.keys {
            let hit = c
                .query_row(
                    &format!("SELECT {} FROM resource WHERE key = ?1 AND slug = ?2", Self::COLS),
                    params![key, slug],
                    Self::row,
                )
                .optional()
                .map_err(db_err)?;
            if let Some(h) = hit {
                return Ok(h);
            }
        }
        let anywhere: Option<String> = c
            .query_row("SELECT key FROM resource WHERE slug = ?1 LIMIT 1", [&slug], |r| r.get(0))
            .optional()
            .map_err(db_err)?;
        Err(if anywhere.is_some() { ResErr::OutOfScope(r.to_string()) } else { ResErr::NotFound(r.to_string()) })
    }

    /// Similarity (1 − cosine distance) of every in-scope vector under `key` to `q`, through
    /// sqlite-vec's KNN (up to [`POPULATION`] rows per key).
    fn sims(&self, table: &str, key: &str, kind: Option<ResKind>, q: &[f32]) -> Result<Vec<(String, f64)>, ResErr> {
        let c = self.conn()?;
        let sql = match kind {
            Some(_) => format!("SELECT id, distance FROM {table} WHERE emb MATCH ?1 AND k = ?2 AND key = ?3 AND kind = ?4"),
            None => format!("SELECT id, distance FROM {table} WHERE emb MATCH ?1 AND k = ?2 AND key = ?3"),
        };
        let mut st = c.prepare(&sql).map_err(db_err)?;
        let bytes = vec_bytes(q);
        let row = |r: &rusqlite::Row<'_>| Ok((r.get::<_, String>(0)?, 1.0 - r.get::<_, f64>(1)?));
        let rows: Vec<(String, f64)> = match kind {
            Some(k) => st
                .query_map(params![bytes, POPULATION as i64, key, kind_str(k)], row)
                .map_err(db_err)?
                .collect::<Result<_, _>>(),
            None => st.query_map(params![bytes, POPULATION as i64, key], row).map_err(db_err)?.collect::<Result<_, _>>(),
        }
        .map_err(db_err)?;
        Ok(rows)
    }

    /// Lexical matches in BM25 order: every query word as a prefix term, OR-ed, so rows matching
    /// more (and rarer) words rank higher.
    fn lexical(&self, keys: &[String], query: &str) -> Result<Vec<String>, ResErr> {
        let terms: Vec<String> = query
            .split(|c: char| !c.is_alphanumeric())
            .filter(|w| w.len() > 2 && !STOP.contains(&w.to_lowercase().as_str()))
            .map(|w| format!("\"{}\"*", w.to_lowercase()))
            .collect();
        if terms.is_empty() || keys.is_empty() {
            return Ok(Vec::new());
        }
        let c = self.conn()?;
        let marks = (0..keys.len()).map(|i| format!("?{}", i + 2)).collect::<Vec<_>>().join(",");
        let sql = format!(
            "SELECT f.id FROM resource_fts f JOIN resource r ON r.id = f.id
             WHERE resource_fts MATCH ?1 AND r.key IN ({marks}) ORDER BY bm25(resource_fts), f.id LIMIT 200"
        );
        let mut st = c.prepare(&sql).map_err(db_err)?;
        let m = terms.join(" OR ");
        let mut args: Vec<&dyn rusqlite::ToSql> = vec![&m];
        for k in keys {
            args.push(k);
        }
        let rows = st.query_map(args.as_slice(), |r| r.get::<_, String>(0)).map_err(db_err)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(db_err)
    }

    /// Hybrid search (04 §4 `find`).
    ///
    /// Each modality's similarity is turned into a z-score against the whole in-scope
    /// population for this query ("how unusually close is this picture to the query, for this
    /// library"), so a decisive signal in one modality is never outvoted by noise in another:
    /// `0.6·z(image) + 0.4·z(text)` (text only for kinds without pixels) plus a lexical bonus
    /// for rows whose words match. The reported score is a logistic of that, in 0..1.
    pub fn search(&self, scope: &ResScope, query: &str, opts: &FindOpts) -> Result<Vec<FindHit>, ResErr> {
        let query = query.trim();
        if query.is_empty() {
            return Err(ResErr::NotFound("an empty query finds nothing; describe what the beat needs".into()));
        }
        let n = usize::from(opts.n.unwrap_or(8)).clamp(1, FIND_MAX);
        let mut z_img: HashMap<String, f64> = HashMap::new();
        let mut z_txt: HashMap<String, f64> = HashMap::new();
        if let Some(emb) = &self.embedder {
            match (emb.text(query, true), emb.siglip_text(query)) {
                (Ok(t), Ok(i)) => {
                    let (mut tl, mut il) = (Vec::new(), Vec::new());
                    for key in &scope.keys {
                        tl.extend(self.sims("resource_text_vec", key, opts.kind, &t)?);
                        il.extend(self.sims("resource_image_vec", key, opts.kind, &i)?);
                    }
                    z_txt = zscores(&tl);
                    z_img = zscores(&il);
                }
                (Err(ResErr::EmbeddingsDeferred), _) | (_, Err(ResErr::EmbeddingsDeferred)) => {}
                (Err(e), _) | (_, Err(e)) => return Err(e),
            }
        }
        let lex = self.lexical(&scope.keys, query)?;
        let mut total: HashMap<String, f64> = HashMap::new();
        for (id, z) in &z_txt {
            let w = if z_img.contains_key(id) { 0.4 } else { 1.0 };
            *total.entry(id.clone()).or_default() += w * z;
        }
        for (id, z) in &z_img {
            *total.entry(id.clone()).or_default() += 0.6 * z;
        }
        for (rank, id) in lex.iter().enumerate() {
            *total.entry(id.clone()).or_default() += 1.0 + 0.5 / (1.0 + rank as f64);
        }
        let mut ranked: Vec<(String, f64)> = total.into_iter().collect();
        ranked.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        let mut hits = Vec::new();
        for (id, s) in ranked {
            let r = ResRef::parse(&format!("@res:{id}")).map_err(|e| db_err(e.to_string()))?;
            let (rec, slug, thumb) = self.lookup(scope, &r)?;
            if opts.kind.is_some_and(|k| k != rec.kind) || opts.alpha.is_some_and(|a| a != rec.alpha) {
                continue;
            }
            if let Some(a) = opts.aspect
                && !aspect_ok(a, rec.w, rec.h)
            {
                continue;
            }
            let Some(thumb) = thumb else { continue };
            hits.push(FindHit {
                res: ResRef::parse(&format!("@res:{slug}")).map_err(|e| db_err(e.to_string()))?,
                line: rec.line,
                kind: rec.kind,
                thumb: FrameUri::parse(&thumb).map_err(|e| db_err(e.to_string()))?,
                score: (1000.0 / (1.0 + (-(s - 1.0)).exp())).round() / 1000.0,
            });
            if hits.len() == n {
                break;
            }
        }
        Ok(hits)
    }
}

/// Words too common to search on.
const STOP: &[&str] = &["the", "and", "for", "with", "that", "this", "from", "over", "under", "into", "onto", "some"];

/// z-scores of similarities against their own population (a single row scores 0).
fn zscores(v: &[(String, f64)]) -> HashMap<String, f64> {
    let n = v.len() as f64;
    if v.len() < 2 {
        return v.iter().map(|(id, _)| (id.clone(), 0.0)).collect();
    }
    let mean = v.iter().map(|x| x.1).sum::<f64>() / n;
    let sd = (v.iter().map(|x| (x.1 - mean).powi(2)).sum::<f64>() / n).sqrt().max(1e-6);
    v.iter().map(|(id, s)| (id.clone(), (s - mean) / sd)).collect()
}

fn aspect_ok(a: Aspect, w: u32, h: u32) -> bool {
    if w == 0 || h == 0 {
        return false;
    }
    let r = f64::from(w) / f64::from(h);
    match a {
        Aspect::Portrait => r < 0.9,
        Aspect::Landscape => r > 1.1,
        Aspect::Square => (0.9..=1.1).contains(&r),
    }
}

impl ResourceStore for ResDb {
    fn find(&self, scope: &ResScope, query: &str, opts: &FindOpts) -> Result<Vec<FindHit>, ResErr> {
        self.search(scope, query, opts)
    }

    fn get(&self, scope: &ResScope, r: &ResRef) -> Result<ResourceRecord, ResErr> {
        self.lookup(scope, r).map(|(rec, _, _)| rec)
    }

    fn put(
        &self,
        key: &str,
        path: &Path,
        kind: ResKind,
        line: &str,
        origin: ResOrigin,
        license: &str,
    ) -> Result<ResRef, ResErr> {
        // non-curated files are copied into the content-addressed blob store
        let stem = path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
        let stored = if origin == ResOrigin::Curated || path.is_dir() {
            path.to_owned()
        } else {
            let hash = media::hash_path(path)?;
            let ext = path.extension().map(|e| e.to_string_lossy().into_owned()).unwrap_or_default();
            let dst = self.root.join("blobs").join(format!("{}.{ext}", hash.as_str()));
            if !dst.exists() {
                std::fs::copy(path, &dst).map_err(db_err)?;
            }
            dst
        };
        self.put_record(&NewResource {
            key,
            kind,
            slug: &format!("{}/{}", kind_folder(kind), slugify(&stem)),
            path: &stored,
            line,
            tags: &[],
            origin,
            license,
        })
    }

    fn thumb(&self, r: &ResRef) -> Result<FrameUri, ResErr> {
        let body = r.as_str().trim_start_matches("@res:").to_owned();
        let c = self.conn()?;
        let t: Option<Option<String>> = if body.contains('/') {
            let (folder, name) = body.split_once('/').unwrap_or((body.as_str(), ""));
            let slug = format!("{}/{name}", canon(folder));
            c.query_row("SELECT thumb FROM resource WHERE slug = ?1 ORDER BY key LIMIT 1", [slug], |r| r.get(0))
        } else {
            c.query_row("SELECT thumb FROM resource WHERE id = ?1", [&body], |r| r.get(0))
        }
        .optional()
        .map_err(db_err)?;
        match t {
            None => Err(ResErr::NotFound(r.to_string())),
            Some(None) => Err(ResErr::NotFound(format!("{r} has no picture"))),
            Some(Some(u)) => FrameUri::parse(&u).map_err(|e| db_err(e.to_string())),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugs_and_kinds() {
        assert_eq!(slugify("Wanderer Above the Sea_of-Fog"), "wanderer-above-the-sea-of-fog");
        assert_eq!(folder_kind("plate"), Some(ResKind::Plate));
        assert_eq!(kind_folder(ResKind::PartSet), "parts");
        assert_eq!(kind_str(ResKind::PartSet), "part-set");
        assert!(matches!(kind_of("part-set"), Ok(ResKind::PartSet)));
        assert!(aspect_ok(Aspect::Portrait, 1080, 1920) && !aspect_ok(Aspect::Landscape, 1080, 1920));
        assert_ne!(res_id("a", "paintings/x"), res_id("b", "paintings/x"));
    }
}
