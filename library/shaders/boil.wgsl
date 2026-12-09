// Boil: the picture wobbles on a stepped clock, like hand-redrawn animation on twos.
// params: 0 strength (px at 1080p, default 2.5), 1 fps (default 8), 2 scale (default 1)
fn effect(uv: vec2<f32>, px: vec2<f32>) -> vec4<f32> {
    let k = resolution().y / 1080.0;
    let step = floor(time() * param_or(1u, 8.0));
    let q = px / (36.0 * k * param_or(2u, 1.0));
    let o = vec2(noise(q + step * 7.31), noise(q + 19.7 + step * 3.17)) - 0.5;
    return scene(uv + o * 2.0 * param_or(0u, 2.5) * k / resolution());
}
