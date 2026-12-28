// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// BROWSERPROFILEDEL-1028: deleting a browser profile removes the sign-ins its browser saved. The harness runs as the
// desktop app runs it (testing/desktop-shell.ts); this file answers the private wipe message as Electron does.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, it } from "vitest";
import { browserProfileReplacementPatch } from "../src/lib/browser-profiles.ts";
import { browserSessionId } from "./browser-engine.ts";
import { encryptEngineData, newestEngineState, prepareBrowserRestore } from "./browser-restore-store.ts";
import { browserProfilePartitionTarget } from "./config.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { launchVerificationServer } from "../scripts/control-murage.ts";
import { startDesktopShell, type DesktopShell } from "./testing/desktop-shell.ts";

const REALM = "original-installation", KEY = "a".repeat(64);
const work = browserSessionId("any", "work", REALM);
const hex = (text: string, length: number) => createHash("sha256").update(text).digest("hex").slice(0, length);
let home = "", data = "", shell: DesktopShell | undefined, answering: ReturnType<typeof setInterval> | undefined, engine: ChildProcess | undefined;
const sessions = () => join(data, "browser-engine", hex(REALM, 24), "home", ".agent-browser", "sessions");
const sockets = () => join(process.platform === "win32" ? tmpdir() : "/tmp", `mb-${hex(JSON.stringify([data, REALM, process.getuid?.()]), 20)}`);
const files = (session: string) => [`${session}-${session}.json.enc`, `${session}-${session}.json.enc.previous`, `${session}.murage-storage.enc`, `unreadable-1700000000000-${session}.murage-storage.enc`, `.tmp/${session}-${session}-candidate-7.json.enc`];
const seed = (session: string, dir = sessions(), key = KEY) => { mkdirSync(join(dir, ".tmp"), { recursive: true, mode: 0o700 }); for (const name of files(session)) writeFileSync(join(dir, name), encryptEngineData(Buffer.from('{"cookies":[],"origins":[]}'), key), { mode: 0o600 }); };
const left = (session: string, dir = sessions()) => files(session).filter(name => existsSync(join(dir, name)));
const project = (profiles: Array<{ id: string; name: string }>) => profiles.map(({ id, name }) => ({ id, name }));
const saveProfiles = async (next: Array<{ id: string; name: string }>) => {
  const now = (await shell!.desktop("GET", "/api/config")).body.browserProfiles;
  return shell!.desktop("PATCH", "/api/config", browserProfileReplacementPatch(next, now));
};
const WORK = { id: "work", name: "Work" }, HOME = { id: "home", name: "Home" };
async function boot(journal?: unknown, profiles = [WORK, HOME]) {
  home = realpathSync(mkdtempSync(join(tmpdir(), "profile-delete-"))); data = join(home, "data");
  mkdirSync(data, { recursive: true, mode: 0o700 });
  writeFileSync(join(data, "config.json"), JSON.stringify({ features: { browser: true }, browserProfiles: profiles }));
  if (journal) writeFileSync(join(data, "browser-cleanups.json"), JSON.stringify(journal));
}
async function start(env: Record<string, string> = {}) {
  const running = shell = await startDesktopShell({ home, env: { MURAGE_DATA_DIR: data, ...env } });
  // Electron's half: its own partition is wiped, and it says so.
  let seen = 0;
  answering = setInterval(() => { for (; seen < running.privateMessages.length; seen++) { const message = running.privateMessages[seen]!;
    if (message.type === "murage:browser-profile-deleted") running.post({ type: "murage:browser-lifecycle-result", requestId: message.requestId, ok: true }); } }, 20);
}
const journaled = () => JSON.parse(readFileSync(join(data, "browser-cleanups.json"), "utf8")) as unknown[];
afterEach(async () => {
  clearInterval(answering);
  if (engine && engine.exitCode === null && engine.signalCode === null) await waitForExit(engine, { signal: "SIGKILL" });
  engine = undefined;
  await shell?.stop(); shell = undefined;
  if (home) await removeTempDir(home);
  if (data) await removeTempDir(sockets());
  home = data = "";
});

it("deleting a profile removes that profile's saved files and no others, and the same name starts signed out", async () => {
  await boot();
  const others = [browserSessionId("any", "home", REALM), browserSessionId("any", "work", "restored-realm"), browserSessionId("work", "", REALM)];
  for (const session of [work, ...others]) seed(session);
  await start();
  expect((await saveProfiles([HOME])).status).toBe(200);
  expect(left(work)).toEqual([]);
  for (const session of others) expect(left(session)).toEqual(files(session));
  expect(journaled()).toEqual([]);
  expect((await saveProfiles([HOME, WORK])).status).toBe(200);
  expect(newestEngineState(sessions(), work)).toBeUndefined();
}, 60_000);

it("Windows profile deletion leaves the shared sessions folder alone and reports it", async () => {
  await boot();
  const shared = join(home, ".agent-browser", "sessions");
  seed(work);
  seed(work, shared, "b".repeat(64));
  // Only the store sees the Windows platform. The child already has its own HOME and USERPROFILE.
  const preload = join(home, "platform.mjs");
  writeFileSync(preload, `
    import { registerHooks } from "node:module";
    registerHooks({ load(url, context, next) {
      const loaded = next(url, context);
      if (!url.endsWith("/browser-restore-store.ts")) return loaded;
      return { ...loaded, source: 'const process = { platform: "win32" };' + loaded.source };
    } });
  `);
  await start({ NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` });
  expect((await saveProfiles([HOME])).status).toBe(200);
  expect(left(work)).toEqual([]);
  expect(left(work, shared)).toEqual(files(work));
  expect(shell!.stderr()).toContain("shared sessions");
}, 60_000);

it("ignores an encrypted previous save when a profile was deleted and recreated before upgrade", async () => {
  await boot();
  mkdirSync(sessions(), { recursive: true });
  const old = join(sessions(), files(work)[1]!);
  const bytes = encryptEngineData(Buffer.from('{"cookies":[{"name":"old"}],"origins":[]}'), KEY);
  writeFileSync(old, bytes);
  // The shipped delete left engine files behind and re-adding Work wrote no partitionId.
  for (const browserProfiles of [[HOME], [HOME, WORK]]) {
    writeFileSync(join(data, "config.json"), JSON.stringify({ features: { browser: true }, browserProfiles }));
  }
  await start();
  const target = browserProfilePartitionTarget((await shell!.desktop("GET", "/api/config")).body, WORK.id)!;
  const session = browserSessionId("any", target.partitionId, REALM);
  expect(session).toBe(work);
  prepareBrowserRestore({ env: { HOME: join(sessions(), "..", ".."), AGENT_BROWSER_RESTORE: session,
    AGENT_BROWSER_RESTORE_SAVE: "auto", AGENT_BROWSER_ENCRYPTION_KEY: KEY } }, () => {});
  expect(newestEngineState(sessions(), session)).toBeUndefined();
  expect(readFileSync(old)).toEqual(bytes);
}, 60_000);

it.each(["PATCH", "PUT"])("%s refuses a stale delete confirmation against a same-name replacement", async method => {
  await boot(undefined, [HOME]);
  await start();
  const profiles = async () => (await shell!.desktop("GET", "/api/config")).body.browserProfiles;
  expect((await saveProfiles([HOME, WORK])).status).toBe(200);
  const before = await profiles();
  const confirmed = browserProfileReplacementPatch([HOME], before);
  expect((await shell!.desktop("PATCH", "/api/config", confirmed)).status).toBe(200);
  expect((await saveProfiles([HOME, WORK])).status).toBe(200);
  const after = await profiles();
  expect(project(after)).toEqual(project(before));
  expect(after[1].partitionId).not.toBe(before[1].partitionId);
  const session = browserSessionId("any", after[1].partitionId, REALM);
  seed(session);
  const stale = await shell!.desktop(method, "/api/config", confirmed);
  expect(stale.status).toBe(409);
  expect(stale.body.error).toContain("Browser profiles changed elsewhere. Refresh profiles");
  expect((await shell!.desktop(method, "/api/config", { browserProfiles: [HOME], expectedBrowserProfiles: project(after) })).status).toBe(409);
  expect(await profiles()).toEqual(after);
  expect(left(session)).toEqual(files(session));
  expect((await shell!.desktop(method, "/api/config", browserProfileReplacementPatch([HOME], after))).status).toBe(200);
  expect(left(session)).toEqual([]);
}, 60_000);

it("a reused profile id never takes over a previous save from before the upgrade", async () => {
  await boot(undefined, [HOME]);
  mkdirSync(sessions(), { recursive: true });
  const old = join(sessions(), files(work)[1]!);
  const bytes = encryptEngineData(Buffer.from('{"cookies":[{"name":"old"}],"origins":[]}'), KEY);
  writeFileSync(old, bytes);
  await start();
  expect((await saveProfiles([HOME, WORK])).status).toBe(200);
  const session = async () => browserSessionId("any", browserProfilePartitionTarget((await shell!.desktop("GET", "/api/config")).body, WORK.id)!.partitionId, REALM);
  const current = await session();
  const restore = () => prepareBrowserRestore({ env: { HOME: join(sessions(), "..", ".."), AGENT_BROWSER_RESTORE: current,
    AGENT_BROWSER_RESTORE_SAVE: "auto", AGENT_BROWSER_ENCRYPTION_KEY: KEY } }, () => {});
  expect(restore()?.origins).toBeUndefined();
  expect(newestEngineState(sessions(), current)).toBeUndefined();
  expect(readFileSync(old)).toEqual(bytes);
  const active = join(sessions(), files(current)[0]!);
  writeFileSync(active, encryptEngineData(Buffer.from('{"cookies":[],"origins":[]}'), KEY));
  expect(restore()?.origins).toBe(0);
  renameSync(active, `${active}.previous`);
  expect((await saveProfiles([HOME, { ...WORK, name: "Renamed" }])).status).toBe(200);
  await shell!.restart();
  expect(await session()).toBe(current);
  expect(restore()?.origins).toBe(0);
  expect(newestEngineState(sessions(), current)).toBe(join(sessions(), files(current)[0]!));
  expect((await saveProfiles([HOME])).status).toBe(200);
  expect(left(current)).toEqual([]);
  expect(readFileSync(old)).toEqual(bytes);
  expect((await saveProfiles([HOME, WORK])).status).toBe(200);
  expect(await session()).not.toBe(current);
}, 60_000);

it("waits for a browser of the profile that still runs, blocks the name meanwhile, and removes its files after it ended", async () => {
  await boot(); seed(work);
  engine = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
  mkdirSync(sockets(), { recursive: true, mode: 0o700 });
  writeFileSync(join(sockets(), `${work}.pid`), String(engine.pid));
  await start();
  expect((await saveProfiles([HOME])).status).toBe(503);
  expect(left(work)).toEqual(files(work));
  expect(engine.exitCode ?? engine.signalCode).toBeNull();
  expect((await saveProfiles([HOME, WORK])).status).toBe(409);
  await waitForExit(engine, { signal: "SIGKILL" });
  await expect.poll(() => left(work), { timeout: 20_000 }).toEqual([]);
  await expect.poll(() => journaled(), { timeout: 20_000 }).toEqual([]);
  expect((await saveProfiles([HOME, WORK])).status).toBe(200);
}, 60_000);

it("removes them without a desktop shell too", async () => {
  const fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs=await import('node:fs');const path=await import('node:path');const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');
    const config=JSON.parse(fs.readFileSync(file,'utf8'));config.features={browser:true};config.browserProfiles=[{id:'work',name:'Work'}];fs.writeFileSync(file,JSON.stringify(config));
  ` });
  try {
    data = fixture.info.dataDir; seed(work);
    const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const answer = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: answer.status, body: await answer.json() as { secret: string } };
    };
    const secret = (await call("GET", "/api/desktop-secret")).body.secret;
    expect((await call("PATCH", "/api/config", browserProfileReplacementPatch([], [WORK]), { "x-murage-surface": "desktop", "x-murage-surface-secret": secret })).status).toBe(200);
    expect(left(work)).toEqual([]);
  } finally { await fixture.close(); }
}, 60_000);

it("a deletion cut half-way is finished at the next start", async () => {
  await boot([{ requestId: "11111111-1111-4111-8111-111111111111", kind: "profile", id: "work", partitionId: "work", phase: "committed" }], [HOME]);
  seed(work);
  // The cut came after the first file.
  renameSync(join(sessions(), files(work)[0]!), join(home, "gone"));
  await start();
  await expect.poll(() => left(work), { timeout: 20_000 }).toEqual([]);
  await expect.poll(() => journaled(), { timeout: 20_000 }).toEqual([]);
}, 60_000);

it.skipIf(process.platform === "win32")("never removes through a link", async () => {
  await boot();
  const elsewhere = join(home, "elsewhere"); seed(work, elsewhere);
  mkdirSync(join(sessions(), ".."), { recursive: true, mode: 0o700 }); symlinkSync(elsewhere, sessions());
  await start();
  expect((await saveProfiles([HOME])).status).toBe(503);
  expect(left(work, elsewhere)).toEqual(files(work));
  expect(readdirSync(elsewhere).length).toBeGreaterThan(0);
}, 60_000);
