//! The verbs that change the document (05 §1): `place`, `tune`, `render` and `index`.
//!
//! Every edit is parse → change → print → compile; when the compile fails nothing is written
//! and the compile errors come back. A successful edit snapshots the scene (history) and
//! returns the KDL diff plus a cheap check measured on the real render:
//!
//! - **collisions**: the beat is rendered with and without the new node; the pixels that
//!   changed are the node's footprint, intersected with the tracked face (+10 %), hands, any
//!   `prop.*` and the platform UI safe area (02 §6).
//! - **legibility**: the beat is rendered once more with the node's text slots blanked; the
//!   pixels the glyphs add are compared against what lies behind them (WCAG contrast ratio).
#![allow(clippy::result_large_err)]

use std::collections::BTreeMap;
use std::path::PathBuf;

use cue_contracts::codes::{Code, Diagnostics};
use cue_contracts::doc::component::{ComponentDoc, DialKind, SlotKind};
use cue_contracts::doc::node::{Node, NodeBody, SlotValue};
use cue_contracts::doc::scene::{Beat, SceneDoc, parse_scene};
use cue_contracts::ids::{BeatId, CallId, FrameUri, JobId, MediaRef, NodeId, RunId};
use cue_contracts::index::BeatRecord;
use cue_contracts::time::Ticks;
use cue_contracts::verbs::{
    Collision, DialValue, IndexArgs, IndexResult, PassFail, PlaceArgs, PlaceCheck, PlaceResult, RenderArgs,
    RenderMode, RenderResult, SlotArg, TuneArgs, TuneCheck, TuneResult, TuneTargetKind, VerbError, VerbResult,
};
use cue_core::compositor::Engine;
use cue_doc::ir::Ir;
use cue_doc::print::{print_scene, q};
use cue_index::source::IndexTracks;
use image::RgbaImage;

use crate::verbs::{Envelope, Harness, Open, compile_error, fail};

fn to_value<T: serde::Serialize>(v: &T) -> Result<serde_json::Value, VerbError> {
    serde_json::to_value(v).map_err(|e| fail(Code::Internal, None, e.to_string()))
}

fn doc_of(src: &str) -> Result<SceneDoc, VerbError> {
    let p = parse_scene(src);
    match p.doc {
        Some(d) if !p.diagnostics.has_errors() => Ok(d),
        _ => Err(compile_error(p.diagnostics)),
    }
}

/// Parse one node written in scene syntax, inside `beat`, against the document's header.
fn parse_node_in(doc: &SceneDoc, beat: &BeatId, text: &str) -> Result<Node, VerbError> {
    let shell = SceneDoc { header: doc.header.clone(), timeline: doc.timeline.clone(), beats: vec![], floating: vec![] };
    let src = format!("{}\nbeat {} {{\n{text}\n}}\n", print_scene(&shell), q(beat.as_str()));
    let d = doc_of(&src)?;
    d.beats.into_iter().next().and_then(|b| b.nodes.into_iter().next()).ok_or_else(|| fail(Code::Internal, None, "the node did not parse"))
}

/// Split a KDL node line into tokens, keeping quoted strings whole.
fn tokens(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_q = false;
    let mut esc = false;
    for c in line.chars() {
        if in_q {
            cur.push(c);
            if esc {
                esc = false;
            } else if c == '\\' {
                esc = true;
            } else if c == '"' {
                in_q = false;
            }
            continue;
        }
        match c {
            '"' => {
                in_q = true;
                cur.push(c);
            }
            c if c.is_whitespace() => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
            }
            _ => cur.push(c),
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// Set `key=value` on a printed node's first line (replacing any existing value).
fn set_attr(text: &str, key: &str, value: &str) -> String {
    let (first, rest) = text.split_once('\n').map_or((text, ""), |(a, b)| (a, b));
    let indent: String = first.chars().take_while(|c| c.is_whitespace()).collect();
    let mut t = tokens(first);
    let brace = t.last().is_some_and(|x| x == "{");
    if brace {
        t.pop();
    }
    t.retain(|x| !x.starts_with(&format!("{key}=")));
    t.push(format!("{key}={value}"));
    if brace {
        t.push("{".into());
    }
    let mut s = format!("{indent}{}", t.join(" "));
    if !rest.is_empty() {
        s.push('\n');
        s.push_str(rest);
    }
    s
}

fn kdl_value(v: &DialValue, path: &str) -> Result<String, VerbError> {
    match v {
        DialValue::Num(n) => Ok(if n.fract() == 0.0 && n.abs() < 1e12 { format!("{}", *n as i64) } else { format!("{n}") }),
        DialValue::Bool(b) => Ok(format!("#{b}")),
        DialValue::Text(s) => Ok(q(s)),
        DialValue::List(_) | DialValue::Slots(_) => Err(fail(Code::Args, Some(path), "this dial takes one value")),
    }
}

fn slot_text(v: &SlotArg) -> SlotValue {
    match v {
        SlotArg::Res(r) => SlotValue::One(r.to_string()),
        SlotArg::Text(s) => SlotValue::One(s.clone()),
        SlotArg::List(l) => SlotValue::List(l.clone()),
    }
}

/// Is a slot of this component text the viewer reads?
fn is_text_slot(c: &ComponentDoc, name: &str) -> bool {
    c.slots.iter().any(|s| {
        s.name == name && (matches!(s.kind, SlotKind::Text) || matches!(&s.kind, SlotKind::List { of } if matches!(**of, SlotKind::Text)))
    })
}

/// WCAG relative luminance of an sRGB8 pixel.
fn rel_lum(p: &image::Rgba<u8>) -> f64 {
    let ch = |c: u8| {
        let c = f64::from(c) / 255.0;
        if c <= 0.04045 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) }
    };
    0.2126 * ch(p[0]) + 0.7152 * ch(p[1]) + 0.0722 * ch(p[2])
}

fn median(v: &mut [f64]) -> f64 {
    if v.is_empty() {
        return 0.0;
    }
    v.sort_by(f64::total_cmp);
    v[v.len() / 2]
}

/// Pixels that differ between two renders of the same frame.
fn footprint(a: &RgbaImage, b: &RgbaImage) -> Vec<(u32, u32)> {
    let mut out = Vec::new();
    for (x, y, p) in a.enumerate_pixels() {
        let o = b.get_pixel(x, y);
        let d: i32 = (0..3).map(|i| (i32::from(p[i]) - i32::from(o[i])).abs()).sum();
        if d > 30 {
            out.push((x, y));
        }
    }
    out
}

/// The regions a placed node must stay out of at one source time, in normalised frame space.
fn keep_out(tracks: &IndexTracks, src_t: Ticks, portrait: bool) -> Vec<(String, [f64; 4])> {
    let mut v = Vec::new();
    if let Some(r) = tracks.rect("subject.face", src_t) {
        let (mx, my) = (r[2] * 0.1, r[3] * 0.1);
        v.push(("face".into(), [r[0] - mx, r[1] - my, r[2] + 2.0 * mx, r[3] + 2.0 * my]));
    }
    for (a, name) in [("subject.hand.l", "hand.l"), ("subject.hand.r", "hand.r")] {
        if let Some(r) = tracks.rect(a, src_t) {
            v.push((name.into(), r));
        }
    }
    for a in tracks.anchors() {
        if a.starts_with("prop.")
            && let Some(r) = tracks.rect(a, src_t)
        {
            v.push((a.to_owned(), r));
        }
    }
    if portrait {
        // reels UI: top 12 %, bottom 20 %, right 12 % (02 §6)
        v.push(("safe-area".into(), [0.0, 0.0, 1.0, 0.12]));
        v.push(("safe-area".into(), [0.0, 0.80, 1.0, 0.20]));
        v.push(("safe-area".into(), [0.88, 0.0, 0.12, 1.0]));
    }
    v
}

/// Where in a beat the check frames are sampled.
const SAMPLES: [f64; 3] = [0.25, 0.55, 0.85];
/// Check renders are this tall (the stored check frame is the 55 % sample).
const CHECK_H: u32 = 640;

impl Harness {
    /// Read, change, print and compile the scene; commit it only when it compiles.
    fn edit_scene(
        &self,
        o: &Open,
        records: &[BeatRecord],
        f: impl FnOnce(&mut SceneDoc) -> Result<(), VerbError>,
    ) -> Result<(String, String, Ir, Ir, Diagnostics), VerbError> {
        let before = o.space.read("scene.kdl")?.ok_or_else(|| fail(Code::IndexPending, None, "the scene is built when the index is ready"))?;
        let mut doc = doc_of(&before)?;
        let ir0 = self.compile(o, &before, records).map_err(compile_error)?;
        f(&mut doc)?;
        let after = print_scene(&doc);
        let reg = self.templates.registry(&o.tpl, Some(&o.space.root))?;
        let ctx = cue_doc::resolve::Ctx { lib: &self.library, style: &o.tpl.style, records, res: &o.res, registry: &reg };
        let c = cue_doc::compile::DocCompiler::new().compile_src(&after, &ctx, 0).map_err(compile_error)?;
        o.space.commit_scene(&after)?;
        Ok((before, after, ir0, c.ir, c.warnings))
    }

    fn component_doc(&self, o: &Open, use_: &str) -> Result<ComponentDoc, VerbError> {
        let reg = self.templates.registry(&o.tpl, Some(&o.space.root))?;
        reg.components.get(use_).map(|(d, _)| d.clone()).ok_or_else(|| fail(Code::NotEnabled, Some("/component"), format!("{use_} is not a component of this space")))
    }

    /// Measure a node on the real render: footprint collisions and glyph contrast.
    fn measure(
        &self,
        o: &Open,
        engine: &mut Engine,
        before: &Ir,
        after: &Ir,
        blank: Option<&Ir>,
        node: &NodeId,
    ) -> Result<(FrameUri, Vec<Collision>, f64), VerbError> {
        let beat = node.beat();
        let b = after.beats.iter().find(|b| b.id == beat).ok_or_else(|| fail(Code::BeatMissing, None, format!("{beat} is not in the cut")))?;
        let tracks = self.index_tracks(o)?;
        let portrait = after.canvas[1] > after.canvas[0];
        let mut hits: BTreeMap<String, (f64, f64)> = BTreeMap::new();
        let mut worst = f64::INFINITY;
        let mut frame = None;
        for into in SAMPLES {
            let img_b = self.render_still(o, engine, before, &beat, into, CHECK_H)?;
            let img_a = self.render_still(o, engine, after, &beat, into, CHECK_H)?;
            if (into - 0.55).abs() < 1e-9 {
                frame = Some(self.frames().put_webp(&img_a).map_err(|e| fail(Code::Internal, None, e.to_string()))?);
            }
            let fp = footprint(&img_a, &img_b);
            if fp.is_empty() {
                continue;
            }
            let (w, h) = (f64::from(img_a.width()), f64::from(img_a.height()));
            let src_t = Ticks(b.src.start.0 + ((b.src.end.0 - b.src.start.0) as f64 * into) as i64);
            let out_s = (b.span.start.0 as f64 + (b.span.end.0 - b.span.start.0) as f64 * into) / cue_contracts::time::TICKS_PER_SECOND as f64;
            for (name, r) in keep_out(&tracks, src_t, portrait) {
                let inside = fp
                    .iter()
                    .filter(|(x, y)| {
                        let (u, v) = ((f64::from(*x) + 0.5) / w, (f64::from(*y) + 0.5) / h);
                        u >= r[0] && u <= r[0] + r[2] && v >= r[1] && v <= r[1] + r[3]
                    })
                    .count();
                // anti-aliasing and soft shadows graze; a hit is ≥ 0.5 % of the footprint
                if inside as f64 >= (fp.len() as f64 * 0.005).max(4.0) {
                    let e = hits.entry(name).or_insert((out_s, out_s));
                    e.0 = e.0.min(out_s);
                    e.1 = e.1.max(out_s);
                }
            }
            if let Some(bl) = blank {
                let img_n = self.render_still(o, engine, bl, &beat, into, CHECK_H)?;
                let glyphs = footprint(&img_a, &img_n);
                if glyphs.len() >= 16 {
                    // the text's colour is its stroke cores, not the anti-aliased edges: the 40 %
                    // of glyph pixels that changed most
                    let mut px: Vec<(f64, f64)> =
                        glyphs.iter().map(|(x, y)| (rel_lum(img_a.get_pixel(*x, *y)), rel_lum(img_n.get_pixel(*x, *y)))).collect();
                    px.sort_by(|a, b| (b.0 - b.1).abs().total_cmp(&(a.0 - a.1).abs()));
                    px.truncate((px.len() * 2 / 5).max(8));
                    let mut fg: Vec<f64> = px.iter().map(|p| p.0).collect();
                    let mut bg: Vec<f64> = px.iter().map(|p| p.1).collect();
                    let (l1, l2) = (median(&mut fg), median(&mut bg));
                    let ratio = (l1.max(l2) + 0.05) / (l1.min(l2) + 0.05);
                    worst = worst.min(ratio);
                }
            }
        }
        let collisions = hits.into_iter().map(|(with, s)| Collision { node: node.clone(), with, span: [s.0, s.1] }).collect();
        let frame = match frame {
            Some(f) => f,
            None => {
                let img = self.render_still(o, engine, after, &beat, 0.55, CHECK_H)?;
                self.frames().put_webp(&img).map_err(|e| fail(Code::Internal, None, e.to_string()))?
            }
        };
        Ok((frame, collisions, if worst.is_finite() { (worst * 100.0).round() / 100.0 } else { 0.0 }))
    }

    fn index_tracks(&self, o: &Open) -> Result<IndexTracks, VerbError> {
        let m = o.space.toml.media.first().ok_or_else(|| fail(Code::IndexPending, None, "the space has no media"))?;
        let m = MediaRef::parse(m).map_err(|e| fail(Code::Internal, None, e.to_string()))?;
        let dir = cue_index::reader::StoreReader::new(self.index_root.clone(), Some(o.space.path("media")))
            .index_dir(&m)
            .map_err(|e| fail(Code::IndexPending, None, e.to_string()))?;
        IndexTracks::load(&dir).map_err(|e| fail(Code::IndexPending, None, e.to_string()))
    }

    // ── place ────────────────────────────────────────────────────────────────────────────

    /// `place` (05 §1): instantiate a component on a beat, attached to an anchor.
    pub fn place(&self, o: &Open, engine: &mut Engine, call: &CallId, a: &PlaceArgs) -> Result<Envelope, VerbError> {
        let records = self.records(o)?;
        if !records.iter().any(|r| r.beat == a.beat) {
            return Err(fail(Code::BeatMissing, Some("/beat"), format!("{} is not a beat of this video", a.beat)));
        }
        let comp = self.component_doc(o, a.component.as_str())?;
        let enabled = crate::templates::enabled(&o.tpl, &self.templates.registry(&o.tpl, Some(&o.space.root))?, &[]);
        if !enabled.iter().any(|c| c == a.component.as_str()) {
            return Err(fail(Code::NotEnabled, Some("/component"), format!("{} is not enabled in {}", a.component, o.space.toml.template)));
        }
        for k in a.slots.keys() {
            if !comp.slots.iter().any(|s| &s.name == k) {
                let names: Vec<&str> = comp.slots.iter().map(|s| s.name.as_str()).collect();
                return Err(fail(Code::Args, Some(&format!("/slots/{k}")), format!("{} has slots {}", comp.id, names.join(", "))));
            }
        }
        // the node: <beat>.<component>[.<n>]
        let scene = o.space.read("scene.kdl")?.unwrap_or_default();
        let doc0 = doc_of(&scene)?;
        let base = format!("{}.{}", a.beat.as_str(), a.component.as_str());
        let mut id = base.clone();
        let mut n = 2;
        while doc0.nodes().any(|x| x.id.as_str() == id) {
            id = format!("{base}.{n}");
            n += 1;
        }
        let id = NodeId::parse(&id).map_err(|e| fail(Code::Args, Some("/component"), e.to_string()))?;
        let at = a.at.clone().unwrap_or_default();
        let anchor = at.anchor.map(|x| x.to_string()).or_else(|| comp.anchors.primary.as_ref().map(ToString::to_string)).unwrap_or_else(|| "zone:best".into());
        let mut line = format!("    component {} use={} anchor={}", q(id.as_str()), q(a.component.as_str()), q(&anchor));
        let tag = |v: serde_json::Value| v.as_str().map(str::to_owned).unwrap_or_default();
        if let Some(s) = at.side {
            line.push_str(&format!(" side={}", q(&tag(to_value(&s)?))));
        }
        if let Some(z) = &at.zone {
            line.push_str(&format!(" zone={}", q(z)));
        }
        if let Some(b) = at.band {
            line.push_str(&format!(" band={}", q(&tag(to_value(&b)?))));
        }
        if let Some(l) = &a.look {
            line.push_str(&format!(" look={}", q(l.as_str())));
        }
        if let Some(s) = a.speed {
            line.push_str(&format!(" speed={}", q(&tag(to_value(&s)?))));
        }
        let node_text = |slots: &BTreeMap<String, SlotArg>| {
            let mut t = format!("{line} {{\n");
            if !slots.is_empty() {
                t.push_str("        slots {\n");
                for (k, v) in slots {
                    let vals = match slot_text(v) {
                        SlotValue::One(s) => q(&s),
                        SlotValue::List(l) => l.iter().map(|s| q(s)).collect::<Vec<_>>().join(" "),
                    };
                    t.push_str(&format!("            {k} {vals}\n"));
                }
                t.push_str("        }\n");
            }
            t.push_str("    }");
            t
        };
        let node = parse_node_in(&doc0, &a.beat, &node_text(&a.slots))?;
        let (before, after, ir0, ir1, _) = self.edit_scene(o, &records, |d| {
            cue_doc::patch::insert_node(d, node).map_err(|e| fail(Code::Conflict, None, e.to_string()))
        })?;
        // the same frame with the node's glyph layers hidden, for glyph contrast
        let has_text = a.slots.keys().any(|k| is_text_slot(&comp, k));
        let blank_ir = has_text.then(|| hide_text(&ir1, &id));
        let (frame, collisions, legibility) = self.measure(o, engine, &ir0, &ir1, blank_ir.as_ref(), &id)?;
        let res = PlaceResult { ids: vec![id], check: PlaceCheck { frame, collisions, legibility } };
        Ok(VerbResult::success(call.clone(), to_value(&res)?, Some(cue_doc::patch::text_diff(&before, &after))))
    }

    // ── tune ─────────────────────────────────────────────────────────────────────────────

    /// `tune` (05 §1, 07 §2): component dials (typed, ranged, clamped and reported), slots,
    /// placement and look of a node; the camera or in-transition of a beat; the timeline.
    pub fn tune(&self, o: &Open, engine: &mut Engine, call: &CallId, a: &TuneArgs) -> Result<Envelope, VerbError> {
        let records = self.records(o)?;
        let kind = a.target.kind().map_err(|e| fail(Code::Args, Some("/target"), e))?;
        let reg = self.templates.registry(&o.tpl, Some(&o.space.root))?;
        let mut clamped = Vec::new();
        let (before, after, ir0, ir1, warnings) = self.edit_scene(o, &records, |d| {
            match &kind {
                TuneTargetKind::Node(id) => {
                    let n = d.nodes().find(|x| &x.id == id).cloned().ok_or_else(|| fail(Code::NotFound, Some("/target"), format!("no node {id}")))?;
                    tune_node(d, id, &reg, &a.dials, &mut clamped, n)
                }
                TuneTargetKind::Camera(b) => {
                    let n = beat_of(d, b)?
                        .nodes
                        .iter()
                        .find(|n| matches!(n.body, NodeBody::Camera(_)))
                        .cloned()
                        .ok_or_else(|| fail(Code::NotFound, Some("/target"), format!("{b} has no camera")))?;
                    tune_attrs(d, &n, &a.dials)
                }
                TuneTargetKind::Transition(b) => {
                    let n = d
                        .nodes()
                        .find(|n| matches!(&n.body, NodeBody::Transition(t) if &t.to == b))
                        .cloned()
                        .ok_or_else(|| fail(Code::NotFound, Some("/target"), format!("no transition into {b}; place one first")))?;
                    tune_attrs(d, &n, &a.dials)
                }
                TuneTargetKind::Beat(b) => {
                    let beat = d.beats.iter_mut().find(|x| &x.id == b).ok_or_else(|| fail(Code::BeatMissing, Some("/target"), format!("no beat {b}")))?;
                    for (k, v) in &a.dials {
                        match (k.as_str(), v) {
                            ("archetype", DialValue::Text(s)) => {
                                beat.archetype = Some(cue_contracts::ids::Name::parse(s).map_err(|e| fail(Code::Args, Some("/dials/archetype"), e.to_string()))?);
                            }
                            ("cites", DialValue::Text(s)) => beat.cites = Some(s.clone()),
                            _ => return Err(fail(Code::Args, Some(&format!("/dials/{k}")), "a beat takes archetype or cites")),
                        }
                    }
                    Ok(())
                }
                TuneTargetKind::Timeline => tune_timeline(d, &a.dials),
            }
        })?;
        let beat = match &kind {
            TuneTargetKind::Node(n) => n.beat(),
            TuneTargetKind::Beat(b) | TuneTargetKind::Camera(b) | TuneTargetKind::Transition(b) => b.clone(),
            TuneTargetKind::Timeline => ir1.beats.first().map(|b| b.id.clone()).ok_or_else(|| fail(Code::BeatMissing, None, "the cut is empty"))?,
        };
        let frame = if ir1.beats.iter().any(|b| b.id == beat) {
            let img = self.render_still(o, engine, &ir1, &beat, 0.55, CHECK_H)?;
            self.frames().put_webp(&img).map_err(|e| fail(Code::Internal, None, e.to_string()))?
        } else {
            // the beat was dropped from the cut: show where it was
            let b0 = ir0.beats.first().map(|b| b.id.clone()).ok_or_else(|| fail(Code::BeatMissing, None, "the cut is empty"))?;
            let img = self.render_still(o, engine, &ir1, &b0, 0.0, CHECK_H)?;
            self.frames().put_webp(&img).map_err(|e| fail(Code::Internal, None, e.to_string()))?
        };
        let res = TuneResult { check: TuneCheck { frame, errors: warnings.0, clamped } };
        Ok(VerbResult::success(call.clone(), to_value(&res)?, Some(cue_doc::patch::text_diff(&before, &after))))
    }

    // ── render ───────────────────────────────────────────────────────────────────────────

    /// `render` (05 §1, 09): draft (half size) or final export through the shared export path
    /// with the encoded-GOP cache, then the critic gates the harness was given. The gates are
    /// injected (09 ships them); with none configured the report has no findings.
    pub fn render(
        &self,
        o: &Open,
        engine: &mut Engine,
        call: &CallId,
        a: &RenderArgs,
        gates: &[Box<dyn cue_contracts::traits::CriticGate>],
    ) -> Result<Envelope, VerbError> {
        let records = self.records(o)?;
        for (i, b) in a.beats.iter().enumerate() {
            if !records.iter().any(|r| &r.beat == b) {
                return Err(fail(Code::BeatMissing, Some(&format!("/beats/{i}")), format!("no beat {b}")));
            }
        }
        let src = o.space.read("scene.kdl")?.ok_or_else(|| fail(Code::IndexPending, None, "the scene is built when the index is ready"))?;
        let doc = doc_of(&src)?;
        let ir = self.compile(o, &src, &records).map_err(compile_error)?;
        let round: u8 = match a.mode {
            RenderMode::Draft => o.space.db.meta("render.round")?.and_then(|s| s.parse().ok()).unwrap_or(0u8).saturating_add(1),
            RenderMode::Final => 0,
        };
        let name = match a.mode {
            RenderMode::Draft => format!("draft-{round}.mp4"),
            RenderMode::Final => "final.mp4".into(),
        };
        let out = o.space.path(".cue/renders").join(&name);
        std::fs::create_dir_all(o.space.path(".cue/renders")).map_err(|e| fail(Code::Internal, None, e.to_string()))?;
        let size = match a.mode {
            RenderMode::Draft => Some(((ir.canvas[0] / 2) & !1, (ir.canvas[1] / 2) & !1)),
            RenderMode::Final => None,
        };
        let loc = self.locator(o)?;
        let tracks = self.tracks(o)?;
        let cache = cue_media::export::GopCache { dir: o.space.path(".cue/cache/gop") };
        cue_media::export::export_with(&ir, engine, &loc, tracks.as_ref(), &out, size, &cue_media::audio::MixSettings::default(), Some(&cache))
            .map_err(|e| fail(Code::Internal, None, format!("export: {e}")))?;
        let input = cue_contracts::traits::CriticInput {
            space: o.space.id()?,
            doc,
            render_path: out.clone(),
            round,
            touched: a.beats.clone(),
            previous: None,
        };
        let mut findings = Vec::new();
        for g in gates {
            let mut f = pollster::block_on(g.review(&input)).map_err(|e| fail(Code::Internal, None, format!("critic: {e}")))?;
            if !a.beats.is_empty() {
                f.retain(|x| a.beats.contains(&x.beat));
            }
            findings.extend(f);
        }
        if a.mode == RenderMode::Draft {
            o.space.db.set_meta("render.round", &round.to_string())?;
        }
        let gate = if findings.iter().any(|f| f.severity == cue_contracts::critic::FindingSeverity::Fail) { PassFail::Fail } else { PassFail::Pass };
        let res = RenderResult { video: format!("cue://space/{}/renders/{name}", o.space.toml.id), findings, gate, round };
        Ok(VerbResult::success(call.clone(), to_value(&res)?, None))
    }

    /// The file behind a render URI.
    #[must_use]
    pub fn render_path(&self, o: &Open, name: &str) -> PathBuf {
        o.space.path(".cue/renders").join(name)
    }

    // ── index ────────────────────────────────────────────────────────────────────────────

    /// `index` (02): non-blocking. Media is copied into the blob store, attached to the space,
    /// and an index job is queued for `cue-indexd`; progress arrives as `index.progress` /
    /// `index.ready` events. Already-indexed media (by content hash) returns a finished job.
    pub fn index(&self, o: &mut Open, run: Option<&RunId>, call: &CallId, a: &IndexArgs) -> Result<Envelope, VerbError> {
        let reader = cue_index::reader::StoreReader::new(self.index_root.clone(), Some(o.space.path("media")));
        let mut pending = Vec::new();
        for (i, m) in a.media.iter().enumerate() {
            let path = self.media_path(&o.space, m).map_err(|e| fail(Code::NotFound, Some(&format!("/media/{i}")), e.to_string()))?;
            if !o.space.toml.media.iter().any(|x| x == m.as_str()) {
                o.space.toml.media.push(m.to_string());
            }
            let done = cue_contracts::traits::IndexReader::beats(&reader, m).is_ok();
            if !done {
                pending.push(path);
            }
        }
        o.space.save_toml()?;
        let job = JobId::parse(&format!("idx-{}", call.as_str())).map_err(|e| fail(Code::Internal, None, e.to_string()))?;
        // the 60 s reel indexes in ~3 min on the reference machine (02 §9)
        let eta_s = pending.iter().map(|p| cue_media::ff::probe(p).map(|i| i.duration.as_secs_f64() * 3.0).unwrap_or(180.0)).sum::<f64>();
        let queue = o.space.path(".cue/index-queue.json");
        let jobs: Vec<String> = pending.iter().map(|p| p.display().to_string()).collect();
        crate::space::write_atomic(&queue, serde_json::to_string(&serde_json::json!({ "job": job.as_str(), "run": run.map(RunId::as_str), "media": jobs })).map_err(|e| fail(Code::Internal, None, e.to_string()))?.as_bytes())?;
        let mut env = VerbResult::success(call.clone(), to_value(&IndexResult { job: job.clone(), eta_s })?, None);
        env.job = if pending.is_empty() { None } else { Some(job) };
        Ok(env)
    }
}

/// A copy of the IR with every text layer under `node` hidden (empty span, re-keyed so no tile
/// cache can serve the visible version).
fn hide_text(ir: &Ir, node: &NodeId) -> Ir {
    fn walk(n: &mut cue_doc::ir::IrNode, inside: bool, node: &str) {
        let inside = inside || n.id.as_str() == node || n.id.as_str().starts_with(&format!("{node}."));
        if inside && matches!(n.kind, cue_doc::ir::IrKind::Text { .. }) {
            // an empty span is never visible (enter presets would fade opacity back in)
            n.span.end = n.span.start;
            use sha2::Digest;
            let h = sha2::Sha256::digest(format!("{}|hidden", n.hash.as_str()).as_bytes());
            let hex: String = h.iter().map(|b| format!("{b:02x}")).collect();
            if let Ok(c) = cue_contracts::ids::ContentHash::parse(&hex) {
                n.hash = c;
            }
        }
        for c in &mut n.children {
            walk(c, inside, node);
        }
    }
    let mut out = ir.clone();
    for n in &mut out.nodes {
        walk(n, false, node.as_str());
    }
    out
}

fn beat_of<'a>(d: &'a SceneDoc, b: &BeatId) -> Result<&'a Beat, VerbError> {
    d.beats.iter().find(|x| &x.id == b).ok_or_else(|| fail(Code::BeatMissing, Some("/target"), format!("no beat {b}")))
}

/// Set attributes on a node by re-parsing its printed form (the parser validates every key).
fn tune_attrs(d: &mut SceneDoc, n: &Node, dials: &BTreeMap<String, DialValue>) -> Result<(), VerbError> {
    let mut text = String::new();
    cue_doc::print::node(n, 1, &mut text);
    for (k, v) in dials {
        text = set_attr(&text, k, &kdl_value(v, &format!("/dials/{k}"))?);
    }
    let beat = n.id.beat();
    let new = parse_node_in(d, &beat, text.trim_end())?;
    let slot = cue_doc::patch::node_mut(d, &n.id).ok_or_else(|| fail(Code::NotFound, Some("/target"), format!("no node {}", n.id)))?;
    *slot = Node { line: slot.line, children: slot.children.clone(), ..new };
    Ok(())
}

/// Tune a node: component dials and slots on the struct, everything else as attributes.
fn tune_node(
    d: &mut SceneDoc,
    id: &NodeId,
    reg: &cue_doc::resolve::Registry,
    dials: &BTreeMap<String, DialValue>,
    clamped: &mut Vec<String>,
    node: Node,
) -> Result<(), VerbError> {
    let mut attrs = BTreeMap::new();
    let mut n = node;
    if let NodeBody::Component { use_, slots, dials: nd } = &mut n.body {
        let (comp, _) = reg.components.get(use_.as_str()).ok_or_else(|| fail(Code::NotEnabled, None, format!("{use_} is not registered")))?;
        for (k, v) in dials {
            if k == "slots" {
                let DialValue::Slots(m) = v else {
                    return Err(fail(Code::Args, Some("/dials/slots"), "slots is an object of slot values"));
                };
                for (sk, sv) in m {
                    if !comp.slots.iter().any(|s| &s.name == sk) {
                        return Err(fail(Code::Args, Some(&format!("/dials/slots/{sk}")), format!("{} has no slot {sk}", comp.id)));
                    }
                    slots.insert(sk.clone(), slot_text(sv));
                }
                continue;
            }
            match comp.dials.iter().find(|x| &x.name == k) {
                Some(decl) => match (&decl.kind, v) {
                    (DialKind::Range { range }, DialValue::Num(x)) => {
                        let c = x.clamp(range.lo, range.hi);
                        if (c - x).abs() > f64::EPSILON {
                            clamped.push(format!("{k}: {x} → {c} (E_DIAL_RANGE, {}..{})", range.lo, range.hi));
                        }
                        nd.insert(k.clone(), c);
                    }
                    (DialKind::Range { range }, _) => {
                        return Err(fail(Code::Args, Some(&format!("/dials/{k}")), format!("{k} is a number in {}..{}", range.lo, range.hi)));
                    }
                    (_, _) => {
                        return Err(fail(Code::Args, Some(&format!("/dials/{k}")), format!("{k} is chosen by the template, not tuned")));
                    }
                },
                None => {
                    attrs.insert(k.clone(), v.clone());
                }
            }
        }
    } else {
        attrs = dials.clone();
    }
    for k in attrs.keys() {
        if !["anchor", "side", "zone", "band", "z", "look", "in", "out", "speed", "at", "until", "tint", "glow", "blur", "material"].contains(&k.as_str()) {
            let names: Vec<String> = match &n.body {
                NodeBody::Component { use_, .. } => reg.components.get(use_.as_str()).map(|(c, _)| c.dials.iter().map(|x| x.name.clone()).collect()).unwrap_or_default(),
                _ => vec![],
            };
            return Err(fail(
                Code::Args,
                Some(&format!("/dials/{k}")),
                format!("{id} has dials {}; placement keys anchor, side, zone, band; look and speed", if names.is_empty() { "none".into() } else { names.join(", ") }),
            ));
        }
    }
    let slot = cue_doc::patch::node_mut(d, id).ok_or_else(|| fail(Code::NotFound, Some("/target"), format!("no node {id}")))?;
    *slot = n.clone();
    if !attrs.is_empty() {
        tune_attrs(d, &n, &attrs)?;
    }
    Ok(())
}

/// `tune("timeline", {pacing, keep, drop, padding})` (05 §2): the model's only handle on the cut.
fn tune_timeline(d: &mut SceneDoc, dials: &BTreeMap<String, DialValue>) -> Result<(), VerbError> {
    let cut = d.timeline.cut.as_mut().ok_or_else(|| fail(Code::NotFound, Some("/target"), "the timeline has no cut"))?;
    let beats = |v: &DialValue, k: &str| -> Result<Vec<BeatId>, VerbError> {
        let l = match v {
            DialValue::List(l) => l.clone(),
            DialValue::Text(s) => vec![s.clone()],
            _ => return Err(fail(Code::Args, Some(&format!("/dials/{k}")), "a list of beat ids")),
        };
        l.iter().map(|b| BeatId::parse(b).map_err(|e| fail(Code::Args, Some(&format!("/dials/{k}")), e.to_string()))).collect()
    };
    for (k, v) in dials {
        match k.as_str() {
            "pacing" => {
                let DialValue::Text(s) = v else { return Err(fail(Code::Args, Some("/dials/pacing"), "snappy, natural or storytelling")) };
                cut.pacing = cue_contracts::doc::scene::Pacing::ALL
                    .iter()
                    .find(|(n, _)| n == s)
                    .map(|(_, p)| *p)
                    .ok_or_else(|| fail(Code::Args, Some("/dials/pacing"), "snappy, natural or storytelling"))?;
            }
            "keep" => cut.keep = beats(v, k)?,
            "drop" => cut.drop = beats(v, k)?,
            "padding" => {
                let DialValue::Num(ms) = v else { return Err(fail(Code::Args, Some("/dials/padding"), "milliseconds")) };
                cut.padding = Some(cue_contracts::time::Dur::parse(&format!("{}ms", ms.clamp(0.0, 500.0).round())).map_err(|e| fail(Code::Args, Some("/dials/padding"), e.to_string()))?);
            }
            _ => return Err(fail(Code::Args, Some(&format!("/dials/{k}")), "the timeline takes pacing, keep, drop and padding")),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attrs_replace_and_keep_quotes() {
        let t = "    camera \"b03.cam\" rig=\"push\" amount=0.03 curve=\"glide\" drift=\"breath\"";
        let s = set_attr(t, "amount", "0.06");
        assert_eq!(s, "    camera \"b03.cam\" rig=\"push\" curve=\"glide\" drift=\"breath\" amount=0.06");
        let t2 = "    component \"b01.tag\" use=\"tape-label\" anchor=\"zone:best\" {\n        slots {\n        }\n    }";
        let s2 = set_attr(t2, "zone", "\"top right\"");
        assert!(s2.starts_with("    component \"b01.tag\" use=\"tape-label\" anchor=\"zone:best\" zone=\"top right\" {\n"), "{s2}");
    }

    #[test]
    fn contrast_is_wcag() {
        let w = image::Rgba([255, 255, 255, 255]);
        let k = image::Rgba([0, 0, 0, 255]);
        let r = (rel_lum(&w) + 0.05) / (rel_lum(&k) + 0.05);
        assert!((r - 21.0).abs() < 1e-6);
    }
}
