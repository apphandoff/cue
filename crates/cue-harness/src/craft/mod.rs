//! The procedural craft runner (v1 §2.6): the deterministic tools a template or the Toolsmith
//! uses to make its own resources: hand-drawn accents, arrows, brackets and diagrams, layered
//! charts, graded LUTs, torn-paper masks, gobos and textures, fitted curves, and sandboxed
//! scripts for the rest. A job writes files under a resource root (`illustrations/`, `luts/`,
//! `textures/`) and registers them as generated resources, or saves a curve into the curve
//! library; the answer names every output by the reference a document uses.

pub mod curve;
pub mod geom;
pub mod lab;
pub mod script;

use std::path::{Path, PathBuf};

use cue_contracts::craft::{CraftJob, CraftOutput, CraftResult, CurveSource};
use cue_contracts::ids::ContentHash;
use cue_contracts::traits::ResOrigin;
use cue_contracts::verbs::ResKind;
use cue_core::solver::Tracks;
use cue_doc::library::Library;
use cue_res::db::{NewResource, ResDb};

/// Why a job made nothing.
#[derive(Debug, thiserror::Error)]
pub enum CraftError {
    /// The spec asks for something the tool cannot make.
    #[error("{0}")]
    Spec(String),
    /// A file could not be written or registered.
    #[error("{0}")]
    Io(String),
    /// A script failed, broke a sandbox rule or ran out of time.
    #[error("{0}")]
    Script(String),
}

/// Where a job's outputs go.
pub struct CraftCtx<'a> {
    /// Resources are written as `<res_root>/<folder>/<slug>.<ext>`.
    pub res_root: PathBuf,
    /// New curves are saved as `<curves_dir>/<name>.toml`.
    pub curves_dir: PathBuf,
    /// The curves a fit is matched against.
    pub library: &'a Library,
    /// The indexed clip's tracks, for `fit-curve` from a track.
    pub tracks: Option<&'a dyn Tracks>,
    /// The resource database and the space key outputs are registered under.
    pub db: Option<(&'a ResDb, &'a str)>,
}

impl std::fmt::Debug for CraftCtx<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CraftCtx")
            .field("res_root", &self.res_root)
            .field("curves_dir", &self.curves_dir)
            .field("tracks", &self.tracks.is_some())
            .field("db", &self.db.map(|d| d.1))
            .finish_non_exhaustive()
    }
}

fn png(img: &image::GrayImage) -> Result<Vec<u8>, CraftError> {
    let mut b = std::io::Cursor::new(Vec::new());
    img.write_to(&mut b, image::ImageFormat::Png).map_err(|e| CraftError::Io(e.to_string()))?;
    Ok(b.into_inner())
}

fn kind_of(folder: &str) -> ResKind {
    match folder {
        "luts" => ResKind::Lut,
        "textures" => ResKind::Texture,
        _ => ResKind::Illustration,
    }
}

impl CraftCtx<'_> {
    /// Write one output and register it.
    fn put(&self, folder: &str, slug: &str, ext: &str, bytes: &[u8], line: &str, tool: &str) -> Result<CraftOutput, CraftError> {
        let dir = self.res_root.join(folder);
        std::fs::create_dir_all(&dir).map_err(|e| CraftError::Io(format!("{}: {e}", dir.display())))?;
        let path = dir.join(format!("{slug}.{ext}"));
        std::fs::write(&path, bytes).map_err(|e| CraftError::Io(format!("{}: {e}", path.display())))?;
        let mut reference = format!("@res:{folder}/{slug}");
        if let Some((db, key)) = self.db {
            let r = db
                .put_record(&NewResource {
                    key,
                    kind: kind_of(folder),
                    slug: &format!("{folder}/{slug}"),
                    path: &path,
                    line,
                    tags: &["craft".to_owned(), tool.to_owned()],
                    origin: ResOrigin::Generated,
                    license: "generated",
                })
                .map_err(|e| CraftError::Io(e.to_string()))?;
            reference = r.as_str().to_owned();
        }
        Ok(CraftOutput { reference, path: path.display().to_string(), hash: ContentHash::of(bytes).as_str().to_owned() })
    }

    fn svg(&self, slug: &str, svg: &str, line: &str, tool: &str) -> Result<CraftOutput, CraftError> {
        // what the engine will import is checked before it is filed
        cue_core::kit::parse_svg(svg).map_err(|e| CraftError::Spec(format!("{slug}: {e}")))?;
        self.put("illustrations", slug, "svg", svg.as_bytes(), line, tool)
    }
}

fn spec(e: impl Into<String>) -> CraftError {
    CraftError::Spec(e.into())
}

/// Run one job.
///
/// # Errors
/// See [`CraftError`].
pub fn run(job: &CraftJob, cx: &CraftCtx<'_>) -> Result<CraftResult, CraftError> {
    let name = job.name().as_str();
    let mut outputs = Vec::new();
    let mut notes = Vec::new();
    let mut fitted = None;
    match job {
        CraftJob::Stroke(s) => {
            let line = format!("hand-drawn {:?} accent", s.kind).to_lowercase();
            outputs.push(cx.svg(name, &geom::stroke(s), &line, "stroke")?);
        }
        CraftJob::Arrow(s) => {
            outputs.push(cx.svg(name, &geom::arrow(s), "hand-drawn arrow", "arrow")?);
        }
        CraftJob::Bracket(s) => {
            let line = format!("hand-drawn {:?} bracket", s.kind).to_lowercase();
            outputs.push(cx.svg(name, &geom::bracket(s), &line, "bracket")?);
        }
        CraftJob::Diagram(s) => {
            if s.nodes.is_empty() {
                return Err(spec("a diagram has ≥ 1 node"));
            }
            for e in &s.edges {
                if !s.nodes.iter().any(|n| n.id == e.from) || !s.nodes.iter().any(|n| n.id == e.to) {
                    return Err(spec(format!("edge {} → {} names a missing node", e.from.as_str(), e.to.as_str())));
                }
            }
            let (nodes, edges) = geom::diagram(s);
            outputs.push(cx.svg(&format!("{name}-nodes"), &nodes, "diagram nodes", "diagram")?);
            if !s.edges.is_empty() {
                outputs.push(cx.svg(&format!("{name}-edges"), &edges, "diagram edges", "diagram")?);
            }
        }
        CraftJob::Chart(s) => {
            for (layer, svg) in geom::chart(s).map_err(spec)? {
                let line = format!("{:?} chart {layer}", s.kind).to_lowercase();
                outputs.push(cx.svg(&format!("{name}-{layer}"), &svg, &line, "chart")?);
            }
        }
        CraftJob::Lut(s) => {
            let cube = lab::lut(s).to_cube(name);
            outputs.push(cx.put("luts", name, "cube", cube.as_bytes(), "graded colour LUT", "lut")?);
        }
        CraftJob::TornMask(s) => {
            outputs.push(cx.put("textures", name, "png", &png(&lab::torn(s))?, "torn paper mask", "torn-mask")?);
        }
        CraftJob::Gobo(s) => {
            let line = format!("{:?} gobo light pattern", s.pattern).to_lowercase();
            outputs.push(cx.put("textures", name, "png", &png(&lab::gobo(s))?, &line, "gobo")?);
        }
        CraftJob::Texture(s) => {
            let line = format!("tileable {:?} texture", s.kind).to_lowercase();
            outputs.push(cx.put("textures", name, "png", &png(&lab::texture(s))?, &line, "texture")?);
        }
        CraftJob::FitCurve(s) => {
            let raw = match &s.source {
                CurveSource::Samples { samples } => samples.clone(),
                CurveSource::Track { anchor, from_s, to_s } => {
                    let t = cx.tracks.ok_or_else(|| spec("fit-curve from a track needs an indexed clip"))?;
                    curve::track_samples(t, anchor.as_str(), *from_s, *to_s).map_err(spec)?
                }
            };
            let norm = curve::normalise(&raw).map_err(spec)?;
            let (a, new) = curve::answer(cx.library, name, &norm, s.tolerance.clamp(0.0, 0.5));
            if let Some(c) = new {
                notes.push(format!("no library curve within {:.3}; fitted {} segment(s), rms {:.4}", s.tolerance, c.segments.len(), a.error));
                if s.save {
                    if cx.library.curves.contains_key(name) {
                        return Err(spec(format!("a library curve is already named {name}")));
                    }
                    let file = cx.curves_dir.join(format!("{name}.toml"));
                    c.validate(&file).map_err(|e| spec(e.reason))?;
                    let body = curve::toml(&c);
                    std::fs::create_dir_all(&cx.curves_dir).map_err(|e| CraftError::Io(e.to_string()))?;
                    std::fs::write(&file, &body).map_err(|e| CraftError::Io(format!("{}: {e}", file.display())))?;
                    outputs.push(CraftOutput {
                        reference: format!("curve:{name}"),
                        path: file.display().to_string(),
                        hash: ContentHash::of(body.as_bytes()).as_str().to_owned(),
                    });
                }
            } else {
                notes.push(format!("matches the library curve {} (rms {:.4})", a.name, a.error));
            }
            fitted = Some(a);
        }
        CraftJob::Script(s) => {
            let work = cx.res_root.join(".craft").join(name);
            if work.exists() {
                std::fs::remove_dir_all(&work).map_err(|e| CraftError::Io(e.to_string()))?;
            }
            let r = script::run(&s.source, &work, s.timeout_s, u64::from(s.seed)).map_err(CraftError::Script)?;
            if !r.log.is_empty() {
                notes.push(r.log.clone());
            }
            if r.files.is_empty() {
                return Err(CraftError::Script("the script wrote no .svg, .png or .cube into CUE_OUT".into()));
            }
            for f in &r.files {
                outputs.push(script_output(cx, name, f)?);
            }
            let _ = std::fs::remove_dir_all(&work);
        }
    }
    Ok(CraftResult { outputs, notes, curve: fitted })
}

/// File one script output under its kind's folder, after checking the engine can read it.
fn script_output(cx: &CraftCtx<'_>, name: &str, f: &Path) -> Result<CraftOutput, CraftError> {
    let stem = f.file_stem().and_then(|s| s.to_str()).map(cue_res::db::slugify).unwrap_or_default();
    let slug = if stem.is_empty() || stem == name { name.to_owned() } else { format!("{name}-{stem}") };
    let bytes = std::fs::read(f).map_err(|e| CraftError::Io(e.to_string()))?;
    let bad = |e: String| CraftError::Script(format!("{}: {e}", f.display()));
    match f.extension().and_then(|x| x.to_str()) {
        Some("svg") => {
            let s = String::from_utf8(bytes).map_err(|e| bad(e.to_string()))?;
            cx.svg(&slug, &s, "scripted illustration", "script")
        }
        Some("cube") => {
            let s = String::from_utf8(bytes).map_err(|e| bad(e.to_string()))?;
            cue_core::lut::parse_cube(&s).map_err(bad)?;
            cx.put("luts", &slug, "cube", s.as_bytes(), "scripted LUT", "script")
        }
        _ => {
            image::load_from_memory(&bytes).map_err(|e| bad(e.to_string()))?;
            cx.put("textures", &slug, "png", &bytes, "scripted texture", "script")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jobs_file_their_outputs() {
        let d = tempfile::tempdir().unwrap_or_else(|e| panic!("{e}"));
        let lib = Library::default();
        let cx = CraftCtx {
            res_root: d.path().join("res"),
            curves_dir: d.path().join("curves"),
            library: &lib,
            tracks: None,
            db: None,
        };
        let job = |j: &str| -> CraftJob { serde_json::from_str(j).unwrap_or_else(|e| panic!("{e}: {j}")) };
        let r = run(&job(r#"{"tool":"chart","name":"rev","kind":"line","series":[[1,3,2,5]],"smooth":true}"#), &cx)
            .unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(r.outputs.iter().map(|o| o.reference.as_str()).collect::<Vec<_>>(), ["@res:illustrations/rev-grid", "@res:illustrations/rev-s1"]);
        let r = run(&job(r#"{"tool":"gobo","name":"blinds","pattern":"blinds","size":[64,64]}"#), &cx)
            .unwrap_or_else(|e| panic!("{e}"));
        assert!(Path::new(&r.outputs[0].path).exists());
        let r = run(&job(r#"{"tool":"fit-curve","name":"ease-probe","source":{"from":"samples","samples":[[0,0],[0.25,0.6],[0.5,0.9],[0.75,0.98],[1,1]]}}"#), &cx)
            .unwrap_or_else(|e| panic!("{e}"));
        assert!(r.curve.as_ref().is_some_and(|c| c.new));
        let saved = std::fs::read_to_string(d.path().join("curves/ease-probe.toml")).unwrap_or_else(|e| panic!("{e}"));
        let v: toml::Value = toml::from_str(&saved).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(v.get("curve").and_then(|c| c.get("name")).and_then(toml::Value::as_str), Some("ease-probe"));
    }
}
