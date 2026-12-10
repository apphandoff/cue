//! Templates (04 §1–3): a folder with one `style.cue` (TOML header + markdown body), its
//! curated `resources/`, critic-only `refs/` and optional `components/`. `@raw` is the library's
//! `raw.style.cue`: no judgment, every library component, every curve.

use std::path::{Path, PathBuf};

use cue_contracts::cfg::style::{StyleCue, parse_style};
use cue_contracts::doc::component::ComponentDoc;
use cue_contracts::ids::TemplateRef;
use cue_doc::resolve::Registry;

use crate::HarnessError;

/// A resolved template.
#[derive(Debug, Clone)]
pub struct Template {
    /// `None` for `@raw`.
    pub dir: Option<PathBuf>,
    pub src: String,
    pub style: StyleCue,
}

impl Template {
    #[must_use]
    pub fn is_raw(&self) -> bool {
        self.dir.is_none()
    }
}

/// Where templates and the library live.
#[derive(Debug, Clone)]
pub struct Templates {
    /// Searched in order for `<root>/<id>/style.cue`.
    pub roots: Vec<PathBuf>,
    pub library: PathBuf,
}

fn lines(d: &cue_contracts::codes::Diagnostics) -> String {
    d.errors()
        .map(|x| match x.line {
            Some(l) => format!("line {l}: {} ({})", x.message, x.code.as_str()),
            None => format!("{} ({})", x.message, x.code.as_str()),
        })
        .collect::<Vec<_>>()
        .join("; ")
}

/// Parse and lint a `style.cue` source; errors carry line numbers (04 §3 step 1).
pub fn load_style(src: &str, what: &str) -> Result<StyleCue, HarnessError> {
    let p = parse_style(src);
    match p.doc {
        Some(s) if !p.diagnostics.has_errors() => Ok(s),
        _ => Err(HarnessError::Template(format!("{what}: {}", lines(&p.diagnostics)))),
    }
}

impl Templates {
    /// Resolve `@template:<id>[@<version>]` or `@raw`.
    pub fn resolve(&self, t: &TemplateRef) -> Result<Template, HarnessError> {
        let s = t.as_str();
        if s == "@raw" {
            let p = self.library.join("raw.style.cue");
            let src =
                std::fs::read_to_string(&p).map_err(|e| HarnessError::Storage(format!("{}: {e}", p.display())))?;
            let style = load_style(&src, "library/raw.style.cue")?;
            return Ok(Template { dir: None, src, style });
        }
        let body = s.trim_start_matches("@template:");
        let (id, want) = match body.split_once('@') {
            Some((i, v)) => (i, v.parse::<u32>().ok()),
            None => (body, None),
        };
        for root in &self.roots {
            let dir = root.join(id);
            let p = dir.join("style.cue");
            if let Ok(src) = std::fs::read_to_string(&p) {
                let style = load_style(&src, &format!("{id}/style.cue"))?;
                if let Some(v) = want
                    && style.header.template.version != v
                {
                    return Err(HarnessError::Template(format!(
                        "{id} is at version {}, not {v}",
                        style.header.template.version
                    )));
                }
                return Ok(Template { dir: Some(dir), src, style });
            }
        }
        Err(HarnessError::NotFound(format!(
            "template {id} (looked in {})",
            self.roots.iter().map(|r| r.display().to_string()).collect::<Vec<_>>().join(", ")
        )))
    }

    /// The component registry of a space: the craft kit, the library's components and effects
    /// (07 §1 `library/effects/`), the template's own, then the space's canvas-made ones.
    pub fn registry(&self, tpl: &Template, space_root: Option<&Path>) -> Result<Registry, HarnessError> {
        let mut reg = Registry::with_kit();
        let mut dirs = vec![self.library.join("components"), self.library.join("effects")];
        if let Some(d) = &tpl.dir {
            dirs.push(d.join("components"));
            dirs.push(d.join("effects"));
        }
        if let Some(s) = space_root {
            dirs.push(s.join("components"));
        }
        for d in dirs {
            let Ok(rd) = std::fs::read_dir(&d) else { continue };
            let mut files: Vec<PathBuf> = rd
                .filter_map(Result::ok)
                .map(|e| e.path())
                .map(|p| if p.is_dir() { p.join("manifest.kdl") } else { p })
                .filter(|p| p.is_file())
                .filter(|p| p.extension().is_some_and(|x| x == "kdl"))
                .collect();
            files.sort();
            for f in files {
                let src =
                    std::fs::read_to_string(&f).map_err(|e| HarnessError::Storage(format!("{}: {e}", f.display())))?;
                let id =
                    reg.add(&src).map_err(|d| HarnessError::Template(format!("{}: {}", f.display(), lines(&d))))?;
                if f.ends_with("manifest.kdl") {
                    reg.web_dirs.insert(id.to_string(), f.parent().unwrap_or(&d).to_owned());
                }
            }
        }
        Ok(reg)
    }
}

/// Components visible to `place` in a space (04 §3 step 5): every registered one in a raw
/// space; the header's `[components] enable` plus the space's own saved ones otherwise.
#[must_use]
pub fn enabled(tpl: &Template, reg: &Registry, space_enabled: &[String]) -> Vec<String> {
    let all: Vec<String> = reg.components.keys().cloned().collect();
    if tpl.is_raw() {
        return all;
    }
    let mut v: Vec<String> = tpl
        .style
        .header
        .components
        .enable
        .iter()
        .map(ToString::to_string)
        .chain(space_enabled.iter().cloned())
        .filter(|c| reg.components.contains_key(c))
        .collect();
    v.sort();
    v.dedup();
    v
}

/// A component's one line for the model: what it takes and what it can turn.
#[must_use]
pub fn component_line(c: &ComponentDoc) -> String {
    let slots: Vec<String> =
        c.slots.iter().map(|s| if s.optional { format!("{}?", s.name) } else { s.name.to_string() }).collect();
    let dials: Vec<String> = c.dials.iter().map(|d| d.name.to_string()).collect();
    let mut line = format!("slots: {}", if slots.is_empty() { "none".into() } else { slots.join(", ") });
    if !dials.is_empty() {
        line.push_str(&format!("; dials: {}", dials.join(", ")));
    }
    if let Some(f) = &c.from {
        line.push_str(&format!("; from {f}"));
    }
    line
}
