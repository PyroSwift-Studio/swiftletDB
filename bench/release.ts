import { spawn } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertBaselineRounds,
  formatReleaseMarkdown,
  summarizeRelease,
  validateRound,
  type ReleaseRound,
} from "./release-aggregate.js";
import type { BenchSuiteResult, ScaleConfig, SizeInfo } from "./core/types.js";
import type { RetainedScale } from "./core/retained.js";
import { SCALES } from "./core/dataset.js";

// Usage: npm run bench:release
// Env:
//   SWIFTLETDB_RELEASE_ROUNDS            rounds per runtime (default 5, spec-compliant; baseline needs >= 5)
//   SWIFTLETDB_RELEASE_SMOKE=1           reduced mode: 1 round, tiny scales; writes smoke.json, never a baseline
//   SWIFTLETDB_RELEASE_BROWSER_CHANNEL   browser channel (default "chrome" = Google Chrome Stable; "chromium" for bundled)
// Each round is a separate OS process (fresh JIT and heap). Rounds run strictly one after another,
// including browser rounds, so no two benchmarks overlap.
const root = fileURLToPath(new URL("..", import.meta.url));
const outDirectory = join(root, "bench/results/release");
const scratch = join(root, "bench/.tmp-release");
const smoke = process.env.SWIFTLETDB_RELEASE_SMOKE === "1";
const rounds = Number(process.env.SWIFTLETDB_RELEASE_ROUNDS ?? (smoke ? 1 : 5));
if (!Number.isInteger(rounds) || rounds < 1) throw new Error("SWIFTLETDB_RELEASE_ROUNDS must be a positive integer");
assertBaselineRounds(rounds, smoke);
const smokeScales: ScaleConfig[] = [
  // Large enough op counts that browser timer resolution does not yield zero elapsed time.
  { rows: 10_000, opCount: 50_000, warmupOps: 500, repetitions: 1 },
  { rows: 20_000, opCount: 50_000, warmupOps: 500, repetitions: 1 },
];

function run(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd: root, env, stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${args.join(" ")} exited ${code}`))));
  });
}

interface RoundFile extends BenchSuiteResult {
  readonly retained: RetainedScale[];
}

const expectedScales: readonly ScaleConfig[] = smoke ? smokeScales : SCALES;

async function oneRound(runtime: "node" | "browser", round: number): Promise<ReleaseRound> {
  const file = join(scratch, `${runtime}-${round}.json`);
  const env: NodeJS.ProcessEnv = { ...process.env, SWIFTLETDB_RELEASE_OUT: file };
  // An inherited SWIFTLETDB_RELEASE_SCALES must never turn a baseline into a non-canonical run.
  delete env.SWIFTLETDB_RELEASE_SCALES;
  if (runtime === "node") env.NODE_OPTIONS = `${env.NODE_OPTIONS ?? ""} --expose-gc`.trim();
  if (smoke) env.SWIFTLETDB_RELEASE_SCALES = JSON.stringify(smokeScales);
  await run("npx", ["tsx", "bench/release-round.ts", runtime], env);
  const { retained, ...result } = JSON.parse(await readFile(file, "utf8")) as RoundFile;
  const releaseRound: ReleaseRound = { round, result, retained };
  validateRound(releaseRound, runtime, expectedScales);
  return releaseRound;
}

await rm(scratch, { recursive: true, force: true });
await mkdir(scratch, { recursive: true });
await mkdir(outDirectory, { recursive: true });

const nodeRounds: ReleaseRound[] = [];
for (let round = 1; round <= rounds; round++) nodeRounds.push(await oneRound("node", round));
const browserRounds: ReleaseRound[] = [];
for (let round = 1; round <= rounds; round++) browserRounds.push(await oneRound("browser", round));

const sizeFile = join(scratch, "size.json");
await run("npx", ["tsx", "bench/release-size.ts"], { ...process.env, SWIFTLETDB_RELEASE_OUT: sizeFile });
const sizes = JSON.parse(await readFile(sizeFile, "utf8")) as { core: SizeInfo; optional: SizeInfo[] };

const summary = {
  generatedAt: new Date().toISOString(),
  label: smoke ? "smoke" : "baseline",
  smoke,
  roundsRequested: rounds,
  scales: expectedScales,
  node: summarizeRelease("node", nodeRounds, sizes, expectedScales),
  browser: summarizeRelease("browser", browserRounds, sizes, expectedScales),
};
const stem = smoke ? "smoke" : "baseline";
const file = join(outDirectory, `${stem}.json`);
await writeFile(file, `${JSON.stringify(summary, null, 2)}\n`);
const markdown = `# ${stem}\n\n${formatReleaseMarkdown(summary.node)}\n\n${formatReleaseMarkdown(summary.browser)}`;
await writeFile(join(outDirectory, `${stem}.md`), markdown);
await rm(scratch, { recursive: true, force: true });
console.log(`bench release: wrote ${file} and ${stem}.md`);
if (summary.node.coreWithinBudget === false || summary.browser.coreWithinBudget === false) {
  throw new Error("core gzip size exceeds the 10,240-byte budget");
}
