// Neon silhouette: a glowing tube traced round the subject's edge. Specks are despeckled: a true
// silhouette edge has as much subject as background on a wide ring round it, a stray blob of
// matte (a mic stand, a desk corner) or a hole in it does not, so neither lights.
// params: 0-2 colour (sRGB, default 0.25 0.9 1.0), 3 width (px at 1080p, default 5),
//         4 glow (default 1), 5 background dim (0..1)
fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> {
    let k = resolution().y / 1080.0;
    let col = to_linear(vec3(param_or(0u, 0.25), param_or(1u, 0.9), param_or(2u, 1.0)));
    let wpx = param_or(3u, 5.0) * k;
    let r = 1.0 / resolution();
    let m = matte(uv);
    // the edge: how much the matte changes within the tube's width
    var lo = m;
    var hi = m;
    var halo = 0.0;
    var ring = 0.0;
    for (var i = 0; i < 12; i = i + 1) {
        let a = f32(i) * 0.5235988;
        let d = vec2(cos(a), sin(a));
        let s = matte(uv + d * wpx * r);
        lo = min(lo, s);
        hi = max(hi, s);
        let far = matte(uv + d * wpx * 5.0 * r);
        halo = halo + abs(far - m);
        ring = ring + matte(uv + d * wpx * 9.0 * r);
    }
    ring = ring / 12.0;
    let solid = smoothstep(0.12, 0.3, ring) * (1.0 - smoothstep(0.7, 0.88, ring));
    let edge = smoothstep(0.25, 0.75, hi - lo) * solid;
    halo = halo / 12.0 * solid;
    let flicker = 0.94 + 0.06 * noise(vec2(time() * 9.0, seed()));
    let g = param_or(4u, 1.0);
    let base = scene(uv).rgb * (1.0 - param(5u) * (1.0 - m));
    // the frame cuts the body off below the waist: a tube there traces the desk's noisy matte, not
    // the subject, so the rim fades out over the lowest quarter of the frame
    let seat = 1.0 - smoothstep(0.62, 0.74, uv.y);
    // where the body leaves the frame the matte meets the frame's own edge: that is a crop, not
    // a silhouette, so the tube fades out within a few widths of the left, right and top edges
    let reach = wpx * 10.0 * r;
    let crop = smoothstep(0.0, reach.x, uv.x) * smoothstep(0.0, reach.x, 1.0 - uv.x) * smoothstep(0.0, reach.y, uv.y);
    let light = (col * (edge * 3.2 + halo * 1.6 * g) * flicker + vec3(1.0) * edge * edge * 1.2) * seat * crop;
    return vec4(base + light * (1.0 + audio_energy() * 0.5), 1.0);
}
