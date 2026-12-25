import type { BenchSuiteResult, ScaleConfig, SizeInfo } from "./core/types.js";
import type { RetainedScale } from "./core/retained.js";
import { BENCH_SEED, SCALES } from "./core/dataset.js";
import { IMPLEMENTATIONS } from "./core/implementations.js";
import { WORKLOADS } from "./core/workloads.js";

export const CORE_GZIP_BUDGET_BYTES = 10_240;
export const BASELINE_MIN_ROUNDS = 5;

export interface ReleaseRound {
  readonly round: number;
  readonly result: BenchSuiteResult;
  readonly retained: RetainedScale[];
}

export interface Spread {
  readonly median: number;
  readonly min: number;
  readonly max: number;
  // max - min, in the metric's units.
  readonly range: number;
  // (max - min) / |median|; null when the median is zero and the values are not all equal.
  readonly relative: number | null;
}

// One aggregated case: each metric is the median of that metric across rounds, with spread.
export interface AggregateCase {
  readonly key: string;
  readonly metrics: Record<string, Spread>;
}

export interface ReleaseAggregate {
  readonly point: AggregateCase[];
  readonly coldStart: AggregateCase[];
  readonly bulkLoad: AggregateCase[];
  readonly serialInsert: AggregateCase[];
  readonly orderBackfill: AggregateCase[];
  readonly retained: AggregateCase[];
  readonly timerOverheadMs: Spread;
  readonly clockResolutionMs: Spread;
}

export interface ReleaseSummary {
  readonly runtime: string;
  readonly rounds: number;
  readonly browserVersions: string[];
  readonly sizes: { readonly core: SizeInfo; readonly optional: SizeInfo[] } | undefined;
  readonly coreBudgetBytes: number;
  readonly coreWithinBudget: boolean | undefined;
  readonly timerOverheadMs: number[];
  readonly clockResolutionMs: number[];
  readonly aggregate: ReleaseAggregate;
  readonly raw: ReleaseRound[];
}

function sameScale(actual: ScaleConfig | undefined, expected: ScaleConfig): boolean {
  return (
    actual !== undefined &&
    actual.rows === expected.rows &&
    actual.opCount === expected.opCount &&
    actual.warmupOps === expected.warmupOps &&
    actual.repetitions === expected.repetitions
  );
}

function sameScales(actual: readonly ScaleConfig[], expected: readonly ScaleConfig[]): boolean {
  return (
    actual.length === expected.length &&
    expected.every((config, index) => sameScale(actual[index]!, config))
  );
}

function assertExactCases(
  where: string,
  family: string,
  actualKeys: readonly string[],
  expectedKeys: readonly string[],
): void {
  const actual = new Set(actualKeys);
  if (actual.size !== actualKeys.length) throw new Error(`${where}: duplicate ${family} case`);
  const expected = new Set(expectedKeys);
  for (const key of expectedKeys) {
    if (!actual.has(key)) throw new Error(`${where}: missing ${family} case ${key}`);
  }
  for (const key of actualKeys) {
    if (!expected.has(key)) throw new Error(`${where}: unexpected ${family} case ${key}`);
  }
}

function expectedPointKeys(scales: readonly ScaleConfig[]): string[] {
  const keys: string[] = [];
  for (const config of scales) {
    for (const workload of WORKLOADS) {
      for (const implementation of IMPLEMENTATIONS) {
        keys.push(`${config.rows}|${workload}|${implementation.name}`);
      }
    }
  }
  return keys;
}

function expectedImplementationKeys(scales: readonly ScaleConfig[]): string[] {
  const keys: string[] = [];
  for (const config of scales) {
    for (const implementation of IMPLEMENTATIONS) {
      keys.push(`${config.rows}|${implementation.name}`);
    }
  }
  return keys;
}

// Throws on any round that is empty, malformed, or missing/duplicating a configured case,
// so a broken round can never be averaged into a summary. `expectedScales` defaults to the
// canonical SCALES; smoke runs pass their reduced scales explicitly.
export function validateRound(
  round: ReleaseRound,
  runtime?: string,
  expectedScales: readonly ScaleConfig[] = SCALES,
): void {
  const { result } = round;
  const where = `round ${round.round}`;
  if (runtime !== undefined && result.meta.runtime !== runtime) {
    throw new Error(`${where}: runtime ${result.meta.runtime}, expected ${runtime}`);
  }
  if (result.meta.seed !== BENCH_SEED) {
    throw new Error(`${where}: seed ${result.meta.seed}, expected ${BENCH_SEED}`);
  }
  if (!Array.isArray(result.meta.scales) || !sameScales(result.meta.scales, expectedScales)) {
    throw new Error(`${where}: scales do not match the canonical configuration`);
  }
  if (result.pointWorkloads.length === 0) throw new Error(`${where}: no point workloads`);
  if (result.bulkLoad.length === 0) throw new Error(`${where}: no bulk load results`);
  if (result.serialInsert.length === 0) throw new Error(`${where}: no serial insert results`);
  if (result.orderBackfill.length === 0) throw new Error(`${where}: no order backfill results`);
  if (result.coldStart.length === 0) throw new Error(`${where}: no cold start results`);
  assertExactCases(
    where,
    "point",
    result.pointWorkloads.map((point) => `${point.scale}|${point.workload}|${point.implementation}`),
    expectedPointKeys(expectedScales),
  );
  const implementationKeys = expectedImplementationKeys(expectedScales);
  assertExactCases(
    where,
    "cold start",
    result.coldStart.map((entry) => `${entry.scale}|${entry.implementation}`),
    implementationKeys,
  );
  assertExactCases(
    where,
    "bulk load",
    result.bulkLoad.map((entry) => `${entry.scale}|${entry.implementation}`),
    implementationKeys,
  );
  assertExactCases(
    where,
    "serial insert",
    result.serialInsert.map((entry) => `${entry.scale}|${entry.implementation}`),
    implementationKeys,
  );
  assertExactCases(
    where,
    "order backfill",
    result.orderBackfill.map((entry) => `${entry.scale}|${entry.implementation}`),
    implementationKeys,
  );
  if (!result.meta.validation.ok) throw new Error(`${where}: validation failed`);
  if (!Number.isInteger(result.meta.validation.checks) || result.meta.validation.checks <= 0) {
    throw new Error(`${where}: validation checks must be a positive integer`);
  }
  if (!Number.isFinite(result.meta.timerOverheadMs)) throw new Error(`${where}: timerOverheadMs is not finite`);
  if (!Number.isFinite(result.meta.clockResolutionMs) || result.meta.clockResolutionMs < 0) {
    throw new Error(`${where}: clockResolutionMs must be a finite non-negative number`);
  }
  assertExactCases(
    where,
    "retained",
    round.retained.map((entry) => `${entry.scale}`),
    expectedScales.map((config) => `${config.rows}`),
  );
  for (const entry of round.retained) {
    if (!Number.isFinite(entry.retainedBytes)) throw new Error(`${where}: retained bytes not finite at ${entry.scale}`);
  }
}

export function median(values: readonly number[]): number {
  if (values.length === 0) throw new Error("median of empty series");
  const sorted = values.slice().sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

export function spread(values: readonly number[]): Spread {
  if (values.length === 0) throw new Error("spread of empty series");
  const min = Math.min(...values);
  const max = Math.max(...values);
  const mid = median(values);
  const range = max - min;
  return {
    median: mid,
    min,
    max,
    range,
    relative: mid === 0 ? (range === 0 ? 0 : null) : range / Math.abs(mid),
  };
}

// Groups one metric family across rounds. Every round must contain exactly the same keys, and
// every metric value must be finite; otherwise the aggregate would silently drop data.
function aggregateFamily<T>(
  rounds: ReleaseRound[],
  family: string,
  items: (round: ReleaseRound) => readonly T[],
  key: (item: T) => string,
  metrics: (item: T) => Record<string, number>,
): AggregateCase[] {
  const perRound = rounds.map((round) => {
    const map = new Map<string, Record<string, number>>();
    for (const item of items(round)) {
      const k = key(item);
      if (map.has(k)) throw new Error(`round ${round.round}: duplicate ${family} case ${k}`);
      map.set(k, metrics(item));
    }
    return { round: round.round, map };
  });
  const keys = [...perRound[0]!.map.keys()].sort();
  if (keys.length === 0) throw new Error(`${family}: no cases in round ${perRound[0]!.round}`);
  for (const { round, map } of perRound) {
    if (map.size !== keys.length || keys.some((k) => !map.has(k))) {
      throw new Error(`${family}: round ${round} case set differs from round ${perRound[0]!.round}`);
    }
  }
  return keys.map((k) => {
    const names = Object.keys(perRound[0]!.map.get(k)!);
    const out: Record<string, Spread> = {};
    for (const name of names) {
      const values = perRound.map(({ map }) => {
        const value = map.get(k)![name];
        if (value === undefined || !Number.isFinite(value)) {
          throw new Error(`${family} ${k}: metric ${name} missing or not finite`);
        }
        return value;
      });
      out[name] = spread(values);
    }
    return { key: k, metrics: out };
  });
}

export function aggregateRelease(rounds: ReleaseRound[]): ReleaseAggregate {
  if (rounds.length === 0) throw new Error("aggregate of no rounds");
  const point = aggregateFamily(
    rounds,
    "point",
    (round) => round.result.pointWorkloads,
    (p) => `${p.scale}|${p.workload}|${p.implementation}`,
    (p) => ({
      throughput: p.aggregate.medianThroughput,
      p50Ms: p.aggregate.medianP50Ms,
      p99Ms: p.aggregate.medianP99Ms,
      readThroughput: p.aggregate.reads.medianThroughput,
      readP50Ms: p.aggregate.reads.medianP50Ms,
      readP99Ms: p.aggregate.reads.medianP99Ms,
      updateThroughput: p.aggregate.updates.medianThroughput,
      updateP50Ms: p.aggregate.updates.medianP50Ms,
      updateP99Ms: p.aggregate.updates.medianP99Ms,
    }),
  );
  const coldStart = aggregateFamily(
    rounds,
    "coldStart",
    (round) => round.result.coldStart,
    (c) => `${c.scale}|${c.implementation}`,
    (c) => ({ meanMs: c.meanMs, p50Ms: c.p50Ms, p99Ms: c.p99Ms, minMs: c.minMs, maxMs: c.maxMs }),
  );
  const bulkLoad = aggregateFamily(
    rounds,
    "bulkLoad",
    (round) => round.result.bulkLoad,
    (b) => `${b.scale}|${b.implementation}`,
    (b) => ({ throughput: b.aggregate.medianThroughput, p50Ms: b.aggregate.medianP50Ms, p99Ms: b.aggregate.medianP99Ms }),
  );
  const serialInsert = aggregateFamily(
    rounds,
    "serialInsert",
    (round) => round.result.serialInsert,
    (s) => `${s.scale}|${s.implementation}`,
    (s) => ({ throughput: s.aggregate.medianThroughput, p50Ms: s.aggregate.medianP50Ms, p99Ms: s.aggregate.medianP99Ms }),
  );
  const orderBackfill = aggregateFamily(
    rounds,
    "orderBackfill",
    (round) => round.result.orderBackfill,
    (o) => `${o.scale}|${o.implementation}`,
    (o) => ({
      elapsedMs: o.aggregate.medianElapsedMs,
      p50RoundMs: o.aggregate.medianP50RoundMs,
      p99RoundMs: o.aggregate.medianP99RoundMs,
    }),
  );
  const retained = aggregateFamily(
    rounds,
    "retained",
    (round) => round.retained,
    (r) => `${r.scale}`,
    (r) => ({ retainedBytes: r.retainedBytes, loadedBytes: r.loadedBytes, baselineBytes: r.baselineBytes }),
  );
  return {
    point,
    coldStart,
    bulkLoad,
    serialInsert,
    orderBackfill,
    retained,
    timerOverheadMs: spread(rounds.map((round) => round.result.meta.timerOverheadMs)),
    clockResolutionMs: spread(rounds.map((round) => round.result.meta.clockResolutionMs)),
  };
}

// Refuses to label fewer than the spec minimum as a baseline. Smoke runs are always labelled smoke.
export function assertBaselineRounds(rounds: number, smoke: boolean): void {
  if (!smoke && rounds < BASELINE_MIN_ROUNDS) {
    throw new Error(
      `refusing to write a baseline from ${rounds} round(s); need at least ${BASELINE_MIN_ROUNDS}. Use SWIFTLETDB_RELEASE_SMOKE=1 for a reduced run.`,
    );
  }
}

export function summarizeRelease(
  runtime: string,
  rounds: ReleaseRound[],
  sizes: { core: SizeInfo; optional: SizeInfo[] } | undefined,
  expectedScales: readonly ScaleConfig[] = SCALES,
): ReleaseSummary {
  if (rounds.length === 0) throw new Error(`${runtime}: no rounds`);
  for (const round of rounds) validateRound(round, runtime, expectedScales);
  let browserVersions: string[] = [];
  if (runtime === "browser") {
    browserVersions = rounds.map((round) => {
      const version = round.result.meta.environment.browser;
      if (version === undefined || version.length === 0) {
        throw new Error(`round ${round.round}: browser version not recorded`);
      }
      return version;
    });
    const distinct = [...new Set(browserVersions)];
    if (distinct.length !== 1) {
      throw new Error(`browser versions differ across rounds: ${distinct.join(", ")}`);
    }
  }
  const coreWithinBudget = sizes === undefined ? undefined : sizes.core.gzipBytes <= CORE_GZIP_BUDGET_BYTES;
  return {
    runtime,
    rounds: rounds.length,
    browserVersions,
    sizes,
    coreBudgetBytes: CORE_GZIP_BUDGET_BYTES,
    coreWithinBudget,
    timerOverheadMs: rounds.map((round) => round.result.meta.timerOverheadMs),
    clockResolutionMs: rounds.map((round) => round.result.meta.clockResolutionMs),
    aggregate: aggregateRelease(rounds),
    raw: rounds,
  };
}

function formatMetric(value: number): string {
  if (value === 0) return "0";
  const magnitude = Math.abs(value);
  if (magnitude < 0.001) return value.toPrecision(3);
  if (magnitude < 1) return value.toPrecision(4);
  return value.toFixed(3);
}

function formatRelative(relative: number | null): string {
  if (relative === null) return "n/a";
  if (relative === 0) return "0%";
  return `${(relative * 100).toPrecision(4)}%`;
}

// Markdown table from a summary: medians with min..max, absolute range, and relative spread.
export function formatReleaseMarkdown(summary: ReleaseSummary): string {
  const fmt = (s: Spread) =>
    `${formatMetric(s.median)} [${formatMetric(s.min)}..${formatMetric(s.max)}] range ${formatMetric(s.range)} relative ${formatRelative(s.relative)}`;
  const browser = summary.browserVersions.length === 0
    ? "n/a"
    : [...new Set(summary.browserVersions)].join(", ");
  const core = summary.sizes === undefined
    ? "n/a"
    : `${summary.sizes.core.gzipBytes} B of ${summary.coreBudgetBytes} B (${summary.coreWithinBudget === true ? "within" : "over"} budget)`;
  const lines = [
    `## ${summary.runtime} (${summary.rounds} rounds)`,
    "",
    `browser: ${browser}`,
    `core gzip: ${core}`,
    `timer-pair overhead ms: ${fmt(summary.aggregate.timerOverheadMs)}`,
    `clock resolution ms: ${fmt(summary.aggregate.clockResolutionMs)}`,
    "",
  ];
  const section = (title: string, cases: AggregateCase[]) => {
    lines.push(`### ${title}`, "", "| case | metric | median [min..max] range relative |", "| --- | --- | --- |");
    for (const c of cases) {
      for (const [name, s] of Object.entries(c.metrics)) {
        lines.push(`| ${c.key.replaceAll("|", "\\|")} | ${name} | ${fmt(s)} |`);
      }
    }
    lines.push("");
  };
  section("Point workloads (scale|workload|implementation)", summary.aggregate.point);
  section("Cold start", summary.aggregate.coldStart);
  section("Bulk load", summary.aggregate.bulkLoad);
  section("Serial insert", summary.aggregate.serialInsert);
  section("Order backfill", summary.aggregate.orderBackfill);
  section("Retained memory (swiftletDB, bytes)", summary.aggregate.retained);
  return lines.join("\n");
}
