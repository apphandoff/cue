// @pad 0.1
// Puffy type: letters inflated like a balloon, glossy, with a soft contact shadow.
// params: 0 puff (fraction of height, default 0.05), 1 gloss (default 1), 2 shadow (default 0.45)
fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> {
    let hh = resolution().y;
    let p = param_or(0u, 0.05) * hh;
    let e = 1.0 / resolution();
    let base = layer(uv);
    let a = base.a;
    // height: the alpha blurred inside the letter, so strokes dome toward their spine
    let ht = layer_blur(uv, p).a * a;
    let hx = layer_blur(uv + vec2(e.x * 2.0, 0.0), p).a - layer_blur(uv - vec2(e.x * 2.0, 0.0), p).a;
    let hy = layer_blur(uv - vec2(0.0, e.y * 2.0), p).a - layer_blur(uv + vec2(0.0, e.y * 2.0), p).a;
    let n = normalize(vec3(-hx * 2.4, -hy * 2.4, 0.5));
    let l = normalize(vec3(-0.45, 0.6, 0.75));
    let colr = base.rgb / max(a, 1e-4);
    let diff = 0.55 + 0.55 * max(dot(n, l), 0.0);
    let hv = normalize(l + vec3(0.0, 0.0, 1.0));
    let spec = pow(max(dot(n, hv), 0.0), 60.0) * param_or(1u, 1.0) * 1.3;
    let rim = pow(1.0 - n.z, 2.0) * 0.25;
    let face = (colr * diff * (0.8 + 0.2 * ht) + vec3(spec) + colr * rim) * a;
    // the contact shadow, offset down-right
    let sh = layer_blur(uv - vec2(0.012, -0.03) * vec2(hh / resolution().x, 1.0), p * 1.4).a * param_or(2u, 0.45);
    let sa = sh * (1.0 - a);
    return vec4(face, a + sa);
}
