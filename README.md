<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg" />
  <img alt="swiftletDB" src="docs/assets/logo-light.svg" width="210" height="44" />
</picture>

A 7 KB in-memory database for JavaScript (gzipped).

Zero dependencies. Live queries, atomic batches, optional IndexedDB persistence.

[API](docs/api.md) · [Offline](docs/offline.md) · [Benchmarks](bench/COMPARE.md) · [MIT](LICENSE)

## Get started

Build from source (npm release pending):

```sh
git clone https://github.com/PyroSwift-Studio/swiftletDB.git
cd swiftletDB
npm ci && npm pack
# In your app: npm install /path/to/swiftletDB/swiftletdb-1.1.0.tgz
```

```ts
import { createDb } from "swiftletdb";

const db = createDb();
const players = db.createCollection<{ id: string; score: number }>("players");

players.where({}).orderBy("score", "desc").limit(3).subscribe(console.log);
players.insert({ id: "ada", score: 120 });
players.insert({ id: "grace", score: 150 });
players.update("ada", { score: 300 });
```

## Performance

**0.016 ms** median live top-50 update, 100,000 rows (inherited 1.1.0 core, Apple M5 Max). [Benchmark details](bench/COMPARE.md).

## Need persistence?

Use [`swiftletdb/offline`](docs/offline.md) for IndexedDB, single-writer access and checksummed backups.

Works in browsers, Office.js add-ins and Node.js 20+. Uses flat records; no SQL or server sync.

[React](docs/react.md) · [Migration](MIGRATION.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md)

Based on [the upstream project](https://github.com/ee-/bananaDB).
