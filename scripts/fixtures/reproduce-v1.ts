import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type BrowserContext } from "playwright";
import { canonicalJson } from "../../src/offline/checksum.js";
import { validateBackup } from "../../src/offline/backup.js";
import { startStaticServer } from "../support/static-server.js";

const root = new URL("../../", import.meta.url).pathname;
const fixtureDirectory = join(root, "test/fixtures/offline-v1");
const v1Client = await readFile(join(fixtureDirectory, "v1-client.iife.js"), "utf8");
const committedDb = JSON.parse(
  await readFile(join(fixtureDirectory, "rc1-db.json"), "utf8"),
) as {
  idbVersion: number;
  meta: Record<string, unknown>;
  records: Array<{ key: [string, number, string | number]; value: Record<string, unknown> }>;
};
const committedBackup = JSON.parse(
  await readFile(join(fixtureDirectory, "rc1-backup.json"), "utf8"),
) as Record<string, unknown>;
const provenance = JSON.parse(
  await readFile(join(fixtureDirectory, "provenance.json"), "utf8"),
) as Record<string, unknown>;

function sha256(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

function ensureRecord(parent: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = parent[key];
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  const created: Record<string, unknown> = {};
  parent[key] = created;
  return created;
}

async function seedSiteEngagement(profile: string, origin: string): Promise<void> {
  const preferencesDirectory = join(profile, "Default");
  const preferencesPath = join(preferencesDirectory, "Preferences");
  await mkdir(preferencesDirectory, { recursive: true });
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(await readFile(preferencesPath, "utf8")) as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  const profileSection = ensureRecord(parsed, "profile");
  const contentSettings = ensureRecord(profileSection, "content_settings");
  const exceptions = ensureRecord(contentSettings, "exceptions");
  const engagement = ensureRecord(exceptions, "site_engagement");
  const now = Date.now() * 1000 + 11644473600000000;
  engagement[`${origin},*`] = {
    last_modified: String(now),
    setting: {
      lastEngagementTime: now,
      lastShortcutLaunchTime: 0,
      pointsAddedToday: 100,
      rawScore: 100,
    },
  };
  await writeFile(preferencesPath, JSON.stringify(parsed));
}

const output = await mkdtemp(join(tmpdir(), "koidb-v1-reproduce-"));
const profile = await mkdtemp(join(tmpdir(), "koidb-v1-reproduce-profile-"));
const evidence = join(root, "test-results/fixture-v1");
await mkdir(evidence, { recursive: true });
await writeFile(join(output, "v1-client.js"), v1Client);
await writeFile(
  join(output, "index.html"),
  '<!doctype html><html><body><script src="/v1-client.js"></script></body></html>',
);

let context: BrowserContext | undefined;
const server = await startStaticServer(output);
try {
  const url = `${server.url}/`;
  const origin = new URL(url).origin;

  const channel = process.env.SWIFTLETDB_FIXTURE_CHANNEL ?? "chrome";
  context = await chromium.launchPersistentContext(profile, {
    headless: true,
    channel,
    viewport: { width: 900, height: 700 },
  });
  const boot = await context.newPage();
  await boot.goto(url, { waitUntil: "load" });
  await boot.waitForFunction(() => Reflect.get(window, "KoidbV1") !== undefined);
  await boot.close();
  await context.close();
  context = undefined;
  await new Promise((resolve) => setTimeout(resolve, 250));

  await seedSiteEngagement(profile, origin);
  context = await chromium.launchPersistentContext(profile, {
    headless: true,
    channel,
    viewport: { width: 900, height: 700 },
  });
  const page = await context.newPage();
  const session = await context.newCDPSession(page);
  const version = (await session.send("Browser.getVersion")) as {
    product?: string;
    userAgent?: string;
  };
  await session.detach();
  await page.goto(url);
  await page.waitForFunction(() => Reflect.get(window, "KoidbV1") !== undefined);

  const generated = await page.evaluate(async () => {
    const api = Reflect.get(window, "KoidbV1") as {
      createOfflineDb(options: {
        name: string;
        collections: readonly string[];
      }): Promise<{
        version: number;
        dbId: string;
        formatVersion: number;
        batch(
          fn: (tx: {
            collection(name: string): {
              insert(record: unknown): void;
              update(id: unknown, patch: unknown): boolean;
            };
          }) => unknown,
        ): Promise<unknown>;
        exportBackup(): Promise<unknown>;
        close(): Promise<void>;
      }>;
    };
    const db = await api.createOfflineDb({
      name: "rc1-orders",
      collections: ["orders", "stock"],
    });
    interface V1Tx {
      collection(name: string): {
        insert(record: unknown): void;
        update(id: unknown, patch: unknown): boolean;
      };
    }
    await db.batch((tx: V1Tx) => {
      tx.collection("orders").insert({ id: "o-1", status: "open", amount: 10 });
      tx.collection("orders").insert({ id: "o-2", status: "open", amount: 5 });
      tx.collection("stock").insert({ id: "s-1", quantity: 3 });
    });
    await db.batch((tx: V1Tx) => {
      tx.collection("orders").update("o-1", { status: "paid" });
      tx.collection("orders").insert({ id: "o-3", status: "open", amount: 7 });
      tx.collection("stock").update("s-1", { quantity: 2 });
    });
    const backup = await db.exportBackup();
    const version = db.version;
    const dbId = db.dbId;
    const formatVersion = db.formatVersion;
    await db.close();

    const raw = await new Promise<{
      idbVersion: number;
      meta: unknown;
      records: Array<{ key: IDBValidKey; value: unknown }>;
    }>((resolve, reject) => {
      const request = indexedDB.open("koidb:rc1-orders");
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const opened = request.result;
        const idbVersion = opened.version;
        const transaction = opened.transaction(["meta", "records"], "readonly");
        const metaRequest = transaction.objectStore("meta").get("database");
        const keysRequest = transaction.objectStore("records").getAllKeys();
        const valuesRequest = transaction.objectStore("records").getAll();
        metaRequest.onerror = () => reject(metaRequest.error);
        keysRequest.onerror = () => reject(keysRequest.error);
        valuesRequest.onerror = () => reject(valuesRequest.error);
        metaRequest.onsuccess = () => {
          keysRequest.onsuccess = () => {
            valuesRequest.onsuccess = () => {
              opened.close();
              resolve({
                idbVersion,
                meta: metaRequest.result,
                records: (keysRequest.result as IDBValidKey[]).map((key, index) => ({
                  key,
                  value: (valuesRequest.result as unknown[])[index],
                })),
              });
            };
          };
        };
      };
    });
    return { version, dbId, formatVersion, backup, raw };
  });

  const generatedDb = {
    idbVersion: generated.raw.idbVersion,
    meta: generated.raw.meta as Record<string, unknown>,
    records: generated.raw.records as Array<{
      key: [string, number, string | number];
      value: Record<string, unknown>;
    }>,
  };
  const generatedBackup = generated.backup as Record<string, unknown>;

  const assert = (condition: unknown, message: string): void => {
    if (!condition) throw new Error(message);
  };
  assert(generatedDb.idbVersion === committedDb.idbVersion, "IDB schema version differs");
  assert(generatedDb.meta.formatVersion === 1, "generated format is not v1");
  assert(
    JSON.stringify(generatedDb.meta.collections) === JSON.stringify(committedDb.meta.collections),
    "collection order differs",
  );
  assert(
    JSON.stringify(generatedDb.meta.sequences) === JSON.stringify(committedDb.meta.sequences),
    "sequence counters differ",
  );
  assert(generatedDb.meta.version === committedDb.meta.version, "committed version differs");
  assert(
    JSON.stringify(generatedDb.records) === JSON.stringify(committedDb.records),
    "record order, keys, or values differ",
  );

  await validateBackup(committedBackup);
  await validateBackup(generatedBackup);
  const generatedBackupDb = generatedBackup.database as Record<string, unknown>;
  assert(generatedBackup.formatVersion === 1, "generated backup is not v1");
  assert(
    JSON.stringify(generatedBackup.records) === JSON.stringify(committedBackup.records),
    "backup records differ",
  );
  assert(
    JSON.stringify(generatedBackupDb.collections) === JSON.stringify(committedDb.meta.collections),
    "backup collections differ",
  );
  assert(
    JSON.stringify(generatedBackupDb.sequences) === JSON.stringify(committedDb.meta.sequences),
    "backup sequences differ",
  );
  assert(generatedBackupDb.version === committedDb.meta.version, "backup version differs");

  const contentHash = (fixture: {
    records: Array<{ key: readonly unknown[]; value: Record<string, unknown> }>;
  }): string =>
    sha256(canonicalJson(fixture.records.map((record) => record.key.length === 3
      ? { collection: record.key[0], sequence: record.key[1], id: record.key[2], value: record.value }
      : record)));
  const backupContentHash = (backup: Record<string, unknown>): string =>
    sha256(canonicalJson({
      records: backup.records,
      collections: (backup.database as Record<string, unknown>).collections,
      sequences: (backup.database as Record<string, unknown>).sequences,
      version: (backup.database as Record<string, unknown>).version,
    }));
  assert(contentHash(generatedDb) === contentHash(committedDb), "record content hash differs");
  assert(backupContentHash(generatedBackup) === backupContentHash(committedBackup), "backup content hash differs");
  const fixtures = provenance.fixtures;
  assert(
    typeof fixtures === "object" &&
      fixtures !== null &&
      !Array.isArray(fixtures) &&
      typeof (fixtures as Record<string, unknown>)["v1-client.iife.js"] === "string",
    "provenance fixture hashes are malformed",
  );
  assert(
    sha256(v1Client) ===
      ((fixtures as Record<string, unknown>)["v1-client.iife.js"] as string),
    "frozen v1 client hash does not match provenance",
  );

  const verification = {
    reproducedAt: new Date().toISOString(),
    browser: version.product ?? "unknown",
    userAgent: version.userAgent ?? "unknown",
    frozenClientSha256: sha256(v1Client),
    committedFixtureSha256: sha256(JSON.stringify(committedDb)),
    reproducedFixtureSha256: sha256(JSON.stringify(generatedDb)),
    recordContentSha256: contentHash(generatedDb),
    backupContentSha256: backupContentHash(generatedBackup),
    idbVersion: generatedDb.idbVersion,
    formatVersion: generatedDb.meta.formatVersion,
    version: generatedDb.meta.version,
    collections: generatedDb.meta.collections,
    sequences: generatedDb.meta.sequences,
    records: generatedDb.records.length,
    checks: [
      "IDB schema version",
      "v1 metadata format",
      "collection order",
      "sequence counters",
      "committed version",
      "record keys/order/values",
      "backup v1 validation and global checksum",
      "backup records/order/sequences/version",
      "record content hash",
      "backup content hash",
      "frozen v1 client bundle hash",
    ],
  };
  await writeFile(join(evidence, "reproduced-db.json"), `${JSON.stringify(generatedDb, null, 2)}\n`);
  await writeFile(join(evidence, "reproduced-backup.json"), `${JSON.stringify(generatedBackup, null, 2)}\n`);
  await writeFile(join(evidence, "verification.json"), `${JSON.stringify(verification, null, 2)}\n`);
  console.log(JSON.stringify(verification, null, 2));
  console.log(`evidence written to ${evidence}`);
} finally {
  await context?.close().catch(() => {});
  await server.close();
  await rm(output, { recursive: true, force: true });
  await rm(profile, { recursive: true, force: true });
}
