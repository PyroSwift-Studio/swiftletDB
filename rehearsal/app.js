import {
  clearMigrationRecovery,
  createOfflineDb,
  openOfflineDb,
  probeOfflineSupport,
  readMigrationRecovery,
  restoreBackup,
} from "swiftletdb/offline";

const $ = (id) => document.getElementById(id);

const state = {
  support: null,
  db: null,
  dbName: "",
  secondaryCollection: "inventory",
  connectionState: "idle",
  lastError: null,
  lastAttempt: null,
  pending: [],
  saving: false,
  unsubs: [],
  subscription: {
    orders: { deliveries: 0, lastVersion: null, rows: [], error: null },
    inventory: { deliveries: 0, lastVersion: null, rows: [], error: null },
  },
  lastSave: null,
  lastExport: null,
  lastRestore: null,
  acknowledged: [],
};

function formatError(error) {
  if (error !== null && typeof error === "object") {
    return {
      name: typeof error.name === "string" ? error.name : "Error",
      code: typeof error.code === "string" ? error.code : "unknown",
      message: typeof error.message === "string" ? error.message : String(error),
    };
  }
  return { name: "Error", code: "unknown", message: String(error) };
}

function clone(value) {
  return value === undefined ? null : JSON.parse(JSON.stringify(value));
}

function nowIso() {
  return new Date().toISOString();
}

function safeVersion() {
  try {
    return state.db === null ? null : state.db.version;
  } catch {
    return null;
  }
}

function databaseName() {
  return $("db-name").value.trim();
}

function setConnection(kind, message, error = null) {
  state.connectionState = kind;
  state.lastError = error;
  const status = $("connection-status");
  status.dataset.state = kind;
  status.textContent = message;
  $("retry").hidden = kind !== "busy";
  $("workspace").hidden = state.db === null;
  const blocked = state.db !== null || kind === "opening";
  $("create").disabled = blocked;
  $("open").disabled = blocked;
}

function setSave(kind, message, code = "") {
  const status = $("save-status");
  status.dataset.state = kind;
  status.dataset.code = code;
  status.textContent = message;
}

function setExport(kind, message, code = "") {
  const status = $("export-status");
  status.dataset.state = kind;
  status.dataset.code = code;
  status.textContent = message;
}

function setRestore(kind, message, code = "") {
  const status = $("restore-status");
  status.dataset.state = kind;
  status.dataset.code = code;
  status.textContent = message;
}

function renderNetwork() {
  const status = $("network-status");
  status.dataset.state = navigator.onLine ? "online" : "offline";
  status.textContent = navigator.onLine ? "online" : "offline";
}

function renderSupport() {
  const support = state.support;
  const values = {
    "support-indexeddb": support.indexedDB,
    "support-locks": support.locks,
    "support-persist": support.persistApi,
    "support-strict": support.strictDurability,
    "support-checksum": support.checksum,
    "support-persisted": support.persisted,
  };
  for (const [id, value] of Object.entries(values)) {
    $(id).textContent =
      value === null ? "unknown" : value === true ? "yes" : "no";
    $(id).dataset.state =
      value === true ? "yes" : value === false ? "no" : "unknown";
  }
}

function renderMeta() {
  const version = safeVersion();
  $("db-meta").textContent =
    state.db === null
      ? "No database open."
      : `"${state.db.name}" · ${state.db.dbId} · format ${state.db.formatVersion} · version ${version}`;
  $("db-version").textContent = version === null ? "—" : String(version);
  $("orders-delivery").textContent = String(state.subscription.orders.deliveries);
  $("orders-delivery-version").textContent =
    state.subscription.orders.lastVersion === null
      ? "—"
      : String(state.subscription.orders.lastVersion);
  $("inventory-delivery").textContent = String(
    state.subscription.inventory.deliveries,
  );
  $("inventory-label").textContent = state.secondaryCollection ?? "inventory";
}

function orderRow(record) {
  const row = document.createElement("tr");
  row.dataset.id = String(record.id);
  const cells = [
    String(record.id),
    String(record.status),
    String(record.amount),
    record.note === null ? "" : String(record.note),
  ];
  for (const value of cells) {
    const cell = document.createElement("td");
    cell.textContent = value;
    row.append(cell);
  }
  const actions = document.createElement("td");
  const edit = document.createElement("button");
  edit.type = "button";
  edit.textContent = "Edit";
  edit.dataset.action = "edit-order";
  edit.dataset.id = String(record.id);
  actions.append(edit);
  row.append(actions);
  return row;
}

function renderOrders() {
  const body = $("orders-body");
  body.replaceChildren();
  for (const record of state.subscription.orders.rows) {
    body.append(orderRow(record));
  }
  const error = state.subscription.orders.error;
  $("orders-error").textContent = error === null ? "" : `${error.name} (${error.code}): ${error.message}`;
  $("orders-error").dataset.state = error === null ? "none" : "error";
}

function renderInventory() {
  const body = $("inventory-body");
  body.replaceChildren();
  for (const record of state.subscription.inventory.rows) {
    const row = document.createElement("tr");
    row.dataset.id = String(record.id);
    for (const value of [String(record.id), String(record.quantity)]) {
      const cell = document.createElement("td");
      cell.textContent = value;
      row.append(cell);
    }
    const actions = document.createElement("td");
    const edit = document.createElement("button");
    edit.type = "button";
    edit.textContent = "Edit";
    edit.dataset.action = "edit-inventory";
    edit.dataset.id = String(record.id);
    actions.append(edit);
    row.append(actions);
    body.append(row);
  }
  const error = state.subscription.inventory.error;
  $("inventory-error").textContent =
    error === null ? "" : `${error.name} (${error.code}): ${error.message}`;
  $("inventory-error").dataset.state = error === null ? "none" : "error";
}

function renderPending() {
  const list = $("pending-list");
  list.replaceChildren();
  if (state.pending.length === 0) {
    const item = document.createElement("li");
    item.textContent = "No staged edits.";
    list.append(item);
  } else {
    for (const edit of state.pending) {
      const item = document.createElement("li");
      item.textContent =
        edit.collection === "orders"
          ? `orders ${edit.kind}: ${String(edit.id)} → status ${edit.record?.status ?? edit.patch?.status}, amount ${edit.record?.amount ?? edit.patch?.amount}`
          : `inventory ${edit.kind}: ${String(edit.id)} → quantity ${edit.record?.quantity ?? edit.patch?.quantity}`;
      list.append(item);
    }
  }
  $("save").disabled = state.db === null || state.saving || state.pending.length === 0;
  $("discard").disabled = state.saving || state.pending.length === 0;
}

function stagePending(entry) {
  if (state.saving) return;
  const index = state.pending.findIndex(
    (item) => item.collection === entry.collection && item.id === entry.id,
  );
  if (index === -1) state.pending.push(entry);
  else state.pending[index] = entry;
  renderPending();
}

function stageOrder() {
  if (state.db === null || state.saving) return;
  const id = $("order-id").value.trim();
  const status = $("order-status").value;
  const amount = Number($("order-amount").value);
  const note = $("order-note").value.trim();
  if (id.length === 0) {
    setSave("error", "Order id is required.", "validation");
    return;
  }
  if (!Number.isFinite(amount)) {
    setSave("error", "Order amount must be a finite number.", "validation");
    return;
  }
  const record = { id, status, amount, note: note.length === 0 ? null : note };
  let existing;
  try {
    existing = state.db.collection("orders").get(id);
  } catch (error) {
    setSave("error", `Could not read order: ${formatError(error).message}`, "read");
    return;
  }
  stagePending(
    existing === undefined
      ? { collection: "orders", id, kind: "insert", record }
      : {
          collection: "orders",
          id,
          kind: "update",
          patch: { status, amount, note: record.note },
        },
  );
  setSave("idle", `Staged ${existing === undefined ? "insert" : "update"} for order ${id}.`);
}

function stageInventory() {
  if (state.db === null || state.saving) return;
  const collection = state.secondaryCollection;
  if (collection === null) {
    setSave("error", "This database has no inventory collection.", "validation");
    return;
  }
  const id = $("inventory-id").value.trim();
  const quantity = Number($("inventory-quantity").value);
  if (id.length === 0) {
    setSave("error", "Inventory id is required.", "validation");
    return;
  }
  if (!Number.isSafeInteger(quantity) || quantity < 0) {
    setSave("error", "Inventory quantity must be a non-negative safe integer.", "validation");
    return;
  }
  let existing;
  try {
    existing = state.db.collection(collection).get(id);
  } catch (error) {
    setSave("error", `Could not read inventory: ${formatError(error).message}`, "read");
    return;
  }
  stagePending(
    existing === undefined
      ? { collection, id, kind: "insert", record: { id, quantity } }
      : { collection, id, kind: "update", patch: { quantity } },
  );
  setSave("idle", `Staged ${existing === undefined ? "insert" : "update"} for inventory ${id}.`);
}

async function saveBatch() {
  if (state.db === null || state.saving || state.pending.length === 0) return;
  const db = state.db;
  const edits = state.pending.slice();
  state.saving = true;
  renderPending();
  const startedAt = nowIso();
  state.lastSave = {
    state: "saving",
    edits: clone(edits),
    startedAt,
    promiseResolvedAt: null,
    savedShownAt: null,
    version: null,
    error: null,
  };
  setSave("saving", "Saving batch…");
  try {
    const result = await db.batch((tx) => {
      for (const edit of edits) {
        const collection = tx.collection(edit.collection);
        if (edit.kind === "insert") {
          collection.insert(edit.record);
        } else if (!collection.update(edit.id, edit.patch)) {
          throw new Error(`Staged update missed ${edit.collection} ${String(edit.id)}`);
        }
      }
    });
    const promiseResolvedAt = nowIso();
    state.pending = state.pending.filter((item) => !edits.includes(item));
    const version = result.version;
    state.lastSave = {
      state: "saved",
      edits: clone(edits),
      startedAt,
      promiseResolvedAt,
      savedShownAt: null,
      version,
      error: null,
    };
    setSave("saved", `Saved at version ${version}.`);
    state.lastSave.savedShownAt = nowIso();
    state.acknowledged.push({
      version,
      edits: clone(edits),
      promiseResolvedAt,
      savedShownAt: state.lastSave.savedShownAt,
    });
    renderPending();
    renderMeta();
  } catch (error) {
    const failure = formatError(error);
    state.lastSave = {
      state: "error",
      edits: clone(edits),
      startedAt,
      promiseResolvedAt: null,
      savedShownAt: null,
      version: null,
      error: failure,
    };
    setSave(
      "error",
      `Save failed (${failure.code}): ${failure.message}`,
      failure.code,
    );
  } finally {
    state.saving = false;
    renderPending();
  }
}

function triggerDownload(backup, json) {
  const blob = new Blob([json], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `swiftletdb-${backup.database.name}-v${backup.database.version}.json`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

async function exportBackup() {
  if (state.db === null) return;
  setExport("working", "Exporting a committed backup…");
  try {
    const backup = await state.db.exportBackup();
    const json = JSON.stringify(backup, null, 2);
    triggerDownload(backup, json);
    state.lastExport = {
      version: backup.database.version,
      exportedAt: backup.exportedAt,
      bytes: json.length,
      checksum: backup.checksum.value,
      records: backup.records.length,
      at: nowIso(),
    };
    setExport("done", `Exported version ${backup.database.version} (${backup.records.length} records).`);
  } catch (error) {
    const failure = formatError(error);
    setExport("error", `Export failed (${failure.code}): ${failure.message}`, failure.code);
  }
}

function detachSubscriptions() {
  for (const unsubscribe of state.unsubs) {
    try {
      unsubscribe();
    } catch {
      // The handle may already be closed.
    }
  }
  state.unsubs = [];
  state.db = null;
  state.secondaryCollection = "inventory";
  $("export").disabled = true;
  state.subscription = {
    orders: { deliveries: 0, lastVersion: null, rows: [], error: null },
    inventory: { deliveries: 0, lastVersion: null, rows: [], error: null },
  };
}

function reportSubscriptionError(collection, error) {
  const failure = formatError(error);
  state.subscription[collection].error = failure;
  if (collection === "orders") renderOrders();
  else renderInventory();
}

function attach(db) {
  detachSubscriptions();
  state.db = db;
  state.dbName = db.name;
  state.pending = [];
  state.lastSave = null;
  renderPending();

  const orders = db.collection("orders");
  state.unsubs.push(
    orders
      .where({})
      .orderBy("amount", "desc")
      .limit(50)
      .subscribe(
        (rows) => {
          state.subscription.orders.deliveries += 1;
          state.subscription.orders.lastVersion = safeVersion();
          state.subscription.orders.rows = rows.map((row) => ({ ...row }));
          state.subscription.orders.error = null;
          renderOrders();
          renderMeta();
        },
        (error) => reportSubscriptionError("orders", error),
      ),
  );

  const secondary = db.collections.find((name) => name !== "orders") ?? null;
  state.secondaryCollection = secondary;
  $("inventory-label").textContent = secondary ?? "inventory";
  if (secondary !== null) {
    const inventory = db.collection(secondary);
    state.unsubs.push(
      inventory
        .where({})
        .orderBy("id", "asc")
        .subscribe(
          (rows) => {
            state.subscription.inventory.deliveries += 1;
            state.subscription.inventory.lastVersion = safeVersion();
            state.subscription.inventory.rows = rows.map((row) => ({ ...row }));
            state.subscription.inventory.error = null;
            renderInventory();
            renderMeta();
          },
          (error) => reportSubscriptionError("inventory", error),
        ),
    );
  } else {
    renderInventory();
  }

  $("workspace").hidden = false;
  $("export").disabled = false;
  renderMeta();
  renderOrders();
  renderInventory();
}

function rememberAttempt(mode, name) {
  state.lastAttempt = { mode, name };
}

async function createDatabase() {
  const name = databaseName();
  if (name.length === 0) {
    setConnection("error", "Database name is required.");
    return;
  }
  rememberAttempt("create", name);
  setConnection("opening", `Creating "${name}"…`);
  try {
    const db = await createOfflineDb({
      name,
      collections: ["orders", "inventory"],
    });
    attach(db);
    setConnection("created", `Created "${db.name}" (${db.dbId}).`);
  } catch (error) {
    handleConnectionError(error, "create", name);
  }
}

async function openDatabase() {
  const name = databaseName();
  if (name.length === 0) {
    setConnection("error", "Database name is required.");
    return;
  }
  rememberAttempt("open", name);
  setConnection("opening", `Opening "${name}"…`);
  try {
    const db = await openOfflineDb({ name });
    attach(db);
    setConnection("open", `Opened "${db.name}" (${db.dbId}) at version ${db.version}.`);
  } catch (error) {
    handleConnectionError(error, "open", name);
  }
}

function handleConnectionError(error, mode, name) {
  const failure = formatError(error);
  if (failure.code === "busy") {
    setConnection(
      "busy",
      `"${name}" is open in another tab. Close that tab, then retry. Nothing was taken over.`,
      failure,
    );
    return;
  }
  if (failure.code === "not_found") {
    setConnection(
      "error",
      `"${name}" was not found. Create it first, or restore a backup. Do not create it by accident if you expected existing data.`,
      failure,
    );
    return;
  }
  if (failure.code === "permission") {
    setConnection(
      "error",
      "The browser denied persistent storage. Offline single-copy mode is unavailable; no database was created.",
      failure,
    );
    return;
  }
  if (failure.code === "format_too_new") {
    setConnection(
      "error",
      "This database uses a newer format than this client. Update the application; do not overwrite or recreate it.",
      failure,
    );
    return;
  }
  if (failure.code === "corruption") {
    setConnection(
      "error",
      "The database failed integrity checks. Keep the site data, export if possible, and restore a backup; do not auto-repair.",
      failure,
    );
    return;
  }
  if (failure.code === "already_exists") {
    setConnection(
      "error",
      `"${name}" already exists. Open it instead of creating, or choose another name.`,
      failure,
    );
    return;
  }
  setConnection("error", `${mode === "create" ? "Create" : "Open"} failed (${failure.code}): ${failure.message}`, failure);
}

async function retryTakeover() {
  if (state.lastAttempt === null) return;
  if (state.lastAttempt.mode === "create") await createDatabase();
  else await openDatabase();
}

async function restoreFromBackup() {
  const file = $("restore-file").files?.[0];
  const name = $("restore-name").value.trim();
  if (file === undefined) {
    setRestore("error", "Choose a backup JSON file first.", "validation");
    return;
  }
  if (name.length === 0) {
    setRestore("error", "Destination database name is required.", "validation");
    return;
  }
  setRestore("working", "Validating the backup and restoring into a new database…");
  try {
    const text = await file.text();
    const restored = await restoreBackup(text, { name });
    const previous = state.db;
    detachSubscriptions();
    if (previous !== null) {
      try {
        await previous.close();
      } catch {
        // The restored handle is independent; report only the successful switch.
      }
    }
    attach(restored);
    state.lastRestore = {
      name: restored.name,
      dbId: restored.dbId,
      version: restored.version,
      at: nowIso(),
    };
    setRestore("done", `Restored "${restored.name}" (${restored.dbId}) at version ${restored.version}.`);
    setConnection("restored", `Restored "${restored.name}" at version ${restored.version}.`);
    $("db-name").value = restored.name;
  } catch (error) {
    const failure = formatError(error);
    setRestore("error", `Restore failed (${failure.code}): ${failure.message}`, failure.code);
  }
}

function editOrder(id) {
  if (state.db === null) return;
  const record = state.db.collection("orders").get(id);
  if (record === undefined) return;
  $("order-id").value = String(record.id);
  $("order-status").value = record.status;
  $("order-amount").value = String(record.amount);
  $("order-note").value = record.note === null ? "" : record.note;
}

function editInventory(id) {
  if (state.db === null || state.secondaryCollection === null) return;
  const record = state.db.collection(state.secondaryCollection).get(id);
  if (record === undefined) return;
  $("inventory-id").value = String(record.id);
  $("inventory-quantity").value = String(record.quantity);
}

function wire() {
  $("create").addEventListener("click", () => void createDatabase());
  $("open").addEventListener("click", () => void openDatabase());
  $("retry").addEventListener("click", () => void retryTakeover());
  $("stage-order").addEventListener("click", stageOrder);
  $("stage-inventory").addEventListener("click", stageInventory);
  $("save").addEventListener("click", () => void saveBatch());
  $("discard").addEventListener("click", () => {
    if (state.saving) return;
    state.pending = [];
    renderPending();
    setSave("idle", "Discarded staged edits.");
  });
  $("export").addEventListener("click", () => void exportBackup());
  $("restore-button").addEventListener("click", () => void restoreFromBackup());
  $("orders-body").addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (target.dataset.action === "edit-order" && target.dataset.id !== undefined) {
      editOrder(target.dataset.id);
    }
  });
  $("inventory-body").addEventListener("click", (event) => {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    if (target.dataset.action === "edit-inventory" && target.dataset.id !== undefined) {
      editInventory(target.dataset.id);
    }
  });
  window.addEventListener("online", renderNetwork);
  window.addEventListener("offline", renderNetwork);
}

async function snapshot() {
  let persisted = null;
  try {
    persisted = await navigator.storage.persisted();
  } catch {
    persisted = null;
  }
  let db = null;
  if (state.db !== null) {
    try {
      db = {
        name: state.db.name,
        dbId: state.db.dbId,
        formatVersion: state.db.formatVersion,
        version: state.db.version,
        collections: [...state.db.collections],
      };
    } catch (error) {
      db = { error: formatError(error) };
    }
  }
  return {
    ready: true,
    support: clone(state.support),
    persisted,
    online: navigator.onLine,
    connection: {
      state: state.connectionState,
      name: state.dbName,
      error: clone(state.lastError),
    },
    db: clone(db),
    secondaryCollection: state.secondaryCollection,
    pending: clone(state.pending),
    saving: state.saving,
    lastSave: clone(state.lastSave),
    lastExport: clone(state.lastExport),
    lastRestore: clone(state.lastRestore),
    acknowledged: clone(state.acknowledged),
    subscription: clone(state.subscription),
  };
}

async function start() {
  wire();
  $("export").disabled = true;
  renderNetwork();
  try {
    state.support = await probeOfflineSupport();
    renderSupport();
    if (
      !state.support.indexedDB ||
      !state.support.locks ||
      !state.support.persistApi ||
      !state.support.checksum
    ) {
      setConnection(
        "error",
        "This context lacks IndexedDB, Web Locks, persistent storage, or Web Crypto checksums. Offline single-copy mode is unavailable.",
      );
    } else {
      setConnection(
        "idle",
        "Storage APIs are present. Create or open a database. Persistent storage is requested on create/open.",
      );
    }
  } catch (error) {
    const failure = formatError(error);
    setConnection("error", `Support probe failed (${failure.code}): ${failure.message}`, failure);
  }
  window.__rehearsal = {
    ready: true,
    snapshot,
    recovery: (name) => readMigrationRecovery(name),
    clearRecovery: (name) => clearMigrationRecovery(name),
  };
}

void start();
