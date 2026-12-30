// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The runtime half of data-dir-inventory.test.ts: a real server on a
// throwaway data folder (launchVerificationServer, its own port, HOME outside
// the folder, the fake Claude CLI), driven through the owner's features. A
// preload records every file or folder the server process creates at the
// folder's root as it happens, so a temp file renamed away a moment later
// still counts. Every recorded and remaining name must be classified, and a
// real backup inventory of the folder must then succeed.
//
// This is the path that broke on the 0.1.60 final draft: Settings > About me
// wrote about-me.md, and every backup after it stopped with
// BACKUP_UNCLASSIFIED_COMPONENT (Mac customer re-test 2, 2026-09-26).
// Synthetic fixture text only; loopback server, no network or credentials.
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createNotifySurfaces } from "../electron/notify-surfaces.mjs";
import { SURFACE_IDS } from "../shared/notify-surfaces.mjs";
import { restoreEncryptedInstallationNew, writeEncryptedInstallationBackup } from "./installation-encrypted-backup.ts";
import { testAgeKeys } from "./testing/backup-fixture.ts";
import { ZipFile } from "yazl";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { dataDirWriteRecorder, unclassifiedDataDirNames } from "./testing/data-dir-guard.ts";
import { withOfflineInstallation } from "./installation-database-snapshot.ts";
import { inventoryFidelity } from "./installation-fidelity-snapshot.ts";
import { stageInstallationState, stageInstallationStateWhileOwned } from "./installation-state-snapshot.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
/** What launchVerificationServer itself puts in the folder, not Murage. */
const HARNESS = new Set(["fake-claude-dump.json", "fake-claude-engine", "finish-fake", ".verification-instrumentation.mjs", ".verification-instrumentation.body.mjs"]);


let fixture: VerificationServer, headers: Record<string, string>, logDir: string, log: string, crashArm: string;
let sequence = 0;
const call = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  let parsed: any = text;
  try { parsed = JSON.parse(text); } catch {}
  return { status: response.status, body: parsed };
};
const api = async (method: string, path: string, body?: unknown) => {
  const answer = await call(method, path, body);
  expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.body)}`).toBeLessThan(300);
  return answer.body;
};
const dump = () => { try { return JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")); } catch { return null; } };
const idle = async () => { const state = await api("GET", "/api/bots?messages=0"); return !state.bots.some((bot: any) => bot.busy) && !state.groups.some((group: any) => group.busyBotId || group.working); };
async function turnFinished(tag: string) {
  await expect.poll(() => JSON.stringify(dump()?.prompt ?? null).includes(tag), { timeout: 20000 }).toBe(true);
  await expect.poll(idle, { timeout: 20000 }).toBe(true);
}
async function skillZip(): Promise<string> {
  const zip = new ZipFile();
  zip.addBuffer(Buffer.from("---\nname: invoice-chaser\ndescription: Chase invoices politely.\n---\nDraft polite reminders.\n"), "invoice-chaser/SKILL.md");
  zip.end();
  const chunks: Buffer[] = [];
  for await (const chunk of zip.outputStream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("base64");
}

posixOnly("a real server's data folder stays backup-classified", () => {
  beforeEach(async () => {
    logDir = mkdtempSync(join(tmpdir(), "murage-data-dir-writes-"));
    log = join(logDir, "created.txt");
    crashArm = join(logDir, "crash-after-roster-rename");
    fixture = await launchVerificationServer(process.env, undefined, { whatsNew: "pending", separateHome: true, instrumentationSource: `
process.env.FAKE_CLAUDE_DUMP_EACH_TURN = "1";
${dataDirWriteRecorder(log)}
const { createNotifySurfaces } = await import(${JSON.stringify(new URL("../electron/notify-surfaces.mjs", import.meta.url).href)});
createNotifySurfaces({ profileDir: process.env.MURAGE_DATA_DIR, platform: "darwin" });
const crashArm = ${JSON.stringify(crashArm)};
const renameRoster = fs.renameSync;
fs.renameSync = function (from, to) {
  renameRoster.call(this, from, to);
  if (to === process.env.MURAGE_DATA_DIR + "/bots.json" && fs.existsSync(crashArm)) {
    fs.unlinkSync(crashArm);
    process.kill(process.pid, "SIGKILL");
  }
};
syncBuiltinESMExports();
` });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
  }, 60000);
  afterEach(async () => {
    await fixture?.close();
    if (logDir) removeTempDirSync(logDir);
  });

  it("classifies every name the owner's features create, and a backup of the folder succeeds", async () => {
    const model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
    const moss = (await api("POST", "/api/bots", { name: "Moss", modelSelection: { instanceId: "verification", model } })).bot;
    await api("PATCH", `/api/bots/${moss.id}`, { computer: "off", browser: false, composio: false });
    // The 0.1.60 owner settings, each saved the way the Settings page saves it.
    await api("PUT", "/api/about-me", { text: "I run a small candle shop and like short answers." });
    await api("PUT", "/api/house-rules", { text: "Always answer in plain English.", enabled: true });
    await api("POST", "/api/whats-new/seen", { version: "0.1.60" });
    await api("POST", "/api/sidebar-sections", { order: ["builtin:pinned"] });
    await api("POST", "/api/owner-prefs/today-view", { view: "detailed" });
    const notifications = { attention: false, completion: false, failures: false, memories: false, previewContent: false,
      quietHours: { enabled: true, start: "20:30", end: "08:00", timeZone: "UTC" } };
    await api("PATCH", "/api/config", { notifications, spend: { monthlyLimitUsd: 75 } });
    const desktop = { profileDir: fixture.info.dataDir, platform: "darwin" };
    const prefs = createNotifySurfaces(desktop);
    for (const id of SURFACE_IDS) prefs.set(`surfaces.${id}`, !prefs.get().surfaces[id]);
    for (const [key, value] of Object.entries({
      notifyActions: false, quietSummary: false, badgeCount: "unread", chiefHome: true, receiptMinMinutes: 5, nudgeMinutes: 15,
      hideFullscreen: false, respectFocus: false, pinnedBotId: moss.id, dockBots: [moss.id], shortcut: "Control+Alt+K",
      chooser: "kept-inside", "asks.backgroundApproval": true, "asks.longJob": true,
    })) prefs.set(key, value);
    for (const id of SURFACE_IDS) if (prefs.get().surfaces[id]) prefs.set(`surfaces.${id}`, false);
    // A conversation, a room, a routine run and a webhook.
    let tag = `INVENTORY_TURN_${++sequence}`;
    await api("POST", `/api/bots/${moss.id}/messages`, { threadId: moss.threadId, text: `Please answer briefly. ${tag}` });
    await turnFinished(tag);
    const room = (await api("POST", "/api/groups", { name: "Shop room", memberIds: [moss.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: moss.id } } })).group;
    tag = `INVENTORY_TURN_${++sequence}`;
    await api("POST", `/api/groups/${room.id}/messages`, { text: `Please answer briefly. ${tag}` });
    await turnFinished(tag);
    const routine = (await api("POST", "/api/routines", { botId: moss.id, name: "Stock check", prompt: `Please answer briefly. INVENTORY_ROUTINE`, schedule: { type: "once", at: Date.now() + 3_600_000 } })).routine;
    await api("POST", `/api/routines/${routine.id}/run`, {});
    await turnFinished("INVENTORY_ROUTINE");
    await api("POST", "/api/webhooks", { name: "Inbound", prompt: "Handle the event", botId: moss.id });
    // Skills the owner imports, and one switched on for the bot.
    expect((await call("POST", "/api/skills/import", { zip: await skillZip(), label: "invoice-chaser.zip" })).status).toBe(201);
    await api("PUT", `/api/skills/collection:invoice-chaser/bots/${moss.id}`, { on: true });
    await api("PUT", `/api/thread-snoozes/${moss.threadId}`, { until: Date.now() + 3_600_000 });
    await api("PATCH", "/api/config", { automationsPaused: true });
    // Startup and shutdown write too.
    await fixture.restart();
    headers["x-murage-surface-secret"] = (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret;
    await expect.poll(idle, { timeout: 20000 }).toBe(true);
    await fixture.stop();

    const data = fixture.info.dataDir;
    const created = readFileSync(log, "utf8").split("\n").filter(Boolean);
    const present = readdirSync(data);
    // The recorder must actually see writes, or this test proves nothing.
    expect(created).toEqual(expect.arrayContaining(["about-me.md", "house-rules.md", "whats-new.json", "bots.json", "skill-collection"]));


    for (const name of HARNESS) removeTempDirSync(join(data, name));
    const parent = mkdtempSync(join(tmpdir(), "murage-data-dir-stage-"));
    try {
      await withOfflineInstallation(data, async installation => {
        const stage = await stageInstallationStateWhileOwned(installation, parent);
        const inventory = await inventoryFidelity(installation, stage, { scope: "application-data", credentialPolicy: "preserve-in-encrypted-fidelity" });
        inventory.assertUnchanged();
        for (const name of ["about-me.md", "house-rules.md", "whats-new.json", "bots.json"]) expect(stage.manifest.files.map(file => file.path), name).toContain(name);
        expect(stage.manifest.files.some(file => file.path.split(/[\\/]/)[0] === "skill-collection")).toBe(true);
      });

      const keys = testAgeKeys(), archive = join(parent, "settings.age"), restored = join(parent, "restored");
      const result = await writeEncryptedInstallationBackup(data, archive, { ...keys, selection: { scope: "application-data", credentialPolicy: "preserve-in-encrypted-fidelity" } });
      await restoreEncryptedInstallationNew(restored, archive, result.sha256, keys);
      const config = (dir: string) => JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
      expect(config(data)).toMatchObject({ notifications, automationsPaused: true, spend: { monthlyLimitUsd: 75 }, settingsDefaultMode: expect.any(String) });
      expect.soft(config(restored)).toMatchObject({ notifications, automationsPaused: true, spend: { monthlyLimitUsd: 75 }, settingsDefaultMode: config(data).settingsDefaultMode });
      for (const name of ["about-me.md", "house-rules.md", "house-rules.json", "owner-prefs.json", "sidebar-order.json", "whats-new.json", "notify-origin.json", "notify-surfaces.json"]) {
        const file = join(restored, name);
        expect.soft(existsSync(file) && readFileSync(file, "utf8"), name).toBe(readFileSync(join(data, name), "utf8"));
      }
      expect.soft(createNotifySurfaces({ ...desktop, profileDir: restored }).get()).toEqual(prefs.get());
      expect.soft(result.skipped.items.filter(item => item.reason === "unrecognised")).toEqual([]);
      expect(unclassifiedDataDirNames([...created, ...present].filter(name => !HARNESS.has(name)))).toEqual([]);
    } finally { removeTempDirSync(parent); }
  }, 180000);

  it("refuses an offline backup of a crashed bot create and succeeds after startup recovery", async () => {
    const model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
    const ids = () => api("GET", "/api/bots?messages=0").then(body => body.bots.map((bot: { id: string }) => bot.id));
    const before = await ids();
    const data = fixture.info.dataDir;
    const journals = () => readdirSync(data).filter(name => /^\.bot-create-[a-f0-9-]{36}\.json$/.test(name));
    const roster = join(data, "bots.json");
    const parent = mkdtempSync(join(tmpdir(), "murage-create-crash-stage-"));
    try {
      writeFileSync(crashArm, "armed");
      const died = once(fixture.child, "exit", { signal: AbortSignal.timeout(20_000) });
      const create = call("POST", "/api/bots", { name: "Tentative", modelSelection: { instanceId: "verification", model } }).catch(() => undefined);
      expect(await died).toEqual([null, "SIGKILL"]);
      expect(await create).toBeUndefined();
      expect(readFileSync(roster, "utf8")).toContain("Tentative");
      const pending = journals();
      expect(pending).toHaveLength(1);
      const attempt = await stageInstallationState(data, parent).then(() => ({ staged: true }), (error: unknown) => error);
      expect(attempt).toMatchObject({ code: "BACKUP_UNCLASSIFIED_COMPONENT", path: pending[0] });
      expect(readdirSync(parent)).toEqual([]);
      expect(journals()).toEqual(pending);

      await fixture.restart();
      headers["x-murage-surface-secret"] = (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret;
      expect(await ids()).toEqual(before);
      expect(journals()).toEqual([]);
      await fixture.stop();
      const { directory, manifest } = await stageInstallationState(data, parent);
      expect(manifest.files.map(file => file.path)).toContain("bots.json");
      expect(readFileSync(join(directory, "state", "bots.json"), "utf8")).not.toContain("Tentative");
    } finally { removeTempDirSync(parent); }
  }, 180000);
});
