//! `/reverse` (08), the Toolsmith: give it reference edits or a tutorial and it measures what
//! the editor does (cuts, palette, grade, type and its motion curves, where things sit),
//! forges what the style needs and the library lacks (`@plugin:` WGSL shaders, effects,
//! fitted curves, craft resources), proves each artifact in real pixels on the reference, and
//! synthesises a `style.cue` whose header is measured and whose body is judged. Every step is
//! a sequenced [`cue_contracts::reverse::ReverseEnvelope`] in an append-only journal, so a
//! multi-hour run resumes after a crash and the interface can follow it live.
//!
//! The model never touches pixels or the engine: it reaches cue only through the Toolsmith
//! tools ([`run::tool_defs`]), and /reverse never patches the engine. A look that only a hack
//! can reproduce becomes an entry in `missing-capabilities.md` ([`gaps`]).
//!
//! Layer: harness. It calls down into `cue-harness` (smoke renders, craft runner), the index
//! and the engine; the agents layer drives it with a model ([`run::Brain`]).
#![deny(clippy::todo, clippy::unimplemented)]

pub mod forge;
pub mod gaps;
pub mod journal;
pub mod measure;
pub mod run;
pub mod style;

pub use forge::{Forge, ForgePaths};
pub use journal::Journal;
pub use run::{Brain, Step, View, run, tool_defs};

/// Why a run stopped.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum ReverseError {
    /// A request, spec or artifact the run cannot use.
    #[error("{0}")]
    Spec(String),
    /// Reading or writing the run's files.
    #[error("{0}")]
    Io(String),
    /// Decoding a reference or opening its index.
    #[error("{0}")]
    Media(String),
}
