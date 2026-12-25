import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DIFFERENTIAL_SEEDS } from "../../test/scenario/run.js";
import { runBrowserBundle } from "../support/chromium.js";

interface BrowserCheckResult {
  ok: boolean;
  checks: number;
  failures: string[];
}

function isBrowserCheckResult(value: unknown): value is BrowserCheckResult {
  if (typeof value !== "object" || value === null) return false;
  if (!("ok" in value) || typeof value.ok !== "boolean") return false;
  if (!("checks" in value) || typeof value.checks !== "number") return false;
  if (!("failures" in value) || !Array.isArray(value.failures)) return false;
  return value.failures.every((failure) => typeof failure === "string");
}

const root = fileURLToPath(new URL("../..", import.meta.url));

let result: BrowserCheckResult;
try {
  result = await runBrowserBundle({
    entryPoint: join(root, "scripts/browser/entry.ts"),
    resultKey: "__swiftletdbBrowser",
    label: "Browser test",
    define: {
      // Parsed in Node first: an invalid SWIFTLETDB_SEEDS fails here with the parse error
      // instead of surfacing later as a browser result timeout.
      "process.env.SWIFTLETDB_SEEDS": JSON.stringify(DIFFERENTIAL_SEEDS.join(",")),
    },
    validate(value) {
      if (!isBrowserCheckResult(value)) {
        throw new Error("Browser test published a malformed result");
      }
      if (!value.ok) {
        throw new Error(`Browser checks failed:\n${value.failures.join("\n")}`);
      }
      if (value.checks === 0) {
        throw new Error("Browser test ran no checks");
      }
      return value;
    },
  });
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  const reportDirectory = join(root, "test-results/browser");
  await mkdir(reportDirectory, { recursive: true });
  await writeFile(join(reportDirectory, "failures.txt"), `${message}\n`);
  throw error;
}

console.log(`browser: ${result.checks} checks passed in Chromium`);
