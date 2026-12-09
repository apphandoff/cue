// Film burn / light leak: warm light blooms in from the frame's edge in soft drifting lobes,
// breathing with hits.
// params: 0 intensity (default 1), 1 side (0 right, 1 left, 2 top, 3 bottom), 2 speed (default 1)
fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> {
    let t = time() * param_or(2u, 1.0);
    let side = param(1u);
    let asp = resolution().x / resolution().y;
    // (along the edge, distance in from it), in frame heights
    var q = vec2(uv.y, (1.0 - uv.x) * asp);
    if (side > 0.5 && side < 1.5) { q = vec2(uv.y, uv.x * asp); }
    if (side > 1.5 && side < 2.5) { q = vec2(uv.x * asp, uv.y); }
    if (side > 2.5) { q = vec2(uv.x * asp, 1.0 - uv.y); }
    var heat = 0.0;
    for (var i = 0; i < 3; i = i + 1) {
        let fi = f32(i);
        let c = vec2(fract(0.23 + fi * 0.37 + 0.05 * t * (1.0 + fi * 0.3) + seed() * 0.01) * 1.2 - 0.1, -0.05);
        let r = 0.28 + 0.12 * noise(vec2(t * 0.3, fi * 5.0));
        let d = length((q - c) * vec2(0.55, 1.0));
        heat = heat + exp(-d * d / (r * r)) * (0.7 + 0.3 * fi / 2.0);
    }
    heat = heat * (0.75 + 0.5 * fbm(q * 3.0 + vec2(t * 0.2, 0.0))) * (1.0 + 0.6 * audio_energy());
    let i = param_or(0u, 1.0);
    let h = clamp(heat * i, 0.0, 3.0);
    let deep = to_linear(vec3(0.75, 0.06, 0.02));
    let orange = to_linear(vec3(1.0, 0.45, 0.08));
    let cream = vec3(1.0, 0.9, 0.7);
    let col = mix(deep * h, orange * h, smoothstep(0.2, 0.9, h)) * 0.75 + cream * smoothstep(1.5, 2.6, h) * 0.8;
    let s = scene(uv).rgb;
    // light adds, washing the blacks it crosses
    return vec4(s + col * (1.0 - 0.35 * luma(s)), 1.0);
}
