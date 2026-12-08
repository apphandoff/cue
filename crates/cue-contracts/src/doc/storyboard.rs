//! `storyboard.kdl`, the Visual Director Storyboard (05 §3, 06 §2): the "what", written before
//! a single node is placed.

use std::collections::BTreeSet;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use crate::codes::{Code, Diagnostic, Diagnostics};
use crate::doc::node::TransitionKind;
use crate::doc::scene::Parsed;
use crate::ids::{AssetRef, BeatId, Name, ResRef, Token};
use crate::kdlx::{Cx, NodeReader, children, scan_hex, unknown_child};

/// The longest idea a storyboard line may carry (05 §3).
pub const IDEA_MAX_WORDS: usize = 14;

/// Draft or approved. `approved` lets the build start.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum StoryStatus {
    Draft,
    Approved,
}

/// A reel storyboard or a motion-graphics film storyboard.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "kebab-case")]
pub enum StoryKind {
    Reel,
    MotionGraphics,
}

/// A resource or locked asset reference on a storyboard line.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(untagged)]
pub enum StoryRes {
    Res(ResRef),
    Asset(AssetRef),
}

/// One beat of the plan.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct StoryLine {
    pub beat: BeatId,
    /// From the template, or `raw`.
    pub archetype: Name,
    /// ≤ 14 words: what the viewer sees. Empty only for `raw` beats.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub idea: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub key: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub res: Vec<StoryRes>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub hero: Option<AssetRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub transition_in: Option<TransitionKind>,
    /// Motion-graphics metaphor-ladder rung (06 §2).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub ladder: Option<u32>,
}

impl StoryLine {
    #[must_use]
    pub fn is_raw(&self) -> bool {
        self.archetype.as_str() == "raw"
    }
}

/// A declared hero or motif (06 §2, Hero Lock).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Locked {
    pub name: Name,
    #[serde(rename = "ref")]
    pub asset: AssetRef,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub role: Option<String>,
}

/// The film's accent thread (06 §2).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Accent {
    pub token: Token,
    pub thread: Vec<String>,
}

/// A whole storyboard.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Storyboard {
    pub kind: StoryKind,
    pub status: StoryStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub space: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub heroes: Vec<Locked>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub motifs: Vec<Locked>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub accent: Option<Accent>,
    pub beats: Vec<StoryLine>,
}

/// What the structural storyboard rules need from the template and the index.
#[derive(Debug, Clone, Default)]
pub struct StoryContext {
    /// Archetype ids the template defines (always includes `raw`). Empty = do not check.
    pub archetypes: Vec<String>,
    /// The template body forbids two non-raw archetypes back to back.
    pub forbid_back_to_back: bool,
    /// Index headroom per beat (02 §5), with its reasons line.
    pub headroom: Vec<(BeatId, f64, String)>,
}

/// Count words the way the idea limit counts them: whitespace-separated tokens.
#[must_use]
pub fn word_count(s: &str) -> usize {
    s.split_whitespace().count()
}

/// Validate one line against the structural rules that need no context.
pub fn check_line(line: &StoryLine, diags: &mut Diagnostics, pos: Option<(u32, u32)>) {
    let at = line.beat.to_string();
    match &line.idea {
        None if !line.is_raw() => diags.push(
            Diagnostic::new(Code::StoryIdea, "a non-raw beat needs an idea").at(at.clone()).path("idea").pos(pos),
        ),
        Some(i) if word_count(i) == 0 => {
            diags.push(Diagnostic::new(Code::StoryIdea, "the idea is empty").at(at.clone()).path("idea").pos(pos))
        }
        Some(i) if word_count(i) > IDEA_MAX_WORDS => diags.push(
            Diagnostic::new(Code::StoryIdea, format!("the idea is {} words (max {IDEA_MAX_WORDS})", word_count(i)))
                .at(at.clone())
                .path("idea")
                .pos(pos),
        ),
        _ => {}
    }
}

/// The rules that need the template and the index (05 §3). Returns warnings and errors.
#[must_use]
pub fn check_story(sb: &Storyboard, ctx: &StoryContext) -> Diagnostics {
    let mut d = Diagnostics::default();
    if !ctx.archetypes.is_empty() {
        for l in &sb.beats {
            if !l.is_raw() && !ctx.archetypes.iter().any(|a| a == l.archetype.as_str()) {
                d.push(
                    Diagnostic::new(
                        Code::StoryArchetype,
                        format!("archetype `{}` is not in the template", l.archetype),
                    )
                    .at(l.beat.to_string())
                    .path("archetype")
                    .did_you_mean(crate::codes::closest(
                        l.archetype.as_str(),
                        ctx.archetypes.iter().map(String::as_str),
                    )),
                );
            }
        }
    }
    if ctx.forbid_back_to_back {
        for w in sb.beats.windows(2) {
            if !w[0].is_raw() && !w[1].is_raw() {
                d.push(
                    Diagnostic::new(Code::WBackToBack, format!("`{}` and `{}` are both non-raw", w[0].beat, w[1].beat))
                        .at(w[1].beat.to_string()),
                );
            }
        }
    }
    for l in &sb.beats {
        if l.is_raw() {
            continue;
        }
        if let Some((_, h, reasons)) = ctx.headroom.iter().find(|(b, _, _)| b == &l.beat)
            && *h < 0.3
        {
            d.push(Diagnostic::new(Code::WLowHeadroom, format!("headroom {h:.2}: {reasons}")).at(l.beat.to_string()));
        }
    }
    let mut seen = BTreeSet::new();
    for l in &sb.beats {
        for r in &l.res {
            let k = match r {
                StoryRes::Res(r) => r.to_string(),
                StoryRes::Asset(a) => a.to_string(),
            };
            let is_hero = sb.heroes.iter().any(|h| h.asset.as_str() == k);
            if !is_hero && !seen.insert(k.clone()) {
                d.push(
                    Diagnostic::new(Code::WResRepeat, format!("{k} is used twice")).at(l.beat.to_string()).path("res"),
                );
            }
        }
    }
    d
}

/// Parse and validate a `storyboard.kdl`.
#[must_use]
pub fn parse_storyboard(src: &str) -> Parsed<Storyboard> {
    let mut cx = Cx::new(src);
    let Some(doc) = cx.parse_doc() else {
        return Parsed { doc: None, diagnostics: cx.diags };
    };
    scan_hex(&mut cx, &doc);
    let roots = doc.nodes();
    let root = match roots {
        [r] if r.name().value() == "storyboard" => r,
        _ => {
            cx.emit(Diagnostic::new(Code::UnknownNode, "a storyboard document is one `storyboard { … }` node"));
            return Parsed { doc: None, diagnostics: cx.diags };
        }
    };
    let mut r = NodeReader::new(root, "storyboard");
    let kind = if r.has("kind") {
        r.one_of(&mut cx, "kind", &[("reel", StoryKind::Reel), ("motion-graphics", StoryKind::MotionGraphics)])
    } else {
        Some(StoryKind::Reel)
    };
    let status = if r.has("status") {
        r.one_of(&mut cx, "status", &[("draft", StoryStatus::Draft), ("approved", StoryStatus::Approved)])
    } else {
        Some(StoryStatus::Draft)
    };
    let space = if r.has("space") { r.str(&mut cx, "space") } else { None };
    r.finish(&mut cx, &["kind", "status", "space"]);

    let mut heroes = Vec::new();
    let mut motifs = Vec::new();
    let mut accent = None;
    let mut beats: Vec<StoryLine> = Vec::new();
    let mut seen_beats = BTreeSet::new();
    for c in children(root) {
        let name = c.name().value();
        match name {
            "hero" | "motif" => {
                let mut r = NodeReader::new(c, name);
                let n = r.arg_str(&mut cx, "name").and_then(|s| Name::parse(&s).ok());
                if !r.has("ref") {
                    r.missing(&mut cx, "ref", Code::MissingField);
                }
                let asset = r.parsed(&mut cx, "ref", Code::BadValue, AssetRef::parse);
                let role = if r.has("role") { r.str(&mut cx, "role") } else { None };
                r.finish(&mut cx, &["ref", "role"]);
                if let (Some(name_v), Some(asset)) = (n, asset) {
                    let l = Locked { name: name_v, asset, role };
                    if name == "hero" { heroes.push(l) } else { motifs.push(l) }
                }
            }
            "accent" => {
                let mut r = NodeReader::new(c, "accent");
                let token = r.parsed(&mut cx, "token", Code::BadValue, Token::parse);
                let thread = r
                    .str(&mut cx, "thread")
                    .map(|t| t.split(',').map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()).collect())
                    .unwrap_or_default();
                r.finish(&mut cx, &["token", "thread"]);
                if let Some(token) = token {
                    accent = Some(Accent { token, thread });
                }
            }
            "beat" => {
                let pos = cx.node_pos(c);
                let mut r = NodeReader::new(c, "beat");
                let Some(raw) = r.arg_str(&mut cx, "beat id") else {
                    continue;
                };
                r.at = raw.clone();
                let beat = match BeatId::parse(&raw) {
                    Ok(b) => b,
                    Err(e) => {
                        cx.emit(Diagnostic::new(Code::BeatId, e.to_string()).at(raw).pos(Some(pos)));
                        continue;
                    }
                };
                if !seen_beats.insert(beat.clone()) {
                    cx.emit(
                        Diagnostic::new(Code::DuplicateId, format!("beat `{beat}` planned twice"))
                            .at(beat.to_string())
                            .pos(Some(pos)),
                    );
                }
                if !r.has("archetype") {
                    r.missing(&mut cx, "archetype", Code::MissingField);
                }
                let archetype = r.parsed(&mut cx, "archetype", Code::BadValue, Name::parse);
                let idea = if r.has("idea") { r.str(&mut cx, "idea") } else { None };
                let key = if r.has("key") { r.str(&mut cx, "key") } else { None };
                let res = if r.has("res") {
                    r.str(&mut cx, "res")
                        .map(|s| {
                            s.split_whitespace()
                                .filter_map(|x| {
                                    let v = if x.starts_with("@asset:") {
                                        AssetRef::parse(x).map(StoryRes::Asset).map_err(|e| e.to_string())
                                    } else {
                                        ResRef::parse(x).map(StoryRes::Res).map_err(|e| e.to_string())
                                    };
                                    match v {
                                        Ok(v) => Some(v),
                                        Err(e) => {
                                            cx.emit(
                                                Diagnostic::new(Code::BadValue, e)
                                                    .at(beat.to_string())
                                                    .path("res")
                                                    .pos(Some(pos)),
                                            );
                                            None
                                        }
                                    }
                                })
                                .collect()
                        })
                        .unwrap_or_default()
                } else {
                    Vec::new()
                };
                let hero =
                    if r.has("hero") { r.parsed(&mut cx, "hero", Code::BadValue, AssetRef::parse) } else { None };
                let transition_in = if r.has("transition_in") {
                    r.one_of(&mut cx, "transition_in", &TransitionKind::ALL)
                } else {
                    None
                };
                let ladder = r.int(&mut cx, "ladder").and_then(|l| u32::try_from(l).ok());
                r.finish(&mut cx, &["archetype", "idea", "key", "res", "hero", "transition_in", "ladder"]);
                if let Some(archetype) = archetype {
                    let line = StoryLine { beat, archetype, idea, key, res, hero, transition_in, ladder };
                    check_line(&line, &mut cx.diags, Some(pos));
                    beats.push(line);
                }
            }
            _ => unknown_child(&mut cx, "storyboard", c, &["beat", "hero", "motif", "accent"]),
        }
    }
    // Hero Lock (06 §2): a line's hero must be a declared hero.
    for l in &beats {
        if let Some(h) = &l.hero
            && !heroes.iter().any(|x| &x.asset == h)
        {
            cx.emit(
                Diagnostic::new(Code::HeroMismatch, format!("{h} is not a declared hero"))
                    .at(l.beat.to_string())
                    .path("hero"),
            );
        }
    }
    let ok = !cx.diags.has_errors();
    let doc = match (ok, kind, status) {
        (true, Some(kind), Some(status)) => Some(Storyboard { kind, status, space, heroes, motifs, accent, beats }),
        _ => None,
    };
    Parsed { doc, diagnostics: cx.diags }
}
