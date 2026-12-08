//! # cue-media
//!
//! Media for the engine (01 §10–13): FFmpeg probe, decode, proxies and encode, the Rust audio
//! mixer, and the export renderer that drives `cue-core` frame by frame.
#![deny(clippy::todo, clippy::unimplemented)]
#![cfg_attr(test, allow(clippy::panic, clippy::unwrap_used, clippy::expect_used))]

pub mod adapters;
pub mod audio;
pub mod export;
pub mod ff;
pub mod hwdec;
pub mod sws;
