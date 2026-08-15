# 0004 — Canvas draw-call batching (Windows pan is single-digit FPS)

Status: **Done** (2026-08-15)

Panning the tile view ran at single-digit FPS on Windows Chrome while being fine on macOS
Chrome. The fix was to stop issuing one state change + one stroke per tile.

## Diagnosis: draw-call count, not fill rate

From a Windows `about:gpu` dump (Chrome 151, Windows 10, Radeon RX 7900 XT):

- `Canvas: Hardware accelerated`, `Rasterization: Hardware accelerated` — the GPU is being used.
- **`Skia Graphite: Disabled`** — canvas 2D runs the legacy **Ganesh** backend over
  **ANGLE -> D3D11**. macOS Chrome runs **Graphite on Metal**. Ganesh-over-ANGLE pays far more
  CPU per draw call and per state change, and Graphite's sort/merge pass is much more aggressive.
- The Windows box was at **100% scaling (dpr = 1)**, the Mac at **dpr = 2**. Windows rasterized
  **a quarter** the pixels on a stronger GPU and was still ~10x slower.

That combination rules out fill rate and pins the cost on **number of canvas operations**.

The old `drawNode` painted each tile immediately:

```
fillStyle = <freshly built color string>   // CSS color re-parse, per tile
fillRect                                    // per tile
beginPath; moveTo; lineTo; moveTo; lineTo; stroke   // a SEPARATE stroke per tile
```

Alternating `fillStyle -> fillRect -> beginPath/stroke` **defeats Skia's batcher on every single
tile** — consecutive fills can only merge into one GPU draw if they share a `fillStyle`.

It was also unbounded. The comment claiming tile count is bounded by
`canvasArea / MIN_TILE_PX^2` only holds when the `screenBudget` setting is **on**, and that ships
**off** ([issue 0003](0003-screen-budget-tiling.md)). With it off a directory shows every child up
to `BATCH_LIMIT = 1000`, and leaves were drawn down to **0.4 CSS px** — so a 1x display drew tiles
at 40% of a pixel. The machines with the slower backend also drew the most invisible tiles.

## What shipped

**Collect-then-paint.** One walk (`collect`) appends geometry into reusable flat `Float64Array`
buffers; `paintBatch` then replays it grouped by state. Pass order — backings, shimmers, leaf
fills, remainders, cushions, borders, labels, directory frames, overlays — preserves each tile's
own fill -> cushion -> border -> label sequence.

`Float64Array`, not `Float32Array`: at `MAX_SCALE` a partially-visible tile's screen x reaches
~-1e9, where float32 spacing is ~64 units, enough to visibly shift a rect.

**Fills bucketed by color.** Colors are interned to dense integer keys and rects collected
straight into per-key buckets, so painting is one `fillStyle` per distinct color then a pure run
of `fillRect`s. Type mode has <=16 colors; folder mode is bounded by visible parent folders; the
age ramp is quantized to `AGE_STEPS = 64` (~3.5 RGB units per step) so it buckets too.

**Colors cached per node behind an epoch.** `fillFor` built 2-8 short-lived strings per tile per
frame. `WorldNode.fillKey`/`fillEpoch` cache the interned key; `bumpColorEpoch()` invalidates all
of them on a color-mode change or (in age mode) when the age bounds widen. Computed lazily in the
draw loop, never in `layoutInto` — the color depends on display settings and on bounds that widen
as tiles load, so an eager value would be stale.

**One stroke for all leaf seams.** Every leaf border segment goes into one path with a single
`stroke()`. Safe because leaf borders are collinear end-to-end and never overlap; a leaf border
*does* overlap its enclosing directory's border and double-darkens, and that is preserved because
directory frames keep their own strokes.

**Device-pixel snapping.** Tile *edges* (not widths) snap to device-pixel boundaries, so abutting
tiles resolve to an identical shared boundary — no gap, no overlap, no antialiasing along seams.
This is what makes the batched paint order provably equivalent: unsnapped, abutting rects both
partially cover the boundary pixel and partial-coverage compositing is order-dependent. Snapped,
coverage is all-or-nothing. Pixel-aligned rects also take Skia's cheaper non-AA path.

**Fewer tiles.** The draw cutoff moved from a fixed 0.4 CSS px to `MIN_DRAW_PX / dpr` — one
*device* pixel, so it adapts to the display. Because children are area-descending, the first child
under the budget proves every later one is too, so the child loop `break`s instead of continuing
(the test must be on *area*: w/h alone isn't monotone, a sliver can be wide but tiny).

**Directory backings.** An expanded directory paints no fill of its own — its children tile it
exactly — so any skipped child punches a hole through to the page background. Each expanded
directory now reserves a backing rect, committed only if something was actually dropped. This also
fixes a pre-existing hole: `layoutInto` yields `[]` when a directory's total size is 0, so a
directory of only zero-byte files rendered fully transparent.

**Per-frame hygiene.** The old loop allocated a fresh `TileStyle` *and* a fresh `ageBounds()`
object per tile and read two Vue reactive proxies per tile; those are now read once per frame.
`getContext("2d")` is cached instead of re-fetched every frame. `ctx.font` is set once per frame
rather than per label. `drawSelectionWash` bails when nothing is marked (it walked *every*
laid-out node each frame — up to `LOAD_CAP` x `BATCH_LIMIT`) and is now viewport-culled.
`onMouseMove` emits `@hover` only when the hit node changes; it previously fired throughout every
pan, re-rendering App's root template for the tooltip on each event.

## Measured

60-frame synthetic pan, 1141-node fixture, default settings, counted with a `Proxy` over the 2D
context:

| op | before | after | |
|---|---:|---:|---|
| `stroke()` | 66,390 | 840 | **79x fewer** |
| `fillStyle` sets | 71,617 | 2,040 | **35x fewer** |
| `strokeStyle` / `lineWidth` sets | 66,390 ea. | 840 ea. | **79x fewer** |
| `beginPath` | 71,617 | 6,067 | 11.8x fewer |
| `font` sets | 5,227 | 60 | 87x fewer |
| `fillRect` | 66,390 | 66,450 | unchanged (by design) |

**Total state changes: 209,624 -> 3,780 (55x fewer).** Per frame, `stroke()` goes 1106 -> 14 and
`fillStyle` 1194 -> 34.

`fillRect` is deliberately unchanged — the same tiles are still drawn, but now in runs sharing one
`fillStyle`, which is exactly what lets Skia merge them. (The +60 is the one backing per frame.)

Note this fixture is small enough that the raised cutoff and the `break` did **not** reduce tile
count; the entire measured win here is batching. On a real NAS with a long sub-pixel tail the
culling contributes on top.

## Verification

Before/after screenshots at `deviceScaleFactor: 1` via the headless CDP recipe in
[CLAUDE.md](../../CLAUDE.md), pixel-diffed:

- **Default (type, flat):** 4.8% of pixels differ, and a diff map shows them falling **only** on
  tile seams and label glyphs — every tile interior is untouched. That is the expected snapping
  effect (edges and label origins move <=0.5 device px). No missing tiles, no holes, no color
  shifts.
- **Shaded + age:** 64% of pixels differ but with a **mean delta of 2.88/255** — the uniform,
  sub-perceptual shift from quantizing the age ramp to 64 steps, as predicted.

`pnpm typecheck` and `pnpm test` green (105 tests). The age quantization keeps
`color.test.ts` passing because `Math.round(t*(N-1))/(N-1)` maps `t=0` and `t=1` to themselves
exactly, so the ramp endpoints are unchanged.

## Profiling hook

`?perf=1` (or `localStorage["wds.perf"] = "1"`) publishes rolling mean/p95 walk and paint times
plus the paint counts on `window.wdsPerf`. Deliberately not gated on `import.meta.env.DEV` — the
point is to measure a *production* build on the machine that is actually slow. Off, it costs one
boolean test per frame. Read it from the console rather than rendering it, so the measurement
never includes a Vue re-render of its own readout.

## Deliberately not done

- **A browser-side remedy.** webdirstat ships to NAS users via Docker/Unraid
  ([feature 0014](../features/0014-docker-hub-unraid-distribution.md)); they run a stock browser
  and will never touch `chrome://flags`. `Skia Graphite: Disabled` is the stock configuration for
  most Windows users today, so Ganesh-over-ANGLE is the thing to engineer against, not to opt out
  of. (Worth knowing when reading old numbers: the dump that prompted this had
  `--enable-gpu-service-logging` set from `chrome://flags`, which logs every GPU service command
  and inflates any baseline measured with it on.)
- **`alpha: false`.** Would let Chrome composite without per-pixel blending, but transparency is
  load-bearing — `MIN_SCALE` lets you zoom out past the world rect, and `onResize` re-measures
  without re-laying-out — so it needs `--bg` sampled at mount plus a `prefers-color-scheme`
  listener. Deferred; modest win.
- **`desynchronized: true`.** Genuinely uncertain on ANGLE (possible tearing, possibly slower
  swap-chain). Would need to be flag-gated and measured, not shipped blind.
- **Caching the tile layer to an offscreen bitmap.** A `highlightId` change, a marquee mousemove,
  or any visible shimmer still forces a full repaint of every tile. Compositing overlays over a
  cached layer would make those a blit. Probably the biggest remaining win, specifically for the
  hover/marquee/shimmer paths.
- **Borders as `fillRect`s instead of one path.** A path with ~1000 segments is one draw but ~2000
  `moveTo`/`lineTo` binding calls, and Ganesh stroking may miss the axis-aligned hairline fast
  path. If `stroke()` shows up hot on Windows, emitting borders as a dark `fillRect` bucket
  batches identically and is visually equivalent (leaf borders don't overlap). Worth an A/B on the
  actual slow machine.

Related: [0001 — Large-tree scaling](0001-large-tree-scaling.md),
[0003 — Screen-budget tiling](0003-screen-budget-tiling.md),
[feature 0002 — Pan/zoom treemap](../features/0002-pan-zoom-treemap.md),
[feature 0010 — Shaded tiles](../features/0010-shaded-treemap-tiles.md),
[feature 0011 — Color by age](../features/0011-color-by-age.md).
