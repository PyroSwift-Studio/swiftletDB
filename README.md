<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg" />
  <img alt="swiftletDB" src="docs/assets/logo-light.svg" width="210" height="44" />
</picture>

swiftletDB is a small JavaScript database for apps that keep their working data in memory. Query collections, subscribe to live results, and commit changes across collections atomically. No runtime dependencies.

Each `createDb()` creates an isolated, synchronous store. Run it in a browser, a browser extension, an Office.js add-in, or Node.js 20+. Add IndexedDB persistence when the data needs to survive a restart.

[API reference](docs/api.md) · [Offline mode](docs/offline.md) · [Benchmarks](bench/COMPARE.md) · [MIT license](LICENSE)

## Get started

swiftletDB is the PyroSwift Studio fork of [bananaDB](https://github.com/ee-/bananaDB). The existing published package and import paths are still `@ee-/bananadb`; there is no separate swiftletDB npm release.

```sh
npm install @ee-/bananadb@1.1.0
```

To build this repository, clone it and run `npm ci` followed by `npm run build`. Use `npm pack` to create a tarball for another project.

```ts
import { createDb } from "@ee-/bananadb";

const db = createDb();
const players = db.createCollection<{ id: string; score: number }>("players");

players.where({}).orderBy("score", "desc").limit(3).subscribe(console.log);

players.insert({ id: "ada", score: 120 });
players.insert({ id: "grace", score: 150 });
players.update("ada", { score: 300 });
```

The listener receives the current result immediately, then runs when the top three change. Use `db.batch()` to commit changes across collections together; if the batch fails, none of its writes land. Records and query results are copied at the API boundary.

## A 7 KiB core

The inherited bananaDB 1.1.0 benchmark measured a 7.0 KiB minified, gzipped core and a median update-to-notification latency of 0.016 ms for one specific workload: changing the `amount` of a row already in the live top 50 of pending orders, from a dataset of 100,000 rows.

Five fresh Node.js processes per library, Apple M5 Max, 8 December 2026:

| Library | Update (p50) | Cold start | Gzip |
| --- | ---: | ---: | ---: |
| bananaDB 1.1.0 | 0.016 ms | 79.3 ms | 7.0 KiB |
| Plain `Map` + sort | 5.44 ms | 12.3 ms | 0 KiB |
| TinyBase | 6.62 ms | 263 ms | 15.4 KiB |
| LokiJS | 8.25 ms | 538 ms | 20.3 KiB |
| RxDB (memory, async) | 0.032 ms | 161 ms | 45.2 KiB |

These timings do not represent arbitrary writes or queries. The libraries have different capabilities; RxDB also provides schema validation and replication primitives. See the [full benchmark, workload and verification method](bench/COMPARE.md). Reproduce with `npm run bench:compare`.

## Keep data across restarts

The optional offline entry point uses IndexedDB, a single-writer Web Lock, strict durability and checksummed JSON backups.

```ts
import { createOfflineDb } from "@ee-/bananadb/offline";

const db = await createOfflineDb({ name: "app", collections: ["tasks"] });
await db.batch((tx) => {
  tx.collection<{ id: string; done: boolean }>("tasks").insert({ id: "ship-it", done: false });
});
```

Offline mode is supported on tested desktop Chromium in a secure context (HTTPS or localhost). A second tab receives `busy`. Offline queries use full re-execution instead of incremental top-K. Keep a separate backup of important data. See [offline mode](docs/offline.md) and [support and limits](docs/SUPPORT.md).

## Is it a fit?

Use it for live dashboards, simulations, browser tools, Office.js add-ins and single-user local apps. Records are flat objects of strings, finite numbers, booleans and `null`. For SQL, joins, nested documents, multi-tab writes or server sync, choose another database.

[React integration](docs/react.md) · [Migration](MIGRATION.md) · [Changelog](CHANGELOG.md) · [Development and testing](CONTRIBUTING.md)
