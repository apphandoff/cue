//! Resolution (01 §2 "resolve (beats, anchors, res, roles, tokens)"): a schema-valid `SceneDoc`
//! becomes the typed IR. Every name is looked up against the template, the library, the index
//! and the Resource DB; every failure is a located compile error with a fix hint.

use std::collections::{BTreeMap, BTreeSet};

use cue_contracts::cfg::style::{FontSpec, StyleCue, TemplateDrift};
use cue_contracts::codes::{Code, Diagnostic, Diagnostics, closest};
use cue_contracts::doc::component::{ComponentDoc, DialDefault, DialKind, Origin, SlotKind};
use cue_contracts::doc::expr::{Expr, ExprEnv, looks_like_expr};
use cue_contracts::doc::node::{
    IdMode, ImageRef, LightKind, MotionKind, Motive, Node, NodeBody, RigVerb, ShapeSource, SlotValue, parse_node,
    parse_offset,
};
use cue_contracts::doc::parts::PartSet;
use cue_contracts::doc::scene::{SceneDoc, TemplatePin};
use cue_contracts::doc::values::{Band, Drift, Ease, FillRef, LightRef, Shadow, Side};
use cue_contracts::ids::{Anchor, BeatId, ContentHash, NodeId, ResRef};
use cue_contracts::index::BeatRecord;
use cue_contracts::kdlx::Cx;
use cue_contracts::time::{BeatTime, Dur, Fps, Ticks};
use kdl::{KdlDocument, KdlEntry, KdlNode, KdlValue};

use crate::cut::CutPlan;
use crate::ir::{
    IrAnchor, IrAudio, IrBeat, IrCamera, IrEase, IrFill, IrKind, IrMotion, IrNode, IrPreset, IrTransition, IrValue,
    ResolvedRes, Rgba, Span, seed,
};
use crate::library::Library;

/// Looks up resources for resolution. Implemented by `cue-res` (and by test fixtures backed by
/// real files).
pub trait Resources {
    /// A plate/prop image (`@res:` or a locked `@asset:`).
    fn image(&self, r: &ImageRef) -> Option<ResolvedRes>;
    /// Imported vector art for `shape import=`.
    fn vector(&self, r: &ResRef) -> Option<ResolvedRes>;
    /// A part set manifest.
    fn part_set(&self, r: &ResRef) -> Option<PartSet>;
    /// A file inside the pinned template's folder (`[optics].lut`, 04 §2), by its path relative
    /// to that folder.
    fn template_file(&self, rel: &str) -> Option<ResolvedRes>;
}

/// The component registry: validated components with their source text (layers are
/// re-instantiated from source with slots and dials bound).
#[derive(Debug, Clone, Default)]
pub struct Registry {
    pub web_dirs: BTreeMap<String, std::path::PathBuf>,
    pub components: BTreeMap<String, (ComponentDoc, String)>,
}

impl Registry {
    /// Register a component from its source; validation errors are returned.
    pub fn add(&mut self, src: &str) -> Result<String, Diagnostics> {
        let p = cue_contracts::doc::component::parse_component(src);
        match p.doc {
            Some(doc) if !p.diagnostics.has_errors() => {
                let id = doc.id.to_string();
                self.components.insert(id.clone(), (doc, src.to_owned()));
                Ok(id)
            }
            _ => Err(p.diagnostics),
        }
    }

    /// A registry holding the thirteen craft-kit primitives (01 §9, `library/components`).
    #[must_use]
    pub fn with_kit() -> Registry {
        let mut r = Registry::default();
        for p in crate::kit::PRIMITIVES {
            if let Some(src) = crate::kit::manifest(p) {
                // every manifest is validated by the kit's own tests
                let _ = r.add(src);
            }
        }
        r
    }
}

/// Everything resolution reads.
pub struct Ctx<'a> {
    pub lib: &'a Library,
    /// The space's pinned style (for `@raw` spaces, `library/raw.style.cue`).
    pub style: &'a StyleCue,
    pub records: &'a [BeatRecord],
    pub res: &'a dyn Resources,
    pub registry: &'a Registry,
}

impl std::fmt::Debug for Ctx<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Ctx")
            .field("style", &self.style.header.template.id)
            .field("beats", &self.records.len())
            .field("components", &self.registry.components.len())
            .finish_non_exhaustive()
    }
}

/// The output of resolution before analysis and hashing.
#[derive(Debug, Clone)]
pub struct Resolved {
    pub cut: CutPlan,
    pub beats: Vec<IrBeat>,
    pub nodes: Vec<IrNode>,
    pub transitions: Vec<IrTransition>,
    pub audio: Vec<IrAudio>,
    /// The memo for the next compile: source key → resolved node + the warnings it raised.
    pub memo: Memo,
    pub reused: usize,
    pub rebuilt: usize,
}

/// Per-node memo (salsa-style): a node whose source key is unchanged is not re-resolved.
pub type Memo = BTreeMap<ContentHash, (IrNode, Vec<Diagnostic>)>;

/// The memo key of a top-level node: its typed source (line numbers excluded), its beat's
/// placement in the cut, and the context fingerprint.
#[must_use]
pub fn node_key(n: &Node, seg: Option<&crate::cut::CutSeg>, context: &ContentHash) -> ContentHash {
    fn strip(n: &mut Node) {
        n.line = 0;
        for c in &mut n.children {
            strip(c);
        }
    }
    let mut n2 = n.clone();
    strip(&mut n2);
    hash_json(&(&n2, seg.map(|s| (s.src_start, s.src_end, s.out_start)), context))
}

struct R<'a, 'c> {
    cx: &'c Ctx<'a>,
    doc: &'c SceneDoc,
    cut: CutPlan,
    raw: bool,
    fps: Fps,
    diags: Diagnostics,
    /// Beat → camera authored by a component instance (used when the beat has none).
    instance_cameras: BTreeMap<BeatId, cue_contracts::doc::node::Camera>,
    /// The layout of the kit primitive the last instance is backed by, for its node.
    kit_out: Option<crate::kit::KitOut>,
}

fn d(code: Code, at: &NodeId, msg: impl Into<String>) -> Diagnostic {
    Diagnostic::new(code, msg).at(at.to_string())
}

fn hash_json<T: serde::Serialize>(v: &T) -> ContentHash {
    ContentHash::of(&serde_json::to_vec(v).unwrap_or_default())
}

impl R<'_, '_> {
    fn style(&self) -> &StyleCue {
        self.cx.style
    }

    fn token(&mut self, at: &NodeId, path: &str, t: &str) -> Option<Rgba> {
        match self.style().header.palette.iter().find(|(k, _)| k.as_str() == t).and_then(|(_, hex)| Rgba::from_hex(hex))
        {
            Some(c) => Some(c),
            None => {
                let names: Vec<&str> = self.style().header.palette.keys().map(|k| k.as_str()).collect();
                let dym = closest(t, names.iter().copied());
                self.diags.push(
                    d(Code::TokenMissing, at, format!("palette token `{t}` is not in the template"))
                        .path(path)
                        .did_you_mean(dym)
                        .alternatives(names.iter().map(|s| (*s).to_owned()).collect()),
                );
                None
            }
        }
    }

    fn material(&mut self, at: &NodeId, name: &str) -> Option<(String, cue_contracts::cfg::style::Material)> {
        match self.style().header.materials.iter().find(|(k, _)| k.as_str() == name) {
            Some((k, m)) => Some((k.to_string(), m.clone())),
            None => {
                let names: Vec<String> = self.style().header.materials.keys().map(ToString::to_string).collect();
                self.diags.push(
                    d(Code::MaterialMissing, at, format!("material `{name}` is not in the template's [materials]"))
                        .path("material")
                        .did_you_mean(closest(name, names.iter().map(String::as_str)))
                        .alternatives(names),
                );
                None
            }
        }
    }

    /// A curve authored in the scene must be allowed by the template; library components may
    /// use any library curve.
    fn curve(&mut self, at: &NodeId, path: &str, name: &str, authored: bool) -> Option<String> {
        let in_lib = self.cx.lib.curves.contains_key(name);
        let allowed = self.raw || !authored || self.style().header.motion.curves.iter().any(|c| c == name);
        if in_lib && allowed {
            return Some(name.to_owned());
        }
        let options: Vec<String> = if authored && !self.raw {
            self.style().header.motion.curves.clone()
        } else {
            self.cx.lib.curves.keys().cloned().collect()
        };
        self.diags.push(
            d(
                Code::CurveMissing,
                at,
                format!("curve `{name}` is not {}", if in_lib { "allowed by this template" } else { "in the library" }),
            )
            .path(path)
            .did_you_mean(closest(name, options.iter().map(String::as_str)))
            .alternatives(options),
        );
        None
    }

    fn ease(&mut self, at: &NodeId, path: &str, e: &Ease, authored: bool) -> Option<IrEase> {
        match e {
            Ease::Curve { name } => self.curve(at, path, name.as_str(), authored).map(IrEase::Curve),
            Ease::Spring { name } => match self.cx.lib.springs.get(name.as_str()) {
                Some(s) => Some(IrEase::Spring(*s)),
                None => {
                    let names: Vec<String> = self.cx.lib.springs.keys().cloned().collect();
                    self.diags.push(
                        d(Code::CurveMissing, at, format!("spring `{name}` is not in the library"))
                            .path(path)
                            .did_you_mean(closest(name.as_str(), names.iter().map(String::as_str)))
                            .alternatives(names),
                    );
                    None
                }
            },
            Ease::LinearOpacityRamp => Some(IrEase::LinearOpacityRamp),
            Ease::ConstantSpeed { .. } => Some(IrEase::ConstantSpeed),
        }
    }

    fn time(&mut self, at: &NodeId, path: &str, bt: &BeatTime) -> Option<Ticks> {
        if !self.cut.knows(&bt.beat) {
            self.diags.push(d(Code::BeatMissing, at, format!("beat `{}` is not in the index", bt.beat)).path(path));
            return None;
        }
        match bt.resolve(&self.cut, self.fps) {
            Some(t) => Some(t),
            None => {
                let words = self.cut.record(&bt.beat).map_or(0, |r| r.words.len());
                let msg = if self.cut.seg(&bt.beat).is_none() {
                    format!("beat `{}` is dropped from the cut", bt.beat)
                } else {
                    format!("beat `{}` has {words} words", bt.beat)
                };
                self.diags.push(d(Code::TimeExpr, at, msg).path(path));
                None
            }
        }
    }

    fn dur(&self, d: Dur, speed: f64) -> Ticks {
        Ticks((d.ticks(self.fps).0 as f64 * speed).round() as i64)
    }

    fn beat_span(&self, beat: &BeatId) -> Option<Span> {
        self.cut.seg(beat).map(|s| Span { start: s.out_start, end: s.out_end() })
    }

    fn anchor(&mut self, at: &NodeId, beat: &BeatId, a: &Anchor) -> Option<IrAnchor> {
        let s = a.as_str();
        let Some(rec) = self.cut.record(beat) else { return Some(IrAnchor { name: a.clone(), zone: None }) };
        if let Some(z) = s.strip_prefix("zone:") {
            let zone = if z == "best" {
                let score = |f: &cue_contracts::index::FreeZone| {
                    let center_y = f.rect[1] + f.rect[3] * 0.5;
                    let portrait = self
                        .style()
                        .header
                        .template
                        .canvas
                        .split_once('x')
                        .and_then(|(w, h)| Some(w.parse::<u32>().ok()? < h.parse::<u32>().ok()?))
                        .unwrap_or(false);
                    f.area_pct * if portrait { 1.0 + (0.8 - center_y).max(0.) * 0.6 } else { 1.0 }
                };
                rec.free.iter().max_by(|x, y| score(x).total_cmp(&score(y)))
            } else {
                rec.free.iter().find(|f| f.name == z)
            };
            return match zone {
                Some(f) => Some(IrAnchor { name: a.clone(), zone: Some(f.rect) }),
                None => {
                    let alts: Vec<String> = rec
                        .free
                        .iter()
                        .map(|f| format!("zone:{}", f.name))
                        .chain(["frame.center".to_owned()])
                        .collect();
                    self.diags.push(
                        d(Code::UnresolvedAnchor, at, format!("{s}: beat {beat} has no such free zone"))
                            .path("anchor")
                            .alternatives(alts),
                    );
                    None
                }
            };
        }
        if s == "frame.center" {
            return Some(IrAnchor { name: a.clone(), zone: None });
        }
        let tracked = s.starts_with("subject") || s.starts_with("prop.");
        if tracked && !rec.anchors.iter().any(|x| x == a) {
            let mut alts: Vec<String> = rec.anchors.iter().map(ToString::to_string).collect();
            alts.push("frame.center".into());
            alts.push("zone:best".into());
            let where_ = self
                .cut
                .segs
                .iter()
                .filter(|sg| self.cut.record(&sg.beat).is_some_and(|r| r.anchors.iter().any(|x| x == a)))
                .map(|sg| sg.beat.to_string())
                .take(6)
                .collect::<Vec<_>>();
            let tail = if where_.is_empty() {
                String::from("; it is tracked in no beat")
            } else {
                format!("; tracked in {}", where_.join(", "))
            };
            self.diags.push(
                d(Code::UnresolvedAnchor, at, format!("{at}: {s} not tracked in {beat}{tail}"))
                    .path("anchor")
                    .did_you_mean(closest(s, alts.iter().map(String::as_str)))
                    .alternatives(alts),
            );
            return None;
        }
        Some(IrAnchor { name: a.clone(), zone: None })
    }

    fn preset(
        &mut self,
        at: &NodeId,
        which: &str,
        name: &str,
        span: Span,
        speed: f64,
        check_template: bool,
    ) -> Option<IrPreset> {
        let (lib, allowed) = if which == "in" {
            (self.cx.lib.ins.get(name), &self.style().header.motion.in_out.in_)
        } else {
            (self.cx.lib.outs.get(name), &self.style().header.motion.in_out.out)
        };
        let ok_template = self.raw || !check_template || allowed.iter().any(|n| n.as_str() == name);
        match (lib, ok_template) {
            (Some(p), true) => {
                let dur = Ticks((f64::from(p.frames) * 8000.0 * speed).round() as i64); // 30 fps frames → ticks
                let start = if which == "in" { span.start } else { span.end - dur };
                Some(IrPreset { name: name.to_owned(), start, dur, curve: p.curve.clone(), props: p.props.clone() })
            }
            _ => {
                let names: Vec<String> = if check_template && !self.raw {
                    allowed.iter().map(ToString::to_string).collect()
                } else if which == "in" {
                    self.cx.lib.ins.keys().cloned().collect()
                } else {
                    self.cx.lib.outs.keys().cloned().collect()
                };
                self.diags.push(
                    d(Code::BadValue, at, format!("`{which}` preset `{name}` is not available here"))
                        .path(which)
                        .did_you_mean(closest(name, names.iter().map(String::as_str)))
                        .alternatives(names),
                );
                None
            }
        }
    }

    fn fill(&mut self, at: &NodeId, f: &FillRef) -> Option<IrFill> {
        match f {
            FillRef::Token { token } => self.token(at, "fill", token.as_str()).map(IrFill::Colour),
            FillRef::Material { name } => self.material(at, name.as_str()).map(|(n, m)| IrFill::Material(n, m)),
        }
    }

    fn value(v: &cue_contracts::doc::node::AnimValue) -> IrValue {
        use cue_contracts::doc::node::AnimValue as A;
        match v {
            A::Num { v } => IrValue::Num(*v),
            A::Rel { dx, dy } => IrValue::Rel { dx: *dx, dy: *dy },
            A::Anchor { anchor } => IrValue::Anchor(anchor.clone()),
        }
    }

    /// Resolve a pivot or socket `part.point` against the part set.
    fn point(&mut self, at: &NodeId, set: Option<&PartSet>, p: &cue_contracts::ids::PointRef) -> Option<[f64; 2]> {
        let set = set?;
        let (part, point) = p.as_str().split_once('.')?;
        match set.point(part, point) {
            Some(pt) => Some(pt.at),
            None => {
                let all: Vec<String> = set
                    .parts
                    .iter()
                    .flat_map(|pd| {
                        pd.pivots.iter().chain(pd.sockets.iter()).map(move |x| format!("{}.{}", pd.name, x.name))
                    })
                    .collect();
                self.diags.push(
                    d(Code::PivotMissing, at, format!("`{p}` is not a pivot or socket of {}", set.id))
                        .did_you_mean(closest(p.as_str(), all.iter().map(String::as_str)))
                        .alternatives(all),
                );
                None
            }
        }
    }

    #[allow(clippy::too_many_lines)]
    fn node(&mut self, n: &Node, beat: &BeatId, authored: bool, look_role: Option<&str>) -> Option<IrNode> {
        let at = &n.id;
        let before = self.diags.errors().count();
        let beat_span = self.beat_span(beat);
        let Some(beat_span) = beat_span else {
            if self.cut.knows(beat) {
                // the beat is dropped from the cut: its nodes compile to nothing, by design
                return None;
            }
            self.diags.push(d(Code::BeatMissing, at, format!("beat `{beat}` is not in the index")));
            return None;
        };
        let speed = n.style.speed.map_or(1.0, cue_contracts::doc::values::Speed::duration_scale);
        let start = match &n.timing.at {
            Some(t) => self.time(at, "at", t).unwrap_or(beat_span.start),
            None => beat_span.start,
        };
        let end = match &n.timing.until {
            Some(t) => self.time(at, "until", t).unwrap_or(beat_span.end),
            None => beat_span.end,
        };
        if end <= start {
            self.diags.push(d(Code::TimeExpr, at, "the node ends before it starts").path("until"));
        }
        let span = Span { start, end: end.max(start) };

        // placement
        let anchor = match &n.place.anchor {
            Some(a) => self.anchor(at, beat, a),
            None => None,
        };
        let z = match (n.place.z, n.place.side, n.place.band) {
            (Some(z), _, _) => z.z(),
            (None, Some(Side::Behind), _) => -0.05,
            (None, Some(Side::Front), _) => 0.05,
            (None, None, Some(b)) => b.anchor_z(),
            // an fx pass with no depth grades the whole stack: it sits over everything
            (None, None, None) if matches!(n.body, NodeBody::Fx { .. }) => Band::Air.range().1,
            (None, None, None) => Band::Front.range().0,
        };
        // the matte must be stable wherever text sits behind it (01 §15)
        let web_behind = if let NodeBody::Component { use_, .. } = &n.body {
            self.cx
                .registry
                .components
                .get(use_.as_str())
                .is_some_and(|(c, _)| c.web.is_some() && c.sides.contains(&Side::Behind))
        } else {
            false
        };
        if (web_behind || n.place.side == Some(Side::Behind))
            && let (Some(rec), Some(seg)) = (self.cut.record(beat), self.cut.seg(beat))
        {
            for u in &rec.matte_unstable {
                let us = seg.map(Ticks::from_secs_f64(u.start));
                let ue = seg.map(Ticks::from_secs_f64(u.end));
                if us < span.end && ue > span.start {
                    self.diags.push(
                        d(Code::MatteUnstable, at, format!("{beat}, {:.1}–{:.1}s", us.as_secs_f64(), ue.as_secs_f64()))
                            .path("side")
                            .alternatives(vec!["front".into(), "zone:best".into()]),
                    );
                    break;
                }
            }
        }

        // style
        // an instance without its own material takes its component's (kit pieces inherit it)
        let comp_material = match &n.body {
            NodeBody::Component { use_, .. } => {
                self.cx.registry.components.get(use_.as_str()).and_then(|(c, _)| c.material.clone())
            }
            _ => None,
        };
        let material = match n.style.material.as_ref().or(comp_material.as_ref()) {
            Some(m) => self.material(at, m.as_str()),
            None => None,
        };
        let tint = match &n.style.tint {
            Some(t) => self.token(at, "tint", t.as_str()),
            None => None,
        };
        let comp = crate::ir::IrComp {
            blend: n.style.blend,
            bloom_tint: match &n.style.bloom_tint {
                Some(t) => self.token(at, "bloom-tint", t.as_str()),
                None => None,
            },
            tracking: n.style.tracking,
            shadow: match (n.style.shadow_blur, n.style.shadow_alpha, n.style.shadow_offset) {
                (None, None, None) => None,
                (b, a, o) => Some(crate::ir::IrShadow {
                    blur: b.unwrap_or(0.012),
                    alpha: a.unwrap_or(0.55),
                    offset: o.unwrap_or([0.0, -0.006]),
                }),
            },
            matte: n.style.matte_of.clone().zip(n.style.matte),
        };
        let look = match &n.style.look {
            Some(l) => match self.cx.lib.looks.get(l.as_str()) {
                Some(look) => Some(look.clone()),
                None => {
                    let names: Vec<String> = self.cx.lib.looks.keys().cloned().collect();
                    self.diags.push(
                        d(Code::BadValue, at, format!("look `{l}` is not in the library"))
                            .path("look")
                            .did_you_mean(closest(l.as_str(), names.iter().map(String::as_str)))
                            .alternatives(names),
                    );
                    None
                }
            },
            None => None,
        };
        let default_role = match &n.body {
            NodeBody::Text { .. } => "primary-text",
            NodeBody::Plate { .. } | NodeBody::Prop { .. } | NodeBody::Part { .. } | NodeBody::Matte { .. } => "media",
            _ => "container",
        };
        let role = look_role.unwrap_or(default_role);
        let look_role = look.as_ref().and_then(|l| l.role.get(role).cloned());
        let enter = match (&n.style.in_, &look_role) {
            (Some(p), _) => self.preset(at, "in", p.as_str(), span, speed, authored),
            (None, Some(lr)) => self.preset(at, "in", &lr.in_, span, speed, false),
            (None, None) => None,
        };
        let exit = match (&n.style.out, &look_role) {
            (Some(p), _) => self.preset(at, "out", p.as_str(), span, speed, authored),
            (None, Some(lr)) => self.preset(at, "out", &lr.out, span, speed, false),
            (None, None) => None,
        };

        // kind
        let mut part_set: Option<PartSet> = None;
        let mut children: Vec<IrNode> = Vec::new();
        let kind = match &n.body {
            NodeBody::Matte { of } => {
                let (src_name, _) = of.split_once('.').unwrap_or((of.as_str(), ""));
                match self.doc.timeline.sources.iter().find(|s| s.name == src_name) {
                    Some(src) => {
                        Some(IrKind::Matte { source: src.name.clone(), media: src.media.clone(), src_in: src.in_ })
                    }
                    None => {
                        let names: Vec<String> =
                            self.doc.timeline.sources.iter().map(|s| format!("{}.person", s.name)).collect();
                        self.diags.push(
                            d(Code::UnresolvedAnchor, at, format!("matte source `{src_name}` is not in the timeline"))
                                .path("of")
                                .alternatives(names),
                        );
                        None
                    }
                }
            }
            NodeBody::Plate { image, light } => {
                let img = self.image(at, image);
                let light = match light {
                    LightRef::None => Some(None),
                    LightRef::Preset { name } => match self.cx.lib.lights.get(name.as_str()) {
                        Some(l) => Some(Some((name.to_string(), l.clone()))),
                        None => {
                            let names: Vec<String> = self.cx.lib.lights.keys().cloned().collect();
                            self.diags.push(
                                d(Code::BadValue, at, format!("light preset `{name}` is not in the library"))
                                    .path("light")
                                    .did_you_mean(closest(name.as_str(), names.iter().map(String::as_str)))
                                    .alternatives(names),
                            );
                            None
                        }
                    },
                };
                match (img, light) {
                    (Some(image), Some(light)) => Some(IrKind::Plate { image, light }),
                    _ => None,
                }
            }
            NodeBody::Prop { image, shadow } => {
                self.image(at, image).map(|image| IrKind::Prop { image, shadow: shadow.clone() })
            }
            NodeBody::Part { set, name } => match self.cx.res.part_set(set) {
                Some(ps) => {
                    let found = ps.parts.iter().find(|p| &p.name == name).cloned();
                    let out = match found {
                        Some(p) => Some(IrKind::Part {
                            set: set.clone(),
                            part: name.clone(),
                            z_in_set: p.z,
                            texture: p.texture,
                            silhouette: p.silhouette,
                        }),
                        None => {
                            let names: Vec<String> = ps.parts.iter().map(|p| p.name.to_string()).collect();
                            self.diags.push(
                                d(Code::PartMissing, at, format!("part `{name}` is not in {set}"))
                                    .path("name")
                                    .did_you_mean(closest(name.as_str(), names.iter().map(String::as_str)))
                                    .alternatives(names),
                            );
                            None
                        }
                    };
                    part_set = Some(ps);
                    out
                }
                None => {
                    self.diags.push(d(Code::ResMissing, at, format!("part set {set} does not resolve")).path("set"));
                    None
                }
            },
            NodeBody::Text { role, slot, highlight, glyphs } => {
                let mut k = self.text_kind(at, role.as_str(), slot.clone(), highlight.clone(), None);
                if !glyphs.is_plain()
                    && let Some(IrKind::Text { glyphs: g, .. }) = &mut k
                {
                    *g = self.glyphs(at, beat, glyphs);
                }
                k
            }
            NodeBody::Shape { source, vector } => {
                let stroke = vector.stroke.as_ref().and_then(|t| self.token(at, "stroke", t.as_str()));
                let fill = vector.fill.as_ref().and_then(|t| self.token(at, "fill", t.as_str()));
                match source {
                    ShapeSource::Generator { generator, dials } => Some(IrKind::Shape {
                        generator: Some((*generator, dials.clone())),
                        import: None,
                        start: [0.0, 0.0],
                        segments: vec![],
                        stroke,
                        fill,
                        vector: vector.clone(),
                        head: false,
                    }),
                    ShapeSource::Import { res } => match self.cx.res.vector(res) {
                        Some(r) => Some(IrKind::Shape {
                            generator: None,
                            import: Some(r),
                            start: [0.0, 0.0],
                            segments: vec![],
                            stroke,
                            fill,
                            vector: vector.clone(),
                            head: false,
                        }),
                        None => {
                            self.diags.push(d(Code::ResMissing, at, format!("{res} does not resolve")).path("import"));
                            None
                        }
                    },
                    ShapeSource::Segments { segments } => Some(IrKind::Shape {
                        generator: None,
                        import: None,
                        start: [0.0, 0.0],
                        segments: segments.clone(),
                        stroke,
                        fill,
                        vector: vector.clone(),
                        head: false,
                    }),
                }
            }
            NodeBody::Group { arrange } => {
                for c in &n.children {
                    if let Some(ch) = self.node(c, beat, authored, None) {
                        children.push(ch);
                    }
                }
                if let Some(a) = arrange {
                    self.deal(at, a, authored, &mut children);
                }
                Some(IrKind::Group)
            }
            NodeBody::Light(l) => {
                let preset = match &l.preset {
                    Some(p) => match self.cx.lib.lights.get(p.as_str()) {
                        Some(lp) => Some(lp.clone()),
                        None => {
                            self.diags.push(
                                d(Code::BadValue, at, format!("light preset `{p}` is not in the library"))
                                    .path("preset"),
                            );
                            None
                        }
                    },
                    None => None,
                };
                if l.kind == LightKind::Rim && l.aim.is_some() {
                    self.diags
                        .push(d(Code::BadValue, at, "a rim light follows the matte edge; it takes no aim").path("aim"));
                }
                Some(IrKind::Light { light: l.clone(), preset })
            }
            NodeBody::Fx { fx, amount, on, params } => {
                // `halation` is the glue pass's own bloom; every other fx is a shader pass
                let shader = if fx.as_str() == "halation" { None } else { self.shader(at, "kind", fx, params) };
                if fx.as_str() != "halation" && shader.is_none() {
                    None
                } else {
                    Some(IrKind::Fx {
                        fx: fx.to_string(),
                        amount: amount.unwrap_or(1.0),
                        on: on.unwrap_or(cue_contracts::doc::node::Region::All),
                        shader,
                    })
                }
            }
            NodeBody::View { of, zoom, radius, border, border_width } => {
                let border = border.as_ref().and_then(|t| self.token(at, "border", t.as_str()));
                self.anchor(at, beat, of).map(|of| IrKind::View {
                    of,
                    zoom: zoom.unwrap_or(1.0),
                    radius: radius.unwrap_or(0.02),
                    border,
                    border_width: border_width.unwrap_or(if border.is_some() { 0.004 } else { 0.0 }),
                })
            }
            NodeBody::Component { use_, slots, dials } => {
                let look_name = n.style.look.as_ref().map(ToString::to_string);
                self.instance(n, beat, use_.as_str(), slots, dials, look_name.as_deref(), &mut children)
            }
            NodeBody::Camera(_) | NodeBody::Transition(_) | NodeBody::Audio { .. } => {
                // handled at the beat / document level
                return None;
            }
        };

        // motion
        let mut motions = Vec::new();
        for (i, m) in n.motion.iter().enumerate() {
            let path = format!("motion[{i}]");
            let mstart = match &m.at {
                Some(t) => self.time(at, &path, t).unwrap_or(span.start),
                None => span.start,
            };
            let id = at.as_str();
            let im = match &m.kind {
                MotionKind::Animate { prop, from, to, ease, over } => {
                    self.ease(at, &path, ease, authored).map(|e| IrMotion::Animate {
                        prop: *prop,
                        from: from.as_ref().map(Self::value),
                        to: Self::value(to),
                        ease: e,
                        start: mstart,
                        dur: self.dur(*over, speed),
                    })
                }
                MotionKind::Spring { prop, to, stiffness, damping, mass, velocity } => Some(IrMotion::Spring {
                    prop: *prop,
                    to: Self::value(to),
                    spring: crate::library::Spring { stiffness: *stiffness, damping: *damping, mass: *mass },
                    velocity: *velocity,
                    start: mstart,
                }),
                MotionKind::Wiggle { prop, freq, amp, octaves } => Some(IrMotion::Wiggle {
                    prop: *prop,
                    freq: *freq,
                    amp: *amp,
                    octaves: *octaves,
                    seed: seed(id, &format!("wiggle.{prop:?}")),
                }),
                MotionKind::FollowPath { path: p, orient, ease, over } => {
                    self.ease(at, &path, ease, authored).map(|e| IrMotion::FollowPath {
                        path: p.clone(),
                        orient: *orient,
                        ease: e,
                        start: mstart,
                        dur: self.dur(*over, speed),
                    })
                }
                MotionKind::Track { prop, anchor, lag, stiffness } => self
                    .anchor(at, beat, anchor)
                    .map(|_| IrMotion::Track { prop: *prop, anchor: anchor.clone(), lag: *lag, stiffness: *stiffness }),
                MotionKind::Rig(rv) => {
                    let rig_dur = Ticks((12.0 * 8000.0 * speed) as i64); // 12 frames at 30 fps
                    match rv {
                        RigVerb::Hinge { pivot, angle, ease } => {
                            let p = self.point(at, part_set.as_ref(), pivot);
                            let e = self.ease(at, &path, ease, authored);
                            match (p, e) {
                                (Some(pivot), Some(ease)) => {
                                    Some(IrMotion::Hinge { pivot, angle: *angle, ease, start: mstart, dur: rig_dur })
                                }
                                _ => None,
                            }
                        }
                        RigVerb::Float { amp, freq } => {
                            Some(IrMotion::Float { amp: *amp, freq: *freq, seed: seed(id, "float") })
                        }
                        RigVerb::SnapToSocket { from, to, ease } => {
                            let a = self.point(at, part_set.as_ref(), from);
                            let b = self.point(at, part_set.as_ref(), to);
                            let e = self.ease(at, &path, ease, authored);
                            match (a, b, e) {
                                (Some(from), Some(to), Some(ease)) => {
                                    Some(IrMotion::SnapToSocket { from, to, ease, start: mstart, dur: rig_dur })
                                }
                                _ => None,
                            }
                        }
                        RigVerb::MaskFill { gradient, level, edge, ease } => {
                            let g0 = self.fill(at, &gradient[0]);
                            let g1 = self.fill(at, &gradient[1]);
                            let e = self.ease(at, &path, ease, authored);
                            let dur = Ticks((span.end.0 - mstart.0).max(0));
                            match (g0, g1, e) {
                                (Some(a), Some(b), Some(ease)) => Some(IrMotion::MaskFill {
                                    gradient: [a, b],
                                    level: level.clone(),
                                    edge: *edge,
                                    ease,
                                    start: mstart,
                                    dur,
                                    seed: seed(id, "mask_fill"),
                                }),
                                _ => None,
                            }
                        }
                        RigVerb::SplitWipe { axis, at: div, a, b, ease } => {
                            let fa = self.fill(at, a);
                            let fb = self.fill(at, b);
                            let e = self.ease(at, &path, ease, authored);
                            match (fa, fb, e) {
                                (Some(a), Some(b), Some(ease)) => Some(IrMotion::SplitWipe {
                                    axis: *axis,
                                    at: *div,
                                    a,
                                    b,
                                    ease,
                                    start: mstart,
                                    dur: rig_dur,
                                }),
                                _ => None,
                            }
                        }
                    }
                }
            };
            if let Some(im) = im {
                motions.push(im);
            }
        }

        let surface = self.surface(at, &n.surface);
        if self.diags.errors().count() > before {
            return None;
        }
        let kind = kind?;
        let mut node = IrNode {
            id: n.id.clone(),
            beat: beat.clone(),
            kind,
            z,
            side: n.place.side,
            anchor,
            offset: n.place.offset.unwrap_or([0.0, 0.0]),
            scale: n.place.scale.unwrap_or(1.0),
            rotation: n.place.rotation.unwrap_or(0.0),
            tilt: n.place.tilt.unwrap_or(0.0),
            opacity: n.place.opacity.unwrap_or(1.0),
            size: n.place.size,
            lag: n.place.lag.unwrap_or(0.08),
            follow_rotation: n.place.follow_rotation,
            span,
            enter,
            exit,
            speed,
            material,
            tint,
            glow: n.style.glow.unwrap_or(0.0),
            blur: n.style.blur.unwrap_or(0.0),
            comp,
            surface,
            motions,
            children,
            hash: ContentHash::of(b""),
        };
        node.hash = node_hash(&node);
        if let Some(out) = self.kit_out.take() {
            let role = at.role().to_owned();
            for p in out.pieces {
                if let Some(c) = self.kit_piece(&node, &role, p) {
                    node.children.push(c);
                }
            }
            node.hash = node_hash(&node);
        }
        Some(node)
    }

    /// Resolve a shader by name: a core library `.wgsl` or `@plugin:<name>` from the space's
    /// or template's `plugins/` folder (v1 §2.3).
    fn shader(
        &mut self,
        at: &NodeId,
        path: &str,
        r: &cue_contracts::doc::node::ShaderRef,
        params: &[f64],
    ) -> Option<crate::ir::IrShader> {
        let found = match r.plugin() {
            Some(p) => self.cx.res.template_file(&format!("plugins/{p}.wgsl")).map(|x| (x.path, x.hash)),
            None => self.cx.lib.shaders.get(r.as_str()).cloned(),
        };
        match found {
            Some((path, hash)) => {
                Some(crate::ir::IrShader { name: r.to_string(), path, hash, params: params.to_vec() })
            }
            None => {
                let names: Vec<String> = self.cx.lib.shaders.keys().cloned().collect();
                self.diags.push(
                    d(Code::BadValue, at, format!("shader `{r}` is not in the library or the plugins folder"))
                        .path(path)
                        .did_you_mean(closest(r.name(), names.iter().map(String::as_str)))
                        .alternatives(names),
                );
                None
            }
        }
    }

    /// Deal a group's children as cards: each gets a `Deal` motion, in document order, a
    /// stagger apart, and sits a hair in front of the card before it.
    fn deal(&mut self, at: &NodeId, a: &cue_contracts::doc::node::Arrange, authored: bool, cards: &mut [IrNode]) {
        let fps = self.fps;
        let curve = match &a.curve {
            Some(c) => self.curve(at, "curve", c.as_str(), authored),
            None => self.curve(at, "curve", "snap-settle", false),
        };
        let Some(curve) = curve else { return };
        let stagger = a.stagger.map_or(Ticks::from_secs_f64(0.06), |d| d.ticks(fps));
        let count = cards.len() as u32;
        for (i, c) in cards.iter_mut().enumerate() {
            let i = i as u32;
            // a diorama drifts the whole time it is on screen unless told otherwise
            let dur = match (a.over, a.kind) {
                (Some(d), _) => d.ticks(fps),
                (None, cue_contracts::doc::node::ArrangeKind::Diorama) => c.span.end - c.span.start,
                (None, _) => Ticks::from_secs_f64(0.7),
            };
            c.z += f64::from(i) * 0.002;
            c.motions.push(IrMotion::Deal {
                kind: a.kind,
                index: i,
                count,
                spread: a.spread.unwrap_or(1.0),
                ease: IrEase::Curve(curve.clone()),
                start: c.span.start + Ticks(stagger.0 * i64::from(i)),
                dur,
                seed: seed(c.id.as_str(), "deal"),
            });
            c.hash = node_hash(c);
        }
    }

    /// Resolve a node's surface stack.
    fn surface(&mut self, at: &NodeId, s: &cue_contracts::doc::node::Surface) -> crate::ir::IrSurface {
        let map = s.mask_map.as_ref().and_then(|r| self.image(at, &ImageRef::Res { res: r.clone() }));
        crate::ir::IrSurface {
            spin: s.spin.unwrap_or(0.0),
            deform: s.deform.map(|k| (k, s.deform_amount.unwrap_or(0.5))),
            mask: s.mask.map(|kind| crate::ir::IrMask {
                kind,
                amount: s.mask_amount.unwrap_or(1.0),
                angle: s.mask_angle.unwrap_or(0.0),
                feather: s.mask_feather.unwrap_or(0.04),
                map,
            }),
            shader: s.shader.as_ref().and_then(|r| self.shader(at, "shader", r, &s.params)),
        }
    }

    /// Resolve a text node's glyph layout.
    fn glyphs(
        &mut self,
        at: &NodeId,
        beat: &BeatId,
        g: &cue_contracts::doc::node::Glyphs,
    ) -> Option<crate::ir::IrGlyphs> {
        use cue_contracts::doc::node::{GlyphFinish, GlyphPath, GlyphUnit};
        let around = match &g.around {
            Some(a) => Some(self.anchor(at, beat, a)?),
            None => None,
        };
        let path = g.path.unwrap_or(GlyphPath::Line);
        Some(crate::ir::IrGlyphs {
            path,
            around,
            per: g.per.unwrap_or(if path == GlyphPath::Line { GlyphUnit::Block } else { GlyphUnit::Glyph }),
            stagger: g.stagger.unwrap_or(0.035),
            radius: g.radius,
            sweep: g.sweep.unwrap_or(150.0),
            lean: g.lean.unwrap_or(17.5),
            finish: g.finish.unwrap_or(GlyphFinish::Ink),
        })
    }

    /// Resolve a text role into a typed text payload (`E_ROLE_MISSING` when absent).
    fn text_kind(
        &mut self,
        at: &NodeId,
        role: &str,
        text: String,
        highlight: Option<String>,
        kit: Option<crate::ir::TextKit>,
    ) -> Option<IrKind> {
        let found = self
            .style()
            .header
            .type_
            .roles
            .iter()
            .find(|(k, _)| k.to_string() == role)
            .map(|(k, s)| (k.clone(), s.clone()));
        match found {
            Some((key, spec)) => {
                let font = FontSpec::parse(&spec).ok();
                let fallbacks = self.style().header.type_.fallbacks.get(&key).cloned().unwrap_or_default();
                // a highlight is set in the template's keyword role, at the low end of its scale
                let accent = highlight.as_ref().and_then(|_| {
                    let ty = &self.style().header.type_;
                    let kw = ty.keyword.as_ref()?;
                    let spec = ty.roles.get(&kw.role)?;
                    Some(crate::ir::TextAccent {
                        font: FontSpec::parse(spec).ok()?,
                        fallbacks: ty.fallbacks.get(&kw.role).cloned().unwrap_or_default(),
                        scale: kw.scale[0].clamp(1.0, 3.0),
                    })
                });
                font.map(|font| IrKind::Text {
                    role: role.to_owned(),
                    font,
                    fallbacks,
                    text,
                    highlight,
                    accent,
                    kit,
                    glyphs: None,
                })
            }
            None => {
                let names: Vec<String> = self.style().header.type_.roles.keys().map(ToString::to_string).collect();
                self.diags.push(
                    d(Code::RoleMissing, at, format!("E_ROLE_MISSING({role})"))
                        .path("role")
                        .did_you_mean(closest(role, names.iter().map(String::as_str)))
                        .alternatives(names),
                );
                None
            }
        }
    }

    /// One laid-out kit piece as a child of its instance: the instance's anchor, span, speed
    /// and material, with the piece's offset, motions and tokens.
    fn kit_piece(&mut self, inst: &IrNode, role: &str, p: crate::kit::Piece) -> Option<IrNode> {
        use crate::kit::{Body, Mo};
        let beat = inst.beat.clone();
        let id_s = match p.idx {
            Some(i) => format!("{beat}.{role}-{}.{}", p.name, i + 1),
            None => format!("{beat}.{role}-{}", p.name),
        };
        let id = NodeId::parse(&id_s).ok()?;
        let at = inst.id.clone();
        let kind = match p.body {
            Body::Shape { start, segments, stroke, fill, vector, head } => IrKind::Shape {
                generator: None,
                import: None,
                start,
                segments,
                stroke: stroke.and_then(|t| self.token(&at, "stroke", t)),
                fill: fill.and_then(|t| self.token(&at, "fill", t)),
                vector,
                head,
            },
            Body::Text { role: r, text, kit } => self.text_kind(&at, r, text, None, kit)?,
            Body::Image { res, shadow } => {
                let Ok(rr) = ResRef::parse(&res) else {
                    self.diags
                        .push(d(Code::BadValue, &at, format!("{res:?} is not a resource (@res:…)")).path("slots"));
                    return None;
                };
                let image = self.image(&at, &ImageRef::Res { res: rr })?;
                let shadow = if shadow { Shadow::Auto } else { Shadow::None { reason: "flush in its frame".into() } };
                IrKind::Prop { image, shadow }
            }
            Body::Draw(k) => IrKind::Kit(k),
        };
        let tint = match p.tint {
            Some(t) => Some(self.token(&at, "tint", t)?),
            None => None,
        };
        let speed = inst.speed;
        let start = inst.span.start;
        let t = |s: f64| start + Ticks::from_secs_f64(s * speed);
        let dur = |s: f64| Ticks::from_secs_f64(s * speed);
        let mut motions = Vec::new();
        for m in p.motions {
            motions.push(match m {
                Mo::Anim { prop, from, to, curve, at: a, dur: d } => IrMotion::Animate {
                    prop,
                    from,
                    to,
                    ease: IrEase::Curve(curve.to_owned()),
                    start: t(a),
                    dur: dur(d),
                },
                Mo::Steady { prop, from, to, at: a, dur: d } => IrMotion::Animate {
                    prop,
                    from: Some(IrValue::Num(from)),
                    to: IrValue::Num(to),
                    ease: IrEase::ConstantSpeed,
                    start: t(a),
                    dur: dur(d),
                },
                Mo::Spring { prop, to, spring, at: a } => match self.cx.lib.springs.get(spring) {
                    Some(s) => IrMotion::Spring { prop, to: IrValue::Num(to), spring: *s, velocity: 0.0, start: t(a) },
                    None => {
                        self.diags.push(d(Code::BadValue, &at, format!("spring `{spring}` is not in the library")));
                        continue;
                    }
                },
                Mo::Wiggle { prop, freq, amp, octaves } => {
                    IrMotion::Wiggle { prop, freq, amp, octaves, seed: seed(&id_s, &format!("wiggle.{prop:?}")) }
                }
            });
        }
        let mut node = IrNode {
            id,
            beat,
            kind,
            z: inst.z + p.dz,
            side: inst.side,
            anchor: inst.anchor.clone(),
            offset: [inst.offset[0] + p.offset[0], inst.offset[1] + p.offset[1]],
            scale: inst.scale * p.scale,
            rotation: inst.rotation + p.rotation,
            tilt: inst.tilt,
            opacity: inst.opacity * p.opacity,
            size: p.size,
            lag: inst.lag,
            follow_rotation: inst.follow_rotation,
            span: inst.span,
            enter: None,
            exit: None,
            speed,
            material: inst.material.clone(),
            tint,
            glow: p.glow,
            blur: p.blur,
            comp: crate::ir::IrComp::default(),
            surface: crate::ir::IrSurface::default(),
            motions,
            children: Vec::new(),
            hash: ContentHash::of(b""),
        };
        node.hash = node_hash(&node);
        Some(node)
    }

    fn image(&mut self, at: &NodeId, r: &ImageRef) -> Option<ResolvedRes> {
        match self.cx.res.image(r) {
            Some(x) => Some(x),
            None => {
                let s = match r {
                    ImageRef::Res { res } => res.to_string(),
                    ImageRef::Asset { asset } => asset.to_string(),
                };
                self.diags.push(d(Code::ResMissing, at, format!("{s} does not resolve")).path("res"));
                None
            }
        }
    }

    /// Instantiate a component: bind slots and dials, rebuild each layer as a scene node with
    /// a stable child id (`<beat>.<role>-<layer>[.<n>]`), and resolve it.
    #[allow(clippy::too_many_arguments)]
    fn instance(
        &mut self,
        n: &Node,
        beat: &BeatId,
        use_: &str,
        slots: &BTreeMap<String, SlotValue>,
        dials: &BTreeMap<String, f64>,
        look: Option<&str>,
        out: &mut Vec<IrNode>,
    ) -> Option<IrKind> {
        let at = &n.id;
        let enabled = self.raw || self.style().header.components.enable.iter().any(|c| c.as_str() == use_);
        let Some((comp, src)) = self.cx.registry.components.get(use_).cloned().filter(|_| enabled) else {
            let names: Vec<String> = if self.raw {
                self.cx.registry.components.keys().cloned().collect()
            } else {
                self.style().header.components.enable.iter().map(ToString::to_string).collect()
            };
            self.diags.push(
                d(Code::NotEnabled, at, format!("component `{use_}` is not enabled in this space"))
                    .path("use")
                    .did_you_mean(closest(use_, names.iter().map(String::as_str)))
                    .alternatives(names),
            );
            return None;
        };
        // slots
        for k in slots.keys() {
            if !comp.slots.iter().any(|s| &s.name == k) {
                self.diags.push(
                    d(Code::SlotUnknown, at, format!("`{use_}` has no slot `{k}`"))
                        .path(format!("slots.{k}"))
                        .did_you_mean(closest(k, comp.slots.iter().map(|s| s.name.as_str())))
                        .alternatives(comp.slots.iter().map(|s| s.name.clone()).collect()),
                );
            }
        }
        let mut bound: BTreeMap<String, SlotValue> = BTreeMap::new();
        for s in &comp.slots {
            match (slots.get(&s.name), &s.default) {
                (Some(v), _) => {
                    if let (SlotKind::List { .. }, SlotValue::List(items)) = (&s.kind, v) {
                        let n_items = u32::try_from(items.len()).unwrap_or(u32::MAX);
                        if s.min.is_some_and(|m| n_items < m) || s.max.is_some_and(|m| n_items > m) {
                            self.diags.push(
                                d(
                                    Code::BadValue,
                                    at,
                                    format!(
                                        "slot `{}` takes {}..{} items, got {n_items}",
                                        s.name,
                                        s.min.unwrap_or(0),
                                        s.max.unwrap_or(u32::MAX)
                                    ),
                                )
                                .path(format!("slots.{}", s.name)),
                            );
                        }
                    }
                    bound.insert(s.name.clone(), v.clone());
                }
                (None, Some(def)) => {
                    bound.insert(s.name.clone(), SlotValue::One(def.clone()));
                }
                (None, None) if s.optional => {}
                (None, None) => {
                    self.diags.push(
                        d(Code::MissingField, at, format!("`{use_}` needs slot `{}`", s.name))
                            .path(format!("slots.{}", s.name)),
                    );
                }
            }
        }
        // dials: numeric values clamp into range (W_DIAL_CLAMPED); text dials keep defaults
        let mut nums: BTreeMap<String, f64> = BTreeMap::new();
        let mut texts: BTreeMap<String, String> = BTreeMap::new();
        for k in dials.keys() {
            if !comp.dials.iter().any(|x| &x.name == k) {
                self.diags.push(
                    d(Code::DialUnknown, at, format!("`{use_}` has no dial `{k}`"))
                        .path(format!("dials.{k}"))
                        .did_you_mean(closest(k, comp.dials.iter().map(|x| x.name.as_str()))),
                );
            }
        }
        let beat_secs = self.beat_span(beat).map_or(1.0, |s| (s.end - s.start).as_secs_f64());
        for dd in &comp.dials {
            match (&dd.kind, &dd.default) {
                (DialKind::Range { range }, def) => {
                    let base = match def {
                        DialDefault::Num(v) => *v,
                        DialDefault::Text(_) => beat_secs, // "beat"
                    };
                    let v = dials.get(&dd.name).copied().unwrap_or(base);
                    let c = range.clamp(v);
                    if (c - v).abs() > 1e-12 {
                        self.diags.push(
                            d(
                                Code::WDialClamped,
                                at,
                                format!("dial `{}` = {v} clamped to {c} ({}..{})", dd.name, range.lo, range.hi),
                            )
                            .path(format!("dials.{}", dd.name)),
                        );
                    }
                    nums.insert(dd.name.clone(), c);
                }
                (_, DialDefault::Text(t)) => {
                    texts.insert(dd.name.clone(), t.clone());
                }
                (_, DialDefault::Num(v)) => {
                    nums.insert(dd.name.clone(), *v);
                }
            }
        }
        if self.diags.has_errors() {
            return None;
        }
        if let Some(web) = &comp.web {
            let Some(dir) = self.cx.registry.web_dirs.get(use_) else {
                self.diags.push(d(Code::BadValue, at, "web component has no registered scene".to_owned()));
                return None;
            };
            let Ok(bytes) = std::fs::read(dir.join(&web.entry)) else {
                self.diags.push(d(Code::BadValue, at, "missing scene.html".to_owned()));
                return None;
            };
            let mut controls = serde_json::json!(texts);
            for (key, value) in nums {
                controls[key] = serde_json::json!(value);
            }
            let behind = comp.sides.contains(&cue_contracts::doc::values::Side::Behind);
            return Some(IrKind::Web {
                dir: dir.clone(),
                digest: ContentHash::of(&bytes),
                config: serde_json::json!({"zones":self.cut.record(beat).map(|r|&r.free),"slots":bound,"dials":controls,"look":look}),
                behind,
                front: web.sandwich || !behind,
            });
        }
        // rebuild the layers from source
        let Ok(kdoc) = KdlDocument::parse_v2(&src) else { return None };
        let root = kdoc.nodes().first()?;
        let role = at.role().to_owned();
        let canvas = comp.origin == Origin::Canvas;
        let mut text_layers = 0usize;
        let mut layer_nodes: Vec<(KdlNode, Option<Repeat>)> = Vec::new();
        for c in root.children().map(KdlDocument::nodes).unwrap_or(&[]) {
            match c.name().value() {
                "layer" => layer_nodes.push((c.clone(), None)),
                "repeat" => {
                    let n_s = match c.get("n") {
                        Some(KdlValue::String(s)) => s.clone(),
                        Some(KdlValue::Integer(i)) => i.to_string(),
                        _ => String::from("1"),
                    };
                    let st = match c.get("stagger") {
                        Some(KdlValue::String(s)) => Some(s.clone()),
                        _ => None,
                    };
                    for l in c.children().map(KdlDocument::nodes).unwrap_or(&[]) {
                        layer_nodes.push((l.clone(), Some((n_s.clone(), st.clone()))));
                    }
                }
                "camera" if !self.instance_cameras.contains_key(beat) => {
                    let mut cx = Cx::new(&src);
                    let camnode = substitute(
                        c,
                        &Env {
                            fps: self.fps.as_f64(),
                            beat: beat_secs,
                            idx: None,
                            nums: &nums,
                            texts: &texts,
                            slots: &bound,
                        },
                        None,
                    );
                    let mut renamed = camnode.clone();
                    renamed.entries_mut().insert(0, KdlEntry::new(format!("{beat}.cam")));
                    if let Some(Node { body: NodeBody::Camera(cam), .. }) =
                        parse_node(&mut cx, &renamed, Some(beat), IdMode::Scene, None)
                    {
                        self.instance_cameras.insert(beat.clone(), cam);
                    }
                }
                _ => {}
            }
        }
        for (layer, rep) in layer_nodes {
            let args: Vec<String> = layer
                .entries()
                .iter()
                .filter(|e| e.name().is_none())
                .filter_map(|e| if let KdlValue::String(s) = e.value() { Some(s.clone()) } else { None })
                .collect();
            let (Some(lname), Some(kind)) = (args.first().cloned(), args.get(1).cloned()) else { continue };
            // an absent optional slot removes the layer when it is the layer's primary content,
            // and removes just the property otherwise
            let missing_slot = |e: &KdlEntry| -> bool {
                if let KdlValue::String(s) = e.value() {
                    s.trim().strip_prefix("slot.").is_some_and(|rest| {
                        let name: String =
                            rest.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_').collect();
                        !bound.contains_key(&name)
                    })
                } else {
                    false
                }
            };
            let primary = ["slot", "res", "set", "path", "segments", "import"];
            if layer.entries().iter().any(|e| e.name().is_some_and(|k| primary.contains(&k.value())) && missing_slot(e))
            {
                continue;
            }
            let mut layer = layer.clone();
            layer.entries_mut().retain(|e| !(e.name().is_some() && missing_slot(e)));
            let count = match &rep {
                Some((n_s, _)) => {
                    let env = Env {
                        fps: self.fps.as_f64(),
                        beat: beat_secs,
                        idx: None,
                        nums: &nums,
                        texts: &texts,
                        slots: &bound,
                    };
                    Expr::parse(n_s).ok().and_then(|e| e.eval(&env).ok()).unwrap_or(1.0).round().max(0.0) as u32
                }
                None => 1,
            };
            for i in 0..count {
                let idx = rep.as_ref().map(|_| i);
                let env =
                    Env { fps: self.fps.as_f64(), beat: beat_secs, idx, nums: &nums, texts: &texts, slots: &bound };
                let child_id = match idx {
                    Some(i) => format!("{beat}.{role}-{lname}.{}", i + 1),
                    None => format!("{beat}.{role}-{lname}"),
                };
                let mut node = substitute(&layer, &env, Some(&kind));
                node.set_name(kind.as_str());
                // `anchor="primary"`: the layer follows wherever the instance was placed
                let inst_anchor = n.place.anchor.as_ref().map_or("frame.center", |a| a.as_str()).to_owned();
                for e in node.entries_mut().iter_mut() {
                    if e.name().is_some_and(|k| k.value() == "anchor")
                        && matches!(e.value(), KdlValue::String(a) if a == "primary")
                    {
                        e.set_value(inst_anchor.clone());
                    }
                }
                let entries = node.entries_mut();
                entries.retain(|e| e.name().is_some());
                entries.insert(0, KdlEntry::new(child_id.clone()));
                // stagger: shift the layer's start by i × stagger
                if let (Some((_, Some(st))), Some(i)) = (&rep, idx)
                    && let Some(step) = Expr::parse(st).ok().and_then(|e| e.eval(&env).ok())
                {
                    // every item starts inside the beat with ≥ 300 ms on screen
                    let fit = if count > 1 { ((beat_secs - 0.3) / f64::from(count - 1)).max(0.0) } else { step };
                    let off = step.min(fit) * f64::from(i);
                    if off > 0.0 && node.get("at").is_none() {
                        node.push(KdlEntry::new_prop("at", format!("{beat}+{:.4}s", off)));
                    }
                }
                let mut cx = Cx::new(&src);
                cx.canvas = canvas;
                cx.fps = self.fps;
                let parsed = parse_node(&mut cx, &node, Some(beat), IdMode::Scene, None);
                for mut dg in cx.diags.0 {
                    dg.message = format!("{use_}/{lname}: {}", dg.message);
                    dg.at = Some(at.to_string());
                    self.diags.push(dg);
                }
                let Some(mut typed) = parsed else { continue };
                if let (Some(l), true) = (look, typed.style.look.is_none()) {
                    typed.style.look = cue_contracts::ids::Name::parse(l).ok();
                }
                let lrole = if kind == "text" {
                    text_layers += 1;
                    if text_layers == 1 { "primary-text" } else { "secondary-text" }
                } else if matches!(kind.as_str(), "plate" | "prop" | "part") {
                    "media"
                } else {
                    "container"
                };
                if let Some(ir) = self.node(&typed, beat, false, Some(lrole)) {
                    out.push(ir);
                }
            }
        }
        if let Some(prim) = crate::kit::primitive_of(use_, comp.from.as_ref().map(|f| f.as_str())) {
            let res = self.cx.res;
            let aspect = |r: &str| {
                ResRef::parse(r)
                    .ok()
                    .and_then(|rr| res.image(&ImageRef::Res { res: rr }))
                    .map(|x| f64::from(x.w) / f64::from(x.h.max(1)))
            };
            let kin = crate::kit::KitIn { node: at.as_str(), slots: &bound, nums: &nums, beat_secs, aspect: &aspect };
            match crate::kit::expand(prim, &kin) {
                Ok(mut o) => {
                    if let Some(c) = o.camera.take() {
                        self.instance_cameras.entry(beat.clone()).or_insert(c);
                    }
                    self.kit_out = Some(o);
                }
                Err(e) => self.diags.push(d(Code::BadValue, at, format!("{use_}: {e}")).path("slots")),
            }
        }
        Some(IrKind::Instance { component: use_.to_owned(), version: comp.version })
    }
}

/// A layer's `repeat`: the count expression and the optional stagger expression.
type Repeat = (String, Option<String>);

/// Expression environment for component instantiation.
struct Env<'e> {
    fps: f64,
    beat: f64,
    idx: Option<u32>,
    nums: &'e BTreeMap<String, f64>,
    texts: &'e BTreeMap<String, String>,
    slots: &'e BTreeMap<String, SlotValue>,
}

impl ExprEnv for Env<'_> {
    fn fps(&self) -> f64 {
        self.fps
    }
    fn beat_secs(&self) -> f64 {
        self.beat
    }
    fn index(&self) -> Option<u32> {
        self.idx
    }
    fn dial(&self, name: &str) -> Option<f64> {
        self.nums.get(name).copied()
    }
    fn slot_len(&self, name: &str) -> Option<usize> {
        match self.slots.get(name)? {
            SlotValue::List(v) => Some(v.len()),
            SlotValue::One(_) => Some(1),
        }
    }
    fn slot_num(&self, name: &str) -> Option<f64> {
        match self.slots.get(name)? {
            SlotValue::One(s) => s.trim().parse().ok(),
            SlotValue::List(_) => None,
        }
    }
}

const DURATION_KEYS: [&str; 1] = ["over"];

/// Replace slot/dial expressions in a layer node (and its motion children) with values.
fn substitute(n: &KdlNode, env: &Env<'_>, _kind: Option<&str>) -> KdlNode {
    let mut out = n.clone();
    for e in out.entries_mut().iter_mut() {
        let key = e.name().map(|k| k.value().to_owned());
        let KdlValue::String(s) = e.value().clone() else { continue };
        // an offset binds per axis and prints signed, as the scene grammar wants
        if key.as_deref() == Some("offset") && parse_offset(&s).is_err() {
            let v: Vec<f64> = s.split(',').filter_map(|h| Expr::parse(h.trim()).ok()?.eval(env).ok()).collect();
            if let [x, y] = v[..] {
                e.set_value(format!("{x:+.4},{y:+.4}"));
            }
            continue;
        }
        if !looks_like_expr(&s) {
            continue;
        }
        let Ok(expr) = Expr::parse(&s) else { continue };
        let neg = matches!(expr, Expr::Neg { .. });
        let inner = if let Expr::Neg { e } = &expr { e.as_ref() } else { &expr };
        // bare slot / text dial references substitute text
        let text = match inner {
            Expr::Slot { name, at } => match (env.slots.get(name), at) {
                (Some(SlotValue::One(v)), None) => Some(v.clone()),
                (Some(SlotValue::List(v)), Some(ix)) => {
                    ix.eval(env).ok().and_then(|i| v.get(i.max(0.0) as usize).cloned())
                }
                (Some(SlotValue::List(v)), None) => Some(v.join(" ")),
                (Some(SlotValue::One(v)), Some(_)) => Some(v.clone()),
                (None, _) => None,
            },
            Expr::Dial { name } => env.texts.get(name).cloned(),
            _ => None,
        };
        if let (Some(t), false) = (text, neg) {
            e.set_value(t);
            continue;
        }
        if let Ok(v) = expr.eval(env) {
            if key.as_deref().is_some_and(|k| DURATION_KEYS.contains(&k)) {
                e.set_value(format!("{:.4}s", v.max(0.0)));
            } else {
                e.set_value(v);
            }
        }
    }
    if let Some(children) = n.children() {
        let mut doc = KdlDocument::new();
        for c in children.nodes() {
            doc.nodes_mut().push(substitute(c, env, None));
        }
        out.set_children(doc);
    }
    out
}

/// A node's content hash over its resolved form (children hashes included).
#[must_use]
pub fn node_hash(n: &IrNode) -> ContentHash {
    let mut c = n.clone();
    c.hash = ContentHash::of(b"");
    hash_json(&c)
}

/// Resolve a schema-valid document. `memo` (from the previous compile, valid for `context`)
/// lets unchanged nodes skip resolution.
pub fn resolve(
    doc: &SceneDoc,
    cx: &Ctx<'_>,
    memo: Option<&Memo>,
    context: &ContentHash,
) -> (Option<Resolved>, Diagnostics) {
    let fps = doc.header.fps;
    let cut = CutPlan::compile(cx.records, doc.timeline.cut.as_ref(), fps);
    let raw = matches!(doc.header.template, TemplatePin::Raw);
    let mut r =
        R { cx, doc, cut, raw, fps, diags: Diagnostics::default(), instance_cameras: BTreeMap::new(), kit_out: None };

    // template pin must match the style the space has
    if let TemplatePin::Template { id, version } = &doc.header.template {
        let h = &cx.style.header.template;
        if &h.id != id || h.version != *version {
            r.diags.push(
                Diagnostic::new(
                    Code::Header,
                    format!("the document pins {id}@{version} but the space's style is {}@{}", h.id, h.version),
                )
                .at("cue")
                .path("template"),
            );
        }
    }
    if r.cut.segs.is_empty() {
        r.diags.push(Diagnostic::new(Code::IndexPending, "the index has no beats for this media yet").at("timeline"));
    }

    // beats
    let mut nodes = Vec::new();
    let mut next_memo = Memo::new();
    let (mut reused, mut rebuilt) = (0usize, 0usize);
    let mut doc_beats: BTreeSet<BeatId> = BTreeSet::new();
    for b in &doc.beats {
        doc_beats.insert(b.id.clone());
        if !r.cut.knows(&b.id) {
            r.diags.push(
                Diagnostic::new(Code::BeatMissing, format!("beat `{}` is not in the index", b.id)).at(b.id.to_string()),
            );
            continue;
        }
        let seg = r.cut.seg(&b.id).cloned();
        for n in &b.nodes {
            if matches!(n.body, NodeBody::Camera(_)) {
                continue;
            }
            let key = node_key(n, seg.as_ref(), context);
            // component instances may register a beat camera as a side effect: always re-resolve
            let memo_hit =
                if matches!(n.body, NodeBody::Component { .. }) { None } else { memo.and_then(|m| m.get(&key)) };
            if let Some((ir, warns)) = memo_hit {
                for w in warns {
                    r.diags.push(w.clone());
                }
                next_memo.insert(key, (ir.clone(), warns.clone()));
                nodes.push(ir.clone());
                reused += 1;
                continue;
            }
            let before = r.diags.0.len();
            let out = r.node(n, &b.id, true, None);
            rebuilt += 1;
            if let Some(ir) = out {
                let warns: Vec<Diagnostic> = r.diags.0[before..].to_vec();
                next_memo.insert(key, (ir.clone(), warns));
                nodes.push(ir);
            }
        }
    }
    let mut transitions = Vec::new();
    let mut audio = Vec::new();
    for n in &doc.floating {
        let beat = n.id.beat();
        match &n.body {
            NodeBody::Transition(t) => {
                for b in [&t.from, &t.to] {
                    if !r.cut.knows(b) {
                        r.diags.push(d(Code::BeatMissing, &n.id, format!("beat `{b}` is not in the index")));
                    }
                }
                let (Some(fs), Some(ts)) = (r.cut.seg(&t.from).cloned(), r.cut.seg(&t.to).cloned()) else { continue };
                if ts.out_start != fs.out_end() {
                    r.diags.push(
                        d(Code::BadValue, &n.id, format!("`{}` and `{}` are not adjacent in the cut", t.from, t.to))
                            .path("to"),
                    );
                    continue;
                }
                let motive_node = match &t.motive {
                    Motive::Node { node } => {
                        let exists = doc.nodes().any(|x| &x.id == node);
                        if !exists {
                            r.diags.push(
                                d(
                                    Code::SlopUnmotivated,
                                    &n.id,
                                    format!("motive `{node}` is not a node in this document"),
                                )
                                .path("motive"),
                            );
                        }
                        Some(node.clone())
                    }
                    _ => None,
                };
                transitions.push(IrTransition {
                    id: n.id.clone(),
                    kind: t.kind,
                    from: t.from.clone(),
                    to: t.to.clone(),
                    at: ts.out_start,
                    motive_node,
                    dir: t.dir,
                });
            }
            NodeBody::Audio { lane, media, gain_db } => {
                let span = Span { start: Ticks::ZERO, end: r.cut.duration() };
                audio.push(IrAudio {
                    id: Some(n.id.clone()),
                    lane: *lane,
                    media: media.clone(),
                    gain_db: gain_db.unwrap_or(0.0),
                    span,
                });
            }
            _ => {
                if let Some(ir) = r.node(n, &beat, true, None) {
                    nodes.push(ir);
                }
            }
        }
    }
    // the voice lane is the timeline itself
    for s in &doc.timeline.sources {
        audio.push(IrAudio {
            id: None,
            lane: cue_contracts::doc::node::Lane::Voice,
            media: s.media.clone(),
            gain_db: 0.0,
            span: Span { start: Ticks::ZERO, end: r.cut.duration() },
        });
    }

    // cameras, one per beat in the cut
    let tdrift = match cx.style.header.motion.drift {
        TemplateDrift::Breath | TemplateDrift::Always => Drift::Breath,
    };
    let mut beats = Vec::new();
    for seg in r.cut.segs.clone() {
        let span = Span { start: seg.out_start, end: seg.out_end() };
        let docb = doc.beat(&seg.beat);
        let authored = docb.and_then(|b| {
            b.nodes.iter().find_map(|n| match &n.body {
                NodeBody::Camera(c) => Some((n.id.clone(), c.clone())),
                _ => None,
            })
        });
        let authored = authored.or_else(|| {
            let c = r.instance_cameras.get(&seg.beat).cloned()?;
            NodeId::parse(&format!("{}.cam", seg.beat)).ok().map(|id| (id, c))
        });
        let (cam, ease) = match &authored {
            Some((id, c)) => {
                let ease = match &c.rig {
                    cue_contracts::doc::node::Rig::Push { ease, .. }
                    | cue_contracts::doc::node::Rig::Pull { ease, .. }
                    | cue_contracts::doc::node::Rig::Truck { ease, .. }
                    | cue_contracts::doc::node::Rig::Orbit { ease, .. } => r.ease(id, "curve", ease, docb.is_some()),
                    cue_contracts::doc::node::Rig::TiltSettle { spring, .. } => {
                        r.ease(id, "spring", &Ease::Spring { name: spring.clone() }, true)
                    }
                    _ => None,
                };
                if let cue_contracts::doc::node::Rig::Follow { anchor, .. }
                | cue_contracts::doc::node::Rig::Headlock { anchor, .. } = &c.rig
                {
                    let _ = r.anchor(id, &seg.beat, anchor);
                }
                if let cue_contracts::doc::node::Rig::Rack { from, to } = &c.rig {
                    for x in [from, to] {
                        if !doc.nodes().any(|n| &n.id == x) {
                            r.diags
                                .push(d(Code::NotFound, id, format!("rack target `{x}` is not a node")).path("from"));
                        }
                    }
                }
                (Some(c.clone()), ease)
            }
            None => (None, None),
        };
        let drift = cam.as_ref().and_then(|c| c.drift.clone()).unwrap_or_else(|| tdrift.clone());
        beats.push(IrBeat {
            id: seg.beat.clone(),
            span,
            src: Span { start: seg.src_start, end: seg.src_end },
            archetype: docb.and_then(|b| b.archetype.as_ref().map(ToString::to_string)),
            camera: IrCamera { authored: cam, ease, drift, span, seed: seed(seg.beat.as_str(), "camera.drift") },
            hits: r.cut.hits(&seg.beat),
        });
    }
    let _ = doc_beats;
    let ok = !r.diags.has_errors();
    let diags = r.diags;
    if ok {
        (Some(Resolved { cut: r.cut, beats, nodes, transitions, audio, memo: next_memo, reused, rebuilt }), diags)
    } else {
        (None, diags)
    }
}
