//! The closed catalogs of compile errors, warnings, schema errors, verb errors and critic
//! findings. Every code the system can emit is listed here with its kind and its default fix
//! hint. The catalog is a frozen contract (11 §5): a new code is an amendment.

use std::fmt;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// What family a code belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum CodeKind {
    /// A document does not compile (01 §2).
    Compile,
    /// A document compiles with a note the model and Developer Mode see.
    Warning,
    /// A TOML or manifest file fails its schema (style.cue, providers, models.lock).
    Schema,
    /// A verb call fails before or while it runs (05 §6).
    Verb,
    /// A critic finding (09).
    Finding,
    /// A run-harness failure (03 §10).
    Run,
}

macro_rules! catalog {
    ($( $(#[$m:meta])* $variant:ident = $s:literal, $kind:ident, $hint:literal; )*) => {
        /// Every code cue can emit. Serialized as its string form (`E_SLOP_LINEAR`).
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, JsonSchema, specta::Type)]
        pub enum Code {
            $( $(#[$m])* #[serde(rename = $s)] $variant, )*
        }

        impl Code {
            /// The whole catalog, in declaration order.
            pub const ALL: &'static [Code] = &[ $( Code::$variant, )* ];

            /// The wire form.
            #[must_use]
            pub const fn as_str(self) -> &'static str {
                match self { $( Code::$variant => $s, )* }
            }
            /// The family.
            #[must_use]
            pub const fn kind(self) -> CodeKind {
                match self { $( Code::$variant => CodeKind::$kind, )* }
            }
            /// The default fix hint shown when the emitter has nothing more specific.
            #[must_use]
            pub const fn hint(self) -> &'static str {
                match self { $( Code::$variant => $hint, )* }
            }
            /// Parse the wire form.
            #[must_use]
            pub fn from_wire(s: &str) -> Option<Code> {
                match s { $( $s => Some(Code::$variant), )* _ => None }
            }
        }
    };
}

catalog! {
    // ── document structure (cue-contracts schema + cue-doc resolution) ──────────────────────
    /// The KDL text does not parse.
    Parse = "E_PARSE", Compile, "fix the KDL syntax at the reported line";
    /// A node kind outside the closed set (01 §2).
    UnknownNode = "E_UNKNOWN_NODE", Compile, "use one of the closed node kinds: source matte plate prop part text shape group camera light component transition fx audio";
    /// A property the node kind does not define.
    UnknownAttr = "E_UNKNOWN_ATTR", Compile, "remove the property or use the one named in did_you_mean";
    /// A mandatory property is absent.
    MissingField = "E_MISSING_FIELD", Compile, "add the mandatory property named in the error";
    /// A property has the wrong type or a value outside its set.
    BadValue = "E_BAD_VALUE", Compile, "use one of the expected values";
    /// The document header is missing or malformed.
    Header = "E_HEADER", Compile, "start the document with: cue version=1 canvas=\"1080x1920\" fps=30 template=\"<id>@<version>\"";
    /// A node id is not `<beat>.<role>[.<n>]`.
    NodeId = "E_NODE_ID", Compile, "name nodes <beat>.<role>[.<n>], e.g. b07.keyword or b07.card.2";
    /// A node id is used twice.
    DuplicateId = "E_DUP_ID", Compile, "give each node a unique id; use .<n> for repeats (b07.card.2)";
    /// A beat id is malformed or a node sits in a beat its id does not name.
    BeatId = "E_BEAT_ID", Compile, "beat ids are b<2+ digits>[a-z]{0,2} and a node's id starts with its beat";
    /// Two cameras in one beat.
    CameraDuplicate = "E_CAMERA_DUP", Compile, "one camera per beat; tune the existing camera instead";
    /// A time expression does not parse.
    TimeExpr = "E_TIME_EXPR", Compile, "write times beat-relative: b07+120ms, b07.word(3).stress-2f, b07.end";
    /// An absolute time outside canvas.
    AbsoluteTime = "E_ABSOLUTE_TIME", Compile, "anchor the time to a beat (b07+400ms) or a word (b07.word(2).stress); absolute times exist only in canvas components";
    /// A component expression does not parse or names an unknown symbol.
    Expr = "E_EXPR", Compile, "expressions allow arithmetic, beat, slot.*, dial.*, len(slot.*) and numbers with units";
    /// A component layer names a slot the component does not declare.
    SlotUnknown = "E_SLOT_UNKNOWN", Compile, "declare the slot in slots { … } or use a declared one";
    /// A component layer names a dial the component does not declare.
    DialUnknown = "E_DIAL_UNKNOWN", Compile, "declare the dial in dials { … } or use a declared one";
    /// The sfx lane is reserved until v1.5 (01 §11).
    SfxReserved = "E_SFX_RESERVED", Compile, "sfx content arrives in v1.5 through the event bus; use lane=\"voice\" or lane=\"music\"";
    /// A transition kind outside the motivated set, or a generic crossfade.
    TransitionKind = "E_TRANSITION_KIND", Compile, "use a motivated transition: whip rack-bridge flash punch-through panel-slide tape-wipe object-carry hard-cut match-move";

    // ── slop types (00 invariant 6) ─────────────────────────────────────────────────────────
    /// Linear easing on a visible spatial property.
    SlopLinear = "E_SLOP_LINEAR", Compile, "use a named curve (glide, smart-overshoot, snap-settle) or a spring; linear exists only for opacity ramps under 3 frames";
    /// A raw bézier, CSS easing or cubic-bezier() string instead of a named curve.
    SlopRawCurve = "E_SLOP_RAW_CURVE", Compile, "curves are names from the library; fit_curve makes new ones, models never write control points";
    /// A plate without a light.
    SlopUnlit = "E_SLOP_UNLIT", Compile, "add light=\"<preset>\" (gallery-cone, window-soft …) or light=\"none\" explicitly";
    /// A prop without a contact shadow and without a reason.
    SlopUnshadowed = "E_SLOP_UNSHADOWED", Compile, "remove shadow=\"none\" (shadows are auto) or give reason=\"…\"";
    /// A part (or a component's art layer) without a material.
    SlopUnmaterialed = "E_SLOP_UNMATERIALED", Compile, "add material=\"<entry from style.cue [materials]>\"";
    /// A camera or hold without ambient drift and without a reason.
    SlopFrozen = "E_SLOP_FROZEN", Compile, "use drift=\"breath\" or give drift=\"none\" a reason=\"…\"";
    /// Text without a font role.
    SlopNoRole = "E_SLOP_NO_ROLE", Compile, "add role=\"<font role>\" (serif-accent, caption …)";
    /// A hex colour outside style.cue.
    SlopHex = "E_SLOP_HEX", Compile, "use a palette token (ink, paper, accent); hex lives only in style.cue [palette]";
    /// A font family name outside style.cue.
    SlopFontName = "E_SLOP_FONT_NAME", Compile, "use a font role (serif-accent, sans-bold); font names live only in style.cue [type]";
    /// Raw coordinates outside canvas.
    SlopRawCoord = "E_SLOP_RAW_COORD", Compile, "place by anchor, zone or depth band; raw coordinates exist only inside canvas components";
    /// A 2D layer without a depth.
    SlopNoDepth = "E_SLOP_NO_DEPTH", Compile, "give the layer z=\"<band>\" (far back subject front air) or an anchor/side";
    /// A transition that references no object or motion.
    SlopUnmotivated = "E_SLOP_UNMOTIVATED", Compile, "add motive=\"camera|focus|exposure|<node id>|rhythm|motion\"";
    /// A freehand path in canvas (> 12 segments, no generator).
    CanvasFreehand = "E_CANVAS_FREEHAND", Compile, "use art, parts or trace for figures; paths come from named generators";

    // ── resolution (cue-doc, against index + template + resources) ─────────────────────────
    /// An anchor not tracked in the beat.
    UnresolvedAnchor = "E_UNRESOLVED_ANCHOR", Compile, "pick a tracked anchor (look{beat, detail:\"tracks\"}) or one of the alternatives";
    /// A font role the template does not map.
    RoleMissing = "E_ROLE_MISSING", Compile, "use a role from the template's [type] roles";
    /// A palette token the template does not define.
    TokenMissing = "E_TOKEN_MISSING", Compile, "use a token from the template's [palette]";
    /// A material the template does not define.
    MaterialMissing = "E_MATERIAL_MISSING", Compile, "use an entry from the template's [materials]";
    /// A curve not in the library or not allowed by the template.
    CurveMissing = "E_CURVE_MISSING", Compile, "use a curve from the template's [motion] curves";
    /// A resource that does not resolve.
    ResMissing = "E_RES_MISSING", Compile, "find a resource with find{query} and use its @res ref";
    /// A beat reference that does not exist in the index.
    BeatMissing = "E_BEAT_MISSING", Compile, "use a beat id from look{beats:\"all\"}";
    /// A component that is not enabled in this space.
    NotEnabled = "E_NOT_ENABLED", Compile, "use an enabled component, find one, or make one with canvas";
    /// The matte is unstable for `side="behind"` in this span (01 §15).
    MatteUnstable = "E_MATTE_UNSTABLE", Compile, "use side=\"front\" or zone:best for this span";
    /// No font in the stack covers a glyph (01 §14).
    GlyphMissing = "E_GLYPH_MISSING", Compile, "change the text or add a font that covers the character to the template";
    /// A hero reference that is not the locked hero (06 §2).
    HeroMismatch = "E_HERO_MISMATCH", Compile, "reference the locked @asset:hero/… declared in the storyboard header";
    /// A part name not present in the part set manifest.
    PartMissing = "E_PART_MISSING", Compile, "use a part name from the set's parts.kdl";
    /// A pivot or socket not present in the part set manifest.
    PivotMissing = "E_PIVOT_MISSING", Compile, "use a pivot or socket named in the set's parts.kdl";

    // ── warnings ───────────────────────────────────────────────────────────────────────────
    /// A fallback font was used for a run (01 §14).
    WFontFallback = "W_FONT_FALLBACK", Warning, "the glyph rendered from a fallback font; add a covering font to the template to silence this";
    /// A window longer than hold_max with nothing moving (01 §4).
    WDeadHold = "W_DEAD_HOLD", Warning, "add drift, a float, a boil or a reveal in this window";
    /// Two non-raw archetypes back to back (05 §3).
    WBackToBack = "W_STORY_BACK_TO_BACK", Warning, "let one of the two beats stay raw";
    /// A non-raw archetype on a beat with headroom < 0.3.
    WLowHeadroom = "W_STORY_LOW_HEADROOM", Warning, "this beat has little room; consider raw, the index reasons say why";
    /// The same resource used twice in a storyboard.
    WResRepeat = "W_STORY_RES_REPEAT", Warning, "pick a different resource for one of the beats";
    /// A dial value was clamped into range.
    WDialClamped = "W_DIAL_CLAMPED", Warning, "the value was clamped; pick a value inside the dial's range";

    // ── schema files ───────────────────────────────────────────────────────────────────────
    /// style.cue header fails its schema.
    StyleSchema = "E_STYLE_SCHEMA", Schema, "fix the style.cue header field named in the error";
    /// style.cue is not `+++ toml +++ markdown`.
    StyleFrame = "E_STYLE_FRAME", Schema, "style.cue is a TOML header between +++ lines followed by the markdown body";
    /// style.cue body over 250 words.
    StyleBodyLength = "E_STYLE_BODY_LENGTH", Schema, "cut the body to ≤ 250 words; anything measurable belongs in the header";
    /// A measurable value (hex, px, ms, font, curve) in the body.
    StyleBodyMeasurable = "E_STYLE_BODY_MEASURABLE", Schema, "move the value into the header section named in the error";
    /// A palette token referenced in the header but not defined in [palette].
    StyleToken = "E_STYLE_TOKEN", Schema, "define the token in [palette] or use a defined one";
    /// A provider manifest fails its schema.
    ManifestSchema = "E_MANIFEST_SCHEMA", Schema, "fix the provider manifest field named in the error";
    /// models.lock.toml fails its schema.
    LockSchema = "E_LOCK_SCHEMA", Schema, "fix the models.lock.toml entry named in the error";
    /// A taste patch stores an absolute value (04 §6).
    PatchAbsolute = "E_PATCH_ABSOLUTE", Compile, "patches store offsets in frame heights and times as word(n) or beat±ms";
    /// A taste patch target is wrong for its scope.
    PatchTarget = "E_PATCH_TARGET", Compile, "space patches target node ids; template patches target roles or archetypes";

    // ── verbs (05 §6) ──────────────────────────────────────────────────────────────────────
    /// An argument failed its schema.
    Args = "E_ARGS", Verb, "fix the named path; did_you_mean is usually right";
    /// The same invalid call a third time.
    Repeated = "E_REPEATED", Verb, "change approach";
    /// The index layer is not ready.
    IndexPending = "E_INDEX_PENDING", Verb, "work on something else; index.ready will arrive";
    /// A dial outside its range (clamped and applied).
    DialRange = "E_DIAL_RANGE", Verb, "accept or pick another dial";
    /// The verb hit its deadline and rolled back.
    Timeout = "E_TIMEOUT", Verb, "retry once with a smaller scope";
    /// The user aborted.
    Aborted = "E_ABORTED", Verb, "stop; wait for the user";
    /// The target of a verb does not exist.
    NotFound = "E_NOT_FOUND", Verb, "look at the space (look{beats:\"all\"}) and use an existing id";
    /// The storyboard is not approved yet, so the build cannot start.
    StoryboardNotApproved = "E_STORYBOARD_NOT_APPROVED", Verb, "storyboard{status:\"approved\"} (manual mode: ask the user first)";
    /// An archetype the template does not have.
    StoryArchetype = "E_STORY_ARCHETYPE", Verb, "use an archetype from clone's archetype list, or raw";
    /// A storyboard idea empty or longer than 14 words.
    StoryIdea = "E_STORY_IDEA", Verb, "write the idea in 1–14 words: what the viewer sees";
    /// `ask` outside manual mode, or a verb not allowed in this mode.
    Mode = "E_MODE", Verb, "this verb is only valid in manual mode";
    /// The document would not compile after the verb; nothing was applied.
    Compile = "E_COMPILE", Verb, "fix the compile errors listed in check.errors";
    /// A conflicting concurrent change; nothing was applied.
    Conflict = "E_CONFLICT", Verb, "re-read the target and retry";
    /// An action outside the space needs the user.
    Permission = "E_PERMISSION", Verb, "the user must approve this through the gate";
    /// A provider-side failure surfaced to the model.
    Provider = "E_PROVIDER", Verb, "retry later or continue with other work";
    /// An internal invariant broke; the transaction rolled back.
    Internal = "E_INTERNAL", Verb, "nothing was applied; report the call id";

    // ── critic findings (09) ───────────────────────────────────────────────────────────────
    FCollision = "F_COLLISION", Finding, "move the text to a free zone: tune <node> {zone: best}";
    FPlacement = "F_PLACEMENT", Finding, "anchor the text inside a free zone or behind the subject";
    FDead = "F_DEAD", Finding, "add camera drift, a float or a reveal across the window";
    FOffbeat = "F_OFFBEAT", Finding, "retime the hit onto the cited stressed syllable";
    FCaptionGap = "F_CAPTION_GAP", Finding, "re-sync the caption to the word grid";
    FContrast = "F_CONTRAST", Finding, "change tone or zone so contrast reaches 4.5:1 (3:1 for display)";
    FUnseated = "F_UNSEATED", Finding, "give the prop its contact shadow";
    FRepeat = "F_REPEAT", Finding, "use a different resource or declare it as the hero";
    FTransitionRepeat = "F_TRANSITION_REPEAT", Finding, "pick a different motivated transition";
    FBackdropRepeat = "F_BACKDROP_REPEAT", Finding, "change the backdrop of one of the adjacent beats";
    FDrift = "F_DRIFT", Finding, "make the beat's nodes match its storyboard archetype";
    FAudio = "F_AUDIO", Finding, "lower the music or the master so true peak ≤ −1 dBTP and voice leads by ≥ 9 dB";
    FSafe = "F_SAFE", Finding, "move the node out of the platform UI zones";
    /// A visible move on a linear or constant-speed ease (00 invariant 6, re-checked in the IR).
    FSlop = "F_SLOP", Finding, "give the move a library curve or a spring: tune <node> {curve: snap-settle}";
    FWeak = "F_WEAK", Finding, "apply the eyes' fix through tune or place";
    FTasteMissing = "F_TASTE_MISSING", Finding, "re-apply the committed taste patch; never undo it";
    FTasteOrphaned = "F_TASTE_ORPHANED", Finding, "the user must re-attach or drop the orphaned patch";

    // ── run harness (03 §10) ───────────────────────────────────────────────────────────────
    IllegalTransition = "R_ILLEGAL_TRANSITION", Run, "the event is not legal in the current run state";
    ProviderUnavailable = "R_PROVIDER_UNAVAILABLE", Run, "switch the main model or wait";
    RetriesExhausted = "R_RETRIES_EXHAUSTED", Run, "the provider kept failing; resume when it returns";
    AppClosed = "R_APP_CLOSED", Run, "the app closed mid-run; resume to continue";
}

impl fmt::Display for Code {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Error or warning.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum Severity {
    Error,
    Warning,
}

/// One located, typed problem with a fix hint. Verbs return these verbatim (01 §2).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Diagnostic {
    pub code: Code,
    pub severity: Severity,
    /// The node or entity the problem is addressed to (`b07.keyword`, `[materials.riso]`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub at: Option<String>,
    /// The property path inside `at` (`in`, `curve`, `/at/anchor`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub path: Option<String>,
    /// 1-based line in the source text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub line: Option<u32>,
    /// 1-based column in the source text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub col: Option<u32>,
    pub message: String,
    pub hint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[specta(optional)]
    pub did_you_mean: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[specta(optional)]
    pub alternatives: Vec<String>,
}

impl Diagnostic {
    /// A diagnostic with the code's default severity and hint.
    #[must_use]
    pub fn new(code: Code, message: impl Into<String>) -> Self {
        let severity = if code.kind() == CodeKind::Warning { Severity::Warning } else { Severity::Error };
        Self {
            code,
            severity,
            at: None,
            path: None,
            line: None,
            col: None,
            message: message.into(),
            hint: code.hint().to_owned(),
            did_you_mean: None,
            alternatives: Vec::new(),
        }
    }
    #[must_use]
    pub fn at(mut self, at: impl Into<String>) -> Self {
        self.at = Some(at.into());
        self
    }
    #[must_use]
    pub fn path(mut self, path: impl Into<String>) -> Self {
        self.path = Some(path.into());
        self
    }
    #[must_use]
    pub fn pos(mut self, pos: Option<(u32, u32)>) -> Self {
        if let Some((l, c)) = pos {
            self.line = Some(l);
            self.col = Some(c);
        }
        self
    }
    #[must_use]
    pub fn hint(mut self, hint: impl Into<String>) -> Self {
        self.hint = hint.into();
        self
    }
    #[must_use]
    pub fn did_you_mean(mut self, s: Option<String>) -> Self {
        self.did_you_mean = s;
        self
    }
    #[must_use]
    pub fn alternatives(mut self, a: Vec<String>) -> Self {
        self.alternatives = a;
        self
    }
    #[must_use]
    pub fn is_error(&self) -> bool {
        self.severity == Severity::Error
    }
}

impl fmt::Display for Diagnostic {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.code)?;
        match (&self.at, &self.path) {
            (Some(a), Some(p)) => write!(f, "({a}.{p})")?,
            (Some(a), None) => write!(f, "({a})")?,
            (None, Some(p)) => write!(f, "({p})")?,
            (None, None) => {}
        }
        if let (Some(l), Some(c)) = (self.line, self.col) {
            write!(f, " at {l}:{c}")?;
        }
        write!(f, ": {}", self.message)
    }
}

/// The outcome of validating any document: errors make it invalid, warnings ride along.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
pub struct Diagnostics(pub Vec<Diagnostic>);

impl Diagnostics {
    pub fn push(&mut self, d: Diagnostic) {
        self.0.push(d);
    }
    #[must_use]
    pub fn has_errors(&self) -> bool {
        self.0.iter().any(Diagnostic::is_error)
    }
    pub fn errors(&self) -> impl Iterator<Item = &Diagnostic> {
        self.0.iter().filter(|d| d.is_error())
    }
    pub fn warnings(&self) -> impl Iterator<Item = &Diagnostic> {
        self.0.iter().filter(|d| !d.is_error())
    }
    pub fn extend(&mut self, other: Diagnostics) {
        self.0.extend(other.0);
    }
    #[must_use]
    pub fn codes(&self) -> Vec<Code> {
        self.0.iter().map(|d| d.code).collect()
    }
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

/// Closest candidate by edit distance, for `did_you_mean`.
#[must_use]
pub fn closest<'a>(got: &str, candidates: impl IntoIterator<Item = &'a str>) -> Option<String> {
    let mut best: Option<(usize, &str)> = None;
    for c in candidates {
        let d = levenshtein(got, c);
        if best.is_none_or(|(bd, _)| d < bd) {
            best = Some((d, c));
        }
    }
    best.filter(|(d, c)| *d <= (c.len().max(got.len()) / 2).max(2)).map(|(_, c)| c.to_owned())
}

fn levenshtein(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    let mut cur = vec![0; b.len() + 1];
    for (i, ca) in a.iter().enumerate() {
        cur[0] = i + 1;
        for (j, cb) in b.iter().enumerate() {
            let cost = usize::from(ca != cb);
            cur[j + 1] = (prev[j + 1] + 1).min(cur[j] + 1).min(prev[j] + cost);
        }
        std::mem::swap(&mut prev, &mut cur);
    }
    prev[b.len()]
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn catalog_is_unique_and_roundtrips() {
        let mut seen = HashSet::new();
        for c in Code::ALL {
            assert!(seen.insert(c.as_str()), "duplicate {}", c.as_str());
            assert_eq!(Code::from_wire(c.as_str()), Some(*c));
            let prefix = &c.as_str()[..2];
            let expected = match c.kind() {
                CodeKind::Compile | CodeKind::Schema | CodeKind::Verb => "E_",
                CodeKind::Warning => "W_",
                CodeKind::Finding => "F_",
                CodeKind::Run => "R_",
            };
            assert_eq!(prefix, expected, "{c}");
            assert!(!c.hint().is_empty());
        }
    }

    #[test]
    fn did_you_mean() {
        assert_eq!(closest("glid", ["glide", "signature"]), Some("glide".into()));
        assert_eq!(closest("zzzzzz", ["glide"]), None);
    }
}
