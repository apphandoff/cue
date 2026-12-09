// Thermal camera: heat from the subject matte and brightness, through an iron or red palette.
// params: 0 palette (0 iron, 1 red), 1 subject heat (default 0.75), 2 noise (default 0.04)
fn iron(x: f32) -> vec3<f32> {
    let t = clamp(x, 0.0, 1.0);
    let a = vec3(0.02, 0.0, 0.08);
    let b = vec3(0.22, 0.02, 0.45);
    let c = vec3(0.78, 0.08, 0.35);
    let d = vec3(1.0, 0.45, 0.05);
    let e = vec3(1.0, 0.92, 0.55);
    if (t < 0.25) { return mix(a, b, t / 0.25); }
    if (t < 0.5) { return mix(b, c, (t - 0.25) / 0.25); }
    if (t < 0.78) { return mix(c, d, (t - 0.5) / 0.28); }
    return mix(d, e, (t - 0.78) / 0.22);
}
fn red(x: f32) -> vec3<f32> {
    let t = clamp(x, 0.0, 1.0);
    return mix(mix(vec3(0.03, 0.0, 0.01), vec3(0.85, 0.04, 0.02), smoothstep(0.1, 0.65, t)), vec3(1.0, 0.75, 0.55), smoothstep(0.75, 1.0, t));
}
fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> {
    let k = resolution().y / 1080.0;
    let l = luma(to_srgb(scene_blur(uv, 3.0 * k).rgb));
    // body heat: the matte, softened so it reads as warmth, not a cutout
    var m = 0.0;
    for (var i = 0; i < 8; i = i + 1) {
        let a = f32(i) * 0.785398;
        m = m + matte(uv + vec2(cos(a), sin(a)) * 9.0 * k / resolution());
    }
    m = (m / 8.0 + matte(uv)) * 0.5;
    let hot = param_or(1u, 0.75);
    let n = (noise(px * 0.06 + time() * 3.0) - 0.5) * param_or(2u, 0.04);
    let heat = clamp(0.18 + 0.32 * l + hot * m * (0.55 + 0.45 * l) + n, 0.0, 1.0);
    var c = iron(heat);
    if (param(0u) > 0.5) { c = red(heat); }
    return vec4(to_linear(c), 1.0);
}
