//! # cue-index
//!
//! The video and audio index (02): how a model sees a 60-second video in about 2,000 tokens.
//! Eight stages run in `cue-indexd`, a separate process, each writing its results atomically into
//! the per-media `index.sqlite` (02 §9), so a killed worker resumes from its last finished stage:
//!
//! 1. probe + half-resolution intra proxy + 48 kHz and 16 kHz audio ([`stages::probe`])
//! 2. ASR: Whisper large-v3-turbo on Groq with word timestamps, on the user's key pool
//!    ([`groq`], [`stages::asr`]); on this machine only by opt-in (`CUE_ASR=local`)
//! 3. word times: Groq's own; with the on-device opt-in, wav2vec2 CTC forced alignment
//!    ([`stages::align`])
//! 4. prosody: pitch, energy, flux, voicing, breaths and pauses ([`stages::prosody`])
//! 5. shots + motion: histogram and edge cuts, block-matching flow ([`stages::shots`])
//! 6. person + geometry: faces, pose landmarks and anchors, depth at 2 Hz ([`stages::person`])
//! 7. the eyes layer: the eyes provider, local detectors as the fallback ([`stages::eyes`])
//! 8. beat build: beats, free zones, editability ([`stages::beats`])
//!
//! A stage whose model is not downloaded yet, or whose provider is unreachable, is `deferred`,
//! never failed (02 §2, 00).
//!
//! Nothing heavy runs locally by default: transcription goes to Groq, and the subject matte
//! is computed lazily, per 2 s chunk, only where a beat needs one ([`matte`]).
#![deny(clippy::todo, clippy::unimplemented, clippy::unwrap_used, clippy::panic)]
#![cfg_attr(test, allow(clippy::panic, clippy::unwrap_used, clippy::expect_used))]

pub mod dsp;
pub mod eyes;
pub mod framestore;
pub mod furniture;
pub mod groq;
pub mod job;
pub mod matte;
pub mod models;
pub mod onnx;
pub mod reader;
pub mod source;
pub mod stages;
pub mod store;
pub mod vision;
