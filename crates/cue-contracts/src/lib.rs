//! # cue-contracts
//!
//! Every contract that crosses a crate or process boundary in cue (11 §5, phase P1): the
//! cross-crate traits, the document schemas with real parsers and validators, the 11 verb
//! contracts, the Run FSM, the canonical-log event kinds, the `CueEvent` IPC stream and Tauri
//! commands, and the closed code catalogs. Frozen: a change is an amendment
//! (`contracts/CHANGELOG.md`).
#![deny(clippy::todo, clippy::unimplemented)]
#![cfg_attr(test, allow(clippy::panic, clippy::unwrap_used, clippy::expect_used))]
// `VerbError` is the wire envelope verbs return; boxing it would only add indirection.
#![allow(clippy::result_large_err)]

pub mod cfg;
pub mod codes;
pub mod craft;
pub mod critic;
pub mod doc;
pub mod export;
pub mod ids;
pub mod index;
pub mod ipc;
pub mod kdlx;
pub mod log;
pub mod media;
pub mod reverse;
pub mod run;
pub mod time;
pub mod traits;
pub mod verbs;

/// The contracts version. Bumped by every amendment.
pub const CONTRACTS_VERSION: &str = env!("CARGO_PKG_VERSION");
