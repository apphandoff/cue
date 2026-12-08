//! `parts.kdl`, the manifest of a rigged part set (01 §6, 05 §4 Half 2). Canvas writes it; the
//! engine only reads it. Points are part-local, normalised 0..1, so the set is resolution-free.

use std::collections::BTreeSet;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::codes::{Code, Diagnostic};
use crate::doc::scene::Parsed;
use crate::ids::{Name, PartName};
use crate::kdlx::{Cx, NodeReader, children, scan_hex, unknown_child};

/// A named point on a part.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct PartPoint {
    pub name: PartName,
    /// Part-local, normalised (0..1, 0..1).
    pub at: [f64; 2],
    /// Seat angle in degrees (sockets).
    #[serde(default)]
    pub angle: f64,
}

/// One piece of the set.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct PartDecl {
    pub name: PartName,
    /// Stacking order inside the set.
    pub z: i32,
    /// Premultiplied rgba16f texture or Vello path set, relative to the set folder.
    pub texture: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub normal: Option<String>,
    pub silhouette: String,
    /// The region hidden behind this part is pre-filled (inpainted) in the parts beneath it.
    #[serde(default)]
    pub movable: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub pivots: Vec<PartPoint>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub sockets: Vec<PartPoint>,
}

/// A whole part set manifest.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct PartSet {
    pub id: Name,
    pub version: u32,
    pub parts: Vec<PartDecl>,
}

impl PartSet {
    /// Look up `part.point` among pivots and sockets.
    #[must_use]
    pub fn point(&self, part: &str, point: &str) -> Option<&PartPoint> {
        let p = self.parts.iter().find(|p| p.name.as_str() == part)?;
        p.pivots.iter().chain(p.sockets.iter()).find(|x| x.name.as_str() == point)
    }
}

fn read_point(cx: &mut Cx<'_>, n: &kdl::KdlNode, owner: &str) -> Option<PartPoint> {
    let mut r = NodeReader::new(n, format!("{owner}.{}", n.name().value()));
    let name = r.arg_str(cx, "name").and_then(|s| PartName::parse(&s).ok());
    if !r.has("at") {
        r.missing(cx, "at", Code::MissingField);
    }
    let at = r.parsed(cx, "at", Code::BadValue, |s: &str| {
        let v: Vec<f64> = s.split(',').filter_map(|p| p.trim().parse().ok()).collect();
        match v.as_slice() {
            [x, y] if (0.0..=1.0).contains(x) && (0.0..=1.0).contains(y) => Ok([*x, *y]),
            _ => Err("a point is \"x,y\" in part-local 0..1"),
        }
    });
    let angle = r.num_in(cx, "angle", -360.0, 360.0).unwrap_or(0.0);
    r.finish(cx, &["at", "angle"]);
    Some(PartPoint { name: name?, at: at?, angle })
}

/// Parse and validate a `parts.kdl`.
#[must_use]
pub fn parse_parts(src: &str) -> Parsed<PartSet> {
    let mut cx = Cx::new(src);
    cx.canvas = true; // part-local coordinates are the manifest's job
    let Some(doc) = cx.parse_doc() else {
        return Parsed { doc: None, diagnostics: cx.diags };
    };
    scan_hex(&mut cx, &doc);
    let root = match doc.nodes() {
        [r] if r.name().value() == "parts" => r,
        _ => {
            cx.emit(Diagnostic::new(Code::UnknownNode, "a part manifest is one `parts \"<id>\" version=N { … }` node"));
            return Parsed { doc: None, diagnostics: cx.diags };
        }
    };
    let mut r = NodeReader::new(root, "parts");
    let id = r.arg_str(&mut cx, "id").and_then(|s| Name::parse(&s).ok());
    let version = r.int(&mut cx, "version").and_then(|v| u32::try_from(v).ok()).filter(|v| *v >= 1);
    if version.is_none() {
        r.missing(&mut cx, "version", Code::MissingField);
    }
    r.finish(&mut cx, &["version"]);
    let mut parts = Vec::new();
    let mut names = BTreeSet::new();
    for c in children(root) {
        if c.name().value() != "part" {
            unknown_child(&mut cx, "parts", c, &["part"]);
            continue;
        }
        let pos = cx.node_pos(c);
        let mut r = NodeReader::new(c, "part");
        let Some(name) = r.arg_str(&mut cx, "name").and_then(|s| match PartName::parse(&s) {
            Ok(n) => Some(n),
            Err(e) => {
                cx.emit(Diagnostic::new(Code::BadValue, e.to_string()).at("part").pos(Some(pos)));
                None
            }
        }) else {
            continue;
        };
        r.at = name.to_string();
        if !names.insert(name.clone()) {
            cx.emit(
                Diagnostic::new(Code::DuplicateId, format!("part `{name}` declared twice"))
                    .at(name.to_string())
                    .pos(Some(pos)),
            );
        }
        for k in ["z", "texture", "silhouette"] {
            if !r.has(k) {
                r.missing(&mut cx, k, Code::MissingField);
            }
        }
        let z = r.int(&mut cx, "z").and_then(|v| i32::try_from(v).ok());
        let texture = r.str(&mut cx, "texture");
        let normal = if r.has("normal") { r.str(&mut cx, "normal") } else { None };
        let silhouette = r.str(&mut cx, "silhouette");
        let movable = r.bool(&mut cx, "movable").unwrap_or(false);
        r.finish(&mut cx, &["z", "texture", "normal", "silhouette", "movable"]);
        for p in [&texture, &normal, &silhouette].into_iter().flatten() {
            if p.contains("..") || p.starts_with('/') || p.contains('\\') || p.contains(':') {
                cx.emit(
                    Diagnostic::new(Code::BadValue, format!("{p:?} is a path inside the set folder"))
                        .at(name.to_string())
                        .pos(Some(pos)),
                );
            }
        }
        let mut pivots = Vec::new();
        let mut sockets = Vec::new();
        let mut pnames = BTreeSet::new();
        for pc in children(c) {
            match pc.name().value() {
                "pivot" | "socket" => {
                    if let Some(pt) = read_point(&mut cx, pc, name.as_str()) {
                        if !pnames.insert(pt.name.clone()) {
                            let pp = cx.node_pos(pc);
                            cx.emit(
                                Diagnostic::new(
                                    Code::DuplicateId,
                                    format!("point `{}.{}` declared twice", name, pt.name),
                                )
                                .at(name.to_string())
                                .pos(Some(pp)),
                            );
                        }
                        if pc.name().value() == "pivot" { pivots.push(pt) } else { sockets.push(pt) }
                    }
                }
                _ => unknown_child(&mut cx, name.as_str(), pc, &["pivot", "socket"]),
            }
        }
        if let (Some(z), Some(texture), Some(silhouette)) = (z, texture, silhouette) {
            parts.push(PartDecl { name, z, texture, normal, silhouette, movable, pivots, sockets });
        }
    }
    if parts.len() < 2 && !cx.diags.has_errors() {
        cx.emit(Diagnostic::new(Code::MissingField, "a part set has 2–4 named parts (05 §4)").at("parts"));
    }
    if parts.len() > 8 {
        cx.emit(Diagnostic::new(Code::BadValue, "a part set has at most 8 parts").at("parts"));
    }
    let ok = !cx.diags.has_errors();
    let doc = match (ok, id, version) {
        (true, Some(id), Some(version)) => Some(PartSet { id, version, parts }),
        _ => None,
    };
    Parsed { doc, diagnostics: cx.diags }
}
