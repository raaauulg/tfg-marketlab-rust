// Depth over time: a WebGL2 heat map of the full book with the trades on top.
//
// The store keeps the history of the book already in texture layout (`DepthHistory`); this renderer mirrors
// it into a ring texture, one row per quantum, and a fragment shader does the rest. Drifting prices and price
// zoom never rewrite the texture: every row carries its own centre and several price resolutions.

import { marksInWindow, useMarks } from "../../core/marks";
import { DEPTH_LN_MAX, DEPTH_META_STRIDE, dequantizeDepth, type FeedStore } from "../../core/store";
import type { Formatters, Translate } from "../../i18n";
import { buildRampLut, canvasFont, hexToRgb, readTheme, type Theme } from "../../ui";
import { setCanvasLabels } from "../shared/canvasLabels";
import { drawTimeMarks, topLegendInset, watchMarks } from "../shared/marks";
import { createCanvas, drawValueBox, forceRaster, niceStep, renderFlags, sizeCanvas, type PanelRenderer } from "../shared/renderer";
import { DEPTH_FRAGMENT, FULLSCREEN_VERTEX, TRADE_FRAGMENT, TRADE_VERTEX } from "./shaders";

/** Trades kept on the GPU. */
const TRADE_CAPACITY = 65_536;
const TRADE_STRIDE = 4;
/**
 * Size encoding of the trades: the area of a disc is proportional to the quantity. A trade of `FULL_DISC_LOTS`
 * (one base unit) gets a disc `FULL_DISC_MARKERS` markers across; discs are clamped between a quarter of a
 * marker and `MAX_DISC_MARKERS` markers.
 */
const FULL_DISC_LOTS = 100_000;
const FULL_DISC_MARKERS = 3.5;
const MAX_DISC_MARKERS = 8;
/** Zoom limits: at most this many pixels per tick, and never past the reach of the coarsest resolution. */
const MAX_PX_PER_TICK = 20;
/** The view recentres when the mid leaves this share of the plot height around its centre. */
const FOLLOW_BAND = 0.3;

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error("cannot create shader");
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    throw new Error(`shader: ${gl.getShaderInfoLog(shader) ?? "compile error"}`);
  }
  return shader;
}

function link(gl: WebGL2RenderingContext, vertex: string, fragment: string): WebGLProgram {
  const program = gl.createProgram();
  if (!program) throw new Error("cannot create program");
  gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, vertex));
  gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, fragment));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(`program: ${gl.getProgramInfoLog(program) ?? "link error"}`);
  }
  return program;
}

function uniforms<K extends string>(gl: WebGL2RenderingContext, program: WebGLProgram, names: readonly K[]): Record<K, WebGLUniformLocation | null> {
  const out = {} as Record<K, WebGLUniformLocation | null>;
  for (const name of names) out[name] = gl.getUniformLocation(program, name);
  return out;
}

interface GlState {
  gl: WebGL2RenderingContext;
  depthProgram: WebGLProgram;
  depthUniforms: Record<
    | "uDepth" | "uMeta" | "uLut" | "uPlot" | "uHead" | "uFirst" | "uCapacity" | "uQuantaPerPx" | "uCenter"
    | "uTicksPerPx" | "uRows" | "uLodCount" | "uLodTicks" | "uLod" | "uLnMax" | "uLnRange" | "uSurface",
    WebGLUniformLocation | null
  >;
  tradeProgram: WebGLProgram;
  tradeUniforms: Record<
    | "uPlot" | "uHeadTime" | "uPxPerQuantum" | "uCenter" | "uPxPerTick" | "uRadiusPerSqrtLot" | "uRadiusLimits"
    | "uBuy" | "uSell" | "uSurface",
    WebGLUniformLocation | null
  >;
  depthTexture: WebGLTexture;
  metaTexture: WebGLTexture;
  lutTexture: WebGLTexture;
  tradeVao: WebGLVertexArrayObject;
  tradeBuffer: WebGLBuffer;
  /** Ring slots of the depth texture (the history capacity, bounded by the largest texture). */
  capacity: number;
}

export interface HeatmapCallbacks {
  /** The user panned away from the price, or asked to follow it again. */
  onFollowChange(follow: boolean): void;
}

export class HeatmapRenderer implements PanelRenderer {
  readonly id = "heatmap";
  /** False when the browser has no WebGL2; the panel then shows a message. */
  readonly available: boolean;

  private readonly store: FeedStore;
  private theme: Theme;
  private readonly callbacks: HeatmapCallbacks;
  private t: Translate;
  private fmt: Formatters;

  private readonly container: HTMLElement;
  private readonly glCanvas: HTMLCanvasElement;
  private readonly overlay: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private state: GlState | null = null;

  private width = 0;
  private height = 0;
  private dpr = 1;

  /** Visible time span, in quanta. */
  private spanQuanta = 600;
  private ticksPerPx = 4;
  /** Price at the vertical middle of the plot, in tick offsets. */
  private center = 0;
  private centerGoal = 0;
  private follow = true;
  private centered = false;

  private uploadedQuanta = 0;
  private uploadedTrades = 0;
  private baseQ = -1;
  private readonly tradeStage = new Float32Array(4096 * TRADE_STRIDE);

  private lnLo = Math.log(200);
  private lnHi = Math.log(150_000);
  private rangeAt = -1;
  private readonly histogram = new Uint32Array(256);

  private seenVersion = -1;
  private dirty = true;
  private lastFrame = 0;
  private pointer: { x: number; y: number } | null = null;
  private readonly stopMarks: () => void;
  private drag: { y: number; center: number } | null = null;

  constructor(container: HTMLElement, store: FeedStore, t: Translate, fmt: Formatters, callbacks: HeatmapCallbacks) {
    this.container = container;
    this.store = store;
    this.t = t;
    this.fmt = fmt;
    this.callbacks = callbacks;
    this.theme = readTheme();
    this.glCanvas = createCanvas(container, "ml-panel__gl-canvas");
    this.overlay = createCanvas(container, "ml-panel__overlay-canvas");
    const ctx = this.overlay.getContext("2d");
    if (!ctx) throw new Error("2D canvas unavailable");
    this.ctx = ctx;
    this.available = this.initGl();
    this.glCanvas.addEventListener("webglcontextlost", this.onContextLost);
    this.glCanvas.addEventListener("webglcontextrestored", this.onContextRestored);
    this.overlay.addEventListener("wheel", this.onWheel, { passive: false });
    this.overlay.addEventListener("pointerdown", this.onPointerDown);
    this.overlay.addEventListener("pointermove", this.onPointerMove);
    this.overlay.addEventListener("pointerup", this.onPointerUp);
    this.overlay.addEventListener("pointerleave", this.onPointerLeave);
    this.overlay.addEventListener("dblclick", this.onDoubleClick);
    this.stopMarks = watchMarks(() => (this.dirty = true));
  }

  setI18n(t: Translate, fmt: Formatters): void {
    this.t = t;
    this.fmt = fmt;
    this.dirty = true;
  }

  /** Visible time span, in seconds of session time. */
  setWindowSeconds(seconds: number): void {
    this.spanQuanta = Math.max(10, Math.round((seconds * 1e9) / this.store.quantumNs));
    this.dirty = true;
  }

  setFollow(follow: boolean): void {
    this.follow = follow;
    this.dirty = true;
  }

  /** Multiplies the price zoom; a factor above 1 zooms in. */
  zoomBy(factor: number, anchorY?: number): void {
    const plotH = this.plotHeight;
    const y = anchorY ?? plotH / 2;
    const priceAtAnchor = this.center + (plotH / 2 - y) * this.ticksPerPx;
    const coarsest = this.store.depth ? this.store.depth.lods[this.store.depth.lods.length - 1] : 64;
    const rows = this.store.depth?.rows ?? 512;
    const maxTicksPerPx = (coarsest * rows) / Math.max(1, plotH);
    this.ticksPerPx = Math.min(maxTicksPerPx, Math.max(1 / MAX_PX_PER_TICK, this.ticksPerPx / factor));
    if (!this.follow) {
      this.center = priceAtAnchor - (plotH / 2 - y) * this.ticksPerPx;
      this.centerGoal = this.center;
    }
    this.dirty = true;
  }

  resize(width: number, height: number, dpr: number): void {
    this.width = width;
    this.height = height;
    this.dpr = dpr;
    sizeCanvas(this.glCanvas, this.plotWidth, this.plotHeight, dpr);
    sizeCanvas(this.overlay, width, height, dpr);
    this.dirty = true;
  }

  setTheme(theme: Theme): void {
    this.theme = theme;
    const state = this.state;
    if (state) {
      state.gl.activeTexture(state.gl.TEXTURE2);
      state.gl.bindTexture(state.gl.TEXTURE_2D, state.lutTexture);
      this.uploadLut(state.gl);
    }
    this.dirty = true;
  }

  /** Writes the two colour ramps into the bound lookup texture. */
  private uploadLut(gl: WebGL2RenderingContext): void {
    const lut = new Uint8Array(256 * 2 * 4);
    lut.set(buildRampLut(this.theme.surface1, this.theme.heatBid), 0);
    lut.set(buildRampLut(this.theme.surface1, this.theme.heatAsk), 256 * 4);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 2, gl.RGBA, gl.UNSIGNED_BYTE, lut);
  }

  dispose(): void {
    this.stopMarks();
    this.glCanvas.removeEventListener("webglcontextlost", this.onContextLost);
    this.glCanvas.removeEventListener("webglcontextrestored", this.onContextRestored);
    this.state?.gl.getExtension("WEBGL_lose_context")?.loseContext();
    this.state = null;
    this.glCanvas.remove();
    this.overlay.remove();
  }

  frame(now: number): boolean {
    const store = this.store;
    const depth = store.depth;
    if (!depth || this.width < 2 || this.height < 2) return false;
    const dt = this.lastFrame === 0 ? 16 : Math.min(100, now - this.lastFrame);
    this.lastFrame = now;

    // Follow the price: when the mid leaves the middle band of the plot, glide the view back onto it.
    const mid = store.touch.mid.last();
    if (mid === mid) {
      if (!this.centered) {
        this.center = this.centerGoal = mid;
        this.centered = true;
      } else if (this.follow && !this.drag) {
        const band = FOLLOW_BAND * this.plotHeight * this.ticksPerPx;
        if (Math.abs(mid - this.centerGoal) > band) this.centerGoal = mid;
      }
    }
    let easing = false;
    if (this.follow && !this.drag && this.center !== this.centerGoal) {
      const gap = this.centerGoal - this.center;
      const easeMs = this.theme.easeMs;
      if (easeMs <= 0 || Math.abs(gap) < 0.25 * this.ticksPerPx) this.center = this.centerGoal;
      else this.center += gap * (1 - Math.exp(-dt / easeMs));
      easing = true;
    }

    if (store.version === this.seenVersion && !this.dirty && !easing) return false;
    this.seenVersion = store.version;
    this.dirty = false;

    if (store.baseQ !== this.baseQ || depth.total < this.uploadedQuanta) {
      this.baseQ = store.baseQ;
      this.uploadedQuanta = 0;
      this.uploadedTrades = 0;
    }
    if (this.state) {
      this.updateColourRange();
      this.drawGl(this.state);
    }
    this.drawOverlay();
    if (renderFlags.forceFinish) {
      this.state?.gl.finish();
      forceRaster(this.ctx);
    }
    return true;
  }

  private get plotWidth(): number {
    return Math.max(1, this.width - this.theme.axisWidth);
  }

  private get plotHeight(): number {
    return Math.max(1, this.height - this.theme.axisHeight);
  }

  /** Resolution whose buckets are at least one device pixel tall, so no bucket is skipped when sampling. */
  private preferredLod(): number {
    const lods = this.store.depth!.lods;
    const ticksPerDevicePx = this.ticksPerPx / this.dpr;
    for (let i = 0; i < lods.length; i++) if (lods[i] >= ticksPerDevicePx) return i;
    return lods.length - 1;
  }

  private initGl(): boolean {
    const depth = this.store.depth;
    const gl = this.glCanvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: "high-performance",
    });
    if (!gl || !depth) return false;
    try {
      const depthProgram = link(gl, FULLSCREEN_VERTEX, DEPTH_FRAGMENT);
      const tradeProgram = link(gl, TRADE_VERTEX, TRADE_FRAGMENT);
      const capacity = Math.min(depth.capacity, gl.getParameter(gl.MAX_TEXTURE_SIZE) as number);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

      const texture = (unit: number): WebGLTexture => {
        const tex = gl.createTexture();
        if (!tex) throw new Error("cannot create texture");
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        return tex;
      };
      const depthTexture = texture(0);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RG8, depth.rows * depth.lods.length, capacity);
      const metaTexture = texture(1);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA32F, 1, capacity);
      const lutTexture = texture(2);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 256, 2);
      this.uploadLut(gl);

      const tradeVao = gl.createVertexArray();
      const cornerBuffer = gl.createBuffer();
      const tradeBuffer = gl.createBuffer();
      if (!tradeVao || !cornerBuffer || !tradeBuffer) throw new Error("cannot create buffers");
      gl.bindVertexArray(tradeVao);
      gl.bindBuffer(gl.ARRAY_BUFFER, cornerBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, tradeBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, TRADE_CAPACITY * TRADE_STRIDE * 4, gl.DYNAMIC_DRAW);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, TRADE_STRIDE, gl.FLOAT, false, TRADE_STRIDE * 4, 0);
      gl.vertexAttribDivisor(1, 1);
      gl.bindVertexArray(null);

      this.state = {
        gl,
        depthProgram,
        depthUniforms: uniforms(gl, depthProgram, [
          "uDepth", "uMeta", "uLut", "uPlot", "uHead", "uFirst", "uCapacity", "uQuantaPerPx", "uCenter",
          "uTicksPerPx", "uRows", "uLodCount", "uLodTicks", "uLod", "uLnMax", "uLnRange", "uSurface",
        ]),
        tradeProgram,
        tradeUniforms: uniforms(gl, tradeProgram, [
          "uPlot", "uHeadTime", "uPxPerQuantum", "uCenter", "uPxPerTick", "uRadiusPerSqrtLot", "uRadiusLimits",
          "uBuy", "uSell", "uSurface",
        ]),
        depthTexture,
        metaTexture,
        lutTexture,
        tradeVao,
        tradeBuffer,
        capacity,
      };
      this.uploadedQuanta = 0;
      this.uploadedTrades = 0;
      return true;
    } catch (error) {
      console.error(error);
      this.state = null;
      return false;
    }
  }

  private readonly onContextLost = (event: Event): void => {
    event.preventDefault();
    this.state = null;
  };

  private readonly onContextRestored = (): void => {
    this.initGl();
    this.dirty = true;
  };

  /** Copies the quanta the GPU has not seen yet from the store's ring into the ring texture. */
  private uploadDepth(state: GlState): void {
    const depth = this.store.depth!;
    const { gl, capacity } = state;
    const total = depth.total;
    let from = Math.max(this.uploadedQuanta, total - capacity, depth.first);
    if (from >= total) return;
    const width = depth.rows * depth.lods.length;
    while (from < total) {
      const cpuSlot = from % depth.capacity;
      const gpuSlot = from % capacity;
      const count = Math.min(total - from, depth.capacity - cpuSlot, capacity - gpuSlot);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, state.depthTexture);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, gpuSlot, width, count, gl.RG, gl.UNSIGNED_BYTE, depth.data, cpuSlot * depth.rowBytes);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, state.metaTexture);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, gpuSlot, 1, count, gl.RGBA, gl.FLOAT, depth.meta, cpuSlot * DEPTH_META_STRIDE);
      from += count;
    }
    this.uploadedQuanta = total;
  }

  private uploadTrades(state: GlState): void {
    const trades = this.store.trades;
    const { gl } = state;
    let from = Math.max(this.uploadedTrades, trades.count - TRADE_CAPACITY, trades.first);
    if (from >= trades.count) return;
    const stage = this.tradeStage;
    const quantumNs = this.store.quantumNs;
    const baseQ = this.store.baseQ;
    gl.bindBuffer(gl.ARRAY_BUFFER, state.tradeBuffer);
    while (from < trades.count) {
      const slot = from % TRADE_CAPACITY;
      const count = Math.min(trades.count - from, TRADE_CAPACITY - slot, stage.length / TRADE_STRIDE);
      for (let i = 0; i < count; i++) {
        const at = (from + i) & trades.mask;
        const o = i * TRADE_STRIDE;
        stage[o] = trades.ts[at] / quantumNs - baseQ;
        stage[o + 1] = trades.p[at];
        stage[o + 2] = trades.q[at];
        stage[o + 3] = trades.a[at];
      }
      gl.bufferSubData(gl.ARRAY_BUFFER, slot * TRADE_STRIDE * 4, stage, 0, count * TRADE_STRIDE);
      from += count;
    }
    this.uploadedTrades = trades.count;
  }

  /** Sequence number of the first trade at or after `tsNs`. */
  private firstTradeAt(tsNs: number): number {
    const trades = this.store.trades;
    let lo = Math.max(trades.first, trades.count - TRADE_CAPACITY);
    let hi = trades.count;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (trades.ts[mid & trades.mask] < tsNs) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /**
   * Adapts the colour scale to what is resting in the book: about once a second, the display range eases
   * towards the 10th to 99.5th percentile of the occupied buckets of the latest row.
   */
  private updateColourRange(): void {
    const depth = this.store.depth!;
    if (depth.total === 0 || (this.rangeAt >= 0 && depth.total - this.rangeAt < 10)) return;
    const first = this.rangeAt < 0;
    this.rangeAt = depth.total;
    const lod = this.preferredLod();
    const histogram = this.histogram;
    histogram.fill(0);
    const base = ((depth.total - 1) % depth.capacity) * depth.rowBytes + lod * depth.rows * 2;
    let occupied = 0;
    for (let i = 0; i < depth.rows * 2; i++) {
      const b = depth.data[base + i];
      if (b > 0) {
        histogram[b]++;
        occupied++;
      }
    }
    if (occupied < 8) return;
    const quantile = (p: number): number => {
      let seen = 0;
      for (let b = 1; b < 256; b++) {
        seen += histogram[b];
        if (seen >= p * occupied) return b;
      }
      return 255;
    };
    const lo = ((quantile(0.1) - 1) / 254) * DEPTH_LN_MAX - 0.7;
    const hi = Math.max(lo + 2, ((quantile(0.995) - 1) / 254) * DEPTH_LN_MAX + 0.3);
    const k = first ? 1 : 0.15;
    this.lnLo += (lo - this.lnLo) * k;
    this.lnHi += (hi - this.lnHi) * k;
  }

  private drawGl(state: GlState): void {
    const { gl } = state;
    const depth = this.store.depth!;
    const theme = this.theme;
    const dpr = this.dpr;
    const plotW = this.glCanvas.width;
    const plotH = this.glCanvas.height;
    const surface = hexToRgb(theme.surface1).map((c) => c / 255);

    this.uploadDepth(state);
    this.uploadTrades(state);

    gl.viewport(0, 0, plotW, plotH);
    gl.disable(gl.BLEND);
    if (depth.total === 0) {
      gl.clearColor(surface[0], surface[1], surface[2], 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      return;
    }
    const head = depth.total - 1;
    const lod = this.preferredLod();
    const u = state.depthUniforms;
    gl.useProgram(state.depthProgram);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, state.depthTexture);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, state.metaTexture);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, state.lutTexture);
    gl.uniform1i(u.uDepth, 0);
    gl.uniform1i(u.uMeta, 1);
    gl.uniform1i(u.uLut, 2);
    gl.uniform2f(u.uPlot, plotW, plotH);
    gl.uniform1f(u.uHead, head);
    gl.uniform1f(u.uFirst, Math.max(depth.first, depth.total - state.capacity));
    gl.uniform1f(u.uCapacity, state.capacity);
    gl.uniform1f(u.uQuantaPerPx, this.spanQuanta / plotW);
    gl.uniform1f(u.uCenter, this.center);
    gl.uniform1f(u.uTicksPerPx, this.ticksPerPx / dpr);
    gl.uniform1i(u.uRows, depth.rows);
    gl.uniform1i(u.uLodCount, depth.lods.length);
    gl.uniform1fv(u.uLodTicks, Float32Array.from({ length: 8 }, (_, i) => depth.lods[i] ?? 1));
    gl.uniform1i(u.uLod, lod);
    gl.uniform1f(u.uLnMax, DEPTH_LN_MAX);
    gl.uniform2f(u.uLnRange, this.lnLo, this.lnHi);
    gl.uniform3f(u.uSurface, surface[0], surface[1], surface[2]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // Trades inside the visible time span, oldest first.
    const trades = this.store.trades;
    const quantumNs = this.store.quantumNs;
    const headTime = this.store.lastQ + 1 - this.store.baseQ;
    const fromSeq = this.firstTradeAt((this.store.lastQ + 1 - this.spanQuanta - 2) * quantumNs);
    let left = trades.count - fromSeq;
    if (left <= 0) return;
    const buy = hexToRgb(theme.sideBidStrong).map((c) => c / 255);
    const sell = hexToRgb(theme.sideAskStrong).map((c) => c / 255);
    const tu = state.tradeUniforms;
    gl.useProgram(state.tradeProgram);
    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.uniform2f(tu.uPlot, plotW, plotH);
    gl.uniform1f(tu.uHeadTime, headTime);
    gl.uniform1f(tu.uPxPerQuantum, plotW / this.spanQuanta);
    gl.uniform1f(tu.uCenter, this.center);
    gl.uniform1f(tu.uPxPerTick, dpr / this.ticksPerPx);
    const marker = theme.markerSize * dpr;
    gl.uniform1f(tu.uRadiusPerSqrtLot, (FULL_DISC_MARKERS * marker) / 2 / Math.sqrt(FULL_DISC_LOTS));
    gl.uniform2f(tu.uRadiusLimits, marker / 8, (MAX_DISC_MARKERS * marker) / 2);
    gl.uniform3f(tu.uBuy, buy[0], buy[1], buy[2]);
    gl.uniform3f(tu.uSell, sell[0], sell[1], sell[2]);
    gl.uniform3f(tu.uSurface, surface[0], surface[1], surface[2]);
    gl.bindVertexArray(state.tradeVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, state.tradeBuffer);
    let seq = fromSeq;
    while (left > 0) {
      const slot = seq % TRADE_CAPACITY;
      const count = Math.min(left, TRADE_CAPACITY - slot);
      gl.vertexAttribPointer(1, TRADE_STRIDE, gl.FLOAT, false, TRADE_STRIDE * 4, slot * TRADE_STRIDE * 4);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
      seq += count;
      left -= count;
    }
    gl.bindVertexArray(null);
  }

  private priceToY(price: number): number {
    return this.plotHeight / 2 - (price - this.center) / this.ticksPerPx;
  }

  private drawOverlay(): void {
    const ctx = this.ctx;
    const theme = this.theme;
    const store = this.store;
    const fmt = this.fmt;
    const dpr = this.dpr;
    const plotW = this.plotWidth;
    const plotH = this.plotHeight;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);

    const touch = store.touch;
    const total = touch.t.total;
    const pxPerQuantum = plotW / this.spanQuanta;

    // Best bid, best ask and mid as step lines.
    if (total > 0) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, plotW, plotH);
      ctx.clip();
      const first = Math.max(touch.t.first, total - this.spanQuanta - 1);
      // With more quanta than pixels, one point per pixel column is all that can be seen.
      const stride = Math.max(1, Math.floor(1 / pxPerQuantum));
      const pxPerTick = 1 / this.ticksPerPx;
      const series = [
        { ring: touch.bid, colour: theme.sideBidStrong, offset: 0.5, show: true },
        { ring: touch.ask, colour: theme.sideAskStrong, offset: 0.5, show: true },
        { ring: touch.mid, colour: theme.ink1, offset: 0.5, show: pxPerTick >= 3 },
      ];
      ctx.lineWidth = theme.hairline;
      for (const { ring, colour, offset, show } of series) {
        if (!show) continue;
        ctx.strokeStyle = colour;
        ctx.beginPath();
        let pen = false;
        for (let j = first; j < total; j += stride) {
          const value = ring.at(j);
          if (value !== value) {
            pen = false;
            continue;
          }
          const x0 = plotW - (total - j) * pxPerQuantum;
          const y = Math.round(this.priceToY(value + offset)) + 0.5;
          if (pen) ctx.lineTo(x0, y);
          else ctx.moveTo(x0, y);
          ctx.lineTo(x0 + pxPerQuantum * stride, y);
          pen = true;
        }
        ctx.stroke();
      }

      // The perpetual: a dotted line in the secondary ink, through the last print of every quantum. Over the
      // heat every dot sits on a disc of the plot surface, so the line reads on any colour.
      if (store.feed.caps?.reference !== false && store.refs.count > 0) {
        const dot = theme.lineWidth * 1.5;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.setLineDash([theme.dotDash, theme.dotGap + dot]);
        ctx.beginPath();
        let pen = false;
        for (let j = first; j < total; j += stride) {
          const value = touch.ref.at(j);
          if (value !== value) {
            pen = false;
            continue;
          }
          const x = plotW - (total - j - 0.5) * pxPerQuantum;
          const y = this.priceToY(value + 0.5);
          if (pen) ctx.lineTo(x, y);
          else ctx.moveTo(x, y);
          pen = true;
        }
        ctx.strokeStyle = theme.surface1;
        ctx.lineWidth = dot + 2 * theme.hairline;
        ctx.stroke();
        ctx.strokeStyle = theme.seriesReference;
        ctx.lineWidth = dot;
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.lineCap = "butt";
      }
      ctx.restore();
    }

    // Time marks of the session over the plot.
    const headNs = store.timeNs;
    const spanNs = this.spanQuanta * store.quantumNs;
    const marks = marksInWindow(useMarks.getState().marks, headNs - spanNs, headNs, store.feed.feed);
    // Span labels go above the colour scale, which sits in the bottom left corner.
    const scaleInset = this.store.depth ? this.scaleHeight() + theme.space4 : 0;
    drawTimeMarks(ctx, theme, marks, (ns) => plotW - ((headNs - ns) / spanNs) * plotW, { left: 0, top: 0, width: plotW, height: plotH }, this.t, 1, scaleInset, topLegendInset(this.overlay));

    // Axes.
    ctx.fillStyle = theme.surface1;
    const AXIS_WIDTH = theme.axisWidth;
    const AXIS_HEIGHT = theme.axisHeight;
    const tickSize = theme.tickSize;
    const rowH = theme.rowHeight;
    ctx.fillRect(plotW, 0, AXIS_WIDTH, this.height);
    ctx.fillRect(0, plotH, this.width, AXIS_HEIGHT);
    ctx.strokeStyle = theme.axis;
    ctx.lineWidth = theme.hairline;
    ctx.beginPath();
    ctx.moveTo(plotW + 0.5, 0);
    ctx.lineTo(plotW + 0.5, plotH + 0.5);
    ctx.lineTo(0, plotH + 0.5);
    ctx.stroke();

    ctx.font = canvasFont(theme);
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.fillStyle = theme.ink3;
    const tick = store.feed.tick_size;
    const spanTicks = plotH * this.ticksPerPx;
    const step = Math.max(1, niceStep(spanTicks, Math.max(2, Math.floor(plotH / (3 * rowH)))));
    const decimals = Math.max(0, Math.round(-Math.log10(tick)));
    const lowest = this.center - spanTicks / 2;
    const base = store.feed.price_base;
    const mid = touch.mid.last();
    const midY = mid === mid ? Math.min(plotH - rowH / 2, Math.max(rowH / 2, this.priceToY(mid + 0.5))) : Number.NaN;
    for (let p = Math.ceil((base + lowest) / step) * step; p <= base + lowest + spanTicks; p += step) {
      const y = this.priceToY(p - base);
      if (y < rowH / 2 || y > plotH - rowH / 2) continue;
      // The label of the mid takes precedence over a tick label it would cover.
      if (Math.abs(y - midY) < rowH) continue;
      ctx.fillRect(plotW, Math.round(y), tickSize, theme.hairline);
      ctx.fillText(fmt.fixed(p * tick, decimals), plotW + tickSize + theme.space2, y);
    }
    if (mid === mid) {
      const y = midY;
      ctx.fillStyle = theme.surface3;
      ctx.fillRect(plotW + theme.hairline, y - rowH / 2, AXIS_WIDTH - theme.hairline, rowH);
      ctx.fillStyle = theme.ink1;
      ctx.fillText(fmt.fixed(store.priceOf(mid), decimals + 1), plotW + tickSize + theme.space2, y);
    }

    ctx.textAlign = "center";
    ctx.fillStyle = theme.ink3;
    const spanSeconds = (this.spanQuanta * store.quantumNs) / 1e9;
    const timeStep = Math.max(1, niceStep(spanSeconds, Math.max(2, Math.floor(plotW / (1.25 * AXIS_WIDTH)))));
    const headSeconds = store.timeNs / 1e9;
    for (let s = Math.floor(headSeconds / timeStep) * timeStep; s > headSeconds - spanSeconds; s -= timeStep) {
      const x = plotW - ((headSeconds - s) / spanSeconds) * plotW;
      if (x < AXIS_WIDTH / 4 || x > plotW - AXIS_WIDTH / 4 || s < 0) continue;
      ctx.fillRect(Math.round(x), plotH, theme.hairline, tickSize);
      ctx.fillText(fmt.axisTime(s), x, plotH + AXIS_HEIGHT / 2 + theme.hairline);
    }

    this.drawScale(ctx, plotH);
    if (this.pointer && !this.drag) this.drawReadout(ctx, this.pointer.x, this.pointer.y);
  }

  /**
   * The colour scale: both ramps and the quantities at their ends (per price bucket of the resolution in
   * use, in base units).
   */
  /** Height of the box of the colour scale. */
  private scaleHeight(): number {
    const theme = this.theme;
    return 2 * theme.space2 + theme.hairline + theme.rowHeight + 2 * theme.space2;
  }

  private drawScale(ctx: CanvasRenderingContext2D, plotH: number): void {
    const theme = this.theme;
    const fmt = this.fmt;
    if (!this.store.depth) return;
    const pad = theme.space2;
    const bar = theme.space2;
    const w = theme.axisWidth * 2;
    const h = this.scaleHeight();
    const x = theme.space4;
    const y = plotH - theme.space4 - h;
    ctx.fillStyle = theme.scrim;
    ctx.fillRect(x, y, w + 2 * pad, h);
    for (const [ramp, row] of [[theme.heatBid, 0], [theme.heatAsk, 1]] as const) {
      const gradient = ctx.createLinearGradient(x + pad, 0, x + pad + w, 0);
      ramp.forEach((colour, i) => gradient.addColorStop(i / (ramp.length - 1), colour));
      ctx.fillStyle = gradient;
      ctx.fillRect(x + pad, y + pad + row * (bar + theme.hairline), w, bar);
    }
    ctx.font = canvasFont(theme);
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.fillStyle = theme.ink2;
    const text = this.t("panel.heatmap.scale", {
      lo: fmt.compact(this.store.qtyOf(Math.exp(this.lnLo)), 2),
      hi: fmt.compact(this.store.qtyOf(Math.exp(this.lnHi)), 2),
      unit: this.t("unit.base"),
    });
    ctx.fillText(text, x + pad, y + h - pad - theme.rowHeight / 2);
    setCanvasLabels(this.overlay, "heatmap.scale", [{ text, x: x + pad, y: y + h - pad - theme.rowHeight, width: ctx.measureText(text).width, height: theme.rowHeight }]);
  }

  /** Quantity resting at (quantum, price), read back from the history with the shader's own rule. */
  private quantityAt(index: number, price: number): number {
    const depth = this.store.depth!;
    if (index < depth.first || index >= depth.total) return 0;
    const slot = index % depth.capacity;
    const rel = price - depth.meta[slot * DEPTH_META_STRIDE];
    for (let lod = this.preferredLod(); lod < depth.lods.length; lod++) {
      const bucket = Math.floor(rel / depth.lods[lod]) + depth.rows / 2;
      if (bucket >= 0 && bucket < depth.rows) {
        const at = slot * depth.rowBytes + (lod * depth.rows + bucket) * 2;
        return dequantizeDepth(Math.max(depth.data[at], depth.data[at + 1]));
      }
    }
    return 0;
  }

  private drawReadout(ctx: CanvasRenderingContext2D, x: number, y: number): void {
    const plotW = this.plotWidth;
    const plotH = this.plotHeight;
    if (x < 0 || x >= plotW || y < 0 || y >= plotH) return;
    const theme = this.theme;
    const store = this.store;
    const fmt = this.fmt;
    ctx.strokeStyle = theme.crosshair;
    ctx.lineWidth = theme.hairline;
    ctx.beginPath();
    ctx.moveTo(Math.round(x) + 0.5, 0);
    ctx.lineTo(Math.round(x) + 0.5, plotH);
    ctx.moveTo(0, Math.round(y) + 0.5);
    ctx.lineTo(plotW, Math.round(y) + 0.5);
    ctx.stroke();

    const total = store.touch.t.total;
    const index = total - 1 - Math.floor(((plotW - x) / plotW) * this.spanQuanta);
    const price = Math.floor(this.center + (plotH / 2 - y) * this.ticksPerPx);
    const decimals = Math.max(0, Math.round(-Math.log10(store.feed.tick_size)));
    const qty = index >= 0 ? this.quantityAt(index, price) : 0;
    const params = {
      time: fmt.clock((store.baseQ + index + 1) * store.quantumNs, 1),
      price: fmt.fixed(store.priceOf(price), decimals),
      qty: fmt.compact(store.qtyOf(qty), 3),
      unit: this.t("unit.base"),
    };
    const text = qty > 0 ? this.t("panel.heatmap.readout", params) : this.t("panel.heatmap.readoutEmpty", params);
    drawValueBox(ctx, theme, text, x, y, plotW, plotH);
  }

  private localPoint(event: MouseEvent): { x: number; y: number } {
    const rect = this.container.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  }

  private readonly onWheel = (event: WheelEvent): void => {
    event.preventDefault();
    this.zoomBy(Math.exp(-event.deltaY * 0.0015), this.localPoint(event).y);
  };

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) return;
    this.overlay.setPointerCapture(event.pointerId);
    this.drag = { y: event.clientY, center: this.center };
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    this.pointer = this.localPoint(event);
    if (this.drag) {
      const moved = event.clientY - this.drag.y;
      if (this.follow && Math.abs(moved) > 3) {
        this.follow = false;
        this.callbacks.onFollowChange(false);
      }
      if (!this.follow) {
        this.center = this.drag.center + moved * this.ticksPerPx;
        this.centerGoal = this.center;
      }
    }
    this.dirty = true;
  };

  private readonly onPointerUp = (event: PointerEvent): void => {
    this.overlay.releasePointerCapture(event.pointerId);
    this.drag = null;
    this.dirty = true;
  };

  private readonly onPointerLeave = (): void => {
    this.pointer = null;
    this.dirty = true;
  };

  private readonly onDoubleClick = (): void => {
    this.follow = true;
    const mid = this.store.touch.mid.last();
    if (mid === mid) this.centerGoal = mid;
    this.callbacks.onFollowChange(true);
    this.dirty = true;
  };
}
