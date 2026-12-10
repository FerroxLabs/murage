import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { readAuthority } from "./web-results.ts";
import { watchWebReadInputs } from "./web-read-epoch.ts";
import { webReadEnabled } from "./settings/web-read.ts";

let dir: string, config: typeof import("./config.ts");
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "web-read-epoch-"));
  process.env.MURAGE_DATA_DIR = dir;
  config = await import("./config.ts");
});
afterAll(() => { delete process.env.MURAGE_DATA_DIR; });

// The write path of PUT/PATCH /api/config and of every restore is saveConfig(patch) then Object.assign(cfg, loadConfig()) (server/index.ts).
const write = (cfg: object, patch: Parameters<typeof import("./config.ts").saveConfig>[0]) => { config.saveConfig(patch); Object.assign(cfg, config.loadConfig()); };
const keys = (value: unknown): string[] => value && typeof value === "object" ? Object.entries(value).flatMap(([k, v]) => [k, ...keys(v).map(x => `${k}.${x}`)]) : [];

it("W14b: Off then On through the config write path cancels a read that began before it, once per input section", () => {
  const cfg = config.loadConfig();
  const readingOn = () => webReadEnabled(cfg);
  const epoch = watchWebReadInputs(cfg, readingOn);
  const authorize = readAuthority(() => true, epoch, readingOn);
  expect(authorize()).toBe(true);
  write(cfg, { webRead: { enabled: false } });
  write(cfg, { webRead: { enabled: true } });
  expect(readingOn()).toBe(true);
  expect(epoch()).toBe(2);
  expect(authorize()).toBe(false); // the read that began before Off is no longer authorised, though reading is On again
  const fresh = readAuthority(() => true, epoch, readingOn);
  write(cfg, { webSearch: { provider: "engine" } }); // a write that leaves reading unchanged does not cancel
  expect(fresh()).toBe(true);
  write(cfg, { webSearch: { provider: "off" } });
  expect(epoch()).toBe(3);
  expect(fresh()).toBe(false);
});

it("W22: the epoch and every toggle write no new key into config.json", () => {
  const cfg = config.loadConfig();
  const readingOn = () => webReadEnabled(cfg);
  watchWebReadInputs(cfg, readingOn);
  write(cfg, { webRead: { enabled: true } });
  const before = keys(JSON.parse(readFileSync(join(config.DATA_DIR, "config.json"), "utf8"))).sort();
  write(cfg, { webRead: { enabled: false } });
  write(cfg, { webRead: { enabled: true } });
  const after = keys(JSON.parse(readFileSync(join(config.DATA_DIR, "config.json"), "utf8"))).sort();
  expect(after).toEqual(before);
  expect(after.some(k => /epoch/i.test(k))).toBe(false);
});

it("W14b: a restore that deletes the stored page-reading section still cancels a read that began before it", () => {
  const cfg = config.loadConfig();
  write(cfg, { webSearch: { provider: "engine" }, webRead: { enabled: false } });
  const readingOn = () => webReadEnabled(cfg);
  const epoch = watchWebReadInputs(cfg, readingOn);
  expect(readingOn()).toBe(false);
  const authorize = readAuthority(() => true, epoch, () => true);
  expect(authorize()).toBe(true);
  expect(delete (cfg as Record<string, unknown>).webRead).toBe(true);
  (cfg as Record<string, unknown>).webRead = { enabled: true };
  expect(authorize(), "the delete cancelled the read that began before it").toBe(false);
  const fresh = readAuthority(() => true, epoch, () => true);
  (cfg as Record<string, unknown>).webRead = { enabled: false };
  (cfg as Record<string, unknown>).webRead = { enabled: true };
  expect(fresh(), "a write after the re-arm is still watched").toBe(false);
});
