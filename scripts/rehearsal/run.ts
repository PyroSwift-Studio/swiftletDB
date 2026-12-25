import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { arch, cpus, platform, release, tmpdir, totalmem, version as osVersion } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { type BrowserContext, type Page } from "playwright";
import { isRecord } from "../support/is-record.js";
import {
  browserProduct,
  killBrowserForProfile,
  launchContext,
  launchSeededProfile,
  launchWithRetry,
  seedProfile,
  type PersistentChannel,
} from "../support/persistent-profile.js";
import { startStaticServer, type StaticServer } from "../support/static-server.js";

const root = fileURLToPath(new URL("../..", import.meta.url));

type StepStatus = "passed" | "failed" | "pending";
type Row = Record<string, string | number | boolean | null>;

interface ErrorFact {
  readonly name: string;
  readonly code: string;
  readonly message: string;
}

interface Snapshot {
  readonly ready: boolean;
  readonly support: {
    readonly indexedDB: boolean;
    readonly locks: boolean;
    readonly persistApi: boolean;
    readonly persisted: boolean | null;
    readonly strictDurability: boolean;
    readonly checksum: boolean;
  } | null;
  readonly persisted: boolean | null;
  readonly online: boolean;
  readonly connection: {
    readonly state: string;
    readonly name: string;
    readonly error: ErrorFact | null;
  };
  readonly db:
    | null
    | {
        readonly name: string;
        readonly dbId: string;
        readonly formatVersion: number;
        readonly version: number;
        readonly collections: string[];
        readonly error?: ErrorFact;
      };
  readonly secondaryCollection: string | null;
  readonly pending: unknown[];
  readonly saving: boolean;
  readonly lastSave:
    | null
    | {
        readonly state: string;
        readonly version: number | null;
        readonly startedAt: string;
        readonly promiseResolvedAt: string | null;
        readonly savedShownAt: string | null;
        readonly error: ErrorFact | null;
        readonly edits: unknown[];
      };
  readonly lastExport:
    | null
    | {
        readonly version: number;
        readonly exportedAt: string;
        readonly bytes: number;
        readonly checksum: string;
        readonly records: number;
        readonly at: string;
      };
  readonly lastRestore:
    | null
    | {
        readonly name: string;
        readonly dbId: string;
        readonly version: number;
        readonly at: string;
      };
  readonly acknowledged: Array<{
    readonly version: number;
    readonly promiseResolvedAt: string;
    readonly savedShownAt: string;
    readonly edits: unknown[];
  }>;
  readonly subscription: {
    readonly orders: {
      readonly deliveries: number;
      readonly lastVersion: number | null;
      readonly rows: Row[];
      readonly error: ErrorFact | null;
    };
    readonly inventory: {
      readonly deliveries: number;
      readonly lastVersion: number | null;
      readonly rows: Row[];
      readonly error: ErrorFact | null;
    };
  };
}

interface StepResult {
  readonly id: string;
  readonly title: string;
  readonly status: StepStatus;
  readonly startedAt: string;
  readonly durationMs: number;
  readonly facts?: unknown;
  readonly error?: string;
  readonly pendingReason?: string;
}

interface Acknowledgement {
  readonly label: string;
  readonly at: string;
  readonly dbId: string;
  readonly version: number;
  readonly orders: Row[];
  readonly inventory: Row[];
  readonly subscription: { readonly orders: number; readonly inventory: number };
}

interface PackFacts {
  readonly name: string;
  readonly version: string;
  readonly filename: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly bundleInputs: string[];
}

interface BackupFacts {
  readonly file: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly formatVersion: number;
  readonly version: number;
  readonly dbId: string;
  readonly records: number;
  readonly exportedAt: string;
}

interface Options {
  readonly channel: PersistentChannel;
  readonly out: string;
  readonly keepProfiles: boolean;
}

function optionValue(args: readonly string[], index: number, name: string): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith("--")) {
    throw new Error(`${name} requires a value`);
  }
  return value;
}

function parseChannel(value: string): PersistentChannel {
  if (value === "chromium" || value === "chrome") return value;
  throw new Error(`Unknown channel "${value}"; expected chromium or chrome`);
}

function parseOptions(args: readonly string[]): Options {
  let channel: PersistentChannel = "chrome";
  let out: string | undefined;
  let keepProfiles = false;

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === "--channel") {
      channel = parseChannel(optionValue(args, index, "--channel"));
      index += 1;
    } else if (argument.startsWith("--channel=")) {
      channel = parseChannel(argument.slice("--channel=".length));
    } else if (argument === "--out") {
      out = optionValue(args, index, "--out");
      index += 1;
    } else if (argument.startsWith("--out=")) {
      out = argument.slice("--out=".length);
    } else if (argument === "--keep-profiles") {
      keepProfiles = true;
    } else {
      throw new Error(`Unknown rehearsal option "${argument}"`);
    }
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return {
    channel,
    out: resolve(out ?? join(root, "test-results/rehearsal", stamp)),
    keepProfiles,
  };
}

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function nowIso(): string {
  return new Date().toISOString();
}

function expectSnapshot(value: unknown): Snapshot {
  if (!isRecord(value)) throw new Error("Rehearsal snapshot is not an object");
  if (value.ready !== true) throw new Error("Rehearsal app did not report ready");
  if (!isRecord(value.connection)) throw new Error("Rehearsal snapshot has no connection");
  if (!isRecord(value.subscription)) throw new Error("Rehearsal snapshot has no subscription");
  for (const name of ["orders", "inventory"] as const) {
    const entry = value.subscription[name];
    if (!isRecord(entry) || !Array.isArray(entry.rows)) {
      throw new Error(`Rehearsal snapshot has no ${name} subscription rows`);
    }
  }
  if (value.db !== null && !isRecord(value.db)) {
    throw new Error("Rehearsal snapshot has a malformed database");
  }
  if (!Array.isArray(value.acknowledged)) {
    throw new Error("Rehearsal snapshot has no acknowledged log");
  }
  return value as unknown as Snapshot;
}

async function snapshot(page: Page): Promise<Snapshot> {
  const value: unknown = await page.evaluate(() => {
    const api = Reflect.get(window, "__rehearsal") as
      | { snapshot: () => Promise<unknown> }
      | undefined;
    if (api === undefined) throw new Error("Rehearsal app is not installed");
    return api.snapshot();
  });
  return expectSnapshot(value);
}

async function openApp(context: BrowserContext, url: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(url, { waitUntil: "load" });
  await page.waitForFunction(
    () => {
      const api = Reflect.get(window, "__rehearsal") as { ready?: boolean } | undefined;
      return api !== undefined && api.ready === true;
    },
    undefined,
    { timeout: 20_000 },
  );
  return page;
}

async function waitForState(
  page: Page,
  selector: string,
  state: string,
  timeout = 15_000,
): Promise<void> {
  await page.waitForSelector(`${selector}[data-state="${state}"]`, { timeout });
}

async function textOf(page: Page, selector: string): Promise<string> {
  return (await page.locator(selector).textContent()) ?? "";
}

async function fill(page: Page, selector: string, value: string): Promise<void> {
  await page.locator(selector).fill(value);
}

async function click(page: Page, selector: string): Promise<void> {
  await page.locator(selector).click();
}

function orderKey(record: Row): string {
  return String(record.id);
}

function sortOrders(rows: readonly Row[]): Row[] {
  return [...rows].sort((left, right) => {
    const leftAmount = Number(left.amount);
    const rightAmount = Number(right.amount);
    if (leftAmount !== rightAmount) return rightAmount - leftAmount;
    const leftId = orderKey(left);
    const rightId = orderKey(right);
    return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
  });
}

function sortInventory(rows: readonly Row[]): Row[] {
  return [...rows].sort((left, right) => {
    const leftId = String(left.id);
    const rightId = String(right.id);
    return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
  });
}

function normalizeOrders(rows: readonly Row[]): Row[] {
  return sortOrders(rows).map((row) => ({
    id: row.id,
    status: row.status,
    amount: row.amount,
    note: row.note,
  }));
}

function normalizeInventory(rows: readonly Row[]): Row[] {
  return sortInventory(rows).map((row) => ({
    id: row.id,
    quantity: row.quantity,
  }));
}

async function readDomOrders(page: Page): Promise<Row[]> {
  const rows = await page.$$eval("#orders-body tr", (elements) =>
    elements.map((element) => {
      const cells = Array.from(element.querySelectorAll("td")).map(
        (cell) => cell.textContent ?? "",
      );
      return {
        id: cells[0] ?? "",
        status: cells[1] ?? "",
        amount: Number(cells[2]),
        note: cells[3] ?? "",
      };
    }),
  );
  return rows;
}

async function readDomInventory(page: Page): Promise<Row[]> {
  const rows = await page.$$eval("#inventory-body tr", (elements) =>
    elements.map((element) => {
      const cells = Array.from(element.querySelectorAll("td")).map(
        (cell) => cell.textContent ?? "",
      );
      return { id: cells[0] ?? "", quantity: Number(cells[1]) };
    }),
  );
  return rows;
}

async function verifyRenderedState(page: Page, snap: Snapshot): Promise<void> {
  if (snap.db === null) throw new Error("verifyRenderedState requires an open database");
  const domOrders = await readDomOrders(page);
  const expectedOrders = normalizeOrders(snap.subscription.orders.rows).map((row) => ({
    ...row,
    note: row.note === null ? "" : String(row.note),
  }));
  assert.deepEqual(domOrders, expectedOrders, "orders table does not match the subscription");

  const domInventory = await readDomInventory(page);
  const expectedInventory = normalizeInventory(snap.subscription.inventory.rows);
  assert.deepEqual(
    domInventory,
    expectedInventory.map((row) => ({ id: String(row.id), quantity: Number(row.quantity) })),
    "inventory table does not match the subscription",
  );

}

async function stageOrder(
  page: Page,
  order: { readonly id: string; readonly status: string; readonly amount: number; readonly note: string | null },
): Promise<void> {
  await fill(page, "#order-id", order.id);
  await page.locator("#order-status").selectOption(order.status);
  await fill(page, "#order-amount", String(order.amount));
  await fill(page, "#order-note", order.note ?? "");
  await click(page, "#stage-order");
}

async function stageInventory(
  page: Page,
  item: { readonly id: string; readonly quantity: number },
): Promise<void> {
  await fill(page, "#inventory-id", item.id);
  await fill(page, "#inventory-quantity", String(item.quantity));
  await click(page, "#stage-inventory");
}

async function saveAndVerify(
  page: Page,
  expectedVersion: number,
  expectedOrders: readonly Row[],
  expectedInventory: readonly Row[],
): Promise<Snapshot> {
  await click(page, "#save");
  await waitForState(page, "#save-status", "saved");
  const status = await textOf(page, "#save-status");
  assert.equal(status, `Saved at version ${expectedVersion}.`, "save status text");
  const snap = await snapshot(page);
  assert.equal(snap.lastSave?.state, "saved");
  assert.equal(snap.lastSave?.version, expectedVersion);
  assert.ok(snap.lastSave?.promiseResolvedAt !== null);
  assert.ok(snap.lastSave?.savedShownAt !== null);
  assert.ok(
    Date.parse(snap.lastSave.savedShownAt) >= Date.parse(snap.lastSave.promiseResolvedAt),
    "the saved label was shown before the batch promise resolved",
  );
  assert.equal(snap.db?.version, expectedVersion);
  assert.deepEqual(normalizeOrders(snap.subscription.orders.rows), normalizeOrders(expectedOrders));
  assert.deepEqual(
    normalizeInventory(snap.subscription.inventory.rows),
    normalizeInventory(expectedInventory),
  );
  await verifyRenderedState(page, snap);
  return snap;
}

function recordAcknowledgement(label: string, snap: Snapshot): Acknowledgement {
  if (snap.db === null) throw new Error(`No database at acknowledgement ${label}`);
  if (snap.connection.error !== null) {
    throw new Error(`Acknowledgement ${label} has connection error ${snap.connection.error.code}`);
  }
  return {
    label,
    at: nowIso(),
    dbId: snap.db.dbId,
    version: snap.db.version,
    orders: normalizeOrders(snap.subscription.orders.rows),
    inventory: normalizeInventory(snap.subscription.inventory.rows),
    subscription: {
      orders: snap.subscription.orders.deliveries,
      inventory: snap.subscription.inventory.deliveries,
    },
  };
}

function assertAcknowledged(label: string, expected: Acknowledgement, actual: Snapshot): void {
  if (actual.db === null) throw new Error(`${label}: no database open`);
  assert.equal(actual.db.dbId, expected.dbId, `${label}: dbId changed`);
  assert.equal(actual.db.version, expected.version, `${label}: version changed`);
  assert.deepEqual(normalizeOrders(actual.subscription.orders.rows), expected.orders, `${label}: orders changed`);
  assert.deepEqual(
    normalizeInventory(actual.subscription.inventory.rows),
    expected.inventory,
    `${label}: inventory changed`,
  );
  assert.equal(actual.subscription.orders.deliveries, 1, `${label}: subscription did not rebuild from committed state`);
  assert.equal(actual.subscription.inventory.deliveries, 1, `${label}: inventory subscription did not rebuild`);
  assert.ok(
    actual.connection.state === "open" || actual.connection.state === "restored",
    `${label}: connection is not open (${actual.connection.state})`,
  );
  assert.equal(actual.persisted, true, `${label}: persistent storage is not protected`);
}

const fixtureDirectory = join(root, "test/fixtures/offline-v1");

interface FixtureProvenance {
  readonly candidate: {
    readonly packageVersion: string;
    readonly sourceCommit: string;
    readonly tarballSha256: string;
  };
  readonly database: {
    readonly name: string;
    readonly formatVersion: number;
    readonly version: number;
    readonly collections: string[];
    readonly sequences: Record<string, number>;
    readonly recordCount: number;
  };
  readonly fixtures: Record<string, string>;
}

async function readFixtureProvenance(): Promise<FixtureProvenance> {
  const provenance = JSON.parse(
    await readFile(join(fixtureDirectory, "provenance.json"), "utf8"),
  ) as FixtureProvenance;
  for (const file of ["v1-client.iife.js", "rc1-db.json", "rc1-backup.json"]) {
    const expected = provenance.fixtures[file];
    if (typeof expected !== "string") {
      throw new Error(`provenance has no hash for ${file}`);
    }
    assert.equal(
      sha256(await readFile(join(fixtureDirectory, file))),
      expected,
      `${file} does not match provenance`,
    );
  }
  return provenance;
}

interface V1Seed {
  readonly firstOrders: readonly Row[];
  readonly firstInventory: readonly Row[];
  readonly secondOrder: Row;
  readonly firstOrderUpdate: { readonly id: string; readonly patch: Row };
  readonly inventoryUpdate: { readonly id: string; readonly patch: Row };
}

interface V1Created {
  readonly dbId: string;
  readonly version: number;
  readonly formatVersion: number;
  readonly backup: BackupView;
}

async function openV1Page(context: BrowserContext, appUrl: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`${appUrl}/v1.html`, { waitUntil: "load" });
  await page.waitForFunction(
    () => Reflect.get(window, "KoidbV1") !== undefined,
    undefined,
    { timeout: 20_000 },
  );
  return page;
}

async function v1Create(page: Page, name: string, seed: V1Seed): Promise<V1Created> {
  const value: unknown = await page.evaluate(
    async (input) => {
      interface V1Collection {
        insert(record: unknown): void;
        update(id: unknown, patch: unknown): boolean;
      }
      const api = Reflect.get(window, "KoidbV1") as {
        createOfflineDb(options: {
          name: string;
          collections: readonly string[];
        }): Promise<{
          dbId: string;
          version: number;
          formatVersion: number;
          batch(fn: (tx: { collection(name: string): V1Collection }) => unknown): Promise<unknown>;
          exportBackup(): Promise<unknown>;
          close(): Promise<void>;
        }>;
      };
      const db = await api.createOfflineDb({
        name: input.name,
        collections: ["orders", "inventory"],
      });
      await db.batch((tx) => {
        for (const record of input.seed.firstOrders) {
          tx.collection("orders").insert(record);
        }
        for (const record of input.seed.firstInventory) {
          tx.collection("inventory").insert(record);
        }
      });
      await db.batch((tx) => {
        tx.collection("orders").update(
          input.seed.firstOrderUpdate.id,
          input.seed.firstOrderUpdate.patch,
        );
        tx.collection("orders").insert(input.seed.secondOrder);
        tx.collection("inventory").update(
          input.seed.inventoryUpdate.id,
          input.seed.inventoryUpdate.patch,
        );
      });
      const backup = await db.exportBackup();
      const info = {
        dbId: db.dbId,
        version: db.version,
        formatVersion: db.formatVersion,
        backup,
      };
      await db.close();
      return info;
    },
    { name, seed },
  );
  if (!isRecord(value)) throw new Error("v1 client returned a malformed create result");
  if (typeof value.dbId !== "string" || typeof value.version !== "number") {
    throw new Error("v1 client returned malformed database facts");
  }
  return {
    dbId: value.dbId,
    version: value.version,
    formatVersion:
      typeof value.formatVersion === "number" ? value.formatVersion : 0,
    backup: expectBackup(value.backup),
  };
}

interface V1OpenResult {
  readonly opened: boolean;
  readonly code: string;
  readonly name: string;
  readonly version: number | null;
  readonly formatVersion: number | null;
  readonly dbId: string | null;
  readonly backup: unknown | null;
}

async function v1Open(page: Page, name: string): Promise<V1OpenResult> {
  return page.evaluate(async (databaseName) => {
    const api = Reflect.get(window, "KoidbV1") as {
      openOfflineDb(options: { name: string }): Promise<{
        dbId: string;
        version: number;
        formatVersion: number;
        exportBackup(): Promise<unknown>;
        close(): Promise<void>;
      }>;
    };
    try {
      const db = await api.openOfflineDb({ name: databaseName });
      const backup = await db.exportBackup();
      const result = {
        opened: true,
        code: "",
        name: "",
        version: db.version,
        formatVersion: db.formatVersion,
        dbId: db.dbId,
        backup,
      };
      await db.close();
      return result;
    } catch (error) {
      const value = error as { name?: unknown; code?: unknown };
      return {
        opened: false,
        code: typeof value.code === "string" ? value.code : "unknown",
        name: typeof value.name === "string" ? value.name : "Error",
        version: null,
        formatVersion: null,
        dbId: null,
        backup: null,
      };
    }
  }, name);
}

async function v1Restore(
  page: Page,
  backup: unknown,
  name: string,
): Promise<{ restored: boolean; code: string; name: string }> {
  return page.evaluate(
    async (input) => {
      const api = Reflect.get(window, "KoidbV1") as {
        restoreBackup(
          value: unknown,
          options: { name: string },
        ): Promise<{ close(): Promise<void> }>;
      };
      try {
        const db = await api.restoreBackup(input.backup, { name: input.name });
        await db.close();
        return { restored: true, code: "", name: "" };
      } catch (error) {
        const value = error as { name?: unknown; code?: unknown };
        return {
          restored: false,
          code: typeof value.code === "string" ? value.code : "unknown",
          name: typeof value.name === "string" ? value.name : "Error",
        };
      }
    },
    { backup, name },
  );
}

async function appRecovery(page: Page, name: string): Promise<BackupView | null> {
  const value: unknown = await page.evaluate(async (databaseName) => {
    const api = Reflect.get(window, "__rehearsal") as {
      recovery(name: string): Promise<unknown>;
    };
    return api.recovery(databaseName);
  }, name);
  return value === null ? null : expectBackup(value);
}

async function appClearRecovery(page: Page, name: string): Promise<void> {
  await page.evaluate(async (databaseName) => {
    const api = Reflect.get(window, "__rehearsal") as {
      clearRecovery(name: string): Promise<void>;
    };
    await api.clearRecovery(databaseName);
  }, name);
}

async function openCandidateDatabase(page: Page, name: string): Promise<Snapshot> {
  await fill(page, "#db-name", name);
  await click(page, "#open");
  await waitForState(page, "#connection-status", "open");
  return snapshot(page);
}

interface BackupRecordView {
  readonly collection: string;
  readonly sequence: number;
  readonly id: string | number;
  readonly value: Row;
}

interface BackupView {
  readonly format: string;
  readonly formatVersion: number;
  readonly exportedAt: string;
  readonly database: {
    readonly formatVersion?: number;
    readonly dbId: string;
    readonly name: string;
    readonly collections: string[];
    readonly sequences: Record<string, number>;
    readonly version: number;
    readonly createdAt: string;
  };
  readonly records: BackupRecordView[];
  readonly checksum: { readonly algorithm: string; readonly value: string };
}

function expectBackup(value: unknown): BackupView {
  if (!isRecord(value)) throw new Error("Backup is not an object");
  if (
    value.format !== "koidb-backup" ||
    (value.formatVersion !== 1 && value.formatVersion !== 2)
  ) {
    throw new Error("Backup has an unexpected format or version");
  }
  if (!isRecord(value.database) || !Array.isArray(value.records) || !isRecord(value.checksum)) {
    throw new Error("Backup is missing database, records, or checksum");
  }
  if (
    typeof value.database.dbId !== "string" ||
    typeof value.database.name !== "string" ||
    !Array.isArray(value.database.collections) ||
    typeof value.database.version !== "number" ||
    typeof value.database.createdAt !== "string"
  ) {
    throw new Error("Backup database metadata is malformed");
  }
  if (
    value.database.formatVersion !== undefined &&
    value.database.formatVersion !== value.formatVersion
  ) {
    throw new Error("Backup database formatVersion does not match the backup");
  }
  if (
    value.checksum.algorithm !== "SHA-256" ||
    typeof value.checksum.value !== "string" ||
    !/^[0-9a-f]{64}$/.test(value.checksum.value)
  ) {
    throw new Error("Backup checksum is malformed");
  }
  for (const record of value.records) {
    if (
      !isRecord(record) ||
      typeof record.collection !== "string" ||
      typeof record.sequence !== "number" ||
      (typeof record.id !== "string" && typeof record.id !== "number") ||
      !isRecord(record.value)
    ) {
      throw new Error("Backup record is malformed");
    }
  }
  return value as unknown as BackupView;
}

function backupRows(backup: BackupView): { orders: Row[]; inventory: Row[] } {
  const orders: Row[] = [];
  const inventory: Row[] = [];
  for (const record of backup.records) {
    if (record.collection === "orders") orders.push(record.value);
    else if (record.collection === "inventory") inventory.push(record.value);
    else throw new Error(`Unexpected backup collection ${record.collection}`);
  }
  return { orders: normalizeOrders(orders), inventory: normalizeInventory(inventory) };
}

function backupCollectionRows(
  backup: BackupView,
  collection: string,
): Row[] {
  return backup.records
    .filter((record) => record.collection === collection)
    .map((record) => record.value);
}

async function backupFactsFrom(path: string, backup: BackupView): Promise<BackupFacts> {
  const bytes = await readFile(path);
  return {
    file: path,
    sha256: sha256(bytes),
    bytes: bytes.byteLength,
    formatVersion: backup.formatVersion,
    version: backup.database.version,
    dbId: backup.database.dbId,
    records: backup.records.length,
    exportedAt: backup.exportedAt,
  };
}

async function verifyBackupFile(
  path: string,
  expected: Acknowledgement,
): Promise<BackupFacts> {
  const text = await readFile(path, "utf8");
  const backup = expectBackup(JSON.parse(text) as unknown);
  assert.equal(backup.formatVersion, 2, "backup formatVersion");
  assert.equal(backup.database.formatVersion, 2, "backup database formatVersion");
  assert.equal(backup.database.dbId, expected.dbId, "backup dbId");
  assert.equal(backup.database.version, expected.version, "backup version");
  assert.deepEqual(backup.database.collections, ["orders", "inventory"], "backup collections");
  const rows = backupRows(backup);
  assert.deepEqual(rows.orders, expected.orders, "backup orders");
  assert.deepEqual(rows.inventory, expected.inventory, "backup inventory");
  assert.equal(
    backup.records.length,
    expected.orders.length + expected.inventory.length,
    "backup record count",
  );
  return {
    file: path,
    sha256: sha256(text),
    bytes: Buffer.byteLength(text, "utf8"),
    formatVersion: backup.formatVersion,
    version: backup.database.version,
    dbId: backup.database.dbId,
    records: backup.records.length,
    exportedAt: backup.exportedAt,
  };
}

function summaryResult(steps: readonly StepResult[]): "passed" | "failed" | "pending-upgrade" {
  if (steps.some((step) => step.status === "failed")) return "failed";
  if (steps.some((step) => step.status === "pending")) return "pending-upgrade";
  return "passed";
}

function renderMarkdown(summary: {
  readonly generatedAt: string;
  readonly result: string;
  readonly commit: { readonly sha: string; readonly dirty: boolean };
  readonly package: PackFacts;
  readonly environment: {
    readonly browser: string;
    readonly channel: string;
    readonly node: string;
    readonly os: string;
    readonly arch: string;
  };
  readonly steps: readonly StepResult[];
  readonly acknowledgement: Acknowledgement | null;
  readonly backups: readonly BackupFacts[];
  readonly screenshots: readonly string[];
  readonly upgrade: unknown;
  readonly pending: readonly string[];
}): string {
  const stepRows = summary.steps
    .map(
      (step) =>
        `| ${step.id} | ${step.status} | ${step.durationMs} ms | ${step.error ?? step.pendingReason ?? ""} |`,
    )
    .join("\n");
  const ack = summary.acknowledgement;
  const backupRows = summary.backups
    .map(
      (backup) =>
        `| ${basename(backup.file)} | v${backup.version} | ${backup.records} | ${backup.sha256} |`,
    )
    .join("\n");
  const screenshotRows = summary.screenshots.map((file) => `- [${basename(file)}](${file})`).join("\n");
  return `# swiftletDB offline rehearsal

- Generated: ${summary.generatedAt}
- Last observed result: **${summary.result}**
- Commit: \`${summary.commit.sha}\`${summary.commit.dirty ? " (worktree dirty)" : ""}
- Package: ${summary.package.name}@${summary.package.version}, \`${summary.package.filename}\`, SHA-256 \`${summary.package.sha256}\`
- Browser: ${summary.environment.browser} (${summary.environment.channel})
- Host: ${summary.environment.os} ${summary.environment.arch}; Node ${summary.environment.node}

## Steps

| Step | Result | Duration | Detail |
| --- | --- | ---: | --- |
${stepRows}

## Acknowledged state

${ack === null ? "No acknowledged state recorded." : `- Database id: \`${ack.dbId}\`
- Version: ${ack.version}
- Orders: ${ack.orders.length} (${ack.orders.map((row) => String(row.id)).join(", ")})
- Inventory: ${ack.inventory.length} (${ack.inventory.map((row) => String(row.id)).join(", ")})
- Subscription deliveries at acknowledgement: orders ${ack.subscription.orders}, inventory ${ack.subscription.inventory}`}

## Backups

| File | Version | Records | SHA-256 |
| --- | ---: | ---: | --- |
${backupRows || "| — | — | — | — |"}

## Screenshots

${screenshotRows || "No screenshots."}

## Upgrade and migration

${JSON.stringify(summary.upgrade, null, 2)}

${summary.pending.length === 0 ? "" : `## Pending\n\n${summary.pending.map((item) => `- ${item}`).join("\n")}\n`}`;
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  const out = options.out;
  await mkdir(join(out, "screenshots"), { recursive: true });
  await mkdir(join(out, "backups"), { recursive: true });
  const workspace = await mkdtemp(join(tmpdir(), "swiftletdb-rehearsal-"));

  const steps: StepResult[] = [];
  const screenshots: string[] = [];
  const backups: BackupFacts[] = [];
  const acknowledgements: Acknowledgement[] = [];
  const pageErrors: string[] = [];
  let server: StaticServer | undefined;
  let ownerContext: BrowserContext | undefined;
  let restoreContext: BrowserContext | undefined;
  let upgradeContext: BrowserContext | undefined;
  let ownerProfile: string | undefined;
  let upgradeProfile: string | undefined;
  let v1Created: V1Created | undefined;
  let v2Backup: BackupView | undefined;
  let secondPage: Page | undefined;
  let restoreProfile: string | undefined;
  let restorePage: Page | undefined;
  let packageFacts: PackFacts | undefined;
  let fixtureProvenance: FixtureProvenance | undefined;
  let fixtureBackup: BackupView | undefined;
  let lastAcknowledgement: Acknowledgement | null = null;
  let upgradeFacts: unknown = { status: "not_run" };
  let failure: Error | null = null;

  const runStep = async <T>(
    id: string,
    title: string,
    fn: () => Promise<T> | T,
  ): Promise<T> => {
    const startedAt = nowIso();
    const start = Date.now();
    try {
      const facts = await fn();
      steps.push({
        id,
        title,
        status: "passed",
        startedAt,
        durationMs: Date.now() - start,
        facts,
      });
      console.log(`rehearsal: ${id} passed`);
      return facts;
    } catch (error) {
      steps.push({
        id,
        title,
        status: "failed",
        startedAt,
        durationMs: Date.now() - start,
        error: messageOf(error),
      });
      console.error(`rehearsal: ${id} failed: ${messageOf(error)}`);
      throw error;
    }
  };

  const screenshot = async (page: Page, name: string): Promise<void> => {
    const path = join(out, "screenshots", name);
    await page.screenshot({ path, fullPage: true });
    screenshots.push(relative(out, path));
  };

  const download = async (
    page: Page,
    selector: string,
    filename: string,
  ): Promise<string> => {
    const path = join(out, "backups", filename);
    const pending = page.waitForEvent("download");
    await click(page, selector);
    const event = await pending;
    await event.saveAs(path);
    return path;
  };

  try {
    packageFacts = await runStep(
      "pack-and-build",
      "Pack the release tarball, install it, and build the app from the installed entries",
      async () => {
        const packDirectory = join(workspace, "pack");
        const consumer = join(workspace, "consumer");
        const serve = join(workspace, "serve");
        await mkdir(packDirectory, { recursive: true });
        await mkdir(consumer, { recursive: true });
        await mkdir(serve, { recursive: true });
        await writeFile(
          join(consumer, "package.json"),
          JSON.stringify(
            { name: "swiftletdb-rehearsal-consumer", private: true, version: "0.0.0", type: "module" },
            null,
            2,
          ),
        );
        const packOutput = execFileSync(
          "npm",
          ["pack", "--json", "--pack-destination", packDirectory],
          { cwd: root, encoding: "utf8" },
        );
        const packed = JSON.parse(packOutput) as Array<{
          filename: string;
          files: Array<{ path: string }>;
        }>;
        const manifest = packed[0];
        if (manifest === undefined) throw new Error("npm pack produced no artifact");
        const packedPaths = new Set(manifest.files.map((file) => file.path));
        for (const required of [
          "package.json",
          "dist/index.js",
          "dist/index.d.ts",
          "dist/offline/index.js",
          "dist/offline/index.d.ts",
          "LICENSE",
          "README.md",
          "CHANGELOG.md",
          "MIGRATION.md",
          "SECURITY.md",
        ]) {
          if (!packedPaths.has(required)) {
            throw new Error(`Tarball is missing ${required}`);
          }
        }
        const tarball = join(packDirectory, manifest.filename);
        const tarballBytes = await readFile(tarball);
        const manifestJson = JSON.parse(
          await readFile(join(root, "package.json"), "utf8"),
        ) as { name: string; version: string };
        execFileSync("npm", ["install", "--no-audit", "--no-fund", tarball], {
          cwd: consumer,
          encoding: "utf8",
          stdio: "pipe",
        });
        for (const file of ["app.js", "index.html", "styles.css"]) {
          await copyFile(join(root, "rehearsal", file), join(consumer, file));
        }
        const result = await build({
          entryPoints: [join(consumer, "app.js")],
          absWorkingDir: consumer,
          bundle: true,
          format: "esm",
          platform: "browser",
          target: ["es2022"],
          outfile: join(serve, "bundle.js"),
          metafile: true,
          logLevel: "silent",
        });
        const inputs = Object.keys(result.metafile?.inputs ?? {});
        if (!inputs.some((input) => input.includes("node_modules/swiftletdb/dist/offline/index.js"))) {
          throw new Error("The app bundle did not resolve swiftletdb/offline from the installed tarball");
        }
        if (!inputs.some((input) => input.includes("node_modules/swiftletdb/dist/"))) {
          throw new Error("The app bundle has no packed swiftletdb entry");
        }
        if (inputs.some((input) => input.includes("/src/"))) {
          throw new Error("The app bundle resolved source files instead of the packed dist");
        }
        await copyFile(join(consumer, "index.html"), join(serve, "index.html"));
        await copyFile(join(consumer, "styles.css"), join(serve, "styles.css"));
        await copyFile(
          join(fixtureDirectory, "v1-client.iife.js"),
          join(serve, "v1-client.js"),
        );
        await writeFile(
          join(serve, "v1.html"),
          '<!doctype html><html><body><h1>KoiDB rc.1 frozen client</h1><script src="/v1-client.js"></script></body></html>',
        );
        return {
          name: manifestJson.name,
          version: manifestJson.version,
          filename: manifest.filename,
          sha256: sha256(tarballBytes),
          bytes: tarballBytes.byteLength,
          bundleInputs: inputs.filter((input) => input.includes("swiftletdb")),
        };
      },
    );

    server = await startStaticServer(join(workspace, "serve"));
    const appUrl = server.url;
    const origin = new URL(appUrl).origin;

    await runStep(
      "fixture-provenance",
      "Verify the frozen rc.1 client and database/backup fixture hashes",
      async () => {
        fixtureProvenance = await readFixtureProvenance();
        fixtureBackup = expectBackup(
          JSON.parse(
            await readFile(join(fixtureDirectory, "rc1-backup.json"), "utf8"),
          ) as unknown,
        );
        assert.equal(fixtureBackup.formatVersion, 1, "fixture backup format");
        assert.equal(fixtureBackup.database.version, 2, "fixture backup version");
        assert.deepEqual(
          fixtureBackup.database.collections,
          ["orders", "stock"],
          "fixture backup collections",
        );
        assert.deepEqual(
          fixtureBackup.database.sequences,
          { orders: 3, stock: 1 },
          "fixture backup sequences",
        );
        return {
          candidate: fixtureProvenance.candidate,
          fixtures: fixtureProvenance.fixtures,
          database: fixtureProvenance.database,
        };
      },
    );

    await runStep("owner-profile", "Launch a seeded persistent owner profile", async () => {
      ownerProfile = join(workspace, "profiles", "owner");
      await mkdir(ownerProfile, { recursive: true });
      await seedProfile(ownerProfile, options.channel, origin, { width: 1200, height: 900 });
      ownerContext = await launchContext(ownerProfile, options.channel, { width: 1200, height: 900 });
      return { profile: relative(workspace, ownerProfile) };
    });

    let page = await openApp(ownerContext!, appUrl);
    page.on("pageerror", (error) => pageErrors.push(String(error)));

    await runStep(
      "support",
      "Verify IndexedDB, Web Locks, Persistence API, and strict durability",
      async () => {
        const snap = await snapshot(page);
        assert.ok(snap.support !== null, "support probe missing");
        assert.equal(snap.support.indexedDB, true);
        assert.equal(snap.support.locks, true);
        assert.equal(snap.support.persistApi, true);
        assert.equal(snap.support.strictDurability, true);
        assert.equal(snap.support.checksum, true);
        const product = await browserProduct(ownerContext!, page);
        return { support: snap.support, product };
      },
    );

    await runStep("create", "Create the offline database once", async () => {
      await fill(page, "#db-name", "rehearsal-orders");
      await click(page, "#create");
      await waitForState(page, "#connection-status", "created");
      const snap = await snapshot(page);
      assert.ok(snap.db !== null, "create did not attach a database");
      assert.equal(snap.db.name, "rehearsal-orders");
      assert.equal(snap.db.formatVersion, 2);
      assert.equal(snap.db.version, 0);
      assert.deepEqual(snap.db.collections, ["orders", "inventory"]);
      assert.equal(snap.persisted, true, "persistent storage was not granted");
      await verifyRenderedState(page, snap);
      await screenshot(page, "01-created.png");
      return { dbId: snap.db.dbId, version: snap.db.version, support: snap.support };
    });

    const firstOrders: Row[] = [
      { id: "o-1001", status: "open", amount: 420, note: "Packaging tape" },
      { id: "o-1002", status: "paid", amount: 180, note: "Shipping labels" },
      { id: "o-1003", status: "open", amount: 260, note: "Boxes" },
      { id: "o-1004", status: "backorder", amount: 95, note: "Bubble wrap" },
    ];
    const firstInventory: Row[] = [
      { id: "tape", quantity: 24 },
      { id: "labels", quantity: 50 },
      { id: "boxes", quantity: 12 },
    ];

    await runStep("save-1", "Stage orders and inventory, then save one atomic batch", async () => {
      for (const order of firstOrders) {
        await stageOrder(page, {
          id: String(order.id),
          status: String(order.status),
          amount: Number(order.amount),
          note: order.note === null ? null : String(order.note),
        });
      }
      for (const item of firstInventory) {
        await stageInventory(page, {
          id: String(item.id),
          quantity: Number(item.quantity),
        });
      }
      const snap = await saveAndVerify(page, 1, firstOrders, firstInventory);
      const ack = recordAcknowledgement("save-1", snap);
      acknowledgements.push(ack);
      return { version: snap.db?.version, deliveries: snap.subscription.orders.deliveries };
    });
    lastAcknowledgement = acknowledgements[acknowledgements.length - 1]!;

    const secondOrders: Row[] = [
      { id: "o-1001", status: "open", amount: 430, note: "Packaging tape" },
      { id: "o-1002", status: "paid", amount: 180, note: "Shipping labels" },
      { id: "o-1003", status: "paid", amount: 265, note: "Boxes" },
      { id: "o-1004", status: "backorder", amount: 95, note: "Bubble wrap" },
    ];
    const secondInventory: Row[] = [
      { id: "tape", quantity: 20 },
      { id: "labels", quantity: 45 },
      { id: "boxes", quantity: 12 },
    ];
    await runStep("save-2", "Edit existing orders and inventory, then save", async () => {
      await page.locator('#orders-body tr[data-id="o-1001"] button[data-action="edit-order"]').click();
      await fill(page, "#order-amount", "430");
      await click(page, "#stage-order");
      await stageOrder(page, {
        id: "o-1003",
        status: "paid",
        amount: 265,
        note: "Boxes",
      });
      await page.locator('#inventory-body tr[data-id="tape"] button[data-action="edit-inventory"]').click();
      await fill(page, "#inventory-quantity", "20");
      await click(page, "#stage-inventory");
      await stageInventory(page, { id: "labels", quantity: 45 });
      const snap = await saveAndVerify(page, 2, secondOrders, secondInventory);
      acknowledgements.push(recordAcknowledgement("save-2", snap));
      return { version: snap.db?.version };
    });
    lastAcknowledgement = acknowledgements[acknowledgements.length - 1]!;

    const thirdOrders: Row[] = [
      ...secondOrders,
      { id: "o-1005", status: "open", amount: 310, note: "Stretch film" },
    ];
    const thirdInventory: Row[] = [
      { id: "tape", quantity: 20 },
      { id: "labels", quantity: 45 },
      { id: "boxes", quantity: 10 },
    ];
    await runStep("offline-save", "Edit while offline and show saved only after the batch resolves", async () => {
      await ownerContext!.setOffline(true);
      await page.waitForFunction(() => navigator.onLine === false);
      await waitForState(page, "#network-status", "offline");
      await stageOrder(page, {
        id: "o-1005",
        status: "open",
        amount: 310,
        note: "Stretch film",
      });
      await page.locator('#inventory-body tr[data-id="boxes"] button[data-action="edit-inventory"]').click();
      await fill(page, "#inventory-quantity", "10");
      await click(page, "#stage-inventory");
      const snap = await saveAndVerify(page, 3, thirdOrders, thirdInventory);
      assert.equal(snap.online, false, "the page did not remain offline during the save");
      await screenshot(page, "02-offline-saved.png");
      acknowledgements.push(recordAcknowledgement("offline-save", snap));
      await ownerContext!.setOffline(false);
      return { offline: true, version: snap.db?.version };
    });
    lastAcknowledgement = acknowledgements[acknowledgements.length - 1]!;

    await runStep(
      "backup-before-kill",
      "Export a committed backup outside the site before terminating the browser",
      async () => {
        const path = await download(page, "#export", "backup-before-kill.json");
        await waitForState(page, "#export-status", "done");
        const facts = await verifyBackupFile(path, lastAcknowledgement!);
        backups.push(facts);
        await screenshot(page, "03-exported-before-kill.png");
        return facts;
      },
    );

    await runStep("kill", "Terminate the browser process without a clean close", async () => {
      killBrowserForProfile(ownerProfile!);
      await Promise.race([ownerContext!.close().catch(() => {}), delay(5_000)]);
      ownerContext = undefined;
      await delay(750);
      return { killed: true };
    });

    ownerContext = await launchWithRetry(ownerProfile!, options.channel, {
      width: 1200,
      height: 900,
    });
    page = await openApp(ownerContext, appUrl);
    page.on("pageerror", (error) => pageErrors.push(String(error)));

    await runStep("reopen-after-kill", "Reopen the same profile and verify every acknowledged record and order", async () => {
      await fill(page, "#db-name", "rehearsal-orders");
      await click(page, "#open");
      await waitForState(page, "#connection-status", "open");
      const snap = await snapshot(page);
      assertAcknowledged("reopen-after-kill", lastAcknowledgement!, snap);
      assert.equal(snap.db?.version, 3);
      await verifyRenderedState(page, snap);
      await screenshot(page, "04-reopened-after-kill.png");
      return { version: snap.db?.version, dbId: snap.db?.dbId };
    });

    await runStep("takeover-busy", "A second tab receives busy and does not steal the lock", async () => {
      const second = await openApp(ownerContext!, appUrl);
      second.on("pageerror", (error) => pageErrors.push(String(error)));
      await fill(second, "#db-name", "rehearsal-orders");
      await click(second, "#open");
      await waitForState(second, "#connection-status", "busy");
      const snap = await snapshot(second);
      assert.equal(snap.connection.state, "busy");
      assert.equal(snap.connection.error?.code, "busy");
      assert.equal(snap.db, null);
      await screenshot(second, "05-second-tab-busy.png");
      secondPage = second;
      return { code: snap.connection.error?.code };
    });

    if (secondPage === undefined) throw new Error("Second tab page was not retained");
    const takeoverPage: Page = secondPage;
    await page.close();
    await runStep("takeover", "Take over after the owner tab closes and verify committed state", async () => {
      let opened = false;
      for (let attempt = 0; attempt < 30; attempt += 1) {
        await click(takeoverPage, "#retry");
        try {
          await waitForState(takeoverPage, "#connection-status", "open", 1_000);
          opened = true;
          break;
        } catch {
          const snap = await snapshot(takeoverPage);
          if (snap.connection.state !== "busy") {
            throw new Error(
              `takeover retry failed with ${snap.connection.state}: ${snap.connection.error?.code ?? "unknown"}`,
            );
          }
          await delay(250);
        }
      }
      if (!opened) throw new Error("takeover did not succeed after the owner tab closed");
      const snap = await snapshot(takeoverPage);
      assertAcknowledged("takeover", lastAcknowledgement!, snap);
      await verifyRenderedState(takeoverPage, snap);
      await screenshot(takeoverPage, "06-takeover.png");
      return { version: snap.db?.version, dbId: snap.db?.dbId };
    });
    page = takeoverPage;

    const finalBackup = await runStep(
      "backup-final",
      "Export the final committed backup from the takeover tab",
      async () => {
        const path = await download(page, "#export", "backup-final.json");
        await waitForState(page, "#export-status", "done");
        const facts = await verifyBackupFile(path, lastAcknowledgement!);
        backups.push(facts);
        await screenshot(page, "07-final-backup.png");
        return facts;
      },
    );

    await runStep("fresh-profile", "Open a fresh browser profile and prove the original database is absent", async () => {
      const seeded = await launchSeededProfile(options.channel, origin, {
        width: 1200,
        height: 900,
      });
      restoreProfile = seeded.profile;
      restoreContext = seeded.context;
      const freshPage = await openApp(restoreContext, appUrl);
      freshPage.on("pageerror", (error) => pageErrors.push(String(error)));
      await fill(freshPage, "#db-name", "rehearsal-orders");
      await click(freshPage, "#open");
      await waitForState(freshPage, "#connection-status", "error");
      const snap = await snapshot(freshPage);
      assert.equal(snap.connection.error?.code, "not_found");
      assert.equal(snap.db, null);
      restorePage = freshPage;
      await screenshot(freshPage, "08-fresh-profile-missing.png");
      return { code: snap.connection.error?.code };
    });

    if (restorePage === undefined) throw new Error("Fresh profile page was not retained");
    const restoredPage: Page = restorePage;

    await runStep("restore-fresh", "Restore the off-site backup into the fresh profile and verify every record", async () => {
      await restoredPage.setInputFiles("#restore-file", finalBackup.file);
      await fill(restoredPage, "#restore-name", "rehearsal-orders");
      await click(restoredPage, "#restore-button");
      await waitForState(restoredPage, "#restore-status", "done");
      await waitForState(restoredPage, "#connection-status", "restored");
      const snap = await snapshot(restoredPage);
      assertAcknowledged("restore", lastAcknowledgement!, snap);
      assert.equal(snap.lastRestore?.dbId, lastAcknowledgement!.dbId);
      await verifyRenderedState(restoredPage, snap);
      await screenshot(restoredPage, "09-restored-fresh-profile.png");

      const path = await download(restoredPage, "#export", "backup-restored.json");
      await waitForState(restoredPage, "#export-status", "done");
      const restoredFacts = await verifyBackupFile(path, lastAcknowledgement!);
      const source = expectBackup(JSON.parse(await readFile(finalBackup.file, "utf8")));
      const restored = expectBackup(JSON.parse(await readFile(path, "utf8")));
      assert.deepEqual(restored.records, source.records, "restored records do not match the backup");
      assert.equal(restored.database.name, source.database.name);
      assert.equal(restored.database.dbId, source.database.dbId);
      assert.equal(restored.database.version, source.database.version);
      backups.push({ ...restoredFacts, file: path });
      return { version: snap.db?.version, dbId: snap.db?.dbId };
    });

    const upgradeName = "rehearsal-upgrade";
    const interruptedName = "rehearsal-interrupt";
    const upgradeSeed: V1Seed = {
      firstOrders: [
        { id: "u-1", status: "open", amount: 420, note: "Legacy packaging" },
        { id: "u-2", status: "paid", amount: 180, note: "Legacy labels" },
      ],
      firstInventory: [
        { id: "tape", quantity: 24 },
        { id: "labels", quantity: 50 },
      ],
      secondOrder: { id: "u-3", status: "open", amount: 310, note: "Legacy film" },
      firstOrderUpdate: { id: "u-1", patch: { amount: 430 } },
      inventoryUpdate: { id: "tape", patch: { quantity: 20 } },
    };
    const expectedUpgradeOrders: Row[] = [
      { id: "u-1", status: "open", amount: 430, note: "Legacy packaging" },
      { id: "u-3", status: "open", amount: 310, note: "Legacy film" },
      { id: "u-2", status: "paid", amount: 180, note: "Legacy labels" },
    ];
    const expectedUpgradeInventory: Row[] = [
      { id: "labels", quantity: 50 },
      { id: "tape", quantity: 20 },
    ];
    const expectedUpgradeSequences = { orders: 3, inventory: 2 };
    const upgradeEvidence: Record<string, unknown> = {};

    await runStep(
      "upgrade-profile",
      "Launch a seeded profile for the rc.1 upgrade phase",
      async () => {
        upgradeProfile = join(workspace, "profiles", "upgrade");
        await mkdir(upgradeProfile, { recursive: true });
        await seedProfile(upgradeProfile, options.channel, origin, {
          width: 1200,
          height: 900,
        });
        upgradeContext = await launchContext(upgradeProfile, options.channel, {
          width: 1200,
          height: 900,
        });
        return { profile: relative(workspace, upgradeProfile) };
      },
    );

    await runStep(
      "upgrade-create-v1",
      "Create a real rc.1 v1 database with the frozen old client",
      async () => {
        assert.ok(upgradeContext !== undefined);
        const old = await openV1Page(upgradeContext, appUrl);
        try {
          const created = await v1Create(old, upgradeName, upgradeSeed);
          v1Created = created;
          assert.equal(created.formatVersion, 1);
          assert.equal(created.version, 2);
          assert.equal(created.backup.formatVersion, 1);
          assert.equal(created.backup.database.version, 2);
          assert.deepEqual(created.backup.database.sequences, expectedUpgradeSequences);
          assert.deepEqual(backupRows(created.backup).orders, expectedUpgradeOrders);
          assert.deepEqual(backupRows(created.backup).inventory, expectedUpgradeInventory);
          const path = join(out, "backups", "v1-source-backup.json");
          await writeFile(path, `${JSON.stringify(created.backup, null, 2)}\n`);
          backups.push(await backupFactsFrom(path, created.backup));
          upgradeEvidence.v1 = {
            dbId: created.dbId,
            version: created.version,
            formatVersion: created.formatVersion,
            sequences: created.backup.database.sequences,
            records: created.backup.records.length,
            backup: relative(out, path),
          };
          return upgradeEvidence.v1;
        } finally {
          await old.close().catch(() => {});
        }
      },
    );

    await runStep(
      "upgrade-migrate",
      "Open the rc.1 database with the candidate package and verify migration",
      async () => {
        assert.ok(upgradeContext !== undefined);
        assert.ok(v1Created !== undefined);
        const created = v1Created;
        const page = await openApp(upgradeContext, appUrl);
        page.on("pageerror", (error) => pageErrors.push(String(error)));
        try {
          const snap = await openCandidateDatabase(page, upgradeName);
          assert.ok(snap.db !== null, "migration did not open a database");
          assert.equal(snap.db.formatVersion, 2);
          assert.equal(snap.db.version, 2);
          assert.equal(snap.db.dbId, created.dbId);
          assert.deepEqual(snap.db.collections, ["orders", "inventory"]);
          assert.equal(snap.secondaryCollection, "inventory");
          assert.deepEqual(normalizeOrders(snap.subscription.orders.rows), expectedUpgradeOrders);
          assert.deepEqual(
            normalizeInventory(snap.subscription.inventory.rows),
            expectedUpgradeInventory,
          );
          await verifyRenderedState(page, snap);
          assert.equal(await appRecovery(page, upgradeName), null);
          const path = await download(page, "#export", "v2-after-upgrade.json");
          await waitForState(page, "#export-status", "done");
          const migrated = expectBackup(
            JSON.parse(await readFile(path, "utf8")) as unknown,
          );
          assert.equal(migrated.formatVersion, 2);
          assert.equal(migrated.database.formatVersion, 2);
          assert.equal(migrated.database.version, 2);
          assert.equal(migrated.database.dbId, created.dbId);
          assert.equal(
            migrated.database.createdAt,
            created.backup.database.createdAt,
          );
          assert.deepEqual(migrated.database.sequences, expectedUpgradeSequences);
          assert.deepEqual(backupRows(migrated).orders, expectedUpgradeOrders);
          assert.deepEqual(backupRows(migrated).inventory, expectedUpgradeInventory);
          v2Backup = migrated;
          backups.push(await backupFactsFrom(path, migrated));
          await screenshot(page, "10-upgrade-migrated.png");
          upgradeEvidence.migrated = {
            dbId: snap.db.dbId,
            formatVersion: snap.db.formatVersion,
            version: snap.db.version,
            sequences: migrated.database.sequences,
            records: migrated.records.length,
            backup: relative(out, path),
            recoveryCleared: true,
          };
          return upgradeEvidence.migrated;
        } finally {
          await page.close().catch(() => {});
        }
      },
    );

    await runStep(
      "upgrade-v1-refuse",
      "The frozen v1 client refuses the v2 database and backup",
      async () => {
        assert.ok(upgradeContext !== undefined);
        assert.ok(v1Created !== undefined);
        assert.ok(v2Backup !== undefined);
        const backup = v2Backup;
        const old = await openV1Page(upgradeContext, appUrl);
        try {
          const databaseResult = await v1Open(old, upgradeName);
          assert.equal(databaseResult.opened, false);
          assert.equal(databaseResult.code, "format_too_new");
          assert.equal(databaseResult.name, "OfflineFormatTooNewError");
          const backupResult = await v1Restore(old, backup, "v1-refused");
          assert.equal(backupResult.restored, false);
          assert.equal(backupResult.code, "format_too_new");
          assert.equal(backupResult.name, "OfflineFormatTooNewError");
          upgradeEvidence.downgrade = {
            database: databaseResult.code,
            databaseError: databaseResult.name,
            backup: backupResult.code,
            backupError: backupResult.name,
          };
        } finally {
          await old.close().catch(() => {});
        }

        const page = await openApp(upgradeContext, appUrl);
        page.on("pageerror", (error) => pageErrors.push(String(error)));
        try {
          const snap = await openCandidateDatabase(page, upgradeName);
          assert.equal(snap.db?.formatVersion, 2);
          assert.equal(snap.db?.version, 2);
          assert.deepEqual(
            normalizeOrders(snap.subscription.orders.rows),
            expectedUpgradeOrders,
          );
          await screenshot(page, "11-v1-refuses-v2.png");
        } finally {
          await page.close().catch(() => {});
        }
        return upgradeEvidence.downgrade;
      },
    );

    await runStep(
      "upgrade-fixture-restore",
      "Restore the checked-in rc.1 v1 backup as v2 and verify the fixture",
      async () => {
        assert.ok(upgradeContext !== undefined);
        assert.ok(fixtureBackup !== undefined);
        const fixture = fixtureBackup;
        const page = await openApp(upgradeContext, appUrl);
        page.on("pageerror", (error) => pageErrors.push(String(error)));
        try {
          await page.setInputFiles(
            "#restore-file",
            join(fixtureDirectory, "rc1-backup.json"),
          );
          await fill(page, "#restore-name", "rehearsal-fixture-restored");
          await click(page, "#restore-button");
          await waitForState(page, "#restore-status", "done");
          await waitForState(page, "#connection-status", "restored");
          const snap = await snapshot(page);
          assert.ok(snap.db !== null, "fixture restore did not open a database");
          assert.equal(snap.db.formatVersion, 2);
          assert.equal(snap.db.version, 2);
          assert.equal(snap.db.dbId, fixture.database.dbId);
          assert.deepEqual(snap.db.collections, ["orders", "stock"]);
          assert.equal(snap.secondaryCollection, "stock");
          assert.deepEqual(
            normalizeOrders(snap.subscription.orders.rows),
            normalizeOrders(backupCollectionRows(fixture, "orders")),
          );
          assert.deepEqual(
            normalizeInventory(snap.subscription.inventory.rows),
            normalizeInventory(backupCollectionRows(fixture, "stock")),
          );
          await verifyRenderedState(page, snap);
          const path = await download(page, "#export", "fixture-restored-export.json");
          await waitForState(page, "#export-status", "done");
          const after = expectBackup(
            JSON.parse(await readFile(path, "utf8")) as unknown,
          );
          assert.equal(after.formatVersion, 2);
          assert.equal(after.database.formatVersion, 2);
          assert.equal(after.database.dbId, fixture.database.dbId);
          assert.equal(after.database.createdAt, fixture.database.createdAt);
          assert.equal(after.database.version, fixture.database.version);
          assert.deepEqual(after.database.sequences, fixture.database.sequences);
          assert.deepEqual(
            backupCollectionRows(after, "orders"),
            backupCollectionRows(fixture, "orders"),
          );
          assert.deepEqual(
            backupCollectionRows(after, "stock"),
            backupCollectionRows(fixture, "stock"),
          );
          backups.push(await backupFactsFrom(path, after));
          await screenshot(page, "12-fixture-restored.png");
          upgradeEvidence.fixture = {
            dbId: snap.db.dbId,
            version: snap.db.version,
            sequences: after.database.sequences,
            records: after.records.length,
            backup: relative(out, path),
          };
          return upgradeEvidence.fixture;
        } finally {
          await page.close().catch(() => {});
        }
      },
    );

    await runStep(
      "upgrade-interrupted",
      "Interrupt migration at the meta boundary, recover the retained v1 copy, and retry",
      async () => {
        assert.ok(upgradeContext !== undefined);
        assert.ok(upgradeProfile !== undefined);
        const old = await openV1Page(upgradeContext, appUrl);
        let interrupted: V1Created;
        try {
          interrupted = await v1Create(old, interruptedName, upgradeSeed);
        } finally {
          await old.close().catch(() => {});
        }
        assert.equal(interrupted.formatVersion, 1);
        assert.equal(interrupted.version, 2);
        await delay(500);

        const blocked = await upgradeContext.newPage();
        blocked.on("pageerror", (error) => pageErrors.push(String(error)));
        await blocked.goto(appUrl, { waitUntil: "load" });
        await blocked.waitForFunction(
          () => {
            const api = Reflect.get(window, "__rehearsal") as
              | { ready?: boolean }
              | undefined;
            return api !== undefined && api.ready === true;
          },
          undefined,
          { timeout: 20_000 },
        );
        await blocked.evaluate(
          `(() => {
            const original = IDBObjectStore.prototype.put;
            let armed = true;
            Object.defineProperty(IDBObjectStore.prototype, "put", {
              configurable: true,
              writable: true,
              value: function (...args) {
                if (armed && this.name === "meta") {
                  armed = false;
                  console.log("__swiftletdb_rehearsal_migration_block__:before-meta");
                  const until = performance.now() + 15000;
                  while (performance.now() < until) {}
                }
                return Reflect.apply(original, this, args);
              }
            });
          })()`,
        );
        const signal = new Promise<void>((resolve) => {
          blocked.on("console", (message) => {
            if (message.text().startsWith("__swiftletdb_rehearsal_migration_block__")) {
              resolve();
            }
          });
        });
        await fill(blocked, "#db-name", interruptedName);
        await click(blocked, "#open");
        let timedOut = false;
        await Promise.race([
          signal,
          delay(10_000).then(() => {
            timedOut = true;
          }),
        ]);
        if (timedOut) {
          const state = await blocked
            .locator("#connection-status")
            .getAttribute("data-state")
            .catch(() => "unreadable");
          const text = await blocked
            .locator("#connection-status")
            .textContent()
            .catch(() => "unreadable");
          throw new Error(
            `interrupted migration did not reach the meta boundary (state=${state}, text=${text})`,
          );
        }
        await Promise.race([blocked.close().catch(() => {}), delay(5_000)]);
        if (!blocked.isClosed()) {
          await upgradeContext.close().catch(() => {});
          upgradeContext = await launchWithRetry(upgradeProfile, options.channel, {
            width: 1200,
            height: 900,
          });
        }
        await delay(500);

        const recoveryPage = await openApp(upgradeContext, appUrl);
        recoveryPage.on("pageerror", (error) => pageErrors.push(String(error)));
        const recoveryPath = join(out, "backups", "recovery-interrupted.json");
        try {
          const recovery = await appRecovery(recoveryPage, interruptedName);
          assert.ok(recovery !== null, "the retained v1 recovery copy is missing");
          assert.equal(recovery.formatVersion, 1);
          assert.equal(recovery.database.version, 2);
          assert.deepEqual(recovery.database.sequences, expectedUpgradeSequences);
          assert.deepEqual(backupRows(recovery).orders, expectedUpgradeOrders);
          assert.deepEqual(backupRows(recovery).inventory, expectedUpgradeInventory);
          await writeFile(recoveryPath, `${JSON.stringify(recovery, null, 2)}\n`);
          backups.push(await backupFactsFrom(recoveryPath, recovery));

          await recoveryPage.setInputFiles("#restore-file", recoveryPath);
          await fill(
            recoveryPage,
            "#restore-name",
            `${interruptedName}-recovered`,
          );
          await click(recoveryPage, "#restore-button");
          await waitForState(recoveryPage, "#restore-status", "done");
          await waitForState(recoveryPage, "#connection-status", "restored");
          const recovered = await snapshot(recoveryPage);
          assert.equal(recovered.db?.formatVersion, 2);
          assert.equal(recovered.db?.version, 2);
          assert.equal(recovered.db?.dbId, interrupted.dbId);
          assert.deepEqual(
            normalizeOrders(recovered.subscription.orders.rows),
            expectedUpgradeOrders,
          );
          assert.deepEqual(
            normalizeInventory(recovered.subscription.inventory.rows),
            expectedUpgradeInventory,
          );
          await screenshot(recoveryPage, "13-interrupted-recovery.png");
        } finally {
          await recoveryPage.close().catch(() => {});
        }

        const oldCheck = await openV1Page(upgradeContext, appUrl);
        try {
          const intact = await v1Open(oldCheck, interruptedName);
          assert.equal(intact.opened, true, "interrupted migration changed the v1 database");
          assert.equal(intact.formatVersion, 1);
          assert.equal(intact.version, 2);
          assert.ok(intact.backup !== null);
          const intactBackup = expectBackup(intact.backup);
          assert.deepEqual(backupRows(intactBackup).orders, expectedUpgradeOrders);
        } finally {
          await oldCheck.close().catch(() => {});
        }

        const retryPage = await openApp(upgradeContext, appUrl);
        retryPage.on("pageerror", (error) => pageErrors.push(String(error)));
        try {
          const retried = await openCandidateDatabase(retryPage, interruptedName);
          assert.equal(retried.db?.formatVersion, 2);
          assert.equal(retried.db?.version, 2);
          assert.equal(retried.db?.dbId, interrupted.dbId);
          assert.deepEqual(
            normalizeOrders(retried.subscription.orders.rows),
            expectedUpgradeOrders,
          );
          assert.equal(await appRecovery(retryPage, interruptedName), null);
          await screenshot(retryPage, "14-interrupted-retry.png");
        } finally {
          await retryPage.close().catch(() => {});
        }

        upgradeEvidence.interrupted = {
          boundary: "before-meta-put",
          recoveryFormatVersion: 1,
          recoveryBackup: relative(out, recoveryPath),
          recoveredVersion: 2,
          retryVersion: 2,
          recoveryCleared: true,
        };
        return upgradeEvidence.interrupted;
      },
    );

    upgradeFacts = { status: "passed", ...upgradeEvidence };

    if (pageErrors.length > 0) {
      throw new Error(`Page errors:\n${pageErrors.join("\n")}`);
    }
  } catch (error) {
    failure = error instanceof Error ? error : new Error(String(error));
  } finally {
    await Promise.race([
      (async () => {
        await restoreContext?.close().catch(() => {});
        await upgradeContext?.close().catch(() => {});
        await ownerContext?.close().catch(() => {});
      })(),
      delay(10_000),
    ]);
    await server?.close().catch(() => {});
    if (!options.keepProfiles) {
      await rm(workspace, { recursive: true, force: true });
    } else {
      console.log(`rehearsal: kept workspace ${workspace}`);
    }

    const commitSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    const dirty = execFileSync("git", ["status", "--porcelain"], {
      cwd: root,
      encoding: "utf8",
    })
      .split("\n")
      .filter((line) => line.length > 0);
    const environment = {
      node: process.version,
      npm: execFileSync("npm", ["--version"], { encoding: "utf8" }).trim(),
      os: `${platform()} ${release()} ${osVersion()}`,
      arch: arch(),
      cpu: cpus()[0]?.model ?? "unknown",
      totalMemoryBytes: totalmem(),
      browser: (() => {
        const facts = steps.find((step) => step.id === "support")?.facts;
        if (isRecord(facts) && typeof facts.product === "string") return facts.product;
        return "unknown";
      })(),
      channel: options.channel,
      headless: true,
    };
    const stepsForEvidence = steps.map((step) => {
      if (!isRecord(step.facts) || typeof step.facts.file !== "string") return step;
      return {
        ...step,
        facts: { ...step.facts, file: relative(out, step.facts.file) },
      };
    });
    const summary = {
      schemaVersion: 1,
      ticket: 17,
      generatedAt: nowIso(),
      result:
        failure === null
          ? summaryResult(steps)
          : "failed",
      commit: { sha: commitSha, dirty: dirty.length > 0, dirtyFiles: dirty.slice(0, 20) },
      package: packageFacts ?? null,
      environment,
      steps: stepsForEvidence,
      acknowledgements,
      acknowledgement: lastAcknowledgement,
      backups: backups.map((backup) => ({
        ...backup,
        file: relative(out, backup.file),
      })),
      screenshots,
      upgrade: upgradeFacts,
      pending: steps
        .filter((step) => step.status === "pending")
        .map((step) => `${step.id}: ${step.pendingReason ?? ""}`),
      failure: failure === null ? null : { message: failure.message, stack: failure.stack },
      pageErrors,
    };
    await writeFile(join(out, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
    if (packageFacts !== undefined && lastAcknowledgement !== null) {
      await writeFile(
        join(out, "summary.md"),
        `${renderMarkdown({
          generatedAt: summary.generatedAt,
          result: summary.result,
          commit: summary.commit,
          package: packageFacts,
          environment,
          steps: stepsForEvidence,
          acknowledgement: lastAcknowledgement,
          backups,
          screenshots,
          upgrade: upgradeFacts,
          pending: summary.pending,
        }).trimEnd()}\n`,
      );
    }
    console.log(`rehearsal: evidence ${relative(root, out)} (${summary.result})`);
  }

  if (failure !== null) {
    console.error(`rehearsal: failed: ${failure.message}`);
    process.exitCode = 1;
  }
}

await main();
