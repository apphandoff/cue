type GL = WebGL2RenderingContext;

/** Typed evidence arrives tightly packed, row zero at the top of the optical view. */
export function uploadState<T>(g: GL, operation: () => T): T {
  const texture = g.getParameter(g.TEXTURE_BINDING_2D);
  const buffer = g.getParameter(g.PIXEL_UNPACK_BUFFER_BINDING);
  const settings = [
    g.UNPACK_ALIGNMENT, g.UNPACK_ROW_LENGTH, g.UNPACK_SKIP_ROWS, g.UNPACK_SKIP_PIXELS,
    g.UNPACK_FLIP_Y_WEBGL, g.UNPACK_PREMULTIPLY_ALPHA_WEBGL,
  ];
  const previous = settings.map(key => g.getParameter(key));
  try {
    g.bindBuffer(g.PIXEL_UNPACK_BUFFER, null);
    settings.forEach((key, i) => g.pixelStorei(key, i === 0 ? 1 : 0));
    return operation();
  } finally {
    g.bindTexture(g.TEXTURE_2D, texture);
    g.bindBuffer(g.PIXEL_UNPACK_BUFFER, buffer);
    settings.forEach((key, i) => g.pixelStorei(key, previous[i]));
  }
}

/** Snapshot once per optical effect, never once per lens or emitter sample. */
export function drawState<T>(g: GL, units: number, operation: () => T): T {
  const active = g.getParameter(g.ACTIVE_TEXTURE);
  const draw = g.getParameter(g.DRAW_FRAMEBUFFER_BINDING);
  const read = g.getParameter(g.READ_FRAMEBUFFER_BINDING);
  const rb = g.getParameter(g.RENDERBUFFER_BINDING);
  const vao = g.getParameter(g.VERTEX_ARRAY_BINDING);
  const program = g.getParameter(g.CURRENT_PROGRAM);
  const viewport = g.getParameter(g.VIEWPORT);
  const flags = [
    g.BLEND, g.SCISSOR_TEST, g.CULL_FACE, g.STENCIL_TEST, g.DITHER, g.POLYGON_OFFSET_FILL, g.RASTERIZER_DISCARD,
    g.DEPTH_TEST, g.SAMPLE_COVERAGE, g.SAMPLE_ALPHA_TO_COVERAGE,
  ];
  const enabled = flags.map(flag => g.isEnabled(flag));
  const colorMask = g.getParameter(g.COLOR_WRITEMASK);
  const clearColor = g.getParameter(g.COLOR_CLEAR_VALUE);
  const depth = g.getParameter(g.DEPTH_FUNC);
  const depthMask = g.getParameter(g.DEPTH_WRITEMASK);
  const clearDepth = g.getParameter(g.DEPTH_CLEAR_VALUE);
  const range = g.getParameter(g.DEPTH_RANGE);
  const rgbSrc = g.getParameter(g.BLEND_SRC_RGB), rgbDst = g.getParameter(g.BLEND_DST_RGB);
  const alphaSrc = g.getParameter(g.BLEND_SRC_ALPHA), alphaDst = g.getParameter(g.BLEND_DST_ALPHA);
  const rgbMode = g.getParameter(g.BLEND_EQUATION_RGB), alphaMode = g.getParameter(g.BLEND_EQUATION_ALPHA);
  const packBuffer = g.getParameter(g.PIXEL_PACK_BUFFER_BINDING);
  const packing = [g.PACK_ALIGNMENT, g.PACK_ROW_LENGTH, g.PACK_SKIP_ROWS, g.PACK_SKIP_PIXELS];
  const previous = packing.map(key => g.getParameter(key));
  const textures: (WebGLTexture | null)[] = [], samplers: (WebGLSampler | null)[] = [];
  try {
    for (let i = 0; i < units; i++) {
      g.activeTexture(g.TEXTURE0 + i);
      textures.push(g.getParameter(g.TEXTURE_BINDING_2D));
      samplers.push(g.getParameter(g.SAMPLER_BINDING));
      g.bindSampler(i, null);
    }
    g.activeTexture(g.TEXTURE0);
    g.bindBuffer(g.PIXEL_PACK_BUFFER, null);
    packing.forEach((key, i) => g.pixelStorei(key, i === 0 ? 1 : 0));
    g.depthRange(0, 1);
    g.disable(g.SAMPLE_COVERAGE);
    g.disable(g.SAMPLE_ALPHA_TO_COVERAGE);
    return operation();
  } finally {
    for (let i = 0; i < textures.length; i++) {
      g.activeTexture(g.TEXTURE0 + i);
      g.bindTexture(g.TEXTURE_2D, textures[i]);
      g.bindSampler(i, samplers[i]);
    }
    g.activeTexture(active);
    g.bindFramebuffer(g.DRAW_FRAMEBUFFER, draw);
    g.bindFramebuffer(g.READ_FRAMEBUFFER, read);
    g.bindRenderbuffer(g.RENDERBUFFER, rb);
    g.bindVertexArray(vao);
    g.useProgram(program);
    g.viewport(viewport[0], viewport[1], viewport[2], viewport[3]);
    flags.forEach((flag, i) => enabled[i] ? g.enable(flag) : g.disable(flag));
    g.colorMask(colorMask[0], colorMask[1], colorMask[2], colorMask[3]);
    g.clearColor(clearColor[0], clearColor[1], clearColor[2], clearColor[3]);
    g.depthFunc(depth);
    g.depthMask(depthMask);
    g.clearDepth(clearDepth);
    g.depthRange(range[0], range[1]);
    g.blendFuncSeparate(rgbSrc, rgbDst, alphaSrc, alphaDst);
    g.blendEquationSeparate(rgbMode, alphaMode);
    g.bindBuffer(g.PIXEL_PACK_BUFFER, packBuffer);
    packing.forEach((key, i) => g.pixelStorei(key, previous[i]));
  }
}
