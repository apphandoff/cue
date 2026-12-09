// Speed smear / kinetic echo: the picture streaked along its motion.
// params: 0 angle (deg, default 0 = horizontal), 1 length (px at 1080p, default 90),
//         2 echoes (0 = continuous smear, n = n discrete ghosts)
fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> {
    let k = resolution().y / 1080.0;
    let dir = rot2(vec2(1.0, 0.0), radians(param(0u))) / resolution();
    let len = param_or(1u, 90.0) * k * (0.6 + 0.4 * amount());
    let echoes = param(2u);
    var acc = vec4(0.0);
    var wsum = 0.0;
    if (echoes >= 1.0) {
        let n = i32(clamp(echoes, 1.0, 8.0));
        acc = scene(uv);
        wsum = 1.0;
        for (var i = 1; i <= n; i = i + 1) {
            let f = f32(i) / f32(n);
            let w = pow(1.0 - f, 1.5) * 0.85;
            acc = acc + scene(uv - dir * len * f) * w;
            wsum = wsum + w;
        }
        return acc / wsum;
    }
    for (var i = 0; i < 32; i = i + 1) {
        let f = (f32(i) + hash21(px + f32(i))) / 32.0;
        // trailing weight: the leading edge is sharp, the tail thins out
        let w = 1.0 - f * 0.7;
        acc = acc + scene(uv - dir * len * f) * w;
        wsum = wsum + w;
    }
    return acc / wsum;
}
