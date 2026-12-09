// Mosaic censor: big flat blocks, each the average of the picture beneath it.
// params: 0 block (px at 1080p, default 28), 1 grout (0..1, default 0)
fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> {
    let k = resolution().y / 1080.0;
    let b = max(param_or(0u, 28.0) * k, 2.0);
    let id = floor(px / b);
    var acc = vec4(0.0);
    for (var j = 0; j < 3; j = j + 1) {
        for (var i = 0; i < 3; i = i + 1) {
            acc = acc + scene((id + (vec2(f32(i), f32(j)) + 0.5) / 3.0) * b / resolution());
        }
    }
    var c = acc / 9.0;
    let f = fract(px / b);
    let g = param(1u);
    let edge = min(min(f.x, 1.0 - f.x), min(f.y, 1.0 - f.y));
    c = vec4(c.rgb * mix(1.0, smoothstep(0.0, 0.06, edge), g), c.a);
    return c;
}
