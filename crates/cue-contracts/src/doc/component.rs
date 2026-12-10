//! Component files (`components/<id>.kdl`, 05 §4) and effect manifests (07 §1). Every layer
//! passes the same slop types as a scene node; canvas-made components may use coordinates.

use std::collections::BTreeSet;

use kdl::{KdlNode, KdlValue};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::codes::{Code, Diagnostic};
use crate::doc::node::{IdMode, NodeKind, parse_motion, parse_node};
use crate::doc::scene::Parsed;
use crate::doc::values::{Range, Side, Speed};
use crate::ids::{Anchor, Name};
use crate::kdlx::{Cx, NodeReader, Symbols, children, scan_hex, show, unknown_child};

/// What a slot holds.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum SlotKind {
    Text,
    Number,
    /// A data series (`graph-line`).
    Numbers,
    Media,
    Colour,
    /// `media|colour`: placeholder colour cards until media is set (07 §5).
    MediaOrColour,
    PathSet,
    PartSet {
        parts: Vec<Name>,
    },
    Node,
    List {
        of: Box<SlotKind>,
    },
}

impl SlotKind {
    pub fn parse(s: &str) -> Result<SlotKind, String> {
        let s = s.trim();
        if let Some(inner) = s.strip_prefix("list<").and_then(|r| r.strip_suffix('>')) {
            let of = SlotKind::parse(inner)?;
            if matches!(of, SlotKind::List { .. }) {
                return Err("lists do not nest".into());
            }
            return Ok(SlotKind::List { of: Box::new(of) });
        }
        Ok(match s {
            "text" => SlotKind::Text,
            "number" => SlotKind::Number,
            "numbers" => SlotKind::Numbers,
            "media" | "image" => SlotKind::Media,
            "colour" | "color" => SlotKind::Colour,
            "media|colour" | "media|color" => SlotKind::MediaOrColour,
            "path-set" => SlotKind::PathSet,
            "part-set" => SlotKind::PartSet { parts: Vec::new() },
            "node" => SlotKind::Node,
            other => {
                return Err(format!(
                    "slot kind {other:?} is text, number, numbers, media, colour, media|colour, path-set, part-set, node or list<…>"
                ));
            }
        })
    }
}

/// A declared slot.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct SlotDecl {
    pub name: String,
    pub kind: SlotKind,
    #[serde(default)]
    pub optional: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub min: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub max: Option<u32>,
    /// `per="items"`: one entry per entry of another list slot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub per: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub default: Option<String>,
}

/// What a dial accepts.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum DialKind {
    Range { range: Range },
    Token,
    Enum { values: Vec<String> },
    Curve,
}

/// A declared dial: typed, ranged, with a default (07 §2: out-of-range values clamp).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct DialDecl {
    pub name: String,
    pub kind: DialKind,
    pub default: DialDefault,
}

/// A dial's default value.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(untagged)]
pub enum DialDefault {
    Num(f64),
    Text(String),
}

/// Effect categories (07 §6).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum EffectCategory {
    Caption,
    Emphasis,
    List,
    Number,
    Media,
    Title,
}

/// A frame-locked scene mounted beside its manifest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct WebLayer {
    pub entry: String,
    pub sandwich: bool,
}

/// The `effect` block of an effect manifest.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct EffectMeta {
    pub category: EffectCategory,
    pub use_when: String,
}

/// Where a component may attach.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct AnchorDecl {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub primary: Option<Anchor>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub allow: Vec<String>,
}

/// One layer: its name, kind and source line. Layers are validated against the node schema;
/// cue-doc instantiates them with slots and dials bound.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct LayerDecl {
    pub name: String,
    pub kind: NodeKind,
    pub line: u32,
    /// Inside `repeat n=… stagger=…`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub repeat: Option<RepeatDecl>,
}

/// `repeat n=<expr> stagger=<expr> { layer … }`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct RepeatDecl {
    pub n: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub stagger: Option<String>,
}

/// Who authored the component.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum Origin {
    Library,
    Canvas,
    Learned,
}

/// A validated component file.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct ComponentDoc {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub web: Option<WebLayer>,
    pub id: Name,
    pub version: u32,
    pub origin: Origin,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub from: Option<Name>,
    /// The component's default material (a style `[materials]` entry): what an instance without
    /// its own `material=` renders through, kit-drawn pieces included (05 §4 `canvas{material}`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub material: Option<Name>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub effect: Option<EffectMeta>,
    pub slots: Vec<SlotDecl>,
    pub dials: Vec<DialDecl>,
    pub anchors: AnchorDecl,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub sides: Vec<Side>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub looks: Vec<Name>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub speed: Option<Speed>,
    pub layers: Vec<LayerDecl>,
    #[serde(default)]
    pub has_camera: bool,
}

const CHILDREN: &[&str] =
    &["effect", "slots", "dials", "anchors", "sides", "looks", "speed", "layer", "repeat", "camera", "light"];

fn read_slots(cx: &mut Cx<'_>, n: &KdlNode, out: &mut Vec<SlotDecl>) {
    for s in children(n) {
        let name = s.name().value().to_owned();
        let mut r = NodeReader::new(s, format!("slots.{name}"));
        if !r.has("kind") {
            r.missing(cx, "kind", Code::MissingField);
        }
        let kind = r.parsed(cx, "kind", Code::BadValue, SlotKind::parse);
        let kind = match (kind, r.has("parts")) {
            (Some(SlotKind::PartSet { .. }), true) => r.str(cx, "parts").map(|p| SlotKind::PartSet {
                parts: p.split(',').filter_map(|x| Name::parse(x.trim()).ok()).collect(),
            }),
            (k, _) => k,
        };
        let optional = r.bool(cx, "optional").unwrap_or(false);
        let min = r.int(cx, "min").and_then(|v| u32::try_from(v).ok());
        let max = r.int(cx, "max").and_then(|v| u32::try_from(v).ok());
        let per = if r.has("per") { r.str(cx, "per") } else { None };
        let default = match r.raw("default") {
            Some(KdlValue::String(s)) => Some(s.clone()),
            Some(KdlValue::Integer(i)) => Some(i.to_string()),
            Some(KdlValue::Float(f)) => Some(f.to_string()),
            Some(other) => Some(show(other)),
            None => None,
        };
        r.finish(cx, &["kind", "optional", "min", "max", "per", "default", "parts"]);
        if let (Some(lo), Some(hi)) = (min, max)
            && lo > hi
        {
            let pos = cx.node_pos(s);
            cx.emit(Diagnostic::new(Code::BadValue, "slot min > max").at(format!("slots.{name}")).pos(Some(pos)));
        }
        if let Some(kind) = kind {
            out.push(SlotDecl { name, kind, optional, min, max, per, default });
        }
    }
}

fn read_dials(cx: &mut Cx<'_>, n: &KdlNode, out: &mut Vec<DialDecl>) {
    for d in children(n) {
        let name = d.name().value().to_owned();
        let at = format!("dials.{name}");
        let mut r = NodeReader::new(d, at.clone());
        let pos = cx.node_pos(d);
        let kind = if r.has("range") {
            r.parsed(cx, "range", Code::BadValue, Range::parse).map(|range| DialKind::Range { range })
        } else {
            match r.str(cx, "kind").as_deref() {
                Some("token") => Some(DialKind::Token),
                Some("curve") => Some(DialKind::Curve),
                Some("enum") => {
                    let mut values = Vec::new();
                    if let Some(KdlValue::String(v)) = r.raw("values") {
                        values.push(v.clone());
                    }
                    for e in d.entries().iter().filter(|e| e.name().is_none()) {
                        if let KdlValue::String(v) = e.value() {
                            values.push(v.clone());
                        }
                    }
                    r.use_args(usize::MAX);
                    if values.len() < 2 {
                        cx.emit(
                            Diagnostic::new(Code::BadValue, "an enum dial lists ≥ 2 values")
                                .at(at.clone())
                                .pos(Some(pos)),
                        );
                        None
                    } else {
                        Some(DialKind::Enum { values })
                    }
                }
                Some(other) => {
                    cx.emit(
                        Diagnostic::new(
                            Code::BadValue,
                            format!("dial kind {other:?} is token, enum or curve (or give range=)"),
                        )
                        .at(at.clone())
                        .pos(Some(pos)),
                    );
                    None
                }
                None => {
                    cx.emit(
                        Diagnostic::new(Code::MissingField, "a dial has range=\"lo..hi\" or kind=\"token|enum|curve\"")
                            .at(at.clone())
                            .pos(Some(pos)),
                    );
                    None
                }
            }
        };
        let default = match r.raw("default") {
            Some(KdlValue::Integer(i)) => Some(DialDefault::Num(*i as f64)),
            Some(KdlValue::Float(f)) => Some(DialDefault::Num(*f)),
            Some(KdlValue::String(s)) => Some(DialDefault::Text(s.clone())),
            _ => {
                cx.emit(
                    Diagnostic::new(Code::MissingField, "a dial has a default")
                        .at(at.clone())
                        .path("default")
                        .pos(Some(pos)),
                );
                None
            }
        };
        r.finish(cx, &["range", "kind", "values", "default"]);
        let (Some(kind), Some(default)) = (kind, default) else {
            continue;
        };
        // defaults must be legal values of the dial
        let legal = match (&kind, &default) {
            (DialKind::Range { range }, DialDefault::Num(v)) => range.contains(*v),
            // a range dial whose unit is a duration may default to "beat"
            (DialKind::Range { range }, DialDefault::Text(t)) => t == "beat" && range.unit.is_some(),
            (DialKind::Enum { values }, DialDefault::Text(t)) => values.contains(t),
            (DialKind::Token | DialKind::Curve, DialDefault::Text(t)) => crate::ids::is_kebab_ident(t) && t != "linear",
            _ => false,
        };
        if !legal {
            let code = if matches!((&kind, &default), (DialKind::Curve, DialDefault::Text(t)) if t == "linear") {
                Code::SlopLinear
            } else {
                Code::BadValue
            };
            cx.emit(
                Diagnostic::new(code, format!("default {default:?} is not a legal value of dial `{name}`"))
                    .at(at)
                    .path("default")
                    .pos(Some(pos)),
            );
            continue;
        }
        out.push(DialDecl { name, kind, default });
    }
}

/// Parse and validate a component file.
#[must_use]
pub fn parse_component(src: &str) -> Parsed<ComponentDoc> {
    let mut cx = Cx::new(src);
    let Some(doc) = cx.parse_doc() else {
        return Parsed { doc: None, diagnostics: cx.diags };
    };
    scan_hex(&mut cx, &doc);
    let root = match doc.nodes() {
        [r] if r.name().value() == "component" => r,
        _ => {
            cx.emit(Diagnostic::new(
                Code::UnknownNode,
                "a component file is one `component \"<id>\" version=N { … }` node",
            ));
            return Parsed { doc: None, diagnostics: cx.diags };
        }
    };
    let mut r = NodeReader::new(root, "component");
    let id = r.arg_str(&mut cx, "id").and_then(|s| match Name::parse(&s) {
        Ok(n) => Some(n),
        Err(e) => {
            let pos = cx.node_pos(root);
            cx.emit(Diagnostic::new(Code::BadValue, e.to_string()).at("component").pos(Some(pos)));
            None
        }
    });
    if let Some(i) = &id {
        r.at = i.to_string();
    }
    if !r.has("version") {
        r.missing(&mut cx, "version", Code::MissingField);
    }
    let version = r.int(&mut cx, "version").and_then(|v| u32::try_from(v).ok()).filter(|v| *v >= 1);
    let origin = if r.has("origin") {
        r.one_of(
            &mut cx,
            "origin",
            &[("library", Origin::Library), ("canvas", Origin::Canvas), ("learned", Origin::Learned)],
        )
    } else {
        Some(Origin::Library)
    };
    let from = if r.has("from") { r.parsed(&mut cx, "from", Code::BadValue, Name::parse) } else { None };
    let material = if r.has("material") { r.parsed(&mut cx, "material", Code::BadValue, Name::parse) } else { None };
    let mut web = if r.has("renderer") || r.has("entry") {
        let renderer = r.str(&mut cx, "renderer");
        let entry = r.str(&mut cx, "entry");
        if renderer.as_deref() != Some("web") || entry.as_deref() != Some("scene.html") {
            cx.emit(
                Diagnostic::new(Code::BadValue, "web components require renderer=web and entry=scene.html")
                    .at("component"),
            );
        }
        Some(WebLayer { entry: "scene.html".into(), sandwich: false })
    } else {
        None
    };
    r.finish(&mut cx, &["version", "origin", "from", "material", "renderer", "entry"]);
    let at = id.as_ref().map_or_else(|| "component".to_owned(), ToString::to_string);
    cx.canvas = matches!(origin, Some(Origin::Canvas));

    // declarations first, so layers can be checked against the symbols
    let mut slots = Vec::new();
    let mut dials = Vec::new();
    let mut effect = None;
    let mut anchors = AnchorDecl::default();
    let mut sides = Vec::new();
    let mut looks = Vec::new();
    let mut speed = None;
    for c in children(root) {
        match c.name().value() {
            "slots" => read_slots(&mut cx, c, &mut slots),
            "dials" => read_dials(&mut cx, c, &mut dials),
            "effect" => {
                let mut r = NodeReader::new(c, "effect");
                let category = r.one_of(
                    &mut cx,
                    "category",
                    &[
                        ("caption", EffectCategory::Caption),
                        ("emphasis", EffectCategory::Emphasis),
                        ("list", EffectCategory::List),
                        ("number", EffectCategory::Number),
                        ("media", EffectCategory::Media),
                        ("title", EffectCategory::Title),
                    ],
                );
                let use_when = r.str(&mut cx, "use-when");
                r.finish(&mut cx, &["category", "use-when"]);
                if let (Some(category), Some(use_when)) = (category, use_when) {
                    effect = Some(EffectMeta { category, use_when });
                } else {
                    let pos = cx.node_pos(c);
                    cx.emit(
                        Diagnostic::new(Code::MissingField, "effect needs category and use-when")
                            .at(at.clone())
                            .pos(Some(pos)),
                    );
                }
            }
            "anchors" => {
                let mut r = NodeReader::new(c, "anchors");
                if r.has("primary") {
                    anchors.primary = r.parsed(&mut cx, "primary", Code::BadValue, Anchor::parse);
                }
                if r.has("allow")
                    && let Some(a) = r.str(&mut cx, "allow")
                {
                    anchors.allow.push(a);
                }
                anchors.allow.extend(r.arg_strs(&mut cx));
                r.finish(&mut cx, &["primary", "allow"]);
                for a in &anchors.allow {
                    if a != "zone" && Anchor::parse(a).is_err() {
                        let pos = cx.node_pos(c);
                        cx.emit(
                            Diagnostic::new(Code::BadValue, format!("anchor {a:?} is not an anchor name"))
                                .at(at.clone())
                                .path("anchors")
                                .pos(Some(pos)),
                        );
                    }
                }
            }
            "sides" => {
                let mut r = NodeReader::new(c, "sides");
                for s in r.arg_strs(&mut cx) {
                    if s == "sandwich"
                        && let Some(w) = &mut web
                    {
                        w.sandwich = true;
                        sides.extend([Side::Behind, Side::Front]);
                        continue;
                    }
                    match Side::ALL.iter().find(|(k, _)| *k == s) {
                        Some((_, v)) => sides.push(*v),
                        None => {
                            let pos = cx.node_pos(c);
                            cx.emit(
                                Diagnostic::new(Code::BadValue, format!("side {s:?} is behind or front"))
                                    .at(at.clone())
                                    .pos(Some(pos)),
                            );
                        }
                    }
                }
                r.finish(&mut cx, &[]);
            }
            "looks" => {
                let mut r = NodeReader::new(c, "looks");
                for l in r.arg_strs(&mut cx) {
                    match Name::parse(&l) {
                        Ok(n) if n.as_str() != "linear" => looks.push(n),
                        _ => {
                            let pos = cx.node_pos(c);
                            cx.emit(
                                Diagnostic::new(Code::BadValue, format!("look {l:?} is not a look name"))
                                    .at(at.clone())
                                    .path("looks")
                                    .pos(Some(pos)),
                            );
                        }
                    }
                }
                r.finish(&mut cx, &[]);
            }
            "speed" => {
                let mut r = NodeReader::new(c, "speed");
                speed = r.one_of(&mut cx, "default", &Speed::ALL);
                r.finish(&mut cx, &["default"]);
            }
            _ => {}
        }
    }
    // unique names
    let mut names = BTreeSet::new();
    for s in &slots {
        if !names.insert(format!("slot:{}", s.name)) {
            cx.emit(Diagnostic::new(Code::DuplicateId, format!("slot `{}` declared twice", s.name)).at(at.clone()));
        }
    }
    for d in &dials {
        if !names.insert(format!("dial:{}", d.name)) {
            cx.emit(Diagnostic::new(Code::DuplicateId, format!("dial `{}` declared twice", d.name)).at(at.clone()));
        }
    }
    for s in &slots {
        if let Some(p) = &s.per
            && !slots.iter().any(|o| &o.name == p)
        {
            cx.emit(
                Diagnostic::new(Code::SlotUnknown, format!("slot `{}` is per `{p}`, which is not declared", s.name))
                    .at(at.clone()),
            );
        }
    }

    cx.symbols = Some(Symbols {
        slots: slots.iter().map(|s| s.name.clone()).collect(),
        dials: dials.iter().map(|d| d.name.clone()).collect(),
    });
    let mut layers = Vec::new();
    let mut layer_names = BTreeSet::new();
    let mut has_camera = false;
    let mut read_layer = |cx: &mut Cx<'_>, l: &KdlNode, repeat: Option<RepeatDecl>, layers: &mut Vec<LayerDecl>| {
        let args: Vec<&KdlValue> =
            l.entries().iter().filter(|e| e.name().is_none()).map(kdl::KdlEntry::value).collect();
        let pos = cx.node_pos(l);
        let (name, kind) = match (args.first(), args.get(1)) {
            (Some(KdlValue::String(n)), Some(KdlValue::String(k))) => (n.clone(), k.clone()),
            _ => {
                cx.emit(
                    Diagnostic::new(Code::MissingField, "a layer is `layer \"<name>\" <kind> …`")
                        .at(at.clone())
                        .pos(Some(pos)),
                );
                return;
            }
        };
        if !layer_names.insert(name.clone()) {
            cx.emit(
                Diagnostic::new(Code::DuplicateId, format!("layer `{name}` declared twice"))
                    .at(at.clone())
                    .pos(Some(pos)),
            );
        }
        let lname = format!("{at}/{name}");
        let before = cx.diags.errors().count();
        // a layer bound to slots/dials has no typed form until instantiation; it is valid when
        // the node schema and slop rules raised nothing
        let _ = parse_node(cx, l, None, IdMode::Layer, Some(&lname));
        let clean = cx.diags.errors().count() == before;
        if let (true, Some(kind)) = (clean, NodeKind::parse(&kind)) {
            layers.push(LayerDecl { name, kind, line: pos.0, repeat });
        }
    };
    for c in children(root) {
        match c.name().value() {
            "layer" => read_layer(&mut cx, c, None, &mut layers),
            "repeat" => {
                let mut r = NodeReader::new(c, format!("{at}/repeat"));
                if !r.has("n") {
                    r.missing(&mut cx, "n", Code::MissingField);
                }
                let n = match r.take(&mut cx, "n") {
                    Some(KdlValue::Integer(i)) => Some(i.to_string()),
                    Some(KdlValue::String(s)) => Some(s.clone()),
                    None if r.is_bound("n") => r.node.get("n").map(|v| match v {
                        KdlValue::String(s) => s.clone(),
                        other => show(other),
                    }),
                    _ => None,
                };
                let stagger = if r.has("stagger") {
                    let _ = r.take(&mut cx, "stagger");
                    r.node.get("stagger").map(|v| match v {
                        KdlValue::String(s) => s.clone(),
                        other => show(other),
                    })
                } else {
                    None
                };
                r.finish(&mut cx, &["n", "stagger"]);
                // `i` is in scope inside a repeat
                for l in children(c) {
                    if l.name().value() == "layer" {
                        read_layer(
                            &mut cx,
                            l,
                            n.clone().map(|n| RepeatDecl { n, stagger: stagger.clone() }),
                            &mut layers,
                        );
                    } else {
                        unknown_child(&mut cx, &at, l, &["layer"]);
                    }
                }
            }
            "camera" | "light" => {
                if c.name().value() == "camera" {
                    if has_camera {
                        let pos = cx.node_pos(c);
                        cx.emit(
                            Diagnostic::new(Code::CameraDuplicate, "a component has one camera")
                                .at(at.clone())
                                .pos(Some(pos)),
                        );
                    }
                    has_camera = true;
                }
                let lname = format!("{at}/{}", c.name().value());
                let _ = parse_node(&mut cx, c, None, IdMode::Bare, Some(&lname));
            }
            "animate" | "spring" | "wiggle" | "track" => {
                let _ = parse_motion(&mut cx, &at, c, false);
            }
            other if CHILDREN.contains(&other) => {}
            _ => unknown_child(&mut cx, &at, c, CHILDREN),
        }
    }
    if web.is_some() && (!layers.is_empty() || sides.is_empty() || effect.is_none()) {
        cx.emit(
            Diagnostic::new(Code::BadValue, "a web effect needs sides and effect metadata, with no native layers")
                .at(at.clone()),
        );
    }
    if web.is_none() && layers.is_empty() && !cx.diags.has_errors() {
        cx.emit(Diagnostic::new(Code::MissingField, "a component has at least one layer").at(at.clone()));
    }

    let ok = !cx.diags.has_errors();
    let doc = match (ok, id, version, origin) {
        (true, Some(id), Some(version), Some(origin)) => Some(ComponentDoc {
            web,
            id,
            version,
            origin,
            from,
            material,
            effect,
            slots,
            dials,
            anchors,
            sides,
            looks,
            speed,
            layers,
            has_camera,
        }),
        _ => None,
    };
    Parsed { doc, diagnostics: cx.diags }
}
