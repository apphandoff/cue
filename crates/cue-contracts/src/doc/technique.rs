//! `technique` result specs (08 §10 T4): what a tutorial teaches, stripped of the host app.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::codes::{Code, Diagnostic};
use crate::doc::scene::Parsed;
use crate::ids::Name;
use crate::kdlx::{Cx, NodeReader, children, scan_hex, unknown_child};
use crate::time::parse_timecode;

/// The catalog-match verdict (08 §10 T5).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum Verdict {
    Native,
    Composable,
    Hack,
    OutOfScope,
}

/// Where in which tutorial the technique was taught: `tut_8f1a@03:12-05:40`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct TechniqueSource {
    pub tutorial: String,
    pub from: String,
    pub to: String,
}

impl TechniqueSource {
    pub fn parse(s: &str) -> Result<TechniqueSource, &'static str> {
        let (tutorial, span) = s.split_once('@').ok_or("source is <tutorial id>@MM:SS-MM:SS")?;
        if tutorial.is_empty() || !tutorial.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
            return Err("the tutorial id is [A-Za-z0-9_-]+");
        }
        let (a, b) = span.split_once('-').ok_or("the span is MM:SS-MM:SS")?;
        let ta = parse_timecode(a).map_err(|_| "span start is MM:SS")?;
        let tb = parse_timecode(b).map_err(|_| "span end is MM:SS")?;
        if tb <= ta {
            return Err("the span ends after it starts");
        }
        Ok(TechniqueSource { tutorial: tutorial.to_owned(), from: a.to_owned(), to: b.to_owned() })
    }
}

/// One result spec.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Technique {
    pub id: Name,
    pub source: TechniqueSource,
    /// What the viewer sees.
    pub sees: String,
    /// How it moves, in measured terms.
    pub motion: String,
    /// The host-app recipe: recorded, never followed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub taught: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub verdict: Option<Verdict>,
}

/// A technique file holds one or more result specs.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct TechniqueDoc {
    pub techniques: Vec<Technique>,
}

/// Parse and validate a technique file.
#[must_use]
pub fn parse_technique(src: &str) -> Parsed<TechniqueDoc> {
    let mut cx = Cx::new(src);
    let Some(doc) = cx.parse_doc() else {
        return Parsed { doc: None, diagnostics: cx.diags };
    };
    scan_hex(&mut cx, &doc);
    let mut techniques = Vec::new();
    for n in doc.nodes() {
        if n.name().value() != "technique" {
            unknown_child(&mut cx, "", n, &["technique"]);
            continue;
        }
        let pos = cx.node_pos(n);
        let mut r = NodeReader::new(n, "technique");
        let id = r.arg_str(&mut cx, "id").and_then(|s| Name::parse(&s).ok());
        if let Some(i) = &id {
            r.at = i.to_string();
        }
        let at = r.at.clone();
        if !r.has("source") {
            r.missing(&mut cx, "source", Code::MissingField);
        }
        let source = r.parsed(&mut cx, "source", Code::BadValue, TechniqueSource::parse);
        let verdict = if r.has("verdict") {
            r.one_of(
                &mut cx,
                "verdict",
                &[
                    ("native", Verdict::Native),
                    ("composable", Verdict::Composable),
                    ("hack", Verdict::Hack),
                    ("out-of-scope", Verdict::OutOfScope),
                ],
            )
        } else {
            None
        };
        r.finish(&mut cx, &["source", "verdict"]);
        let (mut sees, mut motion, mut taught) = (None, None, None);
        for c in children(n) {
            let field = c.name().value();
            let mut cr = NodeReader::new(c, format!("{at}.{field}"));
            let v = cr.arg_str(&mut cx, field);
            cr.finish(&mut cx, &[]);
            match field {
                "sees" => sees = v,
                "motion" => motion = v,
                "taught" => taught = v,
                _ => unknown_child(&mut cx, &at, c, &["sees", "motion", "taught"]),
            }
        }
        for (k, v) in [("sees", &sees), ("motion", &motion)] {
            if v.as_ref().is_none_or(|s| s.trim().is_empty()) {
                cx.emit(
                    Diagnostic::new(Code::MissingField, format!("a technique states `{k}`"))
                        .at(at.clone())
                        .path(k)
                        .pos(Some(pos)),
                );
            }
        }
        if let (Some(id), Some(source), Some(sees), Some(motion)) = (id, source, sees, motion) {
            techniques.push(Technique { id, source, sees, motion, taught, verdict });
        }
    }
    if techniques.is_empty() && !cx.diags.has_errors() {
        cx.emit(Diagnostic::new(Code::MissingField, "a technique file has at least one technique"));
    }
    let doc = (!cx.diags.has_errors()).then_some(TechniqueDoc { techniques });
    Parsed { doc, diagnostics: cx.diags }
}
