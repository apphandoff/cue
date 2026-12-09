// Cinematic restraint: black and white with a soft S-curve, organic grain and a gentle vignette.
// params: 0 grain (default 0.07), 1 contrast (default 1.18), 2 vignette (default 0.25), 3 warmth (0..1)
fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> {
    let k = resolution().y / 1080.0;
    var l = luma(to_srgb(scene(uv).rgb));
    let c = param_or(1u, 1.18);
    l = clamp((l - 0.5) * c + 0.5, 0.0, 1.0);
    l = l * l * (3.0 - 2.0 * l) * 0.35 + l * 0.65;
    let fr = floor(time() * 24.0);
    let g = (noise(px / (1.6 * k) + fr * 13.7) + noise(px / (0.8 * k) - fr * 7.1) - 1.0) * param_or(0u, 0.07);
    l = l + g * (1.0 - abs(l - 0.5) * 1.2);
    let v = 1.0 - param_or(2u, 0.25) * smoothstep(0.35, 0.95, length((uv - 0.5) * vec2(1.0, 1.15)) * 1.3);
    let tone = mix(vec3(1.0), vec3(1.0, 0.96, 0.9), param(3u));
    return vec4(to_linear(clamp(vec3(l * v) * tone, vec3(0.0), vec3(1.0))), 1.0);
}
