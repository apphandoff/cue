//! A strict reader over `kdl` nodes: typed getters that report located diagnostics, unknown
//! property detection, and the document-wide slop scans (hex, font names, raw coordinates).

use kdl::{KdlDocument, KdlEntry, KdlNode, KdlValue};

use crate::codes::{Code, Diagnostic, Diagnostics, closest};
use crate::doc::expr::{Expr, looks_like_expr};
use crate::time::Fps;

/// Slots and dials in scope while reading a component's layers.
#[derive(Debug, Clone, Default)]
pub struct Symbols {
    pub slots: Vec<String>,
    pub dials: Vec<String>,
}

/// Parse context: the source text (for line/column) and the diagnostics sink.
#[derive(Debug)]
pub struct Cx<'s> {
    pub src: &'s str,
    pub diags: Diagnostics,
    /// Inside a canvas-authored component: raw coordinates and absolute times are legal.
    pub canvas: bool,
    /// Inside a component: string values may be expressions over these slots and dials.
    pub symbols: Option<Symbols>,
    /// The document's frame rate (for frame-counted rules such as the linear opacity ramp).
    pub fps: Fps,
}

impl<'s> Cx<'s> {
    #[must_use]
    pub fn new(src: &'s str) -> Self {
        Self { src, diags: Diagnostics::default(), canvas: false, symbols: None, fps: Fps::F30 }
    }

    /// 1-based (line, column) of a byte offset.
    #[must_use]
    pub fn line_col(&self, offset: usize) -> (u32, u32) {
        let off = offset.min(self.src.len());
        let before = &self.src.as_bytes()[..off];
        let line = before.iter().filter(|&&b| b == b'\n').count() + 1;
        let col = match before.iter().rposition(|&b| b == b'\n') {
            Some(p) => off - p,
            None => off + 1,
        };
        (line as u32, col as u32)
    }

    #[must_use]
    pub fn node_pos(&self, n: &KdlNode) -> (u32, u32) {
        self.line_col(n.span().offset())
    }

    #[must_use]
    pub fn entry_pos(&self, e: &KdlEntry) -> (u32, u32) {
        self.line_col(e.span().offset())
    }

    pub fn emit(&mut self, d: Diagnostic) {
        self.diags.push(d);
    }

    /// Parse KDL v2 text, reporting syntax errors as `E_PARSE`.
    pub fn parse_doc(&mut self) -> Option<KdlDocument> {
        match KdlDocument::parse_v2(self.src) {
            Ok(d) => Some(d),
            Err(e) => {
                if e.diagnostics.is_empty() {
                    self.emit(Diagnostic::new(Code::Parse, "the document is not valid KDL v2"));
                }
                for d in &e.diagnostics {
                    let pos = self.line_col(d.span.offset());
                    let msg = d.message.clone().unwrap_or_else(|| "syntax error".into());
                    let mut diag = Diagnostic::new(Code::Parse, msg).pos(Some(pos));
                    if let Some(h) = &d.help {
                        diag = diag.hint(h.clone());
                    }
                    self.emit(diag);
                }
                None
            }
        }
    }
}

/// The value of a KDL entry as a display string, for messages.
#[must_use]
pub fn show(v: &KdlValue) -> String {
    match v {
        KdlValue::String(s) => format!("{s:?}"),
        KdlValue::Integer(i) => i.to_string(),
        KdlValue::Float(f) => f.to_string(),
        KdlValue::Bool(b) => b.to_string(),
        KdlValue::Null => "#null".into(),
    }
}

/// A node being read. Records which properties were consumed so leftovers can be reported.
#[derive(Debug)]
pub struct NodeReader<'n> {
    pub node: &'n KdlNode,
    pub at: String,
    used: Vec<String>,
    bound: Vec<String>,
    args_used: usize,
}

impl<'n> NodeReader<'n> {
    #[must_use]
    pub fn new(node: &'n KdlNode, at: impl Into<String>) -> Self {
        Self { node, at: at.into(), used: Vec::new(), bound: Vec::new(), args_used: 0 }
    }

    #[must_use]
    pub fn name(&self) -> &str {
        self.node.name().value()
    }

    fn prop_entry(&self, key: &str) -> Option<&'n KdlEntry> {
        // KDL v2: the last property with a key wins; read it the same way.
        self.node.entries().iter().rev().find(|e| e.name().is_some_and(|n| n.value() == key))
    }

    /// Positional arguments.
    #[must_use]
    pub fn args(&self) -> Vec<&'n KdlEntry> {
        self.node.entries().iter().filter(|e| e.name().is_none()).collect()
    }

    /// Mark the first `n` positional args as consumed.
    pub fn use_args(&mut self, n: usize) {
        self.args_used = self.args_used.max(n);
    }

    #[must_use]
    pub fn has(&self, key: &str) -> bool {
        self.prop_entry(key).is_some()
    }

    /// Raw value of a property, marking it used.
    pub fn raw(&mut self, key: &str) -> Option<&'n KdlValue> {
        let e = self.prop_entry(key)?;
        self.used.push(key.to_owned());
        Some(e.value())
    }

    /// Read a property, resolving component expressions. Returns `None` (after validating the
    /// expression) when the value is bound to a slot or dial rather than a literal.
    pub fn take(&mut self, cx: &mut Cx<'_>, key: &str) -> Option<&'n KdlValue> {
        let v = self.raw(key)?;
        let KdlValue::String(s) = v else {
            return Some(v);
        };
        let Some(syms) = cx.symbols.clone() else {
            return Some(v);
        };
        if !looks_like_expr(s) {
            return Some(v);
        }
        self.bound.push(key.to_owned());
        let pos = self.pos_of(cx, key);
        match Expr::parse(s) {
            Ok(e) => {
                let (mut sl, mut di) = (Vec::new(), Vec::new());
                e.symbols(&mut sl, &mut di);
                for n in sl {
                    if !syms.slots.contains(&n) {
                        cx.emit(
                            Diagnostic::new(Code::SlotUnknown, format!("slot `{n}` is not declared"))
                                .at(self.at.clone())
                                .path(key)
                                .pos(Some(pos))
                                .did_you_mean(closest(&n, syms.slots.iter().map(String::as_str))),
                        );
                    }
                }
                for n in di {
                    if !syms.dials.contains(&n) {
                        cx.emit(
                            Diagnostic::new(Code::DialUnknown, format!("dial `{n}` is not declared"))
                                .at(self.at.clone())
                                .path(key)
                                .pos(Some(pos))
                                .did_you_mean(closest(&n, syms.dials.iter().map(String::as_str))),
                        );
                    }
                }
            }
            Err(e) => cx.emit(Diagnostic::new(Code::Expr, e.to_string()).at(self.at.clone()).path(key).pos(Some(pos))),
        }
        None
    }

    /// `true` when the property was read as a slot/dial expression.
    #[must_use]
    pub fn is_bound(&self, key: &str) -> bool {
        self.bound.iter().any(|b| b == key)
    }

    fn pos_of(&self, cx: &Cx<'_>, key: &str) -> (u32, u32) {
        match self.prop_entry(key) {
            Some(e) => cx.entry_pos(e),
            None => cx.node_pos(self.node),
        }
    }

    fn bad(&self, cx: &mut Cx<'_>, key: &str, msg: String) {
        let pos = self.pos_of(cx, key);
        cx.emit(Diagnostic::new(Code::BadValue, msg).at(self.at.clone()).path(key).pos(Some(pos)));
    }

    /// A string property.
    pub fn str(&mut self, cx: &mut Cx<'_>, key: &str) -> Option<String> {
        match self.take(cx, key)? {
            KdlValue::String(s) => Some(s.clone()),
            other => {
                self.bad(cx, key, format!("`{key}` is a string, got {}", show(other)));
                None
            }
        }
    }

    /// A required string property: `E_MISSING_FIELD` when absent.
    pub fn req_str(&mut self, cx: &mut Cx<'_>, key: &str, code_if_missing: Code) -> Option<String> {
        if !self.has(key) {
            self.missing(cx, key, code_if_missing);
            return None;
        }
        self.str(cx, key)
    }

    pub fn missing(&self, cx: &mut Cx<'_>, key: &str, code: Code) {
        let pos = cx.node_pos(self.node);
        let msg = format!("`{}` needs `{key}`", self.name());
        cx.emit(Diagnostic::new(code, msg).at(self.at.clone()).path(key).pos(Some(pos)));
    }

    /// A numeric property (integers widen to f64).
    pub fn num(&mut self, cx: &mut Cx<'_>, key: &str) -> Option<f64> {
        match self.take(cx, key)? {
            KdlValue::Integer(i) => Some(*i as f64),
            KdlValue::Float(f) if f.is_finite() => Some(*f),
            other => {
                self.bad(cx, key, format!("`{key}` is a number, got {}", show(other)));
                None
            }
        }
    }

    /// A numeric property inside an inclusive range.
    pub fn num_in(&mut self, cx: &mut Cx<'_>, key: &str, lo: f64, hi: f64) -> Option<f64> {
        let v = self.num(cx, key)?;
        if v < lo || v > hi {
            self.bad(cx, key, format!("`{key}` is in {lo}..={hi}, got {v}"));
            return None;
        }
        Some(v)
    }

    pub fn int(&mut self, cx: &mut Cx<'_>, key: &str) -> Option<i64> {
        match self.take(cx, key)? {
            KdlValue::Integer(i) => i64::try_from(*i).ok(),
            other => {
                self.bad(cx, key, format!("`{key}` is an integer, got {}", show(other)));
                None
            }
        }
    }

    pub fn bool(&mut self, cx: &mut Cx<'_>, key: &str) -> Option<bool> {
        match self.take(cx, key)? {
            KdlValue::Bool(b) => Some(*b),
            other => {
                self.bad(cx, key, format!("`{key}` is #true or #false, got {}", show(other)));
                None
            }
        }
    }

    /// A string property parsed by `f`, with `code` on failure.
    pub fn parsed<T, E: std::fmt::Display>(
        &mut self,
        cx: &mut Cx<'_>,
        key: &str,
        code: Code,
        f: impl FnOnce(&str) -> Result<T, E>,
    ) -> Option<T> {
        let s = self.str(cx, key)?;
        match f(&s) {
            Ok(v) => Some(v),
            Err(e) => {
                let pos = self.pos_of(cx, key);
                cx.emit(Diagnostic::new(code, e.to_string()).at(self.at.clone()).path(key).pos(Some(pos)));
                None
            }
        }
    }

    /// A property from a closed set of strings.
    pub fn one_of<T: Copy>(&mut self, cx: &mut Cx<'_>, key: &str, set: &[(&str, T)]) -> Option<T> {
        let s = self.str(cx, key)?;
        if let Some((_, v)) = set.iter().find(|(k, _)| *k == s) {
            return Some(*v);
        }
        let names: Vec<&str> = set.iter().map(|(k, _)| *k).collect();
        let pos = self.pos_of(cx, key);
        cx.emit(
            Diagnostic::new(Code::BadValue, format!("`{key}` is one of {}, got {s:?}", names.join(" | ")))
                .at(self.at.clone())
                .path(key)
                .pos(Some(pos))
                .did_you_mean(closest(&s, names.iter().copied()))
                .alternatives(names.iter().map(|s| (*s).to_owned()).collect()),
        );
        None
    }

    /// The first positional argument as a string (node ids, names).
    pub fn arg_str(&mut self, cx: &mut Cx<'_>, what: &str) -> Option<String> {
        let args = self.args();
        self.use_args(1);
        match args.first().map(|e| e.value()) {
            Some(KdlValue::String(s)) => Some(s.clone()),
            Some(other) => {
                let pos = cx.node_pos(self.node);
                cx.emit(
                    Diagnostic::new(
                        Code::BadValue,
                        format!("`{}` takes its {what} as a string, got {}", self.name(), show(other)),
                    )
                    .at(self.at.clone())
                    .pos(Some(pos)),
                );
                None
            }
            None => {
                let pos = cx.node_pos(self.node);
                cx.emit(
                    Diagnostic::new(
                        Code::MissingField,
                        format!("`{}` needs its {what} as the first argument", self.name()),
                    )
                    .at(self.at.clone())
                    .pos(Some(pos)),
                );
                None
            }
        }
    }

    /// All positional string args (for list-like nodes: `anchors "zone" "frame.center"`).
    pub fn arg_strs(&mut self, cx: &mut Cx<'_>) -> Vec<String> {
        let args = self.args();
        self.use_args(args.len());
        let mut out = Vec::new();
        for e in args {
            match e.value() {
                KdlValue::String(s) => out.push(s.clone()),
                other => {
                    let pos = cx.entry_pos(e);
                    cx.emit(
                        Diagnostic::new(
                            Code::BadValue,
                            format!("`{}` arguments are strings, got {}", self.name(), show(other)),
                        )
                        .at(self.at.clone())
                        .pos(Some(pos)),
                    );
                }
            }
        }
        out
    }

    /// Report every property and argument that was not consumed. `allowed` feeds did_you_mean.
    pub fn finish(&self, cx: &mut Cx<'_>, allowed: &[&str]) {
        let mut arg_i = 0usize;
        for e in self.node.entries() {
            match e.name() {
                Some(n) => {
                    let k = n.value();
                    if !self.used.iter().any(|u| u == k) {
                        let pos = cx.entry_pos(e);
                        let code = classify_unknown(k, cx.canvas);
                        let msg = match code {
                            Code::SlopRawCoord => format!("`{k}` is a raw coordinate"),
                            Code::SlopFontName => format!("`{k}` names a font"),
                            _ => format!("`{}` has no property `{k}`", self.name()),
                        };
                        cx.emit(Diagnostic::new(code, msg).at(self.at.clone()).path(k).pos(Some(pos)).did_you_mean(
                            if code == Code::UnknownAttr { closest(k, allowed.iter().copied()) } else { None },
                        ));
                    }
                }
                None => {
                    if arg_i >= self.args_used {
                        let pos = cx.entry_pos(e);
                        cx.emit(
                            Diagnostic::new(
                                Code::UnknownAttr,
                                format!("`{}` takes no extra argument {}", self.name(), show(e.value())),
                            )
                            .at(self.at.clone())
                            .pos(Some(pos)),
                        );
                    }
                    arg_i += 1;
                }
            }
        }
    }
}

/// Raw coordinate property names, rejected outside canvas (00 invariant 7).
pub const COORD_KEYS: &[&str] = &[
    "x",
    "y",
    "z-abs",
    "pos",
    "position",
    "left",
    "top",
    "right",
    "bottom",
    "translate",
    "coords",
    "points",
    "xy",
    "px",
    "offset-x",
    "offset-y",
];
/// Font-naming property names, rejected outside style.cue.
pub const FONT_KEYS: &[&str] = &["font", "family", "font-family", "typeface", "font-name"];

fn classify_unknown(key: &str, canvas: bool) -> Code {
    if FONT_KEYS.contains(&key) {
        Code::SlopFontName
    } else if COORD_KEYS.contains(&key) && !canvas {
        Code::SlopRawCoord
    } else {
        Code::UnknownAttr
    }
}

/// `true` when a string looks like a colour literal: `#rgb`, `#rrggbb`, `#rrggbbaa`, `rgb(…)`, `hsl(…)`.
#[must_use]
pub fn is_colour_literal(s: &str) -> bool {
    let t = s.trim();
    if let Some(h) = t.strip_prefix('#') {
        return matches!(h.len(), 3 | 4 | 6 | 8) && h.chars().all(|c| c.is_ascii_hexdigit());
    }
    let l = t.to_ascii_lowercase();
    ["rgb(", "rgba(", "hsl(", "hsla(", "oklch(", "oklab(", "0x"].iter().any(|p| l.starts_with(p))
}

/// Scan every string value in a document for colour literals (`E_SLOP_HEX`).
pub fn scan_hex(cx: &mut Cx<'_>, doc: &KdlDocument) {
    for n in doc.nodes() {
        for e in n.entries() {
            if let KdlValue::String(s) = e.value()
                && is_colour_literal(s)
            {
                let pos = cx.entry_pos(e);
                let path = e.name().map(|k| k.value().to_owned());
                let mut d =
                    Diagnostic::new(Code::SlopHex, format!("colour literal {s:?} outside style.cue")).pos(Some(pos));
                if let Some(p) = path {
                    d = d.path(p);
                }
                cx.emit(d);
            }
        }
        if let Some(c) = n.children() {
            scan_hex(cx, c);
        }
    }
}

/// Children of a node, or an empty slice.
#[must_use]
pub fn children(n: &KdlNode) -> &[KdlNode] {
    n.children().map(KdlDocument::nodes).unwrap_or(&[])
}

/// Report a child node that is not allowed here.
pub fn unknown_child(cx: &mut Cx<'_>, at: &str, n: &KdlNode, allowed: &[&str]) {
    let name = n.name().value();
    let pos = cx.node_pos(n);
    cx.emit(
        Diagnostic::new(Code::UnknownNode, format!("`{name}` is not allowed here"))
            .at(at.to_owned())
            .pos(Some(pos))
            .did_you_mean(closest(name, allowed.iter().copied()))
            .alternatives(allowed.iter().map(|s| (*s).to_owned()).collect()),
    );
}
