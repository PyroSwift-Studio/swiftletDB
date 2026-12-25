import type { RowDelta, RowMap } from "./internal.js";
import { compareKeys, compareScalars, hasField } from "./order.js";
import type { Key, Row, Scalar } from "./types.js";
import { snapshotBounds } from "./validate.js";

export interface RangeBound {
  readonly value: Scalar;
  readonly inclusive: boolean;
}

/** One ANDed range condition, snapshotted at query construction. */
export interface RangePredicate {
  readonly field: string;
  readonly lower?: RangeBound;
  readonly upper?: RangeBound;
}

/** Read access to the committed collection state used by indexed queries. */
export interface RangeIndexAccess {
  readonly name: string;
  readonly rows: () => RowMap;
  readonly index: (field: string) => RangeIndex;
  readonly equality?: (
    conditions: readonly (readonly [string, Scalar])[],
  ) => readonly Key[] | undefined;
}

export const rangeIndexStats = {
  builds: 0,
  indexedQueries: 0,
  fullScanQueries: 0,
};

export function resetRangeIndexStats(): void {
  rangeIndexStats.builds = 0;
  rangeIndexStats.indexedQueries = 0;
  rangeIndexStats.fullScanQueries = 0;
}

let rangeIndexEnabled = true;

export function setRangeIndexEnabled(enabled: boolean): void {
  if (typeof enabled !== "boolean") {
    throw new Error("Range index switch must be a boolean");
  }
  rangeIndexEnabled = enabled;
}

export function isRangeIndexEnabled(): boolean {
  return rangeIndexEnabled;
}

export function snapshotRange(field: string, bounds: unknown): RangePredicate {
  const snapshot = snapshotBounds(bounds);
  const predicate: { field: string; lower?: RangeBound; upper?: RangeBound } = { field };
  if (hasField(snapshot, "gte")) {
    predicate.lower = { value: snapshot.gte, inclusive: true };
  } else if (hasField(snapshot, "gt")) {
    predicate.lower = { value: snapshot.gt, inclusive: false };
  }
  if (hasField(snapshot, "lte")) {
    predicate.upper = { value: snapshot.lte, inclusive: true };
  } else if (hasField(snapshot, "lt")) {
    predicate.upper = { value: snapshot.lt, inclusive: false };
  }
  return predicate;
}

/**
 * A lazily built sorted view of one collection field, stored as parallel key
 * and value arrays so an indexed row costs two array slots instead of an
 * entry object. Rows without the field are absent because a range never
 * matches a missing field. Entries use the v0.1 field order and break ties by
 * key ascending, matching `orderBy`.
 *
 * Positions are indexes into the parallel arrays; `select` returns a half-open
 * window and `iterate` yields positions so reads do not allocate per entry.
 *
 * shortcut: sorted-array insert/delete is O(n); upgrade to a tree if indexed
 * field updates dominate a workload.
 */
export class RangeIndex {
  readonly #field: string;
  #keys: Key[] = [];
  #values: Scalar[] = [];
  #built = false;

  constructor(field: string) {
    this.#field = field;
  }

  ensureBuilt(rows: RowMap): void {
    if (this.#built) return;
    this.#build(rows);
    this.#built = true;
    rangeIndexStats.builds += 1;
  }

  /** Replaces a built index with one pass over the committed rows. */
  rebuild(rows: RowMap): void {
    if (!this.#built) return;
    this.#build(rows);
  }

  #build(rows: RowMap): void {
    const keys: Key[] = [];
    const values: Scalar[] = [];
    for (const [key, row] of rows) {
      if (hasField(row, this.#field)) {
        keys.push(key);
        values.push(row[this.#field]);
      }
    }
    const order = new Uint32Array(keys.length);
    for (let index = 0; index < order.length; index += 1) order[index] = index;
    order.sort((a, b) => {
      const primary = compareScalars(values[a]!, values[b]!);
      return primary !== 0 ? primary : compareKeys(keys[a]!, keys[b]!);
    });
    const sortedKeys: Key[] = new Array(keys.length);
    const sortedValues: Scalar[] = new Array(values.length);
    for (let index = 0; index < order.length; index += 1) {
      const position = order[index]!;
      sortedKeys[index] = keys[position]!;
      sortedValues[index] = values[position]!;
    }
    this.#keys = sortedKeys;
    this.#values = sortedValues;
  }

  entryCount(rows: RowMap): number {
    this.ensureBuilt(rows);
    return this.#keys.length;
  }

  keyAt(position: number): Key {
    return this.#keys[position]!;
  }

  /** Ordered positions within bounds, optionally strictly after a cursor. */
  *iterate(
    direction: "asc" | "desc",
    lower: RangeBound | undefined,
    upper: RangeBound | undefined,
    cursor?: readonly [Scalar | undefined, Key],
  ): IterableIterator<number> {
    const values = this.#values;
    let start = lower === undefined ? 0 : this.#position(lower.value, undefined, !lower.inclusive);
    let end = upper === undefined ? values.length : this.#position(upper.value, undefined, upper.inclusive);
    if (cursor !== undefined) {
      const [value, key] = cursor;
      const after = this.#position(value, key, true);
      if (direction === "asc") {
        start = Math.max(start, after);
      } else {
        const groupEnd = Math.min(end, this.#position(value, undefined, true));
        for (let i = Math.max(start, after); i < groupEnd; ++i) yield i;
        end = Math.min(end, this.#position(value));
      }
    }
    if (direction === "asc") {
      for (let i = start; i < end; ++i) yield i;
      return;
    }
    while (end > start) {
      const value = values[end - 1]!;
      let groupStart = end - 1;
      while (groupStart > start && compareScalars(values[groupStart - 1]!, value) === 0) --groupStart;
      for (let i = groupStart; i < end; ++i) yield i;
      end = groupStart;
    }
  }

  applyCommit(rows: RowMap, deltas: ReadonlyMap<Key, RowDelta>): void {
    if (!this.#built) return;
    // Crossover measured by bench/batch-index.mjs.
    const rebuildThreshold = 1024;
    if (deltas.size >= rebuildThreshold) {
      let changed = 0;
      for (const { before, after } of deltas.values()) {
        if (this.#indexedValue(before) !== this.#indexedValue(after) && ++changed === rebuildThreshold) {
          this.rebuild(rows);
          return;
        }
      }
      if (changed === 0) return;
    }
    for (const [id, { before, after }] of deltas) this.applyDelta(id, before, after);
  }

  #indexedValue(row: Row | undefined): Scalar | undefined {
    return row !== undefined && hasField(row, this.#field) ? row[this.#field] : undefined;
  }

  /** Keeps a built index exact after one committed insert, update, or delete. */
  applyDelta(id: Key, before: Row | undefined, after: Row | undefined): void {
    if (!this.#built) return;
    const oldValue = this.#indexedValue(before);
    const newValue = this.#indexedValue(after);
    if (oldValue === newValue) return;
    if (oldValue !== undefined) this.#remove(oldValue, id);
    if (newValue !== undefined) this.#insert(newValue, id);
  }

  #position(value: Scalar | undefined, key?: Key, exclusive = false): number {
    let low = 0;
    let high = this.#keys.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      const primary = compareScalars(this.#values[middle]!, value);
      const order = primary || (key === undefined ? 0 : compareKeys(this.#keys[middle]!, key));
      if (order < 0 || (exclusive && order === 0)) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  #insert(value: Scalar, key: Key): void {
    const position = this.#position(value, key);
    this.#keys.splice(position, 0, key);
    this.#values.splice(position, 0, value);
  }

  #remove(value: Scalar, key: Key): void {
    const position = this.#position(value, key);
    if (
      this.#keys[position] === key &&
      compareScalars(this.#values[position]!, value) === 0
    ) {
      this.#keys.splice(position, 1);
      this.#values.splice(position, 1);
    }
  }
}
