// @pad 0.12
// Extruded type: solid 3D letters, depth-shaded. The face is lit from the top left (a gentle
// vertical falloff and a thin specular bevel on the edges facing the key light); the side wall
// falls down and to the right, darkest where it meets the face (contact occlusion) and fading
// along its depth, so the letters read as carved blocks, never flat WordArt.
// params: 0 depth (fraction of height, default 0.06), 1 angle (deg, default -35),
//         2 side darkness (default 0.45), 3-5 side colour (sRGB, default = the face darkened)
fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> {
    var face = layer(uv);
    let d = param_or(0u, 0.06);
    let dir = rot2(vec2(1.0, 0.0), radians(param_or(1u, -35.0))) * vec2(resolution().y / resolution().x, -1.0) * d;
    var side = vec4(0.0);
    var depth = 0.0;
    for (var i = 1; i <= 32; i = i + 1) {
        let f = f32(i) / 32.0;
        let s = layer(uv - dir * f);
        if (s.a > side.a + 0.02) {
            side = s;
            depth = f;
        }
    }
    let custom = param(3u) + param(4u) + param(5u) > 0.0;
    var sc = side.rgb / max(side.a, 1e-4) * (1.0 - param_or(2u, 0.45));
    if (custom) { sc = to_linear(vec3(param(3u), param(4u), param(5u))); }
    // the wall: occluded where it tucks under the face, then falling off along its depth
    let ao = 0.45 + 0.55 * smoothstep(0.0, 0.22, depth);
    sc = sc * ao * (1.0 - 0.55 * depth);
    let wall = vec4(sc * side.a, side.a);
    if (face.a > 0.001) {
        // the face: top-lit, and a bright bevel where the edge faces the light
        let lit = 1.10 - 0.22 * clamp(uv.y, 0.0, 1.0);
        let toward = layer(uv + dir * 0.06).a;
        let bevel = clamp(face.a - toward, 0.0, 1.0);
        let rgb = face.rgb * lit + vec3(1.0, 0.97, 0.92) * bevel * 0.55 * face.a;
        face = vec4(rgb, face.a);
    }
    return face + wall * (1.0 - face.a);
}
