# 0003 — Screen-budget tiling (kill the undiscoverable "+X smaller" and grey folders)

Status: **In progress** (2026-07-26) — branch `feat/screen-budget-tiling`.

Implemented so far: the protocol unification (`Remainder` replaces `omittedTail` +
`foldedSmall` on `TreeSlice`/`TreeBatchNode`); server `childrenOf` folds any kind below
`minSize` and returns one remainder = everything not shown; client merges the `tail`/
`small` tiles into one selectable `remainder` tile; camera-derived `minSize` per
directory (`MIN_TILE_PX = 16`) with refine-on-zoom gated by `REFETCH_RATIO` hysteresis;
clicking the remainder force-reveals (unfold). Fly-to/search spines fetch full
(`minSize 0`) so targets always materialize. Covered by `nodes.test.ts` (fold/cap) and
updated `layout.test.ts`/`color.test.ts`.

**Flagged off by default (2026-07-26).** First NAS test showed the camera-derived fold
made "+N smaller" *worse* — folders that previously showed all their children fine now
lumped their on-screen-tiny ones. So the camera-derived folding is now behind the
`screenBudget` display setting (**default off**); the protocol unification and the LOD
machinery stay unconditional. With it off, `minSizeFor` returns just the user's
`minSize` (0 by default), so a directory shows every child up to the fetch cap and the
only "+N smaller" tile is the rare count-cap overflow (`BATCH_LIMIT = 1000`). With it on,
the per-directory camera threshold applies and the remainder breaks apart on zoom.
Toggling it re-lays-out the map. Next: understand *why* the camera fold over-folds at
overview zoom (screen area is small there, so the threshold is large and aggressive)
before considering it for default-on.

Related: [0001 — Large-tree scaling](0001-large-tree-scaling.md),
[0002 — Background scanning service](0002-background-scanning-service.md),
[feature 0002 — Pan/zoom treemap](../features/0002-pan-zoom-treemap.md),
[feature 0013 — Fold small files](../features/0013-fold-small-files.md),
[feature 0015 — Cap file-list rows](../features/0015-cap-file-list-rows.md).

## The problem (observed on the real NAS)

Two things look wrong in the map:

1. **Large "+X smaller" tiles that never break apart.** Many folders show one big
   aggregate remainder tile that is unaffected by zoom — the files it stands for stay
   undiscoverable no matter how far you zoom in. It is also not selectable.
2. **Moderately-sized grey directory tiles.** Directories render as flat neutral
   blocks and only reveal their interior after you manually zoom them past a fixed
   pixel size.

Both are the **same defect**: level of detail is governed by *fixed counts*, not by
*on-screen size*. A squarified treemap gives us the on-screen area of every tile for
free (`tileArea = parentScreenArea x child.size / parent.size`), so "is this tile big
enough to deserve its own selectable rectangle?" is answerable per-tile from the
camera. We only half-use that today.

### Where each symptom comes from

- **The remainder tile is a fixed-count cutoff and is terminal.** Interior tiles are
  fetched with a fixed `limit` (`BATCH_LIMIT = 200`,
  [MapTreemap.vue](../../client/src/components/MapTreemap.vue)). Everything past 200
  meaningful children becomes `omittedTail`, laid out as the synthetic `tail` node in
  [layout.ts](../../client/src/treemap/layout.ts) with `children: []` — it is never
  expanded. Because the cutoff is a **count**, a folder of thousands of similar-sized
  files puts almost all of its bytes behind that one tile (e.g. 5000 x ~1 MB: top 200
  shown, tail ~ 96% of the folder), and zoom only scales it, never subdivides it.
  `onClick` early-returns on `kind === "tail"`, so it is not even clickable.
- **Directory expansion is a coarse, count-blind pixel gate.** A directory fetches and
  shows its interior only once it exceeds `EXPAND_PX = 24` px in both dimensions
  (`drawNode` / `collectNeeded`), and below that draws as a flat neutral tile. 24px is
  large, and once expanded the fixed 200-cap reapplies.
- **The fold threshold is a global setting, not camera-derived.** `settings.minSize`
  (feature 0013) is a fixed user byte-threshold applied uniformly, independent of the
  camera. The treemap's whole advantage is that the *correct* threshold is derivable
  per-directory from the current zoom — and we aren't doing that.

## The model

Drive the fold threshold from a **pixel budget** instead of a fixed count.

Pick `MIN_TILE_PX` — the minimum side length of a tile worth showing as its own
selectable rectangle (candidate: ~12-16 px). For a directory with total bytes `S`
and current on-screen area `A_px = worldArea x k^2`, a child of `b` bytes covers
`A_px x b/S` pixels. For that to clear the budget:

```
b >= S x MIN_TILE_PX^2 / A_px
```

So the per-directory fetch threshold is:

```
minSize(dir) = S x MIN_TILE_PX^2 / A_px
```

Fetch each visible directory from `POST /api/tree/batch` with **that** `minSize`
(the param already exists). Children above it become individual tiles; children below
it fold into the remainder. This gives us:

- **A bounded, screen-filling tile set.** Only above-threshold children are ever
  materialized, so the live tile count is capped by `canvasArea / MIN_TILE_PX^2`
  (a few thousand at most) regardless of tree size — the "fill the canvas with
  selectable tiles" invariant, stated precisely.
- **Aggregates that actually break apart.** Zooming in grows `A_px`, lowers
  `minSize(dir)`, so more children cross the threshold. We realize that by
  **re-fetching the parent at the finer threshold** — which is exactly the existing
  manual `unfold()` path generalized to fire automatically off the camera.
- **One remainder concept.** `tail` (cap overflow) and `small` (feature 0013 fold)
  merge into a single "sub-threshold remainder" per directory: one aggregate tile,
  clickable, that auto-subdivides on zoom.

### The honest limit

A folder of N thousand *equal, tiny* files still folds into one remainder tile at
moderate zoom — the sum of individually-sub-pixel items is large even though no single
item clears the budget. This is correct (there is no useful way to draw thousands of
invisible tiles), and it now behaves well: the aggregate is selectable, and it *does*
keep breaking up as you zoom further, unlike today's permanent 200-cap blob. This is
the WinDirStat "sea of small files" case, made honest.

## Decision (2026-07-26)

Adopt the screen-budget model above. Three points settled:

1. **The sea-of-tiny-files case stays as one aggregate** at moderate zoom, by design.
   It is now selectable and keeps subdividing as you zoom further, which is the honest
   representation — not a bug to engineer away.
2. **Sub-threshold directories fold into the remainder too** (server-side). This is
   *required*, not cosmetic: if tiny directories were exempt from folding, a directory
   full of thousands of tiny subdirectories would emit thousands of solid tiles and
   blow the `canvasArea / MIN_TILE_PX^2` bound. Folding any node (file *or* directory)
   below the threshold keeps the tile count bounded by screen area. A folded directory
   is still reachable — clicking the remainder re-fetches finer (auto-unfold), and
   breadcrumb/list/search navigation goes through path resolution, not the folded tiles.
3. **Unify the protocol into one `remainder` field.** `omittedTail` + `foldedSmall`
   collapse into a single sub-threshold remainder in
   [shared/src/types.ts](../../shared/src/types.ts), rendered as one selectable tile.

Consequence for the server: `childrenOf`'s fold predicate broadens from
`kind = 'file' AND size < minSize` to `size < minSize` (any kind), and the single
remainder aggregates whatever falls below the threshold — no separate file/dir buckets,
no `omittedTail` vs. `foldedSmall` split.

## Implementation notes / still to settle during build

- **Re-layout stability.** Re-fetching a directory at a finer threshold re-runs
  squarify and can shift already-placed tiles. Ideally only the remainder region
  re-packs while the large tiles hold position; d3's `treemapSquarify` does not make
  that trivial. Minimum bar: gate re-fetch with **hysteresis** (only when the target
  threshold changes by, say, >2x — roughly one zoom stop) so small camera nudges never
  re-pack, and keep it on the existing settle-frame debounce.
- **Fetch churn.** Camera-derived `minSize` means zoom triggers re-fetches. The
  existing `AbortController` cancel, `pending` dedupe, and `LOAD_CAP` LRU already
  handle most of this; add a per-directory record of the last-fetched `minSize` so we
  skip a re-fetch that would not change the tile set. Net server load should *drop*:
  small-on-screen directories fetch far fewer than 200 children.
- **Making the remainder terminal-no-more.** Today `tail` has `children: []`. Either
  give it a "re-fetch parent at lower threshold" affordance, or (cleaner) have the
  planner detect a laid-out directory whose remainder is large on screen and re-fetch
  the *parent* — mirroring how `unfold()` already sets `parent.children = null` and
  re-plans. Also make the remainder tile selectable/clickable.
- **Reconciling feature 0013.** The user's global fold setting becomes a *floor*:
  `effectiveMinSize(dir) = max(settings.minSize, minSize(dir))`. The manual unfold
  still overrides to 0 for one directory.
- **`EXPAND_PX` vs. `MIN_TILE_PX`.** These likely collapse into one budget constant.
  Decide the single value and whether expansion (fetch interior) and rendering
  (draw children) share it.
- **Server budget interaction.** The batch still enforces `MAX_NODES` / `MAX_REQUESTS`
  / `truncated`. The pixel model should keep well under those in the common case;
  confirm the dense-frame path (many small directories) still chunks correctly.

## Scope

Primarily a **client** change (compute `minSize` per visible directory; generalize
unfold; merge tail/small rendering). The server already supports per-request `minSize`
and `limit`; the only possible server work is optionally folding sub-threshold
directories into the remainder, and unifying `omittedTail` + `foldedSmall` into one
remainder field in the protocol ([shared/src/types.ts](../../shared/src/types.ts)).
No scan/store changes.
