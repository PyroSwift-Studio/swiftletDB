import type { Key, Row } from "../types.js";
import { isValidKey, snapshotRecord } from "../validate.js";
import { RECORD_CHECKSUM_ALGORITHM, recordChecksum } from "./checksum.js";
import {
  OfflineBusyError,
  OfflineCapabilityError,
  OfflineCorruptionError,
  OfflineError,
  OfflineFormatTooNewError,
  OfflinePermissionError,
  toOfflineError,
} from "./errors.js";
import { runStrictWrite } from "./strict-write.js";

export const FORMAT_VERSION = 2;
export const LEGACY_FORMAT_VERSION = 1;
export const META_STORE = "meta";
export const RECORD_STORE = "records";
export const META_KEY = "database";

export interface StoredMeta {
  readonly formatVersion: number;
  readonly dbId: string;
  readonly name: string;
  readonly collections: readonly string[];
  readonly recordCount?: number;
  readonly sequences: Readonly<Record<string, number>>;
  readonly version: number;
  readonly createdAt: string;
}

export interface StoredRecordValueV2 {
  readonly row: Row;
  readonly checksum: string;
}

export interface CommittedRecord {
  readonly collection: string;
  readonly sequence: number;
  readonly id: Key;
  readonly value: Row;
}

export interface HeldLock {
  release(): Promise<void>;
}

export function databaseName(name: string): string {
  return `koidb:${name}`;
}

function randomId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  throw new OfflineCapabilityError("crypto.randomUUID is required to create a database");
}

export function createMeta(name: string, collections: readonly string[]): StoredMeta {
  const sequences: Record<string, number> = Object.fromEntries(
    collections.map((collection) => [collection, 0] as const),
  );
  return {
    formatVersion: FORMAT_VERSION,
    dbId: randomId(),
    name,
    collections: [...collections],
    sequences,
    recordCount: 0,
    version: 0,
    createdAt: new Date().toISOString(),
  };
}

export function readFormatVersion(value: unknown): number {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new OfflineCorruptionError("Database metadata is not an object");
  }
  const formatVersion = (value as Record<string, unknown>).formatVersion;
  if (
    typeof formatVersion !== "number" ||
    !Number.isSafeInteger(formatVersion) ||
    formatVersion < 1
  ) {
    throw new OfflineCorruptionError("Database format version is invalid");
  }
  return formatVersion;
}

export function parseMeta(
  value: unknown,
  expectedName: string,
  expectedFormatVersion = FORMAT_VERSION,
): StoredMeta {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new OfflineCorruptionError("Database metadata is not an object");
  }

  // IndexedDB metadata is untyped; every field is validated below.
  const meta = new Map<string, unknown>(Object.entries(value));
  const formatVersion = meta.get("formatVersion");
  if (
    typeof formatVersion !== "number" ||
    !Number.isSafeInteger(formatVersion) ||
    formatVersion < 1
  ) {
    throw new OfflineCorruptionError("Database format version is invalid");
  }
  if (formatVersion > FORMAT_VERSION) {
    throw new OfflineFormatTooNewError(
      `Database format version ${formatVersion} is newer than supported version ${FORMAT_VERSION}`,
    );
  }
  if (formatVersion !== expectedFormatVersion) {
    throw new OfflineCorruptionError("Database format version is not supported");
  }

  const dbId = meta.get("dbId");
  if (typeof dbId !== "string" || dbId.length === 0) {
    throw new OfflineCorruptionError("Database id is missing");
  }
  if (meta.get("name") !== expectedName) {
    throw new OfflineCorruptionError("Database metadata name does not match");
  }

  const collections = meta.get("collections");
  if (!Array.isArray(collections)) {
    throw new OfflineCorruptionError("Database collections are missing");
  }
  const seenCollections = new Set<string>();
  for (const collection of collections) {
    if (
      typeof collection !== "string" ||
      collection.length === 0 ||
      seenCollections.has(collection)
    ) {
      throw new OfflineCorruptionError("Database collections are invalid");
    }
    seenCollections.add(collection);
  }

  const sequenceValue = meta.get("sequences");
  if (
    typeof sequenceValue !== "object" ||
    sequenceValue === null ||
    Array.isArray(sequenceValue)
  ) {
    throw new OfflineCorruptionError("Database sequence counters are missing");
  }
  const sequencePrototype = Object.getPrototypeOf(sequenceValue);
  if (
    sequencePrototype !== Object.prototype &&
    sequencePrototype !== null
  ) {
    throw new OfflineCorruptionError("Database sequence counters are not a plain object");
  }
  const sequenceMap = new Map<string, unknown>(Object.entries(sequenceValue));
  if (sequenceMap.size !== seenCollections.size) {
    throw new OfflineCorruptionError("Database sequence counters do not match collections");
  }
  const sequences: Record<string, number> = Object.fromEntries(
    [...seenCollections].map((collection) => {
      const sequence = sequenceMap.get(collection);
      if (
        typeof sequence !== "number" ||
        !Number.isSafeInteger(sequence) ||
        sequence < 0
      ) {
        throw new OfflineCorruptionError("Database sequence counter is invalid");
      }
      return [collection, sequence] as const;
    }),
  );

  const version = meta.get("version");
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0) {
    throw new OfflineCorruptionError("Database committed version is invalid");
  }

  const createdAt = meta.get("createdAt");
  if (typeof createdAt !== "string" || createdAt.length === 0) {
    throw new OfflineCorruptionError("Database creation time is missing");
  }

  const recordCount = meta.get("recordCount");
  if (recordCount !== undefined &&
    (typeof recordCount !== "number" || !Number.isSafeInteger(recordCount) || recordCount < 0)
  ) {
    throw new OfflineCorruptionError("Database record count is invalid");
  }

  return {
    formatVersion,
    dbId,
    name: expectedName,
    collections: [...collections],
    sequences,
    ...(recordCount === undefined ? {} : { recordCount }),
    version,
    createdAt,
  };
}

export function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(toOfflineError(request.error));
  });
}

export function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(toOfflineError(transaction.error));
    transaction.onabort = () => reject(toOfflineError(transaction.error));
  });
}

export function openNewDb(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let upgraded = false;
    let blocked = false;
    let settled = false;
    const request = indexedDB.open(name, FORMAT_VERSION);

    request.onupgradeneeded = () => {
      upgraded = true;
      const db = request.result;
      db.createObjectStore(META_STORE);
      db.createObjectStore(RECORD_STORE);
    };
    request.onblocked = () => {
      blocked = true;
      if (!settled) {
        settled = true;
        reject(new OfflineBusyError(`Database "${name}" is blocked by another connection`));
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      if (blocked || !upgraded) {
        db.close();
        if (!settled) {
          settled = true;
          reject(
            new OfflineCorruptionError(
              `Database "${name}" already exists without swiftletDB metadata`,
            ),
          );
        }
        return;
      }
      if (!settled) {
        settled = true;
        resolve(db);
      }
    };
    request.onerror = () => {
      if (!settled) {
        settled = true;
        reject(toOfflineError(request.transaction?.error ?? request.error));
      }
    };
  });
}

export function openExistingDb(name: string): Promise<IDBDatabase | null> {
  return new Promise((resolve, reject) => {
    let missing = false;
    let settled = false;
    const request = indexedDB.open(name);

    request.onupgradeneeded = () => {
      missing = true;
      request.transaction?.abort();
    };
    request.onsuccess = () => {
      if (missing) {
        request.result.close();
        if (!settled) {
          settled = true;
          resolve(null);
        }
        return;
      }
      if (!settled) {
        settled = true;
        resolve(request.result);
      }
    };
    request.onerror = (event) => {
      if (missing) {
        event.preventDefault();
        if (!settled) {
          settled = true;
          resolve(null);
        }
        return;
      }
      if (!settled) {
        settled = true;
        reject(toOfflineError(request.error));
      }
    };
  });
}

export async function databaseExists(name: string): Promise<boolean> {
  const factory: IDBFactory & {
    databases?: () => Promise<readonly IDBDatabaseInfo[]>;
  } = indexedDB;
  if (typeof factory.databases === "function") {
    try {
      const databases = await factory.databases();
      return databases.some((database) => database.name === name);
    } catch {
      // Fall through to a non-creating open probe.
    }
  }
  const db = await openExistingDb(name);
  if (db === null) return false;
  db.close();
  return true;
}

export async function readMeta(db: IDBDatabase): Promise<unknown> {
  if (!db.objectStoreNames.contains(META_STORE)) return undefined;
  const transaction = db.transaction(META_STORE, "readonly");
  const done = transactionDone(transaction);
  try {
    const value = await requestResult(
      transaction.objectStore(META_STORE).get(META_KEY),
    );
    await done;
    return value;
  } catch (error) {
    done.catch(() => {});
    throw error;
  }
}

export async function writeMeta(db: IDBDatabase, meta: StoredMeta): Promise<void> {
  return runStrictWrite(db, META_STORE, (context) => {
    context.store(META_STORE).put(meta, META_KEY);
  });
}

export function deleteDatabase(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const request = indexedDB.deleteDatabase(name);
    request.onblocked = () => {
      if (!settled) {
        settled = true;
        reject(new OfflineBusyError(`Database "${name}" deletion is blocked`));
      }
    };
    request.onerror = () => {
      if (!settled) {
        settled = true;
        reject(toOfflineError(request.error));
      }
    };
    request.onsuccess = () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };
  });
}

function parseRecordValue(
  value: unknown,
  formatVersion: number,
): Row & { id: Key } {
  if (formatVersion === LEGACY_FORMAT_VERSION) {
    try {
      return snapshotRecord(value);
    } catch (error) {
      throw new OfflineCorruptionError("Database record value is invalid", {
        cause: error,
      });
    }
  }
  if (formatVersion !== FORMAT_VERSION) {
    throw new OfflineCorruptionError("Database record format is not supported");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new OfflineCorruptionError("Database record envelope is invalid");
  }
  const keys = Reflect.ownKeys(value);
  if (
    keys.length !== 2 ||
    !keys.includes("row") ||
    !keys.includes("checksum")
  ) {
    throw new OfflineCorruptionError("Database record envelope has unexpected fields");
  }
  const envelope = value as Record<string, unknown>;
  const checksum = envelope.checksum;
  if (
    typeof checksum !== "string" ||
    !/^[0-9a-f]{64}$/.test(checksum)
  ) {
    throw new OfflineCorruptionError("Database record checksum is invalid");
  }
  try {
    return snapshotRecord(envelope.row);
  } catch (error) {
    throw new OfflineCorruptionError("Database record value is invalid", {
      cause: error,
    });
  }
}

export async function parseCommittedRecords(
  keys: readonly unknown[],
  values: readonly unknown[],
  collections: readonly string[],
  sequences: Readonly<Record<string, number>>,
  formatVersion = FORMAT_VERSION,
): Promise<CommittedRecord[]> {
  if (keys.length !== values.length) {
    throw new OfflineCorruptionError("Database record keys and values do not match");
  }

  const allowedCollections = new Set<string>();
  for (const collection of collections) {
    if (typeof collection !== "string" || collection.length === 0) {
      throw new OfflineCorruptionError("Database collection list is invalid");
    }
    if (allowedCollections.has(collection)) {
      throw new OfflineCorruptionError("Database collection list is invalid");
    }
    allowedCollections.add(collection);
  }

  const nextSequences = new Map<string, number>();
  for (const collection of allowedCollections) {
    const next = sequences[collection];
    if (
      typeof next !== "number" ||
      !Number.isSafeInteger(next) ||
      next < 0
    ) {
      throw new OfflineCorruptionError("Database sequence counter is invalid");
    }
    nextSequences.set(collection, next);
  }

  const seenIds = new Map<string, Set<Key>>();
  const seenSequences = new Map<string, Set<number>>();
  const records: CommittedRecord[] = [];

  for (let index = 0; index < keys.length; index += 1) {
    const key: unknown = keys[index];
    if (!Array.isArray(key) || key.length !== 3) {
      throw new OfflineCorruptionError(
        "Database record key is not a [collection, sequence, id] triplet",
      );
    }
    const collection: unknown = key[0];
    const sequence: unknown = key[1];
    const id: unknown = key[2];
    if (
      typeof collection !== "string" ||
      !allowedCollections.has(collection) ||
      typeof sequence !== "number" ||
      !Number.isSafeInteger(sequence) ||
      sequence < 0 ||
      !isValidKey(id)
    ) {
      throw new OfflineCorruptionError(
        "Database record key is not a [collection, sequence, id] triplet",
      );
    }
    const next = nextSequences.get(collection);
    if (next === undefined || sequence >= next) {
      throw new OfflineCorruptionError(
        "Database record sequence is outside its collection counter",
      );
    }

    const row = parseRecordValue(values[index], formatVersion);
    if (formatVersion === FORMAT_VERSION) {
      const checksum = (values[index] as StoredRecordValueV2).checksum;
      let expected: string;
      try {
        expected = await recordChecksum(collection, sequence, id, row);
      } catch (error) {
        if (error instanceof OfflineError) throw error;
        throw new OfflineCorruptionError("Database record checksum could not be verified", {
          cause: error,
        });
      }
      if (checksum !== expected) {
        throw new OfflineCorruptionError("Database record checksum does not match");
      }
    }
    if (row.id !== id) {
      throw new OfflineCorruptionError("Database record id does not match its key");
    }

    const collectionIds = seenIds.get(collection) ?? new Set<Key>();
    if (collectionIds.has(id)) {
      throw new OfflineCorruptionError("Database record id is duplicated");
    }
    collectionIds.add(id);
    seenIds.set(collection, collectionIds);

    const collectionSequences = seenSequences.get(collection) ?? new Set<number>();
    if (collectionSequences.has(sequence)) {
      throw new OfflineCorruptionError("Database record sequence is duplicated");
    }
    collectionSequences.add(sequence);
    seenSequences.set(collection, collectionSequences);

    records.push({ collection, sequence, id, value: row });
  }

  const order = new Map<string, number>();
  collections.forEach((collection, index) => {
    order.set(collection, index);
  });
  records.sort((left, right) => {
    const leftOrder = order.get(left.collection) ?? 0;
    const rightOrder = order.get(right.collection) ?? 0;
    if (leftOrder !== rightOrder) return leftOrder - rightOrder;
    return left.sequence - right.sequence;
  });
  return records;
}

export function verifyRecordCount(meta: StoredMeta, actual: number): void {
  if (meta.recordCount !== undefined && meta.recordCount !== actual) {
    throw new OfflineCorruptionError("Database record count does not match the committed snapshot");
  }
}

export async function readCommittedRecords(
  db: IDBDatabase,
  collections: readonly string[],
  sequences: Readonly<Record<string, number>>,
  formatVersion = FORMAT_VERSION,
): Promise<readonly CommittedRecord[]> {
  if (!db.objectStoreNames.contains(RECORD_STORE)) {
    throw new OfflineCorruptionError("Database record store is missing");
  }

  const transaction = db.transaction(RECORD_STORE, "readonly");
  const done = transactionDone(transaction);
  const store = transaction.objectStore(RECORD_STORE);
  try {
    const [keys, values] = await Promise.all([
      requestResult(store.getAllKeys()),
      requestResult(store.getAll()),
    ]);
    await done;
    return await parseCommittedRecords(
      keys,
      values,
      collections,
      sequences,
      formatVersion,
    );
  } catch (error) {
    done.catch(() => {});
    throw error;
  }
}

export async function probeStrictDurability(): Promise<boolean> {
  try {
    await ensureStrictDurability();
    return true;
  } catch {
    return false;
  }
}

export async function ensureStrictDurability(): Promise<void> {
  const name = `koidb:probe:${randomProbeId()}`;
  let db: IDBDatabase | undefined;
  try {
    db = await new Promise<IDBDatabase>((resolve, reject) => {
      let blocked = false;
      let settled = false;
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("probe");
      };
      request.onblocked = () => {
        blocked = true;
        if (!settled) {
          settled = true;
          reject(new OfflineBusyError("Durability probe is blocked"));
        }
      };
      request.onerror = () => {
        if (!settled) {
          settled = true;
          reject(request.error);
        }
      };
      request.onsuccess = () => {
        if (blocked) {
          request.result.close();
          return;
        }
        if (!settled) {
          settled = true;
          resolve(request.result);
        }
      };
    });

    // Engines that support the durability option reject unknown values with a
    // TypeError. Engines that ignore the option cannot honor strict durability.
    // The cast is intentional: the value is invalid by design.
    const invalidOptions = {
      durability: "swiftletdb-invalid",
    } as unknown as IDBTransactionOptions;
    let ignored = false;
    try {
      const invalid = db.transaction(["probe"], "readwrite", invalidOptions);
      ignored = true;
      try {
        invalid.abort();
      } catch {
        // The empty transaction may already be aborting.
      }
    } catch (error) {
      if (!(error instanceof TypeError)) {
        throw toOfflineError(error);
      }
    }
    if (ignored) {
      throw new OfflineCapabilityError(
        "This browser ignores unknown IndexedDB durability options",
      );
    }

    const transaction = db.transaction(["probe"], "readwrite", {
      durability: "strict",
    });
    const done = transactionDone(transaction);
    try {
      transaction.objectStore("probe").put(1, "probe");
      await done;
    } catch (error) {
      done.catch(() => {});
      throw error;
    }
  } catch (error) {
    throw toOfflineError(error);
  } finally {
    db?.close();
    indexedDB.deleteDatabase(name);
  }
}

function randomProbeId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

export function acquireLock(name: string): Promise<HeldLock> {
  const lockName = `koidb:lock:${name}`;
  return new Promise((resolve, reject) => {
    let releaseHold: (() => void) | undefined;
    const hold = new Promise<void>((resolveHold) => {
      releaseHold = resolveHold;
    });
    let settled = false;
    let request: Promise<void> | undefined;

    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      reject(toOfflineError(error));
    };

    try {
      request = navigator.locks.request(
        lockName,
        { mode: "exclusive", ifAvailable: true },
        async (lock) => {
          if (lock === null) {
            if (!settled) {
              settled = true;
              reject(
                new OfflineBusyError(
                  `Database "${name}" is already open in another context`,
                ),
              );
            }
            return;
          }
          if (!settled) {
            settled = true;
            resolve({
              release: async () => {
                releaseHold?.();
                await request;
              },
            });
          }
          await hold;
        },
      );
    } catch (error) {
      fail(error);
      return;
    }

    request.catch(fail);
  });
}

export function requireLockSupport(): void {
  if (
    typeof navigator === "undefined" ||
    navigator.locks === undefined ||
    navigator.locks === null ||
    typeof navigator.locks.request !== "function"
  ) {
    throw new OfflineCapabilityError("Web Locks are not available");
  }
}

export function requirePersistenceApi(): void {
  if (
    typeof navigator === "undefined" ||
    navigator.storage === undefined ||
    typeof navigator.storage.persist !== "function" ||
    typeof navigator.storage.persisted !== "function"
  ) {
    throw new OfflineCapabilityError(
      "The Storage API persist() and persisted() are not available",
    );
  }
}

export async function requestPersistence(): Promise<void> {
  let granted: boolean;
  try {
    granted = await navigator.storage.persist();
  } catch (error) {
    throw toOfflineError(error);
  }
  if (!granted) {
    throw new OfflinePermissionError("Persistent storage was not granted");
  }

  let persisted: boolean;
  try {
    persisted = await navigator.storage.persisted();
  } catch (error) {
    throw toOfflineError(error);
  }
  if (!persisted) {
    throw new OfflinePermissionError("Persistent storage was not granted");
  }
}
