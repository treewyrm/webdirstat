import { hierarchy, treemap, treemapSquarify } from "d3-hierarchy";
import type { NodeKind, Remainder, TreeChild } from "@webdirstat/shared";

/**
 * One node in the lazily-laid-out world tree. Coordinates are in a fixed "world"
 * space; the camera maps world → screen. `children === null` means the interior
 * hasn't been fetched/laid out yet (a tile to fetch when zoom reveals it).
 */
export interface WorldNode {
  id: number;
  name: string;
  /**
   * Synthetic tile kind beyond the real filesystem ones: "remainder" is the single
   * sub-threshold + capped aggregate for a directory (issue 0003), whose
   * `foldedParentId` points at the directory to re-fetch at a finer `minSize` when the
   * camera zooms in (or on click) so it breaks apart.
   */
  kind: NodeKind | "remainder";
  size: number;
  childCount: number;
  ext?: string;
  error?: string;
  /** Modification time (ms), when known — drives the age color mode. */
  mtimeMs?: number;
  /** Relative path from the root ("" for the root). */
  path: string;
  depth: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  children: WorldNode[] | null;
  remainder?: Remainder;
  /** For a "remainder" tile: the id of the directory whose sub-threshold children it folds. */
  foldedParentId?: number;
  /** Last frame this node's interior was drawn — drives LRU eviction. */
  touched: number;
  /**
   * Cached fill-color bucket key, valid only while `fillEpoch` matches the renderer's current
   * color epoch. Filled lazily by the draw loop, never here: the color depends on display settings
   * and on age bounds that widen as more tiles load, so computing it at layout time would bake in
   * a stale value. A freshly laid-out node leaves both undefined, which never matches an epoch
   * counter, so it recomputes on first draw.
   */
  fillKey?: number;
  fillEpoch?: number;
}

interface LayoutItem {
  child?: TreeChild;
  remainder?: Remainder;
}

/**
 * Creates the root world node filling the given world rect (interior unloaded).
 * `basePath` is the world root's own path relative to the configured root — `""` for
 * the full root, or a subfolder when the view is scoped (feature 0016, Model A). Every
 * descendant appends onto it, so node paths stay **root-relative** regardless of scope.
 */
export function makeRoot(
  node: { id: number; name: string; kind: NodeKind; size: number; childCount: number },
  rect: { x0: number; y0: number; x1: number; y1: number },
  basePath = "",
): WorldNode {
  return {
    id: node.id,
    name: node.name,
    kind: node.kind,
    size: node.size,
    childCount: node.childCount,
    path: basePath,
    depth: 0,
    ...rect,
    children: null,
    touched: 0,
  };
}

/**
 * Squarifies one directory level into `node`'s world rect and attaches the child
 * WorldNodes (interiors still unloaded). The slice's sub-threshold + capped remainder
 * becomes one proportional aggregate tile (issue 0003) so layout stays stable when the
 * rest never loads and the remainder can be re-fetched finer on zoom.
 */
export function layoutInto(node: WorldNode, rows: TreeChild[], remainder?: Remainder): void {
  const w = node.x1 - node.x0;
  const h = node.y1 - node.y0;
  node.remainder = remainder;
  if (w <= 0 || h <= 0 || node.size <= 0) {
    node.children = [];
    return;
  }

  const items: LayoutItem[] = rows.map((child) => ({ child }));
  // A zero-byte remainder (only empty dirs/symlinks left) has no treemap area, so skip it.
  if (remainder && remainder.count > 0 && remainder.bytes > 0) items.push({ remainder });

  const root = hierarchy<{ items?: LayoutItem[] } | LayoutItem>({ items }, (d) => ("items" in d ? d.items : undefined))
    .sum((d) => ("child" in d && d.child ? d.child.size : "remainder" in d && d.remainder ? d.remainder.bytes : 0))
    .sort((a, b) => (b.value ?? 0) - (a.value ?? 0));

  const laid = treemap<{ items?: LayoutItem[] } | LayoutItem>()
    .tile(treemapSquarify)
    .paddingInner(0)
    .round(false)
    .size([w, h])(root);

  const children: WorldNode[] = [];
  for (const leaf of laid.leaves()) {
    const item = leaf.data as LayoutItem;
    const rect = { x0: node.x0 + leaf.x0, y0: node.y0 + leaf.y0, x1: node.x0 + leaf.x1, y1: node.y0 + leaf.y1 };
    if (item.remainder) {
      children.push({
        id: -1,
        name: `+${item.remainder.count} smaller`,
        kind: "remainder",
        size: item.remainder.bytes,
        childCount: 0,
        path: node.path,
        depth: node.depth + 1,
        foldedParentId: node.id,
        ...rect,
        children: [],
        touched: 0,
      });
    } else {
      const c = item.child!;
      children.push({
        id: c.id,
        name: c.name,
        kind: c.kind,
        size: c.size,
        childCount: c.childCount,
        ...(c.ext != null ? { ext: c.ext } : {}),
        ...(c.error != null ? { error: c.error } : {}),
        ...(c.mtimeMs != null ? { mtimeMs: c.mtimeMs } : {}),
        path: node.path ? `${node.path}/${c.name}` : c.name,
        depth: node.depth + 1,
        ...rect,
        children: c.kind === "directory" && c.childCount > 0 ? null : [],
        touched: 0,
      });
    }
  }
  node.children = children;
}

/** Depth-first index of every node currently in the world tree, keyed by id. */
export function indexById(root: WorldNode, into: Map<number, WorldNode> = new Map()): Map<number, WorldNode> {
  into.set(root.id, root);
  if (root.children) for (const child of root.children) indexById(child, into);
  return into;
}
