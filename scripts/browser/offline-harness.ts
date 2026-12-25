import type {
  OfflineAlreadyExistsError,
  OfflineBusyError,
  OfflineCapabilityError,
  OfflineConflictError,
  OfflineCorruptionError,
  OfflineCollection,
  OfflineDatabase,
  OfflineDbOptions,
  OfflineError,
  OfflineFormatTooNewError,
  OfflineNotFoundError,
  OfflinePermissionError,
  OfflineQuotaError,
  OfflineSupport,
  OfflineTransaction,
  OfflineBackup,
  RestoreBackupOptions,
} from "../../src/offline/index.js";
import type { CommittedRecord } from "../../src/offline/store.js";
import type {
  StrictWriteContext,
  StrictWriteOptions,
} from "../../src/offline/strict-write.js";
import type {
  AdoptedDatabaseOwnership,
  DatabaseAttempt,
  DatabaseAttemptIntent,
} from "../../src/offline/attempt.js";
import type { Key, Query, Range, Row, Scalar } from "../../src/types.js";

interface OfflineApi {
  readonly OfflineError: typeof OfflineError;
  readonly OfflineCapabilityError: typeof OfflineCapabilityError;
  readonly OfflinePermissionError: typeof OfflinePermissionError;
  readonly OfflineBusyError: typeof OfflineBusyError;
  readonly OfflineNotFoundError: typeof OfflineNotFoundError;
  readonly OfflineAlreadyExistsError: typeof OfflineAlreadyExistsError;
  readonly OfflineFormatTooNewError: typeof OfflineFormatTooNewError;
  readonly OfflineCorruptionError: typeof OfflineCorruptionError;
  readonly OfflineQuotaError: typeof OfflineQuotaError;
  readonly OfflineConflictError: typeof OfflineConflictError;
  probeOfflineSupport(): Promise<OfflineSupport>;
  createOfflineDb(options: OfflineDbOptions): Promise<OfflineDatabase>;
  openOfflineDb(options: { readonly name: string }): Promise<OfflineDatabase>;
  readMigrationRecovery(name: string): Promise<OfflineBackup | null>;
  clearMigrationRecovery(name: string): Promise<void>;
  restoreBackup(
    backup: OfflineBackup | string,
    options: RestoreBackupOptions,
  ): Promise<OfflineDatabase>;
}

interface OfflineStoreApi {
  readCommittedRecords(
    db: IDBDatabase,
    collections: readonly string[],
    sequences: Readonly<Record<string, number>>,
    formatVersion?: number,
  ): Promise<readonly CommittedRecord[]>;
}

// Internal lifecycle modules, passed in by the generated harness entry so the
// seams exercise the same module instances the public API uses.
interface OfflineSeams {
  readonly strictWrite: {
    runStrictWrite(
      db: IDBDatabase,
      stores: string | readonly string[],
      body: (context: StrictWriteContext) => void,
      options?: StrictWriteOptions,
    ): Promise<void>;
  };
  readonly attempt: {
    withDatabaseAttempt<T>(
      name: string,
      intent: DatabaseAttemptIntent,
      body: (attempt: DatabaseAttempt) => Promise<T>,
    ): Promise<T>;
    requireDurabilityAndPersistence(): Promise<void>;
  };
}

export interface OfflineInfo {
  readonly name: string;
  readonly dbId: string;
  readonly formatVersion: number;
  readonly version: number;
  readonly collections: readonly string[];
}

export interface OfflineErrorInfo {
  readonly ok: false;
  readonly name: string;
  readonly code: string | null;
  readonly message: string;
  readonly classes: readonly string[];
}

export type OfflineCallResult<T> =
  | { readonly ok: true; readonly value: T }
  | OfflineErrorInfo;

export interface OfflineErrorClassFact {
  readonly name: string;
  readonly code: string;
  readonly extendsBase: boolean;
  readonly isError: boolean;
}

export interface OfflineLoadedRecord {
  readonly collection: string;
  readonly sequence: number;
  readonly id: Key;
  readonly value: Row;
}

export interface OfflineSeedRecord {
  readonly collection: string;
  readonly sequence: number;
  readonly id: Key;
  readonly value: unknown;
}

export type TestRecord = { readonly id: Key; [field: string]: Scalar };

export interface OfflineRangeRequest {
  readonly field: string;
  readonly bounds: Range<Scalar>;
}

export interface OfflineCollectionRangeRequest {
  readonly collection: string;
  readonly field: string;
  readonly bounds: Range<Scalar>;
  readonly orderBy?: string;
  readonly direction?: "asc" | "desc";
  readonly limit?: number;
}

export type OfflineBatchOperation =
  | {
      readonly kind: "insert";
      readonly collection: string;
      readonly record: TestRecord;
    }
  | {
      readonly kind: "update";
      readonly collection: string;
      readonly id: Key;
      readonly patch: Record<string, Scalar>;
    }
  | { readonly kind: "delete"; readonly collection: string; readonly id: Key }
  | { readonly kind: "get"; readonly collection: string; readonly id: Key }
  | {
      readonly kind: "query";
      readonly collection: string;
      readonly conditions: Record<string, Scalar>;
      readonly ranges?: readonly OfflineRangeRequest[];
      readonly orderBy?: string;
      readonly direction?: "asc" | "desc";
      readonly limit?: number;
    }
  | {
      readonly kind: "range";
      readonly collection: string;
      readonly field: string;
      readonly bounds: Range<Scalar>;
      readonly orderBy?: string;
      readonly direction?: "asc" | "desc";
      readonly limit?: number;
    }
  | { readonly kind: "throw" };

export interface OfflineTransactionFact {
  readonly stores: readonly string[];
  readonly mode: string;
  readonly durability: string | null;
}

export type StrictWriteSeamCase =
  | "body-throw"
  | "onsuccess-throw"
  | "request-error"
  | "thenable-body"
  | "thenable-onsuccess"
  | "hook-throw"
  | "await-complete";

export interface StrictWriteSeamResult {
  readonly outcome: "resolved" | "rejected";
  readonly code: string | null;
  readonly name: string;
  readonly message: string;
  readonly rows: number;
  readonly pendingWhileBlocked: boolean;
  readonly hookRanBeforeResolve: boolean;
}

export type AttemptSeamCase =
  | "create-exists"
  | "open-missing"
  | "cleanup-created"
  | "cleanup-existing"
  | "adopt-factory-throw"
  | "adopt-success"
  | "close-throws"
  | "delete-throws";

export interface AttemptSeamRequest {
  readonly case: AttemptSeamCase;
  readonly name: string;
}

export interface AttemptSeamResult {
  readonly outcome: "resolved" | "rejected";
  readonly code: string | null;
  readonly name: string;
  readonly message: string;
  readonly targetExists: boolean;
  readonly lockHeld: boolean;
  readonly lockHeldAtAdopt: boolean;
  readonly rows: number;
}

export interface OfflineBatchResult {
  readonly version: number;
  readonly reads: readonly unknown[];
  readonly completeFired: boolean;
  readonly transactions: readonly OfflineTransactionFact[];
}

export interface OfflineCommitNotifications {
  readonly count: number;
  readonly lastVersion: number | null;
}

export interface OfflineSubscriptionRequest {
  readonly collection: string;
  readonly conditions?: Record<string, Scalar>;
  readonly orderBy?: string;
  readonly direction?: "asc" | "desc";
  readonly limit?: number;
  readonly throwListener?: boolean;
  readonly throwOnError?: boolean;
  readonly mutateDelivery?: boolean;
  readonly closeOnDelivery?: boolean;
  readonly onDeliveryWrite?: {
    readonly whenRows: number;
    readonly operations: readonly OfflineBatchOperation[];
  };
}

export interface OfflineSubscriptionDelivery {
  readonly rows: readonly Row[];
  readonly at: number;
  readonly completeAt: number | null;
}

export interface OfflineSubscriptionFacts {
  readonly deliveries: readonly OfflineSubscriptionDelivery[];
  readonly errors: readonly string[];
  readonly writes: number;
  readonly writeErrors: readonly string[];
}

export interface OfflineSubscriptionCreated {
  readonly id: number;
  readonly initial: readonly Row[];
}

export interface OfflineSubscriptionEvent {
  readonly id: number;
  readonly rows: readonly Row[];
  readonly at: number;
  readonly completeAt: number | null;
  readonly initial: boolean;
}

export interface OfflineBatchSubscribeResult {
  readonly probe: number;
  readonly outcome: "resolved" | "rejected";
  readonly caught: boolean;
}

export interface OfflineBatchSubscribeProbeFacts {
  readonly calls: number;
  readonly subscribed: boolean;
}

export interface OfflineCommitLatency {
  readonly startedAt: number;
  readonly completeAt: number;
  readonly resolvedAt: number;
}

export interface OfflineStartedBatch {
  readonly pending: number;
  readonly before: unknown;
}

export interface OfflineQueryRequest {
  readonly collection: string;
  readonly conditions?: Record<string, Scalar>;
  readonly ranges?: readonly OfflineRangeRequest[];
  readonly orderBy?: string;
  readonly direction?: "asc" | "desc";
  readonly limit?: number;
}

export interface OfflineRetainedQueryRequest {
  readonly conditions?: Record<string, Scalar>;
  readonly ranges?: readonly OfflineRangeRequest[];
  readonly orderBy?: string;
  readonly direction?: "asc" | "desc";
  readonly limit?: number;
}

function applyRanges(
  query: Query<TestRecord>,
  ranges: readonly OfflineRangeRequest[] | undefined,
): Query<TestRecord> {
  let next = query;
  for (const range of ranges ?? []) {
    next = next.range(range.field, range.bounds);
  }
  return next;
}

export type CommitFailureMode =
  | "none"
  | "quota"
  | "abort"
  | "async-quota"
  | "abort-after-meta";
export type RecoveryFailureMode =
  | "none"
  | "open"
  | "write"
  | "cleanup"
  | "open-block"
  | "write-block"
  | "cleanup-block";

// Harness-only interruption points used by the seeded fault suite. The
// production entry never installs these hooks; they patch this page's IDB
// prototypes only after the suite explicitly asks for them.
export type FaultPutBoundary =
  | "before-first-record-put"
  | "after-first-record-put"
  | "before-meta-put"
  | "after-meta-put";

export interface OfflineTestApi {
  probe(): Promise<OfflineSupport>;
  create(options: {
    readonly name: string;
    readonly collections?: readonly string[];
  }): Promise<OfflineCallResult<{ readonly handle: number; readonly info: OfflineInfo }>>;
  open(options: {
    readonly name: string;
  }): Promise<OfflineCallResult<{ readonly handle: number; readonly info: OfflineInfo }>>;
  restore(request: {
    readonly backup: OfflineBackup | string;
    readonly name: string;
  }): Promise<OfflineCallResult<{ readonly handle: number; readonly info: OfflineInfo }>>;
  exportBackup(handle: number): Promise<OfflineCallResult<OfflineBackup>>;
  recovery(name: string): Promise<OfflineCallResult<OfflineBackup | null>>;
  clearRecovery(name: string): Promise<OfflineCallResult<null>>;
  resetTransactions(): Promise<OfflineCallResult<null>>;
  transactions(): Promise<OfflineCallResult<readonly OfflineTransactionFact[]>>;
  close(handle: number): Promise<OfflineCallResult<null>>;
  startClose(handle: number): Promise<OfflineCallResult<null>>;
  awaitClose(handle: number): Promise<OfflineCallResult<null>>;
  subscribe(
    handle: number,
    request: OfflineSubscriptionRequest,
  ): Promise<OfflineCallResult<OfflineSubscriptionCreated>>;
  unsubscribe(
    subscription: number,
  ): Promise<OfflineCallResult<null>>;
  subscriptionFacts(
    subscription: number,
  ): Promise<OfflineCallResult<OfflineSubscriptionFacts>>;
  subscriptionEvents(): Promise<OfflineCallResult<readonly OfflineSubscriptionEvent[]>>;
  clearSubscriptionEvents(): Promise<OfflineCallResult<null>>;
  awaitListenerWrites(): Promise<OfflineCallResult<null>>;
  lastCommitLatency(): Promise<OfflineCallResult<OfflineCommitLatency | null>>;
  subscribeInsideBatch(
    handle: number,
    operations: readonly OfflineBatchOperation[],
    request: OfflineSubscriptionRequest,
  ): Promise<OfflineCallResult<OfflineBatchSubscribeResult>>;
  batchSubscribeProbe(
    probe: number,
  ): Promise<OfflineCallResult<OfflineBatchSubscribeProbeFacts>>;
  clearCommitOrderEvents(): Promise<OfflineCallResult<null>>;
  commitOrderEvents(): Promise<OfflineCallResult<readonly string[]>>;
  seedMeta(request: {
    readonly name: string;
    readonly meta: unknown;
    readonly omitMeta?: boolean;
    readonly omitMetaStore?: boolean;
    readonly omitRecordsStore?: boolean;
    readonly version?: number;
  }): Promise<OfflineCallResult<null>>;
  seedRecords(request: {
    readonly name: string;
    readonly records: readonly OfflineSeedRecord[];
  }): Promise<OfflineCallResult<null>>;
  seedRawRecord(request: {
    readonly name: string;
    readonly key: IDBValidKey;
    readonly value: unknown;
  }): Promise<OfflineCallResult<null>>;
  readRawRecord(request: {
    readonly name: string;
    readonly key: IDBValidKey;
  }): Promise<OfflineCallResult<unknown>>;
  loadRecords(request: {
    readonly name: string;
    readonly collections: readonly string[];
    readonly sequences: Readonly<Record<string, number>>;
    readonly formatVersion?: number;
  }): Promise<OfflineCallResult<readonly OfflineLoadedRecord[]>>;
  recordCount(name: string): Promise<OfflineCallResult<number>>;
  readMeta(name: string): Promise<OfflineCallResult<unknown>>;
  bumpMetaVersion(name: string): Promise<OfflineCallResult<null>>;
  listDbs(): Promise<readonly string[]>;
  errorClassFacts(): Promise<readonly OfflineErrorClassFact[]>;
  read(
    handle: number,
    collection: string,
    id: Key,
  ): Promise<OfflineCallResult<unknown>>;
  query(
    handle: number,
    request: OfflineQueryRequest,
  ): Promise<OfflineCallResult<readonly unknown[]>>;
  collectionRange(
    handle: number,
    request: OfflineCollectionRangeRequest,
  ): Promise<OfflineCallResult<readonly unknown[]>>;
  version(handle: number): Promise<OfflineCallResult<number>>;
  batch(
    handle: number,
    operations: readonly OfflineBatchOperation[],
  ): Promise<OfflineCallResult<OfflineBatchResult>>;
  startBatch(
    handle: number,
    operations: readonly OfflineBatchOperation[],
    observe?: { readonly collection: string; readonly id: Key },
  ): Promise<OfflineCallResult<OfflineStartedBatch>>;
  startBatchBlocking(
    handle: number,
    operations: readonly OfflineBatchOperation[],
  ): Promise<OfflineCallResult<number>>;
  awaitBatch(pending: number): Promise<OfflineCallResult<OfflineBatchResult>>;
  batchSettled(pending: number): Promise<OfflineCallResult<boolean>>;
  checkFailedBatchHandles(handle: number): Promise<OfflineCallResult<null>>;
  batchThenable(handle: number): Promise<OfflineCallResult<null>>;
  installCompletionProbe(): Promise<OfflineCallResult<null>>;
  removeCompletionProbe(): Promise<OfflineCallResult<null>>;
  armCompleteBlock(): Promise<OfflineCallResult<null>>;
  isCompleteBlocked(): Promise<OfflineCallResult<boolean>>;
  releaseCompleteBlock(): Promise<OfflineCallResult<null>>;
  setDurabilityOverride(
    durability: "strict" | "default" | null,
  ): Promise<OfflineCallResult<null>>;
  installCommitFailureInjection(): Promise<OfflineCallResult<null>>;
  setCommitFailureMode(mode: CommitFailureMode): Promise<OfflineCallResult<null>>;
  removeCommitFailureInjection(): Promise<OfflineCallResult<null>>;
  setRecoveryFailure(mode: RecoveryFailureMode): Promise<OfflineCallResult<null>>;
  installMidTransactionBlock(): Promise<OfflineCallResult<null>>;
  isMidTransactionBlocked(): Promise<OfflineCallResult<boolean>>;
  removeMidTransactionBlock(): Promise<OfflineCallResult<null>>;
  installFaultBoundary(
    boundary: FaultPutBoundary,
    blockMs?: number,
  ): Promise<OfflineCallResult<null>>;
  armNotifyBlock(
    handle: number,
    blockMs?: number,
  ): Promise<OfflineCallResult<null>>;
  observeCommits(
    handle: number,
    throwInListener?: boolean,
  ): Promise<OfflineCallResult<null>>;
  resetCommitNotifications(): Promise<OfflineCallResult<null>>;
  commitNotifications(): Promise<OfflineCallResult<OfflineCommitNotifications>>;
  batchClosedCatch(
    handle: number,
  ): Promise<OfflineCallResult<"resolved" | "rejected">>;
  retainCollection(
    handle: number,
    collection: string,
  ): Promise<OfflineCallResult<number>>;
  readRetained(retained: number, id: Key): Promise<OfflineCallResult<unknown>>;
  queryRetained(
    retained: number,
    request: OfflineRetainedQueryRequest,
  ): Promise<OfflineCallResult<readonly unknown[]>>;
  strictWriteSeam(request: StrictWriteSeamCase): Promise<StrictWriteSeamResult>;
  attemptSeam(request: AttemptSeamRequest): Promise<AttemptSeamResult>;
}

declare global {
  interface Window {
    __swiftletdbOffline?: OfflineTestApi;
  }
}

export function install(
  api: OfflineApi,
  store: OfflineStoreApi,
  seams: OfflineSeams,
  target: Window,
): void {
  const handles = new Map<number, OfflineDatabase>();
  const closedHandles = new Map<number, OfflineDatabase>();
  let nextHandle = 1;

  function describe(db: OfflineDatabase): OfflineInfo {
    return {
      name: db.name,
      dbId: db.dbId,
      formatVersion: db.formatVersion,
      version: db.version,
      collections: [...db.collections],
    };
  }

  function errorClassNames(error: unknown): string[] {
    const names: string[] = [];
    if (error instanceof api.OfflineError) names.push("OfflineError");
    if (error instanceof api.OfflineCapabilityError) names.push("OfflineCapabilityError");
    if (error instanceof api.OfflinePermissionError) names.push("OfflinePermissionError");
    if (error instanceof api.OfflineBusyError) names.push("OfflineBusyError");
    if (error instanceof api.OfflineNotFoundError) names.push("OfflineNotFoundError");
    if (error instanceof api.OfflineAlreadyExistsError) {
      names.push("OfflineAlreadyExistsError");
    }
    if (error instanceof api.OfflineFormatTooNewError) {
      names.push("OfflineFormatTooNewError");
    }
    if (error instanceof api.OfflineCorruptionError) names.push("OfflineCorruptionError");
    if (error instanceof api.OfflineQuotaError) names.push("OfflineQuotaError");
    if (error instanceof api.OfflineConflictError) names.push("OfflineConflictError");
    return names;
  }

  function errorInfo(error: unknown): OfflineErrorInfo {
    let name = "Unknown";
    let message = String(error);
    let code: string | null = null;
    if (error instanceof Error) {
      name = error.name;
      message = error.message;
    }
    if (typeof error === "object" && error !== null && "code" in error) {
      const value: unknown = error.code;
      if (typeof value === "string") code = value;
    }
    return { ok: false, name, code, message, classes: errorClassNames(error) };
  }

  async function capture<T>(
    operation: () => Promise<T> | T,
  ): Promise<OfflineCallResult<T>> {
    try {
      return { ok: true, value: await operation() };
    } catch (error) {
      return errorInfo(error);
    }
  }

  async function openRaw(
    name: string,
    version: number,
    createRecordsStore: boolean,
    createMetaStore: boolean,
  ): Promise<IDBDatabase> {
    const dbName = `koidb:${name}`;
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(dbName, version);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (createMetaStore && !db.objectStoreNames.contains("meta")) {
          db.createObjectStore("meta");
        }
        if (createRecordsStore && !db.objectStoreNames.contains("records")) {
          db.createObjectStore("records");
        }
      };
      request.onblocked = () => reject(new Error("Fixture database is blocked"));
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
  }

  async function openExistingRaw(name: string): Promise<IDBDatabase | null> {
    const dbName = `koidb:${name}`;
    const databases = await indexedDB.databases();
    if (!databases.some((database) => database.name === dbName)) return null;
    return new Promise((resolve, reject) => {
      let missing = false;
      const request = indexedDB.open(dbName);
      request.onupgradeneeded = () => {
        missing = true;
        request.transaction?.abort();
      };
      request.onblocked = () => reject(new Error("Fixture database is blocked"));
      request.onerror = (event) => {
        if (missing) {
          event.preventDefault();
          resolve(null);
          return;
        }
        reject(request.error);
      };
      request.onsuccess = () => {
        if (missing) {
          request.result.close();
          resolve(null);
          return;
        }
        resolve(request.result);
      };
    });
  }

  function transactionDone(transaction: IDBTransaction): Promise<void> {
    return new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  }

  function requestValue<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function seedMeta(request: {
    readonly name: string;
    readonly meta: unknown;
    readonly omitMeta?: boolean;
    readonly omitMetaStore?: boolean;
    readonly omitRecordsStore?: boolean;
    readonly version?: number;
  }): Promise<void> {
    const db = await openRaw(
      request.name,
      request.version ?? 1,
      request.omitRecordsStore !== true,
      request.omitMetaStore !== true,
    );
    try {
      if (request.omitMeta === true) return;
      const transaction = db.transaction("meta", "readwrite");
      const done = transactionDone(transaction);
      transaction.objectStore("meta").put(request.meta, "database");
      await done;
    } finally {
      db.close();
    }
  }

  async function seedRecords(request: {
    readonly name: string;
    readonly records: readonly OfflineSeedRecord[];
  }): Promise<void> {
    const db = await openExistingRaw(request.name);
    if (db === null) throw new Error(`Fixture database "${request.name}" is missing`);
    try {
      const transaction = db.transaction("records", "readwrite");
      const done = transactionDone(transaction);
      const records = transaction.objectStore("records");
      for (const record of request.records) {
        records.put(record.value, [record.collection, record.sequence, record.id]);
      }
      await done;
    } finally {
      db.close();
    }
  }

  async function seedRawRecord(request: {
    readonly name: string;
    readonly key: IDBValidKey;
    readonly value: unknown;
  }): Promise<void> {
    const db = await openExistingRaw(request.name);
    if (db === null) throw new Error(`Fixture database "${request.name}" is missing`);
    try {
      const transaction = db.transaction("records", "readwrite");
      const done = transactionDone(transaction);
      transaction.objectStore("records").put(request.value, request.key);
      await done;
    } finally {
      db.close();
    }
  }

  async function readRawRecord(request: {
    readonly name: string;
    readonly key: IDBValidKey;
  }): Promise<unknown> {
    const db = await openExistingRaw(request.name);
    if (db === null) throw new Error(`Fixture database "${request.name}" is missing`);
    try {
      const transaction = db.transaction("records", "readonly");
      const done = transactionDone(transaction);
      const value = await requestValue(
        transaction.objectStore("records").get(request.key),
      );
      await done;
      return value === undefined ? null : value;
    } finally {
      db.close();
    }
  }

  async function loadRecords(request: {
    readonly name: string;
    readonly collections: readonly string[];
    readonly sequences: Readonly<Record<string, number>>;
    readonly formatVersion?: number;
  }): Promise<readonly OfflineLoadedRecord[]> {
    const db = await openExistingRaw(request.name);
    if (db === null) throw new Error(`Fixture database "${request.name}" is missing`);
    try {
      return await store.readCommittedRecords(
        db,
        request.collections,
        request.sequences,
        request.formatVersion ?? 2,
      );
    } finally {
      db.close();
    }
  }

  async function countRecords(name: string): Promise<number> {
    const db = await openExistingRaw(name);
    if (db === null) throw new Error(`Fixture database "${name}" is missing`);
    try {
      if (!db.objectStoreNames.contains("records")) {
        throw new Error(`Fixture database "${name}" has no record store`);
      }
      const transaction = db.transaction("records", "readonly");
      const done = transactionDone(transaction);
      const count = await requestValue(transaction.objectStore("records").count());
      await done;
      return count;
    } finally {
      db.close();
    }
  }

  async function readMeta(name: string): Promise<unknown> {
    const db = await openExistingRaw(name);
    if (db === null) return null;
    try {
      if (!db.objectStoreNames.contains("meta")) return null;
      const transaction = db.transaction("meta", "readonly");
      const done = transactionDone(transaction);
      const value = await requestValue(transaction.objectStore("meta").get("database"));
      await done;
      return value === undefined ? null : value;
    } finally {
      db.close();
    }
  }

  async function bumpMetaVersion(name: string): Promise<void> {
    const db = await openExistingRaw(name);
    if (db === null) throw new Error(`Fixture database "${name}" is missing`);
    try {
      const transaction = db.transaction("meta", "readwrite");
      const done = transactionDone(transaction);
      const store = transaction.objectStore("meta");
      const request = store.get("database");
      request.onsuccess = () => {
        const meta = request.result;
        if (typeof meta !== "object" || meta === null) {
          try {
            transaction.abort();
          } catch {
            // The transaction may already be aborting.
          }
          return;
        }
        const version = Reflect.get(meta, "version");
        if (typeof version !== "number") {
          try {
            transaction.abort();
          } catch {
            // The transaction may already be aborting.
          }
          return;
        }
        store.put({ ...meta, version: version + 1 }, "database");
      };
      await done;
    } finally {
      db.close();
    }
  }

  function getDb(handle: number): OfflineDatabase {
    const db = handles.get(handle) ?? closedHandles.get(handle);
    if (db === undefined) throw new Error(`Unknown offline handle ${handle}`);
    return db;
  }

  const STRICT_SEAM_NAME = "seam-strict";

  async function deleteStrictSeamDb(): Promise<void> {
    await new Promise<void>((resolve) => {
      const request = indexedDB.deleteDatabase(`koidb:${STRICT_SEAM_NAME}`);
      request.onblocked = () => resolve();
      request.onerror = () => resolve();
      request.onsuccess = () => resolve();
    });
  }

  async function openStrictSeamDb(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(`koidb:${STRICT_SEAM_NAME}`, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore("s");
      };
      request.onblocked = () => reject(new Error("Seam database is blocked"));
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
  }

  async function countStrictSeamRows(): Promise<number> {
    const db = await openExistingRaw(STRICT_SEAM_NAME);
    if (db === null) throw new Error("Seam database is missing");
    try {
      const transaction = db.transaction("s", "readonly");
      const done = transactionDone(transaction);
      const count = await requestValue(transaction.objectStore("s").count());
      await done;
      return count;
    } finally {
      db.close();
    }
  }

  async function strictWriteSeam(
    wanted: StrictWriteSeamCase,
  ): Promise<StrictWriteSeamResult> {
    await deleteStrictSeamDb();
    const db = await openStrictSeamDb();
    let error: unknown;
    let saved = false;
    let pendingWhileBlocked = false;
    let hookRan = false;
    let installedProbe = false;
    const blocking = wanted === "await-complete";
    try {
      const options: StrictWriteOptions | undefined =
        wanted === "hook-throw"
          ? {
              complete: () => {
                throw new Error("hook");
              },
            }
          : blocking
            ? {
                complete: () => {
                  hookRan = true;
                },
              }
            : undefined;
      if (blocking) {
        // The suite may already have the probe installed for later checks.
        installedProbe = !completionInstalled;
        installCompletionProbe();
        armCompleteBlock();
      }
      const run = seams.strictWrite.runStrictWrite(
        db,
        "s",
        (context) => {
          switch (wanted) {
            case "body-throw":
              context.store("s").put(1, "a");
              throw new api.OfflineConflictError("seam");
            case "onsuccess-throw":
              context.store("s").put(1, "a");
              context.onSuccess(context.store("s").get("a"), () => {
                throw new api.OfflineConflictError("seam");
              });
              return;
            case "request-error":
              context.store("s").add(1, "dup");
              context.store("s").add(1, "dup");
              return;
            case "thenable-body":
              return Promise.resolve() as unknown as void;
            case "thenable-onsuccess":
              context.store("s").put(1, "a");
              context.onSuccess(
                context.store("s").get("a"),
                () => Promise.resolve() as unknown as void,
              );
              return;
            default:
              context.store("s").put(1, "a");
              return;
          }
        },
        options,
      );
      if (blocking) {
        const deadline = performance.now() + 2_000;
        while (!isCompleteBlocked() && performance.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        pendingWhileBlocked =
          (await Promise.race([
            run.then(() => false),
            new Promise<boolean>((resolve) => {
              setTimeout(() => resolve(true), 0);
            }),
          ])) === true;
        releaseCompleteBlock();
      }
      await run;
      saved = true;
    } catch (caught) {
      error = caught;
    } finally {
      db.close();
      if (installedProbe) removeCompletionProbe();
    }

    let rows: number;
    try {
      rows = await countStrictSeamRows();
    } finally {
      await deleteStrictSeamDb();
    }

    if (saved) {
      return {
        outcome: "resolved",
        code: null,
        name: "resolved",
        message: "",
        rows,
        pendingWhileBlocked,
        hookRanBeforeResolve: hookRan,
      };
    }
    const info = errorInfo(error);
    return {
      outcome: "rejected",
      code: info.code,
      name: info.name,
      message: info.message,
      rows,
      pendingWhileBlocked,
      hookRanBeforeResolve: false,
    };
  }

  function deleteAttemptTarget(idbName: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase(idbName);
      // Blocked means a live connection keeps the request queued; the timeout
      // turns that leak into a failure instead of a silent no-op.
      const timer = setTimeout(() => {
        reject(new Error(`Deleting "${idbName}" did not settle`));
      }, 5_000);
      request.onerror = () => {
        clearTimeout(timer);
        reject(request.error);
      };
      request.onsuccess = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  async function precreateAttemptTarget(
    name: string,
    withRecord = false,
  ): Promise<void> {
    const db = await openRaw(name, 2, true, true);
    try {
      if (!withRecord) return;
      const transaction = db.transaction("records", "readwrite");
      const done = transactionDone(transaction);
      transaction
        .objectStore("records")
        .put({ row: { id: "r1" }, checksum: "0".repeat(64) }, [
          "orders",
          0,
          "r1",
        ]);
      await done;
    } finally {
      db.close();
    }
  }

  async function attemptTargetExists(idbName: string): Promise<boolean> {
    const databases = await indexedDB.databases();
    return databases.some((database) => database.name === idbName);
  }

  function attemptLockHeld(name: string): Promise<boolean> {
    return new Promise((resolve, reject) => {
      navigator.locks
        .request(`koidb:lock:${name}`, { ifAvailable: true }, (lock) => {
          resolve(lock === null);
          return null;
        })
        .catch(reject);
    });
  }

  async function countAttemptRows(idbName: string): Promise<number> {
    // An unversioned open would create a missing database, so check first.
    if (!(await attemptTargetExists(idbName))) return 0;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(idbName);
      request.onblocked = () => {
        reject(new Error(`Attempt target "${idbName}" is blocked`));
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    try {
      if (!db.objectStoreNames.contains("records")) return 0;
      const transaction = db.transaction("records", "readonly");
      const done = transactionDone(transaction);
      const count = await requestValue(
        transaction.objectStore("records").count(),
      );
      await done;
      return count;
    } finally {
      db.close();
    }
  }

  async function attemptSeam(
    request: AttemptSeamRequest,
  ): Promise<AttemptSeamResult> {
    const wanted = request.case;
    const name = request.name;
    const idbName = `koidb:${name}`;
    await deleteAttemptTarget(idbName);
    if (wanted === "create-exists") await precreateAttemptTarget(name);
    if (wanted === "cleanup-existing") {
      await precreateAttemptTarget(name, true);
    }

    const intent: DatabaseAttemptIntent =
      wanted === "open-missing" || wanted === "cleanup-existing"
        ? "open"
        : "create";
    let error: unknown;
    let adopted = false;
    let lockHeldAtAdopt = false;
    let closeThrowsDb: IDBDatabase | undefined;
    let closeThrowsNativeClose: (() => void) | undefined;

    const originalDelete = IDBFactory.prototype.deleteDatabase;
    if (wanted === "delete-throws") {
      Object.defineProperty(IDBFactory.prototype, "deleteDatabase", {
        configurable: true,
        writable: true,
        value(this: IDBFactory, target: string, ...rest: unknown[]): unknown {
          if (target === idbName) {
            throw new DOMException("quota", "QuotaExceededError");
          }
          return Reflect.apply(originalDelete, this, [target, ...rest]);
        },
      });
    }

    try {
      await seams.attempt.withDatabaseAttempt(
        name,
        intent,
        async (attempt): Promise<AdoptedDatabaseOwnership | null> => {
          switch (wanted) {
            case "create-exists":
            case "open-missing":
              return attempt.adopt(
                wanted === "open-missing" ? await attempt.open() : await attempt.create(),
                ({ db, lock }) => ({ db, lock }),
              );
            case "cleanup-created":
            case "delete-throws":
              await attempt.create();
              throw new api.OfflineQuotaError("seam");
            case "cleanup-existing":
              await attempt.open();
              throw new api.OfflineQuotaError("seam");
            case "adopt-factory-throw": {
              const db = await attempt.create();
              return attempt.adopt(db, () => {
                throw new api.OfflineQuotaError("seam");
              });
            }
            case "adopt-success": {
              const db = await attempt.create();
              const ownership = attempt.adopt(db, ({ db: owned, lock }) => ({
                db: owned,
                lock,
              }));
              lockHeldAtAdopt = await attemptLockHeld(name);
              ownership.db.close();
              await ownership.lock.release();
              return null;
            }
            case "close-throws": {
              const db = await attempt.create();
              closeThrowsDb = db;
              closeThrowsNativeClose = db.close;
              Reflect.set(db, "close", () => {
                throw new Error("close");
              });
              throw new api.OfflineQuotaError("seam");
            }
          }
        },
      );
      adopted = true;
    } catch (caught) {
      error = caught;
    } finally {
      if (wanted === "delete-throws") {
        Object.defineProperty(IDBFactory.prototype, "deleteDatabase", {
          configurable: true,
          writable: true,
          value: originalDelete,
        });
      }
    }

    let targetExists: boolean;
    let rows: number;
    let lockHeld: boolean;
    try {
      targetExists = await attemptTargetExists(idbName);
      // A throwing close leaves a pending, blocked delete; an open for that
      // name queues behind it, so release the connection before counting.
      closeThrowsNativeClose?.call(closeThrowsDb);
      rows = await countAttemptRows(idbName);
      lockHeld = await attemptLockHeld(name);
    } finally {
      await deleteAttemptTarget(idbName);
    }

    if (adopted) {
      return {
        outcome: "resolved",
        code: null,
        name: "resolved",
        message: "",
        targetExists,
        lockHeld,
        lockHeldAtAdopt,
        rows,
      };
    }
    const info = errorInfo(error);
    return {
      outcome: "rejected",
      code: info.code,
      name: info.name,
      message: info.message,
      targetExists,
      lockHeld,
      lockHeldAtAdopt,
      rows,
    };
  }

  let completionOriginal: unknown;
  let completionInstalled = false;
  let completionTransactions: OfflineTransactionFact[] = [];
  let blockNextComplete = false;
  let blockedComplete: (() => void) | undefined;
  let durabilityOverride: "strict" | "default" | null = null;

  function installCompletionProbe(): void {
    if (completionInstalled) return;
    const prototype = IDBDatabase.prototype;
    const original: unknown = Reflect.get(prototype, "transaction");
    if (typeof original !== "function") {
      throw new Error("IDBDatabase.transaction is not available");
    }
    completionOriginal = original;
    const replacement = function (
      this: IDBDatabase,
      ...args: unknown[]
    ): IDBTransaction {
      const storesInput = args[0];
      const modeInput = args[1];
      const optionsInput = args[2];
      const stores = Array.isArray(storesInput)
        ? storesInput.filter((store): store is string => typeof store === "string")
        : typeof storesInput === "string"
          ? [storesInput]
          : [];
      const mode = typeof modeInput === "string" ? modeInput : "readonly";
      const effectiveOptions =
        durabilityOverride === null
          ? optionsInput
          : { durability: durabilityOverride };
      let durability: string | null = null;
      if (
        typeof effectiveOptions === "object" &&
        effectiveOptions !== null &&
        "durability" in effectiveOptions
      ) {
        const value: unknown = effectiveOptions.durability;
        if (typeof value === "string") durability = value;
      }
      completionTransactions.push({ stores, mode, durability });
      const effectiveArgs =
        durabilityOverride === null
          ? args
          : [storesInput, modeInput, effectiveOptions];
      const transaction: IDBTransaction = Reflect.apply(
        original,
        this,
        effectiveArgs,
      );
      return new Proxy(transaction, {
        get(proxyTarget, property) {
          if (property === "oncomplete") {
            return Reflect.get(proxyTarget, property, proxyTarget);
          }
          const value: unknown = Reflect.get(proxyTarget, property, proxyTarget);
          return typeof value === "function" ? value.bind(proxyTarget) : value;
        },
        set(proxyTarget, property, value) {
          if (property === "oncomplete" && typeof value === "function") {
            const wrapped = function (event: Event) {
              if (blockNextComplete) {
                blockNextComplete = false;
                blockedComplete = () => {
                  lastCompleteAt = performance.now();
                  commitOrderEvents.push("complete");
                  Reflect.set(target, "__offlineCompleteFired", true);
                  Reflect.set(target, "__offlineCompleteBlocked", false);
                  Reflect.apply(value, proxyTarget, [event]);
                };
                Reflect.set(target, "__offlineCompleteBlocked", true);
                return;
              }
              lastCompleteAt = performance.now();
              commitOrderEvents.push("complete");
              Reflect.set(target, "__offlineCompleteFired", true);
              return Reflect.apply(value, proxyTarget, [event]);
            };
            return Reflect.set(proxyTarget, property, wrapped, proxyTarget);
          }
          return Reflect.set(proxyTarget, property, value, proxyTarget);
        },
      });
    };
    Object.defineProperty(prototype, "transaction", {
      value: replacement,
      configurable: true,
      writable: true,
    });
    completionInstalled = true;
  }

  function removeCompletionProbe(): void {
    if (!completionInstalled) return;
    Object.defineProperty(IDBDatabase.prototype, "transaction", {
      value: completionOriginal,
      configurable: true,
      writable: true,
    });
    completionInstalled = false;
    completionTransactions = [];
    blockNextComplete = false;
    blockedComplete = undefined;
    durabilityOverride = null;
    Reflect.set(target, "__offlineCompleteFired", false);
    Reflect.set(target, "__offlineCompleteBlocked", false);
    lastCompleteAt = null;
    lastCommitLatency = null;
  }

  function armCompleteBlock(): void {
    blockNextComplete = true;
    blockedComplete = undefined;
    Reflect.set(target, "__offlineCompleteBlocked", false);
  }

  function isCompleteBlocked(): boolean {
    return Reflect.get(target, "__offlineCompleteBlocked") === true;
  }

  function releaseCompleteBlock(): void {
    const release = blockedComplete;
    blockedComplete = undefined;
    if (release === undefined) {
      throw new Error("No blocked transaction complete event");
    }
    Reflect.set(target, "__offlineCompleteBlocked", false);
    release();
  }

  function setDurabilityOverride(
    durability: "strict" | "default" | null,
  ): void {
    durabilityOverride = durability;
  }

  let failureOriginal: unknown;
  let failureOriginalTransaction: unknown;
  let failureInstalled = false;
  let failureMode: CommitFailureMode = "none";
  let forcedTransactionErrors = new WeakMap<IDBTransaction, DOMException>();

  function installCommitFailureInjection(): void {
    if (failureInstalled) return;
    const storePrototype = IDBObjectStore.prototype;
    const originalPut: unknown = Reflect.get(storePrototype, "put");
    const databasePrototype = IDBDatabase.prototype;
    const originalTransaction: unknown = Reflect.get(
      databasePrototype,
      "transaction",
    );
    if (
      typeof originalPut !== "function" ||
      typeof originalTransaction !== "function"
    ) {
      throw new Error("IndexedDB commit injection points are not available");
    }
    failureOriginal = originalPut;
    failureOriginalTransaction = originalTransaction;

    const transactionReplacement = function (
      this: IDBDatabase,
      ...args: unknown[]
    ): IDBTransaction {
      const transaction: IDBTransaction = Reflect.apply(
        originalTransaction,
        this,
        args,
      );
      return new Proxy(transaction, {
        get(proxyTarget, property) {
          if (property === "error") {
            const forced = forcedTransactionErrors.get(proxyTarget);
            if (forced !== undefined) return forced;
          }
          const value: unknown = Reflect.get(proxyTarget, property, proxyTarget);
          return typeof value === "function" ? value.bind(proxyTarget) : value;
        },
        set(proxyTarget, property, value) {
          return Reflect.set(proxyTarget, property, value, proxyTarget);
        },
      });
    };
    Object.defineProperty(databasePrototype, "transaction", {
      value: transactionReplacement,
      configurable: true,
      writable: true,
    });

    const putReplacement = function (
      this: IDBObjectStore,
      ...args: unknown[]
    ): IDBRequest<IDBValidKey> {
      if (failureMode === "quota" && this.name === "meta") {
        throw new DOMException("quota", "QuotaExceededError");
      }
      const request: IDBRequest<IDBValidKey> = Reflect.apply(
        originalPut,
        this,
        args,
      );
      if (failureMode === "abort" && this.name === "records") {
        failureMode = "none";
        request.onsuccess = () => {
          try {
            this.transaction.abort();
          } catch {
            // The transaction may already be aborting.
          }
        };
      }
      if (failureMode === "abort-after-meta" && this.name === "meta") {
        failureMode = "none";
        request.onsuccess = () => {
          try {
            this.transaction.abort();
          } catch {
            // The transaction may already be aborting.
          }
        };
      }
      if (failureMode === "async-quota" && this.name === "records") {
        failureMode = "none";
        request.onsuccess = () => {
          forcedTransactionErrors.set(
            this.transaction,
            new DOMException("quota", "QuotaExceededError"),
          );
          try {
            this.transaction.abort();
          } catch {
            // The transaction may already be aborting.
          }
        };
      }
      return request;
    };
    Object.defineProperty(storePrototype, "put", {
      value: putReplacement,
      configurable: true,
      writable: true,
    });
    failureInstalled = true;
  }

  function setCommitFailureMode(mode: CommitFailureMode): void {
    failureMode = mode;
  }

  function removeCommitFailureInjection(): void {
    if (!failureInstalled) return;
    Object.defineProperty(IDBObjectStore.prototype, "put", {
      value: failureOriginal,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(IDBDatabase.prototype, "transaction", {
      value: failureOriginalTransaction,
      configurable: true,
      writable: true,
    });
    failureInstalled = false;
    failureMode = "none";
    forcedTransactionErrors = new WeakMap<IDBTransaction, DOMException>();
  }

  let recoveryFailureMode: RecoveryFailureMode = "none";
  let recoveryFailureInstalled = false;

  function blockRecoveryBoundary(label: string): void {
    console.log(`__swiftletdb_recovery_block__:${label}`);
    const until = performance.now() + 30_000;
    while (performance.now() < until) {
      // Harness-only: hold the migration task so the test can interrupt it.
    }
  }

  function setRecoveryFailure(mode: RecoveryFailureMode): void {
    if (!recoveryFailureInstalled) {
      const factoryPrototype = IDBFactory.prototype;
      const originalOpen: unknown = Reflect.get(factoryPrototype, "open");
      const originalDelete: unknown = Reflect.get(factoryPrototype, "deleteDatabase");
      const storePrototype = IDBObjectStore.prototype;
      const originalPut: unknown = Reflect.get(storePrototype, "put");
      if (
        typeof originalOpen !== "function" ||
        typeof originalDelete !== "function" ||
        typeof originalPut !== "function"
      ) {
        throw new Error("Migration recovery injection points are not available");
      }
      const recoveryName = (value: unknown): boolean =>
        typeof value === "string" && value.startsWith("koidb-recovery:");
      Object.defineProperty(factoryPrototype, "open", {
        value: function (this: IDBFactory, ...args: unknown[]): IDBOpenDBRequest {
          if (recoveryFailureMode === "open" && recoveryName(args[0])) {
            throw new DOMException("recovery open quota", "QuotaExceededError");
          }
          if (recoveryFailureMode === "open-block" && recoveryName(args[0])) {
            blockRecoveryBoundary("before-copy");
          }
          return Reflect.apply(originalOpen, this, args) as IDBOpenDBRequest;
        },
        configurable: true,
        writable: true,
      });
      Object.defineProperty(factoryPrototype, "deleteDatabase", {
        value: function (this: IDBFactory, ...args: unknown[]): IDBOpenDBRequest {
          if (recoveryFailureMode === "cleanup" && recoveryName(args[0])) {
            throw new DOMException("recovery cleanup quota", "QuotaExceededError");
          }
          if (recoveryFailureMode === "cleanup-block" && recoveryName(args[0])) {
            blockRecoveryBoundary("before-cleanup");
          }
          return Reflect.apply(originalDelete, this, args) as IDBOpenDBRequest;
        },
        configurable: true,
        writable: true,
      });
      Object.defineProperty(storePrototype, "put", {
        value: function (this: IDBObjectStore, ...args: unknown[]): IDBRequest<IDBValidKey> {
          if (
            recoveryFailureMode === "write" &&
            this.name === "backup"
          ) {
            throw new DOMException("recovery write quota", "QuotaExceededError");
          }
          if (
            recoveryFailureMode === "write-block" &&
            this.name === "backup"
          ) {
            blockRecoveryBoundary("during-copy");
          }
          return Reflect.apply(originalPut, this, args) as IDBRequest<IDBValidKey>;
        },
        configurable: true,
        writable: true,
      });
      recoveryFailureInstalled = true;
    }
    recoveryFailureMode = mode;
  }

  let midBlockOriginal: unknown;
  let midBlockInstalled = false;

  function installMidTransactionBlock(): void {
    if (midBlockInstalled) return;
    const prototype = IDBObjectStore.prototype;
    const original: unknown = Reflect.get(prototype, "put");
    if (typeof original !== "function") {
      throw new Error("IDBObjectStore.put is not available");
    }
    midBlockOriginal = original;
    let armed = true;
    const replacement = function (
      this: IDBObjectStore,
      ...args: unknown[]
    ): IDBRequest<IDBValidKey> {
      const request: IDBRequest<IDBValidKey> = Reflect.apply(
        original,
        this,
        args,
      );
      if (armed && this.name === "records") {
        armed = false;
        request.onsuccess = () => {
          Reflect.set(target, "__offlineMidTransactionBlocked", true);
          console.log("__swiftletdb_mid_transaction_blocked__");
          const until = performance.now() + 2_000;
          while (performance.now() < until) {
            // Harness-only: keep the transaction active after one request
            // succeeded so the test can kill the browser mid-transaction.
          }
        };
      }
      return request;
    };
    Object.defineProperty(prototype, "put", {
      value: replacement,
      configurable: true,
      writable: true,
    });
    midBlockInstalled = true;
  }

  function isMidTransactionBlocked(): boolean {
    return Reflect.get(target, "__offlineMidTransactionBlocked") === true;
  }

  function removeMidTransactionBlock(): void {
    if (!midBlockInstalled) return;
    Object.defineProperty(IDBObjectStore.prototype, "put", {
      value: midBlockOriginal,
      configurable: true,
      writable: true,
    });
    midBlockInstalled = false;
    Reflect.set(target, "__offlineMidTransactionBlocked", false);
  }

  let faultPutInstalled = false;
  let faultArmed = false;
  let faultBlockMs = 30_000;

  function blockFaultBoundary(label: FaultPutBoundary): void {
    Reflect.set(target, "__offlineFaultBoundary", label);
    console.log(`__swiftletdb_fault_boundary__:${label}`);
    const until = performance.now() + faultBlockMs;
    while (performance.now() < until) {
      // Harness-only: hold the page task at the requested IDB boundary so the
      // test can SIGKILL the real browser and inspect the persisted outcome.
    }
  }

  function installFaultBoundary(
    boundary: FaultPutBoundary,
    blockMs = 30_000,
  ): void {
    if (faultPutInstalled) {
      throw new Error("A fault boundary is already installed");
    }
    const prototype = IDBObjectStore.prototype;
    const original: unknown = Reflect.get(prototype, "put");
    if (typeof original !== "function") {
      throw new Error("IDBObjectStore.put is not available");
    }
    faultArmed = true;
    faultBlockMs = Math.max(1_000, Math.min(blockMs, 120_000));
    const replacement = function (
      this: IDBObjectStore,
      ...args: unknown[]
    ): IDBRequest<IDBValidKey> {
      if (
        faultArmed &&
        boundary === "before-first-record-put" &&
        this.name === "records"
      ) {
        faultArmed = false;
        blockFaultBoundary("before-first-record-put");
      }
      if (
        faultArmed &&
        boundary === "before-meta-put" &&
        this.name === "meta"
      ) {
        faultArmed = false;
        blockFaultBoundary("before-meta-put");
      }
      const request: IDBRequest<IDBValidKey> = Reflect.apply(
        original,
        this,
        args,
      );
      if (
        faultArmed &&
        boundary === "after-first-record-put" &&
        this.name === "records"
      ) {
        faultArmed = false;
        request.onsuccess = () => {
          blockFaultBoundary("after-first-record-put");
        };
      }
      if (
        faultArmed &&
        boundary === "after-meta-put" &&
        this.name === "meta"
      ) {
        faultArmed = false;
        request.onsuccess = () => {
          blockFaultBoundary("after-meta-put");
        };
      }
      return request;
    };
    Object.defineProperty(prototype, "put", {
      value: replacement,
      configurable: true,
      writable: true,
    });
    faultPutInstalled = true;
  }

  function armNotifyBlock(handle: number, blockMs = 30_000): void {
    const db = getDb(handle);
    let initial = true;
    const waitMs = Math.max(1_000, Math.min(blockMs, 120_000));
    const unsubscribe = db.collection<TestRecord>(db.collections[0]!).where({}).subscribe(() => {
      if (initial) return;
      unsubscribe();
      const settled = latestPending !== null && settledBatches.has(latestPending);
      console.log(`__swiftletdb_fault_notified__:${db.version}:settled=${String(settled)}`);
      const until = performance.now() + waitMs;
      while (performance.now() < until) {
        // Hold the page in delivery so the caller promise cannot settle.
      }
    });
    initial = false;
  }

  let commitNotificationCount = 0;
  let commitNotificationVersion: number | null = null;

  function observeCommits(handle: number, throwInListener = false): void {
    const db = getDb(handle);
    const query = db.collection<TestRecord>(db.collections[0]!).where({});
    let initial = true;
    if (throwInListener) {
      query.subscribe(() => {
        if (!initial) throw new Error("Harness-injected listener failure");
      });
    }
    query.subscribe(() => {
      if (initial) return;
      commitNotificationCount += 1;
      commitNotificationVersion = db.version;
    });
    initial = false;
  }

  function resetCommitNotifications(): void {
    commitNotificationCount = 0;
    commitNotificationVersion = null;
  }

  function commitNotifications(): OfflineCommitNotifications {
    return {
      count: commitNotificationCount,
      lastVersion: commitNotificationVersion,
    };
  }

  function applyOperations(
    transaction: OfflineTransaction,
    operations: readonly OfflineBatchOperation[],
    reads: unknown[],
  ): void {
    for (const operation of operations) {
      switch (operation.kind) {
        case "insert":
          transaction
            .collection<TestRecord>(operation.collection)
            .insert(operation.record);
          break;
        case "update":
          transaction
            .collection<TestRecord>(operation.collection)
            .update(operation.id, operation.patch);
          break;
        case "delete":
          transaction
            .collection<TestRecord>(operation.collection)
            .delete(operation.id);
          break;
        case "get":
          reads.push(
            transaction
              .collection<TestRecord>(operation.collection)
              .get(operation.id),
          );
          break;
        case "query": {
          let query = transaction
            .collection<TestRecord>(operation.collection)
            .where(operation.conditions);
          query = applyRanges(query, operation.ranges);
          if (operation.orderBy !== undefined) {
            query = query.orderBy(operation.orderBy, operation.direction ?? "asc");
          }
          if (operation.limit !== undefined) {
            query = query.limit(operation.limit);
          }
          reads.push(query.exec());
          break;
        }
        case "range": {
          let query = transaction
            .collection<TestRecord>(operation.collection)
            .range(operation.field, operation.bounds);
          if (operation.orderBy !== undefined) {
            query = query.orderBy(operation.orderBy, operation.direction ?? "asc");
          }
          if (operation.limit !== undefined) {
            query = query.limit(operation.limit);
          }
          reads.push(query.exec());
          break;
        }
        case "throw":
          throw new Error("Harness-injected batch failure");
      }
    }
  }

  let lastCompleteAt: number | null = null;
  let lastCommitLatency: OfflineCommitLatency | null = null;

  async function executeBatch(
    db: OfflineDatabase,
    operations: readonly OfflineBatchOperation[],
  ): Promise<OfflineBatchResult> {
    const reads: unknown[] = [];
    if (completionInstalled) {
      completionTransactions = [];
      lastCompleteAt = null;
      lastCommitLatency = null;
      Reflect.set(target, "__offlineCompleteFired", false);
    }
    const startedAt = performance.now();
    const result = await db.batch((transaction) => {
      applyOperations(transaction, operations, reads);
    });
    const resolvedAt = performance.now();
    commitOrderEvents.push("resolve");
    lastCommitLatency =
      lastCompleteAt === null
        ? null
        : { startedAt, completeAt: lastCompleteAt, resolvedAt };
    return {
      version: result.version,
      reads,
      completeFired: Reflect.get(target, "__offlineCompleteFired") === true,
      transactions: [...completionTransactions],
    };
  }

  interface MutableSubscriptionFacts {
    deliveries: OfflineSubscriptionDelivery[];
    errors: string[];
    writes: number;
    writeErrors: string[];
  }

  const subscriptions = new Map<
    number,
    { readonly facts: MutableSubscriptionFacts; readonly unsubscribe: () => void }
  >();
  const listenerWritePromises: Promise<unknown>[] = [];
  const subscriptionEvents: OfflineSubscriptionEvent[] = [];
  const commitOrderEvents: string[] = [];
  const closePromises = new Map<number, Promise<OfflineCallResult<null>>>();
  let nextSubscription = 1;

  function subscriptionQuery(
    db: OfflineDatabase,
    request: OfflineSubscriptionRequest,
  ) {
    let query = db
      .collection<TestRecord>(request.collection)
      .where(request.conditions ?? {});
    if (request.orderBy !== undefined) {
      query = query.orderBy(request.orderBy, request.direction ?? "asc");
    }
    if (request.limit !== undefined) {
      query = query.limit(request.limit);
    }
    return query;
  }

  function subscribe(
    handle: number,
    request: OfflineSubscriptionRequest,
  ): OfflineSubscriptionCreated {
    const db = getDb(handle);
    const id = nextSubscription;
    nextSubscription += 1;
    const facts: MutableSubscriptionFacts = {
      deliveries: [],
      errors: [],
      writes: 0,
      writeErrors: [],
    };
    let delivered = false;
    let wrote = false;

    const listener = (rows: TestRecord[]): void => {
      const initial = !delivered;
      delivered = true;
      const at = performance.now();
      const completeAt = initial ? null : lastCompleteAt;
      if (!initial) commitOrderEvents.push("notify");
      facts.deliveries.push({ rows, at, completeAt });
      subscriptionEvents.push({ id, rows, at, completeAt, initial });

      if (request.closeOnDelivery === true && !initial) {
        startClose(handle);
      }
      if (request.mutateDelivery === true) {
        if (rows.length > 0) rows[0]!["status"] = "mutated";
        rows.pop();
      }
      if (request.throwListener === true) {
        throw new Error(`subscription ${id} listener failed`);
      }

      const reentrant = request.onDeliveryWrite;
      if (
        reentrant !== undefined &&
        !wrote &&
        rows.length === reentrant.whenRows
      ) {
        wrote = true;
        facts.writes += 1;
        const write = db.batch((transaction) => {
          applyOperations(transaction, reentrant.operations, []);
        });
        listenerWritePromises.push(
          write.then(
            () => undefined,
            (error: unknown) => {
              facts.writeErrors.push(
                error instanceof Error ? error.message : String(error),
              );
            },
          ),
        );
      }
    };

    const onError = request.throwOnError === true
      ? (error: unknown): void => {
          facts.errors.push(error instanceof Error ? error.message : String(error));
          throw new Error(`subscription ${id} onError failed`);
        }
      : undefined;

    const unsubscribe = subscriptionQuery(db, request).subscribe(listener, onError);
    subscriptions.set(id, { facts, unsubscribe });
    const initial = facts.deliveries[0]?.rows ?? [];
    return { id, initial };
  }

  async function awaitListenerWrites(): Promise<void> {
    while (listenerWritePromises.length > 0) {
      const active = listenerWritePromises.splice(0);
      await Promise.all(active.map((promise) => promise.catch(() => {})));
    }
  }

  function startClose(handle: number): void {
    if (closePromises.has(handle)) return;
    const db = handles.get(handle);
    if (db === undefined) throw new Error(`Unknown offline handle ${handle}`);
    const promise = capture(async () => {
      await db.close();
      handles.delete(handle);
      closedHandles.set(handle, db);
      return null;
    });
    closePromises.set(handle, promise);
  }

  async function awaitClose(handle: number): Promise<OfflineCallResult<null>> {
    const promise = closePromises.get(handle);
    if (promise === undefined) {
      throw new Error(`Close was not started for handle ${handle}`);
    }
    return await promise;
  }

  interface BatchSubscribeProbe {
    calls: number;
    unsubscribe: (() => void) | undefined;
  }

  const batchSubscribeProbes = new Map<number, BatchSubscribeProbe>();
  let nextBatchProbe = 1;

  async function subscribeInsideBatch(
    handle: number,
    operations: readonly OfflineBatchOperation[],
    request: OfflineSubscriptionRequest,
  ): Promise<OfflineBatchSubscribeResult> {
    const db = getDb(handle);
    const probeId = nextBatchProbe;
    nextBatchProbe += 1;
    const probe: BatchSubscribeProbe = { calls: 0, unsubscribe: undefined };
    batchSubscribeProbes.set(probeId, probe);
    let caught = false;
    try {
      await db.batch((transaction) => {
        applyOperations(transaction, operations, []);
        try {
          probe.unsubscribe = subscriptionQuery(db, request).subscribe(() => {
            probe.calls += 1;
          });
        } catch {
          caught = true;
        }
      });
      return { probe: probeId, outcome: "resolved", caught };
    } catch {
      return { probe: probeId, outcome: "rejected", caught };
    }
  }

  const pendingBatches = new Map<number, Promise<OfflineBatchResult>>();
  const settledBatches = new Set<number>();
  let latestPending: number | null = null;
  const retainedCollections = new Map<number, OfflineCollection<TestRecord>>();
  let nextPending = 1;
  let nextRetained = 1;

  function beginBatch(
    db: OfflineDatabase,
    operations: readonly OfflineBatchOperation[],
  ): number {
    const pending = nextPending;
    nextPending += 1;
    const promise = executeBatch(db, operations);
    promise.catch(() => {});
    pendingBatches.set(pending, promise);
    latestPending = pending;
    void promise.then(
      () => settledBatches.add(pending),
      () => settledBatches.add(pending),
    );
    return pending;
  }

  function batchSettled(pending: number): boolean {
    if (!pendingBatches.has(pending) && !settledBatches.has(pending)) {
      throw new Error(`Unknown pending batch ${pending}`);
    }
    return settledBatches.has(pending);
  }

  async function finishBatch(pending: number): Promise<OfflineBatchResult> {
    const promise = pendingBatches.get(pending);
    if (promise === undefined) {
      throw new Error(`Unknown pending batch ${pending}`);
    }
    pendingBatches.delete(pending);
    return await promise;
  }

  function runQuery(
    handle: number,
    request: OfflineQueryRequest,
  ): readonly unknown[] {
    let query = getDb(handle)
      .collection<TestRecord>(request.collection)
      .where(request.conditions ?? {});
    query = applyRanges(query, request.ranges);
    if (request.orderBy !== undefined) {
      query = query.orderBy(request.orderBy, request.direction ?? "asc");
    }
    if (request.limit !== undefined) {
      query = query.limit(request.limit);
    }
    return query.exec();
  }

  function runCollectionRange(
    handle: number,
    request: OfflineCollectionRangeRequest,
  ): readonly unknown[] {
    let query = getDb(handle)
      .collection<TestRecord>(request.collection)
      .range(request.field, request.bounds);
    if (request.orderBy !== undefined) {
      query = query.orderBy(request.orderBy, request.direction ?? "asc");
    }
    if (request.limit !== undefined) {
      query = query.limit(request.limit);
    }
    return query.exec();
  }

  target.__swiftletdbOffline = {
    probe() {
      return api.probeOfflineSupport();
    },

    async create(options) {
      return capture(async () => {
        const db = await api.createOfflineDb(options);
        const handle = nextHandle;
        nextHandle += 1;
        handles.set(handle, db);
        return { handle, info: describe(db) };
      });
    },

    async open(options) {
      return capture(async () => {
        const db = await api.openOfflineDb(options);
        const handle = nextHandle;
        nextHandle += 1;
        handles.set(handle, db);
        return { handle, info: describe(db) };
      });
    },

    async restore(request) {
      return capture(async () => {
        const db = await api.restoreBackup(request.backup, {
          name: request.name,
        });
        const handle = nextHandle;
        nextHandle += 1;
        handles.set(handle, db);
        return { handle, info: describe(db) };
      });
    },

    exportBackup(handle) {
      return capture(() => getDb(handle).exportBackup());
    },

    recovery(name) {
      return capture(() => api.readMigrationRecovery(name));
    },

    clearRecovery(name) {
      return capture(async () => {
        await api.clearMigrationRecovery(name);
        return null;
      });
    },

    resetTransactions() {
      return capture(() => {
        completionTransactions = [];
        Reflect.set(target, "__offlineCompleteFired", false);
        return null;
      });
    },

    transactions() {
      return capture(() => [...completionTransactions]);
    },

    async close(handle) {
      return capture(async () => {
        const db = handles.get(handle);
        if (db === undefined) throw new Error(`Unknown offline handle ${handle}`);
        await db.close();
        handles.delete(handle);
        closedHandles.set(handle, db);
        return null;
      });
    },

    startClose(handle) {
      return capture(() => {
        startClose(handle);
        return null;
      });
    },

    awaitClose(handle) {
      return awaitClose(handle);
    },

    subscribe(handle, request) {
      return capture(() => subscribe(handle, request));
    },

    unsubscribe(subscription) {
      return capture(() => {
        const entry = subscriptions.get(subscription);
        if (entry === undefined) {
          throw new Error(`Unknown subscription ${subscription}`);
        }
        entry.unsubscribe();
        return null;
      });
    },

    subscriptionFacts(subscription) {
      return capture(() => {
        const entry = subscriptions.get(subscription);
        if (entry === undefined) {
          throw new Error(`Unknown subscription ${subscription}`);
        }
        return entry.facts;
      });
    },

    subscriptionEvents() {
      return capture(() => [...subscriptionEvents]);
    },

    clearSubscriptionEvents() {
      return capture(() => {
        subscriptionEvents.length = 0;
        return null;
      });
    },

    awaitListenerWrites() {
      return capture(async () => {
        await awaitListenerWrites();
        return null;
      });
    },

    lastCommitLatency() {
      return capture(() => lastCommitLatency);
    },

    subscribeInsideBatch(handle, operations, request) {
      return capture(() => subscribeInsideBatch(handle, operations, request));
    },

    batchSubscribeProbe(probe) {
      return capture(() => {
        const entry = batchSubscribeProbes.get(probe);
        if (entry === undefined) {
          throw new Error(`Unknown batch subscribe probe ${probe}`);
        }
        return { calls: entry.calls, subscribed: entry.unsubscribe !== undefined };
      });
    },

    clearCommitOrderEvents() {
      return capture(() => {
        commitOrderEvents.length = 0;
        return null;
      });
    },

    commitOrderEvents() {
      return capture(() => [...commitOrderEvents]);
    },

    seedMeta(request) {
      return capture(async () => {
        await seedMeta(request);
        return null;
      });
    },

    seedRecords(request) {
      return capture(async () => {
        await seedRecords(request);
        return null;
      });
    },

    seedRawRecord(request) {
      return capture(async () => {
        await seedRawRecord(request);
        return null;
      });
    },

    readRawRecord(request) {
      return capture(() => readRawRecord(request));
    },

    loadRecords(request) {
      return capture(() => loadRecords(request));
    },

    recordCount(name) {
      return capture(() => countRecords(name));
    },

    readMeta(name) {
      return capture(() => readMeta(name));
    },

    bumpMetaVersion(name) {
      return capture(async () => {
        await bumpMetaVersion(name);
        return null;
      });
    },

    read(handle, collection, id) {
      return capture(() => getDb(handle).collection<TestRecord>(collection).get(id));
    },

    query(handle, request) {
      return capture(() => runQuery(handle, request));
    },

    collectionRange(handle, request) {
      return capture(() => runCollectionRange(handle, request));
    },

    version(handle) {
      return capture(() => getDb(handle).version);
    },

    batch(handle, operations) {
      return capture(() => executeBatch(getDb(handle), operations));
    },

    startBatch(handle, operations, observe) {
      return capture(() => {
        const db = getDb(handle);
        const pending = beginBatch(db, operations);
        const before =
          observe === undefined
            ? undefined
            : db.collection<TestRecord>(observe.collection).get(observe.id);
        return { pending, before };
      });
    },

    startBatchBlocking(handle, operations) {
      return capture(() => {
        const db = getDb(handle);
        const pending = beginBatch(db, operations);
        const until = performance.now() + 2_000;
        while (performance.now() < until) {
          // Harness-only: keep the page task active so the batch callback
          // cannot run before the test kills the browser.
        }
        return pending;
      });
    },

    awaitBatch(pending) {
      return capture(() => finishBatch(pending));
    },

    batchSettled(pending) {
      return capture(() => batchSettled(pending));
    },

    checkFailedBatchHandles(handle) {
      return capture(async () => {
        const failure = new Error("callback failed");
        const useHandles: Array<() => unknown> = [];
        try {
          await getDb(handle).batch((transaction) => {
            const collection = transaction.collection<TestRecord>("orders");
            const query = collection.where({});
            collection.insert({ id: "never-committed" });
            useHandles.push(
              () => transaction.collection("orders"),
              () => collection.get("never-committed"),
              () => query.exec(),
            );
            throw failure;
          });
        } catch (error) {
          if (error !== failure) throw error;
        }
        for (const use of useHandles) {
          try {
            use();
          } catch (error) {
            if (error instanceof Error && /no longer active/.test(error.message)) continue;
            throw error;
          }
          throw new Error("Failed batch left a handle active");
        }
        return null;
      });
    },

    batchThenable(handle) {
      return capture(async () => {
        await getDb(handle).batch(() => {
          const rejected = Promise.reject(new Error("returned promise rejected"));
          rejected.catch = () => { throw new Error("overridden catch"); };
          return rejected;
        });
        return null;
      });
    },

    installCompletionProbe() {
      return capture(() => {
        installCompletionProbe();
        return null;
      });
    },

    removeCompletionProbe() {
      return capture(() => {
        removeCompletionProbe();
        return null;
      });
    },

    armCompleteBlock() {
      return capture(() => {
        armCompleteBlock();
        return null;
      });
    },

    isCompleteBlocked() {
      return capture(() => isCompleteBlocked());
    },

    releaseCompleteBlock() {
      return capture(() => {
        releaseCompleteBlock();
        return null;
      });
    },

    setDurabilityOverride(durability) {
      return capture(() => {
        setDurabilityOverride(durability);
        return null;
      });
    },

    installCommitFailureInjection() {
      return capture(() => {
        installCommitFailureInjection();
        return null;
      });
    },

    setCommitFailureMode(mode) {
      return capture(() => {
        setCommitFailureMode(mode);
        return null;
      });
    },

    removeCommitFailureInjection() {
      return capture(() => {
        removeCommitFailureInjection();
        return null;
      });
    },

    setRecoveryFailure(mode) {
      return capture(() => {
        setRecoveryFailure(mode);
        return null;
      });
    },

    installMidTransactionBlock() {
      return capture(() => {
        installMidTransactionBlock();
        return null;
      });
    },

    isMidTransactionBlocked() {
      return capture(() => isMidTransactionBlocked());
    },

    removeMidTransactionBlock() {
      return capture(() => {
        removeMidTransactionBlock();
        return null;
      });
    },

    installFaultBoundary(boundary, blockMs) {
      return capture(() => {
        installFaultBoundary(boundary, blockMs);
        return null;
      });
    },

    armNotifyBlock(handle, blockMs) {
      return capture(() => {
        armNotifyBlock(handle, blockMs);
        return null;
      });
    },

    observeCommits(handle, throwInListener) {
      return capture(() => {
        observeCommits(handle, throwInListener);
        return null;
      });
    },

    resetCommitNotifications() {
      return capture(() => {
        resetCommitNotifications();
        return null;
      });
    },

    commitNotifications() {
      return capture(() => commitNotifications());
    },

    batchClosedCatch(handle) {
      return capture(async () => {
        const promise = getDb(handle).batch(() => undefined);
        try {
          await promise;
          return "resolved";
        } catch {
          return "rejected";
        }
      });
    },

    retainCollection(handle, collection) {
      return capture(() => {
        const retained = nextRetained;
        nextRetained += 1;
        retainedCollections.set(
          retained,
          getDb(handle).collection<TestRecord>(collection),
        );
        return retained;
      });
    },

    readRetained(retained, id) {
      return capture(() => {
        const collection = retainedCollections.get(retained);
        if (collection === undefined) {
          throw new Error(`Unknown retained collection ${retained}`);
        }
        return collection.get(id);
      });
    },

    queryRetained(retained, request) {
      return capture(() => {
        const collection = retainedCollections.get(retained);
        if (collection === undefined) {
          throw new Error(`Unknown retained collection ${retained}`);
        }
        let query = collection.where(request.conditions ?? {});
        query = applyRanges(query, request.ranges);
        if (request.orderBy !== undefined) {
          query = query.orderBy(request.orderBy, request.direction ?? "asc");
        }
        if (request.limit !== undefined) {
          query = query.limit(request.limit);
        }
        return query.exec();
      });
    },

    strictWriteSeam(request) {
      return strictWriteSeam(request);
    },

    attemptSeam(request) {
      return attemptSeam(request);
    },

    async listDbs() {
      const databases = await indexedDB.databases();
      const names: string[] = [];
      for (const database of databases) {
        if (typeof database.name === "string") names.push(database.name);
      }
      return names;
    },

    async errorClassFacts() {
      const samples: Array<readonly [string, Error & { readonly code: string }]> = [
        ["OfflineCapabilityError", new api.OfflineCapabilityError("probe")],
        ["OfflinePermissionError", new api.OfflinePermissionError("probe")],
        ["OfflineBusyError", new api.OfflineBusyError("probe")],
        ["OfflineNotFoundError", new api.OfflineNotFoundError("probe")],
        ["OfflineAlreadyExistsError", new api.OfflineAlreadyExistsError("probe")],
        ["OfflineFormatTooNewError", new api.OfflineFormatTooNewError("probe")],
        ["OfflineCorruptionError", new api.OfflineCorruptionError("probe")],
        ["OfflineQuotaError", new api.OfflineQuotaError("probe")],
        ["OfflineConflictError", new api.OfflineConflictError("probe")],
      ];
      return samples.map(([name, error]) => ({
        name,
        code: error.code,
        extendsBase: error instanceof api.OfflineError,
        isError: error instanceof Error,
      }));
    },
  };
}
