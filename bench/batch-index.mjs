// node --expose-gc bench/batch-index.mjs [path/to/dist] [--metadata-only]
// Local synthetic comparison. Run separately against the baseline and candidate.
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { cpus } from "node:os";

const dist = resolve(process.argv[2] ?? "dist");
const { createDb } = await import(pathToFileURL(resolve(dist, "index.js")));
const { RangeIndex } = await import(pathToFileURL(resolve(dist, "range-index.js")));
if (!global.gc) throw new Error("Run with --expose-gc");

const sizes = [10_000, 50_000, 100_000];
const batches = [1, 64, 512, 1024, 2048, 4096];
function makeRows(n) {
  return Array.from({ length: n }, (_, id) => ({ id, amount: (id * 2654435761) % 100000 }));
}
function updates(rows, m) {
  return Array.from({ length: m }, (_, k) => {
    const id = Math.floor(k * rows.length / m);
    return { id, old: rows[id].amount, next: (rows[id].amount + 50000) % 100000 };
  });
}
function median(xs) {
  return xs.sort((a, b) => a - b)[xs.length >> 1];
}
function timed(run) {
  for (let i = 0; i < 2; i++) run(i);
  return median(Array.from({ length: 5 }, (_, i) => {
    const start = performance.now();
    run(i);
    return performance.now() - start;
  }));
}
function maintenance(rows, changes, mode) {
  const map = new Map(rows.map(row => [row.id, row]));
  const index = new RangeIndex("amount");
  index.ensureBuilt(map);
  return timed(rep => {
    for (const change of changes) {
      const before = map.get(change.id);
      const after = { id: change.id, amount: rep % 2 === 0 ? change.next : change.old };
      map.set(change.id, after);
      if (mode === "splice") index.applyDelta(change.id, before, after);
    }
    if (mode === "rebuild") index.rebuild(map);
  });
}
function commit(rows, changes, kind = "amount") {
  const db = createDb();
  const table = db.createCollection("orders");
  db.batch(tx => {
    const target = tx.collection("orders");
    for (const row of rows) target.insert(row);
  });
  // Build index outside timed samples; no subscribers or result copying in the timed path.
  table.range("amount", { gte: 0 }).orderBy("amount", "asc").exec();
  return timed(rep => db.batch(tx => {
    const target = tx.collection("orders");
    for (const change of changes) {
      const patch = kind === "amount"
        ? { amount: rep % 2 === 0 ? change.next : change.old }
        : { note: rep % 2 === 0 ? "a" : "b" };
      if (kind === "one-indexed" && change === changes[0]) {
        patch.amount = rep % 2 === 0 ? change.next : change.old;
      }
      target.update(change.id, patch);
    }
  }));
}
function heap() {
  for (let i = 0; i < 3; i++) global.gc();
  return process.memoryUsage().heapUsed;
}
function retained() {
  const db = createDb();
  const table = db.createCollection("orders");
  db.batch(tx => {
    const target = tx.collection("orders");
    for (const row of makeRows(100_000)) target.insert(row);
  });
  const before = heap();
  table.range("amount", { gte: 0 }).orderBy("amount", "asc").exec();
  const after = heap();
  // Keep db/table live through the second GC.
  if (!table.where({id: 99999}).exists()) throw new Error("fixture lost");
  return { before, after, indexBytes: after - before };
}
const results = [];
for (const n of process.argv.includes("--metadata-only") ? [] : sizes) {
  const rows = makeRows(n);
  for (const m of batches) {
    const changes = updates(rows, m);
    results.push({
      rows: n, changed: m,
      spliceMs: maintenance(rows, changes, "splice"),
      rebuildMs: RangeIndex.prototype.rebuild ? maintenance(rows, changes, "rebuild") : null,
      commitMs: commit(rows, changes),
    });
  }
  global.gc();
}
const metadata = [];
for (const n of sizes) {
  const rows = makeRows(n);
  const changes = updates(rows, 2048);
  for (const kind of ["metadata", "one-indexed"]) {
    metadata.push({ rows: n, changed: changes.length, kind, commitMs: commit(rows, changes, kind) });
  }
}
const memory = process.argv.includes("--metadata-only") ? [] : Array.from({ length: 3 }, retained);
console.log(JSON.stringify({
  node: process.version, platform: process.platform, arch: process.arch,
  cpu: cpus()[0].model, results, metadata, memory,
}, null, 2));
