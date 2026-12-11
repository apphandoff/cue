// Bloom flash: the frame overexposes into a white-hot burst that the bloom pyramid spreads,
// covering the cut, then falls back to the picture.
// params: 0 peak exposure (stops, default 2.5), 1 white lift (default 0.35)
fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> {
    let a = clamp(amount(), 0.0, 1.0);
    let c = scene(uv);
    let gain = exp2(param_or(0u, 2.5) * a);
    let lift = param_or(1u, 0.35) * a * a;
    let rgb = c.rgb * gain + vec3(lift);
    return vec4(rgb, c.a);
}
