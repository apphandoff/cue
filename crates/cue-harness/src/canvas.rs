//! `canvas` (05 §4): the model authors a new **component**, never a one-off blob of frames.
//!
//! A canvas session edits one draft component (`.cue/canvas/<id>.kdl`, the space's
//! `canvas.current`). Every op rewrites the draft's KDL and re-parses it with the same
//! component compiler the library goes through, so whatever canvas makes is typed, eased, lit
//! and materialed like everything else: inline paths over 12 segments are `E_CANVAS_FREEHAND`,
//! linear curves are slop, an unknown light is a located error. Nothing is written when an op
//! does not compile.
//!
//! Half 1, the diagram kit: `new{from}` forks a kit primitive (`diagram-morph`, `orbit-ring`,
//! …) or any registered component and inherits its slots, dials and engine-drawn geometry;
//! `slot`, `dial`, `light`, `camera`, `material`, `draw` (named generators, ≤ 12 segments),
//! `import` (existing vector art), `animate` and `rig` edit it; `preview` compiles the space's
//! scene with the draft placed on a beat and renders that frame; `save` registers it in the
//! space's `components/` and enables it for `place`.
//!
//! Half 2's sources (`art` generation, `parts` segmentation, `trace` vectorising) need the
//! ImageGen adapter and the part segmenter (11 §2, v1.0): they answer `E_NOT_ENABLED` with that
//! reason and nothing is changed.

#![allow(clippy::result_large_err)]

use std::collections::BTreeMap;

use cue_contracts::codes::{Code, Diagnostic};
use cue_contracts::doc::component::{ComponentDoc, Origin, SlotKind, parse_component};
use cue_contracts::ids::{BeatId, CallId, Name};
use cue_contracts::verbs::{CanvasArgs, CanvasOp, CanvasResult, CanvasSlotKind, DrawKind, VerbError, VerbResult};
use cue_core::compositor::Engine;
use cue_doc::print::q;
use kdl::{KdlDocument, KdlEntry, KdlNode, KdlValue};
use serde_json::Value;

use crate::build::{doc_of, parse_node_in};
use crate::verbs::{Envelope, Harness, Open, compile_error, fail};

/// The meta key naming the draft under construction.
const CURRENT: &str = "canvas.current";
/// The meta key listing the space's saved, enabled canvas components (comma-separated).
const ENABLED: &str = "components.enabled";
/// Frame height of a canvas preview.
const PREVIEW_H: u32 = 640;

/// Canvas components the space enabled for `place` (`save{enable_in_space:true}`).
#[must_use]
pub fn space_enabled(o: &Open) -> Vec<String> {
    o.space.db.meta(ENABLED).ok().flatten().map(|s| s.split(',').filter(|x| !x.is_empty()).map(str::to_owned).collect()).unwrap_or_default()
}

fn slot_kind(k: CanvasSlotKind) -> &'static str {
    match k {
        CanvasSlotKind::Text => "text",
        CanvasSlotKind::Number => "number",
        CanvasSlotKind::Numbers => "numbers",
        CanvasSlotKind::Media => "media",
        CanvasSlotKind::Colour => "colour",
        CanvasSlotKind::PathSet => "path-set",
        CanvasSlotKind::PartSet => "part-set",
        CanvasSlotKind::Node => "node",
        CanvasSlotKind::ListText => "list<text>",
        CanvasSlotKind::ListMedia => "list<media>",
    }
}

/// A JSON scalar as a KDL value.
fn kdl_of(v: &Value, path: &str) -> Result<KdlValue, VerbError> {
    Ok(match v {
        Value::String(s) => KdlValue::String(s.clone()),
        Value::Bool(b) => KdlValue::Bool(*b),
        Value::Number(n) => match n.as_i64() {
            Some(i) => KdlValue::Integer(i128::from(i)),
            None => KdlValue::Float(n.as_f64().unwrap_or(0.0)),
        },
        Value::Null => return Err(fail(Code::Args, Some(path), "a value, not null")),
        Value::Array(_) | Value::Object(_) => return Err(fail(Code::Args, Some(path), "one value (text, number or boolean)")),
    })
}

fn set_prop(n: &mut KdlNode, key: &str, v: KdlValue) {
    n.entries_mut().retain(|e| e.name().map(|x| x.value()) != Some(key));
    n.push(KdlEntry::new_prop(key, v));
}

fn root(doc: &mut KdlDocument) -> Result<&mut KdlNode, VerbError> {
    doc.nodes_mut().iter_mut().find(|n| n.name().value() == "component").ok_or_else(|| fail(Code::Internal, None, "the draft has no component node"))
}

/// The child block `name` of the component (created when missing).
fn block<'a>(root: &'a mut KdlNode, name: &str) -> &'a mut KdlDocument {
    let kids = root.ensure_children();
    let i = match kids.nodes().iter().position(|n| n.name().value() == name) {
        Some(i) => i,
        None => {
            // declarations go first, layers after
            let at = kids.nodes().iter().position(|n| matches!(n.name().value(), "layer" | "repeat" | "camera" | "light")).unwrap_or(kids.nodes().len());
            kids.nodes_mut().insert(at, KdlNode::new(name));
            at
        }
    };
    kids.nodes_mut()[i].ensure_children()
}

/// The layer named `name`, with an error listing the layers when it is missing.
fn layer<'a>(root: &'a mut KdlNode, name: &str) -> Result<&'a mut KdlNode, VerbError> {
    let kids = root.ensure_children();
    let names: Vec<String> = kids
        .nodes()
        .iter()
        .filter(|n| n.name().value() == "layer")
        .filter_map(|n| n.entries().first().and_then(|e| e.value().as_string()).map(str::to_owned))
        .collect();
    kids.nodes_mut()
        .iter_mut()
        .find(|n| n.name().value() == "layer" && n.entries().first().and_then(|e| e.value().as_string()) == Some(name))
        .ok_or_else(|| {
            let mut e = fail(Code::Args, Some("/op/layer"), format!("the draft has layers: {}", if names.is_empty() { "none yet (draw one)".into() } else { names.join(", ") }));
            e.got = Some(Value::String(name.to_owned()));
            e
        })
}

/// Replace the singleton child `name` (camera, light).
fn replace_child(root: &mut KdlNode, node: KdlNode) {
    let kids = root.ensure_children();
    let name = node.name().value().to_owned();
    kids.nodes_mut().retain(|n| n.name().value() != name);
    kids.nodes_mut().push(node);
}

/// Parse a draft; a draft with no layer yet is allowed (it is still being built).
fn check(src: &str) -> Result<Option<ComponentDoc>, VerbError> {
    let p = parse_component(src);
    let real: Vec<Diagnostic> = p.diagnostics.errors().filter(|d| !(d.code == Code::MissingField && d.message.contains("at least one layer"))).cloned().collect();
    if let Some(first) = real.first() {
        let mut e = fail(first.code, first.at.as_deref(), first.message.clone());
        e.hint = if first.hint.is_empty() { first.code.hint().to_owned() } else { first.hint.clone() };
        e.did_you_mean = first.did_you_mean.clone();
        e.errors = real;
        return Err(e);
    }
    Ok(p.doc)
}

impl Harness {
    fn draft_path(o: &Open, id: &str) -> std::path::PathBuf {
        o.space.path(".cue/canvas").join(format!("{id}.kdl"))
    }

    /// The draft under construction: its id and source.
    fn draft(o: &Open) -> Result<(String, String), VerbError> {
        let id = o.space.db.meta(CURRENT)?.filter(|s| !s.is_empty()).ok_or_else(|| fail(Code::Args, Some("/op"), "no canvas draft: start one with {new: \"<name>\", from?: \"<component>\"}"))?;
        let src = std::fs::read_to_string(Self::draft_path(o, &id)).map_err(|e| fail(Code::Internal, None, format!("draft {id}: {e}")))?;
        Ok((id, src))
    }

    fn write_draft(o: &Open, id: &str, src: &str) -> Result<(), VerbError> {
        let p = Self::draft_path(o, id);
        if let Some(d) = p.parent() {
            std::fs::create_dir_all(d).map_err(|e| fail(Code::Internal, None, e.to_string()))?;
        }
        std::fs::write(&p, src).map_err(|e| fail(Code::Internal, None, e.to_string()))?;
        o.space.db.set_meta(CURRENT, id)?;
        Ok(())
    }

    /// `canvas` (05 §4). `engine` is needed by `preview` only.
    pub fn canvas(&self, o: &Open, engine: Option<&mut Engine>, call: &CallId, a: &CanvasArgs) -> Result<Envelope, VerbError> {
        if let CanvasOp::CanvasCraft(c) = &a.op {
            return self.canvas_craft(o, call, &c.craft);
        }
        let reg = self.templates.registry(&o.tpl, Some(&o.space.root))?;
        let (id, before, after, frames) = match &a.op {
            CanvasOp::CanvasNew(n) => {
                let id = n.new.to_string();
                if reg.components.contains_key(&id) {
                    let mut e = fail(Code::DuplicateId, Some("/op/new"), format!("{id} already exists: fork it with {{new: \"<other name>\", from: \"{id}\"}} or place it"));
                    e.got = Some(Value::String(id));
                    return Err(e);
                }
                let src = match &n.from {
                    Some(f) => {
                        let (doc, src) = reg.components.get(f.as_str()).ok_or_else(|| {
                            let names: Vec<&str> = reg.components.keys().map(String::as_str).collect();
                            let mut e = fail(Code::NotFound, Some("/op/from"), format!("no component {f}"));
                            e.did_you_mean = cue_contracts::codes::closest(f.as_str(), names.iter().copied());
                            e
                        })?;
                        let mut kd = KdlDocument::parse_v2(src).map_err(|e| fail(Code::Internal, None, format!("{f}: {e}")))?;
                        let r = root(&mut kd)?;
                        if let Some(a0) = r.entries_mut().iter_mut().find(|e| e.name().is_none()) {
                            *a0 = KdlEntry::new(KdlValue::String(id.clone()));
                        }
                        set_prop(r, "version", KdlValue::Integer(1));
                        set_prop(r, "origin", KdlValue::String("canvas".into()));
                        // the engine primitive the fork stands on, however deep the fork
                        match cue_doc::kit::primitive_of(f.as_str(), doc.from.as_ref().map(Name::as_str)) {
                            Some(p) => set_prop(r, "from", KdlValue::String(p.into())),
                            None => r.entries_mut().retain(|e| e.name().map(|x| x.value()) != Some("from")),
                        }
                        kd.autoformat();
                        kd.to_string()
                    }
                    None => format!("component {} version=1 origin=\"canvas\" {{\n    anchors \"zone\" \"frame.center\"\n}}\n", q(&id)),
                };
                check(&src)?;
                Self::write_draft(o, &id, &src)?;
                (id, String::new(), src, vec![])
            }
            CanvasOp::CanvasPreview(p) => {
                let (id, src) = Self::draft(o)?;
                let engine = engine.ok_or_else(|| fail(Code::Internal, None, "preview needs the GPU engine"))?;
                let frame = self.canvas_preview(o, engine, &id, &src, p.preview.beat.as_ref())?;
                (id, src.clone(), src, vec![frame])
            }
            CanvasOp::CanvasSave(s) => {
                let (id, src) = Self::draft(o)?;
                let doc = check(&src)?.ok_or_else(|| fail(Code::MissingField, Some("/op/save"), "a component has at least one layer, or forks a kit primitive (new{from})"))?;
                if doc.origin != Origin::Canvas {
                    return Err(fail(Code::Internal, None, "a canvas draft is origin=canvas"));
                }
                // the whole space must still compile with it registered
                let scene = o.space.read("scene.kdl")?.unwrap_or_default();
                if !scene.is_empty() {
                    let records = self.records(o)?;
                    self.compile_with(o, &scene, &records, &[&src]).map_err(compile_error)?;
                }
                let dir = o.space.path("components");
                std::fs::create_dir_all(&dir).map_err(|e| fail(Code::Internal, None, e.to_string()))?;
                std::fs::write(dir.join(format!("{id}.kdl")), &src).map_err(|e| fail(Code::Internal, None, e.to_string()))?;
                if s.save.enable_in_space {
                    let mut on = space_enabled(o);
                    if !on.contains(&id) {
                        on.push(id.clone());
                    }
                    o.space.db.set_meta(ENABLED, &on.join(","))?;
                }
                o.space.db.set_meta(CURRENT, "")?;
                (id, src.clone(), src, vec![])
            }
            CanvasOp::CanvasArt(_) | CanvasOp::CanvasParts(_) | CanvasOp::CanvasTrace(_) => {
                return Err(fail(
                    Code::NotEnabled,
                    Some("/op"),
                    "art, parts and trace need the ImageGen adapter and the part segmenter (v1.0); build with a kit primitive (new{from}), named-generator draws or import",
                ));
            }
            op => {
                let (id, src) = Self::draft(o)?;
                let mut kd = KdlDocument::parse_v2(&src).map_err(|e| fail(Code::Internal, None, format!("draft: {e}")))?;
                let materials: Vec<String> = o.tpl.style.header.materials.keys().map(ToString::to_string).collect();
                self.canvas_edit(root(&mut kd)?, op, &materials)?;
                kd.autoformat();
                let after = kd.to_string();
                check(&after)?;
                Self::write_draft(o, &id, &after)?;
                (id, src, after, vec![])
            }
        };
        let doc = check(&after)?;
        let result = CanvasResult {
            component: Name::parse(&id).map_err(|e| fail(Code::Args, Some("/op/new"), e.to_string()))?,
            diff: after.clone(),
            frames,
            set: None,
            sheet: None,
            parts: vec![],
            errors: vec![],
            crafted: None,
        };
        let mut check_v = serde_json::to_value(&result).map_err(|e| fail(Code::Internal, None, e.to_string()))?;
        if let (Some(m), Some(d)) = (check_v.as_object_mut(), doc.as_ref()) {
            m.insert("line".into(), Value::String(crate::templates::component_line(d)));
        }
        let diff = cue_doc::patch::text_diff(&before, &after);
        Ok(VerbResult::success(call.clone(), check_v, Some(diff)))
    }

    /// `canvas {craft}` (v1 §2.6): run one craft job into the space's `resources/` (new curves
    /// into `curves/`), registered in the Resource DB under the space key, so the next `place`
    /// or `tune` can name the `@res:` it returns. The check payload carries every output.
    fn canvas_craft(&self, o: &Open, call: &CallId, job: &cue_contracts::craft::CraftJob) -> Result<Envelope, VerbError> {
        use crate::craft::{CraftCtx, CraftError, run};
        let tracks = self.tracks(o).ok();
        let key = o.space.res_key();
        let cx = CraftCtx {
            res_root: o.space.path("resources"),
            curves_dir: o.space.path("curves"),
            library: &self.library,
            tracks: tracks.as_deref(),
            db: Some((&self.res, key.as_str())),
        };
        let made = run(job, &cx).map_err(|e| match e {
            CraftError::Spec(m) | CraftError::Script(m) => fail(Code::BadValue, Some("/op/craft"), m),
            CraftError::Io(m) => fail(Code::Internal, None, m),
        })?;
        let lines: Vec<String> = made.outputs.iter().map(|x| serde_json::to_string(x).unwrap_or_default()).collect();
        let result = CanvasResult {
            component: job.name().clone(),
            diff: lines.join("
"),
            frames: vec![],
            set: None,
            sheet: None,
            parts: vec![],
            errors: vec![],
            crafted: Some(made),
        };
        let v = serde_json::to_value(&result).map_err(|e| fail(Code::Internal, None, e.to_string()))?;
        Ok(VerbResult::success(call.clone(), v, None))
    }

    /// The ops that edit the draft's KDL in place.
    fn canvas_edit(&self, r: &mut KdlNode, op: &CanvasOp, o_materials: &[String]) -> Result<(), VerbError> {
        match op {
            CanvasOp::CanvasSlot(s) => {
                SlotKind::parse(slot_kind(s.kind)).map_err(|e| fail(Code::Args, Some("/op/kind"), e))?;
                let b = block(r, "slots");
                b.nodes_mut().retain(|n| n.name().value() != s.slot);
                let mut n = KdlNode::new(s.slot.as_str());
                n.push(KdlEntry::new_prop("kind", KdlValue::String(slot_kind(s.kind).into())));
                b.nodes_mut().push(n);
            }
            CanvasOp::CanvasDial(d) => {
                let b = block(r, "dials");
                b.nodes_mut().retain(|n| n.name().value() != d.dial);
                let mut n = KdlNode::new(d.dial.as_str());
                let range = d.range.trim();
                if range.contains('|') {
                    n.push(KdlEntry::new_prop("kind", KdlValue::String("enum".into())));
                    for v in range.split('|').map(str::trim).filter(|v| !v.is_empty()) {
                        n.push(KdlEntry::new(KdlValue::String(v.into())));
                    }
                } else if matches!(range, "token" | "curve") {
                    n.push(KdlEntry::new_prop("kind", KdlValue::String(range.into())));
                } else {
                    n.push(KdlEntry::new_prop("range", KdlValue::String(range.into())));
                }
                n.push(KdlEntry::new_prop("default", kdl_of(&d.default, "/op/default")?));
                b.nodes_mut().push(n);
            }
            CanvasOp::CanvasLight(l) => {
                let preset = self.library.lights.get(l.light.as_str()).ok_or_else(|| {
                    let names: Vec<String> = self.library.lights.keys().cloned().collect();
                    let mut e = fail(Code::BadValue, Some("/op/light"), format!("light presets: {}", names.join(", ")));
                    e.did_you_mean = cue_contracts::codes::closest(l.light.as_str(), names.iter().map(String::as_str));
                    e
                })?;
                let kind = preset.kind.clone();
                let mut n = KdlNode::new("light");
                n.push(KdlEntry::new_prop("kind", KdlValue::String(kind)));
                n.push(KdlEntry::new_prop("preset", KdlValue::String(l.light.to_string())));
                replace_child(r, n);
            }
            CanvasOp::CanvasCamera(c) => {
                let mut n = KdlNode::new("camera");
                n.push(KdlEntry::new_prop("rig", KdlValue::String(c.camera.rig.clone())));
                for (k, v) in &c.camera.dials {
                    n.push(KdlEntry::new_prop(k.as_str(), kdl_of(v, &format!("/op/camera/{k}"))?));
                }
                replace_child(r, n);
            }
            CanvasOp::CanvasMaterial(m) => {
                if !o_materials.iter().any(|x| x == m.material.as_str()) {
                    return Err(fail(Code::BadValue, Some("/op/material"), format!("{} is not a [materials] entry of this style", m.material)));
                }
                match &m.layer {
                    Some(l) => set_prop(layer(r, l)?, "material", KdlValue::String(m.material.to_string())),
                    None => set_prop(r, "material", KdlValue::String(m.material.to_string())),
                }
            }
            CanvasOp::CanvasDraw(d) => {
                let spec = d.draw.spec.as_object().ok_or_else(|| fail(Code::Args, Some("/op/draw/spec"), "spec is an object of the layer's attributes"))?;
                let kind = match d.draw.kind {
                    DrawKind::Shape | DrawKind::Path => "shape",
                    DrawKind::Text => "text",
                };
                let mut n = KdlNode::new("layer");
                n.push(KdlEntry::new(KdlValue::String(d.layer.clone())));
                n.push(KdlEntry::new(KdlValue::String(kind.into())));
                for (k, v) in spec {
                    let v = match (k.as_str(), v) {
                        // segments as [[x y c1x c1y c2x c2y], …]: the compiler counts them
                        ("segments", Value::Array(segs)) => KdlValue::String(
                            segs.iter()
                                .map(|s| s.as_array().map(|a| a.iter().map(|x| x.as_f64().map_or_else(String::new, |f| f.to_string())).collect::<Vec<_>>().join(" ")).unwrap_or_default())
                                .collect::<Vec<_>>()
                                .join("; "),
                        ),
                        _ => kdl_of(v, &format!("/op/draw/spec/{k}"))?,
                    };
                    n.push(KdlEntry::new_prop(k.as_str(), v));
                }
                let kids = r.ensure_children();
                kids.nodes_mut().retain(|x| !(x.name().value() == "layer" && x.entries().first().and_then(|e| e.value().as_string()) == Some(d.layer.as_str())));
                kids.nodes_mut().push(n);
            }
            CanvasOp::CanvasImport(i) => {
                let mut n = KdlNode::new("layer");
                n.push(KdlEntry::new(KdlValue::String(i.layer.clone())));
                n.push(KdlEntry::new(KdlValue::String("shape".into())));
                n.push(KdlEntry::new_prop("import", KdlValue::String(i.import.to_string())));
                let kids = r.ensure_children();
                kids.nodes_mut().retain(|x| !(x.name().value() == "layer" && x.entries().first().and_then(|e| e.value().as_string()) == Some(i.layer.as_str())));
                kids.nodes_mut().push(n);
            }
            CanvasOp::CanvasAnimate(a) => {
                let s = &a.animate;
                let prop = serde_json::to_value(s.prop).ok().and_then(|v| v.as_str().map(str::to_owned)).ok_or_else(|| fail(Code::Args, Some("/op/animate/prop"), "unknown prop"))?;
                let l = layer(r, &s.layer)?;
                let kids = l.ensure_children();
                kids.nodes_mut().retain(|x| !(x.name().value() == "animate" && x.get("prop").and_then(KdlValue::as_string) == Some(prop.as_str())));
                let mut n = KdlNode::new("animate");
                n.push(KdlEntry::new_prop("prop", KdlValue::String(prop)));
                n.push(KdlEntry::new_prop("from", kdl_of(&s.from, "/op/animate/from")?));
                n.push(KdlEntry::new_prop("to", kdl_of(&s.to, "/op/animate/to")?));
                n.push(KdlEntry::new_prop("curve", KdlValue::String(s.curve.to_string())));
                n.push(KdlEntry::new_prop("over", KdlValue::String(s.over.clone())));
                kids.nodes_mut().push(n);
            }
            CanvasOp::CanvasRig(g) => {
                let spec = &g.rig;
                let l = layer(r, &spec.part)?;
                let mut n;
                if let Some(h) = &spec.hinge {
                    n = KdlNode::new("hinge");
                    n.push(KdlEntry::new_prop("pivot", KdlValue::String(h.pivot.clone())));
                    n.push(KdlEntry::new_prop("angle", KdlValue::Float(h.angle)));
                    if let Some(c) = &h.curve {
                        n.push(KdlEntry::new_prop("curve", KdlValue::String(c.to_string())));
                    }
                    if let Some(s) = &h.spring {
                        n.push(KdlEntry::new_prop("spring", KdlValue::String(s.to_string())));
                    }
                } else if let Some(f) = &spec.float_ {
                    n = KdlNode::new("float");
                    n.push(KdlEntry::new_prop("amp", KdlValue::Float(f.amp)));
                    n.push(KdlEntry::new_prop("freq", KdlValue::Float(f.freq)));
                } else if let Some(s) = &spec.snap_to_socket {
                    n = KdlNode::new("snap_to_socket");
                    n.push(KdlEntry::new_prop("from", KdlValue::String(s.from.clone())));
                    n.push(KdlEntry::new_prop("to", KdlValue::String(s.to.clone())));
                    if let Some(c) = &s.curve {
                        n.push(KdlEntry::new_prop("curve", KdlValue::String(c.to_string())));
                    }
                } else if let Some(m) = &spec.mask_fill {
                    n = KdlNode::new("mask_fill");
                    n.push(KdlEntry::new_prop("gradient", KdlValue::String(m.gradient.clone())));
                    n.push(KdlEntry::new_prop("level", KdlValue::String(format!("{}..{}", m.level[0], m.level[1]))));
                    if let Some(e) = m.edge {
                        n.push(KdlEntry::new_prop("edge", KdlValue::String(if e == cue_contracts::verbs::EdgeKind::Cloud { "cloud".into() } else { "clean".into() })));
                    }
                    if let Some(c) = &m.curve {
                        n.push(KdlEntry::new_prop("curve", KdlValue::String(c.to_string())));
                    }
                } else if let Some(w) = &spec.split_wipe {
                    n = KdlNode::new("split_wipe");
                    n.push(KdlEntry::new_prop("axis", KdlValue::String(if w.axis == cue_contracts::verbs::WipeAxis::X { "x".into() } else { "y".into() })));
                    if let Some(at) = w.at {
                        n.push(KdlEntry::new_prop("at", KdlValue::Float(at)));
                    }
                    n.push(KdlEntry::new_prop("a", KdlValue::String(w.a.clone())));
                    n.push(KdlEntry::new_prop("b", KdlValue::String(w.b.clone())));
                    if let Some(c) = &w.curve {
                        n.push(KdlEntry::new_prop("curve", KdlValue::String(c.to_string())));
                    }
                } else {
                    return Err(fail(Code::Args, Some("/op/rig"), "give exactly one rig verb"));
                }
                let verb = n.name().value().to_owned();
                let kids = l.ensure_children();
                kids.nodes_mut().retain(|x| x.name().value() != verb);
                kids.nodes_mut().push(n);
            }
            _ => return Err(fail(Code::Internal, None, "op handled elsewhere")),
        }
        Ok(())
    }

    /// Compile the space's scene with the draft placed on `beat` (default: the middle beat)
    /// and render that frame.
    fn canvas_preview(&self, o: &Open, engine: &mut Engine, id: &str, src: &str, beat: Option<&BeatId>) -> Result<cue_contracts::ids::FrameUri, VerbError> {
        let doc = check(src)?.ok_or_else(|| fail(Code::MissingField, Some("/op/preview"), "draw a layer or fork a kit primitive before previewing"))?;
        let records = self.records(o)?;
        let scene_src = o.space.read("scene.kdl")?.ok_or_else(|| fail(Code::IndexPending, None, "preview needs the space's scene (clone first)"))?;
        let mut scene = doc_of(&scene_src)?;
        let beat = match beat {
            Some(b) => b.clone(),
            None => scene.beats.get(scene.beats.len() / 2).map(|b| b.id.clone()).ok_or_else(|| fail(Code::BeatMissing, None, "the scene has no beats"))?,
        };
        let words = records.iter().find(|r| r.beat == beat).map(|r| r.words.iter().map(|w| w.text.clone()).collect::<Vec<_>>()).unwrap_or_default();
        let sample = |i: usize| words.get(i).cloned().unwrap_or_else(|| format!("item {}", i + 1));
        let mut slots: BTreeMap<String, String> = BTreeMap::new();
        for s in doc.slots.iter().filter(|s| !s.optional && s.default.is_none()) {
            let v = match &s.kind {
                SlotKind::Text => q(&words.iter().take(3).cloned().collect::<Vec<_>>().join(" ")),
                SlotKind::Number => q("42"),
                SlotKind::Numbers => ["1", "3", "2", "5", "8"].iter().map(|x| q(x)).collect::<Vec<_>>().join(" "),
                SlotKind::List { of } if matches!(**of, SlotKind::Text) => {
                    let n = s.min.unwrap_or(3).max(3).min(s.max.unwrap_or(3)) as usize;
                    (0..n).map(|i| q(&sample(i))).collect::<Vec<_>>().join(" ")
                }
                _ => return Err(fail(Code::Args, Some("/op/preview"), format!("slot {} ({:?}) needs real content: place the component instead", s.name, s.kind))),
            };
            slots.insert(s.name.clone(), v);
        }
        let node_id = format!("{beat}.{id}");
        let anchor = doc.anchors.primary.as_ref().map_or_else(|| "zone:best".to_owned(), ToString::to_string);
        let mut text = format!("    component {} use={} anchor={} {{\n", q(&node_id), q(id), q(&anchor));
        if !slots.is_empty() {
            text.push_str("        slots {\n");
            for (k, v) in &slots {
                text.push_str(&format!("            {k} {v}\n"));
            }
            text.push_str("        }\n");
        }
        text.push_str("    }");
        let node = parse_node_in(&scene, &beat, &text)?;
        cue_doc::patch::insert_node(&mut scene, node).map_err(|e| fail(Code::Conflict, None, e.to_string()))?;
        let with = cue_doc::print::print_scene(&scene);
        let (ir, _, _) = self.compile_with(o, &with, &records, &[src]).map_err(compile_error)?;
        let img = self.render_still(o, engine, &ir, &beat, 0.6, PREVIEW_H)?;
        self.frames().put_webp(&img).map_err(|e| fail(Code::Internal, None, e.to_string()))
    }
}
