//! The canonical KDL printer: a typed `SceneDoc` back to `scene.kdl`, deterministic and
//! byte-stable, so verbs edit the typed document and the diff the model sees is minimal.
//! `parse(print(doc)) == doc` for every document (line numbers aside).

use std::fmt::Write as _;

use cue_contracts::doc::node::{
    AnimValue, Camera, ImageRef, Light, MotionKind, Motive, Node, NodeBody, Orient, Rig, RigVerb, ShapeSource,
    SlotValue, Transition,
};
use cue_contracts::doc::scene::{Pacing, SceneDoc, TemplatePin};
use cue_contracts::doc::values::{Depth, Drift, Ease, FillRef, LightRef, Range, Shadow};
use cue_contracts::time::{BeatPoint, BeatTime, Dur, DurUnit, Fps, Ticks, WordPoint};

/// Quote a KDL v2 string.
#[must_use]
pub fn q(s: &str) -> String {
    let mut o = String::with_capacity(s.len() + 2);
    o.push('"');
    for c in s.chars() {
        match c {
            '"' => o.push_str("\\\""),
            '\\' => o.push_str("\\\\"),
            '\n' => o.push_str("\\n"),
            '\r' => o.push_str("\\r"),
            '\t' => o.push_str("\\t"),
            c if c.is_control() => {
                let _ = write!(o, "\\u{{{:x}}}", c as u32);
            }
            c => o.push(c),
        }
    }
    o.push('"');
    o
}

fn num(v: f64) -> String {
    if v.fract() == 0.0 && v.abs() < 1e15 {
        format!("{}", v as i64)
    } else {
        let s = format!("{v}");
        if s.contains('e') { format!("{v:.9}") } else { s }
    }
}

fn signed(v: f64) -> String {
    if v < 0.0 || (v == 0.0 && v.is_sign_negative()) { format!("-{}", num(v.abs())) } else { format!("+{}", num(v)) }
}

fn dur(d: Dur) -> String {
    let u = match d.unit {
        DurUnit::Ms => "ms",
        DurUnit::S => "s",
        DurUnit::F => "f",
    };
    format!("{}{u}", num(d.value))
}

/// `b07.word(3).stress-2f`.
#[must_use]
pub fn beat_time(t: &BeatTime) -> String {
    let mut s = t.beat.to_string();
    match t.point {
        BeatPoint::Start => {}
        BeatPoint::End => s.push_str(".end"),
        BeatPoint::Peak => s.push_str(".peak"),
        BeatPoint::Hit { n: 0 } => s.push_str(".hit"),
        BeatPoint::Hit { n } => {
            let _ = write!(s, ".hit({n})");
        }
        BeatPoint::Drop => s.push_str(".drop"),
        BeatPoint::Word { n, at } => {
            let _ = write!(s, ".word({n})");
            match at {
                WordPoint::Start => {}
                WordPoint::Stress => s.push_str(".stress"),
                WordPoint::End => s.push_str(".end"),
            }
        }
    }
    for o in &t.offsets {
        s.push(if o.negative { '-' } else { '+' });
        s.push_str(&dur(o.dur));
    }
    s
}

fn timecode(t: Ticks) -> String {
    let total_ms = t.0 as f64 / 240.0;
    let ms_i = total_ms.round() as i64;
    let exact = (total_ms - ms_i as f64).abs() < 1e-9;
    let secs_total = ms_i / 1000;
    let (h, m, s) = (secs_total / 3600, (secs_total / 60) % 60, secs_total % 60);
    if exact {
        format!("{h:02}:{m:02}:{s:02}.{:03}", ms_i % 1000)
    } else {
        let frac = t.0 as f64 / 240_000.0 - (h * 3600 + m * 60) as f64;
        format!("{h:02}:{m:02}:{frac:09.6}")
    }
}

fn depth(d: Depth) -> String {
    match d.band {
        Some(b) => {
            let name = match b {
                cue_contracts::doc::values::Band::Far => "far",
                cue_contracts::doc::values::Band::Back => "back",
                cue_contracts::doc::values::Band::Subject => "subject",
                cue_contracts::doc::values::Band::Front => "front",
                cue_contracts::doc::values::Band::Air => "air",
            };
            if d.offset == 0.0 { q(name) } else { q(&format!("{name}{}", signed(d.offset))) }
        }
        None => num(d.offset),
    }
}

fn range(r: &Range) -> String {
    let u = r.unit.clone().unwrap_or_default();
    q(&format!("{}{u}..{}{u}", num(r.lo), num(r.hi)))
}

fn fill(f: &FillRef) -> String {
    match f {
        FillRef::Token { token } => token.to_string(),
        FillRef::Material { name } => format!("material:{name}"),
    }
}

fn ease(e: &Ease, out: &mut Vec<String>) {
    match e {
        Ease::Curve { name } => out.push(format!("curve={}", q(name.as_str()))),
        Ease::Spring { name } => out.push(format!("spring={}", q(name.as_str()))),
        Ease::LinearOpacityRamp => out.push("curve=\"linear\"".into()),
        Ease::ConstantSpeed { reason } => {
            out.push("constant-speed=#true".into());
            out.push(format!("reason={}", q(reason)));
        }
    }
}

fn anim_value(v: &AnimValue) -> String {
    match v {
        AnimValue::Num { v } => num(*v),
        AnimValue::Rel { dx, dy } => q(&format!("{},{}", signed(*dx), signed(*dy))),
        AnimValue::Anchor { anchor } => q(anchor.as_str()),
    }
}

fn kebab<T: serde::Serialize>(v: &T) -> String {
    serde_json::to_value(v).ok().and_then(|x| x.as_str().map(str::to_owned)).unwrap_or_default()
}

fn motion(m: &cue_contracts::doc::node::Motion) -> String {
    let mut p: Vec<String> = Vec::new();
    let name = match &m.kind {
        MotionKind::Animate { prop, from, to, ease: e, over } => {
            p.push(format!("prop={}", q(&kebab(prop))));
            if let Some(f) = from {
                p.push(format!("from={}", anim_value(f)));
            }
            p.push(format!("to={}", anim_value(to)));
            ease(e, &mut p);
            p.push(format!("over={}", q(&dur(*over))));
            "animate"
        }
        MotionKind::Spring { prop, to, stiffness, damping, mass, velocity } => {
            p.push(format!("prop={}", q(&kebab(prop))));
            p.push(format!("to={}", anim_value(to)));
            p.push(format!("stiffness={}", num(*stiffness)));
            p.push(format!("damping={}", num(*damping)));
            p.push(format!("mass={}", num(*mass)));
            p.push(format!("velocity={}", num(*velocity)));
            "spring"
        }
        MotionKind::Wiggle { prop, freq, amp, octaves } => {
            p.push(format!("prop={}", q(&kebab(prop))));
            p.push(format!("freq={}", num(*freq)));
            p.push(format!("amp={}", num(*amp)));
            p.push(format!("octaves={octaves}"));
            "wiggle"
        }
        MotionKind::FollowPath { path, orient, ease: e, over } => {
            p.push(format!("path={}", q(path.as_str())));
            p.push(format!(
                "orient={}",
                q(match orient {
                    Orient::Tangent => "tangent",
                    Orient::Fixed => "fixed",
                })
            ));
            ease(e, &mut p);
            p.push(format!("over={}", q(&dur(*over))));
            "follow-path"
        }
        MotionKind::Track { prop, anchor, lag, stiffness } => {
            p.push(format!("prop={}", q(&kebab(prop))));
            p.push(format!("anchor={}", q(anchor.as_str())));
            p.push(format!("lag={}", num(*lag)));
            p.push(format!("stiffness={}", num(*stiffness)));
            "track"
        }
        MotionKind::Rig(r) => match r {
            RigVerb::Hinge { pivot, angle, ease: e } => {
                p.push(format!("pivot={}", q(pivot.as_str())));
                p.push(format!("angle={}", num(*angle)));
                ease(e, &mut p);
                "hinge"
            }
            RigVerb::Float { amp, freq } => {
                p.push(format!("amp={}", num(*amp)));
                p.push(format!("freq={}", num(*freq)));
                "float"
            }
            RigVerb::SnapToSocket { from, to, ease: e } => {
                p.push(format!("from={}", q(from.as_str())));
                p.push(format!("to={}", q(to.as_str())));
                ease(e, &mut p);
                "snap_to_socket"
            }
            RigVerb::MaskFill { gradient, level, edge, ease: e } => {
                p.push(format!("gradient={}", q(&format!("{}>{}", fill(&gradient[0]), fill(&gradient[1])))));
                p.push(format!("level={}", range(level)));
                p.push(format!("edge={}", q(&kebab(edge))));
                ease(e, &mut p);
                "mask_fill"
            }
            RigVerb::SplitWipe { axis, at, a, b, ease: e } => {
                p.push(format!("axis={}", q(&kebab(axis))));
                // a numeric `at` is the divider; the start time can only ride along at the
                // default divider (see contracts/CHANGELOG.md 1.0.0)
                if m.at.is_none() || (*at - 0.5).abs() > 1e-12 {
                    p.push(format!("at={}", num(*at)));
                }
                p.push(format!("a={}", q(&fill(a))));
                p.push(format!("b={}", q(&fill(b))));
                ease(e, &mut p);
                "split_wipe"
            }
        },
    };
    let is_split_with_divider =
        matches!(&m.kind, MotionKind::Rig(RigVerb::SplitWipe { at, .. }) if (*at - 0.5).abs() > 1e-12);
    if let (Some(t), false) = (&m.at, is_split_with_divider) {
        p.push(format!("at={}", q(&beat_time(t))));
    }
    format!("{name} {}", p.join(" "))
}

fn camera(c: &Camera, p: &mut Vec<String>) {
    let rig = match &c.rig {
        Rig::Push { amount, ease: e } | Rig::Pull { amount, ease: e } => {
            p.push(format!("amount={}", num(*amount)));
            ease(e, p);
            if matches!(c.rig, Rig::Push { .. }) { "push" } else { "pull" }
        }
        Rig::Truck { dir, amount, ease: e } => {
            p.push(format!("dir={}", q(&kebab(dir))));
            p.push(format!("amount={}", num(*amount)));
            ease(e, p);
            "truck"
        }
        Rig::Orbit { target, deg, ease: e } => {
            p.push(format!("target={}", q(target)));
            p.push(format!("deg={}", num(*deg)));
            ease(e, p);
            "orbit"
        }
        Rig::TiltSettle { deg, spring } => {
            p.push(format!("deg={}", num(*deg)));
            p.push(format!("spring={}", q(spring.as_str())));
            "tilt-settle"
        }
        Rig::Rack { from, to } => {
            p.push(format!("from={}", q(from.as_str())));
            p.push(format!("to={}", q(to.as_str())));
            "rack"
        }
        Rig::Whip { dir } => {
            p.push(format!("dir={}", q(&kebab(dir))));
            "whip"
        }
        Rig::Topdown { height } => {
            p.push(format!("height={}", num(*height)));
            "topdown"
        }
        Rig::Follow { anchor, lag, stiffness } => {
            p.push(format!("anchor={}", q(anchor.as_str())));
            p.push(format!("lag={}", num(*lag)));
            p.push(format!("stiffness={}", num(*stiffness)));
            "follow"
        }
        Rig::Headlock { anchor, amount } => {
            p.push(format!("anchor={}", q(anchor.as_str())));
            p.push(format!("amount={}", num(*amount)));
            "headlock"
        }
    };
    p.insert(0, format!("rig={}", q(rig)));
    match &c.drift {
        Some(Drift::Breath) => p.push("drift=\"breath\"".into()),
        Some(Drift::None { reason }) => {
            p.push("drift=\"none\"".into());
            p.push(format!("reason={}", q(reason)));
        }
        None => {}
    }
    if let Some(f) = c.fov {
        p.push(format!("fov={}", num(f)));
    }
    if let Some(f) = &c.focus {
        p.push(format!("focus={}", q(f.as_str())));
    }
    if let Some(a) = c.aperture {
        p.push(format!("aperture={}", num(a)));
    }
    if let Some(a) = c.ramp {
        p.push(format!("ramp={}", num(a)));
    }
    if let Some(a) = c.ramp_len {
        p.push(format!("ramp-len={}", num(a)));
    }
}

fn light(l: &Light, p: &mut Vec<String>) {
    p.push(format!("kind={}", q(&kebab(&l.kind))));
    if let Some(x) = &l.preset {
        p.push(format!("preset={}", q(x.as_str())));
    }
    if let Some(x) = &l.aim {
        p.push(format!("aim={}", q(x)));
    }
    for (k, v) in [("angle", l.angle), ("softness", l.softness), ("warmth", l.warmth), ("intensity", l.intensity)] {
        if let Some(v) = v {
            p.push(format!("{k}={}", num(v)));
        }
    }
}

fn transition(t: &Transition, p: &mut Vec<String>) {
    p.push(format!("kind={}", q(&kebab(&t.kind))));
    p.push(format!("from={}", q(t.from.as_str())));
    p.push(format!("to={}", q(t.to.as_str())));
    let m = match &t.motive {
        Motive::Camera => "camera".to_owned(),
        Motive::Focus => "focus".to_owned(),
        Motive::Exposure => "exposure".to_owned(),
        Motive::Panels => "panels".to_owned(),
        Motive::Rhythm => "rhythm".to_owned(),
        Motive::Motion => "motion".to_owned(),
        Motive::Node { node } => node.to_string(),
    };
    p.push(format!("motive={}", q(&m)));
    if let Some(d) = t.dir {
        p.push(format!("dir={}", q(&kebab(&d))));
    }
}

fn image(r: &ImageRef) -> String {
    match r {
        ImageRef::Res { res } => q(res.as_str()),
        ImageRef::Asset { asset } => q(asset.as_str()),
    }
}

/// Print one node (and its children) at an indent.
#[allow(clippy::too_many_lines)]
pub fn node(n: &Node, indent: usize, out: &mut String) {
    let pad = "    ".repeat(indent);
    let mut p: Vec<String> = Vec::new();
    let kind = match &n.body {
        NodeBody::Matte { of } => {
            p.push(format!("of={}", q(of)));
            "matte"
        }
        NodeBody::Plate { image: i, light: l } => {
            p.push(format!("res={}", image(i)));
            p.push(format!(
                "light={}",
                q(&match l {
                    LightRef::Preset { name } => name.to_string(),
                    LightRef::None => "none".into(),
                })
            ));
            "plate"
        }
        NodeBody::Prop { image: i, shadow } => {
            p.push(format!("res={}", image(i)));
            if let Shadow::None { reason } = shadow {
                p.push("shadow=\"none\"".into());
                p.push(format!("reason={}", q(reason)));
            }
            "prop"
        }
        NodeBody::Part { set, name } => {
            p.push(format!("set={}", q(set.as_str())));
            p.push(format!("name={}", q(name.as_str())));
            "part"
        }
        NodeBody::Text { role, slot, highlight, glyphs } => {
            p.push(format!("role={}", q(role.as_str())));
            p.push(format!("slot={}", q(slot)));
            if let Some(h) = highlight {
                p.push(format!("highlight={}", q(h)));
            }
            if let Some(x) = glyphs.path {
                p.push(format!("path={}", q(&kebab(&x))));
            }
            if let Some(a) = &glyphs.around {
                p.push(format!("around={}", q(a.as_str())));
            }
            if let Some(x) = glyphs.per {
                p.push(format!("per={}", q(&kebab(&x))));
            }
            for (k, v) in [("stagger", glyphs.stagger), ("radius", glyphs.radius), ("sweep", glyphs.sweep), ("lean", glyphs.lean)] {
                if let Some(v) = v {
                    p.push(format!("{k}={}", num(v)));
                }
            }
            if let Some(x) = glyphs.finish {
                p.push(format!("finish={}", q(&kebab(&x))));
            }
            "text"
        }
        NodeBody::Shape { source, vector } => {
            match source {
                ShapeSource::Generator { generator, dials } => {
                    p.push(format!("generator={}", q(&kebab(generator))));
                    for (k, v) in dials {
                        p.push(format!("{k}={}", num(*v)));
                    }
                }
                ShapeSource::Import { res } => p.push(format!("import={}", q(res.as_str()))),
                ShapeSource::Segments { segments } => {
                    let s: Vec<String> =
                        segments.iter().map(|g| g.iter().map(|x| num(*x)).collect::<Vec<_>>().join(" ")).collect();
                    p.push(format!("segments={}", q(&s.join("; "))));
                }
            }
            if let Some(t) = &vector.stroke {
                p.push(format!("stroke={}", q(t.as_str())));
            }
            if let Some(t) = &vector.fill {
                p.push(format!("fill={}", q(t.as_str())));
            }
            if let Some(w) = vector.width {
                p.push(format!("width={}", num(w)));
            }
            if let Some(r) = &vector.trim {
                p.push(format!("trim={}", range(r)));
            }
            if let Some(dsh) = &vector.dash {
                p.push(format!("dash={}", q(&dsh.iter().map(|x| num(*x)).collect::<Vec<_>>().join(","))));
            }
            if let Some(r) = &vector.taper {
                p.push(format!("taper={}", range(r)));
            }
            if let Some(t) = vector.ticks {
                p.push(format!("ticks={t}"));
            }
            if vector.facets {
                p.push("facets=#true".into());
            }
            if let Some(b) = vector.boil {
                p.push(format!("boil={}", num(b)));
            }
            "shape"
        }
        NodeBody::Group { arrange } => {
            if let Some(a) = arrange {
                p.push(format!("arrange={}", q(&kebab(&a.kind))));
                if let Some(v) = a.spread {
                    p.push(format!("spread={}", num(v)));
                }
                for (k, d) in [("stagger", &a.stagger), ("over", &a.over)] {
                    if let Some(d) = d {
                        p.push(format!("{k}={}", q(&d.to_string())));
                    }
                }
                if let Some(c) = &a.curve {
                    p.push(format!("curve={}", q(c.as_str())));
                }
            }
            "group"
        }
        NodeBody::Camera(c) => {
            camera(c, &mut p);
            "camera"
        }
        NodeBody::Light(l) => {
            light(l, &mut p);
            "light"
        }
        NodeBody::Component { use_, .. } => {
            p.push(format!("use={}", q(use_.as_str())));
            "component"
        }
        NodeBody::Transition(t) => {
            transition(t, &mut p);
            "transition"
        }
        NodeBody::Fx { fx, amount, on, params } => {
            p.push(format!("kind={}", q(fx.as_str())));
            if let Some(a) = amount {
                p.push(format!("amount={}", num(*a)));
            }
            if let Some(o) = on {
                p.push(format!("on={}", q(&kebab(o))));
            }
            if !params.is_empty() {
                p.push(format!("params={}", q(&params.iter().map(|x| num(*x)).collect::<Vec<_>>().join(" "))));
            }
            "fx"
        }
        NodeBody::View { of, zoom, radius, border, border_width } => {
            p.push(format!("of={}", q(of.as_str())));
            for (k, v) in [("zoom", zoom), ("radius", radius)] {
                if let Some(v) = v {
                    p.push(format!("{k}={}", num(*v)));
                }
            }
            if let Some(b) = border {
                p.push(format!("border={}", q(b.as_str())));
            }
            if let Some(v) = border_width {
                p.push(format!("border-width={}", num(*v)));
            }
            "view"
        }
        NodeBody::Audio { lane, media, gain_db } => {
            p.push(format!("lane={}", q(&kebab(lane))));
            p.push(format!("media={}", q(media.as_str())));
            if let Some(g) = gain_db {
                p.push(format!("gain={}", num(*g)));
            }
            "audio"
        }
    };
    // placement
    let pl = &n.place;
    if let Some(z) = pl.z {
        p.push(format!("z={}", depth(z)));
    }
    if let Some(a) = &pl.anchor {
        p.push(format!("anchor={}", q(a.as_str())));
    }
    if let Some(s) = pl.side {
        p.push(format!("side={}", q(&kebab(&s))));
    }
    if let Some(b) = pl.band {
        p.push(format!("band={}", q(&kebab(&b))));
    }
    for (k, v) in [
        ("scale", pl.scale),
        ("rotation", pl.rotation),
        ("tilt", pl.tilt),
        ("opacity", pl.opacity),
        ("size", pl.size),
        ("lag", pl.lag),
    ] {
        if let Some(v) = v {
            p.push(format!("{k}={}", num(v)));
        }
    }
    if pl.follow_rotation {
        p.push("follow-rotation=#true".into());
    }
    if let Some([dx, dy]) = pl.offset {
        p.push(format!("offset={}", q(&format!("{},{}", signed(dx), signed(dy)))));
    }
    // style
    let st = &n.style;
    for (k, v) in [("look", &st.look), ("in", &st.in_), ("out", &st.out), ("material", &st.material)] {
        if let Some(v) = v {
            p.push(format!("{k}={}", q(v.as_str())));
        }
    }
    if let Some(s) = st.speed {
        p.push(format!("speed={}", q(&kebab(&s))));
    }
    if let Some(t) = &st.tint {
        p.push(format!("tint={}", q(t.as_str())));
    }
    for (k, v) in [("glow", st.glow), ("blur", st.blur)] {
        if let Some(v) = v {
            p.push(format!("{k}={}", num(v)));
        }
    }
    if let Some(b) = st.blend {
        p.push(format!("blend={}", q(b.as_str())));
    }
    if let Some(t) = &st.bloom_tint {
        p.push(format!("bloom-tint={}", q(t.as_str())));
    }
    for (k, v) in [("tracking", st.tracking), ("shadow-blur", st.shadow_blur), ("shadow-alpha", st.shadow_alpha)] {
        if let Some(v) = v {
            p.push(format!("{k}={}", num(v)));
        }
    }
    if let Some([dx, dy]) = st.shadow_offset {
        p.push(format!("shadow-offset={}", q(&format!("{},{}", signed(dx), signed(dy)))));
    }
    if let Some(m) = &st.matte_of {
        p.push(format!("matte-of={}", q(m.as_str())));
    }
    if let Some(m) = st.matte {
        p.push(format!("matte={}", q(m.as_str())));
    }
    // surface
    let su = &n.surface;
    if let Some(v) = su.spin {
        p.push(format!("spin={}", num(v)));
    }
    if let Some(d) = su.deform {
        p.push(format!("deform={}", q(&kebab(&d))));
    }
    if let Some(v) = su.deform_amount {
        p.push(format!("deform-amount={}", num(v)));
    }
    if let Some(r) = &su.mask_map {
        p.push(format!("mask={}", q(r.as_str())));
    } else if let Some(m) = su.mask {
        p.push(format!("mask={}", q(&kebab(&m))));
    }
    for (k, v) in [("mask-amount", su.mask_amount), ("mask-angle", su.mask_angle), ("mask-feather", su.mask_feather)] {
        if let Some(v) = v {
            p.push(format!("{k}={}", num(v)));
        }
    }
    if let Some(sh) = &su.shader {
        p.push(format!("shader={}", q(sh.as_str())));
    }
    if !su.params.is_empty() {
        p.push(format!("params={}", q(&su.params.iter().map(|x| num(*x)).collect::<Vec<_>>().join(" "))));
    }
    // timing
    if let Some(t) = &n.timing.at {
        p.push(format!("at={}", q(&beat_time(t))));
    }
    if let Some(t) = &n.timing.until {
        p.push(format!("until={}", q(&beat_time(t))));
    }

    let _ = write!(out, "{pad}{kind} {} {}", q(n.id.as_str()), p.join(" "));
    let mut body: Vec<String> = Vec::new();
    for m in &n.motion {
        body.push(format!("{pad}    {}", motion(m)));
    }
    if let NodeBody::Component { slots, dials, .. } = &n.body {
        if !slots.is_empty() {
            body.push(format!("{pad}    slots {{"));
            for (k, v) in slots {
                let vals = match v {
                    SlotValue::One(s) => q(s),
                    SlotValue::List(l) => l.iter().map(|s| q(s)).collect::<Vec<_>>().join(" "),
                };
                body.push(format!("{pad}        {k} {vals}"));
            }
            body.push(format!("{pad}    }}"));
        }
        if !dials.is_empty() {
            body.push(format!("{pad}    dials {{"));
            for (k, v) in dials {
                body.push(format!("{pad}        {k} {}", num(*v)));
            }
            body.push(format!("{pad}    }}"));
        }
    }
    if body.is_empty() && n.children.is_empty() {
        out.push('\n');
        return;
    }
    out.push_str(" {\n");
    for b in body {
        out.push_str(&b);
        out.push('\n');
    }
    for c in &n.children {
        node(c, indent + 1, out);
    }
    let _ = writeln!(out, "{pad}}}");
}

fn fps(f: Fps) -> String {
    f.as_str().to_owned()
}

/// Print a whole document.
#[must_use]
pub fn print_scene(d: &SceneDoc) -> String {
    let mut out = String::new();
    let tpl = match &d.header.template {
        TemplatePin::Template { id, version } => format!("{id}@{version}"),
        TemplatePin::Raw => "@raw".into(),
    };
    let _ = writeln!(
        out,
        "cue version={} canvas={} fps={} template={}",
        d.header.version,
        q(&format!("{}x{}", d.header.canvas.w, d.header.canvas.h)),
        fps(d.header.fps),
        q(&tpl)
    );
    out.push_str("\ntimeline {\n");
    for s in &d.timeline.sources {
        let _ = writeln!(
            out,
            "    source {} media={} in={} out={}",
            q(&s.name),
            q(s.media.as_str()),
            q(&timecode(s.in_)),
            q(&timecode(s.out))
        );
    }
    if let Some(c) = &d.timeline.cut {
        let grid = match c.grid {
            cue_contracts::doc::scene::CutGrid::Words => "words",
            cue_contracts::doc::scene::CutGrid::Shots => "shots",
        };
        let pacing = match c.pacing {
            Pacing::Snappy => "snappy",
            Pacing::Natural => "natural",
            Pacing::Storytelling => "storytelling",
        };
        let _ = write!(out, "    cut grid={} pacing={}", q(grid), q(pacing));
        if let Some(p) = c.padding {
            let _ = write!(out, " padding={}", q(&dur(p)));
        }
        if !c.keep.is_empty() {
            let _ = write!(out, " keep={}", q(&c.keep.iter().map(ToString::to_string).collect::<Vec<_>>().join(" ")));
        }
        if !c.drop.is_empty() {
            let _ = write!(out, " drop={}", q(&c.drop.iter().map(ToString::to_string).collect::<Vec<_>>().join(" ")));
        }
        out.push('\n');
    }
    out.push_str("}\n");
    for b in &d.beats {
        let _ = write!(out, "\nbeat {}", q(b.id.as_str()));
        if let Some(a) = &b.archetype {
            let _ = write!(out, " archetype={}", q(a.as_str()));
        }
        if let Some(c) = &b.cites {
            let _ = write!(out, " cites={}", q(c));
        }
        out.push_str(" {\n");
        for n in &b.nodes {
            node(n, 1, &mut out);
        }
        out.push_str("}\n");
    }
    if !d.floating.is_empty() {
        out.push('\n');
        for n in &d.floating {
            node(n, 0, &mut out);
        }
    }
    out
}
