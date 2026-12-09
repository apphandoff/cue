// @pad 0.3
// Neon tube type: a hot white core inside coloured glass, with a wide glow on the wall.
// params: 0-2 tube colour (sRGB, default 1.0 0.25 0.62), 3 glow (default 1), 4 flicker (0..1, default 0.3)
fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> {
    let col = to_linear(vec3(param_or(0u, 1.0), param_or(1u, 0.25), param_or(2u, 0.62)));
    let h = resolution().y;
    let a = layer(uv).a;
    let near = layer_blur(uv, h * 0.025).a;
    let far = layer_blur(uv, h * 0.09).a;
    let fl = 1.0 - param_or(4u, 0.3) * 0.25 * step(0.93, noise(vec2(time() * 14.0, seed())));
    let core = smoothstep(0.55, 1.0, a);
    let tube = col * a * 1.6 + vec3(1.0) * core * 0.9;
    let glow = col * (near * 1.4 + far * 0.9) * param_or(3u, 1.0);
    let rgb = (tube + glow) * fl * (1.0 + 0.4 * audio_energy());
    let alpha = clamp(max(a, near * 0.85 + far * 0.6), 0.0, 1.0);
    return vec4(rgb, alpha);
}
