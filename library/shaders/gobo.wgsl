// Gobo: moving light through blinds or leaves, falling across the frame.
// params: 0 pattern (0 blinds, 1 leaves, 2 window grid), 1 shadow depth (default 0.6),
//         2 drift speed (default 1), 3 angle (deg, default 24), 4 light warmth (default 0.7)
fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> {
    let asp = resolution().x / resolution().y;
    let p0 = vec2((uv.x - 0.5) * asp, uv.y - 0.5);
    let sp = param_or(2u, 1.0);
    let t = time() * sp;
    let p = rot2(p0, radians(param_or(3u, 24.0)));
    var light = 1.0;
    let pat = param(0u);
    if (pat < 0.5) {
        // venetian blinds, softly focused, slowly sliding
        // the slats project large and out of focus; their edges breathe with a little warp
        let y = p.y * 4.2 + t * 0.12 + 0.08 * noise(p * 3.0 + t * 0.2);
        light = smoothstep(0.15, 0.75, abs(fract(y) - 0.5) * 2.0);
    } else if (pat < 1.5) {
        // leaves: drifting canopy noise with sharp-ish holes
        let q = p * 3.2 + vec2(t * 0.08, t * 0.05);
        let n = fbm(q + vec2(fbm(q * 0.7 + t * 0.1), 0.0));
        light = smoothstep(0.42, 0.58, n);
    } else {
        // window frame: four panes, mullions
        let g = abs(fract(p * vec2(2.2, 1.8) + vec2(t * 0.03, 0.0)) - 0.5);
        light = 1.0 - smoothstep(0.43, 0.47, max(g.x, g.y));
    }
    // soft focus at the frame's edge
    light = mix(light, 0.6, smoothstep(0.55, 0.95, length(p0)) * 0.5);
    let depth = param_or(1u, 0.6);
    let warm = to_linear(mix(vec3(1.0), vec3(1.0, 0.86, 0.66), param_or(4u, 0.7)));
    let cool = to_linear(vec3(0.74, 0.76, 0.84));
    let s = scene(uv).rgb;
    let lit = s * warm * (1.0 + 0.25 * light);
    let shade = s * cool * (1.0 - depth);
    return vec4(mix(shade, lit, light), 1.0);
}
