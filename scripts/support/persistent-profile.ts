import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, type BrowserContext, type Page } from "playwright";
import { isRecord } from "./is-record.js";

export type PersistentChannel = "chromium" | "chrome";

export interface LaunchOptions {
  readonly width?: number;
  readonly height?: number;
}

export function launchContext(
  profile: string,
  channel: PersistentChannel,
  options: LaunchOptions = {},
): Promise<BrowserContext> {
  return chromium.launchPersistentContext(profile, {
    headless: true,
    channel,
    viewport: {
      width: options.width ?? 900,
      height: options.height ?? 700,
    },
  });
}

export async function seedSiteEngagement(
  profile: string,
  origin: string,
): Promise<void> {
  const preferencesPath = join(profile, "Default", "Preferences");
  const parsed: unknown = JSON.parse(await readFile(preferencesPath, "utf8"));
  if (!isRecord(parsed)) throw new Error("Chrome Preferences is not an object");
  const profileSection = ensureRecord(parsed, "profile");
  const contentSettings = ensureRecord(profileSection, "content_settings");
  const exceptions = ensureRecord(contentSettings, "exceptions");
  const engagement = ensureRecord(exceptions, "site_engagement");
  const now = Date.now() * 1000 + 11644473600000000;
  engagement[`${origin},*`] = {
    last_modified: String(now),
    setting: {
      lastEngagementTime: now,
      lastShortcutLaunchTime: 0,
      pointsAddedToday: 100,
      rawScore: 100,
    },
  };
  await writeFile(preferencesPath, JSON.stringify(parsed));
}

function ensureRecord(
  parent: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  const value = parent[key];
  if (isRecord(value)) return value;
  const created: Record<string, unknown> = {};
  parent[key] = created;
  return created;
}

export async function seedProfile(
  profile: string,
  channel: PersistentChannel,
  origin: string,
  options: LaunchOptions = {},
): Promise<void> {
  const first = await launchContext(profile, channel, options);
  await first.close();
  await seedSiteEngagement(profile, origin);
}

export async function launchSeededProfile(
  channel: PersistentChannel,
  origin: string,
  options: LaunchOptions = {},
): Promise<{ readonly profile: string; readonly context: BrowserContext }> {
  const profile = await mkdtemp(join(tmpdir(), "swiftletdb-profile-restore-"));
  try {
    await seedProfile(profile, channel, origin, options);
    return { profile, context: await launchContext(profile, channel, options) };
  } catch (error) {
    await rm(profile, { recursive: true, force: true });
    throw error;
  }
}

export async function launchWithRetry(
  profile: string,
  channel: PersistentChannel,
  options: LaunchOptions = {},
): Promise<BrowserContext> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      return await launchContext(profile, channel, options);
    } catch (error) {
      lastError = error;
      await delay(500);
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error(`Could not relaunch the browser: ${String(lastError)}`);
}

export function killBrowserForProfile(profile: string): void {
  let output = "";
  try {
    output = execFileSync("pgrep", ["-f", profile], { encoding: "utf8" });
  } catch {
    throw new Error("Could not find the browser process to kill");
  }
  const pids = output
    .split(/\s+/)
    .filter((value) => value.length > 0)
    .map((value) => Number(value))
    .filter((value) => Number.isSafeInteger(value) && value > 0);
  if (pids.length === 0) throw new Error("Could not find the browser process to kill");
  for (const pid of pids) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // A child process may already have exited.
    }
  }
}

export async function browserProduct(
  context: BrowserContext,
  page: Page,
): Promise<string> {
  const session = await context.newCDPSession(page);
  try {
    const version: unknown = await session.send("Browser.getVersion");
    if (isRecord(version) && typeof version.product === "string") return version.product;
    return "unknown";
  } finally {
    await session.detach();
  }
}
