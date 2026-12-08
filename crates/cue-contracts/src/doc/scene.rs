//! `scene.kdl`, the CueDoc (01 §2): one document, one truth (00 invariant 1).

use std::collections::{BTreeMap, BTreeSet};

use kdl::KdlValue;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::codes::{Code, Diagnostic, Diagnostics};
use crate::doc::node::{IdMode, Node, NodeBody, parse_node};
use crate::doc::values::CanvasSize;
use crate::ids::{BeatId, MediaRef, Name};
use crate::kdlx::{Cx, NodeReader, children, scan_hex, show, unknown_child};
use crate::time::{Dur, Fps, Ticks, parse_timecode};

/// The document format version this crate reads.
pub const SCENE_VERSION: u32 = 1;

/// The template a scene was built in (`arthur@3`), or a raw space.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TemplatePin {
    Template { id: Name, version: u32 },
    Raw,
}

impl TemplatePin {
    pub fn parse(s: &str) -> Result<TemplatePin, &'static str> {
        if s == "@raw" || s == "raw" {
            return Ok(TemplatePin::Raw);
        }
        let s = s.strip_prefix("@template:").unwrap_or(s);
        let (id, v) = s.split_once('@').ok_or("template is <id>@<version> (arthur@3) or @raw")?;
        let id = Name::parse(id).map_err(|_| "template id is kebab-case")?;
        let version: u32 = v.parse().map_err(|_| "template version is an integer")?;
        if version == 0 {
            return Err("template versions start at 1");
        }
        Ok(TemplatePin::Template { id, version })
    }
}

/// `cue version=1 canvas="1080x1920" fps=30 template="arthur@3"`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct SceneHeader {
    pub version: u32,
    pub canvas: CanvasSize,
    pub fps: Fps,
    pub template: TemplatePin,
}

/// A media span from the index.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Source {
    /// Source name (`clip_a`), referenced by mattes as `clip_a.person`.
    pub name: String,
    pub media: MediaRef,
    #[serde(rename = "in")]
    pub in_: Ticks,
    pub out: Ticks,
}

/// The word-grid cut, compiled from the index (02 §3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum CutGrid {
    Words,
    Shots,
}

/// Cut pacing (04 §2 `[cut]`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum Pacing {
    Snappy,
    Natural,
    Storytelling,
}

impl Pacing {
    pub const ALL: [(&'static str, Pacing); 3] =
        [("snappy", Pacing::Snappy), ("natural", Pacing::Natural), ("storytelling", Pacing::Storytelling)];
}

/// `cut grid="words" pacing="snappy"`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Cut {
    pub grid: CutGrid,
    pub pacing: Pacing,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub padding: Option<Dur>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub keep: Vec<BeatId>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub drop: Vec<BeatId>,
}

/// `timeline { source …; cut … }`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Timeline {
    pub sources: Vec<Source>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub cut: Option<Cut>,
}

/// One beat group.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Beat {
    pub id: BeatId,
    /// The storyboard archetype (`raw` for untouched beats).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub archetype: Option<Name>,
    /// The words the beat's visual cites.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub cites: Option<String>,
    pub nodes: Vec<Node>,
}

/// A whole, schema-valid scene document.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct SceneDoc {
    pub header: SceneHeader,
    pub timeline: Timeline,
    pub beats: Vec<Beat>,
    /// Nodes outside beat blocks (transitions, audio lanes, parts written at the top level).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub floating: Vec<Node>,
}

impl SceneDoc {
    /// Every node, depth first.
    pub fn nodes(&self) -> impl Iterator<Item = &Node> {
        fn walk<'a>(n: &'a Node, out: &mut Vec<&'a Node>) {
            out.push(n);
            for c in &n.children {
                walk(c, out);
            }
        }
        let mut out = Vec::new();
        for b in &self.beats {
            for n in &b.nodes {
                walk(n, &mut out);
            }
        }
        for n in &self.floating {
            walk(n, &mut out);
        }
        out.into_iter()
    }

    #[must_use]
    pub fn beat(&self, id: &BeatId) -> Option<&Beat> {
        self.beats.iter().find(|b| &b.id == id)
    }
}

/// The result of reading a document: the typed document when there are no errors, plus every
/// diagnostic (warnings included).
#[derive(Debug, Clone)]
pub struct Parsed<T> {
    pub doc: Option<T>,
    pub diagnostics: Diagnostics,
}

impl<T> Parsed<T> {
    #[must_use]
    pub fn ok(&self) -> bool {
        self.doc.is_some() && !self.diagnostics.has_errors()
    }
}

const TOP_LEVEL: &[&str] = &["cue", "timeline", "beat", "transition", "audio", "part", "fx"];

/// Parse and schema-validate a `scene.kdl`.
#[must_use]
pub fn parse_scene(src: &str) -> Parsed<SceneDoc> {
    let mut cx = Cx::new(src);
    let doc = cx.parse_doc();
    let Some(doc) = doc else {
        return Parsed { doc: None, diagnostics: cx.diags };
    };
    scan_hex(&mut cx, &doc);

    let nodes = doc.nodes();
    // ── header ────────────────────────────────────────────────────────────────────────────
    let header = match nodes.first() {
        Some(h) if h.name().value() == "cue" => read_header(&mut cx, h),
        _ => {
            cx.emit(Diagnostic::new(Code::Header, "the first node is the `cue` header").pos(Some((1, 1))));
            None
        }
    };
    if let Some(h) = &header {
        cx.fps = h.fps;
    }

    let mut timeline: Option<Timeline> = None;
    let mut beats: Vec<Beat> = Vec::new();
    let mut floating: Vec<Node> = Vec::new();
    for n in
        nodes.iter().skip(usize::from(header.is_some() || nodes.first().is_some_and(|h| h.name().value() == "cue")))
    {
        match n.name().value() {
            "cue" => {
                let pos = cx.node_pos(n);
                cx.emit(Diagnostic::new(Code::Header, "a second `cue` header").pos(Some(pos)));
            }
            "timeline" => {
                if timeline.is_some() {
                    let pos = cx.node_pos(n);
                    cx.emit(Diagnostic::new(Code::DuplicateId, "a second `timeline`").at("timeline").pos(Some(pos)));
                } else {
                    timeline = read_timeline(&mut cx, n);
                }
            }
            "beat" => {
                if let Some(b) = read_beat(&mut cx, n) {
                    beats.push(b);
                }
            }
            "transition" | "audio" | "part" | "fx" => {
                if let Some(node) = parse_node(&mut cx, n, None, IdMode::Scene, None) {
                    floating.push(node);
                }
            }
            "source" | "cut" => {
                let pos = cx.node_pos(n);
                cx.emit(
                    Diagnostic::new(
                        Code::UnknownNode,
                        format!("`{}` belongs inside `timeline {{ … }}`", n.name().value()),
                    )
                    .pos(Some(pos))
                    .hint("move it into the timeline block"),
                );
            }
            other => {
                if crate::doc::node::NodeKind::parse(other).is_some() {
                    let pos = cx.node_pos(n);
                    cx.emit(
                        Diagnostic::new(Code::BeatId, format!("`{other}` nodes live inside a `beat` block"))
                            .pos(Some(pos))
                            .hint("wrap the node in beat \"bNN\" { … }"),
                    );
                } else {
                    unknown_child(&mut cx, "", n, TOP_LEVEL);
                }
            }
        }
    }
    if timeline.is_none() {
        cx.emit(Diagnostic::new(Code::MissingField, "a scene has one `timeline { … }` block").at("timeline"));
    }

    // ── cross-node rules ──────────────────────────────────────────────────────────────────
    let mut beat_ids = BTreeSet::new();
    for b in &beats {
        if !beat_ids.insert(b.id.clone()) {
            cx.emit(Diagnostic::new(Code::DuplicateId, format!("beat `{}` declared twice", b.id)).at(b.id.to_string()));
        }
    }
    let mut seen: BTreeMap<String, u32> = BTreeMap::new();
    let mut check_ids = |cx: &mut Cx<'_>, n: &Node| {
        if let Some(prev) = seen.insert(n.id.to_string(), n.line) {
            cx.emit(
                Diagnostic::new(Code::DuplicateId, format!("`{}` is also used on line {prev}", n.id))
                    .at(n.id.to_string())
                    .pos(Some((n.line, 1))),
            );
        }
    };
    for b in &beats {
        let mut cams = 0;
        for n in &b.nodes {
            walk(n, &mut |n| check_ids(&mut cx, n));
            if matches!(n.body, NodeBody::Camera(_)) {
                cams += 1;
                if cams > 1 {
                    cx.emit(
                        Diagnostic::new(Code::CameraDuplicate, format!("beat `{}` has a second camera", b.id))
                            .at(n.id.to_string())
                            .pos(Some((n.line, 1))),
                    );
                }
            }
        }
    }
    for n in &floating {
        walk(n, &mut |n| check_ids(&mut cx, n));
        if !beat_ids.contains(&n.id.beat()) {
            cx.emit(
                Diagnostic::new(Code::BeatId, format!("`{}` names beat `{}` which has no block", n.id, n.id.beat()))
                    .at(n.id.to_string())
                    .pos(Some((n.line, 1))),
            );
        }
        if let NodeBody::Transition(t) = &n.body {
            for b in [&t.from, &t.to] {
                if !beat_ids.contains(b) {
                    cx.emit(
                        Diagnostic::new(Code::BeatId, format!("transition `{}` references missing beat `{b}`", n.id))
                            .at(n.id.to_string())
                            .pos(Some((n.line, 1))),
                    );
                }
            }
        }
    }

    let ok = !cx.diags.has_errors();
    let doc = match (ok, header, timeline) {
        (true, Some(header), Some(timeline)) => Some(SceneDoc { header, timeline, beats, floating }),
        _ => None,
    };
    Parsed { doc, diagnostics: cx.diags }
}

fn walk(n: &Node, f: &mut dyn FnMut(&Node)) {
    f(n);
    for c in &n.children {
        walk(c, f);
    }
}

fn read_header(cx: &mut Cx<'_>, n: &kdl::KdlNode) -> Option<SceneHeader> {
    let mut r = NodeReader::new(n, "cue");
    let pos = cx.node_pos(n);
    let fail = |cx: &mut Cx<'_>, msg: String, path: &str| {
        cx.emit(Diagnostic::new(Code::Header, msg).at("cue").path(path).pos(Some(pos)));
    };
    let version = match r.raw("version") {
        Some(KdlValue::Integer(v)) if u32::try_from(*v).ok() == Some(SCENE_VERSION) => Some(SCENE_VERSION),
        Some(other) => {
            fail(cx, format!("version is {SCENE_VERSION}, got {}", show(other)), "version");
            None
        }
        None => {
            fail(cx, "the header needs version=1".into(), "version");
            None
        }
    };
    let canvas = match r.raw("canvas") {
        Some(KdlValue::String(s)) => match CanvasSize::parse(s) {
            Ok(c) => Some(c),
            Err(e) => {
                fail(cx, e.into(), "canvas");
                None
            }
        },
        _ => {
            fail(cx, "the header needs canvas=\"WxH\"".into(), "canvas");
            None
        }
    };
    let fps = match r.raw("fps") {
        Some(KdlValue::Integer(i)) => Fps::from_f64(*i as f64),
        Some(KdlValue::Float(f)) => Fps::from_f64(*f),
        Some(KdlValue::String(s)) => Fps::parse(s),
        _ => None,
    };
    if fps.is_none() {
        fail(cx, "fps is one of 23.976 24 25 29.97 30 48 50 59.94 60 120".into(), "fps");
    }
    let template = match r.raw("template") {
        Some(KdlValue::String(s)) => match TemplatePin::parse(s) {
            Ok(t) => Some(t),
            Err(e) => {
                fail(cx, e.into(), "template");
                None
            }
        },
        _ => {
            fail(cx, "the header needs template=\"<id>@<version>\" or \"@raw\"".into(), "template");
            None
        }
    };
    r.finish(cx, &["version", "canvas", "fps", "template"]);
    if !children(n).is_empty() {
        fail(cx, "the header takes no children".into(), "");
    }
    Some(SceneHeader { version: version?, canvas: canvas?, fps: fps?, template: template? })
}

fn read_timeline(cx: &mut Cx<'_>, n: &kdl::KdlNode) -> Option<Timeline> {
    let r = NodeReader::new(n, "timeline");
    r.finish(cx, &[]);
    let mut sources = Vec::new();
    let mut cut = None;
    let mut names = BTreeSet::new();
    let mut ok = true;
    for c in children(n) {
        match c.name().value() {
            "source" => {
                let mut r = NodeReader::new(c, "source");
                let name = r.arg_str(cx, "name");
                if let Some(nm) = &name {
                    r.at = nm.clone();
                    if nm.is_empty()
                        || !nm.chars().all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_')
                    {
                        let pos = cx.node_pos(c);
                        cx.emit(
                            Diagnostic::new(Code::BadValue, format!("source name {nm:?} is [a-z0-9_]+"))
                                .at(nm.clone())
                                .pos(Some(pos)),
                        );
                        ok = false;
                    }
                    if !names.insert(nm.clone()) {
                        let pos = cx.node_pos(c);
                        cx.emit(
                            Diagnostic::new(Code::DuplicateId, format!("source `{nm}` declared twice"))
                                .at(nm.clone())
                                .pos(Some(pos)),
                        );
                        ok = false;
                    }
                }
                for k in ["media", "in", "out"] {
                    if !r.has(k) {
                        r.missing(cx, k, Code::MissingField);
                        ok = false;
                    }
                }
                let media = r.parsed(cx, "media", Code::BadValue, MediaRef::parse);
                let in_ = r.parsed(cx, "in", Code::TimeExpr, parse_timecode);
                let out = r.parsed(cx, "out", Code::TimeExpr, parse_timecode);
                r.finish(cx, &["media", "in", "out"]);
                if let (Some(i), Some(o)) = (in_, out)
                    && o <= i
                {
                    let pos = cx.node_pos(c);
                    cx.emit(
                        Diagnostic::new(Code::BadValue, "source out must be after in")
                            .at(r.at.clone())
                            .path("out")
                            .pos(Some(pos)),
                    );
                    ok = false;
                }
                match (name, media, in_, out) {
                    (Some(name), Some(media), Some(in_), Some(out)) => sources.push(Source { name, media, in_, out }),
                    _ => ok = false,
                }
            }
            "cut" => {
                let mut r = NodeReader::new(c, "cut");
                let grid = if r.has("grid") {
                    r.one_of(cx, "grid", &[("words", CutGrid::Words), ("shots", CutGrid::Shots)])
                } else {
                    Some(CutGrid::Words)
                };
                let pacing = if r.has("pacing") { r.one_of(cx, "pacing", &Pacing::ALL) } else { Some(Pacing::Snappy) };
                let padding = if r.has("padding") { r.parsed(cx, "padding", Code::TimeExpr, Dur::parse) } else { None };
                let list = |cx: &mut Cx<'_>, r: &mut NodeReader<'_>, k: &str| -> Vec<BeatId> {
                    if !r.has(k) {
                        return Vec::new();
                    }
                    r.str(cx, k)
                        .map(|s| s.split_whitespace().filter_map(|b| BeatId::parse(b).ok()).collect())
                        .unwrap_or_default()
                };
                let keep = list(cx, &mut r, "keep");
                let drop = list(cx, &mut r, "drop");
                r.finish(cx, &["grid", "pacing", "padding", "keep", "drop"]);
                match (grid, pacing) {
                    (Some(grid), Some(pacing)) => cut = Some(Cut { grid, pacing, padding, keep, drop }),
                    _ => ok = false,
                }
            }
            _ => {
                unknown_child(cx, "timeline", c, &["source", "cut"]);
                ok = false;
            }
        }
    }
    if sources.is_empty() && ok {
        cx.emit(Diagnostic::new(Code::MissingField, "a timeline has at least one source").at("timeline"));
        return None;
    }
    ok.then_some(Timeline { sources, cut })
}

fn read_beat(cx: &mut Cx<'_>, n: &kdl::KdlNode) -> Option<Beat> {
    let mut r = NodeReader::new(n, "beat");
    let raw = r.arg_str(cx, "beat id")?;
    r.at = raw.clone();
    let pos = cx.node_pos(n);
    let id = match BeatId::parse(&raw) {
        Ok(id) => Some(id),
        Err(e) => {
            cx.emit(Diagnostic::new(Code::BeatId, e.to_string()).at(raw.clone()).pos(Some(pos)));
            None
        }
    };
    if r.has("span") {
        // `span` names the index beat(s) this group covers: "b07" or "b07..b08"
        if let Some(s) = r.str(cx, "span") {
            let ok = match s.split_once("..") {
                Some((a, b)) => BeatId::parse(a).is_ok() && BeatId::parse(b).is_ok(),
                None => BeatId::parse(&s).is_ok(),
            };
            if !ok {
                cx.emit(
                    Diagnostic::new(Code::BeatId, format!("span {s:?} is a beat id or bNN..bMM"))
                        .at(raw.clone())
                        .path("span")
                        .pos(Some(pos)),
                );
            }
        }
    }
    let archetype = if r.has("archetype") { r.parsed(cx, "archetype", Code::BadValue, Name::parse) } else { None };
    let cites = if r.has("cites") { r.str(cx, "cites") } else { None };
    r.finish(cx, &["span", "archetype", "cites"]);
    let id = id?;
    let mut nodes = Vec::new();
    for c in children(n) {
        if c.name().value() == "beat" {
            let p = cx.node_pos(c);
            cx.emit(Diagnostic::new(Code::UnknownNode, "beats do not nest").at(raw.clone()).pos(Some(p)));
            continue;
        }
        if let Some(node) = parse_node(cx, c, Some(&id), IdMode::Scene, None) {
            nodes.push(node);
        }
    }
    Some(Beat { id, archetype, cites, nodes })
}
