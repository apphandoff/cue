// Macro LCD: the picture seen so close the screen's RGB subpixels show.
// params: 0 pixel size (px at 1080p, default 18), 1 zoom about the centre (default 1), 2 glow (default 0.6)
fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> {
    let k = resolution().y / 1080.0;
    let cell = max(param_or(0u, 18.0) * k, 3.0);
    let z = param_or(1u, 1.0);
    let p = (px - resolution() * 0.5) / z + resolution() * 0.5;
    let id = floor(p / cell);
    let f = fract(p / cell);
    let c = scene((id + 0.5) * cell / resolution()).rgb;
    // three vertical stripes, rounded, with black matrix gaps
    let sx = f.x * 3.0;
    let si = floor(sx);
    let sf = fract(sx);
    let soft = 1.5 / cell;
    let stripe = smoothstep(0.12, 0.12 + soft * 3.0, sf) * (1.0 - smoothstep(0.88 - soft * 3.0, 0.88, sf));
    let rowm = smoothstep(0.06, 0.06 + soft, f.y) * (1.0 - smoothstep(0.94 - soft, 0.94, f.y));
    var sub = vec3(0.0, 0.0, 0.0);
    if (si < 0.5) { sub = vec3(c.r, 0.0, 0.0); } else if (si < 1.5) { sub = vec3(0.0, c.g, 0.0); } else { sub = vec3(0.0, 0.0, c.b); }
    let lit = sub * stripe * rowm * 2.6;
    // the panel's own glow bleeding across the gaps
    let glow = c * param_or(2u, 0.6) * 0.35;
    return vec4(lit + glow, 1.0);
}
