//! # cue-res
//!
//! The Resource DB (04 §4): curated, generated and imported resources under namespace keys
//! (a template key, `global`, `space:<id>`), each with a one-line description, a thumbnail
//! frame and two embeddings (text from the line, image from the pixels). `find` is the
//! model's only way into resources; documents cite `@res:` refs that the compiler resolves
//! through [`space::SpaceRes`], never through file paths.
//!
//! - [`db`]: SQLite + FTS5 + sqlite-vec, hybrid ranking
//! - [`embed`]: bge-small and SigLIP on ONNX Runtime, models from `models.lock.toml`
//! - [`frames`]: the content-addressed `cue://frame/` store
//! - [`import`]: a template's `resources/` with its `resources.toml` manifest
//! - [`space`]: the compiler's `Resources` for one space's scope
#![deny(clippy::todo, clippy::unimplemented, clippy::unwrap_used, clippy::panic)]
#![cfg_attr(test, allow(clippy::panic, clippy::unwrap_used, clippy::expect_used))]

pub mod db;
pub mod embed;
pub mod frames;
pub mod import;
pub mod media;
pub mod space;

/// Resource errors are the contract's (`cue_contracts::traits::ResourceError`).
pub type ResErr = cue_contracts::traits::ResourceError;

pub use db::ResDb;
pub use embed::Embedder;
pub use frames::FrameStore;
pub use space::SpaceRes;
