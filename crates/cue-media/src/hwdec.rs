//! Hardware decode (01 §12, §13): D3D11VA, then D3D12VA, attached to an FFmpeg decoder through
//! libavcodec's hwaccel API, with frames transferred to system-memory NV12. H.264 and HEVC
//! decoding is bit-exact by specification, so a hardware-decoded frame is the same frame the
//! software decoder produces (tested); a codec or device the hardware refuses falls back to the
//! threaded software decoder, transparently to the caller.
//!
//! This is the one module of cue-media that needs `unsafe`: `ffmpeg-next` exposes no safe
//! wrapper for `hw_device_ctx`, `get_format` or `av_hwframe_transfer_data`. Every unsafe block
//! below states the invariant it relies on; nothing else in the crate is unsafe.
#![allow(unsafe_code)]

use ff::ffi;
use ffmpeg_next as ff;

/// A hardware decode backend.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HwDecode {
    D3d11va,
    D3d12va,
}

impl HwDecode {
    /// The backends tried, in order (01 §12: hardware first, software last).
    #[cfg(windows)]
    pub const ORDER: [HwDecode; 2] = [HwDecode::D3d11va, HwDecode::D3d12va];
    /// Off Windows there is no D3D: the D3D11VA attempt fails cleanly and software decodes
    /// (the system FFmpeg may also predate D3D12VA, FFmpeg 7.1).
    #[cfg(not(windows))]
    pub const ORDER: [HwDecode; 1] = [HwDecode::D3d11va];

    fn device_type(self) -> ffi::AVHWDeviceType {
        match self {
            HwDecode::D3d11va => ffi::AVHWDeviceType::AV_HWDEVICE_TYPE_D3D11VA,
            #[cfg(windows)]
            HwDecode::D3d12va => ffi::AVHWDeviceType::AV_HWDEVICE_TYPE_D3D12VA,
            #[cfg(not(windows))]
            HwDecode::D3d12va => ffi::AVHWDeviceType::AV_HWDEVICE_TYPE_NONE,
        }
    }

    /// The hardware surface format the decoder outputs.
    #[must_use]
    pub fn pixel(self) -> ffi::AVPixelFormat {
        match self {
            HwDecode::D3d11va => ffi::AVPixelFormat::AV_PIX_FMT_D3D11,
            #[cfg(windows)]
            HwDecode::D3d12va => ffi::AVPixelFormat::AV_PIX_FMT_D3D12,
            #[cfg(not(windows))]
            HwDecode::D3d12va => ffi::AVPixelFormat::AV_PIX_FMT_NONE,
        }
    }

    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            HwDecode::D3d11va => "d3d11va",
            HwDecode::D3d12va => "d3d12va",
        }
    }
}

/// Pick the hardware surface format when the decoder offers it; otherwise libavcodec's default
/// choice (a software format), so an unsupported profile decodes in software instead of failing.
macro_rules! get_format_for {
    ($name:ident, $fmt:expr) => {
        unsafe extern "C" fn $name(
            ctx: *mut ffi::AVCodecContext,
            fmts: *const ffi::AVPixelFormat,
        ) -> ffi::AVPixelFormat {
            // SAFETY: libavcodec passes a list terminated by AV_PIX_FMT_NONE that stays valid
            // for the duration of the call.
            unsafe {
                let mut p = fmts;
                while *p != ffi::AVPixelFormat::AV_PIX_FMT_NONE {
                    if *p == $fmt {
                        return $fmt;
                    }
                    p = p.add(1);
                }
                ffi::avcodec_default_get_format(ctx, fmts)
            }
        }
    };
}

get_format_for!(get_format_d3d11, ffi::AVPixelFormat::AV_PIX_FMT_D3D11);
#[cfg(windows)]
get_format_for!(get_format_d3d12, ffi::AVPixelFormat::AV_PIX_FMT_D3D12);
#[cfg(not(windows))]
get_format_for!(get_format_d3d12, ffi::AVPixelFormat::AV_PIX_FMT_D3D11);

/// Attach a hardware device of `kind` to a decoder context that has not been opened yet.
/// Returns false (and leaves the context untouched) when the device cannot be created.
pub fn attach(ctx: &mut ff::codec::context::Context, kind: HwDecode) -> bool {
    let mut dev: *mut ffi::AVBufferRef = std::ptr::null_mut();
    // SAFETY: `dev` is a valid out-pointer; a null device name and options select the default
    // adapter. On failure nothing is allocated.
    let rc = unsafe {
        ffi::av_hwdevice_ctx_create(&raw mut dev, kind.device_type(), std::ptr::null(), std::ptr::null_mut(), 0)
    };
    if rc < 0 || dev.is_null() {
        return false;
    }
    // SAFETY: the context is a live, unopened AVCodecContext owned by `ctx`. It takes its own
    // reference to the device (`av_buffer_ref`) and frees it with the context; we then drop
    // our reference. `get_format` is a plain C function with the signature libavcodec expects.
    unsafe {
        let c = ctx.as_mut_ptr();
        (*c).hw_device_ctx = ffi::av_buffer_ref(dev);
        (*c).get_format = Some(match kind {
            HwDecode::D3d11va => get_format_d3d11,
            HwDecode::D3d12va => get_format_d3d12,
        });
        ffi::av_buffer_unref(&raw mut dev);
        !(*c).hw_device_ctx.is_null()
    }
}

/// Whether a decoded frame lives in GPU memory (and must be transferred).
#[must_use]
pub fn is_hw_frame(f: &ff::frame::Video) -> bool {
    // SAFETY: reading the format field of a live AVFrame owned by `f`.
    let fmt = unsafe { (*f.as_ptr()).format };
    #[cfg(windows)]
    let d3d12 = fmt == ffi::AVPixelFormat::AV_PIX_FMT_D3D12 as i32;
    #[cfg(not(windows))]
    let d3d12 = false;
    fmt == ffi::AVPixelFormat::AV_PIX_FMT_D3D11 as i32 || d3d12
}

/// Copy a hardware frame to system memory (NV12 for 8-bit, P010 for 10-bit), keeping its pts
/// and colour properties.
pub fn transfer(hw: &ff::frame::Video) -> Result<ff::frame::Video, ff::Error> {
    let mut sw = ff::frame::Video::empty();
    // SAFETY: both frames are live AVFrames owned by safe wrappers; `sw` is empty, so
    // av_hwframe_transfer_data allocates its buffers in the frames context's software format.
    let rc = unsafe { ffi::av_hwframe_transfer_data(sw.as_mut_ptr(), hw.as_ptr(), 0) };
    if rc < 0 {
        return Err(ff::Error::from(rc));
    }
    // SAFETY: as above; copies pts, colour space, range and side data.
    let rc = unsafe { ffi::av_frame_copy_props(sw.as_mut_ptr(), hw.as_ptr()) };
    if rc < 0 {
        return Err(ff::Error::from(rc));
    }
    Ok(sw)
}

/// Whether a hardware device of `kind` can be created on this machine.
#[must_use]
pub fn device_available(kind: HwDecode) -> bool {
    let mut dev: *mut ffi::AVBufferRef = std::ptr::null_mut();
    // SAFETY: as in `attach`: a valid out-pointer, default adapter, nothing allocated on failure.
    let rc = unsafe {
        ffi::av_hwdevice_ctx_create(&raw mut dev, kind.device_type(), std::ptr::null(), std::ptr::null_mut(), 0)
    };
    if rc < 0 || dev.is_null() {
        return false;
    }
    // SAFETY: `dev` is the one reference we own; unref frees the device.
    unsafe { ffi::av_buffer_unref(&raw mut dev) };
    true
}

/// Whether libavcodec's decoder for `id` has a hardware path through a device of `kind`.
#[must_use]
pub fn decoder_supports(id: ff::codec::Id, kind: HwDecode) -> bool {
    let Some(codec) = ff::decoder::find(id) else { return false };
    for i in 0.. {
        // SAFETY: `codec` is a static AVCodec from the registry; avcodec_get_hw_config returns
        // a pointer into its static config table, or null past the end.
        let cfg = unsafe { ffi::avcodec_get_hw_config(codec.as_ptr(), i) };
        if cfg.is_null() {
            return false;
        }
        // SAFETY: non-null, static, read-only.
        let (dt, methods) = unsafe { ((*cfg).device_type, (*cfg).methods) };
        if dt == kind.device_type() && methods & (ffi::AV_CODEC_HW_CONFIG_METHOD_HW_DEVICE_CTX as i32) != 0 {
            return true;
        }
    }
    false
}
