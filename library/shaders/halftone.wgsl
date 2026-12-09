// Halftone print: the picture rebuilt from rotated ink dots on paper.
// params: 0 cell size (px at 1080p, default 9), 1 screen angle (deg, default 45),
//         2 mode (0 ink on paper, 1 colour CMY), 3 paper warmth (0..1, default 0.6)
fn ht_cov(px: vec2<f32>, cell: f32, ang: f32, chan: i32) -> f32 {
    let q = rot2(px, ang);
    let base = floor(q / cell);
    var cov = 0.0;
    for (var j = -1; j <= 1; j = j + 1) {
        for (var i = -1; i <= 1; i = i + 1) {
            let cc = (base + vec2(f32(i), f32(j)) + 0.5) * cell;
            let c = to_srgb(scene(rot2(cc, -ang) / resolution()).rgb);
            var v = luma(c);
            if (chan == 0) { v = c.r; }
            if (chan == 1) { v = c.g; }
            if (chan == 2) { v = c.b; }
            let r = sqrt(clamp(1.0 - v, 0.0, 1.0)) * cell * 0.66;
            cov = max(cov, clamp(r - length(q - cc) + 0.5, 0.0, 1.0));
        }
    }
    return cov;
}
fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> {
    let k = resolution().y / 1080.0;
    let cell = max(param_or(0u, 9.0) * k, 2.0);
    let ang = radians(param_or(1u, 45.0));
    let warm = param_or(3u, 0.6);
    let paper = to_linear(mix(vec3(0.95, 0.95, 0.94), vec3(0.95, 0.91, 0.82), warm));
    // paper tooth: faint fibre noise
    let tooth = 1.0 - 0.05 * fbm(px * 0.35 + seed());
    if (param(2u) > 0.5) {
        let c = ht_cov(px, cell, ang + radians(-30.0), 0);
        let m = ht_cov(px, cell, ang + radians(30.0), 1);
        let y = ht_cov(px, cell, ang, 2);
        let ink = vec3(1.0 - 0.85 * c, 1.0 - 0.85 * m, 1.0 - 0.9 * y);
        return vec4(paper * to_linear(ink) * tooth, 1.0);
    }
    let d = ht_cov(px, cell, ang, -1);
    let ink = to_linear(vec3(0.07, 0.07, 0.08));
    return vec4(mix(paper * tooth, ink, d), 1.0);
}
