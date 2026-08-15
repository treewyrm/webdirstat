// Pure rendering + geometry helpers extracted from MapTreemap.vue. Everything here is
// stateless with respect to the component (no reactive Vue state, no camera/index
// closures): each function takes the canvas context plus whatever geometry, node, and
// style it needs, so the component's draw loop stays the only place that reads the
// live camera/settings. The one exception is the cushion sprite, a process-wide cache.

import { zoomIdentity, type ZoomTransform } from "d3-zoom";
import { REMAINDER_TILE_COLOR } from "../utils/color";
import type { WorldNode } from "../treemap/layout";

// Camera scale clamp, shared by the zoom behavior's scaleExtent and fly-to targeting.
export const MIN_SCALE = 0.05;
export const MAX_SCALE = 5_000_000;

// Below these on-screen sizes a tile shows no text label. Exported so the collect walk can gate
// label geometry at collection time rather than pushing rects the paint pass would discard.
export const LABEL_MIN_W = 44;
export const LABEL_MIN_H = 15;

/**
 * The one font every label uses. The draw loop assigns it once per frame — assigning `font`
 * re-parses the CSS font shorthand, so doing it per label was pure overhead. `drawLabel` relies
 * on the caller having set it; its own save/restore keeps the clip from leaking, not the font.
 */
export const LABEL_FONT = "11px sans-serif";

/**
 * A growable flat rect buffer: x, y, w, h interleaved, reused across frames so a steady-state
 * frame allocates nothing.
 *
 * `Float64Array`, not `Float32Array`: at `MAX_SCALE` a partially-visible tile's screen x can reach
 * ~-1e9, where float32 spacing is ~64 units — enough to visibly shift a rect.
 */
export class RectBuf {
  data = new Float64Array(4 * 4096);
  len = 0;

  reset(): void {
    this.len = 0;
  }

  /** Appends a rect and returns its slot index (so a caller can revise it later). */
  push(x: number, y: number, w: number, h: number): number {
    const i = this.len * 4;
    if (i + 4 > this.data.length) {
      const next = new Float64Array(this.data.length * 2);
      next.set(this.data);
      this.data = next;
    }
    const d = this.data;
    d[i] = x;
    d[i + 1] = y;
    d[i + 2] = w;
    d[i + 3] = h;
    return this.len++;
  }

  /** Blanks slot `i` so the paint pass skips it (used to retract a speculative rect). */
  blank(i: number): void {
    this.data[i * 4 + 2] = 0;
  }
}

/**
 * Interned tile colors. The whole point of batching is that consecutive `fillRect`s sharing one
 * `fillStyle` let Skia merge them into a single GPU draw; alternating style/fill/stroke per tile
 * (what the old loop did) defeats that batcher on every tile. Interning maps each distinct CSS
 * color to a dense integer key so the collect walk can bucket rects without string work.
 *
 * Bucket count stays small in practice: "type" mode has <=16 colors, "folder" mode is bounded by
 * the visible parent folders, and "age" mode is quantized (see AGE_STEPS in utils/color).
 */
const colorKeys = new Map<string, number>();
const colorCss: string[] = [];
const fillBuckets: RectBuf[] = [];
/** Keys touched this frame, so painting costs O(used) rather than O(all colors ever seen). */
const usedKeys: number[] = [];

export function keyForColor(css: string): number {
  let key = colorKeys.get(css);
  if (key === undefined) {
    key = colorCss.length;
    colorKeys.set(css, key);
    colorCss.push(css);
    if (!fillBuckets[key]) fillBuckets[key] = new RectBuf();
  }
  return key;
}

/**
 * Drops the interned table when the color settings change. Safe to reindex from 0 because the
 * buckets are drained at the end of every paint, so none of them is holding stale rects.
 */
export function resetColorTable(): void {
  colorKeys.clear();
  colorCss.length = 0;
}

/** Adds a leaf's fill rect to its color's bucket. */
export function pushFill(key: number, x: number, y: number, w: number, h: number): void {
  const buf = fillBuckets[key]!;
  if (buf.len === 0) usedKeys.push(key);
  buf.push(x, y, w, h);
}

/**
 * One frame's collected geometry. The draw loop walks the world tree once filling these, then
 * `paintBatch` replays them in a fixed pass order — see the pass table in
 * docs/issues/0004-canvas-draw-batching.md.
 */
export const batch = {
  /** Directory rects painted *under* their children, so culled sub-pixel tiles leave no hole. */
  backings: new RectBuf(),
  backingKeys: [] as number[],
  shimmers: new RectBuf(),
  shimmerNodes: [] as WorldNode[],
  remainders: new RectBuf(),
  cushions: new RectBuf(),
  borders: new RectBuf(),
  labels: new RectBuf(),
  labelNodes: [] as WorldNode[],
  dirFrames: new RectBuf(),
  dirNodes: [] as WorldNode[],

  reset(): void {
    this.backings.reset();
    this.backingKeys.length = 0;
    this.shimmers.reset();
    this.shimmerNodes.length = 0;
    this.remainders.reset();
    this.cushions.reset();
    this.borders.reset();
    this.labels.reset();
    this.labelNodes.length = 0;
    this.dirFrames.reset();
    this.dirNodes.length = 0;
  },
};

const DASH_3_3 = [3, 3];
const EMPTY_DASH: number[] = [];

/**
 * Last frame's paint counts. Filled by `paintBatch` from the buffers it is already walking, so
 * gathering them costs nothing in the collect loop and needs no flag. `styleSets` vs `fills` is
 * the number that matters: the whole rework exists to make the first far smaller than the second,
 * because a run of fillRects sharing one fillStyle is what Skia can merge into a single GPU draw.
 */
export const paintStats = {
  fills: 0,
  styleSets: 0,
  backings: 0,
  borderSegs: 0,
  cushions: 0,
  labels: 0,
  dirFrames: 0,
  remainders: 0,
};

/**
 * Replays the collected frame. Pass order preserves each tile's own fill -> cushion -> border ->
 * label sequence; reordering *across* tiles is sound because squarified siblings are disjoint
 * (see the correctness notes in docs/issues/0004). Directory frames are replayed in the order they
 * were collected (post-order) because a parent's header strip overlaps its children and must stay
 * on top of them.
 */
export function paintBatch(ctx: CanvasRenderingContext2D, dpr: number): void {
  const b = batch;
  let fills = 0;
  let backingsDrawn = 0;

  // (a) Directory backings, in collection (pre-order) order so a nested directory paints over its
  // ancestor. Run-length the fillStyle instead of bucketing: bucketing would reorder these and
  // break the nesting in "folder" color mode, where nested directories differ in hue.
  let lastKey = -1;
  for (let i = 0; i < b.backings.len; i++) {
    const o = i * 4;
    const d = b.backings.data;
    if (d[o + 2] === 0) continue; // retracted: nothing was culled under this directory
    const key = b.backingKeys[i]!;
    if (key !== lastKey) {
      ctx.fillStyle = colorCss[key]!;
      lastKey = key;
    }
    ctx.fillRect(d[o]!, d[o + 1]!, d[o + 2]!, d[o + 3]!);
    backingsDrawn++;
  }

  // (b) Shimmer placeholders for directories whose interior hasn't arrived yet.
  for (let i = 0; i < b.shimmers.len; i++) {
    const o = i * 4;
    const d = b.shimmers.data;
    drawShimmer(ctx, d[o]!, d[o + 1]!, d[o + 2]!, d[o + 3]!, b.shimmerNodes[i]!);
  }

  // (c) The win: one fillStyle per distinct color, then a pure run of fillRects.
  for (const key of usedKeys) {
    const buf = fillBuckets[key]!;
    ctx.fillStyle = colorCss[key]!;
    const d = buf.data;
    for (let i = 0, n = buf.len * 4; i < n; i += 4) ctx.fillRect(d[i]!, d[i + 1]!, d[i + 2]!, d[i + 3]!);
    fills += buf.len;
    buf.reset();
  }
  paintStats.fills = fills;
  paintStats.styleSets = usedKeys.length;
  paintStats.backings = backingsDrawn;
  paintStats.borderSegs = b.borders.len;
  paintStats.cushions = b.cushions.len;
  paintStats.labels = b.labels.len;
  paintStats.dirFrames = b.dirFrames.len;
  paintStats.remainders = b.remainders.len;
  usedKeys.length = 0;

  // (d) Remainder aggregates: one fill run, then one dashed path for all their outlines.
  if (b.remainders.len) {
    const d = b.remainders.data;
    const n = b.remainders.len * 4;
    ctx.fillStyle = REMAINDER_TILE_COLOR;
    for (let i = 0; i < n; i += 4) ctx.fillRect(d[i]!, d[i + 1]!, d[i + 2]!, d[i + 3]!);
    ctx.strokeStyle = "rgba(255,255,255,0.12)";
    ctx.lineWidth = 1;
    ctx.setLineDash(DASH_3_3);
    ctx.beginPath();
    for (let i = 0; i < n; i += 4) ctx.rect(d[i]! + 0.5, d[i + 1]! + 0.5, d[i + 2]! - 1, d[i + 3]! - 1);
    ctx.stroke();
    ctx.setLineDash(EMPTY_DASH);
  }

  // (e) Cushion overlays: a run of drawImage with no state changes between them.
  if (b.cushions.len) {
    const sprite = cushionSprite();
    const d = b.cushions.data;
    for (let i = 0, n = b.cushions.len * 4; i < n; i += 4) {
      ctx.drawImage(sprite, d[i]!, d[i + 1]!, d[i + 2]!, d[i + 3]!);
    }
  }

  // (f) Every leaf seam in one path, one stroke. Leaf borders are collinear end-to-end and never
  // overlap, so a single coverage mask composites identically to N separate strokes.
  if (b.borders.len) {
    ctx.strokeStyle = "rgba(0,0,0,0.5)";
    ctx.lineWidth = 1 / dpr;
    ctx.beginPath();
    const d = b.borders.data;
    for (let i = 0, n = b.borders.len * 4; i < n; i += 4) {
      const x = d[i]!;
      const y = d[i + 1]!;
      const lx = crisp(x, dpr);
      const ty = crisp(y, dpr);
      ctx.moveTo(lx, y);
      ctx.lineTo(lx, y + d[i + 3]!); // left edge
      ctx.moveTo(x, ty);
      ctx.lineTo(x + d[i + 2]!, ty); // top edge
    }
    ctx.stroke();
  }

  // (g) Labels. Font is set once per frame by the caller; only the clip needs save/restore.
  ctx.fillStyle = "rgba(255,255,255,0.9)";
  for (let i = 0; i < b.labels.len; i++) {
    const o = i * 4;
    const d = b.labels.data;
    ctx.save();
    ctx.beginPath();
    ctx.rect(d[o]!, d[o + 1]!, d[o + 2]!, d[o + 3]!);
    ctx.clip();
    ctx.fillText(b.labelNodes[i]!.name, d[o]! + 3, d[o + 1]! + 11);
    ctx.restore();
  }

  // (h) Directory frames last, in collected post-order: a parent's header strip overlaps its
  // children and dims a nested child's header label, so this order is load-bearing.
  for (let i = 0; i < b.dirFrames.len; i++) {
    const o = i * 4;
    const d = b.dirFrames.data;
    drawDirFrame(ctx, d[o]!, d[o + 1]!, d[o + 2]!, d[o + 3]!, b.dirNodes[i]!, dpr);
  }
}

/** Split `items` into consecutive chunks of at most `size`. */
export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Snap a CSS-space coordinate to a device-pixel center so a 1/dpr line stays crisp. */
export function crisp(coord: number, dpr: number): number {
  return (Math.round(coord * dpr) + 0.5) / dpr;
}

/**
 * Snap a CSS-space coordinate to a device-pixel *boundary*. Applied to tile edges (not widths) so
 * two abutting tiles resolve to the identical shared boundary: no gap, no overlap, and no
 * antialiasing along the seam.
 *
 * That last point is what makes the batched paint order provably equivalent to the old
 * tile-at-a-time order. Unsnapped, abutting rects at fractional coordinates both partially cover
 * the boundary device pixel, and partial-coverage compositing is order-dependent — so reordering
 * fills would shift seam pixels. Snapped, coverage is all-or-nothing and order cannot matter.
 * Pixel-aligned rects also take Skia's cheaper non-antialiased path.
 */
export function snap(coord: number, dpr: number): number {
  return Math.round(coord * dpr) / dpr;
}

/**
 * Camera transform that cover-fits `node` into the cw×ch viewport. Cover-fit (max
 * ratio), not fit-inside (min): the target must fully *contain* the viewport to become
 * the current folder. `cover` adds a hair of overscan so float rounding doesn't leave
 * the viewport a pixel outside the folder rect.
 */
export function targetTransformFor(node: WorldNode, cw: number, ch: number, cover: number): ZoomTransform {
  const nodeW = node.x1 - node.x0;
  const nodeH = node.y1 - node.y0;
  const k = Math.max(MIN_SCALE, Math.min(MAX_SCALE, cover * Math.max(cw / nodeW, ch / nodeH)));
  const cx = (node.x0 + node.x1) / 2;
  const cy = (node.y0 + node.y1) / 2;
  return zoomIdentity.translate(cw / 2 - k * cx, ch / 2 - k * cy).scale(k);
}

// Built once, reused for every shaded tile: a soft top-left specular highlight plus
// all-edge darkening that reads as a raised pillow when stretched over any tile. It's
// color-independent (pure white/black alpha), so it composes over the flat base fill
// with source-over and needs no per-color cache.
let cushionCanvas: HTMLCanvasElement | null = null;
export function cushionSprite(): HTMLCanvasElement {
  if (cushionCanvas) return cushionCanvas;
  const s = 128;
  const c = document.createElement("canvas");
  c.width = s;
  c.height = s;
  const g = c.getContext("2d")!;
  // Edge shadow: dark toward the rim so the tile appears to bulge upward.
  const edge = g.createRadialGradient(s / 2, s / 2, s * 0.12, s / 2, s / 2, s * 0.72);
  edge.addColorStop(0, "rgba(0,0,0,0)");
  edge.addColorStop(1, "rgba(0,0,0,0.32)");
  g.fillStyle = edge;
  g.fillRect(0, 0, s, s);
  // Specular highlight offset toward a fixed top-left light.
  const spec = g.createRadialGradient(s * 0.32, s * 0.3, 0, s * 0.32, s * 0.3, s * 0.62);
  spec.addColorStop(0, "rgba(255,255,255,0.35)");
  spec.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = spec;
  g.fillRect(0, 0, s, s);
  cushionCanvas = c;
  return cushionCanvas;
}

export function drawLabel(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  node: WorldNode,
  color = "rgba(255,255,255,0.9)",
): void {
  if (w < LABEL_MIN_W || h < LABEL_MIN_H) return;
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  ctx.fillStyle = color;
  ctx.fillText(node.name, x + 3, y + 11);
  ctx.restore();
}

/**
 * Separator drawn on a tile's top and left edges only. A boundary shared by two
 * adjacent tiles is thus painted once (by the lower/right neighbor), not twice —
 * so no doubled 2px seam. A directory's outer right/bottom edge is covered by its
 * `drawDirFrame` rect; the map's outermost edge is the canvas edge. Coordinates are
 * snapped to device pixels (`lineWidth = 1/dpr`) so each seam is one crisp device pixel.
 */
export function drawTileBorder(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  dpr: number,
): void {
  const lx = crisp(x, dpr);
  const ty = crisp(y, dpr);
  ctx.strokeStyle = "rgba(0,0,0,0.5)";
  ctx.lineWidth = 1 / dpr;
  ctx.beginPath();
  ctx.moveTo(lx, y);
  ctx.lineTo(lx, y + h); // left edge
  ctx.moveTo(x, ty);
  ctx.lineTo(x + w, ty); // top edge
  ctx.stroke();
}

export function drawDirFrame(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  node: WorldNode,
  dpr: number,
): void {
  // Same top+left, device-pixel seam as leaf tiles, so a folder's border is a single
  // crisp pixel too — no doubled seam against a sibling folder's frame or its own tiles.
  drawTileBorder(ctx, x, y, w, h, dpr);
  // A slim header strip with the folder name so nesting stays legible.
  if (w > 60 && h > 22) {
    ctx.fillStyle = "rgba(0,0,0,0.35)";
    ctx.fillRect(x + 1, y + 1, w - 2, 14);
    drawLabel(ctx, x, y, w, 15, node, "rgba(255,255,255,0.85)");
  }
}

export function drawShimmer(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  node: WorldNode,
): void {
  ctx.fillStyle = "#2c313c";
  ctx.fillRect(x, y, w, h);
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  // A translucent band panning left→right on a loop.
  const span = w + 160;
  const bandX = x - 80 + ((performance.now() / 900) % 1) * span;
  const grad = ctx.createLinearGradient(bandX - 80, 0, bandX + 80, 0);
  grad.addColorStop(0, "rgba(255,255,255,0)");
  grad.addColorStop(0.5, "rgba(255,255,255,0.10)");
  grad.addColorStop(1, "rgba(255,255,255,0)");
  ctx.fillStyle = grad;
  ctx.fillRect(x, y, w, h);
  ctx.restore();
  drawLabel(ctx, x, y, w, h, node, "rgba(255,255,255,0.55)");
}
