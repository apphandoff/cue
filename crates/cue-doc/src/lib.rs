//! # cue-doc
//!
//! The front end of the engine (01 §2): the library, the cut, resolution of a schema-valid
//! `SceneDoc` into the typed IR, compile-time analysis (dead holds, the event bus), the
//! salsa-style incremental compiler, the canonical KDL printer, structural edits, taste-patch
//! re-application and diffs. It knows nothing about models, templates' judgment or taste beyond
//! the typed data it is handed (00 layer rule).
#![deny(clippy::todo, clippy::unimplemented)]
#![cfg_attr(test, allow(clippy::panic, clippy::unwrap_used, clippy::expect_used))]

pub mod analysis;
pub mod compile;
pub mod cut;
pub mod ir;
pub mod kit;
pub mod library;
pub mod patch;
pub mod print;
pub mod resolve;

pub use compile::{Compiled, DocCompiler};
pub use ir::Ir;
pub use library::Library;
pub use resolve::{Ctx, Registry, Resources};
