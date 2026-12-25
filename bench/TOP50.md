# Incremental ordered top-K report (ticket #15)

Generated 2026-12-04T16:05:24.129Z by `npm run bench:top50`.

## Environment

| Field | Value |
| --- | --- |
| Node | v26.13.1 |
| V8 | 14.6.202.34-node.40 |
| OS / arch | darwin 25.5.0 / arm64 |
| CPU | Apple M5 Max |
| Rows | 100000 |
| Top-K limit | 50 |
| Rounds (fresh OS processes) | 5 |
| Seed / spec gate trace | 20261202, deterministic updates of one current top-50 row |
| Write trace | deterministic random row + arbitrary 0–999 amount |

## Quiet-machine evidence

Preflight load: 8.22 / 6.61 / 5.38; postflight load: 4.97 / 5.75 / 5.25.

| Round | Load start | Load end | Node/Chrome/Playwright start | Node/Chrome/Playwright end | Other active start→end | Heavy start→end |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 8.22 / 6.61 / 5.38 | 6.27 / 6.29 / 5.31 | 46/4/0 | 46/4/0 | 0→0 | 0→0 |
| 2 | 6.27 / 6.29 / 5.31 | 6.12 / 6.26 / 5.34 | 45/4/0 | 45/4/0 | 0→0 | 0→0 |
| 3 | 6.12 / 6.26 / 5.34 | 5.03 / 5.98 / 5.28 | 45/4/0 | 45/5/0 | 0→0 | 0→0 |
| 4 | 5.03 / 5.98 / 5.28 | 5.04 / 5.87 / 5.27 | 45/5/0 | 45/4/0 | 0→0 | 0→0 |
| 5 | 5.04 / 5.87 / 5.27 | 4.97 / 5.75 / 5.25 | 45/4/0 | 45/4/0 | 0→0 | 0→0 |

Quiet monitor: 98 samples at 2000 ms; other node/chrome/playwright heavy: 0. Preflight/postflight heavy outside the benchmark tree: 0/0.

Process counts include idle development helpers; `active` and `heavy` exclude the benchmark process tree. The gate aborts if another node/chrome/playwright process reaches the heavy threshold.

## Method

- Packed public ESM entry. Tarball SHA-256: `ddc118eef2a9764f36aa0e0e1462d79b694e6466fa3e373310c6e232e2a2720d`.

- Gate dataset: 100,000 rows, 50% `status: pending`, 1,000 duplicated amount values, string ids with key-ascending tie order.
- Each round starts a fresh OS process, captures load/process/runtime evidence at start and end, fills the dataset, builds the subscription and shared amount index, then runs 100 warmup updates followed by 1,000 timed updates.
- A preflight/postflight `ps` snapshot plus a 2 s monitor excludes the benchmark process tree and records other node/chrome/playwright work; the gate aborts if another such process is heavy.
- Each timed interval starts before `orders.update(id, { amount })` and ends in the subscriber callback. Every timed gate delivery is compared with full `query.exec()` with the range index disabled and with an independent array model, outside the timed interval.
- The full re-execution comparison uses the same process after unsubscribing the incremental subscription and disabling the range index; it shares the already-maintained index write cost and runs 300 timed updates after 50 warmups.
- The multiple-subscriber comparison uses five independent subscriptions on the same query; latency ends at the last subscriber callback. Match-rate scenarios use 25%, 50%, and 75% boolean match fields.
- The random-target arbitrary-amount trace updates a random row to a random 0–999 amount. Latency covers `orders.update()` including the synchronous commit, index splice, and any notification. It is write-cost evidence for middle/head splices, not a second ordered top-K comparison.
- Unordered early-stop is a hand-rolled insertion-order model scan that stops after 50 matching rows. It is a model reference, not a library path; swiftletdb delivers only ordered results.

## Spec gate: 100k rows, one subscriber

| Round | p50 ms | p99 ms | updates/s |
| ---: | ---: | ---: | ---: |
| 1 | 0.0720 | 0.1192 | 13627 |
| 2 | 0.0691 | 0.1074 | 14057 |
| 3 | 0.0726 | 0.1062 | 13592 |
| 4 | 0.0735 | 0.1149 | 13533 |
| 5 | 0.0745 | 0.1376 | 13197 |

- Pooled p50: **0.0723 ms**; pooled p99: **0.1178 ms**
- Per-round p99 median: 0.1149 ms (min 0.1062, max 0.1376)
- Median throughput: 13592 updates/s
- Target p99 < 16 ms every round and pooled: **PASS**
- 1 ms stretch every round and pooled: **PASS**

## Comparisons

| Mode | p50 median of round medians | p99 median of round p99s | aggregate p99 | median updates/s |
| --- | ---: | ---: | ---: | ---: |
| Incremental ordered top-K | 0.0726 ms | 0.1149 ms | 0.1178 ms | 13592 |
| Full re-execution | 18.7721 ms | 27.8660 ms | 28.2883 ms | 51 |
| Five subscribers | 0.0608 ms | 0.1333 ms | 0.2998 ms | 12652 |
| Incremental, 25% match | 0.0166 ms | 0.1004 ms | 0.1004 ms | 41081 |
| Incremental, 50% match | 0.0140 ms | 0.0673 ms | 0.0692 ms | 52334 |
| Incremental, 75% match | 0.0140 ms | 0.0665 ms | 0.0680 ms | 54967 |

Unordered limit early-stop cost reference: p50 0.0005 ms, p99 0.0016 ms over 1000 scans. Hand-rolled model scan, not a shipped library path; not order-preserving and not used for delivery.

## Random-target write trace (middle/head splices)

| Round | p50 ms | p99 ms | writes/s | deliveries |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 0.0970 | 1.7209 | 7465 | 0 |
| 2 | 0.0850 | 0.1450 | 11699 | 0 |
| 3 | 0.0937 | 0.2780 | 10314 | 0 |
| 4 | 0.0839 | 0.1537 | 11584 | 0 |
| 5 | 0.0875 | 0.1542 | 11529 | 0 |

- Pooled p50: **0.0891 ms**; pooled p99: **0.3052 ms**
- Per-round p99 median: 0.1542 ms (min 0.1450, max 1.7209)
- Median throughput: 11529 writes/s; median timed deliveries: 0
- This trace updates a random row to an arbitrary 0–999 amount, so the shared sorted array splices at arbitrary middle/head positions. The spec gate above instead updates current top rows near the index tail and is kept unchanged.

## Memory, cold start, size

| Measurement | Median |
| --- | ---: |
| Dataset fill | 86.8937 ms |
| Cold start (create + fill + subscribe/index build) | 151.6315 ms |
| Heap after fill + model | 33.6 MiB |
| Heap after subscription | 39.9 MiB |
| Subscription/index delta | 6.3 MiB |
| Core gzip | 5531 B of 10240 B (within budget) |
| Optional koi-offline gzip | 12841 B |
| Optional lokijs gzip | 20806 B |

Heap figures include the independent array model used for validation, so they are not a pure production-memory measurement. Core includes the top-K path; the offline entry is reported separately.

## Reproduce

```sh
npm ci
npm run bench:top50
```

Raw per-round JSON: `bench/results/top50.json`. This command was run 5 times in separate OS processes.
