//! The closed node-kind set (01 §2) and its motion children (01 §6). One parser serves the
//! scene document and component layers; slop rules live here once.

use std::collections::BTreeMap;

use kdl::{KdlNode, KdlValue};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::codes::{Code, Diagnostic, closest};
use crate::doc::values::{
    Band, CurveRead, Depth, Drift, Ease, FillRef, LightRef, Range, Shadow, Side, Speed, read_curve,
};
use crate::ids::{Anchor, AssetRef, BeatId, MediaRef, Name, NodeId, PartName, PointRef, ResRef, Role, Token};
use crate::kdlx::{Cx, NodeReader, children, show, unknown_child};
use crate::time::{BeatTime, Dur, DurUnit, TimeRef};

/// The closed set of node kinds. Nothing else can appear in a scene.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum NodeKind {
    Matte,
    Plate,
    Prop,
    Part,
    Text,
    Shape,
    Group,
    Camera,
    Light,
    Component,
    Transition,
    Fx,
    Audio,
    /// A live sub-viewport of the source footage (v1 primitive 2.2).
    View,
}

impl NodeKind {
    /// `source` lives in `timeline`; the rest are listed here.
    pub const ALL: [(&'static str, NodeKind); 14] = [
        ("matte", NodeKind::Matte),
        ("plate", NodeKind::Plate),
        ("prop", NodeKind::Prop),
        ("part", NodeKind::Part),
        ("text", NodeKind::Text),
        ("shape", NodeKind::Shape),
        ("group", NodeKind::Group),
        ("camera", NodeKind::Camera),
        ("light", NodeKind::Light),
        ("component", NodeKind::Component),
        ("transition", NodeKind::Transition),
        ("fx", NodeKind::Fx),
        ("audio", NodeKind::Audio),
        ("view", NodeKind::View),
    ];
    #[must_use]
    pub fn parse(s: &str) -> Option<NodeKind> {
        NodeKind::ALL.iter().find(|(k, _)| *k == s).map(|(_, v)| *v)
    }
    #[must_use]
    pub fn as_str(self) -> &'static str {
        NodeKind::ALL.iter().find(|(_, v)| *v == self).map_or("?", |(k, _)| k)
    }
    /// Visual kinds occupy depth and take placement.
    #[must_use]
    pub const fn is_visual(self) -> bool {
        matches!(
            self,
            NodeKind::Matte
                | NodeKind::Plate
                | NodeKind::Prop
                | NodeKind::Part
                | NodeKind::Text
                | NodeKind::Shape
                | NodeKind::Group
                | NodeKind::Component
                | NodeKind::View
        )
    }
}

/// Placement props: anchors, zones, bands and depth. Never raw x/y (00 invariant 7).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Placement {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub z: Option<Depth>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub anchor: Option<Anchor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub side: Option<Side>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub band: Option<Band>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub scale: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub rotation: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub tilt: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub opacity: Option<f64>,
    /// Size in frame heights.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub size: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub lag: Option<f64>,
    #[serde(default)]
    pub follow_rotation: bool,
    /// Offset from the anchored rest position in frame heights, always signed
    /// (`offset="+0.00,+0.06"`): where edit-mode moves and taste patches land (04 §6, 10 §5).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub offset: Option<[f64; 2]>,
}

/// Style props: looks, presets, materials and tokens. Never hex or font names.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Styling {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub look: Option<Name>,
    #[serde(default, skip_serializing_if = "Option::is_none", rename = "in")]
    #[specta(optional)]
    pub in_: Option<Name>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub out: Option<Name>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub speed: Option<Speed>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub material: Option<Name>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub tint: Option<Token>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub glow: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub blur: Option<f64>,
    /// How the node composites over what is below it (`blend=`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub blend: Option<BlendMode>,
    /// The colour a glowing node's light blooms in (`bloom-tint=`, a palette token).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub bloom_tint: Option<Token>,
    /// Letter spacing in em (`tracking=`, -0.08..=0.4), text only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub tracking: Option<f64>,
    /// A soft drop shadow: blur radius in frame heights (`shadow-blur=`, 0..=0.05).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub shadow_blur: Option<f64>,
    /// The soft shadow's opacity (`shadow-alpha=`, 0..=1; 0 turns it off).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub shadow_alpha: Option<f64>,
    /// The soft shadow's signed offset in frame heights (`shadow-offset="+0.004,-0.006"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub shadow_offset: Option<[f64; 2]>,
    /// The node whose picture gates this one (`matte-of=`, a track matte; never drawn itself).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub matte_of: Option<NodeId>,
    /// How the track matte gates (`matte=`): its alpha, its luminance or its inverted alpha.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub matte: Option<TrackMatte>,
}

/// How a card composites (`blend=`). Normal is premultiplied over.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum BlendMode {
    #[default]
    Normal,
    Add,
    Screen,
    Multiply,
    Overlay,
}

impl BlendMode {
    pub const ALL: [(&'static str, BlendMode); 5] = [
        ("normal", BlendMode::Normal),
        ("add", BlendMode::Add),
        ("screen", BlendMode::Screen),
        ("multiply", BlendMode::Multiply),
        ("overlay", BlendMode::Overlay),
    ];
    #[must_use]
    pub fn as_str(self) -> &'static str {
        BlendMode::ALL.iter().find(|(_, v)| *v == self).map_or("normal", |(k, _)| k)
    }
}

/// How a track matte gates its node (`matte=`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum TrackMatte {
    Alpha,
    Luma,
    AlphaInv,
}

impl TrackMatte {
    pub const ALL: [(&'static str, TrackMatte); 3] =
        [("alpha", TrackMatte::Alpha), ("luma", TrackMatte::Luma), ("alpha-inv", TrackMatte::AlphaInv)];
    #[must_use]
    pub fn as_str(self) -> &'static str {
        TrackMatte::ALL.iter().find(|(_, v)| *v == self).map_or("alpha", |(k, _)| k)
    }
}

/// When a node is on screen, beat-relative.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Timing {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub at: Option<BeatTime>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub until: Option<BeatTime>,
}

/// A plate or prop image: a Resource DB ref or a locked asset.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ImageRef {
    Res { res: ResRef },
    Asset { asset: AssetRef },
}

impl ImageRef {
    pub fn parse(s: &str) -> Result<ImageRef, String> {
        if s.starts_with("@asset:") {
            return AssetRef::parse(s).map(|asset| ImageRef::Asset { asset }).map_err(|e| e.to_string());
        }
        ResRef::parse(s).map(|res| ImageRef::Res { res }).map_err(|e| e.to_string())
    }
}

/// Camera rigs (01 §4). Users and models never keyframe camera fields raw.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "rig", rename_all = "kebab-case")]
pub enum Rig {
    Push { amount: f64, ease: Ease },
    Pull { amount: f64, ease: Ease },
    Truck { dir: Dir, amount: f64, ease: Ease },
    Orbit { target: String, deg: f64, ease: Ease },
    TiltSettle { deg: f64, spring: Name },
    Rack { from: NodeId, to: NodeId },
    Whip { dir: Dir },
    Topdown { height: f64 },
    Follow { anchor: Anchor, lag: f64, stiffness: f64 },
    /// The shot reframed round a tracked anchor (v1 §2.5): the footage pans and rolls so the
    /// anchor (default `subject.head`) holds where it was when the beat began, level with it,
    /// pushed in by `amount` for the crop room. Graphics on tracked anchors stay glued to it.
    Headlock { anchor: Anchor, amount: f64 },
}

/// A screen direction.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum Dir {
    Left,
    Right,
    Up,
    Down,
}

impl Dir {
    pub const ALL: [(&'static str, Dir); 4] =
        [("left", Dir::Left), ("right", Dir::Right), ("up", Dir::Up), ("down", Dir::Down)];
}

/// One camera per beat.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Camera {
    pub rig: Rig,
    /// `None` inherits the template's `[motion] drift` (always a moving drift).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub drift: Option<Drift>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub fov: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub focus: Option<NodeId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub aperture: Option<f64>,
    /// Source speed-ramp into the cut (1.11): the footage accelerates over the beat's last
    /// `ramp-len` seconds from 1× to this peak speed (exponential ease-in), sampled through the
    /// shutter so fast spans smear. Audio keeps the authored span.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub ramp: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub ramp_len: Option<f64>,
}

/// Light kinds (01 §5).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum LightKind {
    Cone,
    SpotSweep,
    Area,
    Rim,
    Ambient,
}

impl LightKind {
    pub const ALL: [(&'static str, LightKind); 5] = [
        ("cone", LightKind::Cone),
        ("spot-sweep", LightKind::SpotSweep),
        ("area", LightKind::Area),
        ("rim", LightKind::Rim),
        ("ambient", LightKind::Ambient),
    ];
}

/// A virtual light.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Light {
    pub kind: LightKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub preset: Option<Name>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub aim: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub angle: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub softness: Option<f64>,
    /// Colour temperature in kelvin.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub warmth: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub intensity: Option<f64>,
}

/// Motivated transitions (01 §7). There is no crossfade.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum TransitionKind {
    Whip,
    RackBridge,
    Flash,
    PunchThrough,
    PanelSlide,
    TapeWipe,
    ObjectCarry,
    HardCut,
    MatchMove,
    /// The next beat bleeds in through an ink threshold (v1).
    InkBleed,
    /// A directional speed smear carries the cut (v1).
    Smear,
    /// Everything rushes radially from the centre across the cut.
    ZoomBlur,
    /// A bloom-white flash of light covers the cut.
    BloomFlash,
}

impl TransitionKind {
    pub const ALL: [(&'static str, TransitionKind); 13] = [
        ("whip", TransitionKind::Whip),
        ("rack-bridge", TransitionKind::RackBridge),
        ("flash", TransitionKind::Flash),
        ("punch-through", TransitionKind::PunchThrough),
        ("panel-slide", TransitionKind::PanelSlide),
        ("tape-wipe", TransitionKind::TapeWipe),
        ("object-carry", TransitionKind::ObjectCarry),
        ("hard-cut", TransitionKind::HardCut),
        ("match-move", TransitionKind::MatchMove),
        ("ink-bleed", TransitionKind::InkBleed),
        ("smear", TransitionKind::Smear),
        ("zoom-blur", TransitionKind::ZoomBlur),
        ("bloom-flash", TransitionKind::BloomFlash),
    ];
    /// The motive a kind must cite.
    #[must_use]
    pub const fn motive_kind(self) -> MotiveKind {
        match self {
            TransitionKind::Whip | TransitionKind::Smear | TransitionKind::ZoomBlur => MotiveKind::Camera,
            TransitionKind::BloomFlash => MotiveKind::Exposure,
            TransitionKind::InkBleed => MotiveKind::Exposure,
            TransitionKind::RackBridge => MotiveKind::Focus,
            TransitionKind::Flash => MotiveKind::Exposure,
            TransitionKind::PunchThrough | TransitionKind::TapeWipe | TransitionKind::ObjectCarry => MotiveKind::Node,
            TransitionKind::PanelSlide => MotiveKind::Panels,
            TransitionKind::HardCut => MotiveKind::Rhythm,
            TransitionKind::MatchMove => MotiveKind::Motion,
        }
    }
}

/// What a transition's motive is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum MotiveKind {
    Camera,
    Focus,
    Exposure,
    Node,
    Panels,
    Rhythm,
    Motion,
}

/// A transition's motive: a motion/optic word or the node it carries through.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Motive {
    Camera,
    Focus,
    Exposure,
    Panels,
    Rhythm,
    Motion,
    Node { node: NodeId },
}

/// A transition between two beats.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Transition {
    pub kind: TransitionKind,
    pub from: BeatId,
    pub to: BeatId,
    pub motive: Motive,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub dir: Option<Dir>,
}

/// Audio lanes (01 §11). `sfx` is reserved until v1.5 and does not parse in a document.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum Lane {
    Voice,
    Music,
}

/// Named path generators (01 §9.3): no model writes a control point.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum Generator {
    Arc,
    SCurve,
    Spiral,
    Rise,
    Ring,
    Rail,
    Line,
    Rect,
    Circle,
    Pill,
    Polygon,
}

impl Generator {
    pub const ALL: [(&'static str, Generator); 11] = [
        ("arc", Generator::Arc),
        ("s-curve", Generator::SCurve),
        ("spiral", Generator::Spiral),
        ("rise", Generator::Rise),
        ("ring", Generator::Ring),
        ("rail", Generator::Rail),
        ("line", Generator::Line),
        ("rect", Generator::Rect),
        ("circle", Generator::Circle),
        ("pill", Generator::Pill),
        ("polygon", Generator::Polygon),
    ];
}

/// Where a shape's geometry comes from.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ShapeSource {
    Generator {
        generator: Generator,
        dials: BTreeMap<String, f64>,
    },
    /// Imported vector art (`@res:vectors/...`), never an inline string.
    Import {
        res: ResRef,
    },
    /// Canvas-only segments, ≤ 12 (05 §4).
    Segments {
        segments: Vec<[f64; 6]>,
    },
}

/// The vector props every shape carries (01 §9.3).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct VectorProps {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub stroke: Option<Token>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub fill: Option<Token>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub width: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub trim: Option<Range>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub dash: Option<Vec<f64>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub taper: Option<Range>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub ticks: Option<u32>,
    #[serde(default)]
    pub facets: bool,
    /// `boil` strength 0..1 on control points.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub boil: Option<f64>,
}

/// A slot value on a component instance.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(untagged)]
pub enum SlotValue {
    One(String),
    List(Vec<String>),
}

/// How a group deals its children (v1 §2.4): each child is a card, dealt in document order.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum ArrangeKind {
    /// Hand-fanned: the cards open round a grip point below the deck.
    Fan,
    /// A staircase stepping back in depth, each card landing after the last.
    Cascade,
    /// Thrown cards: each falls in turning in 3D and settles at its own small angle.
    Tumble,
    /// A 2.5D diorama: the cards are layers that drift against each other by depth.
    Diorama,
}

impl ArrangeKind {
    pub const ALL: [(&'static str, ArrangeKind); 4] = [
        ("fan", ArrangeKind::Fan),
        ("cascade", ArrangeKind::Cascade),
        ("tumble", ArrangeKind::Tumble),
        ("diorama", ArrangeKind::Diorama),
    ];
}

/// A group's deal: `group "b04.deck" arrange="fan" spread=1 stagger="0.06s" over="0.7s"
/// curve="snap-settle"`. Every card's move runs on the named curve, so a deal is never linear.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Arrange {
    pub kind: ArrangeKind,
    /// How far the deck opens (fan angle, cascade step, throw height, parallax travel), 0..3,
    /// 1 when absent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub spread: Option<f64>,
    /// Delay from one card to the next.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub stagger: Option<Dur>,
    /// Each card's move.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub over: Option<Dur>,
    /// The library curve each card moves on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub curve: Option<Name>,
}

/// The kind-specific body of a node.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "node", rename_all = "lowercase")]
pub enum NodeBody {
    Matte {
        of: String,
    },
    Plate {
        image: ImageRef,
        light: LightRef,
    },
    Prop {
        image: ImageRef,
        shadow: Shadow,
    },
    Part {
        set: ResRef,
        name: PartName,
    },
    Text {
        role: Role,
        slot: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[specta(optional)]
        highlight: Option<String>,
        /// Glyph layout, kinetics and finish (v1 primitive 2.1).
        #[serde(default, skip_serializing_if = "Glyphs::is_plain")]
        #[specta(optional)]
        glyphs: Glyphs,
    },
    Shape {
        source: ShapeSource,
        vector: VectorProps,
    },
    Group {
        /// The group's children laid out as a physical deck (v1 §2.4).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[specta(optional)]
        arrange: Option<Arrange>,
    },
    Camera(Camera),
    Light(Light),
    Component {
        #[serde(rename = "use")]
        use_: Name,
        slots: BTreeMap<String, SlotValue>,
        dials: BTreeMap<String, f64>,
    },
    Transition(Transition),
    Fx {
        fx: ShaderRef,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[specta(optional)]
        amount: Option<f64>,
        /// Where the pass applies, split by the subject matte (default all).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[specta(optional)]
        on: Option<Region>,
        /// The shader's `params[16]`.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        #[specta(optional)]
        params: Vec<f64>,
    },
    Audio {
        lane: Lane,
        media: MediaRef,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[specta(optional)]
        gain_db: Option<f64>,
    },
    /// A live, tracked crop of the source footage shown as a card (eye/mouth PIPs, a screen
    /// inside a CRT, a video page): `of` is the anchor whose tracked box it frames.
    View {
        of: Anchor,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[specta(optional)]
        zoom: Option<f64>,
        /// Corner radius in frame heights (0 = square; ≥ half the size = a circle).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[specta(optional)]
        radius: Option<f64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[specta(optional)]
        border: Option<Token>,
        /// Border width in frame heights.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[specta(optional)]
        border_width: Option<f64>,
    },
}

/// Properties an animation may drive (01 §6, the Q1 set plus engine-internal and vector props).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum AnimProp {
    Position,
    Rotation,
    Tilt,
    Scale,
    Opacity,
    Size,
    Focus,
    Blur,
    Glow,
    Reveal,
    Trim,
    Dash,
    Morph,
    Taper,
    Fill,
    /// Yaw about the card's vertical axis (degrees).
    Spin,
    /// The mesh deform's amount.
    Deform,
    /// The procedural mask's amount (how much of the layer shows).
    Mask,
}

impl AnimProp {
    pub const ALL: [(&'static str, AnimProp); 18] = [
        ("position", AnimProp::Position),
        ("rotation", AnimProp::Rotation),
        ("tilt", AnimProp::Tilt),
        ("scale", AnimProp::Scale),
        ("opacity", AnimProp::Opacity),
        ("size", AnimProp::Size),
        ("focus", AnimProp::Focus),
        ("blur", AnimProp::Blur),
        ("glow", AnimProp::Glow),
        ("reveal", AnimProp::Reveal),
        ("trim", AnimProp::Trim),
        ("dash", AnimProp::Dash),
        ("morph", AnimProp::Morph),
        ("taper", AnimProp::Taper),
        ("fill", AnimProp::Fill),
        ("spin", AnimProp::Spin),
        ("deform", AnimProp::Deform),
        ("mask", AnimProp::Mask),
    ];
}

/// An animation endpoint: a number, a relative offset (`+0.06`), or an anchor/zone.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AnimValue {
    Num {
        v: f64,
    },
    /// Offsets in frame heights relative to the node's resting placement.
    Rel {
        dx: f64,
        dy: f64,
    },
    Anchor {
        anchor: Anchor,
    },
}

/// Path orientation for path follow.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum Orient {
    Tangent,
    Fixed,
}

/// A mask-fill edge.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum MaskEdge {
    Clean,
    Cloud,
}

/// The five one-line rig verbs (01 §6). Pivots and sockets are manifest names, never coordinates.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "verb", rename_all = "snake_case")]
pub enum RigVerb {
    Hinge { pivot: PointRef, angle: f64, ease: Ease },
    Float { amp: f64, freq: f64 },
    SnapToSocket { from: PointRef, to: PointRef, ease: Ease },
    MaskFill { gradient: [FillRef; 2], level: Range, edge: MaskEdge, ease: Ease },
    SplitWipe { axis: Axis, at: f64, a: FillRef, b: FillRef, ease: Ease },
}

/// A wipe axis.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum Axis {
    X,
    Y,
}

/// The only ways to animate (01 §6).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "motion", rename_all = "kebab-case")]
pub enum MotionKind {
    Animate {
        prop: AnimProp,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[specta(optional)]
        from: Option<AnimValue>,
        to: AnimValue,
        ease: Ease,
        over: Dur,
    },
    Spring {
        prop: AnimProp,
        to: AnimValue,
        stiffness: f64,
        damping: f64,
        mass: f64,
        velocity: f64,
    },
    Wiggle {
        prop: AnimProp,
        freq: f64,
        amp: f64,
        octaves: u32,
    },
    FollowPath {
        path: NodeId,
        orient: Orient,
        ease: Ease,
        over: Dur,
    },
    Track {
        prop: AnimProp,
        anchor: Anchor,
        lag: f64,
        stiffness: f64,
    },
    Rig(RigVerb),
}

/// One motion with its start time.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Motion {
    pub kind: MotionKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub at: Option<BeatTime>,
}

/// A typed node of the scene document.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Node {
    pub id: NodeId,
    /// 1-based source line.
    pub line: u32,
    pub body: NodeBody,
    #[serde(default)]
    pub place: Placement,
    #[serde(default)]
    pub style: Styling,
    #[serde(default)]
    pub timing: Timing,
    /// The v1 surface stack: yaw, mesh deform, mask, layer shader.
    #[serde(default, skip_serializing_if = "Surface::is_plain")]
    #[specta(optional)]
    pub surface: Surface,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub motion: Vec<Motion>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub children: Vec<Node>,
}

const PLACE_KEYS: &[&str] = &[
    "z",
    "anchor",
    "side",
    "zone",
    "band",
    "scale",
    "rotation",
    "tilt",
    "opacity",
    "size",
    "lag",
    "follow-rotation",
    "offset",
];
const STYLE_KEYS: &[&str] = &[
    "look",
    "in",
    "out",
    "speed",
    "material",
    "tint",
    "glow",
    "blur",
    "blend",
    "bloom-tint",
    "tracking",
    "shadow-blur",
    "shadow-alpha",
    "shadow-offset",
    "matte-of",
    "matte",
];
const SURFACE_KEYS: &[&str] =
    &["spin", "deform", "deform-amount", "mask", "mask-amount", "mask-angle", "mask-feather", "shader", "params"];
const TIME_KEYS: &[&str] = &["at", "until"];
const MOTION_NODES: &[&str] = &[
    "animate",
    "spring",
    "wiggle",
    "follow-path",
    "track",
    "hinge",
    "float",
    "snap_to_socket",
    "mask_fill",
    "split_wipe",
];
const RIG_VERBS: &[&str] = &["hinge", "float", "snap_to_socket", "mask_fill", "split_wipe"];

/// Kind-specific property names.
#[must_use]
pub fn kind_keys(kind: NodeKind) -> &'static [&'static str] {
    match kind {
        NodeKind::Matte => &["of"],
        NodeKind::Plate => &["res", "light"],
        NodeKind::Prop => &["res", "shadow", "reason", "light"],
        NodeKind::Part => &["set", "name"],
        NodeKind::Text => {
            &["role", "slot", "highlight", "case", "path", "around", "per", "stagger", "radius", "sweep", "lean", "finish"]
        }
        NodeKind::Shape => &[
            "generator",
            "import",
            "stroke",
            "fill",
            "width",
            "trim",
            "dash",
            "taper",
            "ticks",
            "facets",
            "boil",
            "radius",
            "sweep",
            "turns",
            "count",
            "length",
            "rings",
            "sides",
            "segments",
            "path",
        ],
        NodeKind::Group => &["arrange", "spread", "stagger", "over", "curve"],
        NodeKind::Camera => &[
            "rig",
            "amount",
            "curve",
            "spring",
            "dir",
            "target",
            "deg",
            "from",
            "to",
            "height",
            "anchor",
            "lag",
            "stiffness",
            "drift",
            "reason",
            "fov",
            "focus",
            "aperture",
            "ramp",
            "ramp-len",
        ],
        NodeKind::Light => &["kind", "preset", "aim", "angle", "softness", "warmth", "intensity"],
        NodeKind::Component => &["use"],
        NodeKind::Transition => &["kind", "from", "to", "motive", "dir"],
        NodeKind::Fx => &["kind", "amount", "on", "params", "z"],
        NodeKind::Audio => &["lane", "media", "gain"],
        NodeKind::View => &["of", "zoom", "radius", "border", "border-width"],
    }
}

/// The keys a node of `kind` accepts.
#[must_use]
pub fn allowed_keys(kind: NodeKind) -> Vec<&'static str> {
    let mut v: Vec<&'static str> = kind_keys(kind).to_vec();
    if kind.is_visual() {
        v.extend_from_slice(PLACE_KEYS);
        v.extend_from_slice(STYLE_KEYS);
        v.extend_from_slice(SURFACE_KEYS);
    }
    if !matches!(kind, NodeKind::Camera) {
        v.extend_from_slice(TIME_KEYS);
    } else {
        v.push("at");
    }
    v.sort_unstable();
    v.dedup();
    v
}

/// How a node id is supplied: scene nodes carry a `NodeId`, component layers a layer name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IdMode {
    /// `<kind> "<node id>" …` in a scene.
    Scene,
    /// `layer "<name>" <kind> …` in a component.
    Layer,
    /// `<kind> …` with no id (a component's own camera or light).
    Bare,
}

fn ease_from(
    cx: &mut Cx<'_>,
    r: &mut NodeReader<'_>,
    curve_key: &str,
    spring_key: Option<&str>,
) -> Option<Option<Ease>> {
    if let Some(sk) = spring_key
        && r.has(sk)
    {
        let s = r.str(cx, sk)?;
        return match Name::parse(&s) {
            Ok(name) => Some(Some(Ease::Spring { name })),
            Err(e) => {
                let pos = cx.node_pos(r.node);
                cx.emit(Diagnostic::new(Code::BadValue, e.to_string()).at(r.at.clone()).path(sk).pos(Some(pos)));
                None
            }
        };
    }
    if !r.has(curve_key) {
        return Some(None);
    }
    let s = r.str(cx, curve_key)?;
    match read_curve(&s) {
        Ok(CurveRead::Named(name)) => Some(Some(Ease::Curve { name })),
        Ok(CurveRead::Linear) => {
            let pos = cx.node_pos(r.node);
            cx.emit(
                Diagnostic::new(Code::SlopLinear, format!("linear easing on `{}`", r.name()))
                    .at(r.at.clone())
                    .path(curve_key)
                    .pos(Some(pos)),
            );
            None
        }
        Err((code, msg)) => {
            let pos = cx.node_pos(r.node);
            cx.emit(Diagnostic::new(code, msg).at(r.at.clone()).path(curve_key).pos(Some(pos)));
            None
        }
    }
}

/// Default ease when an author omits `curve`: the library's `glide` (cue-doc substitutes the
/// template's default curve, the first of `[motion] curves`, when it resolves the node).
fn default_ease() -> Ease {
    Ease::Curve { name: Name::known("glide") }
}

fn time_prop(cx: &mut Cx<'_>, r: &mut NodeReader<'_>, key: &str) -> Option<BeatTime> {
    if !r.has(key) {
        return None;
    }
    let pos = cx.node_pos(r.node);
    let s = match r.take(cx, key)? {
        KdlValue::String(s) => s.clone(),
        other => {
            cx.emit(
                Diagnostic::new(Code::TimeExpr, format!("`{key}` is a beat-relative time string, got {}", show(other)))
                    .at(r.at.clone())
                    .path(key)
                    .pos(Some(pos)),
            );
            return None;
        }
    };
    match TimeRef::parse(&s) {
        Ok(TimeRef::Beat(b)) => Some(b),
        Ok(TimeRef::Absolute { .. }) => {
            if !cx.canvas {
                cx.emit(
                    Diagnostic::new(Code::AbsoluteTime, format!("absolute time {s:?}"))
                        .at(r.at.clone())
                        .path(key)
                        .pos(Some(pos)),
                );
            }
            None
        }
        Err(e) => {
            cx.emit(Diagnostic::new(Code::TimeExpr, e.to_string()).at(r.at.clone()).path(key).pos(Some(pos)));
            None
        }
    }
}

fn dur_prop(cx: &mut Cx<'_>, r: &mut NodeReader<'_>, key: &str) -> Option<Dur> {
    r.parsed(cx, key, Code::TimeExpr, Dur::parse)
}

fn token_prop(cx: &mut Cx<'_>, r: &mut NodeReader<'_>, key: &str) -> Option<Token> {
    let s = r.str(cx, key)?;
    if crate::kdlx::is_colour_literal(&s) {
        return None; // reported by the document-wide hex scan
    }
    match Token::parse(&s) {
        Ok(t) => Some(t),
        Err(e) => {
            let pos = cx.node_pos(r.node);
            cx.emit(Diagnostic::new(Code::BadValue, e.to_string()).at(r.at.clone()).path(key).pos(Some(pos)));
            None
        }
    }
}

fn name_prop(cx: &mut Cx<'_>, r: &mut NodeReader<'_>, key: &str) -> Option<Name> {
    r.parsed(cx, key, Code::BadValue, Name::parse)
}

fn anim_value(cx: &mut Cx<'_>, r: &mut NodeReader<'_>, key: &str, prop: AnimProp) -> Option<AnimValue> {
    let pos = cx.node_pos(r.node);
    let v = r.take(cx, key)?;
    match v {
        KdlValue::Integer(_) | KdlValue::Float(_) => {
            let n = match v {
                KdlValue::Integer(i) => *i as f64,
                KdlValue::Float(f) => *f,
                _ => 0.0,
            };
            if prop == AnimProp::Position && !cx.canvas {
                cx.emit(
                    Diagnostic::new(
                        Code::SlopRawCoord,
                        "a position is an anchor, a zone or a relative offset like \"+0.06\"",
                    )
                    .at(r.at.clone())
                    .path(key)
                    .pos(Some(pos)),
                );
                return None;
            }
            Some(AnimValue::Num { v: n })
        }
        KdlValue::String(s) => {
            let t = s.trim();
            if t.starts_with('+') || t.starts_with('-') {
                let mut it = t.split(',');
                let dx_s = it.next().unwrap_or_default();
                let dy_s = it.next();
                let parse = |x: &str| x.trim().parse::<f64>().ok().filter(|f| f.is_finite());
                let (dx, dy) = match (parse(dx_s), dy_s.map(parse)) {
                    (Some(d), None) if prop == AnimProp::Position => (0.0, d),
                    (Some(d), None) => (d, 0.0),
                    (Some(a), Some(Some(b))) => (a, b),
                    _ => {
                        cx.emit(
                            Diagnostic::new(
                                Code::BadValue,
                                format!("relative offset {t:?} is \"+dy\" or \"+dx,+dy\" in frame heights"),
                            )
                            .at(r.at.clone())
                            .path(key)
                            .pos(Some(pos)),
                        );
                        return None;
                    }
                };
                return Some(AnimValue::Rel { dx, dy });
            }
            match Anchor::parse(t) {
                Ok(anchor) => Some(AnimValue::Anchor { anchor }),
                Err(e) => {
                    cx.emit(Diagnostic::new(Code::BadValue, e.to_string()).at(r.at.clone()).path(key).pos(Some(pos)));
                    None
                }
            }
        }
        other => {
            cx.emit(
                Diagnostic::new(Code::BadValue, format!("`{key}` is a number, offset or anchor, got {}", show(other)))
                    .at(r.at.clone())
                    .path(key)
                    .pos(Some(pos)),
            );
            None
        }
    }
}

/// Parse one motion child. `is_part` enables the rig verbs.
pub fn parse_motion(cx: &mut Cx<'_>, owner: &str, n: &KdlNode, is_part: bool) -> Option<Motion> {
    let name = n.name().value();
    let at_s = format!("{owner}.{name}");
    let mut r = NodeReader::new(n, at_s.clone());
    if RIG_VERBS.contains(&name) && !is_part {
        let pos = cx.node_pos(n);
        cx.emit(
            Diagnostic::new(Code::UnknownNode, format!("rig verb `{name}` animates a `part`; this node is not one"))
                .at(owner.to_owned())
                .pos(Some(pos)),
        );
        return None;
    }
    let req = |cx: &mut Cx<'_>, r: &NodeReader<'_>, keys: &[&str]| -> bool {
        let mut ok = true;
        for k in keys {
            if !r.has(k) {
                r.missing(cx, k, Code::MissingField);
                ok = false;
            }
        }
        ok
    };
    let mut ok = true;
    let kind = match name {
        "animate" => {
            ok &= req(cx, &r, &["prop", "to", "over"]);
            let prop = r.one_of(cx, "prop", &AnimProp::ALL);
            let over = dur_prop(cx, &mut r, "over");
            let ease = if r.has("curve") {
                let s = r.str(cx, "curve");
                match s.as_deref().map(read_curve) {
                    Some(Ok(CurveRead::Named(name))) => Some(Ease::Curve { name }),
                    Some(Ok(CurveRead::Linear)) => {
                        // the one legal linear: an opacity ramp under 3 frames
                        let frames = over.map(|d| d.ticks(cx.fps).0 as f64 / cx.fps.ticks_per_frame() as f64);
                        if prop == Some(AnimProp::Opacity) && frames.is_some_and(|f| f < 3.0) {
                            Some(Ease::LinearOpacityRamp)
                        } else {
                            let pos = cx.node_pos(n);
                            cx.emit(
                                Diagnostic::new(Code::SlopLinear, "linear easing on a visible move")
                                    .at(owner.to_owned())
                                    .path(format!("{name}.curve"))
                                    .pos(Some(pos)),
                            );
                            None
                        }
                    }
                    Some(Err((code, msg))) => {
                        let pos = cx.node_pos(n);
                        cx.emit(
                            Diagnostic::new(code, msg)
                                .at(owner.to_owned())
                                .path(format!("{name}.curve"))
                                .pos(Some(pos)),
                        );
                        None
                    }
                    None => None,
                }
            } else if r.has("spring") {
                name_prop(cx, &mut r, "spring").map(|name| Ease::Spring { name })
            } else {
                Some(default_ease())
            };
            let from = match prop {
                Some(p) if r.has("from") => anim_value(cx, &mut r, "from", p),
                _ => None,
            };
            let to = prop.and_then(|p| anim_value(cx, &mut r, "to", p));
            match (prop, to, ease, over) {
                (Some(prop), Some(to), Some(ease), Some(over)) => {
                    Some(MotionKind::Animate { prop, from, to, ease, over })
                }
                _ => None,
            }
        }
        "spring" => {
            ok &= req(cx, &r, &["prop", "to"]);
            let prop = r.one_of(cx, "prop", &AnimProp::ALL);
            let to = prop.and_then(|p| anim_value(cx, &mut r, "to", p));
            let stiffness = r.num_in(cx, "stiffness", 1.0, 2000.0).unwrap_or(170.0);
            let damping = r.num_in(cx, "damping", 0.0, 200.0).unwrap_or(26.0);
            let mass = r.num_in(cx, "mass", 0.01, 100.0).unwrap_or(1.0);
            let velocity = r.num(cx, "velocity").unwrap_or(0.0);
            match (prop, to) {
                (Some(prop), Some(to)) => Some(MotionKind::Spring { prop, to, stiffness, damping, mass, velocity }),
                _ => None,
            }
        }
        "wiggle" => {
            ok &= req(cx, &r, &["prop", "freq", "amp"]);
            let prop = r.one_of(cx, "prop", &AnimProp::ALL);
            let freq = r.num_in(cx, "freq", 0.01, 30.0);
            let amp = r.num_in(cx, "amp", 0.0, 1.0);
            let octaves = r.int(cx, "octaves").unwrap_or(1).clamp(1, 8) as u32;
            match (prop, freq, amp) {
                (Some(prop), Some(freq), Some(amp)) => Some(MotionKind::Wiggle { prop, freq, amp, octaves }),
                _ => None,
            }
        }
        "follow-path" => {
            ok &= req(cx, &r, &["path", "over"]);
            let path = r.parsed(cx, "path", Code::NodeId, NodeId::parse);
            let orient = if r.has("orient") {
                r.one_of(cx, "orient", &[("tangent", Orient::Tangent), ("fixed", Orient::Fixed)])
            } else {
                Some(Orient::Tangent)
            };
            let over = dur_prop(cx, &mut r, "over");
            let constant = r.bool(cx, "constant-speed").unwrap_or(false);
            let ease = if constant {
                match r.str(cx, "reason") {
                    Some(reason) if !reason.trim().is_empty() => Some(Ease::ConstantSpeed { reason }),
                    _ => {
                        let pos = cx.node_pos(n);
                        cx.emit(
                            Diagnostic::new(Code::SlopLinear, "constant-speed path progress needs reason=\"…\"")
                                .at(owner.to_owned())
                                .path("follow-path.reason")
                                .pos(Some(pos)),
                        );
                        None
                    }
                }
            } else {
                match ease_from(cx, &mut r, "curve", None) {
                    Some(Some(e)) => Some(e),
                    Some(None) => Some(default_ease()),
                    None => None,
                }
            };
            match (path, orient, ease, over) {
                (Some(path), Some(orient), Some(ease), Some(over)) => {
                    Some(MotionKind::FollowPath { path, orient, ease, over })
                }
                _ => None,
            }
        }
        "track" => {
            ok &= req(cx, &r, &["anchor"]);
            let prop = if r.has("prop") { r.one_of(cx, "prop", &AnimProp::ALL) } else { Some(AnimProp::Position) };
            let anchor = r.parsed(cx, "anchor", Code::BadValue, Anchor::parse);
            let lag = r.num_in(cx, "lag", 0.0, 0.3).unwrap_or(0.08);
            let stiffness = r.num_in(cx, "stiffness", 1.0, 2000.0).unwrap_or(200.0);
            match (prop, anchor) {
                (Some(prop), Some(anchor)) => Some(MotionKind::Track { prop, anchor, lag, stiffness }),
                _ => None,
            }
        }
        "hinge" => {
            ok &= req(cx, &r, &["pivot", "angle"]);
            let pivot = r.parsed(cx, "pivot", Code::BadValue, PointRef::parse);
            let angle = r.num_in(cx, "angle", -360.0, 360.0);
            let ease = ease_from(cx, &mut r, "curve", Some("spring")).map(|e| e.unwrap_or_else(default_ease));
            match (pivot, angle, ease) {
                (Some(pivot), Some(angle), Some(ease)) => Some(MotionKind::Rig(RigVerb::Hinge { pivot, angle, ease })),
                _ => None,
            }
        }
        "float" => {
            ok &= req(cx, &r, &["amp", "freq"]);
            let amp = r.num_in(cx, "amp", 0.0, 0.2);
            let freq = r.num_in(cx, "freq", 0.01, 10.0);
            match (amp, freq) {
                (Some(amp), Some(freq)) => Some(MotionKind::Rig(RigVerb::Float { amp, freq })),
                _ => None,
            }
        }
        "snap_to_socket" => {
            ok &= req(cx, &r, &["from", "to"]);
            let from = r.parsed(cx, "from", Code::BadValue, PointRef::parse);
            let to = r.parsed(cx, "to", Code::BadValue, PointRef::parse);
            let ease = ease_from(cx, &mut r, "curve", None).map(|e| e.unwrap_or_else(default_ease));
            match (from, to, ease) {
                (Some(from), Some(to), Some(ease)) => Some(MotionKind::Rig(RigVerb::SnapToSocket { from, to, ease })),
                _ => None,
            }
        }
        "mask_fill" => {
            ok &= req(cx, &r, &["gradient", "level"]);
            let gradient = r.str(cx, "gradient").and_then(|g| {
                let parsed = g.split_once('>').map(|(a, b)| (FillRef::parse(a.trim()), FillRef::parse(b.trim())));
                match parsed {
                    Some((Ok(a), Ok(b))) => Some([a, b]),
                    _ => {
                        let pos = cx.node_pos(n);
                        cx.emit(
                            Diagnostic::new(
                                Code::BadValue,
                                format!("gradient {g:?} is \"<token>><token>\" (accent>paper)"),
                            )
                            .at(owner.to_owned())
                            .path("mask_fill.gradient")
                            .pos(Some(pos)),
                        );
                        None
                    }
                }
            });
            let level = r.parsed(cx, "level", Code::BadValue, Range::parse);
            let edge = if r.has("edge") {
                r.one_of(cx, "edge", &[("clean", MaskEdge::Clean), ("cloud", MaskEdge::Cloud)])
            } else {
                Some(MaskEdge::Clean)
            };
            let ease = ease_from(cx, &mut r, "curve", None).map(|e| e.unwrap_or_else(default_ease));
            match (gradient, level, edge, ease) {
                (Some(gradient), Some(level), Some(edge), Some(ease)) => {
                    Some(MotionKind::Rig(RigVerb::MaskFill { gradient, level, edge, ease }))
                }
                _ => None,
            }
        }
        "split_wipe" => {
            ok &= req(cx, &r, &["axis", "a", "b"]);
            let axis = r.one_of(cx, "axis", &[("x", Axis::X), ("y", Axis::Y)]);
            // a numeric `at` is the divider position; a string `at` is the start time
            let divider = match r.node.get("at") {
                Some(KdlValue::Integer(_) | KdlValue::Float(_)) => r.num_in(cx, "at", 0.0, 1.0),
                _ => Some(0.5),
            };
            let fill = |cx: &mut Cx<'_>, r: &mut NodeReader<'_>, k: &str| {
                let s = r.str(cx, k)?;
                match FillRef::parse(&s) {
                    Ok(f) => Some(f),
                    Err(e) => {
                        let pos = cx.node_pos(r.node);
                        cx.emit(Diagnostic::new(Code::BadValue, e).at(r.at.clone()).path(k).pos(Some(pos)));
                        None
                    }
                }
            };
            let a = fill(cx, &mut r, "a");
            let b = fill(cx, &mut r, "b");
            let ease = ease_from(cx, &mut r, "curve", None).map(|e| e.unwrap_or_else(default_ease));
            match (axis, divider, a, b, ease) {
                (Some(axis), Some(at), Some(a), Some(b), Some(ease)) => {
                    Some(MotionKind::Rig(RigVerb::SplitWipe { axis, at, a, b, ease }))
                }
                _ => None,
            }
        }
        _ => {
            unknown_child(cx, owner, n, MOTION_NODES);
            return None;
        }
    };
    let at = match r.node.get("at") {
        Some(KdlValue::String(_)) => time_prop(cx, &mut r, "at"),
        _ => None,
    };
    let allowed: &[&str] = match name {
        "animate" => &["prop", "from", "to", "curve", "spring", "over", "at"],
        "spring" => &["prop", "to", "stiffness", "damping", "mass", "velocity", "at"],
        "wiggle" => &["prop", "freq", "amp", "octaves", "at"],
        "follow-path" => &["path", "orient", "curve", "over", "constant-speed", "reason", "at"],
        "track" => &["prop", "anchor", "lag", "stiffness", "at"],
        "hinge" => &["pivot", "angle", "curve", "spring", "at"],
        "float" => &["amp", "freq", "at"],
        "snap_to_socket" => &["from", "to", "curve", "at"],
        "mask_fill" => &["gradient", "level", "edge", "curve", "at"],
        "split_wipe" => &["axis", "at", "a", "b", "curve"],
        _ => &[],
    };
    r.finish(cx, allowed);
    if !children(n).is_empty() {
        let pos = cx.node_pos(n);
        cx.emit(Diagnostic::new(Code::UnknownNode, format!("`{name}` takes no children")).at(at_s).pos(Some(pos)));
    }
    if !ok {
        return None;
    }
    kind.map(|kind| Motion { kind, at })
}

/// Parse a node of the closed set. In `IdMode::Layer` the caller supplies the layer name as
/// `at` and the node's first argument is not an id.
pub fn parse_node(
    cx: &mut Cx<'_>,
    n: &KdlNode,
    beat: Option<&BeatId>,
    mode: IdMode,
    layer_name: Option<&str>,
) -> Option<Node> {
    let kind_s = match mode {
        IdMode::Scene => n.name().value().to_owned(),
        IdMode::Bare => n.name().value().to_owned(),
        IdMode::Layer => match n.entries().iter().filter(|e| e.name().is_none()).nth(1).map(kdl::KdlEntry::value) {
            Some(KdlValue::String(s)) => s.clone(),
            _ => {
                let pos = cx.node_pos(n);
                cx.emit(
                    Diagnostic::new(Code::MissingField, "a layer is `layer \"<name>\" <kind> …`")
                        .at(layer_name.unwrap_or("layer").to_owned())
                        .pos(Some(pos)),
                );
                return None;
            }
        },
    };
    let pos = cx.node_pos(n);
    let Some(kind) = NodeKind::parse(&kind_s) else {
        let names: Vec<&str> = NodeKind::ALL.iter().map(|(k, _)| *k).collect();
        cx.emit(
            Diagnostic::new(Code::UnknownNode, format!("`{kind_s}` is not a node kind"))
                .at(beat.map_or_else(String::new, |b| b.to_string()))
                .pos(Some(pos))
                .did_you_mean(closest(&kind_s, names.iter().copied()))
                .alternatives(names.iter().map(|s| (*s).to_owned()).collect()),
        );
        return None;
    };

    // ── identity ──────────────────────────────────────────────────────────────────────────
    let mut r;
    let id: Option<NodeId> = match mode {
        IdMode::Scene => {
            r = NodeReader::new(n, kind_s.clone());
            let raw = r.arg_str(cx, "node id")?;
            r.at = raw.clone();
            match NodeId::parse(&raw) {
                Ok(id) => {
                    if let Some(b) = beat
                        && &id.beat() != b
                    {
                        cx.emit(
                            Diagnostic::new(
                                Code::BeatId,
                                format!("node `{id}` sits in beat `{b}` but its id names `{}`", id.beat()),
                            )
                            .at(raw.clone())
                            .pos(Some(pos))
                            .did_you_mean(Some(id.with_beat(b).to_string())),
                        );
                    }
                    Some(id)
                }
                Err(e) => {
                    cx.emit(Diagnostic::new(Code::NodeId, e.to_string()).at(raw).pos(Some(pos)));
                    None
                }
            }
        }
        IdMode::Layer => {
            r = NodeReader::new(n, layer_name.unwrap_or("layer").to_owned());
            r.use_args(2);
            None
        }
        IdMode::Bare => {
            r = NodeReader::new(n, layer_name.unwrap_or(n.name().value()).to_owned());
            None
        }
    };
    let at = r.at.clone();

    // ── slop rules on presence (before typing, so bound expressions count as present) ─────
    let missing = |cx: &mut Cx<'_>, r: &NodeReader<'_>, key: &str, code: Code, msg: &str| {
        if !r.has(key) {
            cx.emit(Diagnostic::new(code, msg.to_owned()).at(at.clone()).path(key).pos(Some(pos)));
            true
        } else {
            false
        }
    };
    let mut hard_missing = false;
    match kind {
        NodeKind::Matte => {
            hard_missing |= missing(cx, &r, "of", Code::MissingField, "a matte names its source: of=\"clip_a.person\"");
            hard_missing |= missing(cx, &r, "z", Code::SlopNoDepth, "a matte without a depth");
        }
        NodeKind::Plate => {
            hard_missing |= missing(cx, &r, "res", Code::MissingField, "a plate needs res=\"@res:…\"");
            hard_missing |= missing(cx, &r, "z", Code::SlopNoDepth, "a plate without a depth");
            hard_missing |= missing(cx, &r, "light", Code::SlopUnlit, "an unlit plate");
        }
        NodeKind::Prop => {
            hard_missing |= missing(cx, &r, "res", Code::MissingField, "a prop needs res=\"@res:…\"");
            hard_missing |= missing(cx, &r, "z", Code::SlopNoDepth, "a prop without a depth");
        }
        NodeKind::Part => {
            hard_missing |= missing(cx, &r, "set", Code::MissingField, "a part names its set: set=\"@res:parts/…\"");
            hard_missing |= missing(cx, &r, "name", Code::MissingField, "a part names its piece: name=\"lid\"");
            hard_missing |= missing(cx, &r, "material", Code::SlopUnmaterialed, "an unmaterialed part");
            hard_missing |= missing(cx, &r, "z", Code::SlopNoDepth, "a part without a depth");
        }
        NodeKind::Text => {
            hard_missing |= missing(cx, &r, "role", Code::SlopNoRole, "text without a font role");
            hard_missing |= missing(cx, &r, "slot", Code::MissingField, "text needs slot=\"<words>\"");
            if !["z", "anchor", "zone", "side", "band"].iter().any(|k| r.has(k)) && mode == IdMode::Scene {
                cx.emit(
                    Diagnostic::new(Code::SlopNoDepth, "text with no anchor, zone, side, band or z")
                        .at(at.clone())
                        .pos(Some(pos)),
                );
                hard_missing = true;
            }
        }
        NodeKind::Shape => {
            if !["generator", "import", "segments", "path"].iter().any(|k| r.has(k)) {
                cx.emit(
                    Diagnostic::new(
                        Code::MissingField,
                        "a shape needs generator=\"<arc|s-curve|ring|…>\" or import=\"@res:…\"",
                    )
                    .at(at.clone())
                    .pos(Some(pos)),
                );
                hard_missing = true;
            }
            hard_missing |= missing(cx, &r, "z", Code::SlopNoDepth, "a shape without a depth");
        }
        NodeKind::Camera => {
            hard_missing |= missing(
                cx,
                &r,
                "rig",
                Code::MissingField,
                "a camera picks a rig: push pull truck orbit tilt-settle rack whip topdown follow",
            )
        }
        NodeKind::Light => {
            hard_missing |=
                missing(cx, &r, "kind", Code::MissingField, "a light needs kind=\"cone|spot-sweep|area|rim|ambient\"")
        }
        NodeKind::Component => {
            hard_missing |= missing(cx, &r, "use", Code::MissingField, "a component instance needs use=\"<component>\"")
        }
        NodeKind::Transition => {
            for k in ["kind", "from", "to"] {
                hard_missing |= missing(cx, &r, k, Code::MissingField, "a transition needs kind, from, to and motive");
            }
            hard_missing |= missing(cx, &r, "motive", Code::SlopUnmotivated, "a transition without a motive");
        }
        NodeKind::Fx => hard_missing |= missing(cx, &r, "kind", Code::MissingField, "an fx needs kind=\"…\""),
        NodeKind::View => {
            hard_missing |=
                missing(cx, &r, "of", Code::MissingField, "a view frames a tracked anchor: of=\"subject.eye.l\"");
            hard_missing |= missing(cx, &r, "z", Code::SlopNoDepth, "a view without a depth");
        }
        NodeKind::Audio => {
            hard_missing |= missing(cx, &r, "lane", Code::MissingField, "audio needs lane=\"voice|music\"");
            hard_missing |= missing(cx, &r, "media", Code::MissingField, "audio needs media=\"blob:…\"");
        }
        NodeKind::Group => {}
    }

    // ── shared props ──────────────────────────────────────────────────────────────────────
    let mut place = Placement::default();
    let mut style = Styling::default();
    let mut surface = Surface::default();
    // depth: every visual node, and fx passes (a frame shader sits at its depth in the stack)
    if (kind.is_visual() || kind == NodeKind::Fx) && r.has("z") {
        let p = cx.node_pos(n);
        match r.take(cx, "z") {
            Some(KdlValue::Integer(i)) => place.z = report(cx, &at, "z", p, Depth::from_num(*i as f64)),
            Some(KdlValue::Float(f)) => place.z = report(cx, &at, "z", p, Depth::from_num(*f)),
            Some(KdlValue::String(s)) => place.z = report(cx, &at, "z", p, Depth::parse_str(s)),
            Some(other) => {
                let msg = format!("z is a number or a band, got {}", show(other));
                cx.emit(Diagnostic::new(Code::BadValue, msg).at(at.clone()).path("z").pos(Some(p)));
            }
            None => {}
        }
    }
    if kind.is_visual() {
        if r.has("anchor") {
            // a component layer may follow its instance's anchor (07 §1 `anchor=primary`): bound
            // at instantiation, so the layer itself carries none here
            if mode == IdMode::Layer && matches!(r.node.get("anchor"), Some(KdlValue::String(a)) if a == "primary") {
                let _ = r.str(cx, "anchor");
            } else {
                place.anchor = r.parsed(cx, "anchor", Code::BadValue, Anchor::parse);
            }
        }
        if r.has("zone") {
            // `zone="best"` is sugar for anchor="zone:best"
            let z = r.str(cx, "zone");
            if let Some(z) = z {
                let full = if z.starts_with("zone:") { z } else { format!("zone:{z}") };
                match Anchor::parse(&full) {
                    Ok(a) => place.anchor = Some(a),
                    Err(e) => cx.emit(
                        Diagnostic::new(Code::BadValue, e.to_string()).at(at.clone()).path("zone").pos(Some(pos)),
                    ),
                }
            }
        }
        if r.has("side") {
            place.side = r.one_of(cx, "side", &Side::ALL);
        }
        if r.has("band") {
            place.band = r.one_of(cx, "band", &Band::ALL);
        }
        place.scale = r.num_in(cx, "scale", 0.01, 20.0);
        place.rotation = r.num_in(cx, "rotation", -360.0, 360.0);
        place.tilt = r.num_in(cx, "tilt", -89.0, 89.0);
        place.opacity = r.num_in(cx, "opacity", 0.0, 1.0);
        place.size = r.num_in(cx, "size", 0.0, 4.0);
        place.lag = r.num_in(cx, "lag", 0.0, 0.3);
        place.follow_rotation = r.bool(cx, "follow-rotation").unwrap_or(false);
        if r.has("offset") {
            let p = cx.node_pos(n);
            let raw = match r.raw("offset") {
                Some(KdlValue::String(o)) => Some(o.clone()),
                Some(other) => {
                    cx.emit(
                        Diagnostic::new(Code::BadValue, format!("offset is \"+dx,+dy\", got {}", show(other)))
                            .at(at.clone())
                            .path("offset")
                            .pos(Some(p)),
                    );
                    None
                }
                None => None,
            };
            if let Some(o) = raw {
                // inside a component each half may be an expression (`"+0.00,-0.12-i*0.06"`,
                // `"+0.00,dial.lift"`): checked here, bound at instantiation
                let halves: Vec<&str> = o.split(',').map(str::trim).collect();
                let exprs = cx.symbols.clone().filter(|_| halves.len() == 2 && parse_offset(&o).is_err()).map(|syms| {
                    halves
                        .iter()
                        .map(|h| {
                            let e = crate::doc::expr::Expr::parse(h).map_err(|e| e.to_string())?;
                            let (mut sl, mut di) = (Vec::new(), Vec::new());
                            e.symbols(&mut sl, &mut di);
                            match (
                                sl.iter().find(|n| !syms.slots.contains(n)),
                                di.iter().find(|n| !syms.dials.contains(n)),
                            ) {
                                (Some(n), _) => Err(format!("slot `{n}` is not declared")),
                                (_, Some(n)) => Err(format!("dial `{n}` is not declared")),
                                _ => Ok(()),
                            }
                        })
                        .collect::<Result<Vec<()>, String>>()
                });
                if let Some(checked) = exprs {
                    if let Err(e) = checked {
                        cx.emit(Diagnostic::new(Code::Expr, e).at(at.clone()).path("offset").pos(Some(p)));
                    }
                } else {
                    place.offset = parse_offset(&o)
                        .map_err(|e| {
                            let code = if e.starts_with("unsigned") { Code::SlopRawCoord } else { Code::BadValue };
                            cx.emit(Diagnostic::new(code, e).at(at.clone()).path("offset").pos(Some(p)));
                        })
                        .ok();
                }
            }
        }
        style.look = if r.has("look") { name_prop(cx, &mut r, "look") } else { None };
        style.in_ = if r.has("in") { name_prop(cx, &mut r, "in") } else { None };
        style.out = if r.has("out") { name_prop(cx, &mut r, "out") } else { None };
        style.speed = if r.has("speed") { r.one_of(cx, "speed", &Speed::ALL) } else { None };
        style.material = if r.has("material") { name_prop(cx, &mut r, "material") } else { None };
        style.tint = if r.has("tint") { token_prop(cx, &mut r, "tint") } else { None };
        style.glow = r.num_in(cx, "glow", 0.0, 4.0);
        style.blur = r.num_in(cx, "blur", 0.0, 1.0);
        style.blend = if r.has("blend") { r.one_of(cx, "blend", &BlendMode::ALL) } else { None };
        style.bloom_tint = if r.has("bloom-tint") { token_prop(cx, &mut r, "bloom-tint") } else { None };
        style.tracking = r.num_in(cx, "tracking", -0.08, 0.4);
        style.shadow_blur = r.num_in(cx, "shadow-blur", 0.0, 0.05);
        style.shadow_alpha = r.num_in(cx, "shadow-alpha", 0.0, 1.0);
        style.shadow_offset = if r.has("shadow-offset") {
            r.parsed(cx, "shadow-offset", Code::BadValue, |s| {
                parse_offset(s).and_then(|o| {
                    if o[0].abs() > 0.05 || o[1].abs() > 0.05 {
                        Err("shadow-offset components are within ±0.05 frame heights".to_owned())
                    } else {
                        Ok(o)
                    }
                })
            })
        } else {
            None
        };
        style.matte_of = if r.has("matte-of") { r.parsed(cx, "matte-of", Code::BadValue, NodeId::parse) } else { None };
        style.matte = if r.has("matte") { r.one_of(cx, "matte", &TrackMatte::ALL) } else { None };
        if style.matte.is_some() != style.matte_of.is_some() {
            cx.emit(
                Diagnostic::new(Code::BadValue, "a track matte needs both `matte-of` and `matte`")
                    .at(at.clone())
                    .path("matte")
                    .pos(Some(pos)),
            );
        }
        surface = parse_surface(cx, &mut r, &at);
    }
    let timing = Timing {
        at: time_prop(cx, &mut r, "at"),
        until: if kind == NodeKind::Camera { None } else { time_prop(cx, &mut r, "until") },
    };

    // ── kind body ─────────────────────────────────────────────────────────────────────────
    let body: Option<NodeBody> = match kind {
        NodeKind::Matte => r.str(cx, "of").map(|of| NodeBody::Matte { of }),
        NodeKind::Plate => {
            let image = r.parsed(cx, "res", Code::BadValue, ImageRef::parse);
            let light = r.parsed(cx, "light", Code::BadValue, LightRef::parse);
            match (image, light) {
                (Some(image), Some(light)) => Some(NodeBody::Plate { image, light }),
                _ => None,
            }
        }
        NodeKind::Prop => {
            let image = r.parsed(cx, "res", Code::BadValue, ImageRef::parse);
            let shadow = match r.str(cx, "shadow").as_deref() {
                None | Some("auto") => Some(Shadow::Auto),
                Some("none") => match r.str(cx, "reason") {
                    Some(reason) if !reason.trim().is_empty() => Some(Shadow::None { reason }),
                    _ => {
                        cx.emit(
                            Diagnostic::new(Code::SlopUnshadowed, "shadow=\"none\" without a reason")
                                .at(at.clone())
                                .path("shadow")
                                .pos(Some(pos)),
                        );
                        None
                    }
                },
                Some(other) => {
                    cx.emit(
                        Diagnostic::new(Code::BadValue, format!("shadow is auto or none, got {other:?}"))
                            .at(at.clone())
                            .path("shadow")
                            .pos(Some(pos)),
                    );
                    None
                }
            };
            if r.has("light") {
                let _ = name_prop(cx, &mut r, "light");
            }
            match (image, shadow) {
                (Some(image), Some(shadow)) => Some(NodeBody::Prop { image, shadow }),
                _ => None,
            }
        }
        NodeKind::Part => {
            let set = r.parsed(cx, "set", Code::BadValue, ResRef::parse);
            let name = r.parsed(cx, "name", Code::BadValue, PartName::parse);
            match (set, name) {
                (Some(set), Some(name)) => Some(NodeBody::Part { set, name }),
                _ => None,
            }
        }
        NodeKind::Text => {
            let role = r.parsed(cx, "role", Code::BadValue, Role::parse);
            let slot = r.str(cx, "slot");
            let highlight = if r.has("highlight") { r.str(cx, "highlight") } else { None };
            let glyphs = parse_glyphs(cx, &mut r);
            if r.has("case") {
                let _ = r.one_of(
                    cx,
                    "case",
                    &[("sentence", ()), ("upper", ()), ("lower", ()), ("title", ()), ("as-is", ())],
                );
            }
            match (role, slot) {
                (Some(role), Some(slot)) => Some(NodeBody::Text { role, slot, highlight, glyphs }),
                _ => None,
            }
        }
        NodeKind::Shape => parse_shape(cx, &mut r, &at, pos),
        NodeKind::Group => {
            let arrange = if r.has("arrange") {
                let kind = r.one_of(cx, "arrange", &ArrangeKind::ALL);
                let spread = r.num_in(cx, "spread", 0.0, 3.0);
                let stagger = dur_prop(cx, &mut r, "stagger");
                let over = dur_prop(cx, &mut r, "over");
                let curve = if r.has("curve") {
                    match r.str(cx, "curve").as_deref().map(read_curve) {
                        Some(Ok(CurveRead::Named(name))) => Some(name),
                        Some(Ok(CurveRead::Linear)) => {
                            cx.emit(Diagnostic::new(Code::SlopLinear, "a linear deal").at(at.clone()).path("curve").pos(Some(pos)));
                            None
                        }
                        Some(Err((code, msg))) => {
                            cx.emit(Diagnostic::new(code, msg).at(at.clone()).path("curve").pos(Some(pos)));
                            None
                        }
                        None => None,
                    }
                } else {
                    None
                };
                kind.map(|kind| Arrange { kind, spread, stagger, over, curve })
            } else {
                None
            };
            Some(NodeBody::Group { arrange })
        }
        NodeKind::Camera => parse_camera(cx, &mut r, &at, pos).map(NodeBody::Camera),
        NodeKind::Light => {
            let kind = r.one_of(cx, "kind", &LightKind::ALL);
            let preset = if r.has("preset") { name_prop(cx, &mut r, "preset") } else { None };
            let aim = if r.has("aim") { r.str(cx, "aim") } else { None };
            let angle = r.num_in(cx, "angle", 1.0, 180.0);
            let softness = r.num_in(cx, "softness", 0.0, 1.0);
            let warmth = r.num_in(cx, "warmth", 1000.0, 12000.0);
            let intensity = r.num_in(cx, "intensity", 0.0, 10.0);
            kind.map(|kind| NodeBody::Light(Light { kind, preset, aim, angle, softness, warmth, intensity }))
        }
        NodeKind::Component => {
            let use_ = name_prop(cx, &mut r, "use");
            let (slots, dials) = component_blocks(cx, n, &at);
            use_.map(|use_| NodeBody::Component { use_, slots, dials })
        }
        NodeKind::Transition => {
            let tk = r.str(cx, "kind").and_then(|s| match TransitionKind::ALL.iter().find(|(k, _)| *k == s) {
                Some((_, v)) => Some(*v),
                None => {
                    let names: Vec<&str> = TransitionKind::ALL.iter().map(|(k, _)| *k).collect();
                    cx.emit(
                        Diagnostic::new(Code::TransitionKind, format!("{s:?} is not a motivated transition"))
                            .at(at.clone())
                            .path("kind")
                            .pos(Some(pos))
                            .did_you_mean(closest(&s, names.iter().copied()))
                            .alternatives(names.iter().map(|s| (*s).to_owned()).collect()),
                    );
                    None
                }
            });
            let from = r.parsed(cx, "from", Code::BeatId, BeatId::parse);
            let to = r.parsed(cx, "to", Code::BeatId, BeatId::parse);
            let motive_s = r.str(cx, "motive");
            let dir = if r.has("dir") { r.one_of(cx, "dir", &Dir::ALL) } else { None };
            let motive = match (tk, motive_s) {
                (Some(tk), Some(m)) => {
                    let mv = match m.as_str() {
                        "camera" => Some(Motive::Camera),
                        "focus" => Some(Motive::Focus),
                        "exposure" => Some(Motive::Exposure),
                        "panels" => Some(Motive::Panels),
                        "rhythm" => Some(Motive::Rhythm),
                        "motion" => Some(Motive::Motion),
                        other => NodeId::parse(other).ok().map(|node| Motive::Node { node }),
                    };
                    let expected = tk.motive_kind();
                    let fits = matches!(
                        (&mv, expected),
                        (Some(Motive::Camera), MotiveKind::Camera)
                            | (Some(Motive::Focus), MotiveKind::Focus)
                            | (Some(Motive::Exposure), MotiveKind::Exposure)
                            | (Some(Motive::Panels), MotiveKind::Panels)
                            | (Some(Motive::Rhythm), MotiveKind::Rhythm)
                            | (Some(Motive::Motion), MotiveKind::Motion)
                            | (Some(Motive::Node { .. }), MotiveKind::Node)
                    );
                    if fits {
                        mv
                    } else {
                        let want = match expected {
                            MotiveKind::Node => "the node it carries through (a node id)".to_owned(),
                            k => format!("{k:?}").to_lowercase(),
                        };
                        cx.emit(
                            Diagnostic::new(
                                Code::SlopUnmotivated,
                                format!("a `{}` transition is motivated by {want}, got {m:?}", tk_name(tk)),
                            )
                            .at(at.clone())
                            .path("motive")
                            .pos(Some(pos)),
                        );
                        None
                    }
                }
                _ => None,
            };
            match (tk, from, to, motive) {
                (Some(kind), Some(from), Some(to), Some(motive)) => {
                    Some(NodeBody::Transition(Transition { kind, from, to, motive, dir }))
                }
                _ => None,
            }
        }
        NodeKind::Fx => {
            let fx = r.parsed(cx, "kind", Code::BadValue, ShaderRef::parse);
            let amount = r.num_in(cx, "amount", 0.0, 10.0);
            let on = if r.has("on") { r.one_of(cx, "on", &Region::ALL) } else { None };
            let params = if r.has("params") { params_prop(cx, &mut r, &at) } else { Vec::new() };
            fx.map(|fx| NodeBody::Fx { fx, amount, on, params })
        }
        NodeKind::Audio => {
            let lane = match r.str(cx, "lane").as_deref() {
                Some("voice") => Some(Lane::Voice),
                Some("music") => Some(Lane::Music),
                Some("sfx") => {
                    cx.emit(
                        Diagnostic::new(Code::SfxReserved, "the sfx lane is reserved until v1.5")
                            .at(at.clone())
                            .path("lane")
                            .pos(Some(pos)),
                    );
                    None
                }
                Some(other) => {
                    cx.emit(
                        Diagnostic::new(Code::BadValue, format!("lane is voice or music, got {other:?}"))
                            .at(at.clone())
                            .path("lane")
                            .pos(Some(pos)),
                    );
                    None
                }
                None => None,
            };
            let media = r.parsed(cx, "media", Code::BadValue, MediaRef::parse);
            let gain_db = r.num_in(cx, "gain", -60.0, 12.0);
            match (lane, media) {
                (Some(lane), Some(media)) => Some(NodeBody::Audio { lane, media, gain_db }),
                _ => None,
            }
        }
        NodeKind::View => {
            let of = if mode == IdMode::Layer && matches!(r.node.get("of"), Some(KdlValue::String(a)) if a == "primary")
            {
                let _ = r.str(cx, "of");
                Some(Anchor::known("frame.center"))
            } else {
                r.parsed(cx, "of", Code::BadValue, Anchor::parse)
            };
            let zoom = r.num_in(cx, "zoom", 0.1, 20.0);
            let radius = r.num_in(cx, "radius", 0.0, 2.0);
            let border = if r.has("border") { token_prop(cx, &mut r, "border") } else { None };
            let border_width = r.num_in(cx, "border-width", 0.0, 0.1);
            of.map(|of| NodeBody::View { of, zoom, radius, border, border_width })
        }
    };

    // ── children: motion for visual nodes, nested nodes for group/fx ─────────────────────
    let mut motion = Vec::new();
    let mut kids = Vec::new();
    let owner = at.clone();
    for c in children(n) {
        let cname = c.name().value();
        if MOTION_NODES.contains(&cname) {
            if kind.is_visual() {
                if let Some(m) = parse_motion(cx, &owner, c, kind == NodeKind::Part) {
                    motion.push(m);
                }
            } else {
                unknown_child(cx, &owner, c, &[]);
            }
        } else if matches!(cname, "slots" | "dials") && kind == NodeKind::Component {
            // read by component_blocks
        } else if matches!(kind, NodeKind::Group | NodeKind::Fx) && mode == IdMode::Scene {
            if let Some(child) = parse_node(cx, c, beat, IdMode::Scene, None) {
                kids.push(child);
            }
        } else {
            unknown_child(cx, &owner, c, MOTION_NODES);
        }
    }

    let allowed = allowed_keys(kind);
    r.finish(cx, &allowed);

    if hard_missing {
        return None;
    }
    let id = match (id, mode) {
        (Some(id), _) => id,
        // layers and bare component nodes carry no node id; they are checked, not built
        (None, IdMode::Layer | IdMode::Bare) => NodeId::known("b00.layer"),
        (None, IdMode::Scene) => return None,
    };
    let body = body?;
    Some(Node { id, line: pos.0, body, place, style, timing, surface, motion, children: kids })
}

// ── v1 surface stack (contracts 1.4.0) ────────────────────────────────────────────────────

/// A shader: a core `.wgsl` from the library (`halftone`) or a plugin (`@plugin:crt-glow`).
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, JsonSchema, specta::Type)]
#[serde(transparent)]
#[specta(transparent)]
pub struct ShaderRef(String);

impl ShaderRef {
    /// Parse and validate.
    ///
    /// # Errors
    /// Not a kebab name or `@plugin:<kebab>`.
    pub fn parse(s: &str) -> Result<ShaderRef, String> {
        let name = s.strip_prefix("@plugin:").unwrap_or(s);
        if crate::ids::is_kebab_ident(name) && name.len() <= 64 {
            Ok(ShaderRef(s.to_owned()))
        } else {
            Err(format!("a shader is a core name (halftone) or @plugin:<name>, got {s:?}"))
        }
    }
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
    /// The plugin name when this is `@plugin:<name>`.
    #[must_use]
    pub fn plugin(&self) -> Option<&str> {
        self.0.strip_prefix("@plugin:")
    }
    /// The bare shader name (core or plugin).
    #[must_use]
    pub fn name(&self) -> &str {
        self.plugin().unwrap_or(&self.0)
    }
}

impl std::fmt::Display for ShaderRef {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for ShaderRef {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let s = String::deserialize(d)?;
        ShaderRef::parse(&s).map_err(serde::de::Error::custom)
    }
}

/// Where a frame pass applies, split by the subject matte.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum Region {
    All,
    Subject,
    Background,
}

impl Region {
    pub const ALL: [(&'static str, Region); 3] =
        [("all", Region::All), ("subject", Region::Subject), ("background", Region::Background)];
}

/// A mesh deform of a card (01 v1 §2.4): the card is a subdivided grid bent in 3D, lit per
/// vertex, its back face shown where it turns away.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum Deform {
    /// Wrapped round a vertical cylinder (a curved wall, a label round a can).
    Bend,
    /// A page turning over from its right edge.
    Curl,
    /// Cloth or a flag pinned at its left edge, rippling.
    Wave,
    /// Bulged towards the viewer (a CRT face, a lens).
    Bulge,
}

impl Deform {
    pub const ALL: [(&'static str, Deform); 4] =
        [("bend", Deform::Bend), ("curl", Deform::Curl), ("wave", Deform::Wave), ("bulge", Deform::Bulge)];
}

/// A procedural mask (01 v1 §2.2): how a layer is cut, its amount (0 hidden … 1 whole)
/// driven by `mask-amount` or `animate mask`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum MaskKind {
    /// Torn paper: a fibrous, jagged tear with a white paper rim.
    Torn,
    /// Ink bleed: a noise threshold that spreads like ink in wet paper.
    Ink,
    /// A circle opening from the centre.
    Iris,
    /// A straight feathered wipe along `mask-angle`.
    Wipe,
    /// Only inside the subject matte.
    Subject,
    /// Only outside the subject matte.
    Background,
    /// A grey image (`mask="@res:textures/<map>"`): black never shows, and the amount uncovers
    /// from white down, so a gradient map wipes in its own order and a hard map cuts.
    Map,
}

impl MaskKind {
    pub const ALL: [(&'static str, MaskKind); 6] = [
        ("torn", MaskKind::Torn),
        ("ink", MaskKind::Ink),
        ("iris", MaskKind::Iris),
        ("wipe", MaskKind::Wipe),
        ("subject", MaskKind::Subject),
        ("background", MaskKind::Background),
    ];
}

/// The v1 surface stack of a visual node.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Surface {
    /// Yaw about the vertical axis, degrees (rotation is roll, tilt is pitch).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub spin: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub deform: Option<Deform>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub deform_amount: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub mask: Option<MaskKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub mask_amount: Option<f64>,
    /// The image of a `map` mask.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub mask_map: Option<ResRef>,
    /// Direction of a wipe or tear, degrees (0 = left to right).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub mask_angle: Option<f64>,
    /// Edge softness, as a fraction of the layer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub mask_feather: Option<f64>,
    /// A layer shader run over the layer's own pixels before it composites.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub shader: Option<ShaderRef>,
    /// The shader's `params[16]`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub params: Vec<f64>,
}

impl Surface {
    #[must_use]
    pub fn is_plain(&self) -> bool {
        *self == Surface::default()
    }
}

/// The path glyphs are laid along (01 v1 §2.1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum GlyphPath {
    /// A straight line (the default block layout when no other path is set).
    Line,
    /// A full ring round the anchor, seen in perspective, front half over the subject and the
    /// back half behind.
    Orbit,
    /// Part of a circle over or under the anchor.
    Arc,
    /// A vertical stack, one word per line, each word fitted to a common width.
    Spine,
    /// Round the border of the anchor's box.
    Frame,
    /// Along the outline of the subject's silhouette.
    Silhouette,
    /// Flat on a plane receding in perspective (a floor, a desk, a keyboard).
    Plane,
}

impl GlyphPath {
    pub const ALL: [(&'static str, GlyphPath); 7] = [
        ("line", GlyphPath::Line),
        ("orbit", GlyphPath::Orbit),
        ("arc", GlyphPath::Arc),
        ("spine", GlyphPath::Spine),
        ("frame", GlyphPath::Frame),
        ("silhouette", GlyphPath::Silhouette),
        ("plane", GlyphPath::Plane),
    ];
}

/// The unit glyphs move in.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum GlyphUnit {
    Block,
    Word,
    Glyph,
}

impl GlyphUnit {
    pub const ALL: [(&'static str, GlyphUnit); 3] =
        [("block", GlyphUnit::Block), ("word", GlyphUnit::Word), ("glyph", GlyphUnit::Glyph)];
}

/// The surface glyphs are drawn with.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum GlyphFinish {
    /// Flat ink in the node's tint.
    Ink,
    /// A hot core with a coloured bloom.
    Neon,
    /// Inflated, glossy, soft-shadowed (puffy sticker type).
    Puffy,
    /// Brushed chrome with a specular band.
    Chrome,
    /// Extruded depth with a bevelled face.
    Extrude,
    /// A design-tool selection box with four handles round the word.
    Selection,
    /// A rounded pill badge behind the word.
    Pill,
}

impl GlyphFinish {
    pub const ALL: [(&'static str, GlyphFinish); 7] = [
        ("ink", GlyphFinish::Ink),
        ("neon", GlyphFinish::Neon),
        ("puffy", GlyphFinish::Puffy),
        ("chrome", GlyphFinish::Chrome),
        ("extrude", GlyphFinish::Extrude),
        ("selection", GlyphFinish::Selection),
        ("pill", GlyphFinish::Pill),
    ];
}

/// Glyph layout, kinetics and finish of a text node.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Glyphs {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub path: Option<GlyphPath>,
    /// The anchor the path is laid round (default: the node's own anchor).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub around: Option<Anchor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub per: Option<GlyphUnit>,
    /// Seconds between units entering.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub stagger: Option<f64>,
    /// Path radius in frame heights (orbit, arc).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub radius: Option<f64>,
    /// Arc sweep in degrees.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub sweep: Option<f64>,
    /// Orbit lean in degrees: how far above the ring's plane it is seen (a low lean flattens the
    /// ring so it fits a thin band of headroom).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub lean: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub finish: Option<GlyphFinish>,
}

impl Glyphs {
    #[must_use]
    pub fn is_plain(&self) -> bool {
        *self == Glyphs::default()
    }
}

fn params_prop(cx: &mut Cx<'_>, r: &mut NodeReader<'_>, at: &str) -> Vec<f64> {
    let pos = cx.node_pos(r.node);
    let Some(s) = r.str(cx, "params") else { return Vec::new() };
    let vals: Result<Vec<f64>, _> = s.split([',', ' ']).filter(|p| !p.is_empty()).map(str::parse::<f64>).collect();
    match vals {
        Ok(v) if v.len() <= 16 && v.iter().all(|x| x.is_finite()) => v,
        _ => {
            cx.emit(
                Diagnostic::new(Code::BadValue, "params is up to 16 numbers: params=\"0.5 0.2 1\"")
                    .at(at.to_owned())
                    .path("params")
                    .pos(Some(pos)),
            );
            Vec::new()
        }
    }
}

fn parse_surface(cx: &mut Cx<'_>, r: &mut NodeReader<'_>, at: &str) -> Surface {
    // a procedural mask by name, or a map image by reference
    let mask = if r.has("mask") {
        r.parsed(cx, "mask", Code::BadValue, |s| -> Result<(MaskKind, Option<ResRef>), String> {
            if s.starts_with("@res:") {
                return ResRef::parse(s).map(|m| (MaskKind::Map, Some(m))).map_err(|e| e.to_string());
            }
            MaskKind::ALL.iter().find(|(n, _)| *n == s).map(|(_, k)| (*k, None)).ok_or_else(|| {
                format!("mask is torn | ink | iris | wipe | subject | background, or a map: mask=\"@res:textures/<name>\" (got {s:?})")
            })
        })
    } else {
        None
    };
    Surface {
        spin: r.num_in(cx, "spin", -360.0, 360.0),
        deform: if r.has("deform") { r.one_of(cx, "deform", &Deform::ALL) } else { None },
        deform_amount: r.num_in(cx, "deform-amount", -2.0, 2.0),
        mask: mask.as_ref().map(|m| m.0),
        mask_map: mask.and_then(|m| m.1),
        mask_amount: r.num_in(cx, "mask-amount", 0.0, 1.0),
        mask_angle: r.num_in(cx, "mask-angle", -360.0, 360.0),
        mask_feather: r.num_in(cx, "mask-feather", 0.0, 1.0),
        shader: if r.has("shader") { r.parsed(cx, "shader", Code::BadValue, ShaderRef::parse) } else { None },
        params: if r.has("params") { params_prop(cx, r, at) } else { Vec::new() },
    }
}

fn parse_glyphs(cx: &mut Cx<'_>, r: &mut NodeReader<'_>) -> Glyphs {
    Glyphs {
        path: if r.has("path") { r.one_of(cx, "path", &GlyphPath::ALL) } else { None },
        around: if r.has("around") { r.parsed(cx, "around", Code::BadValue, Anchor::parse) } else { None },
        per: if r.has("per") { r.one_of(cx, "per", &GlyphUnit::ALL) } else { None },
        stagger: r.num_in(cx, "stagger", 0.0, 2.0),
        radius: r.num_in(cx, "radius", 0.01, 2.0),
        sweep: r.num_in(cx, "sweep", 5.0, 360.0),
        lean: r.num_in(cx, "lean", 2.0, 60.0),
        finish: if r.has("finish") { r.one_of(cx, "finish", &GlyphFinish::ALL) } else { None },
    }
}

/// Parse a signed relative offset `"+dx,+dy"` (frame heights). Unsigned components are raw
/// coordinates and are rejected.
pub fn parse_offset(s: &str) -> Result<[f64; 2], String> {
    let parts: Vec<&str> = s.split(',').map(str::trim).collect();
    let [a, b] = parts.as_slice() else { return Err("offset is \"+dx,+dy\" in frame heights".into()) };
    let mut out = [0.0; 2];
    for (i, p) in [a, b].iter().enumerate() {
        if !(p.starts_with('+') || p.starts_with('-')) {
            return Err(format!("unsigned offset component {p:?} is an absolute coordinate; write +{p} or -{p}"));
        }
        let v: f64 = p.parse().map_err(|_| format!("offset component {p:?} is a number"))?;
        if !v.is_finite() || v.abs() > 2.0 {
            return Err("offset components are within ±2 frame heights".into());
        }
        out[i] = v;
    }
    Ok(out)
}

fn tk_name(tk: TransitionKind) -> &'static str {
    TransitionKind::ALL.iter().find(|(_, v)| *v == tk).map_or("?", |(k, _)| k)
}

fn report<T>(cx: &mut Cx<'_>, at: &str, key: &str, pos: (u32, u32), r: Result<T, &'static str>) -> Option<T> {
    match r {
        Ok(v) => Some(v),
        Err(e) => {
            cx.emit(Diagnostic::new(Code::BadValue, e).at(at.to_owned()).path(key).pos(Some(pos)));
            None
        }
    }
}

fn parse_shape(cx: &mut Cx<'_>, r: &mut NodeReader<'_>, at: &str, pos: (u32, u32)) -> Option<NodeBody> {
    let mut vector = VectorProps::default();
    if r.has("stroke") {
        vector.stroke = token_prop(cx, r, "stroke");
    }
    if r.has("fill") {
        vector.fill = token_prop(cx, r, "fill");
    }
    vector.width = r.num_in(cx, "width", 0.0, 64.0);
    if r.has("trim") {
        vector.trim = r.parsed(cx, "trim", Code::BadValue, Range::parse);
    }
    if r.has("taper") {
        vector.taper = r.parsed(cx, "taper", Code::BadValue, Range::parse);
    }
    if r.has("dash") {
        vector.dash = r.parsed(cx, "dash", Code::BadValue, |s: &str| {
            s.split(',')
                .map(|p| p.trim().parse::<f64>().map_err(|_| "dash is a comma list of lengths (4,2)"))
                .collect::<Result<Vec<_>, _>>()
        });
    }
    vector.ticks = r.int(cx, "ticks").and_then(|t| u32::try_from(t).ok());
    vector.facets = r.bool(cx, "facets").unwrap_or(false);
    vector.boil = r.num_in(cx, "boil", 0.0, 1.0);

    let source = if r.has("import") {
        r.parsed(cx, "import", Code::BadValue, ResRef::parse).map(|res| ShapeSource::Import { res })
    } else if r.has("path") || r.has("segments") {
        let key = if r.has("segments") { "segments" } else { "path" };
        let raw = r.str(cx, key)?;
        if raw.starts_with("@res:") {
            ResRef::parse(&raw).ok().map(|res| ShapeSource::Import { res })
        } else if raw.contains("slot.") {
            None
        } else if !cx.canvas {
            cx.emit(
                Diagnostic::new(Code::SlopRawCoord, "inline path data outside canvas; use a generator or import")
                    .at(at.to_owned())
                    .path(key)
                    .pos(Some(pos)),
            );
            None
        } else {
            // canvas: segments as "x1 y1 cx1 cy1 cx2 cy2; …", at most 12
            let segs: Vec<&str> = raw.split(';').filter(|s| !s.trim().is_empty()).collect();
            if segs.len() > 12 {
                cx.emit(
                    Diagnostic::new(Code::CanvasFreehand, format!("{} free path segments (max 12)", segs.len()))
                        .at(at.to_owned())
                        .path(key)
                        .pos(Some(pos)),
                );
                return None;
            }
            let mut out = Vec::new();
            for s in segs {
                let nums: Vec<f64> = s.split_whitespace().filter_map(|t| t.parse().ok()).collect();
                if nums.len() != 6 {
                    cx.emit(
                        Diagnostic::new(Code::BadValue, "a segment is 6 numbers: x y c1x c1y c2x c2y")
                            .at(at.to_owned())
                            .path(key)
                            .pos(Some(pos)),
                    );
                    return None;
                }
                out.push([nums[0], nums[1], nums[2], nums[3], nums[4], nums[5]]);
            }
            Some(ShapeSource::Segments { segments: out })
        }
    } else {
        let generator = r.one_of(cx, "generator", &Generator::ALL);
        let mut dials = BTreeMap::new();
        for k in ["radius", "sweep", "turns", "count", "length", "rings", "sides"] {
            if let Some(v) = r.num(cx, k) {
                dials.insert(k.to_owned(), v);
            }
        }
        generator.map(|generator| ShapeSource::Generator { generator, dials })
    }?;
    Some(NodeBody::Shape { source, vector })
}

fn parse_camera(cx: &mut Cx<'_>, r: &mut NodeReader<'_>, at: &str, pos: (u32, u32)) -> Option<Camera> {
    let rig_s = r.str(cx, "rig")?;
    let ease = |cx: &mut Cx<'_>, r: &mut NodeReader<'_>| {
        ease_from(cx, r, "curve", Some("spring")).map(|e| e.unwrap_or_else(default_ease))
    };
    let need = |cx: &mut Cx<'_>, r: &NodeReader<'_>, k: &str| {
        if r.has(k) {
            true
        } else {
            r.missing(cx, k, Code::MissingField);
            false
        }
    };
    let rig = match rig_s.as_str() {
        "push" | "pull" => {
            let amount = r.num_in(cx, "amount", 0.0, 0.5).unwrap_or(0.05);
            let e = ease(cx, r)?;
            Some(if rig_s == "push" { Rig::Push { amount, ease: e } } else { Rig::Pull { amount, ease: e } })
        }
        "truck" => {
            let ok = need(cx, r, "dir");
            let dir = r.one_of(cx, "dir", &Dir::ALL);
            let amount = r.num_in(cx, "amount", 0.0, 2.0).unwrap_or(0.1);
            let e = ease(cx, r)?;
            if !ok {
                return None;
            }
            dir.map(|dir| Rig::Truck { dir, amount, ease: e })
        }
        "orbit" => {
            let ok = need(cx, r, "target") & need(cx, r, "deg");
            let target = r.str(cx, "target");
            let deg = r.num_in(cx, "deg", -180.0, 180.0);
            let e = ease(cx, r)?;
            if !ok {
                return None;
            }
            match (target, deg) {
                (Some(target), Some(deg)) => Some(Rig::Orbit { target, deg, ease: e }),
                _ => None,
            }
        }
        "tilt-settle" => {
            let deg = r.num_in(cx, "deg", -30.0, 30.0).unwrap_or(8.0);
            let spring = if r.has("spring") {
                r.parsed(cx, "spring", Code::BadValue, Name::parse)?
            } else {
                Name::known("settle")
            };
            Some(Rig::TiltSettle { deg, spring })
        }
        "rack" => {
            let ok = need(cx, r, "from") & need(cx, r, "to");
            let from = r.parsed(cx, "from", Code::NodeId, NodeId::parse);
            let to = r.parsed(cx, "to", Code::NodeId, NodeId::parse);
            if !ok {
                return None;
            }
            match (from, to) {
                (Some(from), Some(to)) => Some(Rig::Rack { from, to }),
                _ => None,
            }
        }
        "whip" => {
            let dir = if r.has("dir") { r.one_of(cx, "dir", &Dir::ALL) } else { Some(Dir::Left) };
            dir.map(|dir| Rig::Whip { dir })
        }
        "topdown" => Some(Rig::Topdown { height: r.num_in(cx, "height", 0.1, 20.0).unwrap_or(2.0) }),
        "follow" => {
            let ok = need(cx, r, "anchor");
            let anchor = r.parsed(cx, "anchor", Code::BadValue, Anchor::parse);
            let lag = r.num_in(cx, "lag", 0.0, 0.5).unwrap_or(0.12);
            let stiffness = r.num_in(cx, "stiffness", 1.0, 2000.0).unwrap_or(120.0);
            if !ok {
                return None;
            }
            anchor.map(|anchor| Rig::Follow { anchor, lag, stiffness })
        }
        "headlock" => {
            let anchor = if r.has("anchor") {
                r.parsed(cx, "anchor", Code::BadValue, Anchor::parse)?
            } else {
                Anchor::parse("subject.head").ok()?
            };
            let amount = r.num_in(cx, "amount", 0.04, 0.5).unwrap_or(0.14);
            Some(Rig::Headlock { anchor, amount })
        }
        other => {
            let rigs = ["push", "pull", "truck", "orbit", "tilt-settle", "rack", "whip", "topdown", "follow", "headlock"];
            cx.emit(
                Diagnostic::new(Code::BadValue, format!("rig {other:?} does not exist"))
                    .at(at.to_owned())
                    .path("rig")
                    .pos(Some(pos))
                    .did_you_mean(closest(other, rigs))
                    .alternatives(rigs.iter().map(|s| (*s).to_owned()).collect()),
            );
            None
        }
    };
    let drift = match r.str(cx, "drift").as_deref() {
        None => None,
        Some("breath") => Some(Drift::Breath),
        Some("none") => match r.str(cx, "reason") {
            Some(reason) if !reason.trim().is_empty() => Some(Drift::None { reason }),
            _ => {
                cx.emit(
                    Diagnostic::new(Code::SlopFrozen, "a camera with drift=\"none\" and no reason")
                        .at(at.to_owned())
                        .path("drift")
                        .pos(Some(pos)),
                );
                return None;
            }
        },
        Some(other) => {
            cx.emit(
                Diagnostic::new(Code::BadValue, format!("drift is breath or none, got {other:?}"))
                    .at(at.to_owned())
                    .path("drift")
                    .pos(Some(pos)),
            );
            return None;
        }
    };
    let fov = r.num_in(cx, "fov", 5.0, 120.0);
    let focus = if r.has("focus") { r.parsed(cx, "focus", Code::NodeId, NodeId::parse) } else { None };
    let aperture = r.num_in(cx, "aperture", 0.5, 32.0);
    let ramp = r.num_in(cx, "ramp", 1.0, 16.0);
    let ramp_len = r.num_in(cx, "ramp-len", 0.05, 2.0);
    // rig-specific dials not used by this rig are unknown
    let used_by_rig: &[&str] = match rig_s.as_str() {
        "push" | "pull" => &["amount", "curve", "spring"],
        "truck" => &["dir", "amount", "curve", "spring"],
        "orbit" => &["target", "deg", "curve", "spring"],
        "tilt-settle" => &["deg", "spring"],
        "rack" => &["from", "to"],
        "whip" => &["dir"],
        "topdown" => &["height"],
        "follow" => &["anchor", "lag", "stiffness"],
        "headlock" => &["anchor", "amount"],
        _ => &[],
    };
    for k in ["amount", "curve", "spring", "dir", "target", "deg", "from", "to", "height", "anchor", "lag", "stiffness"]
    {
        if r.has(k) && !used_by_rig.contains(&k) {
            cx.emit(
                Diagnostic::new(Code::UnknownAttr, format!("`{k}` is not a dial of the `{rig_s}` rig"))
                    .at(at.to_owned())
                    .path(k)
                    .pos(Some(pos)),
            );
        }
    }
    if r.has("reason") && drift.is_none() {
        let _ = r.str(cx, "reason");
    }
    rig.map(|rig| Camera { rig, drift, fov, focus, aperture, ramp, ramp_len })
}

/// Read `slots { … }` and `dials { … }` blocks of a component instance.
fn component_blocks(cx: &mut Cx<'_>, n: &KdlNode, at: &str) -> (BTreeMap<String, SlotValue>, BTreeMap<String, f64>) {
    let mut slots = BTreeMap::new();
    let mut dials = BTreeMap::new();
    for c in children(n) {
        let block = c.name().value();
        if !matches!(block, "slots" | "dials") {
            continue;
        }
        // props on the block node: slots number="3 seconds"
        for e in c.entries() {
            let Some(k) = e.name() else {
                let pos = cx.entry_pos(e);
                cx.emit(
                    Diagnostic::new(Code::BadValue, format!("`{block}` takes key=value pairs or child lines"))
                        .at(at.to_owned())
                        .pos(Some(pos)),
                );
                continue;
            };
            insert_block_value(cx, at, block, k.value(), &[e.value()], &mut slots, &mut dials, cx.entry_pos(e));
        }
        // child lines: items "one" "two" "three"
        for line in children(c) {
            let vals: Vec<&KdlValue> =
                line.entries().iter().filter(|e| e.name().is_none()).map(kdl::KdlEntry::value).collect();
            let pos = cx.node_pos(line);
            insert_block_value(cx, at, block, line.name().value(), &vals, &mut slots, &mut dials, pos);
        }
    }
    (slots, dials)
}

#[allow(clippy::too_many_arguments)]
fn insert_block_value(
    cx: &mut Cx<'_>,
    at: &str,
    block: &str,
    key: &str,
    vals: &[&KdlValue],
    slots: &mut BTreeMap<String, SlotValue>,
    dials: &mut BTreeMap<String, f64>,
    pos: (u32, u32),
) {
    if block == "slots" {
        let strs: Vec<String> = vals
            .iter()
            .map(|v| match v {
                KdlValue::String(s) => s.clone(),
                KdlValue::Integer(i) => i.to_string(),
                KdlValue::Float(f) => f.to_string(),
                other => show(other),
            })
            .collect();
        let v = if strs.len() == 1 {
            SlotValue::One(strs.into_iter().next().unwrap_or_default())
        } else {
            SlotValue::List(strs)
        };
        slots.insert(key.to_owned(), v);
    } else {
        match vals {
            [KdlValue::Integer(i)] => {
                dials.insert(key.to_owned(), *i as f64);
            }
            [KdlValue::Float(f)] => {
                dials.insert(key.to_owned(), *f);
            }
            _ => cx.emit(
                Diagnostic::new(Code::BadValue, format!("dial `{key}` takes one number"))
                    .at(at.to_owned())
                    .path(format!("dials.{key}"))
                    .pos(Some(pos)),
            ),
        }
    }
}

/// `true` for a duration given in frames below `n` at this fps (used by checks downstream).
#[must_use]
pub fn under_frames(d: Dur, fps: crate::time::Fps, n: f64) -> bool {
    match d.unit {
        DurUnit::F => d.value < n,
        _ => (d.ticks(fps).0 as f64) < n * fps.ticks_per_frame() as f64,
    }
}
