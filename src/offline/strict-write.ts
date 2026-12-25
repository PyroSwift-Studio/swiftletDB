import { consumeThenable, isThenable } from "../thenable.js";
import { OfflineCorruptionError, toOfflineError } from "./errors.js";

export interface StrictWriteContext {
  readonly transaction: IDBTransaction;
  store(name: string): IDBObjectStore;
  onSuccess<T>(
    request: IDBRequest<T>,
    callback: (value: T, request: IDBRequest<T>) => void,
  ): void;
}

export interface StrictWriteOptions {
  readonly complete?: () => void;
}

/**
 * A thenable returned by internal code is a programming error, not a storage
 * failure: it is surfaced raw (like `db.batch`) instead of becoming an
 * `OfflineError`.
 */
class ThenableReturnError extends Error {}

/**
 * Run one strict `readwrite` transaction whose body issues its requests and
 * settles once: a body or `onSuccess` throw aborts and rejects with that error,
 * a request failure rejects with it unless a body error was recorded first, and
 * the `complete` hook runs only after the browser committed.
 */
export function runStrictWrite(
  db: IDBDatabase,
  stores: string | readonly string[],
  body: (context: StrictWriteContext) => void,
  options?: StrictWriteOptions,
): Promise<void> {
  let transaction: IDBTransaction;
  try {
    transaction = db.transaction(
      typeof stores === "string" ? stores : [...stores],
      "readwrite",
      { durability: "strict" },
    );
  } catch (error) {
    return Promise.reject(toOfflineError(error));
  }

  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let primary: unknown;
    let requestError: unknown;

    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      reject(
        error instanceof ThenableReturnError ? error : toOfflineError(error),
      );
    };

    const settleError = (): void => {
      fail(
        primary ??
          requestError ??
          transaction.error ??
          new OfflineCorruptionError("Strict write transaction failed"),
      );
    };

    const abortWith = (error: unknown): void => {
      primary ??= error;
      try {
        transaction.abort();
      } catch {
        // The transaction may already be aborting.
      }
      settleError();
    };

    const assertNotThenable = (value: unknown, label: string): void => {
      if (!isThenable(value)) return;
      consumeThenable(value, () => {});
      throw new ThenableReturnError(`${label} must not return a thenable`);
    };

    transaction.onerror = (event) => {
      const target: unknown = event.target;
      // An AbortError only reports that the transaction aborted; the cause is
      // the transaction's own error, which takes precedence below.
      if (target instanceof IDBRequest && target.error?.name !== "AbortError") {
        requestError ??= target.error;
      }
      settleError();
    };
    transaction.onabort = () => settleError();
    transaction.oncomplete = () => {
      if (settled) return;
      settled = true;
      const complete = options?.complete;
      if (complete !== undefined) {
        try {
          complete();
        } catch (error) {
          console.error(
            "[swiftletdb] strict-write complete hook failed after commit",
            error,
          );
        }
      }
      resolve();
    };

    const context: StrictWriteContext = {
      transaction,
      store(name: string): IDBObjectStore {
        return transaction.objectStore(name);
      },
      onSuccess<T>(
        request: IDBRequest<T>,
        callback: (value: T, request: IDBRequest<T>) => void,
      ): void {
        request.onsuccess = () => {
          try {
            const value: unknown = callback(request.result, request);
            assertNotThenable(value, "onSuccess callback");
          } catch (error) {
            abortWith(error);
          }
        };
      },
    };

    try {
      const value: unknown = body(context);
      assertNotThenable(value, "runStrictWrite body");
    } catch (error) {
      abortWith(error);
    }
  });
}
