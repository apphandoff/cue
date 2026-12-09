// @amount self
// Whip pan: the camera snaps sideways; the frame slides and streaks, hardest at amount 1.
// params: 0 direction (1 = left to right, -1 = right to left; default 1), 1 travel (frame widths, default 0.35)
fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> {
    let a = clamp(amount(), 0.0, 1.0);
    let dirx = select(1.0, -1.0, param(0u) < 0.0);
    // ease: the streak peaks mid-whip
    let s = a * a * (3.0 - 2.0 * a);
    let shift = dirx * s * param_or(1u, 0.35);
    let len = s * 0.28;
    var acc = vec4(0.0);
    for (var i = 0; i < 40; i = i + 1) {
        let f = (f32(i) + hash21(px + f32(i) * 3.1)) / 40.0 - 0.5;
        var q = vec2(uv.x - shift + f * len, uv.y);
        q.x = fract(q.x);
        acc = acc + scene(q);
    }
    return acc / 40.0;
}
