// @pad 0.06
// Chrome type: a polished bevel reflecting a studio horizon (sky, dark band, warm floor).
// params: 0 bevel (fraction of height, default 0.04), 1 tint warmth (0..1, default 0.2),
//         2 horizon shift (-1..1: negative lowers the horizon, default 0)
fn env(n: vec3<f32>) -> vec3<f32> {
    let y = n.y;
    let sky = mix(vec3(0.55, 0.62, 0.72), vec3(0.98, 0.99, 1.0), smoothstep(0.0, 0.8, y));
    let floor_c = mix(vec3(0.05, 0.05, 0.06), vec3(0.75, 0.58, 0.40), smoothstep(-0.9, -0.15, y));
    var c = select(floor_c, sky, y > 0.0);
    // the hard horizon line every chrome logo has
    c = mix(c, vec3(0.02, 0.02, 0.03), 1.0 - smoothstep(0.0, 0.07, abs(y + 0.02)));
    return c;
}
fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> {
    let h = resolution().y;
    let b = param_or(0u, 0.04) * h;
    let e = 1.0 / resolution();
    let a = layer(uv).a;
    let hx = layer_blur(uv + vec2(e.x * 2.0, 0.0), b).a - layer_blur(uv - vec2(e.x * 2.0, 0.0), b).a;
    let hy = layer_blur(uv - vec2(0.0, e.y * 2.0), b).a - layer_blur(uv + vec2(0.0, e.y * 2.0), b).a;
    let n = normalize(vec3(hx * 3.0, hy * 3.0, 0.35));
    let r = reflect(vec3(0.0, 0.0, -1.0), n);
    var c = to_linear(env(vec3(r.x, r.y + (uv.y - 0.5) * -1.2 - param(2u), r.z)));
    let spec = pow(max(dot(n, normalize(vec3(-0.4, 0.6, 0.7))), 0.0), 40.0);
    c = c + vec3(spec * 1.5);
    c = c * mix(vec3(1.0), vec3(1.0, 0.9, 0.75), param_or(1u, 0.2));
    return vec4(c * a, a);
}
