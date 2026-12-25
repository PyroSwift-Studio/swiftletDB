# Offline application rehearsal

This directory holds a small, real application used for the inherited 1.0 release rehearsal. It is not a demo that reads `src/` directly: the driver packs
the package with `npm pack`, installs the tarball into a clean consumer, and
bundles `app.js` against the installed `swiftletdb/offline` entry. If the packed
entry fails to load, the rehearsal fails.

This is project-built engineering evidence. It is not a third-party
application/adopter run; the named-adopter release gate remains human-owned and
open in [`docs/RELEASE-GATES.md`](../docs/RELEASE-GATES.md).

The app keeps orders and inventory in one durable offline database. It shows an
orders table backed by a live subscription, stages order and inventory edits,
saves both collections in one `db.batch`, and displays “Saved at version N” only
after that promise resolves. It can export a backup as a download, restore a
backup into a new database, and show the `busy` state in a second tab before
taking over after the owner exits.

## Run

```sh
npm ci
npm run test:rehearsal -- --channel chrome --out rehearsal/evidence/2026-12-03
```

`--channel chrome` is the default and requires installed Google Chrome Stable.
Use `--channel chromium` for the bundled Playwright Chromium used in CI. The
driver refuses to silently fall back from Chrome to Chromium.

The run needs a secure context. The local static server uses
`http://127.0.0.1:<port>`, which browsers treat as secure. The driver seeds each
persistent profile's site engagement before opening the app so the browser can
grant persistent storage. A real deployment must still ask users for persistent
storage and explain the supported browser matrix in
[`../docs/SUPPORT.md`](../docs/SUPPORT.md).

Outputs default to `test-results/rehearsal/<timestamp>/` (ignored by git). Pass
`--out` to keep a run in a tracked evidence directory. Each run writes:

- `summary.json` — steps, timing, environment, package hash, acknowledged
  records and subscription state, backup hashes, upgrade status;
- `summary.md` — the same result as a readable report;
- `screenshots/` — created, offline save, reopen after kill, busy, takeover,
  backup, fresh profile, restore, and upgrade when run;
- `backups/` — the backups downloaded outside the browser profiles, retained as
  evidence of the restore comparison.

`--keep-profiles` retains the temporary browser profiles for debugging. The
default deletes them.

## Covered path

1. Create a database once and verify the capability probe and persistent storage
   grant.
2. Stage orders and inventory and save one atomic batch.
3. Edit existing rows and save again.
4. Go offline, edit both collections, save, and verify the UI showed saved only
   after the batch promise resolved.
5. Export one committed backup to a file outside the site.
6. `SIGKILL` the browser process, relaunch the same profile, and verify every
   acknowledged order, inventory row, version, and subscription snapshot.
7. Open a second tab and observe `busy`; close the owner tab, retry, and verify
   takeover preserves the committed state.
8. Export the final backup, open a fresh persistent profile, prove the database
   is absent, restore the backup there, and verify every record and a fresh
   subscription snapshot. Re-export and compare the restored records with the
   source backup.

## Upgrade and interrupted-migration rehearsal (#16)

Every run now includes the real upgrade phase; there is no pending or simulated
upgrade step.

1. **Fixture provenance.** The driver hashes `test/fixtures/offline-v1/v1-client.iife.js`,
   `rc1-db.json`, and `rc1-backup.json` and compares them with
   `provenance.json`. The fixture was produced by the real `koidb@1.0.0-rc.1`
   client at commit `08d451960fa2cbb4f1ddb0bc0f25d71aa1f30b76`.
2. **Old-version phase.** A page loads the frozen rc.1 client, creates
   a `rehearsal-upgrade` v1 database with `orders` and `inventory`, runs two v1
   batches, exports the v1 backup, and closes. The evidence records the v1
   version, sequence counters, record order, and backup hash.
3. **Candidate migration.** The candidate app opens the same profile and
   network origin, opens the same database, and migrates v1 to v2. The driver
   verifies `formatVersion: 2`, the committed version, `dbId`, `createdAt`,
   collection order, every record/value/sequence, the v2 backup checksum,
   `orders`/`inventory` subscription rows, and that the retained recovery copy
   was cleared.
4. **Fixture backup restore.** The checked-in `rc1-backup.json` is restored
   through the app's restore form. The app's second collection is derived from
   the database metadata, so the fixture's `orders`/`stock` database is rendered
   while the app remains the same application.
5. **Downgrade refusal.** The frozen rc.1 client attempts to open the v2
   database and restore the v2 backup. Both must report `format_too_new`
   (`OfflineFormatTooNewError`). The candidate reopens the database and verifies
   it was not changed.
6. **Interrupted migration.** A fresh v1 database is opened in a page whose
   `IDBObjectStore.put` is held at the `meta` boundary. The page is terminated
   before the migration transaction completes. The driver then:
   - verifies the v1 database is still intact with the frozen v1 client;
   - reads the retained v1 recovery backup through
     `readMigrationRecovery(name)` and records it as evidence;
   - restores that recovery backup through the app into a new v2 database and
     compares every record, sequence, and version;
   - retries the original v1 database, verifies the v2 migration, and confirms
     the recovery copy is gone.

Evidence files include `backups/v1-source-backup.json`,
`backups/v2-after-upgrade.json`, `backups/recovery-interrupted.json`, and the
fixture-restored export, plus screenshots `10` through `14`. `summary.json`
contains the fixture provenance, v1/v2 metadata, sequence counters, record
lists, downgrade error codes, and the interrupted-recovery facts.
