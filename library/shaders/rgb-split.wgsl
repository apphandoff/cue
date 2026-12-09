// RGB split: the channels drift apart along an axis, kicked by audio hits.
// params: 0 offset (px at 1080p, default 7), 1 angle (deg, default 0), 2 hit boost (default 2)
fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> {
    let k = resolution().y / 1080.0;
    let off = param_or(0u, 7.0) * k * (1.0 + param_or(2u, 2.0) * audio_energy());
    let d = rot2(vec2(1.0, 0.0), radians(param(1u))) * off / resolution();
    // the offset grows toward the frame's edge, like a real lens
    let edge = 0.5 + length(uv - 0.5);
    let r = scene(uv + d * edge).r;
    let g = scene(uv).g;
    let b = scene(uv - d * edge).b;
    return vec4(r, g, b, 1.0);
}
