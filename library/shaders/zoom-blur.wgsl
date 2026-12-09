// Radial zoom blur: everything rushes from a centre point.
// params: 0-1 centre (uv, default 0.5 0.45), 2 strength (default 0.14)
fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> {
    let c = vec2(param_or(0u, 0.5), param_or(1u, 0.45));
    let st = param_or(2u, 0.14) * (0.5 + 0.5 * amount() + 0.3 * audio_energy());
    let d = uv - c;
    var acc = vec4(0.0);
    for (var i = 0; i < 32; i = i + 1) {
        let f = (f32(i) + hash21(px + f32(i))) / 32.0;
        acc = acc + scene(c + d * (1.0 - st * f));
    }
    return acc / 32.0;
}
