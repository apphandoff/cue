//! The typed IR: a scene document with every name resolved (roles → fonts, tokens → colours,
//! materials, curves, presets, lights, resources, anchors) and every time on the output
//! timeline. `cue-core` compiles it into a scene graph; nothing downstream reads names again.

use std::collections::BTreeMap;

use cue_contracts::cfg::style::{FontSpec, Material, Optics};
use cue_contracts::doc::node::{
    AnimProp, ArrangeKind, Axis, Camera, Deform, Dir, Generator, GlyphFinish, GlyphPath, GlyphUnit, Lane, Light, MaskEdge,
    MaskKind, Orient, Region, TransitionKind, VectorProps,
};
use cue_contracts::doc::values::{Drift, Range, Shadow, Side};
use cue_contracts::ids::{Anchor, BeatId, ContentHash, MediaRef, NodeId, PartName, ResRef};
use cue_contracts::media::BusEvent;
use cue_contracts::time::{Fps, Ticks};
use serde::{Deserialize, Serialize};

use crate::library::{LightPreset, Spring};

/// Linear-light RGBA from a palette token (sRGB hex decoded, then linearised).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Rgba(pub [f32; 4]);

impl Rgba {
    /// Decode `#rrggbb[aa]` into linear light.
    #[must_use]
    pub fn from_hex(hex: &str) -> Option<Rgba> {
        let h = hex.strip_prefix('#')?;
        let byte = |i: usize| u8::from_str_radix(h.get(i..i + 2)?, 16).ok();
        let (r, g, b) = (byte(0)?, byte(2)?, byte(4)?);
        let a = if h.len() == 8 { byte(6)? } else { 255 };
        let lin = |c: u8| {
            let c = f32::from(c) / 255.0;
            if c <= 0.04045 { c / 12.92 } else { ((c + 0.055) / 1.055).powf(2.4) }
        };
        Some(Rgba([lin(r), lin(g), lin(b), f32::from(a) / 255.0]))
    }
}

/// A half-open span on the output timeline.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Span {
    pub start: Ticks,
    pub end: Ticks,
}

impl Span {
    #[must_use]
    pub fn contains(&self, t: Ticks) -> bool {
        t >= self.start && t < self.end
    }
    #[must_use]
    pub fn union(self, o: Span) -> Span {
        Span { start: self.start.min(o.start), end: self.end.max(o.end) }
    }
}

/// A resolved resource.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResolvedRes {
    pub hash: ContentHash,
    pub path: String,
    pub w: u32,
    pub h: u32,
    pub alpha: bool,
}

/// The font a text node's highlighted words are set in, and their size relative to the line.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TextAccent {
    pub font: FontSpec,
    pub fallbacks: Vec<String>,
    pub scale: f64,
}

/// A resolved easing.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum IrEase {
    Curve(String),
    Spring(Spring),
    LinearOpacityRamp,
    ConstantSpeed,
}

/// An in or out preset scheduled on the timeline.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IrPreset {
    pub name: String,
    pub start: Ticks,
    pub dur: Ticks,
    pub curve: String,
    pub props: BTreeMap<String, [f64; 2]>,
}

/// A resolved animation endpoint.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum IrValue {
    Num(f64),
    Rel { dx: f64, dy: f64 },
    Anchor(Anchor),
}

/// A resolved fill (rig verbs).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum IrFill {
    Colour(Rgba),
    Material(String, Material),
}

/// A resolved motion, scheduled.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum IrMotion {
    Animate {
        prop: AnimProp,
        from: Option<IrValue>,
        to: IrValue,
        ease: IrEase,
        start: Ticks,
        dur: Ticks,
    },
    Spring {
        prop: AnimProp,
        to: IrValue,
        spring: Spring,
        velocity: f64,
        start: Ticks,
    },
    /// Seeded coherent noise: the seed is `hash(node_id, prop)` (00 invariant 3).
    Wiggle {
        prop: AnimProp,
        freq: f64,
        amp: f64,
        octaves: u32,
        seed: u64,
    },
    FollowPath {
        path: NodeId,
        orient: Orient,
        ease: IrEase,
        start: Ticks,
        dur: Ticks,
    },
    Track {
        prop: AnimProp,
        anchor: Anchor,
        lag: f64,
        stiffness: f64,
    },
    Hinge {
        pivot: [f64; 2],
        angle: f64,
        ease: IrEase,
        start: Ticks,
        dur: Ticks,
    },
    Float {
        amp: f64,
        freq: f64,
        seed: u64,
    },
    SnapToSocket {
        from: [f64; 2],
        to: [f64; 2],
        ease: IrEase,
        start: Ticks,
        dur: Ticks,
    },
    MaskFill {
        gradient: [IrFill; 2],
        level: Range,
        edge: MaskEdge,
        ease: IrEase,
        start: Ticks,
        dur: Ticks,
        seed: u64,
    },
    SplitWipe {
        axis: Axis,
        at: f64,
        a: IrFill,
        b: IrFill,
        ease: IrEase,
        start: Ticks,
        dur: Ticks,
    },
    /// This node is card `index` of `count` in a dealt group (v1 §2.4): it moves from the deck
    /// to its place in the deal on `ease` over `start..start + dur`.
    Deal {
        kind: ArrangeKind,
        index: u32,
        count: u32,
        spread: f64,
        ease: IrEase,
        start: Ticks,
        dur: Ticks,
        seed: u64,
    },
}

impl IrMotion {
    /// The window in which this motion moves anything (None = all the time).
    #[must_use]
    pub fn active(&self) -> Option<Span> {
        match self {
            IrMotion::Animate { start, dur, .. }
            | IrMotion::FollowPath { start, dur, .. }
            | IrMotion::Hinge { start, dur, .. }
            | IrMotion::SnapToSocket { start, dur, .. }
            | IrMotion::MaskFill { start, dur, .. }
            | IrMotion::SplitWipe { start, dur, .. }
            | IrMotion::Deal { start, dur, .. } => Some(Span { start: *start, end: *start + *dur }),
            IrMotion::Spring { start, spring, .. } => {
                Some(Span { start: *start, end: *start + Ticks::from_secs_f64(spring.settle_time(0.001).min(10.0)) })
            }
            IrMotion::Wiggle { .. } | IrMotion::Track { .. } | IrMotion::Float { .. } => None,
        }
    }
}

/// A resolved camera.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IrCamera {
    /// Present when the document wrote a camera; absent beats get the template drift only.
    pub authored: Option<Camera>,
    pub ease: Option<IrEase>,
    pub drift: Drift,
    pub span: Span,
    pub seed: u64,
}

/// The kind-specific resolved payload.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum IrKind {
    Matte {
        source: String,
        media: MediaRef,
        src_in: Ticks,
    },
    Plate {
        image: ResolvedRes,
        light: Option<(String, LightPreset)>,
    },
    Prop {
        image: ResolvedRes,
        shadow: Shadow,
    },
    Part {
        set: ResRef,
        part: PartName,
        z_in_set: i32,
        texture: String,
        silhouette: String,
    },
    Text {
        role: String,
        font: FontSpec,
        fallbacks: Vec<String>,
        text: String,
        highlight: Option<String>,
        /// The keyword role the highlight is set in (`[type].keyword`), when there is one.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        accent: Option<TextAccent>,
        /// Engine-native text behaviour of a kit primitive (odometer roll, typing cursor).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        kit: Option<TextKit>,
        /// The glyph engine (v1 §2.1): per-unit 2.5D instances on a path, with a finish.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        glyphs: Option<IrGlyphs>,
    },
    Shape {
        generator: Option<(Generator, BTreeMap<String, f64>)>,
        import: Option<ResolvedRes>,
        /// Where the segment path starts, frame heights from the node's position.
        #[serde(default)]
        start: [f64; 2],
        /// Cubic segments `[c1x, c1y, c2x, c2y, x, y]` in frame heights (y up), starting at the
        /// node's position: canvas segments and the kit's computed paths.
        segments: Vec<[f64; 6]>,
        stroke: Option<Rgba>,
        fill: Option<Rgba>,
        vector: VectorProps,
        /// Draw a dot on the trimmed end (the head of a drawing path, 01 §9.2 `path-draw`).
        #[serde(default)]
        head: bool,
    },
    /// An engine-native kit piece (01 §9): procedural, seeded, drawn by `vello_cpu`.
    Kit(KitDraw),
    Group,
    Light {
        light: Light,
        preset: Option<LightPreset>,
    },
    Fx {
        fx: String,
        amount: f64,
        #[serde(default = "region_all")]
        on: Region,
        /// The pass's shader (`None` for the engine-native glue effects, like `halation`).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        shader: Option<IrShader>,
    },
    /// A live sub-viewport of the source footage framing a tracked anchor (v1 §2.2).
    View {
        of: IrAnchor,
        zoom: f64,
        /// Corner radius, frame heights.
        radius: f64,
        border: Option<Rgba>,
        border_width: f64,
    },
    /// A component instance; its layers are the node's children.
    Web {
        dir: std::path::PathBuf,
        digest: ContentHash,
        config: serde_json::Value,
        behind: bool,
        front: bool,
    },
    Instance {
        component: String,
        version: u32,
    },
}

fn region_all() -> Region {
    Region::All
}

/// A resolved shader: a core library `.wgsl` or a plugin, by content.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IrShader {
    /// `halftone` or `@plugin:crt-glow`.
    pub name: String,
    pub path: String,
    pub hash: ContentHash,
    pub params: Vec<f64>,
}

/// A resolved procedural mask.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IrMask {
    pub kind: MaskKind,
    pub amount: f64,
    pub angle: f64,
    pub feather: f64,
    /// A `map` mask's image.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub map: Option<ResolvedRes>,
}

/// The v1 surface stack of a node.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct IrSurface {
    /// Yaw, degrees.
    #[serde(default)]
    pub spin: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deform: Option<(Deform, f64)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mask: Option<IrMask>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shader: Option<IrShader>,
}

impl IrSurface {
    #[must_use]
    pub fn is_plain(&self) -> bool {
        *self == IrSurface::default()
    }
}

/// Resolved glyph layout.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IrGlyphs {
    pub path: GlyphPath,
    /// What the path goes round (the node's anchor when unset).
    pub around: Option<IrAnchor>,
    pub per: GlyphUnit,
    /// Seconds between units entering.
    pub stagger: f64,
    /// Path radius, frame heights (`None` = fitted to the anchor's tracked box).
    pub radius: Option<f64>,
    /// Arc sweep, degrees.
    pub sweep: f64,
    /// Orbit lean, degrees above the ring's plane.
    pub lean: f64,
    pub finish: GlyphFinish,
}

/// Engine-native text behaviour (01 §9.1).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum TextKit {
    /// `odometer`: each digit rolls on its own cylinder from `from` to the text's number, driven
    /// by the node's `reveal` (0..1); the lowest digit makes `turns` extra revolutions.
    Odometer { from: String, turns: f64 },
    /// `type-cursor`: per-glyph reveal with a blinking caret at the head; `typed` seconds after
    /// the node starts, an OS-style selection drags across `select`, with handles.
    Cursor { select: Option<String>, typed: f64 },
}

/// Air-band particle kinds (`particles-air`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum AirKind {
    Dust,
    Smoke,
    LightLeak,
}

/// Engine-native kit pieces. Sizes are frame heights; every random choice comes from `seed`
/// (00 invariant 3).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum KitDraw {
    /// A strip of paper tape with torn, seeded ends (`tape-label`).
    Tape { w: f64, h: f64, seed: u64 },
    /// Picture-frame moulding around a `w`×`h` opening, bevel-lit (`frame-wrap`).
    Moulding { w: f64, h: f64, border: f64, gold: bool, seed: u64 },
    /// A glass sheen band sweeping across a `w`×`h` pane, positioned by the node's `reveal`.
    Sheen { w: f64, h: f64 },
    /// Seeded particles drifting through a `w`×`h` volume (`particles-air`).
    Particles { kind: AirKind, count: u32, drift: f64, w: f64, h: f64, seed: u64 },
}

/// A resolved anchor (a zone resolves to the beat's free-zone rectangle).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IrAnchor {
    pub name: Anchor,
    #[serde(default)]
    pub zone: Option<[f64; 4]>,
}

/// One resolved node.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IrNode {
    pub id: NodeId,
    pub beat: BeatId,
    pub kind: IrKind,
    /// Absolute z in frame heights (bands resolved; `side="behind"` is subject − 0.05).
    pub z: f64,
    pub side: Option<Side>,
    pub anchor: Option<IrAnchor>,
    /// Signed offset from the anchored rest position, frame heights (taste patches, edit mode).
    pub offset: [f64; 2],
    pub scale: f64,
    pub rotation: f64,
    pub tilt: f64,
    pub opacity: f64,
    pub size: Option<f64>,
    pub lag: f64,
    pub follow_rotation: bool,
    pub span: Span,
    pub enter: Option<IrPreset>,
    pub exit: Option<IrPreset>,
    /// Duration scale from `speed` (07 §2).
    pub speed: f64,
    pub material: Option<(String, Material)>,
    pub tint: Option<Rgba>,
    pub glow: f64,
    pub blur: f64,
    /// Compositing: blend mode, bloom tint, tracking, soft shadow, track matte.
    #[serde(default, skip_serializing_if = "IrComp::is_plain")]
    pub comp: IrComp,
    /// The v1 surface stack (yaw, mesh deform, mask, layer shader).
    #[serde(default, skip_serializing_if = "IrSurface::is_plain")]
    pub surface: IrSurface,
    pub motions: Vec<IrMotion>,
    pub children: Vec<IrNode>,
    /// Content hash of this node's resolved form (tile cache key component, 01 §10).
    pub hash: ContentHash,
}

/// A soft drop shadow: blur radius, opacity and signed offset, all in frame heights.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct IrShadow {
    pub blur: f64,
    pub alpha: f64,
    pub offset: [f64; 2],
}

/// How a node composites (blend modes, bloom tint, track mattes) and how its type is set.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct IrComp {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blend: Option<cue_contracts::doc::node::BlendMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bloom_tint: Option<Rgba>,
    /// Letter spacing in em (text).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tracking: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shadow: Option<IrShadow>,
    /// The node whose picture gates this one, and how.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub matte: Option<(NodeId, cue_contracts::doc::node::TrackMatte)>,
}

impl IrComp {
    #[must_use]
    pub fn is_plain(&self) -> bool {
        *self == IrComp::default()
    }
}

/// A resolved transition.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IrTransition {
    pub id: NodeId,
    pub kind: TransitionKind,
    pub from: BeatId,
    pub to: BeatId,
    /// The cut point between the two beats on the output timeline.
    pub at: Ticks,
    pub motive_node: Option<NodeId>,
    pub dir: Option<Dir>,
}

/// A resolved audio lane clip.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IrAudio {
    pub id: Option<NodeId>,
    pub lane: Lane,
    pub media: MediaRef,
    pub gain_db: f64,
    pub span: Span,
}

/// A resolved beat.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IrBeat {
    pub id: BeatId,
    pub span: Span,
    pub src: Span,
    pub archetype: Option<String>,
    pub camera: IrCamera,
    /// The beat's audio transients in output time, with their strength (v1 §2.5).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hits: Vec<(Ticks, f32)>,
}

/// The whole IR.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Ir {
    pub canvas: [u32; 2],
    pub fps: Fps,
    pub frames: i64,
    pub beats: Vec<IrBeat>,
    pub nodes: Vec<IrNode>,
    pub transitions: Vec<IrTransition>,
    pub audio: Vec<IrAudio>,
    pub palette: BTreeMap<String, Rgba>,
    pub optics: Optics,
    /// The template's 3D LUT (`[optics].lut`), resolved; read by the glue pass (01 §8.2).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lut: Option<ResolvedRes>,
    pub hold_max: Ticks,
    pub events: Vec<BusEvent>,
    pub graph_hash: ContentHash,
}

impl Ir {
    /// Every node, depth first.
    #[must_use]
    pub fn walk(&self) -> Vec<&IrNode> {
        fn go<'a>(n: &'a IrNode, out: &mut Vec<&'a IrNode>) {
            out.push(n);
            for c in &n.children {
                go(c, out);
            }
        }
        let mut out = Vec::new();
        for n in &self.nodes {
            go(n, &mut out);
        }
        out
    }

    #[must_use]
    pub fn node(&self, id: &NodeId) -> Option<&IrNode> {
        self.walk().into_iter().find(|n| &n.id == id)
    }
}

/// A seed from `hash(node_id, param)` (00 invariant 3).
#[must_use]
pub fn seed(node: &str, param: &str) -> u64 {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(node.as_bytes());
    h.update([0u8]);
    h.update(param.as_bytes());
    let d = h.finalize();
    u64::from_le_bytes([d[0], d[1], d[2], d[3], d[4], d[5], d[6], d[7]])
}
