// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H297: the skills query reads each installed library skill's shipped manifest to
// see whether an update is ready, and the skills list reads it for the display
// name of library skills a bot already uses. The skill id comes from the bot's
// stored listing, which the legacy workspace migration copies from an
// agent-writable skills.json. A crafted id must never steer that read outside the
// library, into a symlinked folder or onto an oversize file. Real server, real
// routes, real migration; the fs hook only records manifest opens and passes every
// call through.
import { mkdirSync, mkdtempSync, readFileSync, existsSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";

// Resolved, so the paths below are the ones the server opens even where the temp folder is behind a symlink (macOS /var).
const library = realpathSync(mkdtempSync(join(tmpdir(), "murage-h297-lib-")));
const outside = realpathSync(mkdtempSync(join(tmpdir(), "murage-h297-out-")));
let fixture: VerificationServer;
let desktop: Record<string, string>;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function api<T = any>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(fixture.info.url + path, { method, headers: desktop, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() as T };
}

function manifest(directory: string, id: string, version: string, pad = 0): void {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "manifest.json"), JSON.stringify({ id, name: id, description: `Instructions for ${id}.`, version, defaultEnabled: false, triggerTerms: ["sample"], requiredCapabilities: [], pad: " ".repeat(pad) }));
}
function skill(id: string, version: string): void {
  manifest(join(library, id), id, version);
  writeFileSync(join(library, id, "SKILL.md"), `---\nname: ${id}\ndescription: Instructions for ${id}.\nmetadata:\n  category: "writing"\n---\nFollow a clear method for ${id}.\n`);
}

// One crafted legacy entry per case: the stored source id, and the exact manifest path the unguarded read builds from it.
const rows = [
  { case: "../x", name: "dotdot", id: `../${basename(outside)}/dd`, path: join(library, "..", basename(outside), "dd", "manifest.json") },
  { case: "absolute path", name: "absolute", id: join(outside, "abs"), path: join(library, outside, "abs", "manifest.json") },
  { case: "symlinked dir", name: "linked", id: "linked-h297", path: join(library, "linked-h297", "manifest.json") },
  { case: "oversize manifest", name: "oversize", id: "big-h297", path: join(library, "big-h297", "manifest.json") },
  { case: "crafted migrated entry", name: "crafted", id: `ctl-h297/../../${basename(outside)}/mig`, path: join(outside, "mig", "manifest.json") },
];

const readsLog = () => join(fixture.info.dataDir, "h297-manifest-opens.log");
const reads = (): string[] => existsSync(readsLog()) ? readFileSync(readsLog(), "utf8").split("\n").filter(Boolean) : [];
let control: { status: number; body: any };
let crafted: { status: number; body: any };
let listed: { status: number; body: any };
let migrated: Record<string, { source: string }>;
const opened: Record<string, string[]> = {};

beforeAll(async () => {
  skill("ctl-h297", "1.0.0");
  manifest(join(outside, "dd"), "dd", "9.9.9");
  manifest(join(library, outside, "abs"), "abs", "9.9.9");
  manifest(join(outside, "linked"), "linked-h297", "9.9.9");
  symlinkSync(join(outside, "linked"), join(library, "linked-h297"), process.platform === "win32" ? "junction" : "dir");
  manifest(join(library, "big-h297"), "big-h297", "9.9.9", 300 * 1024);
  manifest(join(outside, "mig"), "mig", "9.9.9");
  const env = { MURAGE_COMPANION_TOKEN: process.env.MURAGE_TEST_DOOR_TOKEN, MURAGE_SKILL_LIBRARY: library, MURAGE_APP_VERSION: "1.0.26" };
  fixture = await launchVerificationServer(process.env, undefined, { env, instrumentationSource: `${POWER_BLOCK_UNWRAP_SOURCE}
    const fs = (await import('node:fs')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    const { join } = await import('node:path');
    const log = join(process.env.MURAGE_DATA_DIR, 'h297-manifest-opens.log');
    const append = fs.appendFileSync;
    for (const name of ['readFileSync', 'openSync']) {
      const real = fs[name];
      fs[name] = function (path, ...rest) {
        if (typeof path === 'string' && path.endsWith('manifest.json')) append(log, path + String.fromCharCode(10));
        return real.call(this, path, ...rest);
      };
    }
    syncBuiltinESMExports();
  ` });
  const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  desktop = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };

  // Control: a real library install whose shipped version moves on is still offered as an update.
  const owner = (await api("POST", "/api/bots", { name: "Ctl", modelSelection: { instanceId: "verification", model: "fake" } })).body.bot;
  expect((await api("PUT", `/api/skills/library:ctl-h297/bots/${owner.id}`, { on: true })).status).toBe(200);
  await sleep(5_300);
  skill("ctl-h297", "1.1.0");
  control = await api("GET", "/api/skills/query?status=update");

  // The crafted bot: its workspace skills.json is what the legacy migration carries into secure state.
  const bot = (await api("POST", "/api/bots", { name: "Crafted", modelSelection: { instanceId: "verification", model: "fake" } })).body.bot;
  const skillsRoot = join(fixture.info.dataDir, "workspaces", bot.id, "skills");
  mkdirSync(skillsRoot, { recursive: true });
  const entry = (id: string) => ({ description: "x", enabled: true, source: `library:${id}@1.0.0`, sha256: "a".repeat(64), importedAt: new Date(0).toISOString(), warnings: [], skippedFiles: [] });
  writeFileSync(join(skillsRoot, "skills.json"), JSON.stringify(Object.fromEntries(rows.map((row) => [row.name, entry(row.id)]))));
  writeFileSync(readsLog(), "");
  crafted = await api("GET", "/api/skills/query?status=update");
  opened.query = reads();
  migrated = JSON.parse(readFileSync(join(fixture.info.dataDir, "skill-state", bot.id, "skills.json"), "utf8"));
  writeFileSync(readsLog(), "");
  listed = await api("GET", "/api/skills");
  opened.list = reads();
}, 120_000);

afterAll(async () => {
  await fixture?.close();
  await removeTempDir(library);
  await removeTempDir(outside);
});

describe("H297 shipped-version read stays in the library", () => {
  it("a real library copy behind the shipped version is still offered as an update", () => {
    expect(control.status).toBe(200);
    expect(control.body.rows.map((row: { ref: string; updateReady?: unknown[] }) => [row.ref, row.updateReady?.length])).toEqual([["library:ctl-h297", 1]]);
  });

  it("the migration carried every crafted entry and the query still answers", () => {
    expect(crafted.status).toBe(200);
    expect(Object.fromEntries(rows.map((row) => [row.name, migrated[row.name]?.source]))).toEqual(Object.fromEntries(rows.map((row) => [row.name, `library:${row.id}@1.0.0`])));
    expect(crafted.body.rows.map((row: { ref: string }) => row.ref)).toEqual(["library:ctl-h297"]);
    expect(listed.status).toBe(200);
  });

  // One row per (site, case): shippedVersion through the query route; libraryName through the skills list,
  // which admits only ids that are skill names (libraryInUse), so its cases are the symlinked and oversize ones.
  const sites = [
    ...rows.map((row) => ({ ...row, site: "query" })),
    ...rows.filter((row) => row.name === "linked" || row.name === "oversize").map((row) => ({ ...row, site: "list" })),
  ];
  it.each(sites)("$site $case: the stored id never opens a manifest outside a real library folder", (row) => {
    expect(opened[row.site]!.filter((path) => path === row.path)).toEqual([]);
  });
});
