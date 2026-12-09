// Frosted glass: the picture behind a pane of etched glass.
// params: 0 blur (px at 1080p, default 22), 1 frost (default 0.5), 2 brighten (default 0.08)
fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> {
    let k = resolution().y / 1080.0;
    let rad = param_or(0u, 22.0) * k;
    // the etch scatters each pixel's view a little: a jittered blur
    let j = (vec2(hash21(px), hash21(px + 17.0)) - 0.5) * rad * 0.35 / resolution();
    var c = scene_blur(uv + j, rad).rgb * 0.5 + scene_blur(uv - j, rad * 0.6).rgb * 0.5;
    let frost = param_or(1u, 0.5);
    let grain = (hash21(floor(px / max(k, 1.0))) - 0.5) * 0.06 * frost;
    c = c * (1.0 + param_or(2u, 0.08)) + vec3(0.04 * frost) + grain;
    return vec4(c, 1.0);
}
