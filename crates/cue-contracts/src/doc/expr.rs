//! The component expression language (05 §4): arithmetic, `beat` (the beat's duration),
//! `slot.*`, `dial.*`, `len(slot.*)`, the repeat index `i`, and numbers with units.
//! No loops, no conditionals.

use std::fmt;

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

/// A unit on a numeric literal.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum ExprUnit {
    Ms,
    S,
    F,
}

/// A parsed expression.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema, specta::Type)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Expr {
    Num {
        value: f64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[specta(optional)]
        unit: Option<ExprUnit>,
    },
    /// The beat's duration.
    Beat,
    /// The repeat index inside `repeat` (0-based).
    Index,
    Slot {
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[specta(optional)]
        at: Option<Box<Expr>>,
    },
    Dial {
        name: String,
    },
    Len {
        slot: String,
    },
    Neg {
        e: Box<Expr>,
    },
    Add {
        a: Box<Expr>,
        b: Box<Expr>,
    },
    Sub {
        a: Box<Expr>,
        b: Box<Expr>,
    },
    Mul {
        a: Box<Expr>,
        b: Box<Expr>,
    },
    Div {
        a: Box<Expr>,
        b: Box<Expr>,
    },
}

/// Why an expression failed.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("expression `{src}` at {pos}: {reason}")]
pub struct ExprError {
    pub src: String,
    pub pos: usize,
    pub reason: String,
}

/// `true` when a string value is an expression rather than a literal (it mentions a symbol).
#[must_use]
pub fn looks_like_expr(s: &str) -> bool {
    let t = s.trim_start_matches(['-', '(', ' ']);
    t.starts_with("slot.")
        || t.starts_with("dial.")
        || t.starts_with("len(")
        || t == "beat"
        || t.starts_with("beat*")
        || t.starts_with("beat/")
        || t.starts_with("beat+")
        || t.starts_with("beat-")
        || t.starts_with("beat ")
        || s.contains("dial.")
        || s.contains("slot.")
}

struct P<'a> {
    s: &'a str,
    b: &'a [u8],
    i: usize,
}

impl P<'_> {
    fn err<T>(&self, reason: impl Into<String>) -> Result<T, ExprError> {
        Err(ExprError { src: self.s.to_owned(), pos: self.i, reason: reason.into() })
    }
    fn ws(&mut self) {
        while self.i < self.b.len() && self.b[self.i] == b' ' {
            self.i += 1;
        }
    }
    fn peek(&mut self) -> Option<u8> {
        self.ws();
        self.b.get(self.i).copied()
    }
    fn eat(&mut self, c: u8) -> bool {
        if self.peek() == Some(c) {
            self.i += 1;
            true
        } else {
            false
        }
    }
    fn ident(&mut self) -> String {
        self.ws();
        let st = self.i;
        while self.i < self.b.len() && (self.b[self.i].is_ascii_alphanumeric() || matches!(self.b[self.i], b'-' | b'_'))
        {
            // a `-` is part of a kebab name only when followed by a letter (`per-item`), never `dial.a-1`
            if self.b[self.i] == b'-' && !self.b.get(self.i + 1).is_some_and(u8::is_ascii_lowercase) {
                break;
            }
            self.i += 1;
        }
        self.s[st..self.i].to_owned()
    }
    fn expr(&mut self) -> Result<Expr, ExprError> {
        let mut l = self.term()?;
        loop {
            if self.eat(b'+') {
                let r = self.term()?;
                l = Expr::Add { a: Box::new(l), b: Box::new(r) };
            } else if self.eat(b'-') {
                let r = self.term()?;
                l = Expr::Sub { a: Box::new(l), b: Box::new(r) };
            } else {
                return Ok(l);
            }
        }
    }
    fn term(&mut self) -> Result<Expr, ExprError> {
        let mut l = self.unary()?;
        loop {
            if self.eat(b'*') {
                let r = self.unary()?;
                l = Expr::Mul { a: Box::new(l), b: Box::new(r) };
            } else if self.eat(b'/') {
                let r = self.unary()?;
                l = Expr::Div { a: Box::new(l), b: Box::new(r) };
            } else {
                return Ok(l);
            }
        }
    }
    fn unary(&mut self) -> Result<Expr, ExprError> {
        if self.eat(b'-') {
            let e = self.unary()?;
            return Ok(Expr::Neg { e: Box::new(e) });
        }
        self.atom()
    }
    fn atom(&mut self) -> Result<Expr, ExprError> {
        match self.peek() {
            Some(b'(') => {
                self.i += 1;
                let e = self.expr()?;
                if !self.eat(b')') {
                    return self.err("missing `)`");
                }
                Ok(e)
            }
            Some(c) if c.is_ascii_digit() || c == b'.' => {
                let st = self.i;
                while self.i < self.b.len() && (self.b[self.i].is_ascii_digit() || self.b[self.i] == b'.') {
                    self.i += 1;
                }
                let value: f64 = match self.s[st..self.i].parse() {
                    Ok(v) => v,
                    Err(_) => return self.err("bad number"),
                };
                let rest = &self.s[self.i..];
                let unit = if rest.starts_with("ms") {
                    self.i += 2;
                    Some(ExprUnit::Ms)
                } else if rest.starts_with('s') && !rest[1..].starts_with(|c: char| c.is_ascii_alphabetic()) {
                    self.i += 1;
                    Some(ExprUnit::S)
                } else if rest.starts_with('f') && !rest[1..].starts_with(|c: char| c.is_ascii_alphabetic()) {
                    self.i += 1;
                    Some(ExprUnit::F)
                } else {
                    None
                };
                Ok(Expr::Num { value, unit })
            }
            Some(c) if c.is_ascii_alphabetic() => {
                let id = self.ident();
                match id.as_str() {
                    "beat" => Ok(Expr::Beat),
                    "i" => Ok(Expr::Index),
                    "len" => {
                        if !self.eat(b'(') {
                            return self.err("len takes (slot.<name>)");
                        }
                        let s = self.ident();
                        if s != "slot" || !self.eat(b'.') {
                            return self.err("len takes a slot: len(slot.items)");
                        }
                        let name = self.ident();
                        if name.is_empty() || !self.eat(b')') {
                            return self.err("len(slot.<name>)");
                        }
                        Ok(Expr::Len { slot: name })
                    }
                    "slot" | "dial" => {
                        if !self.eat(b'.') {
                            return self.err(format!("`{id}` is followed by .<name>"));
                        }
                        let name = self.ident();
                        if name.is_empty() {
                            return self.err(format!("`{id}.` needs a name"));
                        }
                        if id == "dial" {
                            return Ok(Expr::Dial { name });
                        }
                        let at = if self.eat(b'[') {
                            let e = self.expr()?;
                            if !self.eat(b']') {
                                return self.err("missing `]`");
                            }
                            Some(Box::new(e))
                        } else {
                            None
                        };
                        Ok(Expr::Slot { name, at })
                    }
                    other => self.err(format!("unknown symbol `{other}`; use beat, i, slot.*, dial.*, len(slot.*)")),
                }
            }
            Some(c) => self.err(format!("unexpected `{}`", c as char)),
            None => self.err("unexpected end"),
        }
    }
}

impl Expr {
    /// Parse a whole expression.
    pub fn parse(s: &str) -> Result<Expr, ExprError> {
        let mut p = P { s, b: s.as_bytes(), i: 0 };
        let e = p.expr()?;
        p.ws();
        if p.i != p.b.len() {
            return p.err("trailing input");
        }
        Ok(e)
    }

    /// Every slot and dial the expression names.
    pub fn symbols(&self, slots: &mut Vec<String>, dials: &mut Vec<String>) {
        match self {
            Expr::Num { .. } | Expr::Beat | Expr::Index => {}
            Expr::Slot { name, at } => {
                slots.push(name.clone());
                if let Some(a) = at {
                    a.symbols(slots, dials);
                }
            }
            Expr::Len { slot } => slots.push(slot.clone()),
            Expr::Dial { name } => dials.push(name.clone()),
            Expr::Neg { e } => e.symbols(slots, dials),
            Expr::Add { a, b } | Expr::Sub { a, b } | Expr::Mul { a, b } | Expr::Div { a, b } => {
                a.symbols(slots, dials);
                b.symbols(slots, dials);
            }
        }
    }

    /// Evaluate numerically against an environment (component instantiation, cue-doc).
    pub fn eval(&self, env: &dyn ExprEnv) -> Result<f64, String> {
        Ok(match self {
            Expr::Num { value, unit } => match unit {
                None => *value,
                Some(ExprUnit::S) => *value,
                Some(ExprUnit::Ms) => *value / 1000.0,
                Some(ExprUnit::F) => *value / env.fps(),
            },
            Expr::Beat => env.beat_secs(),
            Expr::Index => env.index().ok_or("`i` outside repeat")? as f64,
            Expr::Dial { name } => env.dial(name).ok_or_else(|| format!("dial `{name}` has no numeric value"))?,
            Expr::Len { slot } => env.slot_len(slot).ok_or_else(|| format!("slot `{slot}` is not a list"))? as f64,
            Expr::Slot { name, .. } => env.slot_num(name).ok_or_else(|| format!("slot `{name}` is not numeric"))?,
            Expr::Neg { e } => -e.eval(env)?,
            Expr::Add { a, b } => a.eval(env)? + b.eval(env)?,
            Expr::Sub { a, b } => a.eval(env)? - b.eval(env)?,
            Expr::Mul { a, b } => a.eval(env)? * b.eval(env)?,
            Expr::Div { a, b } => {
                let d = b.eval(env)?;
                if d == 0.0 {
                    return Err("division by zero".into());
                }
                a.eval(env)? / d
            }
        })
    }
}

/// What an expression can read when evaluated.
pub trait ExprEnv {
    fn fps(&self) -> f64;
    fn beat_secs(&self) -> f64;
    fn index(&self) -> Option<u32>;
    fn dial(&self, name: &str) -> Option<f64>;
    fn slot_len(&self, name: &str) -> Option<usize>;
    fn slot_num(&self, name: &str) -> Option<f64>;
}

impl fmt::Display for Expr {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Expr::Num { value, unit } => {
                write!(f, "{value}")?;
                match unit {
                    Some(ExprUnit::Ms) => f.write_str("ms"),
                    Some(ExprUnit::S) => f.write_str("s"),
                    Some(ExprUnit::F) => f.write_str("f"),
                    None => Ok(()),
                }
            }
            Expr::Beat => f.write_str("beat"),
            Expr::Index => f.write_str("i"),
            Expr::Slot { name, at: Some(a) } => write!(f, "slot.{name}[{a}]"),
            Expr::Slot { name, at: None } => write!(f, "slot.{name}"),
            Expr::Dial { name } => write!(f, "dial.{name}"),
            Expr::Len { slot } => write!(f, "len(slot.{slot})"),
            Expr::Neg { e } => write!(f, "-({e})"),
            Expr::Add { a, b } => write!(f, "({a} + {b})"),
            Expr::Sub { a, b } => write!(f, "({a} - {b})"),
            Expr::Mul { a, b } => write!(f, "({a} * {b})"),
            Expr::Div { a, b } => write!(f, "({a} / {b})"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Env;
    impl ExprEnv for Env {
        fn fps(&self) -> f64 {
            30.0
        }
        fn beat_secs(&self) -> f64 {
            2.0
        }
        fn index(&self) -> Option<u32> {
            Some(1)
        }
        fn dial(&self, n: &str) -> Option<f64> {
            (n == "speed").then_some(0.5)
        }
        fn slot_len(&self, _: &str) -> Option<usize> {
            Some(3)
        }
        fn slot_num(&self, _: &str) -> Option<f64> {
            None
        }
    }

    #[test]
    fn parses_and_evaluates() {
        let e = Expr::parse("beat*0.7/dial.speed").map_err(|e| e.to_string());
        assert_eq!(e.as_ref().map(|e| e.eval(&Env)), Ok(Ok(2.8)));
        assert_eq!(Expr::parse("-dial.speed").map(|e| e.eval(&Env)), Ok(Ok(-0.5)));
        assert_eq!(Expr::parse("len(slot.items)").map(|e| e.eval(&Env)), Ok(Ok(3.0)));
        let v = Expr::parse("6f + 100ms").map(|e| e.eval(&Env));
        assert!(matches!(v, Ok(Ok(x)) if (x - 0.3).abs() < 1e-12), "{v:?}");
        assert!(Expr::parse("slot.items[i]").is_ok());
        assert!(Expr::parse("loop(3)").is_err());
        assert!(Expr::parse("beat *").is_err());
        assert!(Expr::parse("dial.per-item").is_ok());
    }
}
