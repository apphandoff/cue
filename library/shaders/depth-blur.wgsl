// Depth of field from the index's depth plane: whatever sits off the focal plane melts into
// bokeh, so a flat talking head gains a lens.
// params: 0 focus depth (0 far .. 1 near, default 0.85), 1 max blur (px at 1080p, default 18),
//         2 depth range in focus (default 0.12)
fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> {
    let k = resolution().y / 1080.0;
    let f = param_or(0u, 0.85);
    let d = max(depth(uv), matte(uv));
    let coc = smoothstep(param_or(2u, 0.12), 0.6, abs(d - f));
    let r = coc * param_or(1u, 18.0) * k;
    if (r < 0.5) { return scene(uv); }
    // a bokeh-ish blur that keeps highlights round
    var acc = vec4(0.0);
    var wsum = 0.0;
    for (var i = 0; i < 24; i = i + 1) {
        let fi = f32(i) + 0.5;
        let a = f32(i) * 2.39996323;
        let o = vec2(cos(a), sin(a)) * sqrt(fi / 24.0) * r / resolution();
        let c = scene(uv + o);
        // do not drag the sharp subject's colour into the background's blur
        let w = 1.0 + 3.0 * luma(c.rgb) - 0.9 * matte(uv + o) * (1.0 - matte(uv));
        acc = acc + c * max(w, 0.05);
        wsum = wsum + max(w, 0.05);
    }
    return acc / wsum;
}
