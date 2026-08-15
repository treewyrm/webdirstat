<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { select } from "d3-selection";
import { zoom, zoomIdentity, type D3ZoomEvent, type ZoomBehavior, type ZoomTransform } from "d3-zoom";
import type { TreeBatchNode, TreeChild, TreeSlice } from "@webdirstat/shared";
import { fetchTreeBatch } from "../api";
import { fillFor, type AgeBounds, type ColorMode } from "../utils/color";
import { useDisplaySettings } from "../composables/useDisplaySettings";
import { useSelection } from "../composables/useSelection";
import type { TargetMode, Tool } from "./TileToolbar.vue";
import { indexById, layoutInto, makeRoot, type WorldNode } from "../treemap/layout";
import {
  batch,
  chunk,
  keyForColor,
  LABEL_FONT,
  LABEL_MIN_H,
  LABEL_MIN_W,
  MAX_SCALE,
  MIN_SCALE,
  paintBatch,
  paintStats,
  pushFill,
  resetColorTable,
  snap,
  targetTransformFor,
} from "./MapTreemap.draw";

const { settings } = useDisplaySettings();
const selection = useSelection();

const props = defineProps<{
  rootId: string;
  seed: TreeSlice;
  highlightId?: number | null;
  /** The world root's path relative to the configured root; "" = full root (feature 0016). */
  basePath?: string;
  /** Canvas interaction tool (feature 0019): Navigate pans, Marquee draws a box. */
  tool?: Tool;
  /** What a click/marquee marks (feature 0019): file leaves vs. enclosing folders. */
  targetMode?: TargetMode;
}>();
const emit = defineEmits<{
  focus: [
    {
      chain: Array<{ id: number; name: string; path: string }>;
      children: TreeChild[];
      size: number;
      remainder?: { count: number; bytes: number };
    },
  ];
  hover: [WorldNode | null];
  stale: [];
  agebounds: [AgeBounds | null];
  /** Shift-click a solid directory tile: scope the view to it (root-relative path). */
  scope: [string];
  /** A transient selection message (feature 0019), e.g. the Files-mode bulk-cap refusal. */
  notify: [string];
}>();

const tool = () => props.tool ?? "navigate";
/** Either marquee tool is active (vs. Navigate) — gates the box gesture, cursor, space-pan. */
const isMarquee = () => tool() !== "navigate";
/**
 * How the marquee hit-tests tiles (feature 0019): `contain` grabs only tiles the box
 * fully encloses; `touch` grabs any tile the box overlaps. Only the dedicated
 * `marquee-touch` tool is touch; Navigate's shift-drag marquee stays contain.
 */
const hitMode = (): "contain" | "touch" => (tool() === "marquee-touch" ? "touch" : "contain");
const targetMode = () => props.targetMode ?? "files";
/** Files-mode marquee upper bound (feature 0019, open question): refuse rather than mark thousands. */
const FILES_MARQUEE_CAP = 500;

// LOD + interaction tuning.
// One budget constant (issue 0003): a tile smaller than this on either side isn't worth
// its own rectangle. It gates both directory expansion *and* the camera-derived fold
// threshold. Note the bound it implies — live tile count <= canvasArea / MIN_TILE_PX^2 — only
// holds when the `screenBudget` display setting is ON, and that ships OFF (see issue 0003). With
// it off a directory shows every child up to BATCH_LIMIT regardless of on-screen size, which is
// why the draw path has to defend itself with MIN_DRAW_PX below (issue 0004).
const MIN_TILE_PX = 16;
// Smallest drawn tile, in *device* pixels. Anything below this cannot be told apart from its
// neighbours, so it is dropped and the enclosing directory's backing fill shows instead.
const MIN_DRAW_PX = 1;
const PLAN_DEBOUNCE = 120;
const FLY_MS = 450;
const FLY_COVER = 1.03; // descend fills the viewport with the target (folder ⊇ viewport) so it becomes the current folder
const SPINE_DEPTH = 3;
// Hard per-level row cap (server MAX_LIMIT). The camera-derived minSize normally folds a
// directory well under this; the cap only bites one with >1000 above-threshold children
// (a screenful of medium tiles), whose surplus still falls into the remainder.
const BATCH_LIMIT = 1000;
// Refetch a loaded directory only when the camera wants detail at least this many times
// finer than it was last fetched at — hysteresis, so a small zoom never re-lays-out.
const REFETCH_RATIO = 2;
const LOAD_CAP = 600;
const MAX_BATCH_REQUESTS = 64; // server rejects a batch with more requests than this (POST /api/tree/batch)

const wrapperRef = ref<HTMLDivElement | null>(null);
const canvasRef = ref<HTMLCanvasElement | null>(null);

let worldRoot: WorldNode | null = null;
let index = new Map<number, WorldNode>();
let transform: ZoomTransform = zoomIdentity;
let zoomBehavior: ZoomBehavior<HTMLCanvasElement, unknown> | null = null;
let cw = 0;
let ch = 0;
let dpr = 1;
let frame = 0;
// Cached once in onMounted: `getContext` re-validates its arguments and does a map lookup, and
// the old code called it every frame. `measure()` reassigns `canvas.width`, which resets context
// *state* but not the context *object*, and `draw()` re-applies `setTransform`, so this is safe.
let ctx2d: CanvasRenderingContext2D | null = null;

// Running [oldest, newest] mtime across every tile the client has laid out, which
// normalises the age color ramp (feature 0011). Widens as more tiles load; the map
// emits the bounds so App can draw the gradient legend.
let ageMin = Infinity;
let ageMax = -Infinity;

const pending = new Set<number>();
// Directories the user explicitly revealed by clicking their remainder tile (issue
// 0003): fetched at minSize 0 so every child shows, overriding the camera-derived fold.
// Reset on reseed (a new generation invalidates the ids).
const unfolded = new Set<number>();
// The minSize each loaded directory was last fetched at (issue 0003). Drives the refine
// decision: re-fetch a directory only when the camera now wants detail REFETCH_RATIO x
// finer than this. Cleared on reseed; an entry is dropped when its interior is evicted.
const fetchedMinSize = new Map<number, number>();
let fetchController: AbortController | null = null;
let planTimer: ReturnType<typeof setTimeout> | null = null;
let drawScheduled = false;
let drewShimmer = false;
let resizeObserver: ResizeObserver | undefined;
let flyRaf: number | null = null;

// --- selection / marquee (feature 0019) ---
/** In-progress marquee box in *screen* coords, or null when not dragging one. */
let marquee: { x0: number; y0: number; x1: number; y1: number; mode: "add" | "subtract" } | null = null;
/** The gesture that armed on mousedown but hasn't crossed the drag threshold yet. */
let armed: { x: number; y: number; mode: "add" | "subtract" } | null = null;
/** Set once a marquee drag actually moved, so the trailing `click` is swallowed. */
let suppressClick = false;
/** Spacebar held → in Marquee mode, drag pans (drawing-app convention). */
let spaceDown = false;
/** Theme accent/danger sampled once, for the selection wash + marquee preview. */
let accentColor = "#4c8dff";
let dangerColor = "#e5484d";

// --- lifecycle ---

onMounted(() => {
  const canvas = canvasRef.value!;
  ctx2d = canvas.getContext("2d");
  measure();
  const styles = getComputedStyle(canvas);
  accentColor = styles.getPropertyValue("--accent").trim() || accentColor;
  dangerColor = styles.getPropertyValue("--danger").trim() || dangerColor;
  zoomBehavior = zoom<HTMLCanvasElement, unknown>()
    .scaleExtent([MIN_SCALE, MAX_SCALE])
    // Pan only for non-marquee gestures; wheel always zooms. A marquee gesture (see
    // `marqueeModeFor`) is drawn by our own handlers instead, so d3 must not grab it.
    .filter((event) => {
      if (event.type === "wheel") return true;
      if (event.type === "dblclick") return false;
      if (typeof event.button === "number" && event.button !== 0) return false;
      return marqueeModeFor(event as MouseEvent) === null;
    })
    .on("zoom", onZoom);
  select(canvas).call(zoomBehavior);
  canvas.addEventListener("mousemove", onMouseMove);
  canvas.addEventListener("mouseleave", () => {
    lastHover = null; // so re-entering onto the same tile emits again
    emit("hover", null);
  });
  canvas.addEventListener("mousedown", onMarqueeDown);
  canvas.addEventListener("click", onClick);
  window.addEventListener("mousemove", onMarqueeMove);
  window.addEventListener("mouseup", onMarqueeUp);
  window.addEventListener("keydown", onKey);
  window.addEventListener("keyup", onKey);
  resizeObserver = new ResizeObserver(onResize);
  if (wrapperRef.value) resizeObserver.observe(wrapperRef.value);
  reseed();
});

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  fetchController?.abort();
  if (planTimer) clearTimeout(planTimer);
  if (flyRaf) cancelAnimationFrame(flyRaf);
  window.removeEventListener("mousemove", onMarqueeMove);
  window.removeEventListener("mouseup", onMarqueeUp);
  window.removeEventListener("keydown", onKey);
  window.removeEventListener("keyup", onKey);
});

function onKey(event: KeyboardEvent): void {
  if (event.code !== "Space") return;
  // Space pans in Marquee mode; swallow its default (page scroll) only while relevant.
  spaceDown = event.type === "keydown";
  if (isMarquee()) event.preventDefault();
}

// Reseed whenever the root slice identity changes (new root or new generation).
watch(() => props.seed, reseed);

// Toggling screen-budget folding (issue 0003) changes the per-directory fold threshold,
// so re-lay-out from the seed and re-plan tiles under the new mode (camera is retained).
watch(() => settings.screenBudget, reseed);

// Flat/Shaded is a pure rendering-layer change — just repaint, no refetch/relayout.
watch(() => settings.shaded, scheduleDraw);

// List-row hover (feature 0012) is a pure overlay repaint — coalesce into the RAF.
watch(() => props.highlightId, scheduleDraw);

// The selection wash (feature 0019) is a pure overlay repaint; ops replace the marks
// array on every real change, so this fires exactly when the wash needs redrawing. We
// snapshot the marks into a plain Set here (not per draw): the wash walks the whole
// laid-out tree every frame, and `selection.has` is an O(marks) scan over a *reactive*
// proxy array — so reading it per node made each pan/zoom frame O(nodes x marks) with
// proxy-getter overhead. The Set makes the per-node lookup O(1) and proxy-free.
let markedPaths = new Set<string>();
watch(
  () => selection.marksFor(props.rootId),
  (paths) => {
    markedPaths = new Set(paths);
    scheduleDraw();
  },
  { immediate: true },
);

// Type/Age color mode is also a pure repaint; re-emit bounds so the legend is ready.
watch(
  () => settings.colorMode,
  () => {
    bumpColorEpoch(); // every tile's cached fill is now wrong
    emit("agebounds", ageBounds());
    scheduleDraw();
  },
);

/** The current age bounds, or null until at least one tile with an mtime has loaded. */
function ageBounds(): AgeBounds | null {
  return ageMax >= ageMin ? { min: ageMin, max: ageMax } : null;
}

/** Widen the running mtime bounds over a freshly laid-out level; emit if they moved. */
function noteAgeBounds(rows: TreeChild[]): void {
  let changed = false;
  for (const row of rows) {
    if (row.mtimeMs == null) continue;
    if (row.mtimeMs < ageMin) (ageMin = row.mtimeMs), (changed = true);
    if (row.mtimeMs > ageMax) (ageMax = row.mtimeMs), (changed = true);
  }
  if (changed) {
    emit("agebounds", ageBounds());
    // Only the age ramp is normalised by these bounds, so only that mode's cached fills go stale.
    if (settings.colorMode === "age") {
      bumpColorEpoch();
      scheduleDraw();
    }
  }
}

function measure(): void {
  const wrapper = wrapperRef.value!;
  const canvas = canvasRef.value!;
  dpr = window.devicePixelRatio || 1;
  cw = wrapper.clientWidth;
  ch = wrapper.clientHeight;
  canvas.width = Math.round(cw * dpr);
  canvas.height = Math.round(ch * dpr);
  canvas.style.width = `${cw}px`;
  canvas.style.height = `${ch}px`;
}

// Identifies the tree currently laid out, so reseed can tell a genuinely new tree
// (new root/generation → reset camera) from a same-tree re-seed (e.g. changing the
// fold threshold → keep the camera).
let renderedKey: string | null = null;

function reseed(): void {
  fetchController?.abort();
  pending.clear();
  unfolded.clear();
  fetchedMinSize.clear();
  // Same root+generation means the directory framing is identical (only interiors
  // re-fold, feature 0013), so retain the camera instead of snapping to identity and
  // throwing away the user's zoom. A real new root/generation resets the view.
  // The scope base is part of the tree's identity: re-scoping to a subfolder is a
  // genuinely different world, so it must reset the camera (not retain it).
  const key = `${props.rootId}@${props.seed.generation}#${props.basePath ?? ""}`;
  const keepCamera = worldRoot != null && renderedKey === key;
  renderedKey = key;
  // New tree: forget the old mtime span before re-accumulating from this seed.
  ageMin = Infinity;
  ageMax = -Infinity;
  emit("agebounds", null);
  if (!wrapperRef.value || cw === 0) measure();
  worldRoot = makeRoot(props.seed.node, { x0: 0, y0: 0, x1: cw || 1, y1: ch || 1 }, props.basePath ?? "");
  layoutInto(worldRoot, props.seed.children, props.seed.remainder);
  // App fetches the seed at the user's global fold floor (App.vue), so that's the
  // detail the root currently holds; the settle planner refines it if the camera wants finer.
  fetchedMinSize.set(worldRoot.id, settings.minSize);
  noteAgeBounds(props.seed.children);
  index = indexById(worldRoot);
  // Re-apply the transform (retained or reset) so d3-zoom's internal state matches.
  if (!keepCamera) transform = zoomIdentity;
  if (zoomBehavior && canvasRef.value) select(canvasRef.value).call(zoomBehavior.transform, transform);
  scheduleDraw();
  schedulePlan();
  emitFocus();
}

function onResize(): void {
  measure();
  scheduleDraw();
  schedulePlan();
}

// --- camera ---

function onZoom(event: D3ZoomEvent<HTMLCanvasElement, unknown>): void {
  transform = event.transform;
  scheduleDraw();
  schedulePlan();
}

// --- drawing (level of detail) ---

function scheduleDraw(): void {
  if (drawScheduled) return;
  drawScheduled = true;
  requestAnimationFrame(() => {
    drawScheduled = false;
    draw();
  });
}

// Frame-invariant color settings, read once per draw instead of once per tile. The old loop
// allocated a fresh style object *and* a fresh ageBounds() object per leaf and read two Vue reactive
// proxies per leaf; at tens of thousands of tiles that was millions of short-lived objects a
// second, a GC driver independent of the canvas cost.
let drawMode: ColorMode = "type";
let drawBounds: AgeBounds | null = null;
let drawShaded = false;
/**
 * Smallest tile worth drawing, in CSS px — one *device* pixel, so it adapts to the display. The
 * old fixed 0.4 CSS px meant a retina display culled at 0.8 device px while a 1x display drew
 * tiles at 40% of a pixel, i.e. the machines with the slower canvas backend also drew the most
 * invisible tiles. Tile count scales as 1/cutoff^2, so 0.4 -> 1.0 at dpr 1 is a ~6x reduction.
 */
let cutoff = 1;

/**
 * Bumped whenever the inputs to a tile's color change, invalidating every cached `fillKey`
 * without touching the tree. Nodes compare their `fillEpoch` against this.
 */
let colorEpoch = 1;
function bumpColorEpoch(): void {
  colorEpoch++;
  resetColorTable();
}

/**
 * The interned color-bucket key for a node, recomputed only when the epoch moved. This is what
 * removes `fillFor`'s per-tile string building — 2 to 8 short-lived strings per tile per frame
 * depending on color mode — from the hot loop.
 */
function fillKeyOf(node: WorldNode): number {
  if (node.fillEpoch !== colorEpoch) {
    node.fillKey = keyForColor(fillFor(node, drawMode, drawBounds));
    node.fillEpoch = colorEpoch;
  }
  return node.fillKey!;
}

/**
 * Frame profiling, opt-in via `?perf=1` or `localStorage["wds.perf"]`. Deliberately not gated on
 * DEV: the point is to measure a *production* build on the machine that is actually slow. Off, it
 * costs one boolean test per frame. On, it keeps a rolling window and publishes mean/p95 plus the
 * paint counts on `window.wdsPerf` — read it from the console rather than rendering it, so the
 * measurement never includes a Vue re-render of its own readout.
 */
const perf = (() => {
  try {
    return new URLSearchParams(location.search).has("perf") || localStorage.getItem("wds.perf") === "1";
  } catch {
    return false;
  }
})();
const perfWalk: number[] = [];
const perfPaint: number[] = [];
const PERF_WINDOW = 120;

function notePerf(walkMs: number, paintMs: number): void {
  if (perfWalk.length >= PERF_WINDOW) {
    perfWalk.shift();
    perfPaint.shift();
  }
  perfWalk.push(walkMs);
  perfPaint.push(paintMs);
  const stat = (xs: number[]) => {
    const sorted = [...xs].sort((a, b) => a - b);
    return {
      mean: +(xs.reduce((s, v) => s + v, 0) / xs.length).toFixed(3),
      p95: +(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0).toFixed(3),
    };
  };
  (window as unknown as Record<string, unknown>).wdsPerf = {
    frames: perfWalk.length,
    walk: stat(perfWalk),
    paint: stat(perfPaint),
    ...paintStats,
  };
}

function draw(): void {
  const ctx = ctx2d;
  if (!ctx || !worldRoot) return;

  drawMode = settings.colorMode;
  drawBounds = ageBounds();
  drawShaded = settings.shaded;
  cutoff = MIN_DRAW_PX / dpr;

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cw, ch);
  // Set once per frame rather than per label: assigning `font` re-parses the CSS font shorthand,
  // and the save/restore around each label's clip preserves it.
  ctx.font = LABEL_FONT;
  frame++;
  drewShimmer = false;

  if (!perf) {
    batch.reset();
    collect(worldRoot);
    paintBatch(ctx, dpr);
  } else {
    const t0 = performance.now();
    batch.reset();
    collect(worldRoot);
    const t1 = performance.now();
    paintBatch(ctx, dpr);
    notePerf(t1 - t0, performance.now() - t1);
  }

  // With nothing marked the wash has nothing to paint, so skip its tree walk entirely — this is
  // the default case for most sessions.
  if (markedPaths.size > 0) drawSelectionWash(ctx, worldRoot, false);
  if (marquee) drawMarquee(ctx);

  if (props.highlightId != null) drawHighlight(ctx, props.highlightId);

  // Keep animating while any shimmer placeholder is on screen (the gradient pan).
  if (drewShimmer) scheduleDraw();
}

/**
 * Screen rect of a world node under the current camera, or null if fully off-screen. Writes into
 * a shared scratch object rather than allocating — callers use the result immediately and never
 * retain it, so there is only ever one live rect at a time.
 */
const rectScratch = { x: 0, y: 0, w: 0, h: 0 };
function screenRect(node: WorldNode): { x: number; y: number; w: number; h: number } | null {
  const { k, x, y } = transform;
  const sx0 = k * node.x0 + x;
  const sy0 = k * node.y0 + y;
  const w = k * (node.x1 - node.x0);
  const h = k * (node.y1 - node.y0);
  if (sx0 + w < 0 || sy0 + h < 0 || sx0 > cw || sy0 > ch) return null;
  rectScratch.x = sx0;
  rectScratch.y = sy0;
  rectScratch.w = w;
  rectScratch.h = h;
  return rectScratch;
}

/**
 * The selection wash (feature 0019): a tint over every marked item's whole rect. Drawn
 * at the *shallowest* mark and not descended into — one flat wash per mark, so a marked
 * folder tints uniformly over its children (visualizing subsumption) without the alpha
 * stacking that re-washing each descendant would cause. Reuses the overlay-pass idea of
 * the list→map highlight (feature 0012) rather than a DOM layer.
 */
function drawSelectionWash(ctx: CanvasRenderingContext2D, node: WorldNode, underMark: boolean): void {
  // Off-screen subtrees can't contribute a visible wash, and a child's rect is always contained
  // in its parent's, so the whole subtree is safely skipped. Without this the wash walked *every*
  // laid-out node each frame (up to LOAD_CAP x BATCH_LIMIT) regardless of the viewport.
  const { k, x, y } = transform;
  if (
    k * node.x1 + x < 0 ||
    k * node.y1 + y < 0 ||
    k * node.x0 + x > cw ||
    k * node.y0 + y > ch
  ) {
    return;
  }
  const marked = underMark || (node.kind !== "remainder" && markedPaths.has(node.path));
  if (marked) {
    const rect = screenRect(node);
    if (rect && rect.w >= 1 && rect.h >= 1) {
      ctx.save();
      ctx.fillStyle = accentColor;
      ctx.globalAlpha = 0.32;
      ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = accentColor;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(rect.x + 0.75, rect.y + 0.75, rect.w - 1.5, rect.h - 1.5);
      ctx.restore();
    }
    return; // don't descend: the parent wash already covers the whole subtree
  }
  if (node.children) for (const child of node.children) drawSelectionWash(ctx, child, false);
}

/** Draw the live marquee box plus a preview wash over what a release would mark/unmark. */
function drawMarquee(ctx: CanvasRenderingContext2D): void {
  if (!marquee) return;
  const preview = collectMarqueeTargets(marquee.mode);
  const color = marquee.mode === "subtract" ? dangerColor : accentColor;
  for (const node of preview) {
    const rect = screenRect(node);
    if (!rect || rect.w < 1 || rect.h < 1) continue;
    ctx.save();
    ctx.fillStyle = color;
    ctx.globalAlpha = marquee.mode === "subtract" ? 0.22 : 0.28;
    ctx.fillRect(rect.x, rect.y, rect.w, rect.h);
    ctx.restore();
  }
  const x = Math.min(marquee.x0, marquee.x1);
  const y = Math.min(marquee.y0, marquee.y1);
  const w = Math.abs(marquee.x1 - marquee.x0);
  const h = Math.abs(marquee.y1 - marquee.y0);
  ctx.save();
  ctx.fillStyle = color;
  ctx.globalAlpha = 0.1;
  ctx.fillRect(x, y, w, h);
  ctx.globalAlpha = 1;
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.setLineDash([4, 3]);
  ctx.strokeRect(x + 0.5, y + 0.5, w, h);
  ctx.restore();
}

/**
 * List → map highlight (feature 0012). Outlines the tile whose id the pointer is on
 * in the file-list pane, when it's laid out and on screen; a miss (collapsed or
 * panned off) simply draws nothing. A dark backing stroke under a bright accent keeps
 * it legible over any tile fill.
 */
function drawHighlight(ctx: CanvasRenderingContext2D, id: number): void {
  const node = index.get(id);
  if (!node) return;
  const { k, x, y } = transform;
  const sx0 = k * node.x0 + x;
  const sy0 = k * node.y0 + y;
  const sx1 = k * node.x1 + x;
  const sy1 = k * node.y1 + y;
  if (sx1 < 0 || sy1 < 0 || sx0 > cw || sy0 > ch) return; // off screen
  const w = sx1 - sx0;
  const h = sy1 - sy0;
  if (w < 1 || h < 1) return;
  ctx.save();
  ctx.strokeStyle = "rgba(0,0,0,0.6)";
  ctx.lineWidth = 3;
  ctx.strokeRect(sx0 + 1.5, sy0 + 1.5, w - 3, h - 3);
  ctx.strokeStyle = "rgba(255,255,255,0.95)";
  ctx.lineWidth = 1.5;
  ctx.strokeRect(sx0 + 1.5, sy0 + 1.5, w - 3, h - 3);
  ctx.restore();
}

/**
 * Walks the visible world tree once, appending geometry into the frame buffers instead of
 * painting. `paintBatch` then replays it grouped by state, so consecutive fills share a
 * `fillStyle` and Skia can merge them — the old immediate-mode loop alternated
 * fillStyle/fillRect/beginPath/stroke on every single tile, which defeats that batcher.
 */
function collect(node: WorldNode): void {
  const { k, x, y } = transform;
  const rx0 = k * node.x0 + x;
  const ry0 = k * node.y0 + y;
  const rx1 = k * node.x1 + x;
  const ry1 = k * node.y1 + y;
  if (rx1 < 0 || ry1 < 0 || rx0 > cw || ry0 > ch) return; // off-screen
  if (rx1 - rx0 < cutoff || ry1 - ry0 < cutoff) return; // smaller than one device pixel

  // Snap edges (never widths) so abutting tiles share an exact boundary — see `snap`.
  const sx0 = snap(rx0, dpr);
  const sy0 = snap(ry0, dpr);
  const w = snap(rx1, dpr) - sx0;
  const h = snap(ry1, dpr) - sy0;

  const expandable = node.kind === "directory" && node.childCount > 0;
  const bigEnough = w > MIN_TILE_PX && h > MIN_TILE_PX;

  if (expandable && bigEnough) {
    node.touched = frame;
    if (node.children === null) {
      drewShimmer = true;
      batch.shimmers.push(sx0, sy0, w, h);
      batch.shimmerNodes.push(node);
      return;
    }
    // An expanded directory paints no fill of its own — its children tile it exactly. So any child
    // we skip punches a hole through to the page background. Reserve a backing rect here (keeping
    // it ahead of the children in paint order) and commit it only if something actually gets
    // dropped, so the common case costs nothing. An empty `children` on a non-empty directory is
    // the same hole: `layoutInto` yields [] when the directory's total size is 0.
    const slot = batch.backings.push(sx0, sy0, w, h);
    batch.backingKeys[slot] = fillKeyOf(node);
    let culled = node.children.length === 0;

    // Children are area-descending (layoutInto sorts by size and squarify is area-exact), so the
    // first child under the pixel budget proves every later one is too — `break`, don't `continue`.
    // This is what makes the sub-pixel tail free rather than merely cheap. The test must be on
    // *area*: w/h alone isn't monotone, since a sliver can be wide but tiny.
    const minArea = cutoff * cutoff;
    const k2 = k * k;
    for (const child of node.children) {
      if ((child.x1 - child.x0) * (child.y1 - child.y0) * k2 < minArea) {
        culled = true;
        break;
      }
      collect(child);
    }
    if (!culled) batch.backings.blank(slot);

    batch.dirFrames.push(sx0, sy0, w, h);
    batch.dirNodes.push(node);
    return;
  }

  // --- leaf ---
  if (node.kind === "remainder") {
    batch.remainders.push(sx0, sy0, w, h);
  } else {
    pushFill(fillKeyOf(node), sx0, sy0, w, h);
    if (w > 3 && h > 3) {
      if (drawShaded) batch.cushions.push(sx0, sy0, w, h);
      batch.borders.push(sx0, sy0, w, h);
    }
  }
  if (w >= LABEL_MIN_W && h >= LABEL_MIN_H) {
    batch.labels.push(sx0, sy0, w, h);
    batch.labelNodes.push(node);
  }
}

// --- lazy tile fetching ---

function schedulePlan(): void {
  if (planTimer) clearTimeout(planTimer);
  planTimer = setTimeout(() => {
    planTimer = null;
    void planFetches();
    emitFocus();
  }, PLAN_DEBOUNCE);
}

/** World-space area of a node (fixed world units). */
function worldAreaOf(node: WorldNode): number {
  return (node.x1 - node.x0) * (node.y1 - node.y0);
}

/**
 * The byte threshold at which a child of `node` fills ~MIN_TILE_PX^2 on screen under
 * the current camera (issue 0003). A child of `b` bytes covers `screenArea x b/node.size`
 * px, so `b >= node.size x MIN_TILE_PX^2 / screenArea` is the fold cutoff; everything
 * below it belongs in the remainder. Shrinks as zoom grows `screenArea`, so more
 * children cross the threshold and the remainder breaks apart.
 */
function cameraMinSize(node: WorldNode): number {
  const areaPx = worldAreaOf(node) * transform.k * transform.k;
  if (areaPx <= 0 || node.size <= 0) return 0;
  return (node.size * MIN_TILE_PX * MIN_TILE_PX) / areaPx;
}

/**
 * The minSize to fetch a directory with: 0 if the user force-revealed it (clicked its
 * remainder), else the global fold setting (feature 0013) — raised to the camera-derived
 * threshold only when screen-budget folding is on (issue 0003, default off). With it off
 * the threshold is camera-independent, so no "+N smaller" tile appears from zoom.
 */
function minSizeFor(node: WorldNode): number {
  if (unfolded.has(node.id)) return 0;
  if (!settings.screenBudget) return settings.minSize;
  return Math.max(settings.minSize, cameraMinSize(node));
}

interface FetchNeed {
  id: number;
  minSize: number;
}

/**
 * Collects the directories to (re)fetch this frame (issue 0003): visible, big-enough
 * directories whose interior is either unloaded, or loaded-but-too-coarse — it still
 * has a folded remainder and the camera now wants detail REFETCH_RATIO x finer than it
 * was last fetched at. Each need carries the minSize to fetch it with.
 */
function collectNeeded(node: WorldNode, out: FetchNeed[]): void {
  const { k, x, y } = transform;
  const sx0 = k * node.x0 + x;
  const sy0 = k * node.y0 + y;
  const w = k * (node.x1 - node.x0);
  const h = k * (node.y1 - node.y0);
  if (sx0 + w < 0 || sy0 + h < 0 || sx0 > cw || sy0 > ch) return;

  const expandable = node.kind === "directory" && node.childCount > 0;
  if (!(expandable && w > MIN_TILE_PX && h > MIN_TILE_PX)) return;

  const want = minSizeFor(node);
  if (node.children === null) {
    if (!pending.has(node.id)) out.push({ id: node.id, minSize: want });
    return; // its (unfetched) interior can't be walked further
  }
  // Loaded: refine only if there's a remainder to split and the camera wants meaningfully
  // finer detail than last time (hysteresis). The old tiles keep drawing until the finer
  // response swaps in, so no shimmer. Skip descending — the interior is about to be
  // replaced, so its current children's fetches would be stale.
  const had = fetchedMinSize.get(node.id) ?? Infinity;
  if (node.remainder && want < had / REFETCH_RATIO) {
    if (!pending.has(node.id)) out.push({ id: node.id, minSize: want });
    return;
  }
  for (const child of node.children) collectNeeded(child, out);
}

async function planFetches(): Promise<void> {
  if (!worldRoot) return;
  evictIfNeeded();
  const needed: FetchNeed[] = [];
  collectNeeded(worldRoot, needed);
  if (needed.length === 0) return;

  fetchController?.abort();
  const controller = new AbortController();
  fetchController = controller;
  for (const need of needed) pending.add(need.id);

  try {
    // The server caps a batch at MAX_BATCH_REQUESTS directories, so a dense frame is
    // split across parallel requests (all under the one abort controller).
    const responses = await Promise.all(
      chunk(needed, MAX_BATCH_REQUESTS).map((group) =>
        fetchTreeBatch(
          props.rootId,
          props.seed.generation,
          group.map((need) => ({ parentId: need.id, limit: BATCH_LIMIT, minSize: need.minSize })),
          controller.signal,
        ),
      ),
    );
    const want = new Map(needed.map((need) => [need.id, need.minSize]));
    for (const response of responses) applyLevel(response.nodes, want);
  } catch (error) {
    if (controller.signal.aborted) return; // superseded by a newer camera frame
    if (error instanceof Error && /410|Gone/.test(error.message)) {
      emit("stale");
      return;
    }
    console.error(error);
  } finally {
    for (const need of needed) pending.delete(need.id);
    if (fetchController === controller) fetchController = null;
  }
  scheduleDraw();
  schedulePlan();
}

/**
 * Applies a frontier (depth-1) batch: lays out each returned directory, overwriting a
 * previously-loaded interior when refining (issue 0003). Records the minSize each was
 * fetched at, the baseline the next frame's refine decision reads.
 */
function applyLevel(nodes: Record<string, TreeBatchNode>, want: Map<number, number>): void {
  for (const [idStr, entry] of Object.entries(nodes)) {
    const id = Number(idStr);
    const node = index.get(id);
    if (!node) continue;
    layoutInto(node, entry.children, entry.remainder);
    noteAgeBounds(entry.children);
    fetchedMinSize.set(id, want.get(id) ?? 0);
  }
  index = indexById(worldRoot!);
}

/**
 * Applies a subtree-spine (depth > 1) batch, laying out unloaded directories level by
 * level (a child lays out only once its parent has). Spines are fetched fully
 * (minSize 0), so 0 is recorded as their detail. Used by fly-to prefetch + search reveal.
 */
function applySpine(nodes: Record<string, TreeBatchNode>): void {
  let changed = true;
  let passes = 0;
  while (changed && passes++ < SPINE_DEPTH + 2) {
    changed = false;
    for (const [idStr, entry] of Object.entries(nodes)) {
      const id = Number(idStr);
      const node = index.get(id);
      if (node && node.children === null) {
        layoutInto(node, entry.children, entry.remainder);
        noteAgeBounds(entry.children);
        fetchedMinSize.set(id, 0);
        changed = true;
      }
    }
    if (changed) index = indexById(worldRoot!);
  }
}

/** Bounds memory: drop the least-recently-drawn loaded interiors when over the cap. */
function evictIfNeeded(): void {
  const loaded: WorldNode[] = [];
  for (const node of index.values()) {
    if (node.kind === "directory" && node.children && node.depth > 0) loaded.push(node);
  }
  if (loaded.length <= LOAD_CAP) return;
  loaded.sort((a, b) => a.touched - b.touched);
  const toDrop = loaded.slice(0, loaded.length - LOAD_CAP);
  for (const node of toDrop) {
    if (node.touched === frame) continue; // keep what's on screen right now
    node.children = null;
    fetchedMinSize.delete(node.id); // recompute detail when it's re-fetched
  }
  index = indexById(worldRoot!);
}

// --- hit testing + interaction ---

function hitTest(worldX: number, worldY: number): WorldNode | null {
  if (!worldRoot) return null;
  let node: WorldNode = worldRoot;
  for (;;) {
    const expanded =
      node.kind === "directory" &&
      node.children &&
      transform.k * (node.x1 - node.x0) > MIN_TILE_PX &&
      transform.k * (node.y1 - node.y0) > MIN_TILE_PX;
    if (!expanded || !node.children) return node;
    const child = node.children.find((c) => worldX >= c.x0 && worldX < c.x1 && worldY >= c.y0 && worldY < c.y1);
    if (!child) return node;
    node = child;
  }
}

function nodeAtEvent(event: MouseEvent): WorldNode | null {
  const worldX = (event.offsetX - transform.x) / transform.k;
  const worldY = (event.offsetY - transform.y) / transform.k;
  return hitTest(worldX, worldY);
}

/** Like {@link hitTest} but returns the whole root→hit chain (for enclosing-folder resolution). */
function chainAtEvent(event: MouseEvent): WorldNode[] {
  const worldX = (event.offsetX - transform.x) / transform.k;
  const worldY = (event.offsetY - transform.y) / transform.k;
  const chain: WorldNode[] = [];
  if (!worldRoot) return chain;
  let node: WorldNode = worldRoot;
  chain.push(node);
  for (;;) {
    const expanded =
      node.kind === "directory" &&
      node.children &&
      transform.k * (node.x1 - node.x0) > MIN_TILE_PX &&
      transform.k * (node.y1 - node.y0) > MIN_TILE_PX;
    if (!expanded || !node.children) return chain;
    const child = node.children.find((c) => worldX >= c.x0 && worldX < c.x1 && worldY >= c.y0 && worldY < c.y1);
    if (!child) return chain;
    node = child;
    chain.push(node);
  }
}

/** The deepest real directory in a hit chain — the folder a Folders-mode click resolves to. */
function enclosingDir(chain: WorldNode[]): WorldNode | null {
  for (let i = chain.length - 1; i >= 0; i--) if (chain[i]!.kind === "directory") return chain[i]!;
  return null;
}

/**
 * Last node handed to `@hover`. Mousemove fires throughout every d3-zoom pan (and a mouse polling
 * at 500-1000 Hz produces far more events than a trackpad drag), and each emit re-renders App's
 * root template for the tooltip. Emitting only on a real change makes a pan cost one hit-test per
 * event and no Vue work at all.
 */
let lastHover: WorldNode | null = null;

function onMouseMove(event: MouseEvent): void {
  const node = nodeAtEvent(event);
  if (node === lastHover) return;
  lastHover = node;
  emit("hover", node);
}

/**
 * A plain click marks one target (feature 0019). The dead fly-to-folder branch is gone
 * (it was effectively unreachable — a folder big enough to click was already expanded).
 * Fly-in survives via the breadcrumbs and file-list; the canvas click now toggles a
 * mark. Shift-click still scopes (feature 0016), resolving up to the enclosing folder.
 */
function onClick(event: MouseEvent): void {
  if (suppressClick) {
    suppressClick = false;
    return;
  }
  const chain = chainAtEvent(event);
  const node = chain.at(-1);
  if (!node) return;
  // Clicking the remainder aggregate force-reveals the directory it folds (issue 0003).
  if (node.kind === "remainder") {
    unfold(node);
    return;
  }
  if (event.shiftKey) {
    const dir = enclosingDir(chain);
    if (dir && dir.depth > 0) emit("scope", dir.path);
    return;
  }
  // Files mode marks the hit itself (a leaf, or a solid sub-folder tile); Folders mode
  // resolves up to the enclosing directory, so clicking a file tile marks its folder.
  const target = targetMode() === "folders" ? enclosingDir(chain) : node;
  if (target && target.depth > 0) selection.toggle(props.rootId, target.path, target.size);
}

// --- marquee selection (feature 0019) ---

/**
 * The marquee mode this mousedown would begin, or null if it's a pan/other gesture.
 * Navigate keeps modifier accelerators (shift-drag adds, alt-drag subtracts); Marquee
 * makes plain-drag the box (alt subtracts) and relocates pan to space-drag.
 */
function marqueeModeFor(event: MouseEvent): "add" | "subtract" | null {
  if (event.button !== 0) return null;
  if (event.altKey) return "subtract";
  if (isMarquee()) return spaceDown ? null : "add";
  return event.shiftKey ? "add" : null; // Navigate: plain-drag pans
}

function onMarqueeDown(event: MouseEvent): void {
  const mode = marqueeModeFor(event);
  if (!mode) return;
  // Arm; the box only appears once the drag crosses the threshold, so a shift-*click*
  // (scope) with no movement still falls through to onClick.
  armed = { x: event.offsetX, y: event.offsetY, mode };
  marquee = null;
}

function onMarqueeMove(event: MouseEvent): void {
  if (!armed || !canvasRef.value) return;
  const rect = canvasRef.value.getBoundingClientRect();
  const x = event.clientX - rect.left;
  const y = event.clientY - rect.top;
  if (!marquee) {
    if (Math.abs(x - armed.x) < 3 && Math.abs(y - armed.y) < 3) return; // below threshold
    marquee = { x0: armed.x, y0: armed.y, x1: x, y1: y, mode: armed.mode };
  } else {
    marquee.x1 = x;
    marquee.y1 = y;
  }
  scheduleDraw();
}

function onMarqueeUp(): void {
  if (marquee) {
    commitMarquee();
    suppressClick = true; // a drag shouldn't also fire a mark-toggle click
    marquee = null;
    scheduleDraw();
  }
  armed = null;
}

/** Screen-space marquee box → world rect (normalized so x0<x1, y0<y1). */
function marqueeWorldRect(): { x0: number; y0: number; x1: number; y1: number } {
  const m = marquee!;
  const toWorldX = (sx: number) => (sx - transform.x) / transform.k;
  const toWorldY = (sy: number) => (sy - transform.y) / transform.k;
  return {
    x0: toWorldX(Math.min(m.x0, m.x1)),
    y0: toWorldY(Math.min(m.y0, m.y1)),
    x1: toWorldX(Math.max(m.x0, m.x1)),
    y1: toWorldY(Math.max(m.y0, m.y1)),
  };
}

type Rect = { x0: number; y0: number; x1: number; y1: number };

/** True when `inner`'s rect lies entirely within `outer`'s. */
function rectContains(outer: Rect, inner: Rect): boolean {
  return outer.x0 <= inner.x0 && inner.x1 <= outer.x1 && outer.y0 <= inner.y0 && inner.y1 <= outer.y1;
}

function intersects(node: WorldNode, box: Rect): boolean {
  return node.x0 < box.x1 && node.x1 > box.x0 && node.y0 < box.y1 && node.y1 > box.y0;
}

/**
 * The laid-out nodes a marquee (current mode) would act on. The active tool's
 * {@link hitMode} decides the predicate: `contain` grabs only tiles the box fully
 * encloses; `touch` grabs any tile the box overlaps. Folders subsume (a captured folder
 * isn't descended into); a `touch` box that wholly *wraps* a folder is treated as that
 * folder being an ancestor of the selection — we descend so the box's own child tiles
 * are what get grabbed, not the whole enclosing folder. Used for both the live preview
 * and the commit, so they can't drift.
 */
function collectMarqueeTargets(mode: "add" | "subtract"): WorldNode[] {
  if (!worldRoot || !marquee) return [];
  const box = marqueeWorldRect();
  const out: WorldNode[] = [];
  const folders = targetMode() === "folders";
  const touch = hitMode() === "touch";

  const walk = (node: WorldNode): void => {
    if (!intersects(node, box)) return;
    if (folders) {
      // touch: grab any folder the box overlaps, except one that wholly wraps the box
      // (an ancestor of the selection) — descend into it instead. contain: full enclose.
      const grab = node.kind === "directory" && node.depth > 0 && (touch ? !rectContains(node, box) : rectContains(box, node));
      if (grab) {
        // subtract only touches existing marks; add takes any grabbed folder
        if (mode === "add" || markedPaths.has(node.path)) out.push(node);
        return; // subsume: don't descend into a captured folder
      }
    } else if (node.kind === "file" || node.kind === "symlink") {
      // touch: any overlap (the intersects gate above already proved it). contain: enclose.
      if (touch || rectContains(box, node)) {
        if (mode === "add" || markedPaths.has(node.path)) out.push(node);
        return;
      }
    }
    if (node.children) for (const child of node.children) walk(child);
  };
  walk(worldRoot);

  // Folders-mode undershoot: a box that fully contains no folder but lies wholly within
  // one marks *that* folder (gapless packing means a sloppy box rarely encloses a tile).
  if (folders && mode === "add" && out.length === 0) {
    const enclosing = deepestDirContaining(box);
    if (enclosing && enclosing.depth > 0) out.push(enclosing);
  }
  return out;
}

/** The deepest laid-out directory whose rect fully contains the box (undershoot case). */
function deepestDirContaining(box: Rect): WorldNode | null {
  let node = worldRoot!;
  for (;;) {
    const child = node.children?.find((c) => c.kind === "directory" && rectContains(c, box));
    if (!child) return node === worldRoot ? null : node;
    node = child;
  }
}

function commitMarquee(): void {
  if (!marquee) return;
  const mode = marquee.mode;
  const targets = collectMarqueeTargets(mode);
  if (mode === "subtract") {
    selection.removeMany(props.rootId, targets.map((n) => n.path));
    return;
  }
  // Files-mode bulk cap (open question, feature 0019): refuse a box that would mark a
  // flood of individual files rather than silently producing thousands of export lines.
  if (targetMode() === "files" && targets.length > FILES_MARQUEE_CAP) {
    emit("notify", `That box covers ${targets.length} files — narrow it or switch to Folders.`);
    return;
  }
  selection.addMany(props.rootId, targets.map((n) => ({ path: n.path, size: n.size })));
}

/**
 * Force-reveal the children a remainder tile folds (issue 0003): re-fetch its directory
 * at `minSize: 0` so every child shows individually, past the camera-derived threshold.
 * Marking it `unfolded` pins that override so the settle planner won't re-fold it on the
 * next frame. Drop the stale interior and let the planner refetch it.
 */
function unfold(remainderTile: WorldNode): void {
  const parentId = remainderTile.foldedParentId;
  if (parentId == null) return;
  const parent = index.get(parentId);
  if (!parent) return;
  unfolded.add(parentId);
  parent.children = null;
  fetchedMinSize.delete(parentId);
  index = indexById(worldRoot!);
  void planFetches();
}

// --- fly-to (camera animation) ---

function flyTo(node: WorldNode): void {
  if (!zoomBehavior || !canvasRef.value) return;
  const target = targetTransformFor(node, cw, ch, FLY_COVER);
  const start = transform;
  const startTime = performance.now();
  if (flyRaf) cancelAnimationFrame(flyRaf);

  // Prefetch the spine at the destination so it isn't a waterfall of shimmer.
  void prefetchSpine(node);

  const step = () => {
    const t = Math.min(1, (performance.now() - startTime) / FLY_MS);
    const ease = t * (2 - t); // easeOutQuad
    const k = start.k + (target.k - start.k) * ease;
    const x = start.x + (target.x - start.x) * ease;
    const yy = start.y + (target.y - start.y) * ease;
    select(canvasRef.value!).call(zoomBehavior!.transform, zoomIdentity.translate(x, yy).scale(k));
    if (t < 1) flyRaf = requestAnimationFrame(step);
    else flyRaf = null;
  };
  flyRaf = requestAnimationFrame(step);
}

async function prefetchSpine(node: WorldNode): Promise<void> {
  if (node.children !== null && node.children.every((c) => c.children !== null || c.kind !== "directory")) return;
  try {
    const response = await fetchTreeBatch(props.rootId, props.seed.generation, [
      { parentId: node.id, depth: SPINE_DEPTH, limit: BATCH_LIMIT, minSize: 0 },
    ]);
    applySpine(response.nodes);
    scheduleDraw();
  } catch {
    // best-effort; the settle planner will fill in tiles anyway
  }
}

/**
 * Strip the world root's `basePath` off an incoming **root-relative** path, yielding the
 * segments to walk from the world root's children (feature 0016, Model A). Node paths
 * (and every path-consuming pane) are root-relative, but the tree walk starts at the
 * world root — which sits at `basePath` when the view is scoped — so the base prefix must
 * come off first. A path not under the base (shouldn't happen for in-scope navigation) is
 * walked as-is, best-effort.
 */
function debaseSegs(path: string): string[] {
  const segs = path.split("/").filter(Boolean);
  const base = (props.basePath ?? "").split("/").filter(Boolean);
  for (let i = 0; i < base.length; i++) if (segs[i] !== base[i]) return segs;
  return segs.slice(base.length);
}

/** Flies to the node at a relative path, if it is present in the laid-out tree. */
function flyToPath(path: string): void {
  if (!worldRoot) return;
  let node: WorldNode = worldRoot;
  for (const segment of debaseSegs(path)) {
    const child = node.children?.find((c) => c.kind !== "remainder" && c.name === segment);
    if (!child) break;
    node = child;
  }
  flyTo(node);
}

/**
 * Walk `dirSegs` from the root through the laid-out tree, stopping at the first
 * directory whose interior isn't loaded yet (`needLoad`), a missing segment, or the
 * target. Unlike a plain lookup this reports *why* it stopped so {@link revealPath}
 * can fetch that one level and resume.
 */
function descendLoaded(dirSegs: string[]): { node: WorldNode; needLoad: boolean } {
  let node: WorldNode = worldRoot!;
  for (const seg of dirSegs) {
    if (node.children == null) return { node, needLoad: node.kind === "directory" && node.childCount > 0 };
    const child = node.children.find((c) => c.kind === "directory" && c.name === seg);
    if (!child) return { node, needLoad: false }; // segment absent (folded/omitted/gone) — stop here
    node = child;
  }
  return { node, needLoad: false }; // reached the target directory
}

/**
 * Reveal a deep search result (feature 0004): seed the spine down to the folder that
 * contains `filePath`, one batch per unloaded level, then fly there. `flyToPath`
 * alone can't do this — it stops at the deepest *already-laid-out* ancestor, and a
 * search hit is usually far below what the camera has fetched. The final fly's
 * `prefetchSpine` loads the containing folder's children, so the file tile lays out
 * and App's id-highlight lands on it. The caller sets that highlight.
 */
async function revealPath(filePath: string): Promise<void> {
  if (!worldRoot) return;
  const dirSegs = debaseSegs(filePath).slice(0, -1); // strip scope base, drop the file itself
  for (let guard = 0; guard <= dirSegs.length + 1; guard++) {
    const { node, needLoad } = descendLoaded(dirSegs);
    if (!needLoad) {
      flyTo(node);
      return;
    }
    try {
      // minSize 0 so the target file is materialized even when it's below the camera fold.
      const response = await fetchTreeBatch(props.rootId, props.seed.generation, [
        { parentId: node.id, depth: 1, limit: BATCH_LIMIT, minSize: 0 },
      ]);
      applySpine(response.nodes);
    } catch {
      flyTo(node); // best-effort: land as deep as we got
      return;
    }
  }
}

defineExpose({ flyToPath, revealPath });

// --- camera-derived focus (breadcrumbs + list) ---

function emitFocus(): void {
  if (!worldRoot) return;
  // "Current folder" = the deepest directory whose world rect fully contains the
  // viewport (i.e. the folder that fills your view), not just covers its center.
  const vx0 = (0 - transform.x) / transform.k;
  const vy0 = (0 - transform.y) / transform.k;
  const vx1 = (cw - transform.x) / transform.k;
  const vy1 = (ch - transform.y) / transform.k;
  const chain: WorldNode[] = [worldRoot];
  let node = worldRoot;
  for (;;) {
    if (!node.children) break;
    const child = node.children.find(
      (c) => c.kind === "directory" && c.x0 <= vx0 && c.y0 <= vy0 && c.x1 >= vx1 && c.y1 >= vy1,
    );
    if (!child) break;
    chain.push(child);
    node = child;
  }
  const focusNode = chain[chain.length - 1]!;
  const children: TreeChild[] = (focusNode.children ?? [])
    // The synthetic remainder tile isn't a real child — keep it out of the file-list pane.
    .filter((c) => c.kind !== "remainder")
    .map((c) => ({
      id: c.id,
      name: c.name,
      kind: c.kind === "remainder" ? "other" : c.kind,
      size: c.size,
      childCount: c.childCount,
      ...(c.ext != null ? { ext: c.ext } : {}),
      ...(c.error != null ? { error: c.error } : {}),
    }));
  emit("focus", {
    chain: chain.map((c) => ({ id: c.id, name: c.name, path: c.path })),
    children,
    size: focusNode.size,
    // The folded/capped remainder for this level — plumbed so the list pane reports it
    // in its "… X more" summary row instead of silently dropping it (feature 0015).
    ...(focusNode.remainder ? { remainder: focusNode.remainder } : {}),
  });
}
</script>

<template>
  <div ref="wrapperRef" class="map-wrapper">
    <canvas ref="canvasRef" :class="{ 'marquee-cursor': (props.tool ?? 'navigate') !== 'navigate' }"></canvas>
  </div>
</template>

<style scoped>
.map-wrapper {
  position: relative;
  width: 100%;
  height: 100%;
  overflow: hidden;
}

canvas {
  display: block;
  cursor: pointer;
}

canvas.marquee-cursor {
  cursor: crosshair;
}
</style>
