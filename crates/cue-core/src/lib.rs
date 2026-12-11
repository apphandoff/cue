//! # cue-core
//!
//! The engine back end (01 §3–15): the motion solver, text shaping with fallback, and the wgpu
//! 2.5D compositor. It knows nothing about models, templates or taste (00 layer rule).
#![deny(clippy::todo, clippy::unimplemented)]
#![cfg_attr(test, allow(clippy::panic, clippy::unwrap_used, clippy::expect_used))]
// `Diagnostic` is the located compile error the engine returns verbatim; boxing adds nothing.
#![allow(clippy::result_large_err)]

pub mod compositor;
pub mod fonts;
pub mod glyphs;
pub mod gpu;
pub mod kit;
pub mod lockup;
pub mod lut;
pub mod matte;
pub mod mesh;
pub mod noise;
pub mod plugin;
pub mod raster;
pub mod solver;
pub mod textblock;
pub mod tiles;
pub mod vram;
