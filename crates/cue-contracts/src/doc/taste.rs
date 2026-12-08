//! Taste patches (`taste/pending.kdl`, `taste/layer.kdl`, `~/.cue/taste/<template>.kdl`, 04 §6).
//! Values are always relative to an anchor or a beat, so a re-cut can never make a patch point
//! at the wrong moment.

use std::collections::BTreeSet;

use kdl::KdlValue;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::codes::{Code, Diagnostic};
use crate::doc::scene::Parsed;
use crate::ids::{CommitId, Name, NodeId, PatchId, ResRef, Role, WordId};
use crate::kdlx::{Cx, NodeReader, children, scan_hex, show, unknown_child};
use crate::time::TimeRef;

/// Where a patch applies.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum PatchScope {
    Space,
    Template,
}

/// Patch lifecycle (04 §6).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum PatchStatus {
    Active,
    Orphaned,
    Dropped,
}

/// What a patch targets: a stable node id (space scope) or a role/archetype (template scope).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PatchTarget {
    Node { node: NodeId },
    Role { role: Role },
    Archetype { archetype: Name },
}

/// A relative change. Each variant can only hold relative values.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "prop", rename_all = "snake_case")]
pub enum PatchSet {
    /// Offset in frame heights from the anchored rest position.
    Position {
        axis: Axis2,
        delta: f64,
    },
    /// Size in frame heights (dimensionless, so a re-cut cannot shift it).
    Size {
        value: f64,
    },
    Scale {
        value: f64,
    },
    Rotation {
        deg: f64,
    },
    /// A retime, beat-relative (`b07.word(2).stress`, `b07+120ms`).
    At {
        time: TimeRef,
    },
    Until {
        time: TimeRef,
    },
    /// A named preset or curve swap.
    Look {
        name: Name,
    },
    In {
        name: Name,
    },
    Out {
        name: Name,
    },
    Curve {
        name: Name,
    },
    /// A resource swap.
    Res {
        res: ResRef,
    },
    /// A text edit of a slot.
    Slot {
        name: String,
        text: String,
    },
    /// Anchor re-attachment (edit-mode Alt-detach stores `frame`, 10 §5).
    Anchor {
        anchor: String,
    },
    /// A dial value.
    Dial {
        name: String,
        value: f64,
    },
}

/// A 2D axis.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum Axis2 {
    X,
    Y,
}

/// One taste patch.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Patch {
    pub id: PatchId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub commit: Option<CommitId>,
    pub scope: PatchScope,
    pub status: PatchStatus,
    pub target: PatchTarget,
    /// The word the node cites, captured at commit (index word ids never change).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub anchor_word: Option<WordId>,
    pub sets: Vec<PatchSet>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub why: Option<String>,
}

/// A taste file: patches in commit order.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct TasteLayer {
    pub patches: Vec<Patch>,
}

fn absolute(cx: &mut Cx<'_>, at: &str, path: &str, pos: (u32, u32), msg: String) {
    cx.emit(Diagnostic::new(Code::PatchAbsolute, msg).at(at.to_owned()).path(path.to_owned()).pos(Some(pos)));
}

fn read_set(cx: &mut Cx<'_>, at: &str, n: &kdl::KdlNode) -> Vec<PatchSet> {
    let mut out = Vec::new();
    for e in n.entries() {
        let pos = cx.entry_pos(e);
        let Some(key) = e.name().map(|k| k.value().to_owned()) else {
            cx.emit(
                Diagnostic::new(Code::BadValue, "`set` takes prop=\"value\" pairs").at(at.to_owned()).pos(Some(pos)),
            );
            continue;
        };
        let raw = match e.value() {
            KdlValue::String(s) => s.clone(),
            KdlValue::Integer(i) => i.to_string(),
            KdlValue::Float(f) => f.to_string(),
            other => show(other),
        };
        let num = |s: &str| s.trim().parse::<f64>().ok().filter(|v| v.is_finite());
        let name = |cx: &mut Cx<'_>, s: &str| match Name::parse(s) {
            Ok(n) if n.as_str() != "linear" => Some(n),
            Ok(_) => {
                cx.emit(
                    Diagnostic::new(Code::SlopLinear, "a patch cannot set a linear curve")
                        .at(at.to_owned())
                        .path(key.clone())
                        .pos(Some(pos)),
                );
                None
            }
            Err(err) => {
                cx.emit(
                    Diagnostic::new(Code::BadValue, err.to_string()).at(at.to_owned()).path(key.clone()).pos(Some(pos)),
                );
                None
            }
        };
        let item = match key.as_str() {
            "position.x" | "position.y" => {
                let axis = if key.ends_with('x') { Axis2::X } else { Axis2::Y };
                let t = raw.trim();
                if !(t.starts_with('+') || t.starts_with('-')) {
                    absolute(
                        cx,
                        at,
                        &key,
                        pos,
                        format!("{key}={raw:?} is absolute; write a signed offset in frame heights (\"+0.06\")"),
                    );
                    None
                } else {
                    num(t).map(|delta| PatchSet::Position { axis, delta })
                }
            }
            "x" | "y" | "position" => {
                absolute(
                    cx,
                    at,
                    &key,
                    pos,
                    format!("`{key}` is an absolute coordinate; patches store position.x/position.y offsets"),
                );
                None
            }
            "size" => num(&raw).filter(|v| (0.0..=4.0).contains(v)).map(|value| PatchSet::Size { value }),
            "scale" => num(&raw).filter(|v| (0.01..=20.0).contains(v)).map(|value| PatchSet::Scale { value }),
            "rotation" => num(&raw).map(|deg| PatchSet::Rotation { deg }),
            "at" | "until" => match TimeRef::parse(&raw) {
                Ok(t @ TimeRef::Beat(_)) => {
                    Some(if key == "at" { PatchSet::At { time: t } } else { PatchSet::Until { time: t } })
                }
                Ok(TimeRef::Absolute { .. }) => {
                    absolute(
                        cx,
                        at,
                        &key,
                        pos,
                        format!("{key}={raw:?} is an absolute timestamp; use word(n) or beat±ms"),
                    );
                    None
                }
                Err(err) => {
                    cx.emit(
                        Diagnostic::new(Code::TimeExpr, err.to_string())
                            .at(at.to_owned())
                            .path(key.clone())
                            .pos(Some(pos)),
                    );
                    None
                }
            },
            "look" => name(cx, &raw).map(|name| PatchSet::Look { name }),
            "in" => name(cx, &raw).map(|name| PatchSet::In { name }),
            "out" => name(cx, &raw).map(|name| PatchSet::Out { name }),
            "curve" => name(cx, &raw).map(|name| PatchSet::Curve { name }),
            "res" => ResRef::parse(&raw).ok().map(|res| PatchSet::Res { res }),
            "anchor" => Some(PatchSet::Anchor { anchor: raw.clone() }),
            k if k.starts_with("slot.") => Some(PatchSet::Slot { name: k[5..].to_owned(), text: raw.clone() }),
            k if k.starts_with("dial.") => num(&raw).map(|value| PatchSet::Dial { name: k[5..].to_owned(), value }),
            other => {
                cx.emit(
                    Diagnostic::new(Code::UnknownAttr, format!("a patch cannot set `{other}`"))
                        .at(at.to_owned())
                        .path(other.to_owned())
                        .pos(Some(pos))
                        .alternatives(
                            [
                                "position.x",
                                "position.y",
                                "size",
                                "scale",
                                "rotation",
                                "at",
                                "until",
                                "look",
                                "in",
                                "out",
                                "curve",
                                "res",
                                "anchor",
                                "slot.<name>",
                                "dial.<name>",
                            ]
                            .iter()
                            .map(|s| (*s).to_owned())
                            .collect(),
                        ),
                );
                continue;
            }
        };
        match item {
            Some(i) => out.push(i),
            None => {
                if !cx.diags.0.iter().any(|d| d.line == Some(pos.0) && d.path.as_deref() == Some(key.as_str())) {
                    cx.emit(
                        Diagnostic::new(Code::BadValue, format!("{key}={raw:?} is out of range"))
                            .at(at.to_owned())
                            .path(key.clone())
                            .pos(Some(pos)),
                    );
                }
            }
        }
    }
    out
}

/// Parse and validate a taste file.
#[must_use]
pub fn parse_taste(src: &str) -> Parsed<TasteLayer> {
    let mut cx = Cx::new(src);
    let Some(doc) = cx.parse_doc() else {
        return Parsed { doc: None, diagnostics: cx.diags };
    };
    scan_hex(&mut cx, &doc);
    let mut patches = Vec::new();
    let mut ids = BTreeSet::new();
    for n in doc.nodes() {
        if n.name().value() != "patch" {
            unknown_child(&mut cx, "", n, &["patch"]);
            continue;
        }
        let pos = cx.node_pos(n);
        let mut r = NodeReader::new(n, "patch");
        let Some(id) = r.arg_str(&mut cx, "patch id").and_then(|s| match PatchId::parse(&s) {
            Ok(p) => Some(p),
            Err(e) => {
                cx.emit(Diagnostic::new(Code::BadValue, e.to_string()).at("patch").pos(Some(pos)));
                None
            }
        }) else {
            continue;
        };
        let at = id.to_string();
        r.at = at.clone();
        if !ids.insert(id.clone()) {
            cx.emit(
                Diagnostic::new(Code::DuplicateId, format!("patch `{id}` appears twice")).at(at.clone()).pos(Some(pos)),
            );
        }
        let commit = if r.has("commit") { r.parsed(&mut cx, "commit", Code::BadValue, CommitId::parse) } else { None };
        let scope = if r.has("scope") {
            r.one_of(&mut cx, "scope", &[("space", PatchScope::Space), ("template", PatchScope::Template)])
        } else {
            Some(PatchScope::Space)
        };
        let status = if r.has("status") {
            r.one_of(
                &mut cx,
                "status",
                &[
                    ("active", PatchStatus::Active),
                    ("orphaned", PatchStatus::Orphaned),
                    ("dropped", PatchStatus::Dropped),
                ],
            )
        } else {
            Some(PatchStatus::Active)
        };
        r.finish(&mut cx, &["commit", "scope", "status"]);
        let mut target = None;
        let mut anchor_word = None;
        let mut sets = Vec::new();
        let mut why = None;
        for c in children(n) {
            let cpos = cx.node_pos(c);
            match c.name().value() {
                "target" => {
                    let mut tr = NodeReader::new(c, format!("{at}.target"));
                    let raw = tr.arg_str(&mut cx, "target");
                    tr.finish(&mut cx, &[]);
                    let Some(raw) = raw else { continue };
                    let t = match scope {
                        Some(PatchScope::Space) => {
                            NodeId::parse(&raw).map(|node| PatchTarget::Node { node }).map_err(|e| e.to_string())
                        }
                        Some(PatchScope::Template) => {
                            if let Some(role) = raw.strip_prefix("role:") {
                                Role::parse(role).map(|role| PatchTarget::Role { role }).map_err(|e| e.to_string())
                            } else if let Some(a) = raw.strip_prefix("archetype:") {
                                Name::parse(a)
                                    .map(|archetype| PatchTarget::Archetype { archetype })
                                    .map_err(|e| e.to_string())
                            } else {
                                Err(format!("template patches target role:<role> or archetype:<id>, got {raw:?}"))
                            }
                        }
                        None => continue,
                    };
                    match t {
                        Ok(t) => target = Some(t),
                        Err(e) => {
                            cx.emit(Diagnostic::new(Code::PatchTarget, e).at(at.clone()).path("target").pos(Some(cpos)))
                        }
                    }
                }
                "anchor" => {
                    let mut ar = NodeReader::new(c, format!("{at}.anchor"));
                    anchor_word = ar.parsed(&mut cx, "word", Code::BadValue, WordId::parse);
                    ar.finish(&mut cx, &["word"]);
                }
                "set" => sets.extend(read_set(&mut cx, &at, c)),
                "why" => {
                    let mut wr = NodeReader::new(c, format!("{at}.why"));
                    why = wr.arg_str(&mut cx, "reason");
                    wr.finish(&mut cx, &[]);
                }
                _ => unknown_child(&mut cx, &at, c, &["target", "anchor", "set", "why"]),
            }
        }
        if target.is_none()
            && !cx.diags.0.iter().any(|d| d.at.as_deref() == Some(at.as_str()) && d.code == Code::PatchTarget)
        {
            cx.emit(Diagnostic::new(Code::MissingField, "a patch has one `target`").at(at.clone()).pos(Some(pos)));
        }
        if sets.is_empty() && !cx.diags.has_errors() {
            cx.emit(
                Diagnostic::new(Code::MissingField, "a patch has at least one `set`").at(at.clone()).pos(Some(pos)),
            );
        }
        if let (Some(PatchScope::Space), Some(PatchStatus::Active), None) = (scope, status, &anchor_word) {
            cx.emit(
                Diagnostic::new(
                    Code::MissingField,
                    "an active space patch records its anchor word (anchor word=\"w0142\")",
                )
                .at(at.clone())
                .pos(Some(pos)),
            );
        }
        if let (Some(scope), Some(status), Some(target)) = (scope, status, target) {
            patches.push(Patch { id, commit, scope, status, target, anchor_word, sets, why });
        }
    }
    let doc = (!cx.diags.has_errors()).then_some(TasteLayer { patches });
    Parsed { doc, diagnostics: cx.diags }
}
