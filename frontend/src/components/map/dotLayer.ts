import type { Rgb } from './mapPalette';

// Draws every game as a translucent dot on the GPU. Positions, sizes and
// colours are uploaded once; a pan or zoom only changes a few uniforms, so
// tens of thousands of dots stay smooth (PERF 3).

export interface DotData {
  /** Model coordinates, in draw order (later dots are drawn on top). */
  xs: Float32Array;
  ys: Float32Array;
  /** Radius multiplier per dot (see mapScale.dotScale). */
  scales: Float32Array;
  /**
   * Position and radius multiplier on the "My library" map. A game outside
   * the library keeps its full-map values here.
   */
  xs2: Float32Array;
  ys2: Float32Array;
  scales2: Float32Array;
  /** RGB 0–1 per dot, three values each. */
  colors: Float32Array;
  /** Opacity multiplier per dot: 1 is normal, lower fades the dot (GV 1). */
  fades: Float32Array;
  /** The library's games are the dots from this index on. */
  memberStart: number;
}

export interface DotView {
  zoom: number;
  panX: number;
  panY: number;
  /** Base radius in CSS px; each dot is baseRadius × its scale. */
  baseRadius: number;
  width: number;
  height: number;
  dpr: number;
  /** 0 draws the library's games at their full-map values, 1 at their "My library" values. */
  morph: number;
  /** 1 shows the games outside the library, 0 hides them. */
  othersAlpha: number;
  /** 0 to 1: fades the games outside the library and rings the library's games. */
  highlight: number;
  ringColor: Rgb;
}

export const DOT_OPACITY = 0.55;
/** Opacity multiplier for games a filter or the library highlight sets back. */
export const FADED_OPACITY = 0.12;
const MIN_RADIUS = 0.7; // smaller GPU points can vanish
// A highlighted game gets a ring and a minimum size as well as full colour, so
// the highlight does not rely on colour (ACC 3).
const HIGHLIGHT_MIN_RADIUS = 3.5;
const RING_WIDTH = 1.25;
const DOT_FADE_SHARE = 0.5;
const DOT_FADE_STAGGER = 1 - DOT_FADE_SHARE;

const VERTEX_SHADER = `
attribute vec2 a_pos;
attribute vec2 a_pos2;
attribute float a_scale;
attribute float a_scale2;
attribute vec3 a_color;
attribute float a_fade;
attribute float a_member;
uniform vec2 u_size;
uniform vec2 u_pan;
uniform float u_zoom;
uniform float u_radius;
uniform float u_dpr;
uniform float u_maxPoint;
uniform float u_morph;
uniform float u_othersAlpha;
uniform float u_highlight;
varying vec3 v_color;
varying float v_diameter;
varying float v_fade;
varying float v_ring;
float pseudoRandom(vec2 seed) {
  return fract(sin(dot(seed, vec2(12.9898, 78.233))) * 43758.5453);
}
void main() {
  vec2 screen = mix(a_pos, a_pos2, u_morph) * u_zoom + u_pan;
  gl_Position = vec4(screen.x / u_size.x * 2.0 - 1.0, 1.0 - screen.y / u_size.y * 2.0, 0.0, 1.0);
  v_ring = a_member * u_highlight;
  float radius = max(
    u_radius * mix(a_scale, a_scale2, u_morph),
    mix(${MIN_RADIUS.toFixed(2)}, ${HIGHLIGHT_MIN_RADIUS.toFixed(2)}, v_ring));
  // One extra device pixel leaves room for the anti-aliased edge.
  v_diameter = min(radius * 2.0 * u_dpr + 1.0, u_maxPoint);
  gl_PointSize = v_diameter;
  v_color = a_color;
  float fadeStart = pseudoRandom(a_pos) * ${DOT_FADE_STAGGER.toFixed(2)};
  float present = clamp((u_othersAlpha - fadeStart) / ${DOT_FADE_SHARE.toFixed(2)}, 0.0, 1.0);
  float others = present * mix(1.0, ${FADED_OPACITY.toFixed(2)}, u_highlight);
  v_fade = a_fade * mix(others, 1.0, a_member);
  if (v_fade <= 0.0) gl_Position = vec4(2.0, 2.0, 0.0, 1.0);
}`;

const FRAGMENT_SHADER = `
precision mediump float;
uniform float u_alpha;
uniform float u_ringWidth;
uniform vec3 u_ringColor;
varying vec3 v_color;
varying float v_diameter;
varying float v_fade;
varying float v_ring;
void main() {
  float inset = v_diameter * 0.5 - length(gl_PointCoord - 0.5) * v_diameter;
  float alpha = clamp(inset, 0.0, 1.0) * mix(u_alpha, 1.0, v_ring) * v_fade;
  if (alpha <= 0.0) discard;
  float ring = v_ring * (1.0 - clamp(inset - u_ringWidth, 0.0, 1.0));
  gl_FragColor = vec4(mix(v_color, u_ringColor, ring) * alpha, alpha);
}`;

export interface DotLayer {
  draw(view: DotView): void;
  /** Uploads `data.fades` again after it changes. */
  updateFades(): void;
  /** Replaces every dot. Each array is uploaded again. */
  setData(data: DotData): void;
  dispose(): void;
}

/** Returns null when WebGL is unavailable; the caller then draws dots in 2D. */
export function createDotLayer(canvas: HTMLCanvasElement, initialData: DotData): DotLayer | null {
  const gl = canvas.getContext('webgl', { antialias: false, premultipliedAlpha: true });
  if (!gl) return null;

  function compile(type: number, source: string) {
    const shader = gl!.createShader(type)!;
    gl!.shaderSource(shader, source);
    gl!.compileShader(shader);
    if (!gl!.getShaderParameter(shader, gl!.COMPILE_STATUS)) {
      throw new Error(gl!.getShaderInfoLog(shader) ?? 'Shader compile failed');
    }
    return shader;
  }

  let program: WebGLProgram;
  try {
    program = gl.createProgram()!;
    gl.attachShader(program, compile(gl.VERTEX_SHADER, VERTEX_SHADER));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, FRAGMENT_SHADER));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  } catch {
    return null;
  }
  gl.useProgram(program);

  function attribute(name: string, size: number) {
    const buffer = gl!.createBuffer()!;
    gl!.bindBuffer(gl!.ARRAY_BUFFER, buffer);
    const location = gl!.getAttribLocation(program, name);
    gl!.enableVertexAttribArray(location);
    gl!.vertexAttribPointer(location, size, gl!.FLOAT, false, 0, 0);
    return buffer;
  }
  const buffers = {
    pos: attribute('a_pos', 2),
    pos2: attribute('a_pos2', 2),
    scale: attribute('a_scale', 1),
    scale2: attribute('a_scale2', 1),
    color: attribute('a_color', 3),
    fade: attribute('a_fade', 1),
    member: attribute('a_member', 1),
  };
  function upload(buffer: WebGLBuffer, values: Float32Array) {
    gl!.bindBuffer(gl!.ARRAY_BUFFER, buffer);
    gl!.bufferData(gl!.ARRAY_BUFFER, values, gl!.STATIC_DRAW);
  }
  function pairs(xs: Float32Array, ys: Float32Array) {
    const values = new Float32Array(xs.length * 2);
    for (let i = 0; i < xs.length; i++) {
      values[2 * i] = xs[i];
      values[2 * i + 1] = ys[i];
    }
    return values;
  }

  let data = initialData;
  function setData(next: DotData) {
    data = next;
    upload(buffers.pos, pairs(data.xs, data.ys));
    upload(buffers.pos2, pairs(data.xs2, data.ys2));
    upload(buffers.scale, data.scales);
    upload(buffers.scale2, data.scales2);
    upload(buffers.color, data.colors);
    upload(buffers.fade, data.fades);
    upload(buffers.member, Float32Array.from(data.xs, (_, i) => (i >= data.memberStart ? 1 : 0)));
  }
  setData(initialData);

  const uniform = (name: string) => gl.getUniformLocation(program, name);
  const u = {
    size: uniform('u_size'),
    pan: uniform('u_pan'),
    zoom: uniform('u_zoom'),
    radius: uniform('u_radius'),
    dpr: uniform('u_dpr'),
    maxPoint: uniform('u_maxPoint'),
    alpha: uniform('u_alpha'),
    morph: uniform('u_morph'),
    othersAlpha: uniform('u_othersAlpha'),
    highlight: uniform('u_highlight'),
    ringWidth: uniform('u_ringWidth'),
    ringColor: uniform('u_ringColor'),
  };
  const pointRange = gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE) as Float32Array;
  gl.uniform1f(u.maxPoint, pointRange[1]);
  gl.uniform1f(u.alpha, DOT_OPACITY);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

  return {
    draw(view) {
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform2f(u.size, view.width, view.height);
      gl.uniform2f(u.pan, view.panX, view.panY);
      gl.uniform1f(u.zoom, view.zoom);
      gl.uniform1f(u.radius, view.baseRadius);
      gl.uniform1f(u.dpr, view.dpr);
      gl.uniform1f(u.morph, view.morph);
      gl.uniform1f(u.othersAlpha, view.othersAlpha);
      gl.uniform1f(u.highlight, view.highlight);
      gl.uniform1f(u.ringWidth, RING_WIDTH * view.dpr);
      gl.uniform3fv(u.ringColor, view.ringColor);
      const first = view.othersAlpha > 0 ? 0 : data.memberStart;
      gl.drawArrays(gl.POINTS, first, data.xs.length - first);
    },
    updateFades() {
      gl.bindBuffer(gl.ARRAY_BUFFER, buffers.fade);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, data.fades);
    },
    setData,
    dispose() {
      for (const buffer of Object.values(buffers)) gl.deleteBuffer(buffer);
      gl.deleteProgram(program);
    },
  };
}

/**
 * Fallback for browsers without WebGL: the same dots drawn with Canvas 2D.
 * The games outside the library do not leave one by one here; GameMap only
 * asks for the two scenes at rest.
 */
export function drawDots2d(
  context: CanvasRenderingContext2D,
  data: DotData,
  view: DotView,
  hexColors: string[],
  ringStyle: string,
) {
  const { morph, zoom, panX, panY } = view;
  const first = view.othersAlpha > 0 ? 0 : data.memberStart;
  const othersAlpha = view.othersAlpha * (1 + (FADED_OPACITY - 1) * view.highlight);
  context.lineWidth = RING_WIDTH;
  context.strokeStyle = ringStyle;
  for (let i = first; i < data.xs.length; i++) {
    const member = i >= data.memberStart;
    const ring = member ? view.highlight : 0;
    const x = (data.xs[i] + (data.xs2[i] - data.xs[i]) * morph) * zoom + panX;
    const y = (data.ys[i] + (data.ys2[i] - data.ys[i]) * morph) * zoom + panY;
    const scale = data.scales[i] + (data.scales2[i] - data.scales[i]) * morph;
    const r = Math.max(view.baseRadius * scale, ring > 0 ? HIGHLIGHT_MIN_RADIUS : MIN_RADIUS);
    if (x < -r || y < -r || x > view.width + r || y > view.height + r) continue;
    context.globalAlpha = (ring > 0 ? 1 : DOT_OPACITY) * data.fades[i] * (member ? 1 : othersAlpha);
    context.fillStyle = hexColors[i];
    if (r < 1.5) {
      context.fillRect(x - r, y - r, 2 * r, 2 * r);
    } else {
      context.beginPath();
      context.arc(x, y, r, 0, Math.PI * 2);
      context.fill();
      if (ring > 0) context.stroke();
    }
  }
  context.globalAlpha = 1;
}
