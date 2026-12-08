//! Identifiers that cross crate and process boundaries.
//!
//! Every identifier is a validated newtype. A value that exists is well formed: parsing is the
//! only constructor, so a `NodeId` can never hold `"b7.Keyword"` (00 invariant 5).

use std::fmt;
use std::str::FromStr;

use schemars::JsonSchema;
use serde::{Deserialize, Deserializer, Serialize};

/// Why an identifier failed to parse.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("invalid {kind} `{got}`: {reason}")]
pub struct IdError {
    pub kind: &'static str,
    pub got: String,
    pub reason: &'static str,
}

fn is_kebab(s: &str) -> bool {
    let mut chars = s.chars();
    match chars.next() {
        Some(c) if c.is_ascii_lowercase() => {}
        _ => return false,
    }
    let mut prev_dash = false;
    for c in chars {
        if c == '-' {
            if prev_dash {
                return false;
            }
            prev_dash = true;
        } else if c.is_ascii_lowercase() || c.is_ascii_digit() {
            prev_dash = false;
        } else {
            return false;
        }
    }
    !prev_dash
}

/// `true` when `s` is a kebab-case identifier (`serif-accent`, `gallery-cone`).
#[must_use]
pub fn is_kebab_ident(s: &str) -> bool {
    is_kebab(s)
}

macro_rules! string_id {
    ($(#[$m:meta])* $name:ident, $kind:literal, $check:expr) => {
        $(#[$m])*
        #[derive(Clone, PartialEq, Eq, Hash, PartialOrd, Ord, JsonSchema, specta::Type)]
        #[serde(transparent)]
        #[specta(transparent)]
        #[derive(Serialize)]
        pub struct $name(String);

        impl $name {
            /// Parse and validate.
            pub fn parse(s: &str) -> Result<Self, IdError> {
                let check: fn(&str) -> Result<(), &'static str> = $check;
                check(s).map_err(|reason| IdError { kind: $kind, got: s.to_owned(), reason })?;
                Ok(Self(s.to_owned()))
            }
            #[must_use]
            pub fn as_str(&self) -> &str {
                &self.0
            }
            /// A compile-time literal known to be valid (library names, defaults). Debug builds
            /// re-check it.
            #[must_use]
            #[allow(dead_code)]
            pub(crate) fn known(s: &'static str) -> Self {
                debug_assert!(Self::parse(s).is_ok(), "invalid literal {s}");
                Self(s.to_owned())
            }
        }
        impl FromStr for $name {
            type Err = IdError;
            fn from_str(s: &str) -> Result<Self, IdError> {
                Self::parse(s)
            }
        }
        impl fmt::Display for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str(&self.0)
            }
        }
        impl fmt::Debug for $name {
            fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                write!(f, "{}({:?})", stringify!($name), self.0)
            }
        }
        impl AsRef<str> for $name {
            fn as_ref(&self) -> &str {
                &self.0
            }
        }
        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
                let s = String::deserialize(d)?;
                Self::parse(&s).map_err(serde::de::Error::custom)
            }
        }
    };
}

fn opaque(s: &str) -> Result<(), &'static str> {
    if s.is_empty() {
        return Err("must not be empty");
    }
    if s.len() > 128 {
        return Err("longer than 128 bytes");
    }
    if !s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | ':')) {
        return Err("only [A-Za-z0-9_.:-] allowed");
    }
    Ok(())
}

fn beat_check(s: &str) -> Result<(), &'static str> {
    let rest = s.strip_prefix('b').ok_or("a beat id starts with `b` (b07)")?;
    let digits = rest.chars().take_while(char::is_ascii_digit).count();
    if digits < 2 {
        return Err("a beat id has at least two digits (b07)");
    }
    let suffix = &rest[digits..];
    if suffix.len() > 2 || !suffix.chars().all(|c| c.is_ascii_lowercase()) {
        return Err("a beat id suffix is at most two lowercase letters (b07a)");
    }
    Ok(())
}

string_id!(
    /// A beat: one thought, the universal key (00 invariant 4). `b07`, `b07a`.
    BeatId, "beat id", beat_check
);

fn node_check(s: &str) -> Result<(), &'static str> {
    let mut parts = s.split('.');
    let beat = parts.next().ok_or("empty node id")?;
    beat_check(beat).map_err(|_| "a node id starts with its beat (b07.keyword)")?;
    let role = parts.next().ok_or("a node id is <beat>.<role>[.<n>] (b07.keyword)")?;
    if !is_kebab(role) {
        return Err("the role of a node id is kebab-case (b07.key-word)");
    }
    if let Some(n) = parts.next()
        && (n.is_empty() || !n.chars().all(|c| c.is_ascii_digit()) || n.starts_with('0'))
    {
        return Err("the index of a node id is a positive integer (b07.card.2)");
    }
    if parts.next().is_some() {
        return Err("a node id has at most three segments: <beat>.<role>[.<n>]");
    }
    Ok(())
}

string_id!(
    /// A stable node id `<beat>.<role>[.<n>]` (00 invariant 5).
    NodeId, "node id", node_check
);

impl NodeId {
    /// The beat this node belongs to.
    #[must_use]
    pub fn beat(&self) -> BeatId {
        let beat = self.0.split('.').next().unwrap_or_default();
        BeatId(beat.to_owned())
    }
    /// The role segment (`keyword` in `b07.keyword.2`).
    #[must_use]
    pub fn role(&self) -> &str {
        self.0.split('.').nth(1).unwrap_or_default()
    }
    /// The optional index segment.
    #[must_use]
    pub fn index(&self) -> Option<u32> {
        self.0.split('.').nth(2).and_then(|n| n.parse().ok())
    }
    /// Re-key a node onto another beat, keeping role and index (taste-patch retargeting, 04 §6).
    #[must_use]
    pub fn with_beat(&self, beat: &BeatId) -> NodeId {
        let tail: Vec<&str> = self.0.split('.').skip(1).collect();
        NodeId(format!("{}.{}", beat.as_str(), tail.join(".")))
    }
}

fn kebab_check(s: &str) -> Result<(), &'static str> {
    if is_kebab(s) { Ok(()) } else { Err("must be kebab-case: [a-z][a-z0-9]*(-[a-z0-9]+)*") }
}

string_id!(
    /// A palette token (`ink`, `accent`, `accent-2`). Hex lives only in `style.cue`.
    Token, "palette token", kebab_check
);
string_id!(
    /// A font role (`serif-accent`, `caption`). Font names live only in `style.cue`.
    Role, "font role", kebab_check
);
string_id!(
    /// A component, effect, archetype, look, material, light preset or curve name.
    Name, "name", kebab_check
);

fn anchor_check(s: &str) -> Result<(), &'static str> {
    // subject.head, subject.hand.l, subject[1].head, frame.center, prop.mug, zone:best, zone:top-right
    if let Some(z) = s.strip_prefix("zone:") {
        return kebab_check(z).map_err(|_| "a zone anchor is zone:<kebab> (zone:best)");
    }
    let mut parts = s.split('.');
    let head = parts.next().ok_or("empty anchor")?;
    let head_ok = match head {
        "subject" | "frame" | "prop" | "graph" => true,
        _ => {
            // subject[1]
            head.strip_prefix("subject[")
                .and_then(|r| r.strip_suffix(']'))
                .is_some_and(|n| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit()))
                // a component-local anchor (`graph.head`, `ink.end`)
                || is_kebab(head)
        }
    };
    if !head_ok {
        return Err("an anchor is subject.<track>, frame.center, prop.<name>, zone:<name> or <layer>.<point>");
    }
    let rest: Vec<&str> = parts.collect();
    if rest.is_empty() {
        return Err("an anchor names a track (subject.chest)");
    }
    for p in rest {
        if !(is_kebab(p) || p.len() == 1 && p.chars().all(|c| c.is_ascii_lowercase())) {
            return Err("anchor segments are kebab-case (subject.hand.l)");
        }
    }
    Ok(())
}

string_id!(
    /// A tracked anchor name from the index (02 §6) or a free zone (`zone:best`).
    Anchor, "anchor", anchor_check
);

fn part_check(s: &str) -> Result<(), &'static str> {
    let mut c = s.chars();
    if !c.next().is_some_and(|c| c.is_ascii_lowercase()) {
        return Err("a part name starts with a lowercase letter");
    }
    if s.len() > 48 || !s.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-') {
        return Err("a part name is [a-z][a-z0-9_-]* (head_base, lid)");
    }
    Ok(())
}

string_id!(
    /// A named piece of a part set (`head_base`, `lid`), 05 §4.
    PartName, "part name", part_check
);

fn point_check(s: &str) -> Result<(), &'static str> {
    let (part, point) = s.split_once('.').ok_or("a pivot or socket is <part>.<point> (lid.hinge)")?;
    part_check(part)?;
    part_check(point)
}

string_id!(
    /// A named pivot or socket in a part set's manifest (`lid.hinge`, `head.eye-socket`).
    PointRef, "pivot/socket ref", point_check
);

fn res_check(s: &str) -> Result<(), &'static str> {
    let body = s.strip_prefix("@res:").ok_or("a resource ref starts with @res: (@res:paintings/wanderer)")?;
    if body.is_empty() {
        return Err("empty resource ref");
    }
    let segs: Vec<&str> = body.split('/').collect();
    if segs.len() > 2 {
        return Err("a resource ref is @res:<kind>/<slug> or @res:<id>");
    }
    for (i, seg) in segs.iter().enumerate() {
        let glob_ok = i == segs.len() - 1 && *seg == "*" && segs.len() == 2;
        if !(glob_ok
            || is_kebab(seg)
            || seg.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') && !seg.is_empty())
        {
            return Err("resource ref segments are [a-z0-9_-]");
        }
    }
    Ok(())
}

string_id!(
    /// A Resource DB reference: `@res:<kind>/<slug>`, `@res:<id>`, or a template glob `@res:<kind>/*`.
    /// The compiler resolves it through the DB, never through file paths (04 §4).
    ResRef, "resource ref", res_check
);

impl ResRef {
    /// `@res:paintings/*` style globs are legal in `style.cue` archetype bindings only.
    #[must_use]
    pub fn is_glob(&self) -> bool {
        self.0.ends_with("/*")
    }
}

fn asset_check(s: &str) -> Result<(), &'static str> {
    let body = s.strip_prefix("@asset:").ok_or("an asset ref starts with @asset: (@asset:hero/scream)")?;
    let (role, slug) = body.split_once('/').ok_or("an asset ref is @asset:<role>/<slug>")?;
    if !matches!(role, "hero" | "motif" | "plate" | "prop" | "archival") {
        return Err("asset role is hero | motif | plate | prop | archival");
    }
    kebab_check(slug)
}

string_id!(
    /// An Asset Registry reference (06 §4).
    AssetRef, "asset ref", asset_check
);

fn media_check(s: &str) -> Result<(), &'static str> {
    if let Some(h) = s.strip_prefix("blob:") {
        if h.len() == 64 && h.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()) {
            return Ok(());
        }
        return Err("a blob media ref is blob:<sha256 lowercase hex>");
    }
    if let Some(n) = s.strip_prefix("media:") {
        if !n.is_empty() && !n.contains("..") && !n.starts_with('/') && !n.contains('\\') {
            return Ok(());
        }
        return Err("a space media ref is media:<relative name> with no `..`");
    }
    Err("a media ref is blob:<sha256> or media:<name>")
}

string_id!(
    /// Media in the content-addressed blob store or the space's `media/` folder.
    MediaRef, "media ref", media_check
);

fn template_check(s: &str) -> Result<(), &'static str> {
    if s == "@raw" {
        return Ok(());
    }
    let body = s.strip_prefix("@template:").ok_or("a template ref is @template:<id>[@<version>] or @raw")?;
    let (id, ver) = match body.split_once('@') {
        Some((i, v)) => (i, Some(v)),
        None => (body, None),
    };
    kebab_check(id)?;
    if let Some(v) = ver
        && (v.is_empty() || !v.chars().all(|c| c.is_ascii_digit()))
    {
        return Err("a template version is an integer (@template:arthur@3)");
    }
    Ok(())
}

string_id!(
    /// `@template:arthur`, `@template:arthur@3` or `@raw`.
    TemplateRef, "template ref", template_check
);

fn frame_uri_check(s: &str) -> Result<(), &'static str> {
    let body = s.strip_prefix("cue://frame/").ok_or("a frame uri is cue://frame/<hash>.<webp|png>")?;
    let (hash, ext) = body.rsplit_once('.').ok_or("a frame uri has an extension")?;
    if !matches!(ext, "webp" | "png") {
        return Err("frame extension is webp or png");
    }
    if hash.len() < 16 || !hash.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("frame hash is ≥16 hex chars");
    }
    Ok(())
}

string_id!(
    /// A frame the model can look at: `cue://frame/<hash>.webp`. Frames never travel inline.
    FrameUri, "frame uri", frame_uri_check
);

fn spill_check(s: &str) -> Result<(), &'static str> {
    let body = s.strip_prefix("cue://space/").ok_or("a spill handle is cue://space/<id>/spill/<sha256>")?;
    let (space, rest) = body.split_once('/').ok_or("missing space segment")?;
    opaque(space)?;
    let sha = rest.strip_prefix("spill/").ok_or("missing spill segment")?;
    if sha.len() != 64 || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err("spill sha is 64 hex chars");
    }
    Ok(())
}

string_id!(
    /// A spilled verb result (03 §12).
    SpillUri, "spill uri", spill_check
);

fn word_check(s: &str) -> Result<(), &'static str> {
    let d = s.strip_prefix('w').ok_or("a word id is w<digits> (w0142)")?;
    if d.len() >= 4 && d.chars().all(|c| c.is_ascii_digit()) { Ok(()) } else { Err("a word id has ≥4 digits") }
}

string_id!(
    /// An index word id. Word ids never change for a media hash (04 §6).
    WordId, "word id", word_check
);

fn prefixed(prefix: &'static str) -> impl Fn(&str) -> Result<(), &'static str> {
    move |s: &str| {
        let rest = s.strip_prefix(prefix).ok_or("missing id prefix")?;
        if rest.is_empty() || !rest.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
            return Err("id body is [A-Za-z0-9_-]+");
        }
        Ok(())
    }
}

fn patch_check(s: &str) -> Result<(), &'static str> {
    prefixed("p")(s)
}
fn commit_check(s: &str) -> Result<(), &'static str> {
    prefixed("c")(s)
}

string_id!(
    /// A taste patch id (`p031`).
    PatchId, "patch id", patch_check
);
string_id!(
    /// A taste commit id (`c007`).
    CommitId, "commit id", commit_check
);

string_id!(
    /// A space (`arthur-ep12-k3f9`).
    SpaceId, "space id", opaque
);
string_id!(
    /// A chat session.
    SessionId, "session id", opaque
);
string_id!(
    /// One run: a user request carried to an outcome (03 §10).
    RunId, "run id", opaque
);
string_id!(
    /// One assistant message.
    MsgId, "message id", opaque
);
string_id!(
    /// One verb call; verbs are idempotent per call id (05 §1).
    CallId, "call id", opaque
);
string_id!(
    /// A persisted approval gate (03 §12).
    GateId, "gate id", opaque
);
string_id!(
    /// A long job (render, index, canvas art).
    JobId, "job id", opaque
);
string_id!(
    /// A provider id from a manifest (`antigravity`).
    ProviderId, "provider id", opaque
);
string_id!(
    /// A history branch or snapshot ref.
    HistoryRef, "history ref", opaque
);

/// A content hash (sha256, lowercase hex).
#[derive(Clone, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, JsonSchema, specta::Type)]
#[serde(transparent)]
#[specta(transparent)]
pub struct ContentHash(String);

impl ContentHash {
    pub fn parse(s: &str) -> Result<Self, IdError> {
        if s.len() == 64 && s.chars().all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c)) {
            Ok(Self(s.to_owned()))
        } else {
            Err(IdError { kind: "content hash", got: s.to_owned(), reason: "sha256 as 64 lowercase hex chars" })
        }
    }
    /// Hash bytes with sha256.
    #[must_use]
    pub fn of(bytes: &[u8]) -> Self {
        use sha2::Digest;
        let d = sha2::Sha256::digest(bytes);
        let mut s = String::with_capacity(64);
        for b in d {
            use fmt::Write;
            let _ = write!(s, "{b:02x}");
        }
        Self(s)
    }
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}
impl fmt::Debug for ContentHash {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "ContentHash({})", &self.0[..12.min(self.0.len())])
    }
}
impl fmt::Display for ContentHash {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}
impl<'de> Deserialize<'de> for ContentHash {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        let s = String::deserialize(d)?;
        Self::parse(&s).map_err(serde::de::Error::custom)
    }
}

/// A monotonic per-space sequence number (the canonical log's own sequence, 03 §14).
/// Exported to TypeScript as `number`: 2^53 events per space is beyond any real session.
#[derive(
    Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize, JsonSchema, specta::Type,
)]
#[serde(transparent)]
#[specta(transparent)]
pub struct Seq(#[specta(type = specta_typescript::Number)] pub u64);

impl Seq {
    pub const ZERO: Seq = Seq(0);
    #[must_use]
    pub fn next(self) -> Seq {
        Seq(self.0 + 1)
    }
}

impl fmt::Display for Seq {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn node_ids() {
        for ok in ["b07.keyword", "b07.card.2", "b07a.cam", "b123.key-word.10"] {
            assert!(NodeId::parse(ok).is_ok(), "{ok}");
        }
        for bad in ["b7.keyword", "b07", "b07.Keyword", "b07.card.0", "b07.card.2.x", "x07.k", "b07.-k", "b07.k--x"] {
            assert!(NodeId::parse(bad).is_err(), "{bad}");
        }
        let n = NodeId::parse("b07.card.2").map_err(|e| e.to_string());
        assert_eq!(n.as_ref().map(|n| n.role()), Ok("card"));
        assert_eq!(n.as_ref().map(|n| n.index()), Ok(Some(2)));
        assert_eq!(n.as_ref().map(|n| n.beat().to_string()), Ok("b07".to_owned()));
    }

    #[test]
    fn refs() {
        assert!(ResRef::parse("@res:paintings/wanderer").is_ok());
        assert!(ResRef::parse("@res:paintings/*").is_ok());
        assert!(ResRef::parse("@res:r_9f2c").is_ok());
        assert!(ResRef::parse("paintings/wanderer").is_err());
        assert!(AssetRef::parse("@asset:hero/scream-painting").is_ok());
        assert!(AssetRef::parse("@asset:villain/x").is_err());
        assert!(TemplateRef::parse("@template:arthur@3").is_ok());
        assert!(TemplateRef::parse("@raw").is_ok());
        assert!(Anchor::parse("subject.hand.l").is_ok());
        assert!(Anchor::parse("subject[1].head").is_ok());
        assert!(Anchor::parse("zone:best").is_ok());
        assert!(Anchor::parse("chest").is_err());
        assert!(MediaRef::parse("media:../etc").is_err());
    }
}
