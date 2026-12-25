import { writeFile } from "node:fs/promises";
import { arch, cpus, platform, release } from "node:os";
import { runBenchSuite } from "./core/run.js";
import type { ScaleConfig } from "./core/types.js";
import { SCALES } from "./core/dataset.js";
import { assertRetainedScales, retainedNodeScale } from "./core/retained.js";

// One round in one fresh process. Invoked by bench/release.ts.
const runtime = process.argv[2];
const out = process.env.SWIFTLETDB_RELEASE_OUT;
if (out === undefined) throw new Error("SWIFTLETDB_RELEASE_OUT is required");
const scales = process.env.SWIFTLETDB_RELEASE_SCALES
  ? (JSON.parse(process.env.SWIFTLETDB_RELEASE_SCALES) as ScaleConfig[])
  : undefined;
const environment = {
  os: `${platform()} ${release()}`,
  arch: arch(),
  cpu: cpus()[0]?.model ?? "unknown",
};

if (runtime === "node") {
  const result = runBenchSuite({
    runtime: "node",
    versions: { node: process.version },
    environment,
    ...(scales === undefined ? {} : { scales }),
  });
  // Retained memory needs a forced GC; release.ts passes --expose-gc via NODE_OPTIONS.
  const retained = (scales ?? SCALES).map((config) => retainedNodeScale(config.rows));
  assertRetainedScales(retained);
  await writeFile(out, JSON.stringify({ ...result, retained }));
} else if (runtime === "browser") {
  // Browser rounds reuse the same static-server + Playwright launch as run-browser.ts.
  const { runBrowserRound } = await import("./run-browser-round.js");
  const channel = process.env.SWIFTLETDB_RELEASE_BROWSER_CHANNEL ?? "chrome";
  const retainedRows = (scales ?? SCALES).map((config) => config.rows);
  const result = await runBrowserRound(scales, { channel, retainedRows, environment });
  assertRetainedScales(result.retained);
  await writeFile(out, JSON.stringify(result));
} else {
  throw new Error(`unknown runtime ${runtime}`);
}
