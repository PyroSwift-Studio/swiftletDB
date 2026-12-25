import { createDb, type Key, type Scalar } from "../../src/index.js";
import {
  DIFFERENTIAL_SEEDS,
  DIFFERENTIAL_STEPS,
  runDifferential,
} from "../../test/scenario/run.js";
import { runBackfillScenario } from "../../test/scenario/backfill.js";
import { runBatchDifferential } from "../../test/scenario/batch.js";
import { RANGE_SEEDS, runRangeDifferential } from "../../test/scenario/range.js";
import {
  SUBSCRIPTION_SEEDS,
  runSubscriptionDifferential,
} from "../../test/scenario/subscriptions.js";
import {
  TOP_K_SEEDS,
  TOP_K_STEPS,
  runTopKDifferential,
} from "../../test/scenario/top-k.js";

interface WindowResult {
  ok: boolean;
  checks: number;
  failures: string[];
}

type Row = { readonly id: Key; [field: string]: Scalar };
type Patch = Partial<Omit<Row, "id">>;

const failures: string[] = [];
let checks = 0;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function deepEqual(actual: unknown, expected: unknown, message: string): void {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${message}: expected ${b}, got ${a}`);
}

function check(name: string, fn: () => void): void {
  checks += 1;
  try {
    fn();
  } catch (error) {
    failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

check("create, insert, and get", () => {
  const db = createDb();
  const rows = db.createCollection<Row>("rows");
  assert(rows.get("a") === undefined, "missing key must be undefined");
  rows.insert({ id: "a", status: "open" });
  deepEqual(rows.get("a"), { id: "a", status: "open" }, "insert must be visible");
});

check("collections and databases are isolated", () => {
  const dbA = createDb();
  const dbB = createDb();
  const a = dbA.createCollection<Row>("orders");
  const b = dbA.createCollection<Row>("returns");
  const c = dbB.createCollection<Row>("orders");
  a.insert({ id: "x", value: "a" });
  b.insert({ id: "x", value: "b" });
  assert(a.get("x")?.value === "a", "collection A leaked");
  assert(b.get("x")?.value === "b", "collection B leaked");
  assert(c.get("x") === undefined, "database isolation failed");
  let duplicateCollection = false;
  try {
    dbA.createCollection("orders");
  } catch {
    duplicateCollection = true;
  }
  assert(duplicateCollection, "duplicate collection name was accepted");
});

check("string and numeric keys stay distinct", () => {
  const rows = createDb().createCollection<Row>("rows");
  rows.insert({ id: "1", kind: "string" });
  rows.insert({ id: 1, kind: "number" });
  assert(rows.get("1")?.kind === "string", "string key read failed");
  assert(rows.get(1)?.kind === "number", "numeric key read failed");
});

check("input and result copies are isolated", () => {
  const rows = createDb().createCollection<Row>("rows");
  const input = { id: "copy", status: "open" };
  rows.insert(input);
  input.status = "closed";
  assert(rows.get("copy")?.status === "open", "input mutation leaked");
  const first = rows.get("copy");
  assert(first !== undefined, "copy record missing");
  first.status = "changed";
  assert(rows.get("copy")?.status === "open", "result mutation leaked");
});

check("duplicate keys and invalid keys throw", () => {
  const rows = createDb().createCollection<Row>("rows");
  rows.insert({ id: "dup", status: "first" });
  let duplicate = false;
  try {
    rows.insert({ id: "dup", status: "second" });
  } catch {
    duplicate = true;
  }
  assert(duplicate, "duplicate key was accepted");
  assert(rows.get("dup")?.status === "first", "duplicate overwrote the record");
  for (const key of ["", 1.5, Number.NaN, Number.POSITIVE_INFINITY, true, null]) {
    let threw = false;
    try {
      rows.get(key as unknown as Key);
    } catch {
      threw = true;
    }
    assert(threw, `invalid key ${String(key)} was accepted`);
  }
});

check("invalid records are rejected atomically", () => {
  const rows = createDb().createCollection<Row>("rows");
  rows.insert({ id: "kept", status: "intact" });
  const accessor = { status: "open" };
  Object.defineProperty(accessor, "id", { enumerable: true, get: () => "accessor" });
  const nonEnumerable = { id: "hidden" };
  Object.defineProperty(nonEnumerable, "secret", { value: 1, enumerable: false });
  const invalid: unknown[] = [
    null,
    ["array"],
    new Date(),
    { id: "nested", meta: { x: 1 } },
    { id: "undefined", value: undefined },
    { id: "function", value: () => 1 },
    { id: "symbol", value: Symbol("v") },
    accessor,
    nonEnumerable,
    { id: "symbol-key", [Symbol("extra")]: 1 },
    { status: "missing id" },
    { id: "" },
    { id: 1.5 },
    { id: Number.MAX_SAFE_INTEGER + 1 },
  ];
  for (const record of invalid) {
    let threw = false;
    try {
      rows.insert(record as Row);
    } catch {
      threw = true;
    }
    assert(threw, `invalid record was accepted: ${String(record)}`);
  }
  assert(rows.get("kept")?.status === "intact", "failed write changed state");
  assert(rows.get("nested") === undefined, "invalid record became visible");
});

check("update and delete are atomic", () => {
  const rows = createDb().createCollection<Row>("rows");
  rows.insert({ id: "a", status: "open", amount: 1 });
  const before = rows.get("a");

  assert(rows.update("a", { status: "paid" }) === true, "update hit false");
  deepEqual(rows.get("a"), { id: "a", status: "paid", amount: 1 }, "update not visible");

  let invalidPatch = false;
  try {
    rows.update("a", { nested: { value: 1 } } as unknown as Patch);
  } catch {
    invalidPatch = true;
  }
  assert(invalidPatch, "invalid patch was accepted");
  deepEqual(rows.get("a"), { id: "a", status: "paid", amount: 1 }, "failed update changed state");
  deepEqual(before, { id: "a", status: "open", amount: 1 }, "failed update changed a prior result");

  let idPatch = false;
  try {
    rows.update("a", { id: "b" } as unknown as Patch);
  } catch {
    idPatch = true;
  }
  assert(idPatch, "id patch was accepted");

  assert(rows.update("missing", { status: "paid" }) === false, "missing update hit");
  assert(rows.get("missing") === undefined, "missing update inserted a record");
  let missingInvalidPatch = false;
  try {
    rows.update("missing", { nested: { value: 1 } } as unknown as Patch);
  } catch {
    missingInvalidPatch = true;
  }
  assert(missingInvalidPatch, "invalid patch on a missing key was accepted");

  assert(rows.delete("a") === true, "delete hit false");
  assert(rows.get("a") === undefined, "delete not visible");
  assert(rows.delete("a") === false, "second delete hit");
  deepEqual(before, { id: "a", status: "open", amount: 1 }, "delete changed a prior result");

  rows.insert({ id: "a", status: "reinserted" });
  assert(rows.get("a")?.status === "reinserted", "reinsert after delete failed");
  assert(rows.update("a", { status: "updated" }) === true, "update after reinsert failed");
  assert(rows.get("a")?.status === "updated", "update after reinsert not visible");
});

check("ordered where, limit, and re-exec", () => {
  const rows = createDb().createCollection<Row>("rows");
  rows.insert({ id: "a", status: "open", amount: 2 });
  rows.insert({ id: "b", status: "paid", amount: 1 });
  rows.insert({ id: "c", status: "open", amount: 3 });

  const open = rows.where({ status: "open" });
  const top = open.orderBy("amount", "desc").limit(2);
  deepEqual(top.exec().map((row) => row.id), ["c", "a"], "ordered where failed");

  rows.insert({ id: "d", status: "open", amount: 4 });
  deepEqual(open.exec().map((row) => row.id), ["a", "c", "d"], "live re-exec failed");
  deepEqual(top.exec().map((row) => row.id), ["d", "c"], "limit re-exec failed");

  const result = top.exec();
  result[0].amount = -1;
  assert(top.exec()[0].amount === 4, "query result copy leaked");

  rows.update("c", { status: "paid" });
  deepEqual(open.exec().map((row) => row.id), ["a", "d"], "update not seen by query");
  rows.delete("a");
  deepEqual(open.exec().map((row) => row.id), ["d"], "delete not seen by query");
  rows.insert({ id: "a", status: "open", amount: 5 });
  deepEqual(open.exec().map((row) => row.id), ["d", "a"], "reinsert order failed");
});

check("seeded differential replay", () => {
  for (const seed of DIFFERENTIAL_SEEDS) {
    const result = runDifferential(seed);
    assert(result.steps === DIFFERENTIAL_STEPS, `seed ${seed} ran ${result.steps} steps`);
  }
});

for (const seed of RANGE_SEEDS) {
  check(`range differential seed ${seed}`, () => {
    const result = runRangeDifferential(seed);
    assert(result.builds === 8, `seed ${seed}: expected 8 index builds, got ${result.builds}`);
    assert(result.indexedQueries > 0, `seed ${seed}: indexed range path did not run`);
    assert(result.fullScanQueries > 0, `seed ${seed}: full-scan range path did not run`);
  });
}

check("order backfill replay", () => {
  const result = runBackfillScenario();
  assert(result.orders === 120, `backfill expected 120 orders, got ${result.orders}`);
  assert(result.topLimit === 50, `backfill expected top 50, got ${result.topLimit}`);
});

check("atomic batch replay", () => {
  for (const seed of [7, 20261203]) {
    const result = runBatchDifferential(seed);
    assert(result.steps === 148, `seed ${seed} ran ${result.steps} steps`);
    assert(result.aborts > 0, `seed ${seed} ran no aborted batches`);
    assert(result.crossCollectionBatches > 0, `seed ${seed} ran no cross-collection batches`);
    assert(result.noopBatches > 0, `seed ${seed} ran no no-op batches`);
  }
});

check("query subscriptions deliver ordered changes", () => {
  const rows = createDb().createCollection<Row>("rows");
  rows.insert({ id: "a", status: "open", amount: 1 });
  const seen: string[] = [];
  const unsubscribe = rows
    .where({ status: "open" })
    .orderBy("amount", "asc")
    .subscribe((delivered) => {
      seen.push(delivered.map((row) => String(row.id)).join(","));
    });
  rows.insert({ id: "b", status: "open", amount: 0 });
  unsubscribe();
  unsubscribe();
  rows.insert({ id: "c", status: "open", amount: 2 });
  deepEqual(seen, ["a", "b,a"], "subscription delivery failed");
});

check("query subscription replay", () => {
  for (const seed of SUBSCRIPTION_SEEDS) {
    const result = runSubscriptionDifferential(seed);
    assert(result.steps === 160, `seed ${seed} ran ${result.steps} steps`);
    assert(result.notifications > 0, `seed ${seed} ran no notifications`);
    assert(result.aborts > 0, `seed ${seed} ran no aborted steps`);
    assert(result.noops > 0, `seed ${seed} ran no no-op steps`);
  }
});

check("incremental top-K replay", () => {
  for (const seed of TOP_K_SEEDS) {
    const result = runTopKDifferential(seed);
    assert(result.steps === TOP_K_STEPS + 1, `seed ${seed} ran ${result.steps} steps`);
    assert(result.notifications > 0, `seed ${seed} ran no notifications`);
    assert(result.rebuilds > 0, `seed ${seed} ran no incremental rebuilds`);
    assert(result.fallbacks > 0, `seed ${seed} ran no forced fallbacks`);
  }
});

window.__swiftletdbBrowser = { ok: failures.length === 0, checks, failures };
