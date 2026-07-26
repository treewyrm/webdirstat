import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";
import { Store } from "./db.ts";
import { childrenOf } from "./nodes.ts";

const ROOT = "data";
const GEN = 1;

/** Inserts one node row, returning its id. */
function insertNode(
  store: Store,
  parentId: number | null,
  name: string,
  kind: string,
  size: number,
): number {
  const { lastInsertRowid } = store.db
    .prepare(
      "INSERT INTO node (generation, root_id, parent_id, name, kind, size) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(GEN, ROOT, parentId, name, kind, size);
  return Number(lastInsertRowid);
}

describe("childrenOf", () => {
  let store: Store;
  let parent: number;

  beforeEach(() => {
    store = Store.open(":memory:");
    parent = insertNode(store, null, "root", "directory", 0);
  });

  afterEach(() => {
    store.close();
  });

  test("returns every child size-sorted with no remainder when nothing folds or caps", () => {
    insertNode(store, parent, "big", "file", 300);
    insertNode(store, parent, "small", "file", 100);
    const result = childrenOf(store, parent, 1000, 0);
    assert.deepEqual(result.rows.map((r) => r.name), ["big", "small"]);
    assert.equal(result.childCount, 2);
    assert.equal(result.remainder, undefined);
  });

  test("the count cap folds the overflow into the remainder (count + summed bytes)", () => {
    insertNode(store, parent, "a", "file", 300);
    insertNode(store, parent, "b", "file", 200);
    insertNode(store, parent, "c", "file", 100);
    const result = childrenOf(store, parent, 1, 0);
    assert.deepEqual(result.rows.map((r) => r.name), ["a"]);
    assert.equal(result.childCount, 3);
    assert.deepEqual(result.remainder, { count: 2, bytes: 300 });
  });

  test("minSize folds sub-threshold children of ANY kind into the remainder (issue 0003)", () => {
    insertNode(store, parent, "bigfile", "file", 500);
    insertNode(store, parent, "smallfile", "file", 40);
    insertNode(store, parent, "smalldir", "directory", 30); // directories fold too now
    insertNode(store, parent, "tinylink", "symlink", 0);
    const result = childrenOf(store, parent, 1000, 100);
    assert.deepEqual(result.rows.map((r) => r.name), ["bigfile"], "only the above-threshold child is a row");
    assert.equal(result.childCount, 4, "childCount stays the true direct-child total");
    assert.deepEqual(result.remainder, { count: 3, bytes: 70 });
  });

  test("minSize = 0 is a no-op superset (folds nothing, keeps zero-size children as rows)", () => {
    insertNode(store, parent, "file", "file", 100);
    insertNode(store, parent, "emptydir", "directory", 0);
    const result = childrenOf(store, parent, 1000, 0);
    assert.equal(result.rows.length, 2);
    assert.equal(result.remainder, undefined);
  });
});
