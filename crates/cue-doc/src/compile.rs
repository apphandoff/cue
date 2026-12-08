//! The incremental document compiler (01 §2): parse → resolve → validate → IR, memoised per
//! node (salsa-style). A change to `b07.keyword` re-resolves only that node and invalidates only
//! the frames it covers; the graph hash is a pure function of (document, inputs, engine version).

use std::collections::{BTreeMap, BTreeSet};

use cue_contracts::codes::{Diagnostic, Diagnostics};
use cue_contracts::doc::scene::{SceneDoc, parse_scene};
use cue_contracts::ids::ContentHash;
use cue_contracts::time::{Dur, Ticks};
use cue_contracts::traits::FrameRange;
use serde::Serialize;

use crate::analysis;
use crate::ir::{Ir, Rgba, Span};
use crate::resolve::{Ctx, Memo, resolve};

/// The engine version folded into every graph hash.
pub const ENGINE_VERSION: &str = concat!("cue-doc/", env!("CARGO_PKG_VERSION"));

fn hash<T: Serialize + ?Sized>(v: &T) -> ContentHash {
    ContentHash::of(&serde_json::to_vec(v).unwrap_or_default())
}

/// What a compile produced.
#[derive(Debug, Clone)]
pub struct Compiled {
    pub ir: Ir,
    pub warnings: Diagnostics,
    /// Output frame ranges whose pixels may differ from the previous compile.
    pub invalidated: Vec<FrameRange>,
    /// Top-level nodes reused from the memo / re-resolved.
    pub reused: usize,
    pub rebuilt: usize,
}

#[derive(Debug, Clone)]
struct State {
    context: ContentHash,
    memo: Memo,
    ir: Ir,
}

/// A long-lived compiler for one space.
#[derive(Debug, Clone, Default)]
pub struct DocCompiler {
    state: Option<State>,
}

/// Fingerprint of everything resolution reads besides the document.
#[must_use]
pub fn context_fingerprint(ctx: &Ctx<'_>, res_epoch: u64) -> ContentHash {
    #[derive(Serialize)]
    struct Fp<'a> {
        engine: &'a str,
        style: &'a cue_contracts::cfg::style::StyleCue,
        records: &'a [cue_contracts::index::BeatRecord],
        curves: Vec<(&'a String, &'a crate::library::Curve)>,
        presets: Vec<&'a String>,
        looks: Vec<&'a String>,
        lights: Vec<&'a String>,
        components: Vec<&'a String>,
        res_epoch: u64,
    }
    hash(&Fp {
        engine: ENGINE_VERSION,
        style: ctx.style,
        records: ctx.records,
        curves: ctx.lib.curves.iter().collect(),
        presets: ctx.lib.ins.keys().chain(ctx.lib.outs.keys()).collect(),
        looks: ctx.lib.looks.keys().collect(),
        lights: ctx.lib.lights.keys().collect(),
        components: ctx.registry.components.values().map(|(_, src)| src).collect(),
        res_epoch,
    })
}

fn frames_of(span: Span, tpf: i64) -> FrameRange {
    FrameRange { start: span.start.0.div_euclid(tpf), end: (span.end.0 + tpf - 1).div_euclid(tpf) }
}

fn merge(mut v: Vec<FrameRange>) -> Vec<FrameRange> {
    v.sort_by_key(|r| (r.start, r.end));
    let mut out: Vec<FrameRange> = Vec::new();
    for r in v {
        if r.end <= r.start {
            continue;
        }
        match out.last_mut() {
            Some(l) if r.start <= l.end => l.end = l.end.max(r.end),
            _ => out.push(r),
        }
    }
    out
}

impl DocCompiler {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Parse and compile source text.
    pub fn compile_src(&mut self, src: &str, ctx: &Ctx<'_>, res_epoch: u64) -> Result<Compiled, Diagnostics> {
        let p = parse_scene(src);
        match p.doc {
            Some(doc) if !p.diagnostics.has_errors() => {
                let mut out = self.compile(&doc, ctx, res_epoch)?;
                let mut w = p.diagnostics;
                w.extend(out.warnings);
                out.warnings = w;
                Ok(out)
            }
            _ => Err(p.diagnostics),
        }
    }

    /// Compile a schema-valid document.
    pub fn compile(&mut self, doc: &SceneDoc, ctx: &Ctx<'_>, res_epoch: u64) -> Result<Compiled, Diagnostics> {
        let context = context_fingerprint(ctx, res_epoch);
        let memo = self.state.as_ref().filter(|m| m.context == context).map(|m| &m.memo);
        let memo_valid = memo.is_some();
        let (resolved, diags) = resolve(doc, ctx, memo, &context);
        let Some(resolved) = resolved else { return Err(diags) };
        let mut warnings = diags;
        let (reused, rebuilt) = (resolved.reused, resolved.rebuilt);
        let nodes = resolved.nodes;
        let next_memo = resolved.memo;

        let hold_max = Dur::parse(&ctx.style.header.motion.hold_max)
            .map_or(Ticks::from_secs_f64(1.2), |d| d.ticks(doc.header.fps));
        warnings.extend(analysis::dead_holds(&resolved.beats, &nodes, &resolved.transitions, hold_max));
        let events = analysis::events(&resolved.beats, &nodes, &resolved.transitions);
        let palette: BTreeMap<String, Rgba> = ctx
            .style
            .header
            .palette
            .iter()
            .filter_map(|(k, v)| Rgba::from_hex(v).map(|c| (k.to_string(), c)))
            .collect();
        let lut = match &ctx.style.header.optics.lut {
            Some(rel) => match ctx.res.template_file(rel) {
                Some(r) => Some(r),
                None => {
                    let mut d = Diagnostics::default();
                    d.push(
                        Diagnostic::new(
                            cue_contracts::codes::Code::ResMissing,
                            format!("the template LUT {rel} does not resolve"),
                        )
                        .path("[optics].lut"),
                    );
                    return Err(d);
                }
            },
            None => None,
        };
        let mut ir = Ir {
            canvas: [doc.header.canvas.w, doc.header.canvas.h],
            fps: doc.header.fps,
            frames: resolved.cut.frames(),
            beats: resolved.beats,
            nodes,
            transitions: resolved.transitions,
            audio: resolved.audio,
            palette,
            optics: ctx.style.header.optics.clone(),
            lut,
            hold_max,
            events,
            graph_hash: ContentHash::of(b""),
        };
        ir.graph_hash = hash(&(ENGINE_VERSION, &ir));

        let invalidated = match &self.state {
            Some(m) if memo_valid => invalidation(&m.ir, &ir),
            _ => vec![FrameRange { start: 0, end: ir.frames }],
        };
        self.state = Some(State { context, memo: next_memo, ir: ir.clone() });
        Ok(Compiled { ir, warnings, invalidated, reused, rebuilt })
    }

    /// The last successful IR.
    #[must_use]
    pub fn last(&self) -> Option<&Ir> {
        self.state.as_ref().map(|m| &m.ir)
    }
}

/// Frame ranges that changed between two IRs of the same space.
#[must_use]
pub fn invalidation(old: &Ir, new: &Ir) -> Vec<FrameRange> {
    let tpf = new.fps.ticks_per_frame();
    if old.fps != new.fps || old.canvas != new.canvas || old.optics != new.optics
        || old.lut != new.lut
        || old.palette != new.palette
    {
        return vec![FrameRange { start: 0, end: new.frames.max(old.frames) }];
    }
    let mut out = Vec::new();
    // beats whose span or camera changed
    let ob: BTreeMap<_, _> = old.beats.iter().map(|b| (&b.id, b)).collect();
    let nb: BTreeMap<_, _> = new.beats.iter().map(|b| (&b.id, b)).collect();
    for id in ob.keys().chain(nb.keys()).collect::<BTreeSet<_>>() {
        match (ob.get(id), nb.get(id)) {
            (Some(a), Some(b)) if a == b => {}
            (a, b) => {
                for x in [a, b].into_iter().flatten() {
                    out.push(frames_of(x.span, tpf));
                }
            }
        }
    }
    // nodes
    let on: BTreeMap<_, _> = old.nodes.iter().map(|n| (&n.id, n)).collect();
    let nn: BTreeMap<_, _> = new.nodes.iter().map(|n| (&n.id, n)).collect();
    for id in on.keys().chain(nn.keys()).collect::<BTreeSet<_>>() {
        match (on.get(id), nn.get(id)) {
            (Some(a), Some(b)) if a.hash == b.hash => {}
            (a, b) => {
                for x in [a, b].into_iter().flatten() {
                    out.push(frames_of(x.span, tpf));
                }
            }
        }
    }
    // transitions: a few frames either side of the cut
    let ot: BTreeSet<String> = old.transitions.iter().map(|t| serde_json::to_string(t).unwrap_or_default()).collect();
    for t in &new.transitions {
        if !ot.contains(&serde_json::to_string(t).unwrap_or_default()) {
            let f = t.at.0.div_euclid(tpf);
            out.push(FrameRange { start: (f - 8).max(0), end: f + 8 });
        }
    }
    if old.frames != new.frames {
        out.push(FrameRange { start: old.frames.min(new.frames), end: old.frames.max(new.frames) });
    }
    merge(out)
}

/// Re-export for callers that only need the diagnostics type.
pub type CompileDiagnostics = Vec<Diagnostic>;
