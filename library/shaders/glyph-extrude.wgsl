// @pad 0.12
// Extruded type: solid 3D letters with a shaded side wall falling down and to the right.
// params: 0 depth (fraction of height, default 0.06), 1 angle (deg, default -35),
//         2 side darkness (default 0.45), 3-5 side colour (sRGB, default = the face darkened)
fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> {
    let face = layer(uv);
    let d = param_or(0u, 0.06);
    let dir = rot2(vec2(1.0, 0.0), radians(param_or(1u, -35.0))) * vec2(resolution().y / resolution().x, -1.0) * d;
    var side = vec4(0.0);
    var depth = 0.0;
    for (var i = 1; i <= 28; i = i + 1) {
        let f = f32(i) / 28.0;
        let s = layer(uv - dir * f);
        if (s.a > side.a + 0.02) {
            side = s;
            depth = f;
        }
    }
    let custom = param(3u) + param(4u) + param(5u) > 0.0;
    var sc = side.rgb / max(side.a, 1e-4) * (1.0 - param_or(2u, 0.45));
    if (custom) { sc = to_linear(vec3(param(3u), param(4u), param(5u))); }
    // the wall darkens with depth, like light falling off along it
    sc = sc * (1.0 - 0.35 * depth);
    let wall = vec4(sc * side.a, side.a);
    return face + wall * (1.0 - face.a);
}
