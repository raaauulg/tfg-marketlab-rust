// GLSL of the heat map.

/** A single triangle that covers the viewport; no vertex buffer needed. */
export const FULLSCREEN_VERTEX = `#version 300 es
const vec2 CORNERS[3] = vec2[3](vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
void main() {
  gl_Position = vec4(CORNERS[gl_VertexID], 0.0, 1.0);
}
`;

/**
 * Depth over time. Every fragment maps to (quantum, price); the quantum picks a row of the ring texture and
 * the price a bucket inside the window that row is centred on. The finest resolution that both suits the
 * zoom and covers the price is used, so old rows whose mid was elsewhere fall back to coarser buckets
 * instead of going blank.
 */
export const DEPTH_FRAGMENT = `#version 300 es
precision highp float;
precision highp int;

uniform highp sampler2D uDepth;  // RG8, x = lod * rows + bucket, y = ring slot; r = bids, g = asks
uniform highp sampler2D uMeta;   // RGBA32F, y = ring slot; r = centre price of the row
uniform highp sampler2D uLut;    // RGBA8 256 x 2; row 0 bids, row 1 asks
uniform vec2 uPlot;              // plot size, device pixels
uniform float uHead;             // index of the newest quantum
uniform float uFirst;            // index of the oldest quantum on the GPU
uniform float uCapacity;         // ring slots on the GPU
uniform float uQuantaPerPx;
uniform float uCenter;           // price at the vertical middle of the plot
uniform float uTicksPerPx;
uniform int uRows;
uniform int uLodCount;
uniform float uLodTicks[8];
uniform int uLod;                // resolution that suits the zoom
uniform float uLnMax;            // ln(quantity) of byte 255
uniform vec2 uLnRange;           // ln(quantity) drawn with the first and with the last colour
uniform vec3 uSurface;

out vec4 outColor;

void main() {
  vec2 px = gl_FragCoord.xy;
  float q = uHead - floor((uPlot.x - px.x) * uQuantaPerPx);
  if (q < uFirst || q > uHead) {
    outColor = vec4(uSurface, 1.0);
    return;
  }
  int slot = int(mod(q, uCapacity));
  float center = texelFetch(uMeta, ivec2(0, slot), 0).r;
  float rel = uCenter + (px.y - 0.5 * uPlot.y) * uTicksPerPx - center;
  float halfRows = float(uRows / 2);
  vec2 cell = vec2(0.0);
  float ticks = 1.0;
  for (int lod = uLod; lod < uLodCount; lod++) {
    ticks = uLodTicks[lod];
    float bucket = floor(rel / ticks) + halfRows;
    if (bucket >= 0.0 && bucket < float(uRows)) {
      cell = texelFetch(uDepth, ivec2(lod * uRows + int(bucket), slot), 0).rg * 255.0;
      break;
    }
  }
  float level = max(cell.r, cell.g);
  if (level < 0.5) {
    outColor = vec4(uSurface, 1.0);
    return;
  }
  // Bucket totals become a density at the preferred resolution, so mixed resolutions share one scale.
  float lnq = (level - 1.0) / 254.0 * uLnMax + log(uLodTicks[uLod] / ticks);
  float t = clamp((lnq - uLnRange.x) / (uLnRange.y - uLnRange.x), 0.0, 1.0);
  // Any resting quantity stays faintly visible: the scale starts a few entries above the surface.
  int index = 14 + int(t * 241.0);
  outColor = vec4(texelFetch(uLut, ivec2(index, cell.r >= cell.g ? 0 : 1), 0).rgb, 1.0);
}
`;

/** Trades as instanced discs: one instance per trade, (time in quanta, price, lots, aggressor). */
export const TRADE_VERTEX = `#version 300 es
precision highp float;

layout(location = 0) in vec2 aCorner;
layout(location = 1) in vec4 aTrade;

uniform vec2 uPlot;             // device pixels
uniform float uHeadTime;        // time at the right edge, in quanta
uniform float uPxPerQuantum;    // device pixels
uniform float uCenter;
uniform float uPxPerTick;       // device pixels
uniform float uRadiusPerSqrtLot; // device pixels
uniform vec2 uRadiusLimits;     // device pixels

out vec2 vOffset;
out float vRadius;
out float vSide;

void main() {
  float radius = clamp(uRadiusPerSqrtLot * sqrt(aTrade.z), uRadiusLimits.x, uRadiusLimits.y);
  float reach = radius + 2.0;
  vec2 center = vec2(
    uPlot.x - (uHeadTime - aTrade.x) * uPxPerQuantum,
    0.5 * uPlot.y + (aTrade.y + 0.5 - uCenter) * uPxPerTick
  );
  vOffset = aCorner * reach;
  vRadius = radius;
  vSide = aTrade.w;
  gl_Position = vec4((center + vOffset) / uPlot * 2.0 - 1.0, 0.0, 1.0);
}
`;

export const TRADE_FRAGMENT = `#version 300 es
precision highp float;

uniform vec3 uBuy;
uniform vec3 uSell;
uniform vec3 uSurface;

in vec2 vOffset;
in float vRadius;
in float vSide;

out vec4 outColor;

void main() {
  float d = length(vOffset);
  // A ring in the surface colour around every disc keeps overlapping trades apart.
  float outer = 1.0 - smoothstep(vRadius + 0.5, vRadius + 1.5, d);
  if (outer <= 0.0) discard;
  float inner = 1.0 - smoothstep(vRadius - 0.75, vRadius + 0.25, d);
  vec3 fill = vSide > 0.0 ? uBuy : uSell;
  outColor = vec4(mix(uSurface, fill, inner), outer * mix(0.75, 0.92, inner));
}
`;
