// Isolate: the world drops to dim monochrome (use on="background" to keep the subject in colour).
// params: 0 dim (0..1, default 0.4), 1-3 tint (sRGB, default neutral), 4 desaturate (0..1, default 1)
fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> {
    let c = scene(uv).rgb;
    let l = luma(c);
    let tint = to_linear(vec3(param_or(1u, 1.0), param_or(2u, 1.0), param_or(3u, 1.0)));
    let mono = mix(c, vec3(l), param_or(4u, 1.0)) * tint;
    return vec4(mono * (1.0 - param_or(0u, 0.4)), 1.0);
}
