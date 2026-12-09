// @amount self
// Ink bleed: black ink blooms out across paper and swallows the picture as amount goes 0 to 1.
// The picture inside the ink reads as a high-contrast B&W print.
// params: 0-1 origin (uv, default 0.5 0.55), 2 ink fill (0 = ink shows the B&W print, 1 = solid ink)
fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> {
    let a = clamp(amount(), 0.0, 1.0);
    let o = vec2(param_or(0u, 0.5), param_or(1u, 0.55));
    let asp = resolution().x / resolution().y;
    let d = length((uv - o) * vec2(asp, 1.0)) / (0.5 * sqrt(asp * asp + 1.0));
    // a capillary front: distance warped by two octaves of paper fibre
    // a domain-warped bloom: big soft lobes, with fine capillary fringe at the front
    let q = uv * vec2(asp, 1.0);
    let warp = vec2(fbm(q * 2.2 + seed() * 0.11), fbm(q * 2.2 + 7.3 + seed() * 0.13));
    let fib = fbm(q * 3.2 + warp * 1.6 + seed() * 0.37) * 0.5 + fbm(q * 26.0 + seed()) * 0.07;
    let field = d * 0.75 + fib;
    let front = a * 1.55 - 0.1;
    let cov = 1.0 - smoothstep(front - 0.015, front + 0.015, field);
    // the wet rim pools darker
    let rim = smoothstep(front - 0.07, front, field) * cov;
    let base = scene(uv);
    let l = luma(to_srgb(base.rgb));
    let print = smoothstep(0.32, 0.6, l + (fib - 0.35) * 0.18);
    let paper = to_linear(vec3(0.94, 0.92, 0.87));
    let ink = to_linear(vec3(0.02, 0.02, 0.025));
    var inside = mix(ink, paper, print);
    inside = mix(inside, ink, param(2u));
    inside = mix(inside, ink, rim * 0.85);
    return vec4(mix(base.rgb, inside, cov), 1.0);
}
