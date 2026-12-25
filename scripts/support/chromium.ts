import { build } from "esbuild";
import { chromium } from "playwright";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startStaticServer } from "./static-server.js";

export type BrowserResultKey = "__swiftletdbBrowser" | "__swiftletdbConsumer";

export interface BrowserBundleOptions<T> {
  entryPoint: string;
  resultKey: BrowserResultKey;
  label: string;
  validate: (value: unknown) => T;
  define?: Record<string, string>;
}

export async function runBrowserBundle<T>(
  options: BrowserBundleOptions<T>,
): Promise<T> {
  const output = await mkdtemp(join(tmpdir(), "swiftletdb-browser-"));
  try {
    await build({
      entryPoints: [options.entryPoint],
      bundle: true,
      format: "esm",
      platform: "browser",
      target: ["es2022"],
      outfile: join(output, "bundle.js"),
      ...(options.define === undefined ? {} : { define: options.define }),
    });
    await writeFile(
      join(output, "index.html"),
      '<!doctype html><html><body><script type="module" src="/bundle.js"></script></body></html>',
    );

    const server = await startStaticServer(output);
    try {
      const browser = await chromium.launch({ headless: true });
      try {
        const page = await browser.newPage();
        const pageErrors: string[] = [];
        let rejectPageError: (error: Error) => void = () => {};
        const pageErrorSignal = new Promise<never>((_, reject) => {
          rejectPageError = reject;
        });
        void pageErrorSignal.catch(() => {});
        page.on("pageerror", (error) => {
          pageErrors.push(String(error));
          rejectPageError(new Error(`${options.label} page errors:\n${pageErrors.join("\n")}`));
        });

        await page.goto(`${server.url}/index.html`, { waitUntil: "load" });
        await Promise.race([
          page.waitForFunction(
            (key: BrowserResultKey) => window[key] !== undefined,
            options.resultKey,
            { timeout: 15_000 },
          ),
          pageErrorSignal,
        ]);
        const value = await page.evaluate(
          (key: BrowserResultKey) => window[key],
          options.resultKey,
        );

        if (pageErrors.length > 0) {
          throw new Error(`${options.label} page errors:\n${pageErrors.join("\n")}`);
        }
        if (value === undefined) {
          throw new Error(`${options.label} did not publish a result`);
        }
        return options.validate(value);
      } finally {
        await browser.close().catch(() => {});
      }
    } finally {
      await server.close().catch(() => {});
    }
  } finally {
    await rm(output, { recursive: true, force: true });
  }
}
