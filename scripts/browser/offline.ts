import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { build } from "esbuild";
import { type BrowserContext, type ConsoleMessage, type Page } from "playwright";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { release as osRelease, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { startStaticServer } from "../support/static-server.js";
import { isRecord } from "../support/is-record.js";
import {
  browserProduct,
  killBrowserForProfile,
  launchContext,
  launchSeededProfile,
  launchWithRetry,
  seedSiteEngagement,
} from "../support/persistent-profile.js";
import type {
  AttemptSeamResult,
  CommitFailureMode,
  FaultPutBoundary,
  OfflineBatchOperation,
  OfflineBatchResult,
  OfflineBatchSubscribeProbeFacts,
  OfflineBatchSubscribeResult,
  OfflineCommitLatency,
  OfflineCommitNotifications,
  OfflineErrorClassFact,
  OfflineInfo,
  OfflineLoadedRecord,
  OfflineSeedRecord,
  OfflineStartedBatch,
  OfflineSubscriptionCreated,
  OfflineSubscriptionEvent,
  OfflineSubscriptionFacts,
  OfflineTransactionFact,
  StrictWriteSeamResult,
} from "./offline-harness.js";
import type { Row } from "../../src/types.js";

type Channel = "chromium" | "chrome";

interface CreatedHandle {
  readonly handle: number;
  readonly info: OfflineInfo;
}

interface BackupView {
  readonly format: string;
  readonly formatVersion: number;
  readonly exportedAt: string;
  readonly database: {
    readonly dbId: string;
    readonly name: string;
    readonly formatVersion?: number;
    readonly collections: string[];
    readonly sequences: Record<string, number>;
    readonly version: number;
    readonly createdAt: string;
  };
  readonly records: OfflineLoadedRecord[];
  readonly checksum: { readonly algorithm: string; readonly value: string };
}

interface RunnerOptions {
  readonly channel: Channel;
  readonly entry: string;
  readonly label: string;
  readonly requireChrome: boolean;
  readonly faultOnly: boolean;
  readonly upgradeOnly: boolean;
}

const root = fileURLToPath(new URL("../..", import.meta.url));
const fixtureDirectory = join(root, "test/fixtures/offline-v1");

interface V1FixtureRecord {
  readonly key: readonly [string, number, string | number];
  readonly value: Record<string, unknown>;
}

interface V1Fixture {
  readonly idbVersion: number;
  readonly meta: Record<string, unknown>;
  readonly records: readonly V1FixtureRecord[];
}

const v1Fixture = JSON.parse(
  await readFile(join(fixtureDirectory, "rc1-db.json"), "utf8"),
) as V1Fixture;
const v1BackupFixture = JSON.parse(
  await readFile(join(fixtureDirectory, "rc1-backup.json"), "utf8"),
) as unknown;

function parseChannelName(value: string): Channel {
  if (value === "chromium" || value === "chrome") return value;
  throw new Error(`Unknown channel "${value}"; expected chromium or chrome`);
}

function optionValue(args: readonly string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

function parseOptions(args: readonly string[]): RunnerOptions {
  let channel: Channel = "chromium";
  let entry: string | undefined;
  let label: string | undefined;
  let requireChrome = process.env.SWIFTLETDB_REQUIRE_CHROME === "1";
  let faultOnly = false;
  let upgradeOnly = false;

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--channel") {
      channel = parseChannelName(optionValue(args, index, "--channel"));
      index += 1;
    } else if (argument.startsWith("--channel=")) {
      channel = parseChannelName(argument.slice("--channel=".length));
    } else if (argument === "--entry") {
      entry = optionValue(args, index, "--entry");
      index += 1;
    } else if (argument.startsWith("--entry=")) {
      entry = argument.slice("--entry=".length);
    } else if (argument === "--label") {
      label = optionValue(args, index, "--label");
      index += 1;
    } else if (argument.startsWith("--label=")) {
      label = argument.slice("--label=".length);
    } else if (argument === "--require-chrome") {
      requireChrome = true;
    } else if (argument === "--fault-only") {
      faultOnly = true;
    } else if (argument === "--upgrade-only") {
      upgradeOnly = true;
    }
  }

  return {
    channel,
    entry: entry ?? join(root, "dist/offline/index.js"),
    label: label ?? (channel === "chrome" ? "Chrome Stable" : "Chromium"),
    requireChrome,
    faultOnly,
    upgradeOnly,
  };
}

function isMissingBrowser(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /is not found|Executable doesn't exist|not installed/i.test(message);
}

async function buildHarness(output: string, entryPoint: string): Promise<void> {
  const harness = join(root, "scripts/browser/offline-harness.ts");
  const storeEntry = join(dirname(entryPoint), "store.js");
  const strictWriteEntry = join(dirname(entryPoint), "strict-write.js");
  const attemptEntry = join(dirname(entryPoint), "attempt.js");
  const entry = [
    `import * as api from ${JSON.stringify(entryPoint)};`,
    `import * as offlineStore from ${JSON.stringify(storeEntry)};`,
    `import * as strictWrite from ${JSON.stringify(strictWriteEntry)};`,
    `import * as attempt from ${JSON.stringify(attemptEntry)};`,
    `import { install } from ${JSON.stringify(harness)};`,
    "install(api, offlineStore, { strictWrite, attempt }, window);",
  ].join("\n");
  await build({
    stdin: { contents: entry, resolveDir: root, loader: "ts" },
    bundle: true,
    format: "esm",
    platform: "browser",
    target: ["es2022"],
    outfile: join(output, "bundle.js"),
    logLevel: "silent",
  });
  await writeFile(
    join(output, "index.html"),
    '<!doctype html><html><body><script type="module" src="/bundle.js"></script></body></html>',
  );
  await writeFile(
    join(output, "v1-client.js"),
    await readFile(join(root, "test/fixtures/offline-v1/v1-client.iife.js")),
  );
}

function fixtureMeta(
  name: string,
  collections: readonly string[],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const sequences: Record<string, number> = {};
  for (const collection of collections) sequences[collection] = 0;
  return {
    formatVersion: 1,
    dbId: `fixture-${name}`,
    name,
    collections: [...collections],
    sequences,
    version: 0,
    createdAt: "2026-12-03T00:00:00.000Z",
    ...overrides,
  };
}

function expectOk(result: unknown): unknown {
  if (!isRecord(result) || result.ok !== true) {
    throw new Error(`Expected success, got ${describeResult(result)}`);
  }
  return result.value;
}

function expectNull(result: unknown): void {
  assert.equal(expectOk(result), null);
}

function describeResult(value: unknown): string {
  if (isRecord(value) && value.ok === false) {
    return `${String(value.name)} (${String(value.code)}): ${String(value.message)}`;
  }
  return JSON.stringify(value);
}

function expectError(result: unknown, code: string, className: string): void {
  if (!isRecord(result) || result.ok !== false) {
    throw new Error(`Expected ${className}, got ${describeResult(result)}`);
  }
  const name = result.name;
  const message = result.message;
  const actualCode = result.code;
  const classes = result.classes;
  if (
    typeof name !== "string" ||
    typeof message !== "string" ||
    typeof actualCode !== "string" ||
    !Array.isArray(classes)
  ) {
    throw new Error(`Malformed error result: ${describeResult(result)}`);
  }
  const classNames: string[] = [];
  for (const entry of classes) {
    if (typeof entry !== "string") {
      throw new Error(`Malformed error classes: ${describeResult(result)}`);
    }
    classNames.push(entry);
  }
  assert.equal(actualCode, code);
  assert.equal(name, className);
  assert.ok(classNames.includes(className), `missing ${className} in ${classNames.join(", ")}`);
  assert.ok(classNames.includes("OfflineError"), "error does not extend OfflineError");
}

function expectRejected(result: unknown): void {
  if (!isRecord(result) || result.ok !== false) {
    throw new Error(`Expected rejection, got ${describeResult(result)}`);
  }
  if (
    typeof result.name !== "string" ||
    typeof result.message !== "string" ||
    !(result.code === null || typeof result.code === "string") ||
    !Array.isArray(result.classes)
  ) {
    throw new Error(`Malformed rejection: ${describeResult(result)}`);
  }
}

function expectBooleanValue(result: unknown): boolean {
  const value = expectOk(result);
  if (typeof value !== "boolean") throw new Error("Expected a boolean result");
  return value;
}

function expectNotifications(result: unknown): OfflineCommitNotifications {
  const value = expectOk(result);
  if (!isRecord(value)) throw new Error("Malformed notifications result");
  const count = value.count;
  const lastVersion = value.lastVersion;
  if (
    typeof count !== "number" ||
    !Number.isSafeInteger(count) ||
    count < 0 ||
    !(lastVersion === null || (typeof lastVersion === "number" && Number.isSafeInteger(lastVersion)))
  ) {
    throw new Error("Malformed notifications result");
  }
  return { count, lastVersion };
}

function expectNumberValue(result: unknown): number {
  const value = expectOk(result);
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new Error("Expected a safe integer result");
  }
  return value;
}

function expectBatch(result: unknown): OfflineBatchResult {
  const value = expectOk(result);
  if (!isRecord(value)) throw new Error("Malformed batch result");
  const version = value.version;
  const reads = value.reads;
  const completeFired = value.completeFired;
  const transactionValues = value.transactions;
  if (
    typeof version !== "number" ||
    !Number.isSafeInteger(version) ||
    !Array.isArray(reads) ||
    typeof completeFired !== "boolean" ||
    !Array.isArray(transactionValues)
  ) {
    throw new Error("Malformed batch result");
  }
  return {
    version,
    reads,
    completeFired,
    transactions: parseTransactionFacts(transactionValues),
  };
}

function expectStrictCommit(result: OfflineBatchResult): void {
  assert.equal(result.transactions.length, 1);
  const transaction = result.transactions[0];
  assert.deepEqual(transaction.stores, ["records", "meta"]);
  assert.equal(transaction.mode, "readwrite");
  assert.equal(transaction.durability, "strict");
}

function expectNoTransactions(result: OfflineBatchResult): void {
  assert.equal(result.transactions.length, 0);
}

function expectStrictBatch(result: unknown): OfflineBatchResult {
  const batch = expectBatch(result);
  expectStrictCommit(batch);
  return batch;
}

function expectStrictWriteSeam(result: unknown): StrictWriteSeamResult {
  if (!isRecord(result)) {
    throw new Error(`Malformed strict-write seam result: ${JSON.stringify(result)}`);
  }
  const { outcome, code, name, message, rows, pendingWhileBlocked, hookRanBeforeResolve } =
    result;
  if (
    (outcome !== "resolved" && outcome !== "rejected") ||
    !(code === null || typeof code === "string") ||
    typeof name !== "string" ||
    typeof message !== "string" ||
    typeof rows !== "number" ||
    typeof pendingWhileBlocked !== "boolean" ||
    typeof hookRanBeforeResolve !== "boolean"
  ) {
    throw new Error(`Malformed strict-write seam result: ${JSON.stringify(result)}`);
  }
  return {
    outcome,
    code,
    name,
    message,
    rows,
    pendingWhileBlocked,
    hookRanBeforeResolve,
  };
}

function expectAttemptSeam(result: unknown): AttemptSeamResult {
  if (!isRecord(result)) {
    throw new Error(`Malformed attempt seam result: ${JSON.stringify(result)}`);
  }
  const {
    outcome,
    code,
    name,
    message,
    targetExists,
    lockHeld,
    lockHeldAtAdopt,
    rows,
  } = result;
  if (
    (outcome !== "resolved" && outcome !== "rejected") ||
    !(code === null || typeof code === "string") ||
    typeof name !== "string" ||
    typeof message !== "string" ||
    typeof targetExists !== "boolean" ||
    typeof lockHeld !== "boolean" ||
    typeof lockHeldAtAdopt !== "boolean" ||
    typeof rows !== "number"
  ) {
    throw new Error(`Malformed attempt seam result: ${JSON.stringify(result)}`);
  }
  return {
    outcome,
    code,
    name,
    message,
    targetExists,
    lockHeld,
    lockHeldAtAdopt,
    rows,
  };
}

function expectStarted(result: unknown): OfflineStartedBatch {
  const value = expectOk(result);
  if (!isRecord(value)) throw new Error("Malformed started batch");
  const pending = value.pending;
  if (typeof pending !== "number" || !Number.isSafeInteger(pending)) {
    throw new Error("Malformed started batch");
  }
  return { pending, before: value.before };
}

function expectArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("Expected an array");
  return value;
}

function idsOf(rows: readonly unknown[]): unknown[] {
  return rows.map((row) => (isRecord(row) ? row.id : undefined));
}

function parseInfo(value: unknown): OfflineInfo {
  if (!isRecord(value)) throw new Error("Malformed database info");
  const name = value.name;
  const dbId = value.dbId;
  const formatVersion = value.formatVersion;
  const version = value.version;
  const collections = value.collections;
  if (
    typeof name !== "string" ||
    typeof dbId !== "string" ||
    typeof formatVersion !== "number" ||
    typeof version !== "number" ||
    !Array.isArray(collections)
  ) {
    throw new Error("Malformed database info");
  }
  const collectionNames: string[] = [];
  for (const collection of collections) {
    if (typeof collection !== "string") throw new Error("Malformed collection list");
    collectionNames.push(collection);
  }
  return { name, dbId, formatVersion, version, collections: collectionNames };
}

function expectCreated(result: unknown): CreatedHandle {
  const value = expectOk(result);
  if (!isRecord(value)) throw new Error("Malformed create/open result");
  const handle = value.handle;
  if (typeof handle !== "number" || !Number.isSafeInteger(handle)) {
    throw new Error("Malformed database handle");
  }
  return { handle, info: parseInfo(value.info) };
}

function parseSupport(value: unknown): {
  indexedDB: boolean;
  locks: boolean;
  persistApi: boolean;
  persisted: boolean | null;
  strictDurability: boolean;
  checksum: boolean;
} {
  if (!isRecord(value)) throw new Error("Malformed support probe");
  const indexedDB = value.indexedDB;
  const locks = value.locks;
  const persistApi = value.persistApi;
  const persisted = value.persisted;
  const strictDurability = value.strictDurability;
  const checksum = value.checksum;
  if (
    typeof indexedDB !== "boolean" ||
    typeof locks !== "boolean" ||
    typeof persistApi !== "boolean" ||
    !(persisted === null || typeof persisted === "boolean") ||
    typeof strictDurability !== "boolean" ||
    typeof checksum !== "boolean"
  ) {
    throw new Error("Malformed support probe");
  }
  return { indexedDB, locks, persistApi, persisted, strictDurability, checksum };
}

function expectMeta(result: unknown): Record<string, unknown> {
  const value = expectOk(result);
  if (!isRecord(value)) throw new Error("Malformed database metadata");
  assert.equal(typeof value.formatVersion, "number");
  assert.equal(typeof value.dbId, "string");
  assert.equal(typeof value.name, "string");
  assert.equal(typeof value.version, "number");
  assert.ok(Array.isArray(value.collections));
  assert.ok(isRecord(value.sequences));
  assert.equal(typeof value.createdAt, "string");
  return value;
}

function parseStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error("Expected a string array");
  const strings: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") throw new Error("Expected a string array");
    strings.push(entry);
  }
  return strings;
}

function parseLoadedRecords(value: unknown): OfflineLoadedRecord[] {
  if (!Array.isArray(value)) throw new Error("Expected loaded records");
  const records: OfflineLoadedRecord[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) throw new Error("Malformed loaded record");
    const collection = entry.collection;
    const sequence = entry.sequence;
    const id = entry.id;
    const row = entry.value;
    if (
      typeof collection !== "string" ||
      typeof sequence !== "number" ||
      !Number.isSafeInteger(sequence) ||
      sequence < 0 ||
      !(typeof id === "string" || typeof id === "number") ||
      !isRecord(row)
    ) {
      throw new Error("Malformed loaded record");
    }
    const valueRow: Record<string, string | number | boolean | null> = {};
    for (const [key, field] of Object.entries(row)) {
      if (
        !(
          field === null ||
          typeof field === "string" ||
          typeof field === "boolean" ||
          (typeof field === "number" && Number.isFinite(field))
        )
      ) {
        throw new Error("Malformed loaded record value");
      }
      valueRow[key] = field;
    }
    records.push({ collection, sequence, id, value: valueRow });
  }
  return records;
}

function parseRows(value: unknown): Row[] {
  if (!Array.isArray(value)) throw new Error("Expected an array of rows");
  const rows: Row[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) throw new Error("Malformed subscription row");
    const row: Row = {};
    for (const [field, fieldValue] of Object.entries(entry)) {
      if (
        !(
          fieldValue === null ||
          typeof fieldValue === "string" ||
          typeof fieldValue === "boolean" ||
          (typeof fieldValue === "number" && Number.isFinite(fieldValue))
        )
      ) {
        throw new Error("Malformed subscription row field");
      }
      row[field] = fieldValue;
    }
    if (
      !(
        typeof row.id === "string" ||
        (typeof row.id === "number" && Number.isSafeInteger(row.id))
      )
    ) {
      throw new Error("Malformed subscription row id");
    }
    rows.push(row);
  }
  return rows;
}

function expectSubscriptionCreated(value: unknown): OfflineSubscriptionCreated {
  const created = expectOk(value);
  if (!isRecord(created)) throw new Error("Malformed subscription result");
  const id = created.id;
  if (typeof id !== "number" || !Number.isSafeInteger(id)) {
    throw new Error("Malformed subscription id");
  }
  return { id, initial: parseRows(created.initial) };
}

function expectSubscriptionFacts(value: unknown): OfflineSubscriptionFacts {
  const facts = expectOk(value);
  if (!isRecord(facts)) throw new Error("Malformed subscription facts");
  const deliveriesValue = facts.deliveries;
  const errorsValue = facts.errors;
  const writes = facts.writes;
  const writeErrorsValue = facts.writeErrors;
  if (
    !Array.isArray(deliveriesValue) ||
    !Array.isArray(errorsValue) ||
    typeof writes !== "number" ||
    !Number.isSafeInteger(writes) ||
    !Array.isArray(writeErrorsValue) ||
    !errorsValue.every((error) => typeof error === "string") ||
    !writeErrorsValue.every((error) => typeof error === "string")
  ) {
    throw new Error("Malformed subscription facts");
  }
  const deliveries = deliveriesValue.map((delivery) => {
    if (!isRecord(delivery)) throw new Error("Malformed subscription delivery");
    const at = delivery.at;
    const completeAt = delivery.completeAt;
    if (
      typeof at !== "number" ||
      !Number.isFinite(at) ||
      !(completeAt === null || (typeof completeAt === "number" && Number.isFinite(completeAt)))
    ) {
      throw new Error("Malformed subscription delivery timing");
    }
    return {
      rows: parseRows(delivery.rows),
      at,
      completeAt,
    };
  });
  return {
    deliveries,
    errors: errorsValue as string[],
    writes,
    writeErrors: writeErrorsValue as string[],
  };
}

function expectSubscriptionEvents(value: unknown): OfflineSubscriptionEvent[] {
  const events = expectOk(value);
  if (!Array.isArray(events)) throw new Error("Malformed subscription events");
  return events.map((event) => {
    if (!isRecord(event)) throw new Error("Malformed subscription event");
    const id = event.id;
    const at = event.at;
    const completeAt = event.completeAt;
    const initial = event.initial;
    if (
      typeof id !== "number" ||
      typeof at !== "number" ||
      !(completeAt === null || typeof completeAt === "number") ||
      typeof initial !== "boolean"
    ) {
      throw new Error("Malformed subscription event");
    }
    return {
      id,
      rows: parseRows(event.rows),
      at,
      completeAt,
      initial,
    };
  });
}

function expectBatchSubscribeResult(value: unknown): OfflineBatchSubscribeResult {
  const result = expectOk(value);
  if (!isRecord(result)) throw new Error("Malformed batch subscribe result");
  const probe = result.probe;
  const outcome = result.outcome;
  const caught = result.caught;
  if (
    typeof probe !== "number" ||
    !Number.isSafeInteger(probe) ||
    (outcome !== "resolved" && outcome !== "rejected") ||
    typeof caught !== "boolean"
  ) {
    throw new Error("Malformed batch subscribe result");
  }
  return { probe, outcome, caught };
}

function expectBatchSubscribeProbe(value: unknown): OfflineBatchSubscribeProbeFacts {
  const facts = expectOk(value);
  if (!isRecord(facts)) throw new Error("Malformed batch subscribe probe");
  const calls = facts.calls;
  const subscribed = facts.subscribed;
  if (
    typeof calls !== "number" ||
    !Number.isSafeInteger(calls) ||
    calls < 0 ||
    typeof subscribed !== "boolean"
  ) {
    throw new Error("Malformed batch subscribe probe");
  }
  return { calls, subscribed };
}

function expectCommitLatency(value: unknown): OfflineCommitLatency {
  const latency = expectOk(value);
  if (!isRecord(latency)) throw new Error("Malformed commit latency");
  const startedAt = latency.startedAt;
  const completeAt = latency.completeAt;
  const resolvedAt = latency.resolvedAt;
  if (
    typeof startedAt !== "number" ||
    typeof completeAt !== "number" ||
    typeof resolvedAt !== "number"
  ) {
    throw new Error("Malformed commit latency");
  }
  return { startedAt, completeAt, resolvedAt };
}

function parseFacts(value: unknown): OfflineErrorClassFact[] {
  if (!Array.isArray(value)) throw new Error("Expected error class facts");
  const facts: OfflineErrorClassFact[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) throw new Error("Malformed error class fact");
    const name = entry.name;
    const code = entry.code;
    const extendsBase = entry.extendsBase;
    const isError = entry.isError;
    if (
      typeof name !== "string" ||
      typeof code !== "string" ||
      typeof extendsBase !== "boolean" ||
      typeof isError !== "boolean"
    ) {
      throw new Error("Malformed error class fact");
    }
    facts.push({ name, code, extendsBase, isError });
  }
  return facts;
}

function parseTransactionFacts(value: unknown): OfflineTransactionFact[] {
  if (!Array.isArray(value)) throw new Error("Expected transaction facts");
  const transactions: OfflineTransactionFact[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) throw new Error("Malformed transaction fact");
    const stores = entry.stores;
    const mode = entry.mode;
    const durability = entry.durability;
    if (
      !Array.isArray(stores) ||
      !stores.every((store) => typeof store === "string") ||
      typeof mode !== "string" ||
      !(durability === null || typeof durability === "string")
    ) {
      throw new Error("Malformed transaction fact");
    }
    transactions.push({
      stores: stores.filter((store): store is string => typeof store === "string"),
      mode,
      durability,
    });
  }
  return transactions;
}

function parseBackup(value: unknown): BackupView {
  if (!isRecord(value)) throw new Error("Malformed backup");
  const format = value.format;
  const formatVersion = value.formatVersion;
  const exportedAt = value.exportedAt;
  const database = value.database;
  const checksum = value.checksum;
  if (
    format !== "koidb-backup" ||
    typeof formatVersion !== "number" ||
    (formatVersion !== 1 && formatVersion !== 2) ||
    typeof exportedAt !== "string" ||
    exportedAt.length === 0 ||
    !isRecord(database) ||
    !isRecord(checksum)
  ) {
    throw new Error("Malformed backup");
  }
  const dbId = database.dbId;
  const name = database.name;
  const collections = database.collections;
  const sequences = database.sequences;
  const version = database.version;
  const createdAt = database.createdAt;
  const databaseFormatVersion = database.formatVersion;
  if (
    typeof dbId !== "string" ||
    dbId.length === 0 ||
    typeof name !== "string" ||
    !Array.isArray(collections) ||
    !collections.every((collection) => typeof collection === "string") ||
    !isRecord(sequences) ||
    typeof version !== "number" ||
    !Number.isSafeInteger(version) ||
    version < 0 ||
    typeof createdAt !== "string" ||
    (formatVersion === 2 && databaseFormatVersion !== 2)
  ) {
    throw new Error("Malformed backup database");
  }
  const parsedSequences: Record<string, number> = {};
  for (const [collection, sequence] of Object.entries(sequences)) {
    if (
      typeof sequence !== "number" ||
      !Number.isSafeInteger(sequence) ||
      sequence < 0
    ) {
      throw new Error("Malformed backup sequence counter");
    }
    parsedSequences[collection] = sequence;
  }
  const algorithm = checksum.algorithm;
  const checksumValue = checksum.value;
  if (
    algorithm !== "SHA-256" ||
    typeof checksumValue !== "string" ||
    !/^[0-9a-f]{64}$/.test(checksumValue)
  ) {
    throw new Error("Malformed backup checksum");
  }
  return {
    format,
    formatVersion,
    exportedAt,
    database: {
      dbId,
      name,
      ...(typeof databaseFormatVersion === "number"
        ? { formatVersion: databaseFormatVersion }
        : {}),
      collections: collections.filter(
        (collection): collection is string => typeof collection === "string",
      ),
      sequences: parsedSequences,
      version,
      createdAt,
    },
    records: parseLoadedRecords(value.records),
    checksum: { algorithm, value: checksumValue },
  };
}

async function openPage(
  context: BrowserContext,
  url: string,
  initScript?: string,
): Promise<Page> {
  const page = await context.newPage();
  page.on("pageerror", (error) => pageErrors.push(String(error)));
  if (initScript !== undefined) await page.addInitScript({ content: initScript });
  await page.goto(url, { waitUntil: "load" });
  await page.waitForFunction(
    () => window.__swiftletdbOffline !== undefined,
    null,
    { timeout: 15_000 },
  );
  return page;
}

async function call(page: Page, method: string, arg?: unknown): Promise<unknown> {
  return page.evaluate(
    ({ method: name, arg: argument }) => {
      const api = window.__swiftletdbOffline;
      if (api === undefined) throw new Error("Offline test API is not installed");
      const fn: unknown = Reflect.get(api, name);
      if (typeof fn !== "function") {
        throw new Error(`Unknown offline test method: ${name}`);
      }
      return fn.call(api, argument);
    },
    { method, arg },
  );
}

async function callArgs(
  page: Page,
  method: string,
  args: readonly unknown[],
): Promise<unknown> {
  return page.evaluate(
    ({ method: name, args: parameters }) => {
      const api = window.__swiftletdbOffline;
      if (api === undefined) throw new Error("Offline test API is not installed");
      const fn: unknown = Reflect.get(api, name);
      if (typeof fn !== "function") {
        throw new Error(`Unknown offline test method: ${name}`);
      }
      return Reflect.apply(fn, api, parameters);
    },
    { method, args },
  );
}

async function idbOpens(page: Page): Promise<number> {
  const value: unknown = await page.evaluate(() =>
    Reflect.get(window, "__offlineIdbOpens"),
  );
  if (typeof value !== "number") throw new Error("IndexedDB open counter is missing");
  return value;
}

const pageErrors: string[] = [];
const failures: string[] = [];
let checks = 0;
let faultSelection: FaultSelection | null = null;
let faultOnly = false;
let upgradeOnly = false;

async function check(name: string, run: () => Promise<void>): Promise<void> {
  if (faultOnly && !name.startsWith("[fault]")) return;
  if (upgradeOnly && !name.startsWith("upgrade:")) return;
  checks += 1;
  if (process.env.SWIFTLETDB_DEBUG_OFFLINE === "1") {
    console.log(`offline-debug: start ${name}`);
  }
  try {
    await run();
    if (process.env.SWIFTLETDB_DEBUG_OFFLINE === "1") {
      console.log(`offline-debug: pass ${name}`);
    }
  } catch (error) {
    failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    if (process.env.SWIFTLETDB_DEBUG_OFFLINE === "1") {
      console.log(`offline-debug: fail ${name}`);
    }
  }
}

async function pollTakeover(
  contender: Page,
  name: string,
  expectedDbId: string,
): Promise<CreatedHandle> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const result = await call(contender, "open", { name });
    if (isRecord(result) && result.ok === true) {
      const opened = expectCreated(result);
      assert.equal(opened.info.dbId, expectedDbId);
      return opened;
    }
    expectError(result, "busy", "OfflineBusyError");
    await delay(100);
  }
  throw new Error(`takeover did not succeed for "${name}"`);
}

// ---------------------------------------------------------------------------
// Seeded interruption and quota fault suite
//
// Seeds are stable scenario ids, not random inputs: every run starts from the
// same acknowledged base commit and interrupts the same harness-only boundary.
// Traces are written under test-results/offline/fault-traces; a failing seed
// keeps its trace prefix and a copy of the profile IndexedDB under
// test-results/offline/fault-failures/<seed>-<id>/.
// ---------------------------------------------------------------------------

interface FaultScenarioBase {
  readonly seed: number;
  readonly id: string;
  readonly description: string;
}

type FaultScenario =
  | (FaultScenarioBase & {
      readonly kind: "kill-put";
      readonly boundary: FaultPutBoundary;
      readonly expected: "old" | "old-or-new";
    })
  | (FaultScenarioBase & { readonly kind: "kill-complete" })
  | (FaultScenarioBase & { readonly kind: "kill-notify" })
  | (FaultScenarioBase & { readonly kind: "kill-resolved" })
  | (FaultScenarioBase & {
      readonly kind: "typed";
      readonly mode: Exclude<CommitFailureMode, "none">;
      readonly code: string;
      readonly className: string;
    })
  | (FaultScenarioBase & { readonly kind: "conflict" })
  | (FaultScenarioBase & {
      readonly kind: "corrupt";
      readonly fixture: "record" | "missing-record" | "meta" | "newer-format" | "newer-schema";
    })
  | (FaultScenarioBase & {
      readonly kind: "simulated";
      readonly mode: "permission" | "capability";
      readonly code: string;
      readonly className: string;
      readonly initScript: string;
    });

interface FaultSelection {
  readonly all: boolean;
  readonly tokens: ReadonlySet<string>;
}

const FAULT_SCENARIOS: readonly FaultScenario[] = [
  {
    seed: 1301,
    id: "kill-before-first-record-put",
    description: "SIGKILL after meta read but before the first record put",
    kind: "kill-put",
    boundary: "before-first-record-put",
    expected: "old",
  },
  {
    seed: 1302,
    id: "kill-after-first-record-put",
    description: "SIGKILL after one record put succeeded, before the transaction completes",
    kind: "kill-put",
    boundary: "after-first-record-put",
    expected: "old-or-new",
  },
  {
    seed: 1303,
    id: "kill-before-meta-put",
    description: "SIGKILL after all record puts were issued but before the meta put",
    kind: "kill-put",
    boundary: "before-meta-put",
    expected: "old",
  },
  {
    seed: 1304,
    id: "kill-after-idb-complete-before-handler",
    description: "SIGKILL after the IDB complete event fired but before the app handler",
    kind: "kill-complete",
  },
  {
    seed: 1305,
    id: "kill-after-notify-before-resolve",
    description: "SIGKILL after the commit notification but before the caller promise resolves",
    kind: "kill-notify",
  },
  {
    seed: 1306,
    id: "kill-after-resolve",
    description: "SIGKILL after the caller observed the successful commit result",
    kind: "kill-resolved",
  },
  {
    seed: 1307,
    id: "quota-synchronous-meta-put",
    description: "QuotaExceededError raised synchronously at the meta put",
    kind: "typed",
    mode: "quota",
    code: "quota",
    className: "OfflineQuotaError",
  },
  {
    seed: 1308,
    id: "quota-asynchronous-record-put",
    description: "QuotaExceededError raised asynchronously after a record put",
    kind: "typed",
    mode: "async-quota",
    code: "quota",
    className: "OfflineQuotaError",
  },
  {
    seed: 1309,
    id: "transaction-abort-after-record-put",
    description: "Explicit transaction abort after a record put",
    kind: "typed",
    mode: "abort",
    code: "corruption",
    className: "OfflineCorruptionError",
  },
  {
    seed: 1310,
    id: "meta-version-conflict",
    description: "Persisted meta version changed before commit",
    kind: "conflict",
  },
  {
    seed: 1311,
    id: "corrupt-record",
    description: "Malformed persisted record is refused without overwriting",
    kind: "corrupt",
    fixture: "record",
  },
  {
    seed: 1317,
    id: "missing-committed-record",
    description: "An incomplete committed snapshot is refused without overwriting",
    kind: "corrupt",
    fixture: "missing-record",
  },
  {
    seed: 1312,
    id: "corrupt-meta",
    description: "Malformed persisted metadata is refused without overwriting",
    kind: "corrupt",
    fixture: "meta",
  },
  {
    seed: 1313,
    id: "newer-format",
    description: "Unknown newer metadata format is refused without overwriting",
    kind: "corrupt",
    fixture: "newer-format",
  },
  {
    seed: 1314,
    id: "newer-schema",
    description: "Unknown newer IDB schema version is refused without overwriting",
    kind: "corrupt",
    fixture: "newer-schema",
  },
  {
    seed: 1315,
    id: "permission-denied",
    description: "Denied persistent-storage permission maps to OfflinePermissionError",
    kind: "simulated",
    mode: "permission",
    code: "permission",
    className: "OfflinePermissionError",
    initScript: `(() => {
      const storage = navigator.storage;
      const deny = (target) => {
        Object.defineProperty(target, "persist", {
          value: async () => false,
          configurable: true,
        });
        Object.defineProperty(target, "persisted", {
          value: async () => false,
          configurable: true,
        });
      };
      try {
        deny(storage);
      } catch {
        deny(Object.getPrototypeOf(storage));
      }
    })();`,
  },
  {
    seed: 1316,
    id: "capability-missing-locks",
    description: "Missing Web Locks maps to OfflineCapabilityError",
    kind: "simulated",
    mode: "capability",
    code: "capability",
    className: "OfflineCapabilityError",
    initScript: `Object.defineProperty(Navigator.prototype, "locks", {
      get: () => undefined,
      configurable: true,
    });`,
  },
];

const FAULT_COLLECTIONS = ["orders", "stock"] as const;
const FAULT_OLD_VERSION = 1;
const FAULT_NEW_VERSION = 2;
const FAULT_OLD_SEQUENCES: Readonly<Record<string, number>> = {
  orders: 2,
  stock: 2,
};
const FAULT_NEW_SEQUENCES: Readonly<Record<string, number>> = {
  orders: 3,
  stock: 3,
};

const FAULT_BASE_OPS: readonly OfflineBatchOperation[] = [
  {
    kind: "insert",
    collection: "orders",
    record: { id: "o1", status: "open", amount: 1 },
  },
  {
    kind: "insert",
    collection: "orders",
    record: { id: "o2", status: "open", amount: 2 },
  },
  {
    kind: "insert",
    collection: "stock",
    record: { id: "s1", quantity: 100 },
  },
  {
    kind: "insert",
    collection: "stock",
    record: { id: "s2", quantity: 200 },
  },
];

const FAULT_PROBE_OPS: readonly OfflineBatchOperation[] = [
  { kind: "update", collection: "orders", id: "o1", patch: { amount: 11 } },
  { kind: "delete", collection: "orders", id: "o2" },
  {
    kind: "insert",
    collection: "orders",
    record: { id: "o3", status: "new", amount: 3 },
  },
  { kind: "update", collection: "stock", id: "s1", patch: { quantity: 50 } },
  {
    kind: "insert",
    collection: "stock",
    record: { id: "s3", quantity: 300 },
  },
];

const FAULT_OLD_RECORDS = [
  {
    collection: "orders",
    sequence: 0,
    id: "o1",
    value: { id: "o1", status: "open", amount: 1 },
  },
  {
    collection: "orders",
    sequence: 1,
    id: "o2",
    value: { id: "o2", status: "open", amount: 2 },
  },
  {
    collection: "stock",
    sequence: 0,
    id: "s1",
    value: { id: "s1", quantity: 100 },
  },
  {
    collection: "stock",
    sequence: 1,
    id: "s2",
    value: { id: "s2", quantity: 200 },
  },
] as const;

const FAULT_NEW_RECORDS = [
  {
    collection: "orders",
    sequence: 0,
    id: "o1",
    value: { id: "o1", status: "open", amount: 11 },
  },
  {
    collection: "orders",
    sequence: 2,
    id: "o3",
    value: { id: "o3", status: "new", amount: 3 },
  },
  {
    collection: "stock",
    sequence: 0,
    id: "s1",
    value: { id: "s1", quantity: 50 },
  },
  {
    collection: "stock",
    sequence: 1,
    id: "s2",
    value: { id: "s2", quantity: 200 },
  },
  {
    collection: "stock",
    sequence: 2,
    id: "s3",
    value: { id: "s3", quantity: 300 },
  },
] as const;

const FAULT_OLD_ORDERS = [
  { id: "o1", status: "open", amount: 1 },
  { id: "o2", status: "open", amount: 2 },
] as const;

const FAULT_NEW_ORDERS = [
  { id: "o1", status: "open", amount: 11 },
  { id: "o3", status: "new", amount: 3 },
] as const;

const FAULT_OLD_STOCK = [
  { id: "s1", quantity: 100 },
  { id: "s2", quantity: 200 },
] as const;

const FAULT_NEW_STOCK = [
  { id: "s1", quantity: 50 },
  { id: "s2", quantity: 200 },
  { id: "s3", quantity: 300 },
] as const;

const FAULT_TRACE_DIRECTORY = join(root, "test-results/offline/fault-traces");
const FAULT_FAILURE_DIRECTORY = join(root, "test-results/offline/fault-failures");

function parseFaultSelection(raw: string | undefined): FaultSelection | null {
  if (raw === undefined || raw.trim().length === 0) return null;
  const tokens = new Set(
    raw
      .split(",")
      .map((token) => token.trim())
      .filter((token) => token.length > 0),
  );
  if (tokens.has("all")) return { all: true, tokens };
  const known = new Set<string>();
  for (const scenario of FAULT_SCENARIOS) {
    known.add(String(scenario.seed));
    known.add(scenario.id);
  }
  const unknown = [...tokens].filter((token) => !known.has(token));
  if (unknown.length > 0) {
    throw new Error(
      `Unknown SWIFTLETDB_FAULT_SEED value(s) ${unknown.join(", ")}; expected "all", a seed, or an id`,
    );
  }
  return { all: false, tokens };
}

function faultScenarioSelected(
  scenario: FaultScenario,
  selection: FaultSelection | null,
): boolean {
  if (selection === null || selection.all) return true;
  return (
    selection.tokens.has(String(scenario.seed)) ||
    selection.tokens.has(scenario.id)
  );
}

function errorFacts(error: unknown): {
  readonly name: string;
  readonly message: string;
  readonly stack: string;
} {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack ?? "",
    };
  }
  return { name: "Error", message: String(error), stack: "" };
}

class FaultTrace {
  readonly #scenario: FaultScenario;
  readonly #label: string;
  readonly #channel: Channel;
  #browser: string | null = null;
  readonly #events: Array<{
    readonly step: number;
    readonly event: string;
    readonly detail: unknown;
  }> = [];

  constructor(scenario: FaultScenario, label: string, channel: Channel) {
    this.#scenario = scenario;
    this.#label = label;
    this.#channel = channel;
  }

  setBrowser(product: string): void {
    this.#browser = product;
  }

  add(event: string, detail?: unknown): void {
    this.#events.push({
      step: this.#events.length + 1,
      event,
      detail,
    });
  }

  #document(outcome: "pass" | "fail", error?: unknown): Record<string, unknown> {
    const document: Record<string, unknown> = {
      seed: this.#scenario.seed,
      id: this.#scenario.id,
      kind: this.#scenario.kind,
      description: this.#scenario.description,
      label: this.#label,
      channel: this.#channel,
      runtime: {
        browser: this.#browser,
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        osRelease: osRelease(),
      },
      outcome,
      events: this.#events,
    };
    if (outcome === "fail") {
      document.error = errorFacts(error);
      document.failedAtStep = this.#events.length;
    }
    return document;
  }

  async writeSuccess(): Promise<void> {
    await mkdir(FAULT_TRACE_DIRECTORY, { recursive: true });
    await writeFile(
      join(
        FAULT_TRACE_DIRECTORY,
        `${this.#scenario.seed}-${this.#scenario.id}.json`,
      ),
      `${JSON.stringify(this.#document("pass"), null, 2)}\n`,
    );
  }

  async writeFailure(error: unknown, profile: string): Promise<string> {
    const directory = join(
      FAULT_FAILURE_DIRECTORY,
      `${this.#scenario.seed}-${this.#scenario.id}`,
    );
    await rm(directory, { recursive: true, force: true });
    await mkdir(directory, { recursive: true });
    try {
      await cp(join(profile, "Default", "IndexedDB"), join(directory, "IndexedDB"), {
        recursive: true,
        force: true,
      });
    } catch (copyError) {
      this.add("profile-artifact-unavailable", errorFacts(copyError));
    }
    const tracePath = join(directory, "trace.json");
    await writeFile(
      tracePath,
      `${JSON.stringify(this.#document("fail", error), null, 2)}\n`,
    );
    return tracePath;
  }
}

// Traces stay comparable across runs: volatile identity fields are canonical,
// while the assertions still check the real dbId/createdAt values.
function traceInfo(info: OfflineInfo): Record<string, unknown> {
  return { ...info, dbId: "<db-id>" };
}

function traceMeta(
  meta: Record<string, unknown>,
  expectedDbId: string,
): Record<string, unknown> {
  return {
    ...meta,
    dbId: meta.dbId === expectedDbId ? "<db-id>" : "<unexpected-db-id>",
    createdAt: "<created-at>",
  };
}

function parseSequences(value: unknown): Record<string, number> {
  if (!isRecord(value)) {
    throw new Error("Persisted sequence counters are not an object");
  }
  const sequences: Record<string, number> = {};
  for (const [name, sequence] of Object.entries(value)) {
    if (
      typeof sequence !== "number" ||
      !Number.isSafeInteger(sequence) ||
      sequence < 0
    ) {
      throw new Error(`Persisted sequence counter "${name}" is invalid`);
    }
    sequences[name] = sequence;
  }
  return sequences;
}

function classifyFaultState(
  meta: Record<string, unknown>,
  records: readonly OfflineLoadedRecord[],
): "old" | "new" | "partial" {
  if (
    meta.version === FAULT_OLD_VERSION &&
    isDeepStrictEqual(meta.sequences, FAULT_OLD_SEQUENCES) &&
    isDeepStrictEqual(records, FAULT_OLD_RECORDS)
  ) {
    return "old";
  }
  if (
    meta.version === FAULT_NEW_VERSION &&
    isDeepStrictEqual(meta.sequences, FAULT_NEW_SEQUENCES) &&
    isDeepStrictEqual(records, FAULT_NEW_RECORDS)
  ) {
    return "new";
  }
  return "partial";
}

async function inspectFaultPersistence(
  page: Page,
  name: string,
  dbId: string,
  trace: FaultTrace,
): Promise<"old" | "new"> {
  const meta = expectMeta(await call(page, "readMeta", name));
  trace.add("persisted-meta", traceMeta(meta, dbId));
  assert.equal(meta.formatVersion, 2, "persisted format version changed");
  assert.equal(meta.dbId, dbId, "persisted database identity changed");
  assert.equal(meta.name, name, "persisted database name changed");
  assert.deepEqual(
    meta.collections,
    [...FAULT_COLLECTIONS],
    "persisted collection list changed",
  );
  const collections = parseStringArray(meta.collections);
  const sequences = parseSequences(meta.sequences);
  const loaded = parseLoadedRecords(
    expectOk(
      await call(page, "loadRecords", {
        name,
        collections,
        sequences,
      }),
    ),
  );
  trace.add("persisted-records", loaded);
  const kind = classifyFaultState(meta, loaded);
  trace.add("persisted-state", {
    kind,
    version: meta.version,
    sequences,
  });
  if (kind === "partial") {
    throw new Error(
      `persisted state is neither the old nor the new batch (version=${String(
        meta.version,
      )}, sequences=${JSON.stringify(sequences)}, records=${JSON.stringify(
        loaded,
      )})`,
    );
  }
  return kind;
}

async function verifyReopenedFaultState(
  page: Page,
  name: string,
  dbId: string,
  kind: "old" | "new",
  trace: FaultTrace,
): Promise<void> {
  const reopened = await pollTakeover(page, name, dbId);
  trace.add("reopened", traceInfo(reopened.info));
  assert.equal(
    reopened.info.version,
    kind === "new" ? FAULT_NEW_VERSION : FAULT_OLD_VERSION,
    "reopened database version does not match the persisted outcome",
  );
  assert.deepEqual(
    reopened.info.collections,
    [...FAULT_COLLECTIONS],
    "reopened collections changed",
  );
  const orders = expectOk(
    await callArgs(page, "query", [
      reopened.handle,
      { collection: "orders", conditions: {} },
    ]),
  );
  const stock = expectOk(
    await callArgs(page, "query", [
      reopened.handle,
      { collection: "stock", conditions: {} },
    ]),
  );
  trace.add("reopened-rows", { orders, stock });
  assert.deepEqual(
    orders,
    kind === "new" ? FAULT_NEW_ORDERS : FAULT_OLD_ORDERS,
    "reopened orders do not match the persisted outcome",
  );
  assert.deepEqual(
    stock,
    kind === "new" ? FAULT_NEW_STOCK : FAULT_OLD_STOCK,
    "reopened stock does not match the persisted outcome",
  );
  assert.deepEqual(
    expectOk(await callArgs(page, "read", [reopened.handle, "orders", "o3"])),
    kind === "new" ? { id: "o3", status: "new", amount: 3 } : undefined,
    "probe order visibility does not match the persisted outcome",
  );
  assert.deepEqual(
    expectOk(await callArgs(page, "read", [reopened.handle, "orders", "o2"])),
    kind === "new" ? undefined : { id: "o2", status: "open", amount: 2 },
    "deleted order visibility does not match the persisted outcome",
  );
  expectNull(await call(page, "close", reopened.handle));
}

async function setupFaultDb(
  page: Page,
  scenario: FaultScenario,
  trace: FaultTrace,
): Promise<CreatedHandle & { readonly name: string }> {
  const name = `fault-${scenario.seed}-${scenario.id}`;
  const created = expectCreated(
    await call(page, "create", {
      name,
      collections: [...FAULT_COLLECTIONS],
    }),
  );
  trace.add("create-acknowledged", {
    dbId: "<db-id>",
    version: created.info.version,
  });
  const base = expectBatch(
    await callArgs(page, "batch", [created.handle, FAULT_BASE_OPS]),
  );
  assert.equal(base.version, FAULT_OLD_VERSION);
  trace.add("base-commit-acknowledged", { version: base.version });
  return { ...created, name };
}

function waitForConsole(page: Page, text: string, timeout = 10_000): Promise<void> {
  return page
    .waitForEvent("console", {
      predicate: (message) => message.text() === text,
      timeout,
    })
    .then(() => undefined);
}

function waitForConsoleText(
  page: Page,
  prefix: string,
  timeout = 10_000,
): Promise<string> {
  return page
    .waitForEvent("console", {
      predicate: (message) => message.text().startsWith(prefix),
      timeout,
    })
    .then((message) => message.text());
}

async function waitUntil(
  condition: () => Promise<boolean>,
  timeout: number,
  message: string,
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await delay(20);
  }
  throw new Error(message);
}

async function runFaultScenario(
  scenario: FaultScenario,
  environment: {
    readonly profile: string;
    readonly url: string;
    readonly channel: Channel;
    readonly label: string;
  },
): Promise<void> {
  const trace = new FaultTrace(scenario, environment.label, environment.channel);
  await rm(
    join(
      FAULT_FAILURE_DIRECTORY,
      `${scenario.seed}-${scenario.id}`,
    ),
    { recursive: true, force: true },
  );
  let context!: BrowserContext;
  let page!: Page;
  let open = false;
  let acknowledged = false;
  let persisted = "unknown";

  const launch = async (initScript?: string): Promise<void> => {
    context = await launchWithRetry(environment.profile, environment.channel);
    open = true;
    page = await openPage(context, environment.url, initScript);
  };
  const close = async (): Promise<void> => {
    if (!open) return;
    open = false;
    await Promise.race([context.close().catch(() => {}), delay(5_000)]);
  };
  const killAndRelaunch = async (): Promise<void> => {
    if (open) {
      open = false;
      killBrowserForProfile(environment.profile);
      await Promise.race([context.close().catch(() => {}), delay(5_000)]);
    }
    await delay(500);
    await launch();
  };
  const forceStop = async (): Promise<void> => {
    if (!open) return;
    open = false;
    try {
      killBrowserForProfile(environment.profile);
    } catch {
      // The browser may already be gone after a failed injection.
    }
    await Promise.race([context.close().catch(() => {}), delay(5_000)]);
    await delay(200);
  };

  try {
    await launch(
      scenario.kind === "simulated" ? scenario.initScript : undefined,
    );
    trace.setBrowser(await browserProduct(context, page));
    trace.add("browser-launched", {
      channel: environment.channel,
      label: environment.label,
    });

    if (scenario.kind === "kill-put") {
      const created = await setupFaultDb(page, scenario, trace);
      expectNull(await callArgs(page, "installFaultBoundary", [scenario.boundary]));
      trace.add("injection-armed", { boundary: scenario.boundary });
      const signal = waitForConsole(
        page,
        `__swiftletdb_fault_boundary__:${scenario.boundary}`,
      );
      const started = expectStarted(
        await callArgs(page, "startBatch", [created.handle, FAULT_PROBE_OPS]),
      );
      await signal;
      trace.add("boundary-reached", {
        boundary: scenario.boundary,
        pending: started.pending,
      });
      acknowledged = false;
      trace.add("caller-acknowledgement", {
        acknowledged,
        reason: `SIGKILL at ${scenario.boundary}`,
      });
      await killAndRelaunch();
      trace.add("browser-killed-and-relaunched", {});
      const kind = await inspectFaultPersistence(
        page,
        created.name,
        created.info.dbId,
        trace,
      );
      if (scenario.expected === "old") {
        assert.equal(
          kind,
          "old",
          `boundary ${scenario.boundary} persisted the new batch`,
        );
      }
      persisted = kind;
      await verifyReopenedFaultState(
        page,
        created.name,
        created.info.dbId,
        kind,
        trace,
      );
    } else if (scenario.kind === "kill-complete") {
      expectNull(await callArgs(page, "installCompletionProbe", []));
      const created = await setupFaultDb(page, scenario, trace);
      expectNull(await callArgs(page, "observeCommits", [created.handle]));
      expectNull(await callArgs(page, "resetCommitNotifications", []));
      expectNull(await callArgs(page, "armCompleteBlock", []));
      const started = expectStarted(
        await callArgs(page, "startBatch", [created.handle, FAULT_PROBE_OPS]),
      );
      await waitUntil(
        async () =>
          expectBooleanValue(await callArgs(page, "isCompleteBlocked", [])),
        5_000,
        "IDB complete event did not reach the blocked handler",
      );
      trace.add("idb-complete-handler-blocked", { pending: started.pending });
      const callerSettled = expectBooleanValue(
        await callArgs(page, "batchSettled", [started.pending]),
      );
      assert.equal(
        callerSettled,
        false,
        "caller promise settled before the IDB complete handler ran",
      );
      trace.add("caller-settlement-observed", { settled: callerSettled });
      const memoryVersion = expectNumberValue(
        await callArgs(page, "version", [created.handle]),
      );
      assert.equal(memoryVersion, FAULT_OLD_VERSION);
      assert.equal(
        expectOk(
          await callArgs(page, "read", [created.handle, "orders", "o3"]),
        ),
        undefined,
      );
      const notifications = expectNotifications(
        await callArgs(page, "commitNotifications", []),
      );
      assert.equal(notifications.count, 0);
      assert.equal(notifications.lastVersion, null);
      const persistedWhileBlocked = expectMeta(
        await call(page, "readMeta", created.name),
      );
      trace.add("persisted-while-caller-pending", {
        memoryVersion,
        notifications,
        persistedMeta: traceMeta(
          persistedWhileBlocked,
          created.info.dbId,
        ),
      });
      assert.equal(
        persistedWhileBlocked.version,
        FAULT_NEW_VERSION,
        "IDB complete did not persist the new meta before the app handler was released",
      );
      acknowledged = false;
      trace.add("caller-acknowledgement", {
        acknowledged,
        reason: "SIGKILL after IDB complete, before the app complete handler",
      });
      await killAndRelaunch();
      trace.add("browser-killed-and-relaunched", {});
      const kind = await inspectFaultPersistence(
        page,
        created.name,
        created.info.dbId,
        trace,
      );
      assert.equal(kind, "new", "complete event did not persist the whole batch");
      persisted = kind;
      await verifyReopenedFaultState(
        page,
        created.name,
        created.info.dbId,
        kind,
        trace,
      );
    } else if (scenario.kind === "kill-notify") {
      const created = await setupFaultDb(page, scenario, trace);
      expectNull(await callArgs(page, "armNotifyBlock", [created.handle]));
      trace.add("notification-block-armed", {});
      const signal = waitForConsoleText(
        page,
        "__swiftletdb_fault_notified__:2:settled=",
      );
      const started = expectStarted(
        await callArgs(page, "startBatch", [created.handle, FAULT_PROBE_OPS]),
      );
      const notification = await signal;
      assert.equal(
        notification,
        "__swiftletdb_fault_notified__:2:settled=false",
        "caller promise had already settled when the commit notification fired",
      );
      trace.add("commit-notified-before-resolve", {
        version: FAULT_NEW_VERSION,
        pending: started.pending,
        settledAtNotify: false,
        callerSettlement: "pending-by-code-order",
      });
      acknowledged = false;
      trace.add("caller-acknowledgement", {
        acknowledged,
        reason: "SIGKILL after commit notification",
        callerSettlement: "pending-by-code-order",
        callerSettlementObserved: false,
      });
      await killAndRelaunch();
      trace.add("browser-killed-and-relaunched", {});
      const kind = await inspectFaultPersistence(
        page,
        created.name,
        created.info.dbId,
        trace,
      );
      assert.equal(kind, "new", "notified commit was not fully persisted");
      persisted = kind;
      await verifyReopenedFaultState(
        page,
        created.name,
        created.info.dbId,
        kind,
        trace,
      );
    } else if (scenario.kind === "kill-resolved") {
      const created = await setupFaultDb(page, scenario, trace);
      expectNull(await callArgs(page, "observeCommits", [created.handle]));
      expectNull(await callArgs(page, "resetCommitNotifications", []));
      const committed = expectBatch(
        await callArgs(page, "batch", [created.handle, FAULT_PROBE_OPS]),
      );
      assert.equal(committed.version, FAULT_NEW_VERSION);
      const notifications = expectNotifications(
        await callArgs(page, "commitNotifications", []),
      );
      assert.equal(notifications.count, 1);
      assert.equal(notifications.lastVersion, FAULT_NEW_VERSION);
      acknowledged = true;
      trace.add("caller-acknowledgement", {
        acknowledged,
        version: committed.version,
        notifications,
      });
      await killAndRelaunch();
      trace.add("browser-killed-and-relaunched", {});
      const kind = await inspectFaultPersistence(
        page,
        created.name,
        created.info.dbId,
        trace,
      );
      assert.equal(kind, "new", "acknowledged commit was not fully persisted");
      persisted = kind;
      await verifyReopenedFaultState(
        page,
        created.name,
        created.info.dbId,
        kind,
        trace,
      );
    } else if (scenario.kind === "typed") {
      const created = await setupFaultDb(page, scenario, trace);
      expectNull(await callArgs(page, "installCommitFailureInjection", []));
      expectNull(await callArgs(page, "observeCommits", [created.handle]));
      expectNull(await callArgs(page, "resetCommitNotifications", []));
      expectNull(
        await callArgs(page, "setCommitFailureMode", [scenario.mode]),
      );
      trace.add("failure-mode-armed", { mode: scenario.mode });
      const rejected = await callArgs(page, "batch", [
        created.handle,
        FAULT_PROBE_OPS,
      ]);
      expectError(rejected, scenario.code, scenario.className);
      trace.add("caller-received-error", {
        code: scenario.code,
        className: scenario.className,
        result: rejected,
      });
      assert.equal(
        expectNumberValue(await callArgs(page, "version", [created.handle])),
        FAULT_OLD_VERSION,
      );
      assert.equal(
        expectOk(
          await callArgs(page, "read", [created.handle, "orders", "o3"]),
        ),
        undefined,
      );
      assert.deepEqual(
        expectOk(
          await callArgs(page, "read", [created.handle, "stock", "s1"]),
        ),
        { id: "s1", quantity: 100 },
      );
      const notifications = expectNotifications(
        await callArgs(page, "commitNotifications", []),
      );
      assert.equal(notifications.count, 0);
      assert.equal(notifications.lastVersion, null);
      acknowledged = false;
      trace.add("caller-acknowledgement", { acknowledged, rejected: true });
      await killAndRelaunch();
      trace.add("browser-killed-after-rejection", {});
      const kind = await inspectFaultPersistence(
        page,
        created.name,
        created.info.dbId,
        trace,
      );
      assert.equal(kind, "old", "rejected commit persisted partial data");
      persisted = kind;
      await verifyReopenedFaultState(
        page,
        created.name,
        created.info.dbId,
        kind,
        trace,
      );
    } else if (scenario.kind === "conflict") {
      const created = await setupFaultDb(page, scenario, trace);
      expectNull(await callArgs(page, "bumpMetaVersion", [created.name]));
      const bumped = expectMeta(await call(page, "readMeta", created.name));
      assert.equal(bumped.version, FAULT_NEW_VERSION);
      expectNull(await callArgs(page, "observeCommits", [created.handle]));
      expectNull(await callArgs(page, "resetCommitNotifications", []));
      const rejected = await callArgs(page, "batch", [
        created.handle,
        FAULT_PROBE_OPS,
      ]);
      expectError(rejected, "conflict", "OfflineConflictError");
      trace.add("caller-received-error", {
        code: "conflict",
        className: "OfflineConflictError",
        result: rejected,
      });
      assert.equal(
        expectNumberValue(await callArgs(page, "version", [created.handle])),
        FAULT_OLD_VERSION,
      );
      assert.equal(
        expectOk(
          await callArgs(page, "read", [created.handle, "orders", "o3"]),
        ),
        undefined,
      );
      const notifications = expectNotifications(
        await callArgs(page, "commitNotifications", []),
      );
      assert.equal(notifications.count, 0);
      assert.equal(notifications.lastVersion, null);
      expectNull(await call(page, "close", created.handle));
      const meta = expectMeta(await call(page, "readMeta", created.name));
      trace.add("persisted-meta", traceMeta(meta, created.info.dbId));
      assert.equal(meta.version, FAULT_NEW_VERSION);
      assert.deepEqual(meta.sequences, FAULT_OLD_SEQUENCES);
      const collections = parseStringArray(meta.collections);
      const sequences = parseSequences(meta.sequences);
      const records = parseLoadedRecords(
        expectOk(
          await call(page, "loadRecords", {
            name: created.name,
            collections,
            sequences,
          }),
        ),
      );
      trace.add("persisted-records", records);
      assert.deepEqual(records, FAULT_OLD_RECORDS);
      const reopened = await pollTakeover(page, created.name, created.info.dbId);
      trace.add("reopened", traceInfo(reopened.info));
      assert.equal(reopened.info.version, FAULT_NEW_VERSION);
      assert.deepEqual(
        expectOk(await callArgs(page, "read", [reopened.handle, "orders", "o3"])),
        undefined,
      );
      expectNull(await call(page, "close", reopened.handle));
      acknowledged = false;
      persisted = "external-meta";
      trace.add("caller-acknowledgement", { acknowledged, rejected: true });
    } else if (scenario.kind === "simulated") {
      const name = `fault-${scenario.seed}-${scenario.id}`;
      const before = parseStringArray(await call(page, "listDbs"));
      assert.ok(
        !before.includes(`koidb:${name}`),
        "simulated fault database unexpectedly exists",
      );
      const support = parseSupport(await call(page, "probe"));
      trace.add("probe-support", support);
      if (scenario.mode === "capability") {
        assert.equal(support.locks, false);
      }
      expectError(
        await call(page, "create", {
          name,
          collections: [...FAULT_COLLECTIONS],
        }),
        scenario.code,
        scenario.className,
      );
      const after = parseStringArray(await call(page, "listDbs"));
      assert.ok(
        !after.includes(`koidb:${name}`),
        "failed simulated create wrote a database",
      );
      trace.add("typed-error-without-database", {
        code: scenario.code,
        className: scenario.className,
      });
      acknowledged = false;
      persisted = "none";
      trace.add("caller-acknowledgement", {
        acknowledged,
        rejected: true,
      });
    } else {
      const name = `fault-${scenario.seed}-${scenario.id}`;
      let expectedErrorCode: string;
      let expectedErrorClass: string;
      let expectedMeta: unknown;
      if (scenario.fixture === "record") {
        expectedErrorCode = "corruption";
        expectedErrorClass = "OfflineCorruptionError";
        const meta = fixtureMeta(name, [...FAULT_COLLECTIONS], {
          version: FAULT_OLD_VERSION,
          sequences: { orders: 2, stock: 2 },
        });
        expectedMeta = meta;
        expectNull(await call(page, "seedMeta", { name, meta }));
        expectNull(
          await call(page, "seedRecords", {
            name,
            records: [
              {
                collection: "orders",
                sequence: 0,
                id: "o1",
                value: { id: "o1", status: "open", amount: 1 },
              },
              {
                collection: "stock",
                sequence: 0,
                id: "s1",
                value: { id: "s1", quantity: 100 },
              },
            ],
          }),
        );
        expectNull(
          await call(page, "seedRawRecord", {
            name,
            key: ["orders", 1, "broken"],
            value: { id: "different" },
          }),
        );
      } else if (scenario.fixture === "missing-record") {
        expectedErrorCode = "corruption";
        expectedErrorClass = "OfflineCorruptionError";
        const { handle } = expectCreated(await call(page, "create", {
          name, collections: [...FAULT_COLLECTIONS],
        }));
        expectNull(await call(page, "installCompletionProbe"));
        expectStrictBatch(await callArgs(page, "batch", [handle, [{
          kind: "insert", collection: "orders", record: { id: "o1", amount: 1 },
        }]]));
        expectNull(await call(page, "close", handle));
        expectedMeta = expectOk(await call(page, "readMeta", name));
        await page.evaluate(async (name) => {
          const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const request = indexedDB.open(`koidb:${name}`);
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
          try {
            await new Promise<void>((resolve, reject) => {
              const transaction = db.transaction("records", "readwrite");
              transaction.oncomplete = () => resolve();
              transaction.onabort = () => reject(transaction.error);
              transaction.objectStore("records").delete(["orders", 0, "o1"]);
            });
          } finally {
            db.close();
          }
        }, name);
      } else if (scenario.fixture === "meta") {
        expectedErrorCode = "corruption";
        expectedErrorClass = "OfflineCorruptionError";
        expectedMeta = "not-a-database";
        expectNull(
          await call(page, "seedMeta", { name, meta: expectedMeta }),
        );
      } else if (scenario.fixture === "newer-format") {
        expectedErrorCode = "format_too_new";
        expectedErrorClass = "OfflineFormatTooNewError";
        const meta = fixtureMeta(name, [...FAULT_COLLECTIONS], {
          formatVersion: 99,
        });
        expectedMeta = meta;
        expectNull(await call(page, "seedMeta", { name, meta }));
      } else {
        expectedErrorCode = "format_too_new";
        expectedErrorClass = "OfflineFormatTooNewError";
        const meta = fixtureMeta(name, [...FAULT_COLLECTIONS]);
        expectedMeta = meta;
        expectNull(await call(page, "seedMeta", { name, meta, version: 3 }));
      }
      trace.add("corrupt-fixture-seeded", { fixture: scenario.fixture });
      expectError(
        await call(page, "open", { name }),
        expectedErrorCode,
        expectedErrorClass,
      );
      trace.add("first-open-refused", {
        code: expectedErrorCode,
        className: expectedErrorClass,
      });
      expectError(
        await call(page, "open", { name }),
        expectedErrorCode,
        expectedErrorClass,
      );
      trace.add("second-open-refused", {
        code: expectedErrorCode,
        className: expectedErrorClass,
      });
      expectError(
        await call(page, "create", {
          name,
          collections: [...FAULT_COLLECTIONS],
        }),
        "already_exists",
        "OfflineAlreadyExistsError",
      );
      trace.add("create-refused-existing", {});
      const metaAfter = expectOk(await call(page, "readMeta", name));
      trace.add("persisted-meta-unchanged", metaAfter);
      assert.deepEqual(metaAfter, expectedMeta);
      if (scenario.fixture === "record") {
        const rawRecord = expectOk(
          await call(page, "readRawRecord", {
            name,
            key: ["orders", 1, "broken"],
          }),
        );
        trace.add("persisted-record-unchanged", rawRecord);
        assert.deepEqual(rawRecord, { id: "different" });
      }
      acknowledged = false;
      persisted = "unchanged";
      trace.add("caller-acknowledgement", {
        acknowledged,
        refused: expectedErrorCode,
      });
    }

    trace.add("scenario-outcome", { acknowledged, persisted });
    await trace.writeSuccess();
  } catch (error) {
    await forceStop();
    const artifact = await trace.writeFailure(error, environment.profile);
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `${message} (fault seed ${scenario.seed} ${scenario.id}; artifact: ${artifact})`,
      { cause: error },
    );
  } finally {
    await close();
  }
}

async function runFaultSuite(environment: {
  readonly profile: string;
  readonly url: string;
  readonly channel: Channel;
  readonly label: string;
}): Promise<void> {
  const selected = FAULT_SCENARIOS.filter((scenario) =>
    faultScenarioSelected(scenario, faultSelection),
  );
  if (selected.length === 0) {
    throw new Error("SWIFTLETDB_FAULT_SEED selected no fault scenarios");
  }
  await rm(FAULT_TRACE_DIRECTORY, { recursive: true, force: true });
  await mkdir(FAULT_TRACE_DIRECTORY, { recursive: true });
  await writeFile(
    join(FAULT_TRACE_DIRECTORY, "manifest.json"),
    `${JSON.stringify(
      {
        label: environment.label,
        channel: environment.channel,
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        osRelease: osRelease(),
        startedAt: new Date().toISOString(),
        selected: selected.map((scenario) => ({
          seed: scenario.seed,
          id: scenario.id,
        })),
      },
      null,
      2,
    )}\n`,
  );
  console.log(
    `offline fault: ${selected.length} seed(s): ${selected
      .map((scenario) => `${scenario.seed} ${scenario.id}`)
      .join(", ")}`,
  );
  for (const scenario of selected) {
    await check(`[fault] ${scenario.seed} ${scenario.id}`, () =>
      runFaultScenario(scenario, environment),
    );
  }
}

async function seedV1Fixture(
  page: Page,
  name: string,
  fixture: V1Fixture,
): Promise<void> {
  const meta = { ...fixture.meta, name };
  expectNull(await call(page, "seedMeta", { name, meta }));
  expectNull(
    await call(page, "seedRecords", {
      name,
      records: fixture.records.map((record) => ({
        collection: record.key[0],
        sequence: record.key[1],
        id: record.key[2],
        value: record.value,
      })),
    }),
  );
}

function fixtureRows(fixture: V1Fixture): Array<{ id: unknown; value: Record<string, unknown> }> {
  return fixture.records.map((record) => ({
    id: record.key[2],
    value: record.value,
  }));
}

function expectedFixtureRecords(): unknown[] {
  return v1Fixture.records.map((record) => [
    record.key[0],
    record.key[1],
    record.key[2],
    record.value,
  ]);
}

function actualFixtureRecords(records: readonly OfflineLoadedRecord[]): unknown[] {
  return records.map((record) => [
    record.collection,
    record.sequence,
    record.id,
    record.value,
  ]);
}

async function assertV1FixtureState(page: Page, name: string): Promise<void> {
  const meta = expectMeta(await call(page, "readMeta", name));
  assert.equal(meta.formatVersion, 1, "failed migration changed the source format");
  assert.equal(meta.version, 2, "failed migration changed the source version");
  assert.equal(meta.dbId, v1Fixture.meta.dbId, "failed migration changed the source dbId");
  assert.equal(
    meta.createdAt,
    v1Fixture.meta.createdAt,
    "failed migration changed the source createdAt",
  );
  assert.deepEqual(meta.collections, v1Fixture.meta.collections);
  assert.deepEqual(meta.sequences, v1Fixture.meta.sequences);
  const loaded = parseLoadedRecords(
    expectOk(
      await call(page, "loadRecords", {
        name,
        collections: parseStringArray(meta.collections),
        sequences: parseSequences(meta.sequences),
        formatVersion: 1,
      }),
    ),
  );
  assert.deepEqual(actualFixtureRecords(loaded), expectedFixtureRecords());
}

async function recoverFixtureAndCompare(page: Page, name: string): Promise<void> {
  const recovery = expectOk(await call(page, "recovery", name));
  assert.ok(isRecord(recovery), "migration recovery backup is missing");
  assert.equal(recovery.formatVersion, 1);
  const target = `${name}-recovered`;
  const restored = expectCreated(
    await call(page, "restore", { backup: recovery, name: target }),
  );
  assert.equal(restored.info.formatVersion, 2);
  assert.equal(restored.info.version, 2);
  assert.equal(restored.info.dbId, v1Fixture.meta.dbId);
  assert.deepEqual(restored.info.collections, ["orders", "stock"]);
  const targetMeta = expectMeta(await call(page, "readMeta", target));
  assert.equal(targetMeta.formatVersion, 2);
  assert.equal(targetMeta.version, 2);
  assert.equal(targetMeta.dbId, v1Fixture.meta.dbId);
  assert.equal(targetMeta.createdAt, v1Fixture.meta.createdAt);
  assert.deepEqual(targetMeta.collections, v1Fixture.meta.collections);
  assert.deepEqual(targetMeta.sequences, v1Fixture.meta.sequences);
  const loaded = parseLoadedRecords(
    expectOk(
      await call(page, "loadRecords", {
        name: target,
        collections: parseStringArray(targetMeta.collections),
        sequences: parseSequences(targetMeta.sequences),
        formatVersion: 2,
      }),
    ),
  );
  assert.deepEqual(actualFixtureRecords(loaded), expectedFixtureRecords());
  const targetBackup = parseBackup(
    expectOk(await call(page, "exportBackup", restored.handle)),
  );
  assert.equal(targetBackup.formatVersion, 2);
  assert.equal(targetBackup.database.formatVersion, 2);
  assert.equal(targetBackup.database.dbId, v1Fixture.meta.dbId);
  assert.equal(targetBackup.database.createdAt, v1Fixture.meta.createdAt);
  assert.equal(targetBackup.database.version, 2);
  assert.deepEqual(targetBackup.database.sequences, v1Fixture.meta.sequences);
  assert.deepEqual(
    targetBackup.records.map((record) => [record.collection, record.sequence, record.id, record.value]),
    expectedFixtureRecords(),
  );
  expectNull(await call(page, "close", restored.handle));
  expectNull(await call(page, "clearRecovery", name));
  assert.equal(expectOk(await call(page, "recovery", name)), null);
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  upgradeOnly = options.upgradeOnly;
  faultSelection = parseFaultSelection(process.env.SWIFTLETDB_FAULT_SEED);
  faultOnly = options.faultOnly || faultSelection !== null;
  if (
    faultOnly &&
    !FAULT_SCENARIOS.some((scenario) =>
      faultScenarioSelected(scenario, faultSelection),
    )
  ) {
    throw new Error("SWIFTLETDB_FAULT_SEED selected no fault scenarios");
  }
  const output = await mkdtemp(join(tmpdir(), "swiftletdb-offline-"));
  const profile = await mkdtemp(join(tmpdir(), "swiftletdb-profile-"));
  let context: BrowserContext | undefined;

  try {
    await buildHarness(output, options.entry);
    const server = await startStaticServer(output);
    try {
      try {
        context = await launchContext(profile, options.channel);
      } catch (error) {
        if (options.channel === "chrome" && isMissingBrowser(error)) {
          if (options.requireChrome) {
            throw new Error(
              "Chrome Stable is required for this run but is not installed",
              { cause: error },
            );
          }
          console.log(
            "offline-chrome: Chrome Stable is not installed; skipped real Chrome evidence (Chromium suite only). Set SWIFTLETDB_REQUIRE_CHROME=1 to require Chrome.",
          );
          return;
        }
        throw error;
      }

      const freshPage = await openPage(context, server.url);
      const browser = await browserProduct(context, freshPage);
      const freshSupport = parseSupport(await call(freshPage, "probe"));
      expectError(
        await call(freshPage, "create", { name: "fresh-denied" }),
        "permission",
        "OfflinePermissionError",
      );
      const freshDbs = parseStringArray(await call(freshPage, "listDbs"));
      assert.ok(
        !freshDbs.includes("koidb:fresh-denied"),
        "fresh-profile create wrote a database despite denied persistence",
      );
      await context.close();
      context = undefined;

      await seedSiteEngagement(profile, new URL(server.url).origin);

      const activeContext = await launchContext(profile, options.channel);
      context = activeContext;
      const page = await openPage(activeContext, server.url);
      const seededSupport = parseSupport(await call(page, "probe"));
      const grant: unknown = await page.evaluate(async () => ({
        granted: await navigator.storage.persist(),
        persisted: await navigator.storage.persisted(),
      }));
      if (
        !isRecord(grant) ||
        typeof grant.granted !== "boolean" ||
        typeof grant.persisted !== "boolean"
      ) {
        throw new Error("Malformed persistence grant result");
      }
      const grantedSupport = parseSupport(await call(page, "probe"));

      console.log(`offline: ${options.label} ${browser}`);
      console.log(
        `offline: fresh profile persisted=${String(freshSupport.persisted)} strictDurability=${freshSupport.strictDurability}`,
      );
      console.log(
        `offline: seeded profile persisted-before-request=${String(seededSupport.persisted)} strictDurability=${seededSupport.strictDurability}`,
      );
      console.log(
        `offline: persist() granted=${grant.granted} persisted=${grant.persisted}`,
      );
      console.log(
        `offline: seeded profile persisted-after-request=${String(grantedSupport.persisted)}`,
      );
      console.log(
        "offline: fresh profile persist denial is real: create returns permission and leaves no database",
      );
      console.log(
        "offline: injected persist denial, missing-API, ignored-durability, quota, and read-failure checks are simulated with addInitScript",
      );

      assert.equal(freshSupport.indexedDB, true);
      assert.equal(freshSupport.locks, true);
      assert.equal(freshSupport.persistApi, true);
      assert.equal(freshSupport.strictDurability, true);
      assert.equal(freshSupport.checksum, true);
      assert.equal(typeof freshSupport.persisted, "boolean");
      assert.equal(seededSupport.strictDurability, true);
      assert.equal(grant.granted, true, "seeded profile did not grant persistent storage");
      assert.equal(grant.persisted, true, "persistent storage grant was not observable");
      assert.equal(grantedSupport.persisted, true);

      let mainDbId = "";
      let v2BackupForDowngrade: unknown;
      let backupSourceHandle = 0;
      let backupJson = "";
      let backupView: BackupView | undefined;

      await check("create, inspect, close, and reopen", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "main",
            collections: ["orders", "inventory"],
          }),
        );
        mainDbId = created.info.dbId;
        assert.equal(created.info.name, "main");
        assert.equal(created.info.formatVersion, 2);
        assert.equal(created.info.version, 0);
        assert.deepEqual(created.info.collections, ["orders", "inventory"]);
        assert.ok(created.info.dbId.length > 0);

        const meta = expectMeta(await call(page, "readMeta", "main"));
        assert.equal(meta.formatVersion, 2);
        assert.equal(meta.dbId, mainDbId);
        assert.equal(meta.name, "main");
        assert.equal(meta.version, 0);
        assert.deepEqual(meta.collections, ["orders", "inventory"]);
        assert.deepEqual(meta.sequences, { orders: 0, inventory: 0 });
        assert.equal(typeof meta.createdAt, "string");

        expectNull(await call(page, "close", created.handle));

        const opened = expectCreated(await call(page, "open", { name: "main" }));
        assert.equal(opened.info.dbId, mainDbId);
        assert.equal(opened.info.formatVersion, 2);
        assert.deepEqual(opened.info.collections, ["orders", "inventory"]);
        assert.equal(opened.info.version, 0);
        expectNull(await call(page, "close", opened.handle));
      });

      await check("sequence counters handle prototype-like collection names", async () => {
        const name = "prototype-collections";
        const created = expectCreated(
          await call(page, "create", {
            name,
            collections: ["__proto__", "constructor"],
          }),
        );
        // Reopening re-parses both counters; Playwright's serialization may drop
        // an own "__proto__" key, so storage is verified through the open path.
        expectNull(await call(page, "close", created.handle));
        const opened = expectCreated(await call(page, "open", { name }));
        assert.deepEqual(opened.info.collections, ["__proto__", "constructor"]);
        expectNull(await call(page, "close", opened.handle));
      });

      await check("create rejects an existing database without overwriting it", async () => {
        const before = expectMeta(await call(page, "readMeta", "main"));
        expectError(
          await call(page, "create", { name: "main" }),
          "already_exists",
          "OfflineAlreadyExistsError",
        );
        const after = expectMeta(await call(page, "readMeta", "main"));
        assert.equal(after.dbId, before.dbId);
        assert.equal(after.formatVersion, 2);
      });

      await check("open reports a missing database without creating it", async () => {
        expectError(
          await call(page, "open", { name: "missing" }),
          "not_found",
          "OfflineNotFoundError",
        );
        const names = parseStringArray(await call(page, "listDbs"));
        assert.ok(!names.includes("koidb:missing"));
        assert.equal(expectOk(await call(page, "readMeta", "missing")), null);
      });

      await check("committed records load in sequence order", async () => {
        const name = "ordered";
        expectNull(
          await call(page, "seedMeta", {
            name,
            meta: fixtureMeta(name, ["orders", "inventory"], {
              sequences: { orders: 10, inventory: 10 },
            }),
          }),
        );
        expectNull(
          await call(page, "seedRecords", {
            name,
            records: [
              { collection: "orders", sequence: 5, id: "a", value: { id: "a", amount: 1 } },
              { collection: "inventory", sequence: 3, id: "y", value: { id: "y", amount: 5 } },
              { collection: "orders", sequence: 2, id: "b", value: { id: "b", amount: 2 } },
              { collection: "inventory", sequence: 1, id: "z", value: { id: "z", amount: 4 } },
            ] satisfies readonly OfflineSeedRecord[],
          }),
        );
        const loaded = parseLoadedRecords(
          expectOk(
            await call(page, "loadRecords", {
              name,
              collections: ["orders", "inventory"],
              sequences: { orders: 10, inventory: 10 },
              formatVersion: 1,
            }),
          ),
        );
        assert.deepEqual(loaded.map((record) => record.id), ["b", "a", "z", "y"]);
        assert.deepEqual(loaded.map((record) => record.sequence), [2, 5, 1, 3]);
        assert.deepEqual(loaded.map((record) => record.value.amount), [2, 1, 4, 5]);
      });

      await check("open rejects a newer format", async () => {
        expectNull(
          await call(page, "seedMeta", {
            name: "future",
            meta: fixtureMeta("future", [], { formatVersion: 99 }),
          }),
        );
        expectError(
          await call(page, "open", { name: "future" }),
          "format_too_new",
          "OfflineFormatTooNewError",
        );
        const meta = expectMeta(await call(page, "readMeta", "future"));
        assert.equal(meta.formatVersion, 99);
      });

      await check("open rejects corrupt metadata", async () => {
        expectNull(
          await call(page, "seedMeta", {
            name: "corrupt",
            meta: "not-a-database",
          }),
        );
        expectError(
          await call(page, "open", { name: "corrupt" }),
          "corruption",
          "OfflineCorruptionError",
        );
        assert.equal(expectOk(await call(page, "readMeta", "corrupt")), "not-a-database");
      });

      await check("open rejects wrong metadata fields and schema", async () => {
        const wrongName = "wrong-name";
        expectNull(
          await call(page, "seedMeta", {
            name: wrongName,
            meta: fixtureMeta("other-name", ["orders"]),
          }),
        );
        expectError(
          await call(page, "open", { name: wrongName }),
          "corruption",
          "OfflineCorruptionError",
        );

        const invalidMetas: Array<readonly [string, Record<string, unknown>]> = [
          ["meta-empty-id", fixtureMeta("meta-empty-id", ["orders"], { dbId: "" })],
          ["meta-bad-sequence", fixtureMeta("meta-bad-sequence", ["orders"], {
            sequences: { orders: -1 },
          })],
          ["meta-sequence-extra", fixtureMeta("meta-sequence-extra", ["orders"], {
            sequences: { orders: 0, extra: 0 },
          })],
          [
            "meta-nonplain-sequences",
            fixtureMeta("meta-nonplain-sequences", [], { sequences: new Date() }),
          ],
        ];
        const missingSequences = fixtureMeta("meta-no-sequences", ["orders"]);
        delete missingSequences.sequences;
        invalidMetas.push(["meta-no-sequences", missingSequences]);
        for (const [name, meta] of invalidMetas) {
          expectNull(await call(page, "seedMeta", { name, meta }));
          expectError(
            await call(page, "open", { name }),
            "corruption",
            "OfflineCorruptionError",
          );
        }

        const schemaName = "schema-two";
        expectNull(
          await call(page, "seedMeta", {
            name: schemaName,
            meta: fixtureMeta(schemaName, ["orders"]),
            version: 3,
          }),
        );
        expectError(
          await call(page, "open", { name: schemaName }),
          "format_too_new",
          "OfflineFormatTooNewError",
        );

        const noRecords = "missing-records";
        expectNull(
          await call(page, "seedMeta", {
            name: noRecords,
            meta: fixtureMeta(noRecords, ["orders"]),
            omitRecordsStore: true,
          }),
        );
        expectError(
          await call(page, "open", { name: noRecords }),
          "corruption",
          "OfflineCorruptionError",
        );
      });

      await check("open rejects malformed record keys and values", async () => {
        const cases: Array<{
          readonly name: string;
          readonly key: IDBValidKey;
          readonly value: unknown;
        }> = [
          { name: "record-bad-key", key: "not-a-triplet", value: { id: "a" } },
          {
            name: "record-bad-sequence",
            key: ["orders", "not-a-number", "a"],
            value: { id: "a" },
          },
          { name: "record-negative-sequence", key: ["orders", -1, "a"], value: { id: "a" } },
          { name: "record-empty-id", key: ["orders", 1, ""], value: { id: "" } },
          { name: "record-id-mismatch", key: ["orders", 1, "a"], value: { id: "b" } },
          {
            name: "record-non-plain",
            key: ["orders", 1, "a"],
            value: { id: "a", nested: { value: 1 } },
          },
          {
            name: "record-bad-scalar",
            key: ["orders", 1, "a"],
            value: { id: "a", amount: [] },
          },
          { name: "record-unlisted-collection", key: ["other", 1, "a"], value: { id: "a" } },
        ];
        for (const fixture of cases) {
          expectNull(
            await call(page, "seedMeta", {
              name: fixture.name,
              meta: fixtureMeta(fixture.name, ["orders"], {
                sequences: { orders: 10 },
              }),
            }),
          );
          expectNull(
            await call(page, "seedRawRecord", {
              name: fixture.name,
              key: fixture.key,
              value: fixture.value,
            }),
          );
          expectError(
            await call(page, "open", { name: fixture.name }),
            "corruption",
            "OfflineCorruptionError",
          );
        }

        const beyondCounter = "record-beyond-counter";
        expectNull(
          await call(page, "seedMeta", {
            name: beyondCounter,
            meta: fixtureMeta(beyondCounter, ["orders"], {
              sequences: { orders: 1 },
            }),
          }),
        );
        expectNull(
          await call(page, "seedRawRecord", {
            name: beyondCounter,
            key: ["orders", 5, "a"],
            value: { id: "a" },
          }),
        );
        expectError(
          await call(page, "loadRecords", {
            name: beyondCounter,
            collections: ["orders"],
            sequences: { orders: 1 },
            formatVersion: 1,
          }),
          "corruption",
          "OfflineCorruptionError",
        );
        expectError(
          await call(page, "open", { name: beyondCounter }),
          "corruption",
          "OfflineCorruptionError",
        );

        const duplicateId = "duplicate-id";
        expectNull(
          await call(page, "seedMeta", {
            name: duplicateId,
            meta: fixtureMeta(duplicateId, ["orders"], {
              sequences: { orders: 10 },
            }),
          }),
        );
        expectNull(
          await call(page, "seedRecords", {
            name: duplicateId,
            records: [
              { collection: "orders", sequence: 1, id: "a", value: { id: "a" } },
              { collection: "orders", sequence: 2, id: "a", value: { id: "a" } },
            ],
          }),
        );
        expectError(
          await call(page, "open", { name: duplicateId }),
          "corruption",
          "OfflineCorruptionError",
        );

        const duplicateSequence = "duplicate-sequence";
        expectNull(
          await call(page, "seedMeta", {
            name: duplicateSequence,
            meta: fixtureMeta(duplicateSequence, ["orders"], {
              sequences: { orders: 10 },
            }),
          }),
        );
        expectNull(
          await call(page, "seedRecords", {
            name: duplicateSequence,
            records: [
              { collection: "orders", sequence: 1, id: "a", value: { id: "a" } },
              { collection: "orders", sequence: 1, id: "b", value: { id: "b" } },
            ],
          }),
        );
        expectError(
          await call(page, "open", { name: duplicateSequence }),
          "corruption",
          "OfflineCorruptionError",
        );
      });

      await check("open reports missing metadata as not found and writes none", async () => {
        expectNull(
          await call(page, "seedMeta", {
            name: "no-meta",
            meta: null,
            omitMeta: true,
          }),
        );
        expectError(
          await call(page, "open", { name: "no-meta" }),
          "not_found",
          "OfflineNotFoundError",
        );
        assert.equal(expectOk(await call(page, "readMeta", "no-meta")), null);

        expectNull(
          await call(page, "seedMeta", {
            name: "no-meta-store",
            meta: null,
            omitMeta: true,
            omitMetaStore: true,
          }),
        );
        expectError(
          await call(page, "open", { name: "no-meta-store" }),
          "corruption",
          "OfflineCorruptionError",
        );
      });

      expectNull(await callArgs(page, "installCompletionProbe", []));

      await check("durable batch commits orders and stock atomically", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "durable",
            collections: ["orders", "stock"],
          }),
        );
        const handle = created.handle;
        const batch = expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o1", status: "open", amount: 10 },
              },
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o2", status: "open", amount: 20 },
              },
              {
                kind: "insert",
                collection: "stock",
                record: { id: "s1", quantity: 100 },
              },
              { kind: "get", collection: "orders", id: "o1" },
              {
                kind: "query",
                collection: "orders",
                conditions: { status: "open" },
              },
            ],
          ]),
        );
        assert.equal(batch.version, 1);
        assert.deepEqual(batch.reads[0], { id: "o1", status: "open", amount: 10 });
        assert.deepEqual(batch.reads[1], [
          { id: "o1", status: "open", amount: 10 },
          { id: "o2", status: "open", amount: 20 },
        ]);
        assert.equal(expectNumberValue(await callArgs(page, "version", [handle])), 1);
        assert.deepEqual(
          expectOk(await callArgs(page, "read", [handle, "orders", "o1"])),
          { id: "o1", status: "open", amount: 10 },
        );
        assert.deepEqual(
          expectOk(await callArgs(page, "read", [handle, "stock", "s1"])),
          { id: "s1", quantity: 100 },
        );
        const meta = expectMeta(await call(page, "readMeta", "durable"));
        assert.equal(meta.version, 1);
        assert.deepEqual(meta.sequences, { orders: 2, stock: 1 });

        expectNull(await call(page, "close", handle));
        const reopened = expectCreated(await call(page, "open", { name: "durable" }));
        assert.equal(reopened.info.version, 1);
        assert.deepEqual(
          expectOk(await callArgs(page, "read", [reopened.handle, "orders", "o2"])),
          { id: "o2", status: "open", amount: 20 },
        );
        assert.deepEqual(
          expectOk(await callArgs(page, "read", [reopened.handle, "stock", "s1"])),
          { id: "s1", quantity: 100 },
        );
        const ordered = expectArray(
          expectOk(
            await callArgs(page, "query", [
              reopened.handle,
              {
                collection: "orders",
                orderBy: "amount",
                direction: "desc",
              },
            ]),
          ),
        );
        assert.deepEqual(ordered, [
          { id: "o2", status: "open", amount: 20 },
          { id: "o1", status: "open", amount: 10 },
        ]);
        expectNull(await call(page, "close", reopened.handle));
      });

      await check("range queries read committed and staged rows", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "range-offline",
            collections: ["orders"],
          }),
        );
        const handle = created.handle;
        const batch = expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o1", amount: 10 },
              },
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o2", amount: 20 },
              },
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o3", amount: 30 },
              },
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o4" },
              },
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o5", amount: null },
              },
              {
                kind: "update",
                collection: "orders",
                id: "o2",
                patch: { amount: 5 },
              },
              {
                kind: "query",
                collection: "orders",
                conditions: {},
                ranges: [{ field: "amount", bounds: { gte: null, lt: 30 } }],
                orderBy: "amount",
                direction: "asc",
              },
              {
                kind: "range",
                collection: "orders",
                field: "amount",
                bounds: { gte: 4, lte: 20 },
                orderBy: "amount",
                direction: "asc",
              },
            ],
          ]),
        );
        assert.deepEqual(batch.reads[0], [
          { id: "o5", amount: null },
          { id: "o2", amount: 5 },
          { id: "o1", amount: 10 },
        ]);
        assert.deepEqual(batch.reads[1], [
          { id: "o2", amount: 5 },
          { id: "o1", amount: 10 },
        ]);

        const ranged = expectArray(
          expectOk(
            await callArgs(page, "query", [
              handle,
              {
                collection: "orders",
                ranges: [{ field: "amount", bounds: { gte: 5 } }],
                orderBy: "amount",
                direction: "desc",
              },
            ]),
          ),
        );
        assert.deepEqual(ranged, [
          { id: "o3", amount: 30 },
          { id: "o1", amount: 10 },
          { id: "o2", amount: 5 },
        ]);

        const insertionOrder = expectArray(
          expectOk(
            await callArgs(page, "query", [
              handle,
              {
                collection: "orders",
                ranges: [{ field: "amount", bounds: { lte: 20 } }],
              },
            ]),
          ),
        );
        assert.deepEqual(insertionOrder, [
          { id: "o1", amount: 10 },
          { id: "o2", amount: 5 },
          { id: "o5", amount: null },
        ]);

        const direct = expectArray(
          expectOk(
            await callArgs(page, "collectionRange", [
              handle,
              {
                collection: "orders",
                field: "amount",
                bounds: { gte: null, lt: 30 },
                orderBy: "amount",
                direction: "asc",
              },
            ]),
          ),
        );
        assert.deepEqual(direct, [
          { id: "o5", amount: null },
          { id: "o2", amount: 5 },
          { id: "o1", amount: 10 },
        ]);
        expectNull(await call(page, "close", handle));
      });

      await check("reads before commit resolution see old state", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "visibility",
            collections: ["orders", "stock"],
          }),
        );
        const handle = created.handle;
        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o1", status: "open" },
              },
              {
                kind: "insert",
                collection: "stock",
                record: { id: "s1", quantity: 1 },
              },
            ],
          ]),
        );

        const started = expectStarted(
          await callArgs(page, "startBatch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o2", status: "open" },
              },
              {
                kind: "insert",
                collection: "stock",
                record: { id: "s2", quantity: 2 },
              },
              { kind: "get", collection: "orders", id: "o2" },
            ],
            { collection: "orders", id: "o2" },
          ]),
        );
        assert.equal(started.before, undefined);

        const committed = expectStrictBatch(
          await callArgs(page, "awaitBatch", [started.pending]),
        );
        assert.equal(committed.version, 2);
        assert.deepEqual(committed.reads[0], { id: "o2", status: "open" });
        assert.deepEqual(
          expectOk(await callArgs(page, "read", [handle, "orders", "o2"])),
          { id: "o2", status: "open" },
        );
        assert.deepEqual(
          expectOk(await callArgs(page, "read", [handle, "stock", "s2"])),
          { id: "s2", quantity: 2 },
        );
        expectNull(await call(page, "close", handle));
      });

      await check("sequence order survives reopen and delete-reinsert moves to the end", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "ordered-durable",
            collections: ["orders"],
          }),
        );
        const handle = created.handle;
        const inserted = expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o1", status: "open", amount: 1 },
              },
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o2", status: "open", amount: 2 },
              },
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o3", status: "open", amount: 3 },
              },
            ],
          ]),
        );
        assert.equal(inserted.version, 1);
        const firstMeta = expectMeta(await call(page, "readMeta", "ordered-durable"));
        assert.deepEqual(firstMeta.sequences, { orders: 3 });

        expectNull(await call(page, "close", handle));
        let reopened = expectCreated(
          await call(page, "open", { name: "ordered-durable" }),
        );
        let rows = expectArray(
          expectOk(
            await callArgs(page, "query", [
              reopened.handle,
              { collection: "orders" },
            ]),
          ),
        );
        assert.deepEqual(idsOf(rows), ["o1", "o2", "o3"]);
        assert.equal(reopened.info.version, 1);

        const moved = expectStrictBatch(
          await callArgs(page, "batch", [
            reopened.handle,
            [
              { kind: "delete", collection: "orders", id: "o2" },
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o2", status: "reopened", amount: 22 },
              },
            ],
          ]),
        );
        assert.equal(moved.version, 2);
        const movedMeta = expectMeta(
          await call(page, "readMeta", "ordered-durable"),
        );
        assert.deepEqual(movedMeta.sequences, { orders: 4 });
        rows = expectArray(
          expectOk(
            await callArgs(page, "query", [
              reopened.handle,
              { collection: "orders" },
            ]),
          ),
        );
        assert.deepEqual(idsOf(rows), ["o1", "o3", "o2"]);
        assert.deepEqual(
          expectOk(await callArgs(page, "read", [reopened.handle, "orders", "o2"])),
          { id: "o2", status: "reopened", amount: 22 },
        );

        expectNull(await call(page, "close", reopened.handle));
        reopened = expectCreated(
          await call(page, "open", { name: "ordered-durable" }),
        );
        assert.equal(reopened.info.version, 2);
        rows = expectArray(
          expectOk(
            await callArgs(page, "query", [
              reopened.handle,
              { collection: "orders" },
            ]),
          ),
        );
        assert.deepEqual(idsOf(rows), ["o1", "o3", "o2"]);
        const reopenedMeta = expectMeta(
          await call(page, "readMeta", "ordered-durable"),
        );
        assert.deepEqual(reopenedMeta.sequences, { orders: 4 });

        const updated = expectStrictBatch(
          await callArgs(page, "batch", [
            reopened.handle,
            [
              {
                kind: "update",
                collection: "orders",
                id: "o1",
                patch: { status: "paid" },
              },
            ],
          ]),
        );
        assert.equal(updated.version, 3);
        rows = expectArray(
          expectOk(
            await callArgs(page, "query", [
              reopened.handle,
              { collection: "orders" },
            ]),
          ),
        );
        assert.deepEqual(idsOf(rows), ["o1", "o3", "o2"]);
        expectNull(await call(page, "close", reopened.handle));
        reopened = expectCreated(
          await call(page, "open", { name: "ordered-durable" }),
        );
        assert.equal(reopened.info.version, 3);
        rows = expectArray(
          expectOk(
            await callArgs(page, "query", [
              reopened.handle,
              { collection: "orders" },
            ]),
          ),
        );
        assert.deepEqual(idsOf(rows), ["o1", "o3", "o2"]);
        assert.deepEqual(
          expectOk(await callArgs(page, "read", [reopened.handle, "orders", "o1"])),
          { id: "o1", status: "paid", amount: 1 },
        );
        expectNull(await call(page, "close", reopened.handle));
      });

      await check("delete-reinsert commits only when final rows or order change", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "reinsert-order",
            collections: ["orders"],
          }),
        );
        const handle = created.handle;
        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o1", status: "open" },
              },
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o2", status: "open" },
              },
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o3", status: "open" },
              },
            ],
          ]),
        );

        const lastUnchanged = expectBatch(
          await callArgs(page, "batch", [
            handle,
            [
              { kind: "delete", collection: "orders", id: "o3" },
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o3", status: "open" },
              },
            ],
          ]),
        );
        expectNoTransactions(lastUnchanged);
        assert.equal(lastUnchanged.version, 1);
        let rows = expectArray(
          expectOk(
            await callArgs(page, "query", [handle, { collection: "orders" }]),
          ),
        );
        assert.deepEqual(idsOf(rows), ["o1", "o2", "o3"]);
        let meta = expectMeta(await call(page, "readMeta", "reinsert-order"));
        assert.deepEqual(meta.sequences, { orders: 3 });

        const firstMoved = expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              { kind: "delete", collection: "orders", id: "o1" },
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o1", status: "open" },
              },
            ],
          ]),
        );
        assert.equal(firstMoved.version, 2);
        rows = expectArray(
          expectOk(
            await callArgs(page, "query", [handle, { collection: "orders" }]),
          ),
        );
        assert.deepEqual(idsOf(rows), ["o2", "o3", "o1"]);
        meta = expectMeta(await call(page, "readMeta", "reinsert-order"));
        assert.deepEqual(meta.sequences, { orders: 4 });
        expectNull(await call(page, "close", handle));
        const reopened = expectCreated(
          await call(page, "open", { name: "reinsert-order" }),
        );
        rows = expectArray(
          expectOk(
            await callArgs(page, "query", [
              reopened.handle,
              { collection: "orders" },
            ]),
          ),
        );
        assert.deepEqual(idsOf(rows), ["o2", "o3", "o1"]);
        assert.equal(reopened.info.version, 2);
        expectNull(await call(page, "close", reopened.handle));
      });

      await check("invalid, duplicate, thrown, and thenable batches abort without changes", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "abort-batch",
            collections: ["orders", "stock"],
          }),
        );
        const handle = created.handle;
        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o1", status: "open", amount: 1 },
              },
              {
                kind: "insert",
                collection: "stock",
                record: { id: "s1", quantity: 10 },
              },
            ],
          ]),
        );

        const assertUnchanged = async (): Promise<void> => {
          assert.equal(expectNumberValue(await callArgs(page, "version", [handle])), 1);
          assert.deepEqual(
            expectOk(await callArgs(page, "read", [handle, "orders", "o1"])),
            { id: "o1", status: "open", amount: 1 },
          );
          assert.deepEqual(
            expectOk(await callArgs(page, "read", [handle, "stock", "s1"])),
            { id: "s1", quantity: 10 },
          );
          assert.equal(
            expectOk(await callArgs(page, "read", [handle, "orders", "o2"])),
            undefined,
          );
          const meta = expectMeta(await call(page, "readMeta", "abort-batch"));
          assert.equal(meta.version, 1);
        };

        expectRejected(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o1", status: "duplicate" },
              },
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o2", status: "open" },
              },
            ],
          ]),
        );
        await assertUnchanged();

        expectRejected(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o2", status: "open" },
              },
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o2", status: "again" },
              },
            ],
          ]),
        );
        await assertUnchanged();

        expectRejected(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "", status: "invalid" },
              },
              {
                kind: "insert",
                collection: "stock",
                record: { id: "s2", quantity: 2 },
              },
            ],
          ]),
        );
        await assertUnchanged();

        expectRejected(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "update",
                collection: "orders",
                id: "o1",
                patch: { id: "renamed" },
              },
              {
                kind: "insert",
                collection: "stock",
                record: { id: "s2", quantity: 2 },
              },
            ],
          ]),
        );
        await assertUnchanged();

        expectRejected(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o2", status: "open" },
              },
              { kind: "throw" },
            ],
          ]),
        );
        await assertUnchanged();

        expectNull(await callArgs(page, "checkFailedBatchHandles", [handle]));
        expectRejected(await callArgs(page, "batchThenable", [handle]));
        await assertUnchanged();

        expectNull(await call(page, "close", handle));
        const reopened = expectCreated(
          await call(page, "open", { name: "abort-batch" }),
        );
        assert.equal(reopened.info.version, 1);
        assert.deepEqual(
          expectOk(await callArgs(page, "read", [reopened.handle, "orders", "o1"])),
          { id: "o1", status: "open", amount: 1 },
        );
        assert.equal(
          expectOk(
            await callArgs(page, "read", [reopened.handle, "orders", "o2"]),
          ),
          undefined,
        );

        const retried = expectStrictBatch(
          await callArgs(page, "batch", [
            reopened.handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o2", status: "open" },
              },
              {
                kind: "insert",
                collection: "stock",
                record: { id: "s2", quantity: 2 },
              },
            ],
          ]),
        );
        assert.equal(retried.version, 2);
        expectNull(await call(page, "close", reopened.handle));
      });

      await check("injected quota and abort reject without changing state, then retry succeeds", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "injected-failure",
            collections: ["orders", "stock"],
          }),
        );
        let handle = created.handle;
        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o1", status: "open", amount: 1 },
              },
              {
                kind: "insert",
                collection: "stock",
                record: { id: "s1", quantity: 100 },
              },
            ],
          ]),
        );
        expectNull(await callArgs(page, "installCommitFailureInjection", []));

        expectNull(await callArgs(page, "setCommitFailureMode", ["quota"]));
        expectError(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o2", status: "open" },
              },
              {
                kind: "update",
                collection: "stock",
                id: "s1",
                patch: { quantity: 50 },
              },
            ],
          ]),
          "quota",
          "OfflineQuotaError",
        );
        assert.equal(expectNumberValue(await callArgs(page, "version", [handle])), 1);
        assert.equal(
          expectOk(await callArgs(page, "read", [handle, "orders", "o2"])),
          undefined,
        );
        assert.deepEqual(
          expectOk(await callArgs(page, "read", [handle, "stock", "s1"])),
          { id: "s1", quantity: 100 },
        );
        expectNull(await callArgs(page, "setCommitFailureMode", ["none"]));

        expectNull(await call(page, "close", handle));
        let reopened = expectCreated(
          await call(page, "open", { name: "injected-failure" }),
        );
        handle = reopened.handle;
        assert.equal(reopened.info.version, 1);
        assert.deepEqual(
          expectOk(await callArgs(page, "read", [handle, "stock", "s1"])),
          { id: "s1", quantity: 100 },
        );

        let committed = expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o2", status: "open" },
              },
              {
                kind: "update",
                collection: "stock",
                id: "s1",
                patch: { quantity: 50 },
              },
            ],
          ]),
        );
        assert.equal(committed.version, 2);
        assert.deepEqual(
          expectOk(await callArgs(page, "read", [handle, "stock", "s1"])),
          { id: "s1", quantity: 50 },
        );

        expectNull(await callArgs(page, "setCommitFailureMode", ["abort"]));
        expectError(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o3", status: "open" },
              },
              {
                kind: "update",
                collection: "stock",
                id: "s1",
                patch: { quantity: 25 },
              },
            ],
          ]),
          "corruption",
          "OfflineCorruptionError",
        );
        assert.equal(expectNumberValue(await callArgs(page, "version", [handle])), 2);
        assert.equal(
          expectOk(await callArgs(page, "read", [handle, "orders", "o3"])),
          undefined,
        );
        assert.deepEqual(
          expectOk(await callArgs(page, "read", [handle, "stock", "s1"])),
          { id: "s1", quantity: 50 },
        );
        expectNull(await callArgs(page, "setCommitFailureMode", ["none"]));

        committed = expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o3", status: "open" },
              },
              {
                kind: "update",
                collection: "stock",
                id: "s1",
                patch: { quantity: 25 },
              },
            ],
          ]),
        );
        assert.equal(committed.version, 3);
        expectNull(await callArgs(page, "removeCommitFailureInjection", []));
        expectNull(await call(page, "close", handle));
      });

      await check("async quota abort after a record put rejects without publishing", async () => {
        const failurePage = await openPage(activeContext, server.url);
        const created = expectCreated(
          await call(failurePage, "create", {
            name: "async-quota",
            collections: ["orders", "stock"],
          }),
        );
        const handle = created.handle;
        expectBatch(
          await callArgs(failurePage, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o1", status: "open" },
              },
              {
                kind: "insert",
                collection: "stock",
                record: { id: "s1", quantity: 100 },
              },
            ],
          ]),
        );
        expectNull(await callArgs(failurePage, "observeCommits", [handle]));
        expectNull(await callArgs(failurePage, "resetCommitNotifications", []));
        expectNull(
          await callArgs(failurePage, "installCommitFailureInjection", []),
        );
        expectNull(
          await callArgs(failurePage, "setCommitFailureMode", ["async-quota"]),
        );
        expectError(
          await callArgs(failurePage, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o2", status: "open" },
              },
              {
                kind: "update",
                collection: "stock",
                id: "s1",
                patch: { quantity: 50 },
              },
            ],
          ]),
          "quota",
          "OfflineQuotaError",
        );
        assert.equal(
          expectNumberValue(await callArgs(failurePage, "version", [handle])),
          1,
        );
        assert.equal(
          expectOk(await callArgs(failurePage, "read", [handle, "orders", "o2"])),
          undefined,
        );
        assert.deepEqual(
          expectOk(await callArgs(failurePage, "read", [handle, "stock", "s1"])),
          { id: "s1", quantity: 100 },
        );
        let notifications = expectNotifications(
          await callArgs(failurePage, "commitNotifications", []),
        );
        assert.equal(notifications.count, 0);
        assert.equal(notifications.lastVersion, null);

        expectNull(
          await callArgs(failurePage, "setCommitFailureMode", ["none"]),
        );
        const retried = expectBatch(
          await callArgs(failurePage, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o2", status: "open" },
              },
              {
                kind: "update",
                collection: "stock",
                id: "s1",
                patch: { quantity: 50 },
              },
            ],
          ]),
        );
        assert.equal(retried.version, 2);
        notifications = expectNotifications(
          await callArgs(failurePage, "commitNotifications", []),
        );
        assert.equal(notifications.count, 1);
        assert.equal(notifications.lastVersion, 2);
        expectNull(
          await callArgs(failurePage, "removeCommitFailureInjection", []),
        );
        expectNull(await call(failurePage, "close", handle));
        await failurePage.close();
      });

      await check("meta version conflict rejects and writes no records", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "conflict-batch",
            collections: ["orders"],
          }),
        );
        const handle = created.handle;
        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o1", status: "open" },
              },
            ],
          ]),
        );
        expectNull(await call(page, "bumpMetaVersion", "conflict-batch"));
        const persisted = expectMeta(await call(page, "readMeta", "conflict-batch"));
        assert.equal(persisted.version, 2);

        expectError(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o2", status: "open" },
              },
            ],
          ]),
          "conflict",
          "OfflineConflictError",
        );
        assert.equal(expectNumberValue(await callArgs(page, "version", [handle])), 1);
        assert.equal(
          expectOk(await callArgs(page, "read", [handle, "orders", "o2"])),
          undefined,
        );
        assert.deepEqual(
          expectOk(await callArgs(page, "read", [handle, "orders", "o1"])),
          { id: "o1", status: "open" },
        );

        expectNull(await call(page, "close", handle));
        const reopened = expectCreated(
          await call(page, "open", { name: "conflict-batch" }),
        );
        assert.equal(reopened.info.version, 2);
        assert.equal(
          expectOk(
            await callArgs(page, "read", [reopened.handle, "orders", "o2"]),
          ),
          undefined,
        );
        assert.deepEqual(
          expectOk(
            await callArgs(page, "read", [reopened.handle, "orders", "o1"]),
          ),
          { id: "o1", status: "open" },
        );
        expectNull(await call(page, "close", reopened.handle));
      });

      await check("commit resolves after the IDB complete event", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "completion-probe",
            collections: ["orders", "stock"],
          }),
        );
        const handle = created.handle;
        const committed = expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o1", status: "open" },
              },
              {
                kind: "insert",
                collection: "stock",
                record: { id: "s1", quantity: 1 },
              },
            ],
          ]),
        );
        assert.equal(committed.version, 1);
        assert.equal(committed.completeFired, true);
        expectNull(await call(page, "close", handle));
      });

      await check("reads during commit stay old until complete publishes once", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "inflight-publish",
            collections: ["orders", "stock"],
          }),
        );
        const handle = created.handle;
        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o1", status: "open" },
              },
              {
                kind: "insert",
                collection: "stock",
                record: { id: "s1", quantity: 1 },
              },
            ],
          ]),
        );
        expectNull(await callArgs(page, "observeCommits", [handle]));
        expectNull(await callArgs(page, "resetCommitNotifications", []));
        expectNull(await callArgs(page, "armCompleteBlock", []));
        const started = expectStarted(
          await callArgs(page, "startBatch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o2", status: "open" },
              },
              {
                kind: "insert",
                collection: "stock",
                record: { id: "s2", quantity: 2 },
              },
            ],
          ]),
        );

        let blocked = false;
        const deadline = Date.now() + 3_000;
        while (Date.now() < deadline) {
          blocked = expectBooleanValue(
            await callArgs(page, "isCompleteBlocked", []),
          );
          if (blocked) break;
          await delay(20);
        }
        assert.ok(blocked, "commit did not block before IDB completion handler");

        assert.equal(expectNumberValue(await callArgs(page, "version", [handle])), 1);
        assert.equal(
          expectOk(await callArgs(page, "read", [handle, "orders", "o2"])),
          undefined,
        );
        assert.equal(
          expectOk(await callArgs(page, "read", [handle, "stock", "s2"])),
          undefined,
        );
        let notifications = expectNotifications(
          await callArgs(page, "commitNotifications", []),
        );
        assert.equal(notifications.count, 0);
        assert.equal(notifications.lastVersion, null);

        expectNull(await callArgs(page, "releaseCompleteBlock", []));
        const committed = expectStrictBatch(
          await callArgs(page, "awaitBatch", [started.pending]),
        );
        assert.equal(committed.version, 2);
        assert.equal(committed.completeFired, true);
        assert.equal(expectNumberValue(await callArgs(page, "version", [handle])), 2);
        assert.deepEqual(
          expectOk(await callArgs(page, "read", [handle, "orders", "o2"])),
          { id: "o2", status: "open" },
        );
        assert.deepEqual(
          expectOk(await callArgs(page, "read", [handle, "stock", "s2"])),
          { id: "s2", quantity: 2 },
        );
        notifications = expectNotifications(
          await callArgs(page, "commitNotifications", []),
        );
        assert.equal(notifications.count, 1);
        assert.equal(notifications.lastVersion, 2);
        expectNull(await call(page, "close", handle));
      });

      await check("commit delivery notifies once and isolates listener errors", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "commit-observer",
            collections: ["orders"],
          }),
        );
        const handle = created.handle;
        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o1", status: "open" },
              },
            ],
          ]),
        );
        expectNull(await callArgs(page, "observeCommits", [handle]));
        expectNull(await callArgs(page, "resetCommitNotifications", []));

        const noOp = expectBatch(await callArgs(page, "batch", [handle, []]));
        expectNoTransactions(noOp);
        let notifications = expectNotifications(
          await callArgs(page, "commitNotifications", []),
        );
        assert.equal(notifications.count, 0);
        assert.equal(notifications.lastVersion, null);

        expectRejected(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o1", status: "duplicate" },
              },
            ],
          ]),
        );
        notifications = expectNotifications(
          await callArgs(page, "commitNotifications", []),
        );
        assert.equal(notifications.count, 0);

        const committed = expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o2", status: "open" },
              },
            ],
          ]),
        );
        assert.equal(committed.version, 2);
        notifications = expectNotifications(
          await callArgs(page, "commitNotifications", []),
        );
        assert.equal(notifications.count, 1);
        assert.equal(notifications.lastVersion, 2);

        const listenerDb = expectCreated(
          await call(page, "create", {
            name: "listener-isolation",
            collections: ["orders"],
          }),
        );
        expectNull(await callArgs(page, "observeCommits", [listenerDb.handle, true]));
        expectNull(await callArgs(page, "resetCommitNotifications", []));
        const isolated = expectStrictBatch(
          await callArgs(page, "batch", [
            listenerDb.handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o1", status: "open" },
              },
            ],
          ]),
        );
        assert.equal(isolated.version, 1);
        notifications = expectNotifications(
          await callArgs(page, "commitNotifications", []),
        );
        assert.equal(notifications.count, 1);
        assert.equal(notifications.lastVersion, 1);
        expectNull(await call(page, "close", listenerDb.handle));
        expectNull(await call(page, "close", handle));
      });

      await check(
        "strict-write seam: body and onSuccess throws abort with the typed error",
        async () => {
          for (const seamCase of ["body-throw", "onsuccess-throw"] as const) {
            const result = expectStrictWriteSeam(
              await callArgs(page, "strictWriteSeam", [seamCase]),
            );
            assert.equal(result.outcome, "rejected", seamCase);
            assert.equal(result.code, "conflict", seamCase);
            assert.equal(result.name, "OfflineConflictError", seamCase);
            assert.equal(result.rows, 0, seamCase);
          }
        },
      );

      await check(
        "strict-write seam: request errors, thenables, and settlement",
        async () => {
          const requestError = expectStrictWriteSeam(
            await callArgs(page, "strictWriteSeam", ["request-error"]),
          );
          assert.equal(requestError.outcome, "rejected");
          assert.equal(requestError.code, "corruption");
          assert.equal(requestError.name, "OfflineCorruptionError");
          assert.equal(requestError.rows, 0);

          for (const seamCase of ["thenable-body", "thenable-onsuccess"] as const) {
            const result = expectStrictWriteSeam(
              await callArgs(page, "strictWriteSeam", [seamCase]),
            );
            assert.equal(result.outcome, "rejected", seamCase);
            assert.equal(result.name, "Error", seamCase);
            assert.match(result.message, /thenable/, seamCase);
            assert.equal(result.rows, 0, seamCase);
          }
        },
      );

      await check(
        "strict-write seam: resolves after complete and hook failure keeps the commit",
        async () => {
          const hookThrow = expectStrictWriteSeam(
            await callArgs(page, "strictWriteSeam", ["hook-throw"]),
          );
          assert.equal(hookThrow.outcome, "resolved");
          assert.equal(hookThrow.rows, 1);

          const blocked = expectStrictWriteSeam(
            await callArgs(page, "strictWriteSeam", ["await-complete"]),
          );
          assert.equal(blocked.outcome, "resolved");
          assert.equal(blocked.rows, 1);
          assert.equal(blocked.pendingWhileBlocked, true);
          assert.equal(blocked.hookRanBeforeResolve, true);
        },
      );

      await check(
        "database-attempt seam: create and open intent policies leave targets untouched",
        async () => {
          const exists = expectAttemptSeam(
            await callArgs(page, "attemptSeam", [
              { case: "create-exists", name: "attempt-exists" },
            ]),
          );
          assert.equal(exists.outcome, "rejected");
          assert.equal(exists.code, "already_exists", "create-exists code");
          assert.equal(exists.name, "OfflineAlreadyExistsError", "create-exists name");
          assert.equal(exists.targetExists, true, "create-exists target");
          assert.equal(exists.lockHeld, false, "create-exists lock");

          const missing = expectAttemptSeam(
            await callArgs(page, "attemptSeam", [
              { case: "open-missing", name: "attempt-missing" },
            ]),
          );
          assert.equal(missing.outcome, "rejected");
          assert.equal(missing.code, "not_found", "open-missing code");
          assert.equal(missing.name, "OfflineNotFoundError");
          assert.equal(missing.targetExists, false, "open-missing target");
          assert.equal(missing.lockHeld, false, "open-missing lock");
        },
      );

      await check(
        "database-attempt seam: cleanup closes, deletes only created targets, then releases",
        async () => {
          const created = expectAttemptSeam(
            await callArgs(page, "attemptSeam", [
              { case: "cleanup-created", name: "attempt-created" },
            ]),
          );
          assert.equal(created.outcome, "rejected");
          assert.equal(created.code, "quota", "cleanup-created code");
          assert.equal(created.targetExists, false, "cleanup-created target");
          assert.equal(created.lockHeld, false, "cleanup-created lock");

          const existing = expectAttemptSeam(
            await callArgs(page, "attemptSeam", [
              { case: "cleanup-existing", name: "attempt-existing" },
            ]),
          );
          assert.equal(existing.outcome, "rejected");
          assert.equal(existing.code, "quota", "cleanup-existing code");
          assert.equal(existing.targetExists, true, "cleanup-existing target");
          assert.equal(existing.lockHeld, false, "cleanup-existing lock");
          assert.equal(existing.rows, 1, "cleanup-existing rows");

          const closeThrows = expectAttemptSeam(
            await callArgs(page, "attemptSeam", [
              { case: "close-throws", name: "attempt-close" },
            ]),
          );
          assert.equal(closeThrows.outcome, "rejected");
          assert.equal(closeThrows.code, "quota", "close-throws code");
          assert.equal(closeThrows.targetExists, true, "close-throws target");
          assert.equal(closeThrows.lockHeld, false, "close-throws lock");
          // The seam released the leaked connection, so its target is gone now.
          const names = parseStringArray(await call(page, "listDbs"));
          assert.ok(
            !names.includes("koidb:attempt-close"),
            "close-throws target leaked after cleanup",
          );

          const deleteThrows = expectAttemptSeam(
            await callArgs(page, "attemptSeam", [
              { case: "delete-throws", name: "attempt-delete" },
            ]),
          );
          assert.equal(deleteThrows.outcome, "rejected");
          assert.equal(deleteThrows.code, "quota", "delete-throws code");
          assert.equal(deleteThrows.targetExists, true, "delete-throws target");
          assert.equal(deleteThrows.lockHeld, false, "delete-throws lock");
        },
      );

      await check(
        "database-attempt seam: adoption transfers ownership and factory failure cleans up",
        async () => {
          const factoryThrow = expectAttemptSeam(
            await callArgs(page, "attemptSeam", [
              { case: "adopt-factory-throw", name: "attempt-factory" },
            ]),
          );
          assert.equal(factoryThrow.outcome, "rejected");
          assert.equal(factoryThrow.code, "quota", "adopt-factory-throw code");
          assert.equal(factoryThrow.targetExists, false, "adopt-factory-throw target");
          assert.equal(factoryThrow.lockHeld, false, "adopt-factory-throw lock");

          const adopted = expectAttemptSeam(
            await callArgs(page, "attemptSeam", [
              { case: "adopt-success", name: "attempt-adopt" },
            ]),
          );
          assert.equal(adopted.outcome, "resolved");
          assert.equal(adopted.targetExists, true, "adopt-success target");
          assert.equal(adopted.lockHeldAtAdopt, true, "adopt-success lock at adopt");
          assert.equal(adopted.lockHeld, false, "adopt-success lock after release");
        },
      );

      await check("no-op batches do not bump version or consume sequences", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "noop-batch",
            collections: ["orders"],
          }),
        );
        const handle = created.handle;
        const baseline = expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o1", status: "open" },
              },
            ],
          ]),
        );
        assert.equal(baseline.version, 1);

        const noOp = async (operations: readonly OfflineBatchOperation[]): Promise<void> => {
          const batch = expectBatch(
            await callArgs(page, "batch", [handle, operations]),
          );
          expectNoTransactions(batch);
          assert.equal(batch.version, 1);
        };

        await noOp([]);
        await noOp([
          {
            kind: "update",
            collection: "orders",
            id: "o1",
            patch: { status: "open" },
          },
        ]);
        await noOp([
          {
            kind: "update",
            collection: "orders",
            id: "missing",
            patch: { status: "open" },
          },
        ]);
        await noOp([
          {
            kind: "insert",
            collection: "orders",
            record: { id: "o2", status: "open" },
          },
          { kind: "delete", collection: "orders", id: "o2" },
        ]);
        await noOp([
          { kind: "delete", collection: "orders", id: "o1" },
          {
            kind: "insert",
            collection: "orders",
            record: { id: "o1", status: "open" },
          },
        ]);

        const meta = expectMeta(await call(page, "readMeta", "noop-batch"));
        assert.equal(meta.version, 1);
        assert.deepEqual(meta.sequences, { orders: 1 });
        expectNull(await call(page, "close", handle));
        const reopened = expectCreated(
          await call(page, "open", { name: "noop-batch" }),
        );
        assert.equal(reopened.info.version, 1);
        expectNull(await call(page, "close", reopened.handle));
      });

      await check("transaction probe detects a non-strict durability downgrade", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "durability-probe",
            collections: ["orders"],
          }),
        );
        const handle = created.handle;
        expectNull(await callArgs(page, "setDurabilityOverride", ["default"]));
        const batch = expectBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o1", status: "open" },
              },
            ],
          ]),
        );
        assert.equal(batch.transactions.length, 1);
        assert.deepEqual(batch.transactions[0].stores, ["records", "meta"]);
        assert.equal(batch.transactions[0].mode, "readwrite");
        assert.equal(batch.transactions[0].durability, "default");
        assert.notEqual(batch.transactions[0].durability, "strict");
        assert.throws(() => expectStrictCommit(batch));
        expectNull(await callArgs(page, "setDurabilityOverride", [null]));
        expectNull(await call(page, "close", handle));
      });

      expectNull(await callArgs(page, "removeCompletionProbe", []));

      await check("closed handles reject reads and batch returns a catchable rejection", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "closed-db",
            collections: ["orders"],
          }),
        );
        const handle = created.handle;
        expectBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o1", status: "open" },
              },
            ],
          ]),
        );
        const retained = expectNumberValue(
          await callArgs(page, "retainCollection", [handle, "orders"]),
        );
        assert.deepEqual(
          expectOk(await callArgs(page, "readRetained", [retained, "o1"])),
          { id: "o1", status: "open" },
        );
        expectNull(await call(page, "close", handle));

        expectRejected(await callArgs(page, "readRetained", [retained, "o1"]));
        expectRejected(
          await callArgs(page, "queryRetained", [retained, {}]),
        );
        expectRejected(
          await callArgs(page, "read", [handle, "orders", "o1"]),
        );
        expectRejected(await callArgs(page, "version", [handle]));
        const outcome = expectOk(
          await callArgs(page, "batchClosedCatch", [handle]),
        );
        assert.equal(outcome, "rejected");

        const reopened = expectCreated(
          await call(page, "open", { name: "closed-db" }),
        );
        assert.deepEqual(
          expectOk(await callArgs(page, "read", [reopened.handle, "orders", "o1"])),
          { id: "o1", status: "open" },
        );
        expectNull(await call(page, "close", reopened.handle));
      });

      await check("second page is busy, then opens after the owner closes", async () => {
        const owner = expectCreated(await call(page, "open", { name: "main" }));
        const second = await openPage(activeContext, server.url);
        expectError(
          await call(second, "create", { name: "main" }),
          "busy",
          "OfflineBusyError",
        );
        expectError(
          await call(second, "open", { name: "main" }),
          "busy",
          "OfflineBusyError",
        );
        await delay(150);
        expectError(
          await call(second, "open", { name: "main" }),
          "busy",
          "OfflineBusyError",
        );
        expectNull(await call(page, "close", owner.handle));
        const reopened = expectCreated(await call(second, "open", { name: "main" }));
        assert.equal(reopened.info.dbId, mainDbId);
        expectNull(await call(second, "close", reopened.handle));
        await second.close();
      });

      await check("busy, missing, and existing paths do not open IndexedDB", async () => {
        const owner = expectCreated(await call(page, "open", { name: "main" }));
        const counterPage = await openPage(
          activeContext,
          server.url,
          `(() => {
            const original = IDBFactory.prototype.open;
            let opens = 0;
            Object.defineProperty(window, "__offlineIdbOpens", {
              get: () => opens,
              configurable: true,
            });
            IDBFactory.prototype.open = function(...args) {
              opens += 1;
              return original.apply(this, args);
            };
          })();`,
        );
        expectError(
          await call(counterPage, "create", { name: "main" }),
          "busy",
          "OfflineBusyError",
        );
        expectError(
          await call(counterPage, "open", { name: "missing-counter" }),
          "not_found",
          "OfflineNotFoundError",
        );
        expectNull(await call(page, "close", owner.handle));
        expectError(
          await call(counterPage, "create", { name: "main" }),
          "already_exists",
          "OfflineAlreadyExistsError",
        );
        assert.equal(await idbOpens(counterPage), 0);
        await counterPage.close();
      });

      await check("closed owner page releases the lock for takeover", async () => {
        const owner = await openPage(activeContext, server.url);
        const created = expectCreated(
          await call(owner, "create", {
            name: "takeover",
            collections: ["orders"],
          }),
        );
        expectBatch(
          await callArgs(owner, "batch", [
            created.handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "t1", status: "open" },
              },
            ],
          ]),
        );
        const contender = await openPage(activeContext, server.url);
        expectError(
          await call(contender, "open", { name: "takeover" }),
          "busy",
          "OfflineBusyError",
        );
        await owner.close();
        const opened = await pollTakeover(contender, "takeover", created.info.dbId);
        const subscription = expectSubscriptionCreated(
          await callArgs(contender, "subscribe", [
            opened.handle,
            { collection: "orders" },
          ]),
        );
        assert.deepEqual(idsOf(subscription.initial), ["t1"]);
        expectNull(await call(contender, "close", opened.handle));
        await contender.close();
      });

      await check("simulated persist denial maps to permission", async () => {
        const denied = await openPage(
          activeContext,
          server.url,
          `(() => {
            const storage = navigator.storage;
            const deny = (target) => {
              Object.defineProperty(target, "persist", {
                value: async () => false,
                configurable: true,
              });
              Object.defineProperty(target, "persisted", {
                value: async () => false,
                configurable: true,
              });
            };
            try {
              deny(storage);
            } catch {
              deny(Object.getPrototypeOf(storage));
            }
          })();`,
        );
        expectError(
          await call(denied, "create", { name: "denied" }),
          "permission",
          "OfflinePermissionError",
        );
        await denied.close();
      });

      await check("simulated missing locks maps to capability", async () => {
        const noLocks = await openPage(
          activeContext,
          server.url,
          `Object.defineProperty(Navigator.prototype, "locks", {
            get: () => undefined,
            configurable: true,
          });`,
        );
        expectError(
          await call(noLocks, "create", { name: "no-locks" }),
          "capability",
          "OfflineCapabilityError",
        );
        await noLocks.close();

        const partialLocks = await openPage(
          activeContext,
          server.url,
          `Object.defineProperty(Navigator.prototype, "locks", {
            value: {},
            configurable: true,
          });`,
        );
        const support = parseSupport(await call(partialLocks, "probe"));
        assert.equal(support.locks, false);
        expectError(
          await call(partialLocks, "create", { name: "partial-locks" }),
          "capability",
          "OfflineCapabilityError",
        );
        await partialLocks.close();
      });

      await check("simulated missing IndexedDB maps to capability", async () => {
        const noIdb = await openPage(
          activeContext,
          server.url,
          `Object.defineProperty(window, "indexedDB", {
            value: undefined,
            configurable: true,
          });`,
        );
        expectError(
          await call(noIdb, "create", { name: "no-idb" }),
          "capability",
          "OfflineCapabilityError",
        );
        await noIdb.close();
      });

      await check("simulated missing persist API maps to capability", async () => {
        const noPersist = await openPage(
          activeContext,
          server.url,
          `(() => {
            const storage = navigator.storage;
            const remove = (target) => {
              Object.defineProperty(target, "persist", {
                value: undefined,
                configurable: true,
              });
              Object.defineProperty(target, "persisted", {
                value: undefined,
                configurable: true,
              });
            };
            try {
              remove(storage);
            } catch {
              remove(Object.getPrototypeOf(storage));
            }
          })();`,
        );
        expectError(
          await call(noPersist, "create", { name: "no-persist" }),
          "capability",
          "OfflineCapabilityError",
        );
        await noPersist.close();
      });

      await check("ignored strict durability option maps to capability", async () => {
        const noStrict = await openPage(
          activeContext,
          server.url,
          `(() => {
            const original = IDBDatabase.prototype.transaction;
            IDBDatabase.prototype.transaction = function(storeNames, mode) {
              return original.call(this, storeNames, mode);
            };
          })();`,
        );
        expectError(
          await call(noStrict, "create", { name: "no-strict" }),
          "capability",
          "OfflineCapabilityError",
        );
        await noStrict.close();
      });

      await check("quota on metadata write cleans up and allows retry", async () => {
        const quotaPage = await openPage(
          activeContext,
          server.url,
          `(() => {
            const original = IDBObjectStore.prototype.put;
            Object.defineProperty(window, "__restorePut", {
              value: () => {
                IDBObjectStore.prototype.put = original;
              },
              configurable: true,
            });
            IDBObjectStore.prototype.put = function(...args) {
              if (this.name === "meta") {
                throw new DOMException("quota", "QuotaExceededError");
              }
              return original.apply(this, args);
            };
          })();`,
        );
        expectError(
          await call(quotaPage, "create", { name: "quota-db" }),
          "quota",
          "OfflineQuotaError",
        );
        const names = parseStringArray(await call(quotaPage, "listDbs"));
        assert.ok(!names.includes("koidb:quota-db"), "failed create left a database");
        await quotaPage.evaluate(() => {
          const restore: unknown = Reflect.get(window, "__restorePut");
          if (typeof restore === "function") restore();
        });
        const created = expectCreated(
          await call(quotaPage, "create", { name: "quota-db" }),
        );
        assert.equal(created.info.name, "quota-db");
        expectNull(await call(quotaPage, "close", created.handle));
        await quotaPage.close();
      });

      await check("post-upgrade read failure cleans up and allows retry", async () => {
        const readFailPage = await openPage(
          activeContext,
          server.url,
          `(() => {
            const originalKeys = IDBObjectStore.prototype.getAllKeys;
            const originalAll = IDBObjectStore.prototype.getAll;
            Object.defineProperty(window, "__restoreReads", {
              value: () => {
                IDBObjectStore.prototype.getAllKeys = originalKeys;
                IDBObjectStore.prototype.getAll = originalAll;
              },
              configurable: true,
            });
            IDBObjectStore.prototype.getAllKeys = function(...args) {
              if (this.name === "records") {
                throw new DOMException("read failed", "UnknownError");
              }
              return originalKeys.apply(this, args);
            };
            IDBObjectStore.prototype.getAll = function(...args) {
              if (this.name === "records") {
                throw new DOMException("read failed", "UnknownError");
              }
              return originalAll.apply(this, args);
            };
          })();`,
        );
        expectError(
          await call(readFailPage, "create", { name: "read-failure" }),
          "corruption",
          "OfflineCorruptionError",
        );
        const names = parseStringArray(await call(readFailPage, "listDbs"));
        assert.ok(!names.includes("koidb:read-failure"), "failed create left a database");
        await readFailPage.evaluate(() => {
          const restore: unknown = Reflect.get(window, "__restoreReads");
          if (typeof restore === "function") restore();
        });
        const created = expectCreated(
          await call(readFailPage, "create", { name: "read-failure" }),
        );
        assert.equal(created.info.name, "read-failure");
        expectNull(await call(readFailPage, "close", created.handle));
        await readFailPage.close();
      });

      await check("failed open releases the lock for a same-name retry", async () => {
        const name = "open-failure";
        expectNull(
          await call(page, "seedMeta", {
            name,
            meta: fixtureMeta(name, ["orders"], { dbId: "" }),
          }),
        );
        expectError(
          await call(page, "open", { name }),
          "corruption",
          "OfflineCorruptionError",
        );
        expectError(
          await call(page, "open", { name }),
          "corruption",
          "OfflineCorruptionError",
        );
      });

      await check("exportBackup returns one committed point with a checksum", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "backup-source",
            collections: ["orders", "stock", "audit"],
          }),
        );
        backupSourceHandle = created.handle;
        const handle = created.handle;
        expectNull(await call(page, "installCompletionProbe"));

        const first = expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o1", status: "open", amount: 10 },
              },
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o2", status: "open", amount: 20 },
              },
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o3", status: "paid", amount: 30 },
              },
              {
                kind: "insert",
                collection: "stock",
                record: { id: "s1", quantity: 5 },
              },
              {
                kind: "insert",
                collection: "stock",
                record: { id: "s2", quantity: 9 },
              },
            ],
          ]),
        );
        assert.equal(first.version, 1);
        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "update",
                collection: "orders",
                id: "o2",
                patch: { amount: 25 },
              },
            ],
          ]),
        );
        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              { kind: "delete", collection: "orders", id: "o3" },
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o3", status: "paid", amount: 35 },
              },
            ],
          ]),
        );
        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: 7, status: "open", amount: 7 },
              },
              {
                kind: "insert",
                collection: "orders",
                record: { id: "7", status: "open", amount: 70 },
              },
              {
                kind: "insert",
                collection: "stock",
                record: { id: "s3", quantity: 3 },
              },
            ],
          ]),
        );
        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [{ kind: "delete", collection: "stock", id: "s1" }],
          ]),
        );
        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "stock",
                record: { id: "s1", quantity: 11 },
              },
            ],
          ]),
        );

        const sourceMeta = expectMeta(await call(page, "readMeta", "backup-source"));
        assert.equal(sourceMeta.version, 6);
        assert.deepEqual(sourceMeta.collections, ["orders", "stock", "audit"]);
        assert.deepEqual(sourceMeta.sequences, { orders: 6, stock: 4, audit: 0 });
        const sourceCollections = parseStringArray(sourceMeta.collections);
        const sourceSequences = sourceMeta.sequences as Record<string, number>;
        const sourceRecords = parseLoadedRecords(
          expectOk(
            await callArgs(page, "loadRecords", [
              {
                name: "backup-source",
                collections: sourceCollections,
                sequences: sourceSequences,
              },
            ]),
          ),
        );
        assert.deepEqual(
          sourceRecords.map((record) => record.id),
          ["o1", "o2", "o3", 7, "7", "s2", "s3", "s1"],
        );
        assert.deepEqual(
          sourceRecords.map((record) => record.sequence),
          [0, 1, 3, 4, 5, 1, 2, 3],
        );

        expectNull(await call(page, "resetTransactions"));
        expectNull(await call(page, "armCompleteBlock"));
        const pending = expectStarted(
          await callArgs(page, "startBatch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o-block", status: "open", amount: 1 },
              },
              { kind: "insert", collection: "stock", record: { id: "s-block", quantity: 1 } },
            ],
          ]),
        ).pending;
        let blocked = false;
        for (let attempt = 0; attempt < 100; attempt += 1) {
          if (expectBooleanValue(await call(page, "isCompleteBlocked"))) {
            blocked = true;
            break;
          }
          await delay(25);
        }
        assert.ok(blocked, "commit complete event was not blocked");
        assert.equal(
          expectNumberValue(await callArgs(page, "version", [handle])),
          6,
          "memory version published before the blocked complete event",
        );
        expectNull(await call(page, "resetTransactions"));
        const during = parseBackup(expectOk(await call(page, "exportBackup", handle)));
        const exportTransactions = parseTransactionFacts(
          expectOk(await call(page, "transactions")),
        );
        assert.equal(exportTransactions.length, 1);
        assert.deepEqual(exportTransactions[0].stores, ["meta", "records"]);
        assert.equal(exportTransactions[0].mode, "readonly");
        assert.equal(exportTransactions[0].durability, null);
        assert.equal(during.database.version, 7);
        assert.deepEqual(during.database.sequences, {
          orders: 7,
          stock: 5,
          audit: 0,
        });
        assert.equal(during.database.dbId, created.info.dbId);
        assert.equal(during.database.name, "backup-source");
        assert.equal(during.database.createdAt, sourceMeta.createdAt);
        assert.ok(
          !Number.isNaN(Date.parse(during.exportedAt)),
          "backup export timestamp is not a date",
        );
        const persistedMeta = expectMeta(
          await call(page, "readMeta", "backup-source"),
        );
        assert.equal(persistedMeta.version, 7);
        const persistedRecords = parseLoadedRecords(
          expectOk(
            await callArgs(page, "loadRecords", [
              {
                name: "backup-source",
                collections: parseStringArray(persistedMeta.collections),
                sequences: persistedMeta.sequences as Record<string, number>,
              },
            ]),
          ),
        );
        assert.deepEqual(during.records, persistedRecords);
        assert.deepEqual(
          during.records.map((record) => record.id),
          ["o1", "o2", "o3", 7, "7", "o-block", "s2", "s3", "s1", "s-block"],
        );

        expectNull(await call(page, "releaseCompleteBlock"));
        const committed = expectBatch(
          await callArgs(page, "awaitBatch", [pending]),
        );
        assert.equal(committed.version, 7);
        assert.equal(expectNumberValue(await callArgs(page, "version", [handle])), 7);

        const started = expectStarted(
          await callArgs(page, "startBatch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o-late", status: "open", amount: 2 },
              },
              { kind: "insert", collection: "stock", record: { id: "s-late", quantity: 2 } },
            ],
          ]),
        );
        expectNull(await call(page, "resetTransactions"));
        const concurrent = parseBackup(
          expectOk(await call(page, "exportBackup", handle)),
        );
        const concurrentTransactions = parseTransactionFacts(
          expectOk(await call(page, "transactions")),
        );
        assert.equal(concurrentTransactions.length, 1);
        assert.equal(concurrentTransactions[0].mode, "readonly");
        assert.ok(
          concurrent.database.version === 7 || concurrent.database.version === 8,
          `export during a batch saw version ${concurrent.database.version}`,
        );
        const finished = expectBatch(
          await callArgs(page, "awaitBatch", [started.pending]),
        );
        assert.equal(finished.version, 8);
        const finalMeta = expectMeta(await call(page, "readMeta", "backup-source"));
        const finalRecords = parseLoadedRecords(
          expectOk(
            await callArgs(page, "loadRecords", [
              {
                name: "backup-source",
                collections: parseStringArray(finalMeta.collections),
                sequences: finalMeta.sequences as Record<string, number>,
              },
            ]),
          ),
        );
        if (concurrent.database.version === 7) {
          assert.deepEqual(concurrent.records, persistedRecords);
        } else {
          assert.deepEqual(concurrent.records, finalRecords);
        }
        assert.equal(finalMeta.version, 8);
        expectNull(await call(page, "removeCompletionProbe"));

        const rawFinalBackup = expectOk(await call(page, "exportBackup", handle));
        const finalBackup = parseBackup(rawFinalBackup);
        assert.equal(finalBackup.database.version, 8);
        assert.deepEqual(finalBackup.records, finalRecords);
        assert.deepEqual(
          finalBackup.records.map((record) => record.id),
          ["o1", "o2", "o3", 7, "7", "o-block", "o-late", "s2", "s3", "s1", "s-block", "s-late"],
        );
        backupView = finalBackup;
        backupJson = JSON.stringify(rawFinalBackup);
      });

      await check("fresh-profile restore matches the source under a different and original name", async () => {
        assert.ok(backupView !== undefined, "backup export did not run");
        assert.ok(backupJson.length > 0, "backup JSON is empty");
        assert.ok(backupSourceHandle !== 0, "backup source handle is missing");
        const source = backupSourceHandle;
        const restoredName = "backup-restored";
        const sourceMeta = expectMeta(
          await call(page, "readMeta", "backup-source"),
        );
        assert.equal(sourceMeta.version, backupView.database.version);
        const sourceCollections = parseStringArray(sourceMeta.collections);
        const sourceSequences = sourceMeta.sequences as Record<string, number>;
        const sourceRecords = parseLoadedRecords(
          expectOk(
            await callArgs(page, "loadRecords", [
              {
                name: "backup-source",
                collections: sourceCollections,
                sequences: sourceSequences,
              },
            ]),
          ),
        );

        const fresh = await launchSeededProfile(
          options.channel,
          new URL(server.url).origin,
        );
        let restoredPage: Page | undefined;
        let restoredHandle: number | undefined;
        try {
          restoredPage = await openPage(fresh.context, server.url);
          const grant: unknown = await restoredPage.evaluate(async () => ({
            granted: await navigator.storage.persist(),
            persisted: await navigator.storage.persisted(),
          }));
          if (
            !isRecord(grant) ||
            grant.granted !== true ||
            grant.persisted !== true
          ) {
            throw new Error("fresh restore profile did not grant persistent storage");
          }
          expectNull(await call(restoredPage, "installCompletionProbe"));
          expectNull(await call(restoredPage, "resetTransactions"));
          const restored = expectCreated(
            await call(restoredPage, "restore", {
              backup: backupJson,
              name: restoredName,
            }),
          );
          restoredHandle = restored.handle;
          const restoreTransactions = parseTransactionFacts(
            expectOk(await call(restoredPage, "transactions")),
          );
          const writes = restoreTransactions.filter(
            (transaction) =>
              transaction.mode === "readwrite" &&
              transaction.stores.includes("meta") &&
              transaction.stores.includes("records"),
          );
          assert.equal(writes.length, 1, "restore did not use one write transaction");
          assert.deepEqual([...writes[0].stores].sort(), ["meta", "records"]);
          assert.equal(writes[0].durability, "strict");
          const reads = restoreTransactions.filter(
            (transaction) => transaction.mode === "readonly",
          );
          assert.ok(reads.length >= 1, "restore did not verify the new database");
          assert.deepEqual([...reads[0].stores].sort(), ["meta", "records"]);
          expectNull(await call(restoredPage, "removeCompletionProbe"));

          assert.equal(restored.info.name, restoredName);
          assert.equal(restored.info.formatVersion, 2);
          assert.equal(restored.info.dbId, backupView.database.dbId);
          assert.equal(restored.info.version, backupView.database.version);
          assert.deepEqual(restored.info.collections, backupView.database.collections);

          const restoredMeta = expectMeta(
            await call(restoredPage, "readMeta", restoredName),
          );
          assert.equal(restoredMeta.name, restoredName);
          assert.deepEqual({ ...restoredMeta, name: sourceMeta.name }, sourceMeta);
          assert.deepEqual(restoredMeta.sequences, sourceMeta.sequences);
          assert.equal(restoredMeta.dbId, sourceMeta.dbId);
          assert.equal(restoredMeta.version, sourceMeta.version);
          assert.equal(restoredMeta.createdAt, sourceMeta.createdAt);
          const restoredRecords = parseLoadedRecords(
            expectOk(
              await callArgs(restoredPage, "loadRecords", [
                {
                  name: restoredName,
                  collections: sourceCollections,
                  sequences: sourceSequences,
                },
              ]),
            ),
          );
          assert.deepEqual(restoredRecords, sourceRecords);
          assert.deepEqual(restoredRecords, backupView.records);

          for (const id of ["o1", "o2", "o3", 7, "7", "missing"]) {
            assert.deepEqual(
              expectOk(
                await callArgs(restoredPage, "read", [restored.handle, "orders", id]),
              ),
              expectOk(await callArgs(page, "read", [source, "orders", id])),
            );
          }

          const queries = [
            {
              collection: "orders",
              conditions: { status: "open" },
              orderBy: "amount",
              direction: "desc" as const,
            },
            {
              collection: "orders",
              conditions: {},
              orderBy: "id",
              direction: "asc" as const,
              limit: 4,
            },
            {
              collection: "stock",
              conditions: {},
              orderBy: "quantity",
              direction: "asc" as const,
            },
          ];
          for (const query of queries) {
            assert.deepEqual(
              expectOk(await callArgs(restoredPage, "query", [restored.handle, query])),
              expectOk(await callArgs(page, "query", [source, query])),
            );
          }

          const sourceWrite = expectBatch(
            await callArgs(page, "batch", [
              source,
              [
                {
                  kind: "insert",
                  collection: "orders",
                  record: { id: "o-sub", status: "open", amount: 15 },
                },
              ],
            ]),
          );
          const restoredWrite = expectBatch(
            await callArgs(restoredPage, "batch", [
              restored.handle,
              [
                {
                  kind: "insert",
                  collection: "orders",
                  record: { id: "o-sub", status: "open", amount: 15 },
                },
              ],
            ]),
          );
          assert.equal(restoredWrite.version, sourceWrite.version);
          assert.equal(sourceWrite.version, backupView.database.version + 1);

          expectNull(await call(restoredPage, "close", restoredHandle));
          restoredHandle = undefined;
          const sameName = expectCreated(
            await call(restoredPage, "restore", {
              backup: backupJson,
              name: "backup-source",
            }),
          );
          restoredHandle = sameName.handle;
          assert.equal(sameName.info.name, "backup-source");
          assert.equal(sameName.info.formatVersion, 2);
          assert.equal(sameName.info.dbId, sourceMeta.dbId);
          assert.equal(sameName.info.version, sourceMeta.version);
          assert.deepEqual(sameName.info.collections, sourceMeta.collections);
          assert.deepEqual(
            expectMeta(await call(restoredPage, "readMeta", "backup-source")),
            sourceMeta,
          );
          assert.deepEqual(
            parseLoadedRecords(
              expectOk(
                await callArgs(restoredPage, "loadRecords", [
                  {
                    name: "backup-source",
                    collections: sourceCollections,
                    sequences: sourceSequences,
                  },
                ]),
              ),
            ),
            sourceRecords,
          );
          assert.deepEqual(
            expectOk(
              await callArgs(restoredPage, "read", [sameName.handle, "orders", 7]),
            ),
            { id: 7, status: "open", amount: 7 },
          );
          assert.deepEqual(
            expectOk(
              await callArgs(restoredPage, "read", [sameName.handle, "orders", "7"]),
            ),
            { id: "7", status: "open", amount: 70 },
          );
          assert.deepEqual(
            expectOk(
              await callArgs(restoredPage, "query", [
                sameName.handle,
                {
                  collection: "stock",
                  conditions: {},
                  orderBy: "quantity",
                  direction: "asc",
                },
              ]),
            ),
            expectOk(
              await callArgs(page, "query", [
                source,
                {
                  collection: "stock",
                  conditions: {},
                  orderBy: "quantity",
                  direction: "asc",
                },
              ]),
            ),
          );
        } finally {
          if (restoredPage !== undefined) {
            if (restoredHandle !== undefined) {
              await call(restoredPage, "close", restoredHandle).catch(() => {});
            }
            await restoredPage.close().catch(() => {});
          }
          await fresh.context.close().catch(() => {});
          await rm(fresh.profile, { recursive: true, force: true });
        }
      });

      await check("invalid or interrupted restores leave the source intact and clean their target", async () => {
        assert.ok(backupView !== undefined, "backup export did not run");
        const view = backupView;
        assert.ok(backupJson.length > 0, "backup JSON is empty");
        const source = backupSourceHandle;
        const sourceMeta = expectMeta(
          await call(page, "readMeta", "backup-source"),
        );
        const sourceCollections = parseStringArray(sourceMeta.collections);
        const sourceSequences = sourceMeta.sequences as Record<string, number>;
        const sourceRecords = parseLoadedRecords(
          expectOk(
            await callArgs(page, "loadRecords", [
              {
                name: "backup-source",
                collections: sourceCollections,
                sequences: sourceSequences,
              },
            ]),
          ),
        );
        const sourceVersion = expectNumberValue(
          await callArgs(page, "version", [source]),
        );

        const targetAbsent = async (name: string): Promise<void> => {
          const names = parseStringArray(await call(page, "listDbs"));
          assert.ok(
            !names.includes(`koidb:${name}`),
            `failed restore left database "${name}"`,
          );
          assert.equal(expectOk(await call(page, "readMeta", name)), null);
        };
        const sourceReadable = async (handle: number): Promise<void> => {
          assert.deepEqual(
            expectOk(await callArgs(page, "read", [handle, "orders", "o1"])),
            { id: "o1", status: "open", amount: 10 },
          );
          assert.deepEqual(
            expectOk(await callArgs(page, "read", [handle, "orders", 7])),
            { id: 7, status: "open", amount: 7 },
          );
        };
        const expectRestoreFailure = async (
          backup: unknown,
          name: string,
          code: string,
          className: string,
        ): Promise<void> => {
          await targetAbsent(name);
          expectError(await call(page, "restore", { backup, name }), code, className);
          await targetAbsent(name);
          await sourceReadable(source);
        };
        const expectRetry = async (name: string): Promise<void> => {
          const restored = expectCreated(
            await call(page, "restore", { backup: backupJson, name }),
          );
          assert.equal(restored.info.version, view.database.version);
          assert.equal(restored.info.dbId, view.database.dbId);
          assert.deepEqual(
            expectOk(await callArgs(page, "read", [restored.handle, "orders", 7])),
            { id: 7, status: "open", amount: 7 },
          );
          expectNull(await call(page, "close", restored.handle));
        };

        const truncated = backupJson.slice(0, Math.floor(backupJson.length / 2));
        await expectRestoreFailure(
          truncated,
          "restore-truncated",
          "corruption",
          "OfflineCorruptionError",
        );
        await expectRetry("restore-truncated");

        const checksumBackup = JSON.parse(backupJson) as unknown;
        if (!isRecord(checksumBackup) || !isRecord(checksumBackup.checksum)) {
          throw new Error("backup checksum is missing");
        }
        const checksumValue = checksumBackup.checksum.value;
        if (typeof checksumValue !== "string") {
          throw new Error("backup checksum is malformed");
        }
        checksumBackup.checksum.value = `${
          checksumValue[0] === "0" ? "1" : "0"
        }${checksumValue.slice(1)}`;
        await expectRestoreFailure(
          checksumBackup,
          "restore-checksum",
          "corruption",
          "OfflineCorruptionError",
        );
        await expectRetry("restore-checksum");

        const unknownFormat = JSON.parse(backupJson) as unknown;
        if (!isRecord(unknownFormat)) throw new Error("backup is malformed");
        unknownFormat.format = "other-backup";
        await expectRestoreFailure(
          unknownFormat,
          "restore-format",
          "corruption",
          "OfflineCorruptionError",
        );

        const tooOld = JSON.parse(backupJson) as unknown;
        if (!isRecord(tooOld)) throw new Error("backup is malformed");
        tooOld.formatVersion = 0;
        await expectRestoreFailure(
          tooOld,
          "restore-version-old",
          "corruption",
          "OfflineCorruptionError",
        );

        const tooNew = JSON.parse(backupJson) as unknown;
        if (!isRecord(tooNew)) throw new Error("backup is malformed");
        tooNew.formatVersion = 3;
        await expectRestoreFailure(
          tooNew,
          "restore-version-new",
          "format_too_new",
          "OfflineFormatTooNewError",
        );

        expectNull(await call(page, "installCommitFailureInjection"));
        try {
          expectNull(await call(page, "setCommitFailureMode", "quota"));
          await expectRestoreFailure(
            backupJson,
            "restore-quota",
            "quota",
            "OfflineQuotaError",
          );
        } finally {
          expectNull(await call(page, "removeCommitFailureInjection"));
        }
        await expectRetry("restore-quota");

        expectNull(await call(page, "installCommitFailureInjection"));
        try {
          expectNull(await call(page, "setCommitFailureMode", "abort"));
          await expectRestoreFailure(
            backupJson,
            "restore-interrupted",
            "corruption",
            "OfflineCorruptionError",
          );
        } finally {
          expectNull(await call(page, "removeCommitFailureInjection"));
        }
        await expectRetry("restore-interrupted");

        const afterMeta = expectMeta(await call(page, "readMeta", "backup-source"));
        assert.deepEqual(afterMeta, sourceMeta);
        assert.equal(
          expectNumberValue(await callArgs(page, "version", [source])),
          sourceVersion,
        );
        const afterRecords = parseLoadedRecords(
          expectOk(
            await callArgs(page, "loadRecords", [
              {
                name: "backup-source",
                collections: sourceCollections,
                sequences: sourceSequences,
              },
            ]),
          ),
        );
        assert.deepEqual(afterRecords, sourceRecords);

        expectNull(await call(page, "close", source));
        const reopened = expectCreated(
          await call(page, "open", { name: "backup-source" }),
        );
        assert.equal(reopened.info.dbId, view.database.dbId);
        assert.equal(reopened.info.version, sourceVersion);
        await sourceReadable(reopened.handle);
        backupSourceHandle = reopened.handle;
      });

      await check("invalid backups are rejected before IndexedDB opens", async () => {
        assert.ok(backupJson.length > 0, "backup JSON is empty");
        const target = "validation-no-open";
        const noOpenPage = await openPage(
          activeContext,
          server.url,
          `(() => {
            const original = IDBFactory.prototype.open;
            let opens = 0;
            Object.defineProperty(window, "__offlineIdbOpens", {
              get: () => opens,
              configurable: true,
            });
            IDBFactory.prototype.open = function(...args) {
              opens += 1;
              return original.apply(this, args);
            };
          })();`,
        );
        try {
          const checksumBackup = JSON.parse(backupJson) as unknown;
          if (!isRecord(checksumBackup) || !isRecord(checksumBackup.checksum)) {
            throw new Error("backup checksum is missing");
          }
          const checksumValue = checksumBackup.checksum.value;
          if (typeof checksumValue !== "string") {
            throw new Error("backup checksum is malformed");
          }
          checksumBackup.checksum.value = `${
            checksumValue[0] === "0" ? "1" : "0"
          }${checksumValue.slice(1)}`;

          const tooNew = JSON.parse(backupJson) as unknown;
          if (!isRecord(tooNew)) throw new Error("backup is malformed");
          tooNew.formatVersion = 3;

          const badTimestamp = JSON.parse(backupJson) as unknown;
          if (!isRecord(badTimestamp)) throw new Error("backup is malformed");
          badTimestamp.exportedAt = "yesterday";

          const truncated = backupJson.slice(
            0,
            Math.floor(backupJson.length / 2),
          );
          const cases: Array<{
            readonly backup: unknown;
            readonly code: string;
            readonly name: string;
          }> = [
            { backup: truncated, code: "corruption", name: "OfflineCorruptionError" },
            { backup: checksumBackup, code: "corruption", name: "OfflineCorruptionError" },
            { backup: tooNew, code: "format_too_new", name: "OfflineFormatTooNewError" },
            { backup: badTimestamp, code: "corruption", name: "OfflineCorruptionError" },
          ];
          for (const entry of cases) {
            expectError(
              await call(noOpenPage, "restore", {
                backup: entry.backup,
                name: target,
              }),
              entry.code,
              entry.name,
            );
            assert.equal(await idbOpens(noOpenPage), 0);
            const names = parseStringArray(await call(noOpenPage, "listDbs"));
            assert.ok(!names.includes(`koidb:${target}`));
          }
        } finally {
          await noOpenPage.close();
        }
      });

      await check("restore refuses an existing database without changing it", async () => {
        assert.ok(backupJson.length > 0, "backup JSON is empty");
        const existing = expectCreated(
          await call(page, "create", {
            name: "restore-existing",
            collections: ["orders"],
          }),
        );
        const existingWrite = expectBatch(
          await callArgs(page, "batch", [
            existing.handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "keep", status: "open", amount: 1 },
              },
            ],
          ]),
        );
        assert.equal(existingWrite.version, 1);
        const existingMeta = expectMeta(
          await call(page, "readMeta", "restore-existing"),
        );
        expectNull(await call(page, "close", existing.handle));

        expectError(
          await call(page, "restore", {
            backup: backupJson,
            name: "restore-existing",
          }),
          "already_exists",
          "OfflineAlreadyExistsError",
        );
        const afterMeta = expectMeta(
          await call(page, "readMeta", "restore-existing"),
        );
        assert.deepEqual(afterMeta, existingMeta);
        const reopened = expectCreated(
          await call(page, "open", { name: "restore-existing" }),
        );
        assert.deepEqual(
          expectOk(await callArgs(page, "read", [reopened.handle, "orders", "keep"])),
          { id: "keep", status: "open", amount: 1 },
        );
        expectNull(await call(page, "close", reopened.handle));
      });

      await check("a hard-killed restore leaves an empty target until removed", async () => {
        assert.ok(backupView !== undefined, "backup export did not run");
        assert.ok(backupJson.length > 0, "backup JSON is empty");
        const target = "restore-hard-kill";
        const fresh = await launchSeededProfile(
          options.channel,
          new URL(server.url).origin,
        );
        let context = fresh.context;
        let restorePage: Page | undefined;
        try {
          restorePage = await openPage(context, server.url);
          const grant: unknown = await restorePage.evaluate(async () => ({
            granted: await navigator.storage.persist(),
            persisted: await navigator.storage.persisted(),
          }));
          if (!isRecord(grant) || grant.granted !== true || grant.persisted !== true) {
            throw new Error("hard-kill profile did not grant persistent storage");
          }
          expectNull(await call(restorePage, "installMidTransactionBlock"));
          let blocked = false;
          const blockedSignal = new Promise<void>((resolve) => {
            const listener = (message: ConsoleMessage): void => {
              if (message.text() === "__swiftletdb_mid_transaction_blocked__") {
                blocked = true;
                restorePage?.off("console", listener);
                resolve();
              }
            };
            restorePage?.on("console", listener);
          });
          const pending = call(restorePage, "restore", {
            backup: backupJson,
            name: target,
          });
          await Promise.race([blockedSignal, delay(5_000)]);
          assert.ok(blocked, "restore never wrote a record before the kill");
          killBrowserForProfile(fresh.profile);
          await pending.catch(() => {});
          await Promise.race([context.close().catch(() => {}), delay(5_000)]);

          context = await launchWithRetry(fresh.profile, options.channel);
          restorePage = await openPage(context, server.url);
          const names = parseStringArray(await call(restorePage, "listDbs"));
          assert.ok(
            names.includes(`koidb:${target}`),
            "killed restore did not leave the schema-only target",
          );
          assert.equal(
            expectOk(await call(restorePage, "readMeta", target)),
            null,
            "killed restore wrote metadata",
          );
          assert.equal(
            expectNumberValue(await call(restorePage, "recordCount", target)),
            0,
            "killed restore left a partial record",
          );
          expectError(
            await call(restorePage, "restore", {
              backup: backupJson,
              name: target,
            }),
            "already_exists",
            "OfflineAlreadyExistsError",
          );

          await restorePage.evaluate(
            (name) =>
              new Promise<void>((resolve, reject) => {
                const request = indexedDB.deleteDatabase(name);
                request.onsuccess = () => resolve();
                request.onerror = () => reject(request.error);
                request.onblocked = () => reject(new Error("deletion is blocked"));
              }),
            `koidb:${target}`,
          );
          const restored = expectCreated(
            await call(restorePage, "restore", {
              backup: backupJson,
              name: target,
            }),
          );
          assert.equal(restored.info.name, target);
          assert.equal(restored.info.dbId, backupView.database.dbId);
          assert.equal(restored.info.version, backupView.database.version);
          assert.deepEqual(
            expectOk(
              await callArgs(restorePage, "read", [restored.handle, "orders", 7]),
            ),
            { id: 7, status: "open", amount: 7 },
          );
          expectNull(await call(restorePage, "close", restored.handle));
        } finally {
          if (restorePage !== undefined) {
            await restorePage.close().catch(() => {});
          }
          await context.close().catch(() => {});
          await rm(fresh.profile, { recursive: true, force: true });
        }
      });

      await check("exported error classes expose stable codes", async () => {
        const facts = parseFacts(await call(page, "errorClassFacts"));
        const expected: Record<string, string> = {
          OfflineCapabilityError: "capability",
          OfflinePermissionError: "permission",
          OfflineBusyError: "busy",
          OfflineNotFoundError: "not_found",
          OfflineAlreadyExistsError: "already_exists",
          OfflineFormatTooNewError: "format_too_new",
          OfflineCorruptionError: "corruption",
          OfflineQuotaError: "quota",
          OfflineConflictError: "conflict",
        };
        for (const [name, code] of Object.entries(expected)) {
          const fact = facts.find((entry) => entry.name === name);
          if (fact === undefined) throw new Error(`missing error class ${name}`);
          assert.equal(fact.code, code);
          assert.equal(fact.extendsBase, true);
          assert.equal(fact.isError, true);
        }
      });

      expectNull(await callArgs(page, "installCompletionProbe", []));

      await check("offline subscriptions deliver committed state and only visible commits", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "sub-basic",
            collections: ["orders", "stock"],
          }),
        );
        const handle = created.handle;
        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o1", status: "open", amount: 20 },
              },
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o2", status: "open", amount: 10 },
              },
              {
                kind: "insert",
                collection: "stock",
                record: { id: "s1", quantity: 5 },
              },
            ],
          ]),
        );

        const factsOf = async (id: number): Promise<OfflineSubscriptionFacts> =>
          expectSubscriptionFacts(await call(page, "subscriptionFacts", id));
        const subscription = expectSubscriptionCreated(
          await callArgs(page, "subscribe", [
            handle,
            {
              collection: "orders",
              conditions: { status: "open" },
              orderBy: "amount",
              direction: "asc",
            },
          ]),
        );
        assert.deepEqual(idsOf(subscription.initial), ["o2", "o1"]);
        let facts = await factsOf(subscription.id);
        assert.equal(facts.deliveries.length, 1);
        assert.equal(facts.deliveries[0]?.completeAt, null);

        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o3", status: "open", amount: 15 },
              },
            ],
          ]),
        );
        facts = await factsOf(subscription.id);
        assert.equal(facts.deliveries.length, 2);
        assert.deepEqual(idsOf(facts.deliveries[1]!.rows), ["o2", "o3", "o1"]);
        assert.equal(typeof facts.deliveries[1]!.completeAt, "number");

        const noop = expectBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "update",
                collection: "orders",
                id: "o3",
                patch: { status: "open" },
              },
            ],
          ]),
        );
        expectNoTransactions(noop);
        assert.equal((await factsOf(subscription.id)).deliveries.length, 2);

        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "update",
                collection: "stock",
                id: "s1",
                patch: { quantity: 6 },
              },
            ],
          ]),
        );
        assert.equal((await factsOf(subscription.id)).deliveries.length, 2);

        const reinsert = expectBatch(
          await callArgs(page, "batch", [
            handle,
            [
              { kind: "delete", collection: "orders", id: "o3" },
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o3", status: "open", amount: 15 },
              },
            ],
          ]),
        );
        expectNoTransactions(reinsert);
        assert.equal((await factsOf(subscription.id)).deliveries.length, 2);

        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o4", status: "open", amount: 5 },
              },
              {
                kind: "update",
                collection: "stock",
                id: "s1",
                patch: { quantity: 7 },
              },
            ],
          ]),
        );
        facts = await factsOf(subscription.id);
        assert.equal(facts.deliveries.length, 3);
        assert.deepEqual(idsOf(facts.deliveries[2]!.rows), ["o4", "o2", "o3", "o1"]);

        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "update",
                collection: "orders",
                id: "o4",
                patch: { status: "paid" },
              },
            ],
          ]),
        );
        facts = await factsOf(subscription.id);
        assert.equal(facts.deliveries.length, 4);
        assert.deepEqual(idsOf(facts.deliveries[3]!.rows), ["o2", "o3", "o1"]);

        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "update",
                collection: "orders",
                id: "o4",
                patch: { amount: 1 },
              },
            ],
          ]),
        );
        assert.equal((await factsOf(subscription.id)).deliveries.length, 4);

        const second = expectSubscriptionCreated(
          await callArgs(page, "subscribe", [
            handle,
            {
              collection: "orders",
              conditions: { status: "open" },
              orderBy: "amount",
              direction: "asc",
            },
          ]),
        );
        assert.deepEqual(idsOf(second.initial), ["o2", "o3", "o1"]);
        expectNull(await callArgs(page, "clearSubscriptionEvents", []));

        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o5", status: "open", amount: 7 },
              },
            ],
          ]),
        );
        assert.equal((await factsOf(subscription.id)).deliveries.length, 5);
        assert.equal((await factsOf(second.id)).deliveries.length, 2);
        const events = expectSubscriptionEvents(
          await callArgs(page, "subscriptionEvents", []),
        );
        assert.deepEqual(events.map((event) => event.id), [subscription.id, second.id]);
        assert.equal(events[0]?.initial, false);
        assert.equal(events[1]?.initial, false);
        assert.equal(events[0]?.completeAt, events[1]?.completeAt);
        assert.deepEqual(events[0]?.rows, events[1]?.rows);
        assert.deepEqual(idsOf(events[0]!.rows), ["o5", "o2", "o3", "o1"]);

        expectNull(await call(page, "unsubscribe", second.id));
        expectNull(await call(page, "unsubscribe", second.id));
        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o6", status: "open", amount: 8 },
              },
            ],
          ]),
        );
        assert.equal((await factsOf(subscription.id)).deliveries.length, 6);
        assert.equal((await factsOf(second.id)).deliveries.length, 2);

        expectNull(await call(page, "unsubscribe", subscription.id));
        expectNull(await call(page, "unsubscribe", subscription.id));
        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o7", status: "open", amount: 9 },
              },
            ],
          ]),
        );
        assert.equal((await factsOf(subscription.id)).deliveries.length, 6);
        expectNull(await call(page, "close", handle));
      });

      await check("order-only changes notify once without changing values", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "sub-order-only",
            collections: ["orders"],
          }),
        );
        const handle = created.handle;
        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "a", status: "open" },
              },
              {
                kind: "insert",
                collection: "orders",
                record: { id: "b", status: "open" },
              },
              {
                kind: "insert",
                collection: "orders",
                record: { id: "c", status: "open" },
              },
            ],
          ]),
        );
        const subscription = expectSubscriptionCreated(
          await callArgs(page, "subscribe", [handle, { collection: "orders" }]),
        );
        assert.deepEqual(idsOf(subscription.initial), ["a", "b", "c"]);
        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              { kind: "delete", collection: "orders", id: "a" },
              {
                kind: "insert",
                collection: "orders",
                record: { id: "a", status: "open" },
              },
            ],
          ]),
        );
        const facts = expectSubscriptionFacts(
          await call(page, "subscriptionFacts", subscription.id),
        );
        assert.equal(facts.deliveries.length, 2);
        assert.deepEqual(idsOf(facts.deliveries[1]!.rows), ["b", "c", "a"]);
        assert.deepEqual(
          expectOk(await callArgs(page, "read", [handle, "orders", "a"])),
          { id: "a", status: "open" },
        );
        expectNull(await call(page, "close", handle));
      });

      await check("subscribing inside a batch poisons it and creates no subscription", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "sub-batch-guard",
            collections: ["orders"],
          }),
        );
        const handle = created.handle;
        const result = expectBatchSubscribeResult(
          await callArgs(page, "subscribeInsideBatch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "guarded", status: "open" },
              },
            ],
            { collection: "orders" },
          ]),
        );
        assert.equal(result.outcome, "rejected");
        assert.equal(result.caught, true);
        assert.equal(expectNumberValue(await callArgs(page, "version", [handle])), 0);
        assert.equal(
          expectOk(await callArgs(page, "read", [handle, "orders", "guarded"])),
          undefined,
        );
        assert.deepEqual(
          expectArray(
            expectOk(
              await callArgs(page, "query", [handle, { collection: "orders" }]),
            ),
          ),
          [],
        );
        let probe = expectBatchSubscribeProbe(
          await call(page, "batchSubscribeProbe", result.probe),
        );
        assert.deepEqual(probe, { calls: 0, subscribed: false });

        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "retry", status: "open" },
              },
            ],
          ]),
        );
        probe = expectBatchSubscribeProbe(
          await call(page, "batchSubscribeProbe", result.probe),
        );
        assert.deepEqual(probe, { calls: 0, subscribed: false });
        expectNull(await call(page, "close", handle));
      });

      await check("cross-collection commits notify each subscribed query once", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "sub-cross",
            collections: ["orders", "stock"],
          }),
        );
        const handle = created.handle;
        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o1", status: "open" },
              },
              {
                kind: "insert",
                collection: "stock",
                record: { id: "s1", quantity: 1 },
              },
            ],
          ]),
        );
        const orderSubscription = expectSubscriptionCreated(
          await callArgs(page, "subscribe", [handle, { collection: "orders" }]),
        );
        const stockSubscription = expectSubscriptionCreated(
          await callArgs(page, "subscribe", [handle, { collection: "stock" }]),
        );
        expectNull(await callArgs(page, "clearSubscriptionEvents", []));

        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o2", status: "open" },
              },
              {
                kind: "update",
                collection: "stock",
                id: "s1",
                patch: { quantity: 2 },
              },
            ],
          ]),
        );
        const orders = expectSubscriptionFacts(
          await call(page, "subscriptionFacts", orderSubscription.id),
        );
        const stock = expectSubscriptionFacts(
          await call(page, "subscriptionFacts", stockSubscription.id),
        );
        assert.equal(orders.deliveries.length, 2);
        assert.equal(stock.deliveries.length, 2);
        assert.deepEqual(idsOf(orders.deliveries[1]!.rows), ["o1", "o2"]);
        assert.deepEqual(idsOf(stock.deliveries[1]!.rows), ["s1"]);
        const events = expectSubscriptionEvents(
          await callArgs(page, "subscriptionEvents", []),
        );
        assert.deepEqual(
          events.map((event) => event.id),
          [orderSubscription.id, stockSubscription.id],
        );
        assert.equal(events[0]?.completeAt, events[1]?.completeAt);
        expectNull(await call(page, "close", handle));
      });

      await check("rejected, aborted, quota, and conflict commits never notify", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "sub-reject",
            collections: ["orders", "stock"],
          }),
        );
        const handle = created.handle;
        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o1", status: "open" },
              },
            ],
          ]),
        );
        const subscription = expectSubscriptionCreated(
          await callArgs(page, "subscribe", [handle, { collection: "orders" }]),
        );
        const factsOf = async (): Promise<OfflineSubscriptionFacts> =>
          expectSubscriptionFacts(await call(page, "subscriptionFacts", subscription.id));
        assert.equal((await factsOf()).deliveries.length, 1);

        expectNull(await callArgs(page, "installCommitFailureInjection", []));
        for (const mode of ["quota", "abort"] as const) {
          expectNull(await callArgs(page, "setCommitFailureMode", [mode]));
          expectError(
            await callArgs(page, "batch", [
              handle,
              [
                {
                  kind: "insert",
                  collection: "orders",
                  record: { id: `failed-${mode}`, status: "open" },
                },
              ],
            ]),
            mode === "quota" ? "quota" : "corruption",
            mode === "quota" ? "OfflineQuotaError" : "OfflineCorruptionError",
          );
          assert.equal((await factsOf()).deliveries.length, 1);
          assert.equal(expectNumberValue(await callArgs(page, "version", [handle])), 1);
          expectNull(await callArgs(page, "setCommitFailureMode", ["none"]));
        }
        expectNull(await callArgs(page, "removeCommitFailureInjection", []));

        expectRejected(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "aborted", status: "open" },
              },
              { kind: "throw" },
            ],
          ]),
        );
        assert.equal((await factsOf()).deliveries.length, 1);
        assert.equal(expectNumberValue(await callArgs(page, "version", [handle])), 1);

        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o2", status: "open" },
              },
            ],
          ]),
        );
        assert.equal((await factsOf()).deliveries.length, 2);
        expectNull(await call(page, "close", handle));

        const conflict = expectCreated(
          await call(page, "create", {
            name: "sub-conflict",
            collections: ["orders"],
          }),
        );
        expectStrictBatch(
          await callArgs(page, "batch", [
            conflict.handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "c1", status: "open" },
              },
            ],
          ]),
        );
        const conflictSubscription = expectSubscriptionCreated(
          await callArgs(page, "subscribe", [
            conflict.handle,
            { collection: "orders" },
          ]),
        );
        const conflictFacts = async (): Promise<OfflineSubscriptionFacts> =>
          expectSubscriptionFacts(
            await call(page, "subscriptionFacts", conflictSubscription.id),
          );
        assert.equal((await conflictFacts()).deliveries.length, 1);
        expectNull(await call(page, "bumpMetaVersion", "sub-conflict"));
        expectError(
          await callArgs(page, "batch", [
            conflict.handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "c2", status: "open" },
              },
            ],
          ]),
          "conflict",
          "OfflineConflictError",
        );
        assert.equal((await conflictFacts()).deliveries.length, 1);
        assert.equal(
          expectNumberValue(await callArgs(page, "version", [conflict.handle])),
          1,
        );
        expectNull(await call(page, "close", conflict.handle));
      });

      await check("notifications follow transaction complete and reads stay old while blocked", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "sub-complete",
            collections: ["orders"],
          }),
        );
        const handle = created.handle;
        const subscription = expectSubscriptionCreated(
          await callArgs(page, "subscribe", [handle, { collection: "orders" }]),
        );
        const factsOf = async (): Promise<OfflineSubscriptionFacts> =>
          expectSubscriptionFacts(await call(page, "subscriptionFacts", subscription.id));
        expectNull(await callArgs(page, "clearCommitOrderEvents", []));

        expectNull(await callArgs(page, "armCompleteBlock", []));
        const started = expectStarted(
          await callArgs(page, "startBatch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o1", status: "open" },
              },
            ],
          ]),
        );
        let blocked = false;
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          if (expectBooleanValue(await callArgs(page, "isCompleteBlocked", []))) {
            blocked = true;
            break;
          }
          await delay(20);
        }
        assert.ok(blocked, "transaction complete was not blocked");
        assert.deepEqual(
          expectArray(
            expectOk(
              await callArgs(page, "query", [handle, { collection: "orders" }]),
            ),
          ),
          [],
        );
        assert.equal((await factsOf()).deliveries.length, 1);
        assert.deepEqual(
          parseStringArray(expectOk(await callArgs(page, "commitOrderEvents", []))),
          [],
        );

        expectNull(await callArgs(page, "releaseCompleteBlock", []));
        const committed = expectStrictBatch(
          await callArgs(page, "awaitBatch", [started.pending]),
        );
        assert.equal(committed.completeFired, true);
        assert.deepEqual(
          parseStringArray(expectOk(await callArgs(page, "commitOrderEvents", []))),
          ["complete", "notify", "resolve"],
        );
        const facts = await factsOf();
        assert.equal(facts.deliveries.length, 2);
        const delivery = facts.deliveries[1]!;
        assert.equal(typeof delivery.completeAt, "number");
        const latency = expectCommitLatency(
          await callArgs(page, "lastCommitLatency", []),
        );
        assert.ok(delivery.at >= latency.completeAt);
        assert.ok(latency.resolvedAt >= latency.completeAt);
        assert.deepEqual(idsOf(delivery.rows), ["o1"]);
        assert.deepEqual(
          idsOf(
            expectArray(
              expectOk(
                await callArgs(page, "query", [handle, { collection: "orders" }]),
              ),
            ),
          ),
          ["o1"],
        );
        expectNull(await call(page, "close", handle));
      });

      await check("subscription deliveries are fresh copies of committed rows", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "sub-copies",
            collections: ["orders", "stock"],
          }),
        );
        const handle = created.handle;
        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o1", status: "open", amount: 1 },
              },
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o2", status: "open", amount: 2 },
              },
              {
                kind: "insert",
                collection: "stock",
                record: { id: "s1", quantity: 5 },
              },
            ],
          ]),
        );
        const subscription = expectSubscriptionCreated(
          await callArgs(page, "subscribe", [
            handle,
            { collection: "orders", mutateDelivery: true },
          ]),
        );
        assert.equal(subscription.initial[0]?.status, "mutated");
        assert.equal(subscription.initial.length, 1);
        assert.deepEqual(
          expectOk(await callArgs(page, "read", [handle, "orders", "o1"])),
          { id: "o1", status: "open", amount: 1 },
        );
        assert.deepEqual(
          idsOf(
            expectArray(
              expectOk(
                await callArgs(page, "query", [handle, { collection: "orders" }]),
              ),
            ),
          ),
          ["o1", "o2"],
        );

        const factsOf = async (): Promise<OfflineSubscriptionFacts> =>
          expectSubscriptionFacts(await call(page, "subscriptionFacts", subscription.id));
        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "update",
                collection: "stock",
                id: "s1",
                patch: { quantity: 6 },
              },
            ],
          ]),
        );
        assert.equal(
          (await factsOf()).deliveries.length,
          1,
          "an unrelated commit notified after the initial result was mutated",
        );

        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o3", status: "open", amount: 3 },
              },
            ],
          ]),
        );
        const facts = await factsOf();
        assert.equal(facts.deliveries.length, 2, "a relevant commit did not notify");
        assert.deepEqual(idsOf(facts.deliveries[1]!.rows), ["o1", "o2"]);
        assert.deepEqual(
          expectOk(await callArgs(page, "read", [handle, "orders", "o1"])),
          { id: "o1", status: "open", amount: 1 },
        );
        assert.deepEqual(
          idsOf(
            expectArray(
              expectOk(
                await callArgs(page, "query", [handle, { collection: "orders" }]),
              ),
            ),
          ),
          ["o1", "o2", "o3"],
        );
        expectNull(await call(page, "close", handle));
      });

      await check("listener errors are isolated, and subscribers notify in order", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "sub-listeners",
            collections: ["orders"],
          }),
        );
        const handle = created.handle;
        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o1", status: "open" },
              },
            ],
          ]),
        );
        const throwing = expectSubscriptionCreated(
          await callArgs(page, "subscribe", [
            handle,
            { collection: "orders", throwListener: true },
          ]),
        );
        const failingError = expectSubscriptionCreated(
          await callArgs(page, "subscribe", [
            handle,
            {
              collection: "orders",
              throwListener: true,
              throwOnError: true,
            },
          ]),
        );
        const healthy = expectSubscriptionCreated(
          await callArgs(page, "subscribe", [handle, { collection: "orders" }]),
        );
        const factsOf = async (id: number): Promise<OfflineSubscriptionFacts> =>
          expectSubscriptionFacts(await call(page, "subscriptionFacts", id));
        assert.equal((await factsOf(throwing.id)).errors.length, 0);
        assert.equal((await factsOf(failingError.id)).errors.length, 1);
        expectNull(await callArgs(page, "clearSubscriptionEvents", []));

        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o2", status: "open" },
              },
            ],
          ]),
        );
        assert.equal((await factsOf(throwing.id)).deliveries.length, 2);
        const failingFacts = await factsOf(failingError.id);
        assert.equal(failingFacts.deliveries.length, 2);
        assert.equal(failingFacts.errors.length, 2);
        assert.equal((await factsOf(healthy.id)).deliveries.length, 2);
        const events = expectSubscriptionEvents(
          await callArgs(page, "subscriptionEvents", []),
        );
        assert.deepEqual(
          events.map((event) => event.id),
          [throwing.id, failingError.id, healthy.id],
        );
        assert.ok(events.every((event) => event.initial === false));
        assert.deepEqual(events[0]?.rows, events[2]?.rows);
        assert.equal(events[0]?.completeAt, events[2]?.completeAt);

        expectNull(await call(page, "unsubscribe", healthy.id));
        expectNull(await call(page, "unsubscribe", healthy.id));
        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o3", status: "open" },
              },
            ],
          ]),
        );
        assert.equal((await factsOf(healthy.id)).deliveries.length, 2);
        assert.equal((await factsOf(throwing.id)).deliveries.length, 3);

        expectNull(await call(page, "unsubscribe", throwing.id));
        expectNull(await call(page, "unsubscribe", failingError.id));
        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o4", status: "open" },
              },
            ],
          ]),
        );
        assert.equal((await factsOf(throwing.id)).deliveries.length, 3);
        expectNull(await call(page, "close", handle));
      });

      await check("writes from a listener are queued after the current notification", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "sub-reentrant",
            collections: ["orders"],
          }),
        );
        const handle = created.handle;
        const writer = expectSubscriptionCreated(
          await callArgs(page, "subscribe", [
            handle,
            {
              collection: "orders",
              onDeliveryWrite: {
                whenRows: 1,
                operations: [
                  {
                    kind: "insert",
                    collection: "orders",
                    record: { id: "second", status: "open" },
                  },
                ],
              },
            },
          ]),
        );
        const observer = expectSubscriptionCreated(
          await callArgs(page, "subscribe", [handle, { collection: "orders" }]),
        );
        const factsOf = async (id: number): Promise<OfflineSubscriptionFacts> =>
          expectSubscriptionFacts(await call(page, "subscriptionFacts", id));
        expectNull(await callArgs(page, "clearSubscriptionEvents", []));

        expectStrictBatch(
          await callArgs(page, "batch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "first", status: "open" },
              },
            ],
          ]),
        );
        expectNull(await callArgs(page, "awaitListenerWrites", []));
        const writerFacts = await factsOf(writer.id);
        const observerFacts = await factsOf(observer.id);
        assert.equal(writerFacts.writes, 1);
        assert.deepEqual(writerFacts.writeErrors, []);
        assert.deepEqual(
          writerFacts.deliveries.map((delivery) => idsOf(delivery.rows)),
          [[], ["first"], ["first", "second"]],
        );
        assert.deepEqual(
          observerFacts.deliveries.map((delivery) => idsOf(delivery.rows)),
          [[], ["first"], ["first", "second"]],
        );
        const events = expectSubscriptionEvents(
          await callArgs(page, "subscriptionEvents", []),
        );
        assert.deepEqual(
          events.map((event) => event.id),
          [writer.id, observer.id, writer.id, observer.id],
        );
        assert.deepEqual(events.map((event) => idsOf(event.rows)), [
          ["first"],
          ["first"],
          ["first", "second"],
          ["first", "second"],
        ]);
        assert.equal(events[0]?.completeAt, events[1]?.completeAt);
        assert.equal(events[2]?.completeAt, events[3]?.completeAt);
        assert.ok(events[2]!.completeAt! > events[0]!.completeAt!);
        expectNull(await call(page, "close", handle));
      });

      await check("close invalidates subscriptions before an in-flight commit completes", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "sub-close",
            collections: ["orders"],
          }),
        );
        const handle = created.handle;
        const subscription = expectSubscriptionCreated(
          await callArgs(page, "subscribe", [handle, { collection: "orders" }]),
        );
        expectNull(await callArgs(page, "armCompleteBlock", []));
        const started = expectStarted(
          await callArgs(page, "startBatch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o1", status: "open" },
              },
            ],
          ]),
        );
        let blocked = false;
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          if (expectBooleanValue(await callArgs(page, "isCompleteBlocked", []))) {
            blocked = true;
            break;
          }
          await delay(20);
        }
        assert.ok(blocked, "transaction complete was not blocked for close");
        expectNull(await call(page, "startClose", handle));
        expectNull(await callArgs(page, "releaseCompleteBlock", []));
        const committed = expectStrictBatch(
          await callArgs(page, "awaitBatch", [started.pending]),
        );
        assert.equal(committed.completeFired, true);
        expectNull(await call(page, "awaitClose", handle));
        const facts = expectSubscriptionFacts(
          await call(page, "subscriptionFacts", subscription.id),
        );
        assert.equal(facts.deliveries.length, 1);
      });

      await check("close during delivery skips later subscribers and queued notifications", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "sub-close-delivery",
            collections: ["orders"],
          }),
        );
        const handle = created.handle;
        const closing = expectSubscriptionCreated(
          await callArgs(page, "subscribe", [
            handle,
            { collection: "orders", closeOnDelivery: true },
          ]),
        );
        const later = expectSubscriptionCreated(
          await callArgs(page, "subscribe", [handle, { collection: "orders" }]),
        );
        expectNull(await callArgs(page, "clearSubscriptionEvents", []));
        expectNull(await callArgs(page, "armCompleteBlock", []));

        const first = expectStarted(
          await callArgs(page, "startBatch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "first", status: "open" },
              },
            ],
          ]),
        );
        let blocked = false;
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          if (expectBooleanValue(await callArgs(page, "isCompleteBlocked", []))) {
            blocked = true;
            break;
          }
          await delay(20);
        }
        assert.ok(blocked, "transaction complete was not blocked for delivery close");
        const second = expectStarted(
          await callArgs(page, "startBatch", [
            handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "second", status: "open" },
              },
            ],
          ]),
        );
        expectNull(await callArgs(page, "releaseCompleteBlock", []));
        assert.equal(
          expectBatch(await callArgs(page, "awaitBatch", [first.pending])).version,
          1,
        );
        assert.equal(
          expectBatch(await callArgs(page, "awaitBatch", [second.pending])).version,
          2,
        );
        expectNull(await call(page, "awaitClose", handle));

        const closingFacts = expectSubscriptionFacts(
          await call(page, "subscriptionFacts", closing.id),
        );
        const laterFacts = expectSubscriptionFacts(
          await call(page, "subscriptionFacts", later.id),
        );
        assert.equal(closingFacts.deliveries.length, 2, "closing listener missed the current commit");
        assert.deepEqual(idsOf(closingFacts.deliveries[1]!.rows), ["first"]);
        assert.equal(laterFacts.deliveries.length, 1, "later subscriber received after close");
        const events = expectSubscriptionEvents(
          await callArgs(page, "subscriptionEvents", []),
        );
        assert.equal(
          events.filter((event) => event.id === closing.id).length,
          1,
          "closing subscriber received after close",
        );
        assert.equal(
          events.filter((event) => event.id === later.id).length,
          0,
          "later subscriber was not skipped",
        );
      });

      await check("reopen delivers the persisted committed initial state", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "sub-reopen",
            collections: ["orders"],
          }),
        );
        expectStrictBatch(
          await callArgs(page, "batch", [
            created.handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o1", status: "open", amount: 1 },
              },
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o2", status: "open", amount: 2 },
              },
            ],
          ]),
        );
        const before = expectSubscriptionCreated(
          await callArgs(page, "subscribe", [
            created.handle,
            { collection: "orders", orderBy: "amount", direction: "asc" },
          ]),
        );
        assert.deepEqual(idsOf(before.initial), ["o1", "o2"]);
        expectNull(await call(page, "close", created.handle));
        const reopened = expectCreated(
          await call(page, "open", { name: "sub-reopen" }),
        );
        assert.equal(reopened.info.version, 1);
        const after = expectSubscriptionCreated(
          await callArgs(page, "subscribe", [
            reopened.handle,
            { collection: "orders", orderBy: "amount", direction: "asc" },
          ]),
        );
        assert.deepEqual(idsOf(after.initial), ["o1", "o2"]);
        expectNull(await call(page, "close", reopened.handle));
      });

      await check("commit-complete and notification latency are recorded", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "sub-latency",
            collections: ["orders"],
          }),
        );
        const handle = created.handle;
        const subscription = expectSubscriptionCreated(
          await callArgs(page, "subscribe", [handle, { collection: "orders" }]),
        );
        const startToComplete: number[] = [];
        const completeToResolveIncludingDelivery: number[] = [];
        const startToResolve: number[] = [];
        const completeToNotify: number[] = [];
        for (let index = 0; index < 8; index += 1) {
          expectStrictBatch(
            await callArgs(page, "batch", [
              handle,
              [
                {
                  kind: "insert",
                  collection: "orders",
                  record: { id: `l${index}`, status: "open", amount: index },
                },
              ],
            ]),
          );
          const latency = expectCommitLatency(
            await callArgs(page, "lastCommitLatency", []),
          );
          const facts = expectSubscriptionFacts(
            await call(page, "subscriptionFacts", subscription.id),
          );
          const delivery = facts.deliveries.at(-1);
          if (delivery === undefined) throw new Error("Missing subscription delivery");
          assert.ok(latency.completeAt >= latency.startedAt);
          assert.ok(latency.resolvedAt >= latency.completeAt);
          assert.ok(delivery.at >= latency.completeAt);
          assert.ok(delivery.at <= latency.resolvedAt);
          startToComplete.push(latency.completeAt - latency.startedAt);
          completeToResolveIncludingDelivery.push(
            latency.resolvedAt - latency.completeAt,
          );
          startToResolve.push(latency.resolvedAt - latency.startedAt);
          completeToNotify.push(delivery.at - latency.completeAt);
        }
        console.log(
          `offline: subscription latency raw startToComplete=${JSON.stringify(startToComplete)} completeToResolveIncludingDelivery=${JSON.stringify(completeToResolveIncludingDelivery)} startToResolve=${JSON.stringify(startToResolve)} completeToNotify=${JSON.stringify(completeToNotify)}`,
        );
        expectNull(await call(page, "close", handle));
      });

      await check("strict-commit latency baseline is report-only", async () => {
        const created = expectCreated(
          await call(page, "create", {
            name: "latency-baseline",
            collections: ["orders"],
          }),
        );
        const handle = created.handle;
        const startToResolve: number[] = [];
        for (let round = 0; round < 5; round += 1) {
          for (let index = 0; index < 50; index += 1) {
            expectStrictBatch(
              await callArgs(page, "batch", [
                handle,
                [
                  {
                    kind: "insert",
                    collection: "orders",
                    record: {
                      id: `lb${round}-${index}`,
                      status: "open",
                      amount: index,
                    },
                  },
                ],
              ]),
            );
            const latency = expectCommitLatency(
              await callArgs(page, "lastCommitLatency", []),
            );
            startToResolve.push(latency.resolvedAt - latency.startedAt);
          }
        }
        const sorted = [...startToResolve].sort((left, right) => left - right);
        // Nearest-rank percentiles; the sample count is fixed, so both ranks exist.
        const median = sorted[Math.ceil(0.5 * sorted.length) - 1]!;
        const p95 = sorted[Math.ceil(0.95 * sorted.length) - 1]!;
        console.log(
          `offline: strict-commit latency n=${sorted.length} median=${median.toFixed(2)}ms p95=${p95.toFixed(2)}ms`,
        );
        expectNull(await call(page, "close", handle));
      });

      await check("upgrade: opens, verifies, and migrates the real rc.1 v1 fixture", async () => {
        const name = "rc1-upgrade";
        await seedV1Fixture(page, name, v1Fixture);
        const opened = expectCreated(await call(page, "open", { name }));
        assert.equal(opened.info.formatVersion, 2);
        assert.equal(opened.info.version, 2);
        assert.equal(opened.info.dbId, v1Fixture.meta.dbId);
        assert.deepEqual(opened.info.collections, ["orders", "stock"]);

        const orders = expectArray(
          expectOk(
            await callArgs(page, "query", [
              opened.handle,
              { collection: "orders", orderBy: "amount", direction: "asc" },
            ]),
          ),
        );
        assert.deepEqual(idsOf(orders), ["o-2", "o-3", "o-1"]);
        const ordersById = new Map(
          v1Fixture.records
            .filter((record) => record.key[0] === "orders")
            .map((record) => [record.key[2], record.value]),
        );
        assert.deepEqual(
          orders,
          ["o-2", "o-3", "o-1"].map((id) => ordersById.get(id)),
        );
        const stock = expectArray(
          expectOk(
            await callArgs(page, "query", [opened.handle, { collection: "stock" }]),
          ),
        );
        assert.deepEqual(stock, v1Fixture.records
          .filter((record) => record.key[0] === "stock")
          .map((record) => record.value));

        const subscription = expectSubscriptionCreated(
          await callArgs(page, "subscribe", [
            opened.handle,
            { collection: "orders", orderBy: "amount", direction: "asc" },
          ]),
        );
        assert.deepEqual(idsOf(subscription.initial), ["o-2", "o-3", "o-1"]);
        expectNull(await call(page, "unsubscribe", subscription.id));

        const backup = parseBackup(
          expectOk(await call(page, "exportBackup", opened.handle)),
        );
        assert.equal(backup.formatVersion, 2);
        assert.equal(backup.database.formatVersion, 2);
        assert.equal(backup.database.version, 2);
        assert.equal(backup.database.dbId, v1Fixture.meta.dbId);
        assert.deepEqual(backup.database.sequences, { orders: 3, stock: 1 });
        assert.deepEqual(
          backup.records.map((record) => [record.collection, record.sequence, record.id, record.value]),
          v1Fixture.records.map((record) => [record.key[0], record.key[1], record.key[2], record.value]),
        );

        const loaded = parseLoadedRecords(
          expectOk(
            await call(page, "loadRecords", {
              name,
              collections: ["orders", "stock"],
              sequences: { orders: 3, stock: 1 },
              formatVersion: 2,
            }),
          ),
        );
        assert.deepEqual(
          loaded.map((record) => [record.collection, record.sequence, record.id, record.value]),
          v1Fixture.records.map((record) => [record.key[0], record.key[1], record.key[2], record.value]),
        );
        const firstKey = v1Fixture.records[0]!.key;
        const raw = expectOk(
          await call(page, "readRawRecord", {
            name,
            key: [firstKey[0], firstKey[1], firstKey[2]],
          }),
        );
        assert.ok(isRecord(raw), "v2 record is not an envelope");
        assert.deepEqual(raw.row, v1Fixture.records[0]!.value);
        assert.equal(typeof raw.checksum, "string");
        assert.match(String(raw.checksum), /^[0-9a-f]{64}$/);
        assert.equal(expectOk(await call(page, "recovery", name)), null);
        v2BackupForDowngrade = expectOk(await call(page, "exportBackup", opened.handle));
        expectNull(await call(page, "close", opened.handle));

        const reopened = expectCreated(await call(page, "open", { name }));
        assert.equal(reopened.info.formatVersion, 2);
        assert.equal(reopened.info.version, 2);
        assert.deepEqual(
          idsOf(
            expectArray(
              expectOk(
                await callArgs(page, "query", [
                  reopened.handle,
                  { collection: "orders", orderBy: "amount", direction: "asc" },
                ]),
              ),
            ),
          ),
          ["o-2", "o-3", "o-1"],
        );
        const reopenedSubscription = expectSubscriptionCreated(
          await callArgs(page, "subscribe", [
            reopened.handle,
            { collection: "orders" },
          ]),
        );
        assert.deepEqual(
          idsOf(reopenedSubscription.initial),
          ["o-1", "o-2", "o-3"],
        );
        expectNull(await call(page, "unsubscribe", reopenedSubscription.id));
        expectNull(await call(page, "close", reopened.handle));
      });

      await check("upgrade: restores the rc.1 v1 backup as a verified v2 database", async () => {
        const restored = expectCreated(
          await call(page, "restore", {
            backup: v1BackupFixture,
            name: "rc1-backup-restored",
          }),
        );
        assert.equal(restored.info.formatVersion, 2);
        assert.equal(restored.info.version, 2);
        assert.equal(restored.info.dbId, v1Fixture.meta.dbId);
        const loaded = parseLoadedRecords(
          expectOk(
            await call(page, "loadRecords", {
              name: "rc1-backup-restored",
              collections: ["orders", "stock"],
              sequences: { orders: 3, stock: 1 },
              formatVersion: 2,
            }),
          ),
        );
        assert.deepEqual(
          loaded.map((record) => [record.collection, record.sequence, record.id, record.value]),
          v1Fixture.records.map((record) => [record.key[0], record.key[1], record.key[2], record.value]),
        );
        const backup = parseBackup(
          expectOk(await call(page, "exportBackup", restored.handle)),
        );
        assert.equal(backup.formatVersion, 2);
        assert.deepEqual(backup.database.sequences, { orders: 3, stock: 1 });
        assert.equal(backup.database.version, 2);
        expectNull(await call(page, "close", restored.handle));
      });

      await check("upgrade: real v1 client refuses v2 formats without overwriting", async () => {
        const v2Name = "rc1-v2-create";
        const created = expectCreated(
          await call(page, "create", {
            name: v2Name,
            collections: ["orders", "stock"],
          }),
        );
        expectStrictBatch(
          await callArgs(page, "batch", [
            created.handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "v2-order", status: "open", amount: 1 },
              },
              {
                kind: "insert",
                collection: "stock",
                record: { id: "v2-stock", quantity: 9 },
              },
            ],
          ]),
        );
        expectNull(await call(page, "close", created.handle));

        const oldPage = await openPage(activeContext, server.url);
        try {
          await oldPage.addScriptTag({ url: `${new URL("v1-client.js", server.url).href}` });
          await oldPage.waitForFunction(() => Reflect.get(window, "KoidbV1") !== undefined);
          const oldResult = await oldPage.evaluate(async (databaseName) => {
            const api = Reflect.get(window, "KoidbV1") as {
              openOfflineDb(options: { name: string }): Promise<unknown>;
            };
            try {
              await api.openOfflineDb({ name: databaseName });
              return { opened: true, name: "", code: "", message: "" };
            } catch (error) {
              const value = error as { name?: unknown; code?: unknown; message?: unknown };
              return {
                opened: false,
                name: typeof value.name === "string" ? value.name : "",
                code: typeof value.code === "string" ? value.code : "",
                message: typeof value.message === "string" ? value.message : "",
              };
            }
          }, v2Name);
          assert.equal(oldResult.opened, false);
          assert.equal(oldResult.code, "format_too_new");
          assert.equal(oldResult.name, "OfflineFormatTooNewError");

          assert.ok(v2BackupForDowngrade !== undefined, "v2 backup was not captured");
          const oldBackupResult = await oldPage.evaluate(async (backup) => {
            const api = Reflect.get(window, "KoidbV1") as {
              restoreBackup(
                input: unknown,
                options: { name: string },
              ): Promise<unknown>;
            };
            try {
              await api.restoreBackup(backup, { name: "old-client-v2-backup" });
              return { restored: true, name: "", code: "" };
            } catch (error) {
              const value = error as { name?: unknown; code?: unknown };
              return {
                restored: false,
                name: typeof value.name === "string" ? value.name : "",
                code: typeof value.code === "string" ? value.code : "",
              };
            }
          }, v2BackupForDowngrade);
          assert.equal(oldBackupResult.restored, false);
          assert.equal(oldBackupResult.code, "format_too_new");
          assert.equal(oldBackupResult.name, "OfflineFormatTooNewError");
        } finally {
          await oldPage.close().catch(() => {});
        }

        const reopened = expectCreated(await call(page, "open", { name: v2Name }));
        assert.equal(reopened.info.formatVersion, 2);
        assert.equal(reopened.info.version, 1);
        assert.deepEqual(
          expectOk(await callArgs(page, "read", [reopened.handle, "orders", "v2-order"])),
          { id: "v2-order", status: "open", amount: 1 },
        );
        expectNull(await call(page, "close", reopened.handle));

        const oldPage2 = await openPage(activeContext, server.url);
        try {
          await oldPage2.addScriptTag({ url: `${new URL("v1-client.js", server.url).href}` });
          await oldPage2.waitForFunction(() => Reflect.get(window, "KoidbV1") !== undefined);
          const oldResult = await oldPage2.evaluate(async (databaseName) => {
            const api = Reflect.get(window, "KoidbV1") as {
              openOfflineDb(options: { name: string }): Promise<unknown>;
            };
            try {
              await api.openOfflineDb({ name: databaseName });
              return { opened: true, name: "", code: "" };
            } catch (error) {
              const value = error as { name?: unknown; code?: unknown };
              return {
                opened: false,
                name: typeof value.name === "string" ? value.name : "",
                code: typeof value.code === "string" ? value.code : "",
              };
            }
          }, "rc1-upgrade");
          assert.equal(oldResult.opened, false);
          assert.equal(oldResult.code, "format_too_new");
          assert.equal(oldResult.name, "OfflineFormatTooNewError");
        } finally {
          await oldPage2.close().catch(() => {});
        }
      });

      await check("upgrade: recovery-open failure keeps v1 and retries cleanly", async () => {
        const name = "rc1-before-copy";
        await seedV1Fixture(page, name, v1Fixture);
        expectNull(await callArgs(page, "setRecoveryFailure", ["open"]));
        expectError(
          await call(page, "open", { name }),
          "quota",
          "OfflineQuotaError",
        );
        await assertV1FixtureState(page, name);
        assert.equal(expectOk(await call(page, "recovery", name)), null);
        expectNull(await callArgs(page, "setRecoveryFailure", ["none"]));
        const migrated = expectCreated(await call(page, "open", { name }));
        assert.equal(migrated.info.formatVersion, 2);
        assert.equal(migrated.info.version, 2);
        assert.equal(expectOk(await call(page, "recovery", name)), null);
        expectNull(await call(page, "close", migrated.handle));
      });

      await check("upgrade: recovery-write failure keeps v1 and retries cleanly", async () => {
        const name = "rc1-during-copy";
        await seedV1Fixture(page, name, v1Fixture);
        expectNull(await callArgs(page, "setRecoveryFailure", ["write"]));
        expectError(
          await call(page, "open", { name }),
          "quota",
          "OfflineQuotaError",
        );
        await assertV1FixtureState(page, name);
        assert.equal(expectOk(await call(page, "recovery", name)), null);
        expectNull(await callArgs(page, "setRecoveryFailure", ["none"]));
        const migrated = expectCreated(await call(page, "open", { name }));
        assert.equal(migrated.info.formatVersion, 2);
        assert.equal(expectOk(await call(page, "recovery", name)), null);
        expectNull(await call(page, "close", migrated.handle));
      });

      await check("upgrade: quota before meta write leaves a restorable copy", async () => {
        const name = "rc1-quota";
        await seedV1Fixture(page, name, v1Fixture);
        expectNull(await callArgs(page, "installCommitFailureInjection", []));
        expectNull(await callArgs(page, "setCommitFailureMode", ["quota"]));
        expectError(
          await call(page, "open", { name }),
          "quota",
          "OfflineQuotaError",
        );
        expectNull(await callArgs(page, "setCommitFailureMode", ["none"]));
        expectNull(await callArgs(page, "removeCommitFailureInjection", []));
        await assertV1FixtureState(page, name);
        await recoverFixtureAndCompare(page, name);
        const migrated = expectCreated(await call(page, "open", { name }));
        assert.equal(migrated.info.formatVersion, 2);
        assert.equal(expectOk(await call(page, "recovery", name)), null);
        expectNull(await call(page, "close", migrated.handle));
      });

      await check("upgrade: abort after meta write keeps a restorable copy", async () => {
        const name = "rc1-after-meta";
        await seedV1Fixture(page, name, v1Fixture);
        expectNull(await callArgs(page, "installCommitFailureInjection", []));
        expectNull(
          await callArgs(page, "setCommitFailureMode", ["abort-after-meta"]),
        );
        expectError(
          await call(page, "open", { name }),
          "corruption",
          "OfflineCorruptionError",
        );
        expectNull(await callArgs(page, "setCommitFailureMode", ["none"]));
        expectNull(await callArgs(page, "removeCommitFailureInjection", []));
        await assertV1FixtureState(page, name);
        await recoverFixtureAndCompare(page, name);
        const migrated = expectCreated(await call(page, "open", { name }));
        assert.equal(migrated.info.formatVersion, 2);
        expectNull(await call(page, "close", migrated.handle));
      });

      await check("upgrade: cleanup failure leaves v2 committed and recovery removable", async () => {
        const name = "rc1-before-cleanup";
        await seedV1Fixture(page, name, v1Fixture);
        expectNull(await callArgs(page, "setRecoveryFailure", ["cleanup"]));
        const migrated = expectCreated(await call(page, "open", { name }));
        assert.equal(migrated.info.formatVersion, 2);
        assert.equal(migrated.info.version, 2);
        const recovery = expectOk(await call(page, "recovery", name));
        assert.ok(isRecord(recovery), "cleanup failure discarded the recovery copy");
        expectNull(await call(page, "close", migrated.handle));
        expectNull(await callArgs(page, "setRecoveryFailure", ["none"]));
        const reopened = expectCreated(await call(page, "open", { name }));
        assert.equal(reopened.info.formatVersion, 2);
        assert.equal(expectOk(await call(page, "recovery", name)), null);
        expectNull(await call(page, "close", reopened.handle));
      });

      await check("upgrade: page interruption before meta write retains recovery", async () => {
        const name = "rc1-interrupt-before-meta";
        await seedV1Fixture(page, name, v1Fixture);
        const migrationPage = await openPage(activeContext, server.url);
        try {
          expectNull(
            await callArgs(migrationPage, "installFaultBoundary", [
              "before-meta-put",
              30_000,
            ]),
          );
          const boundary = waitForConsole(
            migrationPage,
            "__swiftletdb_fault_boundary__:before-meta-put",
          );
          const pending = call(migrationPage, "open", { name });
          await Promise.race([
            boundary,
            delay(5_000).then(() => {
              throw new Error("migration did not reach the meta boundary");
            }),
          ]);
          await migrationPage.close();
          await pending.catch(() => {});
        } finally {
          await migrationPage.close().catch(() => {});
        }
        await assertV1FixtureState(page, name);
        await recoverFixtureAndCompare(page, name);
        const migrated = expectCreated(await call(page, "open", { name }));
        assert.equal(migrated.info.formatVersion, 2);
        assert.equal(migrated.info.version, 2);
        expectNull(await call(page, "close", migrated.handle));
      });

      await check("upgrade: real page interruptions at copy and cleanup boundaries", async () => {
        const cases: Array<{
          readonly name: string;
          readonly expected: "v1" | "v2";
          readonly signal: string;
          readonly arm: (target: Page) => Promise<void>;
        }> = [
          {
            name: "rc1-int-before-copy",
            expected: "v1",
            signal: "__swiftletdb_recovery_block__:before-copy",
            arm: async (target) => {
              await callArgs(target, "setRecoveryFailure", ["open-block"]);
            },
          },
          {
            name: "rc1-int-during-copy",
            expected: "v1",
            signal: "__swiftletdb_recovery_block__:during-copy",
            arm: async (target) => {
              await callArgs(target, "setRecoveryFailure", ["write-block"]);
            },
          },
          {
            name: "rc1-int-after-meta",
            expected: "v1",
            signal: "__swiftletdb_fault_boundary__:after-meta-put",
            arm: async (target) => {
              await callArgs(target, "installFaultBoundary", [
                "after-meta-put",
                30_000,
              ]);
            },
          },
          {
            name: "rc1-int-before-cleanup",
            expected: "v2",
            signal: "__swiftletdb_recovery_block__:before-cleanup",
            arm: async (target) => {
              await callArgs(target, "setRecoveryFailure", ["cleanup-block"]);
            },
          },
        ];
        for (const boundary of cases) {
          await seedV1Fixture(page, boundary.name, v1Fixture);
          const migrationPage = await openPage(activeContext, server.url);
          try {
            await boundary.arm(migrationPage);
            const signal = waitForConsole(migrationPage, boundary.signal);
            const pending = call(migrationPage, "open", { name: boundary.name });
            await Promise.race([
              signal,
              delay(5_000).then(() => {
                throw new Error(`migration did not reach ${boundary.signal}`);
              }),
            ]);
            await migrationPage.close();
            await pending.catch(() => {});
          } finally {
            await migrationPage.close().catch(() => {});
          }

          if (boundary.expected === "v1") {
            await assertV1FixtureState(page, boundary.name);
            if (boundary.name === "rc1-int-after-meta") {
              await recoverFixtureAndCompare(page, boundary.name);
            } else {
              assert.equal(
                expectOk(await call(page, "recovery", boundary.name)),
                null,
              );
            }
            const migrated = expectCreated(
              await call(page, "open", { name: boundary.name }),
            );
            assert.equal(migrated.info.formatVersion, 2);
            assert.equal(migrated.info.version, 2);
            expectNull(await call(page, "close", migrated.handle));
          } else {
            assert.ok(
              isRecord(expectOk(await call(page, "recovery", boundary.name))),
              "cleanup interruption lost the recovery copy",
            );
            const migrated = expectCreated(
              await call(page, "open", { name: boundary.name }),
            );
            assert.equal(migrated.info.formatVersion, 2);
            assert.equal(migrated.info.version, 2);
            assert.equal(expectOk(await call(page, "recovery", boundary.name)), null);
            const loaded = parseLoadedRecords(
              expectOk(
                await call(page, "loadRecords", {
                  name: boundary.name,
                  collections: ["orders", "stock"],
                  sequences: { orders: 3, stock: 1 },
                  formatVersion: 2,
                }),
              ),
            );
            assert.deepEqual(actualFixtureRecords(loaded), expectedFixtureRecords());
            expectNull(await call(page, "close", migrated.handle));
          }
        }
      });

      await check("upgrade: recovery namespace cannot delete a user database", async () => {
        const user = expectCreated(
          await call(page, "create", {
            name: "recovery:orders",
            collections: ["orders"],
          }),
        );
        expectStrictBatch(
          await callArgs(page, "batch", [
            user.handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "user-row", status: "keep" },
              },
            ],
          ]),
        );
        expectNull(await call(page, "close", user.handle));

        await seedV1Fixture(page, "orders", v1Fixture);
        expectNull(await call(page, "clearRecovery", "orders"));
        const migrated = expectCreated(await call(page, "open", { name: "orders" }));
        assert.equal(migrated.info.formatVersion, 2);
        assert.equal(expectOk(await call(page, "recovery", "orders")), null);
        expectNull(await call(page, "close", migrated.handle));

        const userAgain = expectCreated(
          await call(page, "open", { name: "recovery:orders" }),
        );
        assert.equal(userAgain.info.version, 1);
        assert.deepEqual(
          expectOk(await callArgs(page, "read", [userAgain.handle, "orders", "user-row"])),
          { id: "user-row", status: "keep" },
        );
        expectNull(await call(page, "close", userAgain.handle));
      });

      await check("upgrade: missing Web Crypto reports capability, not corruption", async () => {
        const v2 = expectCreated(
          await call(page, "create", {
            name: "no-crypto-v2",
            collections: ["orders"],
          }),
        );
        expectStrictBatch(
          await callArgs(page, "batch", [
            v2.handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "v2", status: "open" },
              },
            ],
          ]),
        );
        expectNull(await call(page, "close", v2.handle));
        await seedV1Fixture(page, "no-crypto-v1", v1Fixture);

        const noCrypto = await openPage(
          activeContext,
          server.url,
          `(() => {
            try {
              Object.defineProperty(Crypto.prototype, "subtle", {
                get: () => undefined,
                configurable: true,
              });
            } catch {
              Object.defineProperty(crypto, "subtle", {
                value: undefined,
                configurable: true,
              });
            }
          })();`,
        );
        try {
          const support = parseSupport(await call(noCrypto, "probe"));
          assert.equal(support.checksum, false);
          expectError(
            await call(noCrypto, "create", {
              name: "no-crypto-create",
              collections: ["orders"],
            }),
            "capability",
            "OfflineCapabilityError",
          );
          expectError(
            await call(noCrypto, "open", { name: "no-crypto-v2" }),
            "capability",
            "OfflineCapabilityError",
          );
          expectError(
            await call(noCrypto, "open", { name: "no-crypto-v1" }),
            "capability",
            "OfflineCapabilityError",
          );
          expectError(
            await call(noCrypto, "restore", {
              backup: v1BackupFixture,
              name: "no-crypto-restore",
            }),
            "capability",
            "OfflineCapabilityError",
          );
        } finally {
          await noCrypto.close().catch(() => {});
        }
        await assertV1FixtureState(page, "no-crypto-v1");
        const v2Again = expectCreated(await call(page, "open", { name: "no-crypto-v2" }));
        assert.equal(v2Again.info.version, 1);
        assert.deepEqual(
          expectOk(await callArgs(page, "read", [v2Again.handle, "orders", "v2"])),
          { id: "v2", status: "open" },
        );
        expectNull(await call(page, "close", v2Again.handle));
      });

      await check("browser SIGKILL preserves acknowledged batches and never exposes partial writes", async () => {
        const owner = await openPage(activeContext, server.url);
        const created = expectCreated(
          await call(owner, "create", {
            name: "kill-recovery",
            collections: ["orders", "stock"],
          }),
        );
        const contender = await openPage(activeContext, server.url);
        expectError(
          await call(contender, "open", { name: "kill-recovery" }),
          "busy",
          "OfflineBusyError",
        );

        const acknowledged = expectBatch(
          await callArgs(owner, "batch", [
            created.handle,
            [
              {
                kind: "insert",
                collection: "orders",
                record: { id: "o1", status: "open", amount: 1 },
              },
              {
                kind: "insert",
                collection: "stock",
                record: { id: "s1", quantity: 100 },
              },
            ],
          ]),
        );
        assert.equal(acknowledged.version, 1);

        killBrowserForProfile(profile);
        await Promise.race([
          activeContext.close().catch(() => {}),
          delay(5_000),
        ]);
        context = undefined;
        await delay(500);
        const recoveredContext = await launchWithRetry(profile, options.channel);
        context = recoveredContext;
        const recoveredPage = await openPage(recoveredContext, server.url);
        const reopened = expectCreated(
          await call(recoveredPage, "open", { name: "kill-recovery" }),
        );
        assert.equal(reopened.info.dbId, created.info.dbId);
        assert.equal(reopened.info.version, 1);
        assert.deepEqual(
          expectOk(await callArgs(recoveredPage, "read", [reopened.handle, "orders", "o1"])),
          { id: "o1", status: "open", amount: 1 },
        );
        assert.deepEqual(
          expectOk(await callArgs(recoveredPage, "read", [reopened.handle, "stock", "s1"])),
          { id: "s1", quantity: 100 },
        );
        const recoveredMeta = expectMeta(
          await call(recoveredPage, "readMeta", "kill-recovery"),
        );
        assert.equal(recoveredMeta.version, 1);
        assert.deepEqual(recoveredMeta.sequences, { orders: 1, stock: 1 });
        const recoveredOrders = expectSubscriptionCreated(
          await callArgs(recoveredPage, "subscribe", [
            reopened.handle,
            { collection: "orders", orderBy: "amount", direction: "asc" },
          ]),
        );
        assert.deepEqual(idsOf(recoveredOrders.initial), ["o1"]);
        const recoveredStock = expectSubscriptionCreated(
          await callArgs(recoveredPage, "subscribe", [
            reopened.handle,
            { collection: "stock" },
          ]),
        );
        assert.deepEqual(idsOf(recoveredStock.initial), ["s1"]);

        const blockedStart = callArgs(recoveredPage, "startBatchBlocking", [
          reopened.handle,
          [
            {
              kind: "insert",
              collection: "orders",
              record: { id: "o2", status: "open", amount: 2 },
            },
            {
              kind: "insert",
              collection: "stock",
              record: { id: "s2", quantity: 200 },
            },
          ],
        ]);
        await delay(100);
        killBrowserForProfile(profile);
        await blockedStart.catch(() => {});
        await Promise.race([
          recoveredContext.close().catch(() => {}),
          delay(5_000),
        ]);
        context = undefined;
        await delay(500);
        const finalContext = await launchWithRetry(profile, options.channel);
        context = finalContext;
        const finalPage = await openPage(finalContext, server.url);
        const finalDb = expectCreated(
          await call(finalPage, "open", { name: "kill-recovery" }),
        );
        const order2 = expectOk(
          await callArgs(finalPage, "read", [finalDb.handle, "orders", "o2"]),
        );
        const stock2 = expectOk(
          await callArgs(finalPage, "read", [finalDb.handle, "stock", "s2"]),
        );
        const present = order2 !== undefined && stock2 !== undefined;
        const absent = order2 === undefined && stock2 === undefined;
        assert.equal(present, false, "blocked batch committed before the kill");
        assert.ok(absent, "killed batch left a partial write");
        console.log("offline: killed-batch outcome=absent (blocked before commit)");
        assert.equal(finalDb.info.version, 1);
        const finalMeta = expectMeta(
          await call(finalPage, "readMeta", "kill-recovery"),
        );
        assert.equal(finalMeta.version, 1);
        assert.deepEqual(finalMeta.sequences, { orders: 1, stock: 1 });

        expectNull(
          await callArgs(finalPage, "installMidTransactionBlock", []),
        );
        let midBlocked = false;
        const midSignal = new Promise<void>((resolve) => {
          const listener = (message: ConsoleMessage): void => {
            if (message.text() === "__swiftletdb_mid_transaction_blocked__") {
              midBlocked = true;
              finalPage.off("console", listener);
              resolve();
            }
          };
          finalPage.on("console", listener);
        });
        const midStart = callArgs(finalPage, "startBatch", [
          finalDb.handle,
          [
            {
              kind: "insert",
              collection: "orders",
              record: { id: "o2", status: "open", amount: 2 },
            },
            {
              kind: "insert",
              collection: "stock",
              record: { id: "s2", quantity: 200 },
            },
          ],
        ]);
        await Promise.race([midSignal, delay(3_000)]);
        assert.ok(midBlocked, "transaction did not block after a record put");
        killBrowserForProfile(profile);
        await midStart.catch(() => {});
        await Promise.race([
          finalContext.close().catch(() => {}),
          delay(5_000),
        ]);
        context = undefined;
        await delay(500);
        const midContext = await launchWithRetry(profile, options.channel);
        context = midContext;
        const midPage = await openPage(midContext, server.url);
        const midDb = expectCreated(
          await call(midPage, "open", { name: "kill-recovery" }),
        );
        assert.equal(midDb.info.version, 1);
        assert.equal(
          expectOk(await callArgs(midPage, "read", [midDb.handle, "orders", "o2"])),
          undefined,
        );
        assert.equal(
          expectOk(await callArgs(midPage, "read", [midDb.handle, "stock", "s2"])),
          undefined,
        );
        const midMeta = expectMeta(
          await call(midPage, "readMeta", "kill-recovery"),
        );
        assert.equal(midMeta.version, 1);
        assert.deepEqual(midMeta.sequences, { orders: 1, stock: 1 });
        const midOrders = expectSubscriptionCreated(
          await callArgs(midPage, "subscribe", [
            midDb.handle,
            { collection: "orders", orderBy: "amount", direction: "asc" },
          ]),
        );
        assert.deepEqual(idsOf(midOrders.initial), ["o1"]);
        const midStock = expectSubscriptionCreated(
          await callArgs(midPage, "subscribe", [
            midDb.handle,
            { collection: "stock" },
          ]),
        );
        assert.deepEqual(idsOf(midStock.initial), ["s1"]);
        console.log(
          "offline: mid-transaction-kill outcome=absent (blocked after record put)",
        );
        expectNull(await call(midPage, "close", midDb.handle));
        await midContext.close();
        context = undefined;
      });

      // The fault suite owns the browser process for each seed, so release the
      // suite's shared context before it starts. Upgrade-only runs must not
      // touch fault traces, manifests, or seeds.
      if (!upgradeOnly) {
        if (context !== undefined) {
          await context.close().catch(() => {});
          context = undefined;
        }
        await runFaultSuite({
          profile,
          url: server.url,
          channel: options.channel,
          label: options.label,
        });
      }

      if (pageErrors.length > 0) {
        failures.push(`page errors:\n${pageErrors.join("\n")}`);
      }
      if (failures.length > 0) {
        throw new Error(`offline checks failed:\n${failures.join("\n")}`);
      }
      console.log(`offline: ${checks} checks passed in ${options.label} ${browser}`);
    } finally {
      await server.close();
    }
  } finally {
    await context?.close().catch(() => {});
    await rm(output, { recursive: true, force: true });
    await rm(profile, { recursive: true, force: true });
  }
}

await main();
