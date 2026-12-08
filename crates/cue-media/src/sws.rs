//! A swscale context that may move between threads. `ffmpeg-next` leaves its scaling context
//! `!Send` because it wraps a raw `*mut SwsContext`; libswscale keeps no thread-local or global
//! state in a context, so moving one to another thread is sound as long as it is never used
//! from two threads at once, which `&mut self` on `run` already guarantees (the type stays
//! `!Sync`). The frozen `MediaDecoder` / `MediaEncoder` traits are `Send`, and their decoders
//! and encoders own scalers: this is the only reason for the wrapper.
#![allow(unsafe_code)]

use ff::format::Pixel;
use ff::software::scaling::{Context, Flags};
use ffmpeg_next as ff;

/// A `Send` swscale context.
pub struct Sws(Context);

// SAFETY: see the module documentation: an SwsContext has no thread affinity and `Sws` is not
// `Sync`, so it is only ever used by one thread at a time.
unsafe impl Send for Sws {}

impl std::fmt::Debug for Sws {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Sws").finish_non_exhaustive()
    }
}

impl Sws {
    pub fn get(src: Pixel, sw: u32, sh: u32, dst: Pixel, dw: u32, dh: u32, flags: Flags) -> Result<Sws, ff::Error> {
        Context::get(src, sw, sh, dst, dw, dh, flags).map(Sws)
    }

    pub fn run(&mut self, input: &ff::frame::Video, output: &mut ff::frame::Video) -> Result<(), ff::Error> {
        self.0.run(input, output)
    }
}
