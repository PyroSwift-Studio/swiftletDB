import {
  createDb,
  type Collection,
  type Key,
  type Query,
  type Scalar,
} from "../../src/index.js";
import { ModelDatabase, type ModelRow } from "./model.js";

export interface ScenarioRow {
  readonly id: Key;
  readonly status?: Scalar;
  readonly amount?: Scalar;
  readonly mixed?: Scalar;
  readonly note?: Scalar;
  [field: string]: Scalar;
}

export const DEFAULT_DIFFERENTIAL_SEEDS: readonly number[] = [1, 42, 20261202];

// SWIFTLETDB_SEEDS=1,2,3 overrides the seed list in Node and, via esbuild define, in the browser bundle.
export function parseSeedList(raw: string | undefined): readonly number[] {
  if (raw === undefined || raw.trim() === "") return DEFAULT_DIFFERENTIAL_SEEDS;
  return raw.split(",").map((part) => {
    const text = part.trim();
    if (!/^\d+$/.test(text)) throw new Error(`SWIFTLETDB_SEEDS: invalid seed "${text}"`);
    return Number(text);
  });
}

export const DIFFERENTIAL_SEEDS: readonly number[] = parseSeedList(process.env.SWIFTLETDB_SEEDS);
export const DIFFERENTIAL_STEPS = 120;

interface Probe {
  readonly name: string;
  readonly conditions: Partial<ScenarioRow>;
  readonly order?: { readonly field: string; readonly direction: "asc" | "desc" };
  readonly limit?: number;
}

const PROBES: readonly Probe[] = [
  {
    name: "pending-top-50-desc",
    conditions: { status: "pending" },
    order: { field: "amount", direction: "desc" },
    limit: 50,
  },
  {
    name: "pending-asc",
    conditions: { status: "pending" },
    order: { field: "amount", direction: "asc" },
    limit: 50,
  },
  { name: "all-insertion", conditions: {} },
  {
    name: "all-id-asc",
    conditions: {},
    order: { field: "id", direction: "asc" },
  },
  {
    name: "mixed-asc",
    conditions: {},
    order: { field: "mixed", direction: "asc" },
  },
  { name: "pending-amount", conditions: { status: "pending", amount: 3 } },
  { name: "mixed-null", conditions: { mixed: null } },
  { name: "note-null", conditions: { note: null } },
];

interface QueryOrderOp {
  readonly field: string;
  readonly direction: unknown;
}

interface QueryOp {
  readonly kind: "query";
  readonly wheres: readonly unknown[];
  readonly order?: QueryOrderOp;
  readonly limit?: unknown;
}

interface MutableQueryOp {
  readonly kind: "query";
  readonly wheres: unknown[];
  order?: QueryOrderOp;
  limit?: unknown;
}

type ScenarioOp =
  | { readonly kind: "insert"; readonly record: unknown }
  | { readonly kind: "get"; readonly id: unknown }
  | { readonly kind: "update"; readonly id: unknown; readonly patch: unknown }
  | { readonly kind: "delete"; readonly id: unknown }
  | QueryOp;

interface Outcome {
  readonly threw: boolean;
  readonly value?: unknown;
}

export class SeededRandom {
  #state: number;

  constructor(seed: number) {
    this.#state = seed >>> 0;
  }

  next(): number {
    this.#state = (this.#state + 0x6d2b79f5) >>> 0;
    let value = this.#state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  }

  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }

  pick<T>(values: readonly T[]): T {
    return values[this.int(0, values.length - 1)]!;
  }

  chance(probability: number): boolean {
    return this.next() < probability;
  }
}

function describe(value: unknown, seen = new Set<object>()): string {
  if (value === undefined) return "undefined";
  if (value === null) return "null";

  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "string":
      return JSON.stringify(value);
    case "number":
      if (Number.isNaN(value)) return "NaN";
      if (value === Number.POSITIVE_INFINITY) return "Infinity";
      if (value === Number.NEGATIVE_INFINITY) return "-Infinity";
      if (Object.is(value, -0)) return "-0";
      return String(value);
    case "bigint":
      return `bigint:${value.toString()}n`;
    case "symbol":
      return `symbol:${String(value.description)}`;
    case "function":
      return `function:${value.name || "(anonymous)"}`;
    case "object":
      break;
  }

  if (value === null || typeof value !== "object") return String(value);
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => describe(item, seen)).join(",")}]`;
  }

  const parts: string[] = [];
  for (const key of Object.getOwnPropertyNames(value).sort()) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    const flags = descriptor.enumerable ? "" : "(non-enumerable)";
    const rendered =
      descriptor.get !== undefined || descriptor.set !== undefined
        ? `${descriptor.get !== undefined ? "getter" : ""}${descriptor.set !== undefined ? "setter" : ""}`
        : describe(descriptor.value, seen);
    parts.push(`${JSON.stringify(key)}:${rendered}${flags}`);
  }
  for (const symbol of Object.getOwnPropertySymbols(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, symbol)!;
    const rendered =
      descriptor.get !== undefined || descriptor.set !== undefined
        ? "accessor"
        : describe(descriptor.value, seen);
    parts.push(`symbol(${String(symbol.description)}):${rendered}`);
  }
  return `{${parts.join(",")}}`;
}

function capture(fn: () => unknown): Outcome {
  try {
    return { threw: false, value: fn() };
  } catch {
    return { threw: true };
  }
}

function reportMismatch(
  seed: number,
  step: number,
  ops: readonly ScenarioOp[],
  expected: unknown,
  actual: unknown,
): never {
  throw new Error(
    [
      "Differential mismatch",
      `seed: ${seed}`,
      `step: ${step}`,
      `prefix: ${describe(ops.slice(0, step + 1))}`,
      `expected: ${describe(expected)}`,
      `actual: ${describe(actual)}`,
    ].join("\n"),
  );
}

function selfCheckReporter(): void {
  const ops: ScenarioOp[] = [
    {
      kind: "insert",
      record: { id: undefined, mixed: Symbol("synthetic"), fn: () => 1, big: 1n },
    },
  ];
  try {
    reportMismatch(7, 0, ops, "expected", "actual");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const required = ["seed: 7", "step: 0", "prefix:", "undefined", "symbol:", "function:", "bigint:"];
    if (required.some((text) => !message.includes(text))) {
      throw new Error("Differential failure reporter self-check failed");
    }
    return;
  }
  throw new Error("Differential failure reporter did not throw");
}

function applyQuery(collection: Collection<ScenarioRow>, op: QueryOp): unknown {
  const first = op.wheres.length === 0 ? {} : op.wheres[0];
  let query: Query<ScenarioRow> = collection.where(first as Partial<ScenarioRow>);
  for (let index = 1; index < op.wheres.length; index += 1) {
    query = query.where(op.wheres[index] as Partial<ScenarioRow>);
  }
  const order = op.order;
  if (order !== undefined) {
    query = query.orderBy(order.field, order.direction as "asc" | "desc");
  }
  const limit = op.limit;
  if (limit !== undefined) {
    query = query.limit(limit as number);
  }
  return query.exec();
}

function applyActual(collection: Collection<ScenarioRow>, op: ScenarioOp): unknown {
  switch (op.kind) {
    case "insert":
      return collection.insert(op.record as ScenarioRow);
    case "get":
      return collection.get(op.id as ScenarioRow["id"]);
    case "update":
      return collection.update(
        op.id as ScenarioRow["id"],
        op.patch as Partial<Omit<ScenarioRow, "id">>,
      );
    case "delete":
      return collection.delete(op.id as ScenarioRow["id"]);
    case "query":
      return applyQuery(collection, op);
  }
}

function applyModel(model: ModelDatabase, op: ScenarioOp): unknown {
  switch (op.kind) {
    case "insert":
      return model.insert(op.record);
    case "get":
      return model.get(op.id);
    case "update":
      return model.update(op.id, op.patch);
    case "delete":
      return model.delete(op.id);
    case "query": {
      const first = op.wheres.length === 0 ? {} : op.wheres[0];
      let query = model.where(first);
      for (let index = 1; index < op.wheres.length; index += 1) {
        query = query.where(op.wheres[index]);
      }
      const order = op.order;
      if (order !== undefined) {
        query = query.orderBy(order.field, order.direction);
      }
      const limit = op.limit;
      if (limit !== undefined) {
        query = query.limit(limit);
      }
      return query.exec();
    }
  }
}

function runProbeActual(
  collection: Collection<ScenarioRow>,
  probe: Probe,
): ScenarioRow[] {
  let query = collection.where(probe.conditions);
  const order = probe.order;
  if (order !== undefined) {
    query = query.orderBy(order.field, order.direction);
  }
  const limit = probe.limit;
  if (limit !== undefined) {
    query = query.limit(limit);
  }
  return query.exec();
}

function runProbeModel(model: ModelDatabase, probe: Probe): ModelRow[] {
  let query = model.where(probe.conditions);
  const order = probe.order;
  if (order !== undefined) {
    query = query.orderBy(order.field, order.direction);
  }
  const limit = probe.limit;
  if (limit !== undefined) {
    query = query.limit(limit);
  }
  return query.exec();
}

const VALID_IDS: readonly Key[] = [
  -1,
  0,
  1,
  2,
  3,
  4,
  10,
  "1",
  "2",
  "3",
  "k1",
  "k2",
  "alpha",
  "missing",
  "__proto__",
];

const INVALID_IDS: readonly unknown[] = [
  "",
  1.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  true,
  null,
  undefined,
  {},
  [],
  1n,
  Symbol("key"),
];

class InvalidRecordClass {
  readonly id: Key;
  readonly status = "pending";

  constructor(id: Key) {
    this.id = id;
  }
}

class InvalidConditionsClass {
  readonly status = "pending";
}

class InvalidPatchClass {
  readonly status = "pending";
}

function accessorRecord(id: Key): Record<string, unknown> {
  const record: Record<string, unknown> = { id, status: "pending" };
  Object.defineProperty(record, "amount", { enumerable: true, get: () => 1 });
  return record;
}

function nonEnumerableRecord(id: Key): Record<string, unknown> {
  const record: Record<string, unknown> = { id, status: "pending" };
  Object.defineProperty(record, "amount", { enumerable: false, value: 1 });
  return record;
}

function accessorPatch(): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  Object.defineProperty(patch, "status", { enumerable: true, get: () => "pending" });
  return patch;
}

function nonEnumerablePatch(): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  Object.defineProperty(patch, "status", { enumerable: false, value: "pending" });
  return patch;
}

function accessorConditions(): Record<string, unknown> {
  const conditions: Record<string, unknown> = {};
  Object.defineProperty(conditions, "status", {
    enumerable: true,
    get: () => "pending",
  });
  return conditions;
}

function nonEnumerableConditions(): Record<string, unknown> {
  const conditions: Record<string, unknown> = {};
  Object.defineProperty(conditions, "status", {
    enumerable: false,
    value: "pending",
  });
  return conditions;
}

function makeInitialRecord(id: Key, index: number): Record<string, Scalar> {
  const record: Record<string, Scalar> = {
    id,
    status: index % 3 === 0 ? "done" : "pending",
    amount: (index * 5) % 7,
  };
  if (index % 5 === 1) record.mixed = null;
  else if (index % 5 === 2) record.mixed = false;
  else if (index % 5 === 3) record.mixed = index % 3;
  else if (index % 5 === 4) record.mixed = ["a", "B", "aa"][index % 3]!;
  if (index % 4 === 1) record.note = null;
  else if (index % 4 === 2) record.note = `n${index % 2}`;
  return record;
}

function makeValidRecord(rng: SeededRandom, id: Key): Record<string, Scalar> {
  const record: Record<string, Scalar> = {
    id,
    status: rng.pick(["pending", "done"]),
    amount: rng.int(0, 9),
  };
  const mixed = rng.int(0, 4);
  if (mixed === 1) record.mixed = null;
  else if (mixed === 2) record.mixed = rng.chance(0.5);
  else if (mixed === 3) record.mixed = rng.int(0, 5);
  else if (mixed === 4) record.mixed = rng.pick(["a", "B", "aa", "Z", "\uFFFF"]);
  const note = rng.int(0, 2);
  if (note === 1) record.note = null;
  else if (note === 2) record.note = rng.pick(["n1", "n2", ""]);
  return record;
}

function makeInvalidRecord(rng: SeededRandom): unknown {
  const id = rng.pick(VALID_IDS);
  const options: unknown[] = [
    null,
    undefined,
    [],
    { status: "pending" },
    { id: "", status: "pending" },
    { id: 1.5, status: "pending" },
    { id: Number.NaN, status: "pending" },
    { id: true, status: "pending" },
    { id, mixed: undefined },
    { id, mixed: { value: 1 } },
    { id, mixed: [1] },
    { id, mixed: () => 1 },
    { id, mixed: Symbol("value") },
    { id, mixed: 1n },
    { id, mixed: Number.NaN },
    { id, mixed: Number.POSITIVE_INFINITY },
    { id, [Symbol("extra")]: 1 },
    accessorRecord(id),
    nonEnumerableRecord(id),
    new InvalidRecordClass(id),
  ];
  return rng.pick(options);
}

function makeValidPatch(rng: SeededRandom): Record<string, Scalar> {
  const patch: Record<string, Scalar> = {};
  if (rng.chance(0.85)) patch.status = rng.pick(["pending", "done"]);
  if (rng.chance(0.75)) patch.amount = rng.int(0, 9);
  if (rng.chance(0.6)) {
    const mixed = rng.int(0, 4);
    if (mixed === 0) patch.mixed = null;
    else if (mixed === 1) patch.mixed = rng.chance(0.5);
    else if (mixed === 2) patch.mixed = rng.int(0, 5);
    else if (mixed === 3) patch.mixed = rng.pick(["a", "B", "aa", "Z"]);
  }
  if (rng.chance(0.5)) {
    patch.note = rng.chance(0.5) ? null : rng.pick(["n1", "n2", ""]);
  }
  return patch;
}

function makeInvalidPatch(rng: SeededRandom, id: unknown): unknown {
  const options: unknown[] = [
    null,
    undefined,
    [],
    { id },
    { status: undefined },
    { mixed: { value: 1 } },
    { mixed: [1] },
    { mixed: () => 1 },
    { mixed: Symbol("value") },
    { mixed: 1n },
    { mixed: Number.NaN },
    { mixed: Number.POSITIVE_INFINITY },
    { [Symbol("extra")]: 1 },
    accessorPatch(),
    nonEnumerablePatch(),
    new InvalidPatchClass(),
  ];
  return rng.pick(options);
}

function makeValidConditions(rng: SeededRandom): Record<string, Scalar> {
  const options: Array<Record<string, Scalar>> = [
    {},
    { status: "pending" },
    { status: "done" },
    { amount: rng.int(0, 9) },
    { mixed: null },
    { mixed: false },
    { mixed: rng.pick(["a", "B", "aa", "Z"]) },
    { note: null },
    { note: "n1" },
    { id: rng.pick(VALID_IDS) },
    { status: "pending", amount: rng.int(0, 9) },
    { status: "done", note: null },
  ];
  return rng.pick(options);
}

function makeInvalidConditions(rng: SeededRandom): unknown {
  const id = rng.pick(VALID_IDS);
  const options: unknown[] = [
    null,
    undefined,
    [],
    ["status"],
    { status: undefined },
    { status: { value: "pending" } },
    { mixed: [1] },
    { mixed: () => 1 },
    { mixed: Symbol("value") },
    { mixed: 1n },
    { mixed: Number.NaN },
    { mixed: Number.POSITIVE_INFINITY },
    { id, [Symbol("extra")]: 1 },
    accessorConditions(),
    nonEnumerableConditions(),
    Object.create({ status: "pending" }),
    new InvalidConditionsClass(),
  ];
  return rng.pick(options);
}

const ORDER_FIELDS = ["status", "amount", "mixed", "note", "id", "missingField"];
const INVALID_DIRECTIONS: readonly unknown[] = ["up", "", undefined, null];
const INVALID_LIMITS: readonly unknown[] = [
  -1,
  1.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  Number.MAX_SAFE_INTEGER + 1,
  "2",
  null,
];

function makeInsertOp(rng: SeededRandom): ScenarioOp {
  if (rng.chance(0.3)) {
    return { kind: "insert", record: makeInvalidRecord(rng) };
  }
  const id = rng.pick(VALID_IDS);
  if (rng.chance(0.12)) {
    const bare = Object.create(null) as Record<string, Scalar>;
    Object.assign(bare, makeValidRecord(rng, id));
    return { kind: "insert", record: bare };
  }
  return { kind: "insert", record: makeValidRecord(rng, id) };
}

function makeUpdateOp(rng: SeededRandom): ScenarioOp {
  const id = rng.chance(0.12) ? rng.pick(INVALID_IDS) : rng.pick(VALID_IDS);
  const patch = rng.chance(0.35)
    ? makeInvalidPatch(rng, id)
    : makeValidPatch(rng);
  return { kind: "update", id, patch };
}

function makeDeleteOp(rng: SeededRandom): ScenarioOp {
  return {
    kind: "delete",
    id: rng.chance(0.15) ? rng.pick(INVALID_IDS) : rng.pick(VALID_IDS),
  };
}

function makeGetOp(rng: SeededRandom): ScenarioOp {
  return {
    kind: "get",
    id: rng.chance(0.15) ? rng.pick(INVALID_IDS) : rng.pick(VALID_IDS),
  };
}

function makeQueryOp(rng: SeededRandom): ScenarioOp {
  const op: MutableQueryOp = { kind: "query", wheres: [] };
  if (rng.chance(0.18)) {
    op.wheres.push(makeInvalidConditions(rng));
  } else {
    op.wheres.push(makeValidConditions(rng));
  }
  if (rng.chance(0.4)) {
    op.wheres.push(
      rng.chance(0.22) ? makeInvalidConditions(rng) : makeValidConditions(rng),
    );
  }
  if (rng.chance(0.7)) {
    op.order = {
      field: rng.pick(ORDER_FIELDS),
      direction: rng.chance(0.18)
        ? rng.pick(INVALID_DIRECTIONS)
        : rng.pick(["asc", "desc"]),
    };
  }
  if (rng.chance(0.6)) {
    op.limit = rng.chance(0.2) ? rng.pick(INVALID_LIMITS) : rng.int(0, 5);
  }
  return op;
}

function makeRandomOp(rng: SeededRandom): ScenarioOp {
  const roll = rng.int(0, 99);
  if (roll < 22) return makeInsertOp(rng);
  if (roll < 42) return makeUpdateOp(rng);
  if (roll < 56) return makeDeleteOp(rng);
  if (roll < 70) return makeGetOp(rng);
  return makeQueryOp(rng);
}

function generateOperations(seed: number, steps: number): ScenarioOp[] {
  const rng = new SeededRandom(seed);
  const ops: ScenarioOp[] = [];
  const initialIds: readonly Key[] = [
    0,
    1,
    2,
    "1",
    "2",
    "k1",
    "k2",
    3,
    "3",
    10,
    "alpha",
    "__proto__",
  ];
  for (let index = 0; index < initialIds.length; index += 1) {
    ops.push({ kind: "insert", record: makeInitialRecord(initialIds[index]!, index) });
  }

  const first = makeInitialRecord(initialIds[0]!, 0);
  ops.push({ kind: "insert", record: first });
  ops.push({ kind: "insert", record: { status: "pending" } });
  ops.push({ kind: "insert", record: { id: "", status: "pending" } });
  ops.push({ kind: "insert", record: { id: "nested", mixed: { value: 1 } } });
  ops.push({ kind: "insert", record: { id: "undefined", mixed: undefined } });
  ops.push({ kind: "insert", record: { id: "function", mixed: () => 1 } });
  ops.push({ kind: "insert", record: accessorRecord("accessor") });
  ops.push({ kind: "insert", record: nonEnumerableRecord("hidden") });
  ops.push({ kind: "insert", record: { id: "symbol-key", [Symbol("extra")]: 1 } });
  ops.push({ kind: "insert", record: { id: "symbol-value", mixed: Symbol("value") } });
  ops.push({ kind: "insert", record: { id: "bigint", mixed: 1n } });
  ops.push({ kind: "insert", record: { id: "nan", mixed: Number.NaN } });
  ops.push({ kind: "insert", record: ["array"] });
  ops.push({ kind: "insert", record: new InvalidRecordClass("class") });
  ops.push({ kind: "get", id: "" });
  ops.push({ kind: "get", id: 1.5 });
  ops.push({ kind: "get", id: "missing" });
  ops.push({ kind: "update", id: "", patch: { status: "done" } });
  ops.push({ kind: "update", id: 0, patch: { id: 0 } });
  ops.push({ kind: "update", id: 0, patch: { status: "done" } });
  ops.push({ kind: "update", id: "missing", patch: { status: "done" } });
  ops.push({ kind: "delete", id: 1 });
  ops.push({ kind: "delete", id: "missing" });
  ops.push({
    kind: "query",
    wheres: [{ status: "pending" }],
    order: { field: "amount", direction: "desc" },
    limit: 50,
  });
  ops.push({
    kind: "query",
    wheres: [{ status: "pending" }],
    order: { field: "amount", direction: "up" },
    limit: 5,
  });
  ops.push({
    kind: "query",
    wheres: [{ status: "pending" }],
    limit: -1,
  });
  ops.push({ kind: "query", wheres: [{ status: undefined }] });
  ops.push({
    kind: "query",
    wheres: [{ status: "pending" }, { status: "done" }],
  });

  while (ops.length < steps) {
    ops.push(makeRandomOp(rng));
  }
  return ops.slice(0, steps);
}

export interface DifferentialSummary {
  readonly seed: number;
  readonly steps: number;
  readonly probes: number;
}

export function runDifferential(
  seed: number,
  steps = DIFFERENTIAL_STEPS,
): DifferentialSummary {
  selfCheckReporter();
  const ops = generateOperations(seed, steps);
  const collection = createDb().createCollection<ScenarioRow>("orders");
  collection.createIndex(["status", "amount"]);
  collection.createIndex(["status"]);
  collection.createIndex(["amount"]);
  collection.createIndex(["mixed"]);
  const backfillStep = Math.floor(ops.length / 2);
  const model = new ModelDatabase();

  for (let index = 0; index < ops.length; index += 1) {
    if (index === backfillStep) collection.createIndex(["note"]);
    const op = ops[index]!;
    const actual = capture(() => applyActual(collection, op));
    const expected = capture(() => applyModel(model, op));
    if (describe(actual) !== describe(expected)) {
      reportMismatch(seed, index, ops, expected, actual);
    }

    for (const probe of PROBES) {
      const actualProbe = capture(() => runProbeActual(collection, probe));
      const expectedProbe = capture(() => runProbeModel(model, probe));
      if (describe(actualProbe) !== describe(expectedProbe)) {
        reportMismatch(
          seed,
          index,
          ops,
          { probe: probe.name, outcome: expectedProbe },
          { probe: probe.name, outcome: actualProbe },
        );
      }
    }
  }

  const last = Math.max(0, ops.length - 1);
  const actualFinal = capture(() => collection.where({}).exec());
  const expectedFinal = capture(() => model.all());
  if (describe(actualFinal) !== describe(expectedFinal)) {
    reportMismatch(seed, last, ops, expectedFinal, actualFinal);
  }

  const sortedProbe = PROBES[4]!;
  const actualSorted = capture(() => runProbeActual(collection, sortedProbe));
  const expectedSorted = capture(() => runProbeModel(model, sortedProbe));
  if (describe(actualSorted) !== describe(expectedSorted)) {
    reportMismatch(seed, last, ops, expectedSorted, actualSorted);
  }

  return { seed, steps: ops.length, probes: PROBES.length };
}
