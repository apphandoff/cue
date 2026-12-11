//! # cue-harness
//!
//! The world the model acts in (04, 05): a **space** is a folder (`space.toml`, the pinned
//! `style.cue`, `scene.kdl`, `storyboard.kdl`, `taste/`, `media/`, `.cue/`), and the eleven
//! verbs are edits to its one document. Every verb is atomic, recorded per `call_id`, and
//! returns the one envelope with something cheap to check.
//!
//! - [`spacedb`]: `.cue/space.sqlite`: canonical log, runs, gates, verb transactions, lineage
//! - [`space`]: the folder, its files, atomic writes, history snapshots
//! - [`templates`]: template folders, `style.cue` validation, enabled components
//! - [`storyboard`]: the storyboard printer and the `storyboard` verb's rules
//! - [`verbs`]: the verb implementations behind the MCP surface
#![deny(clippy::todo, clippy::unimplemented, clippy::unwrap_used, clippy::panic)]
#![cfg_attr(test, allow(clippy::panic, clippy::unwrap_used, clippy::expect_used))]

pub mod space;
pub mod spacedb;
pub mod build;
pub mod storyboard;
pub mod taste;
pub mod templates;
pub mod verbs;

/// Harness failures (mapped onto verb error codes at the envelope).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum HarnessError {
    #[error("storage: {0}")]
    Storage(String),
    #[error("not found: {0}")]
    NotFound(String),
    #[error("conflict: {0}")]
    Conflict(String),
    #[error("arguments: {0}")]
    Args(String),
    #[error("template: {0}")]
    Template(String),
}
pub mod canvas;
pub mod edit;
pub mod label;
pub mod craft;
pub mod critic;
pub mod smoke;
