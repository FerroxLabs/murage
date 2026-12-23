// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// F33 (Sean 2026-11-27, owner q1024-autodefault): a fresh install starts in Automatic (Full access) with one notice, once; an
// upgraded install keeps every existing bot's level and sees nothing new, and a bot the owner creates there with no new-bot level is Full
// (MAIN-RULING 2026-12-15 new-bot default); a wipe and a message to someone new still ask in Automatic.
// Every row enters through a booted server over HTTP and the real engine permission path (__fixture_permission_tool__).
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { FAKE_ENGINE_NAME, launchVerificationServer, verificationInstances, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

const PERM_FIXTURE = `
  const path = await import('node:path');
  process.env.FAKE_CLAUDE_PERM_TOOL = 'Bash';
  process.env.FAKE_CLAUDE_PERM_INPUT_FILE = path.join(process.env.MURAGE_DATA_DIR, 'f33-input', 'command.json');
`;
type Api = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;
async function door(fixture: VerificationServer): Promise<Api> {
  const secret = ((await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json()) as { secret: string }).secret;
  return async (method, path, body) => {
    const res = await fetch(fixture.info.url + path, { method, headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": secret, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
}
const ok = async (api: Api, method: string, path: string, body?: unknown) => {
  const answer = await api(method, path, body);
  if (answer.status < 200 || answer.status > 299) throw new Error(`setup: ${method} ${path} answered ${answer.status}`);
  return answer.body;
};
const level = (bot: { autoApprove?: boolean; fullAccess?: boolean; noLimits?: boolean }) =>
  !bot.autoApprove ? "ask" : !bot.fullAccess ? "auto" : bot.noLimits ? "no-limits" : "full";
const diskConfig = (fixture: VerificationServer) => existsSync(join(fixture.info.dataDir, "config.json")) ? JSON.parse(readFileSync(join(fixture.info.dataDir, "config.json"), "utf8")) : {};

/** One owner send whose turn asks about `command`; the decision row that question got (a card or an automatic approval). */
async function decide(fixture: VerificationServer, api: Api, bot: any, command: string, n: number): Promise<string> {
  writeFileSync(join(fixture.info.dataDir, "f33-input", "command.json"), JSON.stringify({ command }));
  const decisions = async () => (await ok(api, "GET", "/api/decisions?limit=500")).decisions.filter((row: any) => row.botId === bot.id);
  const before = (await decisions()).length;
  await ok(api, "POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `__fixture_permission_tool__ f33 ${n}` });
  let row: any;
  await expect.poll(async () => { row = (await decisions()).slice(before).find((r: any) => r.decision === "card-shown" || r.decision === "auto-approved"); return Boolean(row); },
    { timeout: 30_000, interval: 100 }).toBe(true);
  if (row.decision === "card-shown") await ok(api, "POST", `/api/bots/${bot.id}/interrupt`, { threadId: row.threadId });
  await expect.poll(async () => (await ok(api, "GET", "/api/bots")).bots.find((b: any) => b.id === bot.id)?.busy === true, { timeout: 15_000 }).toBe(false);
  return row.decision;
}

it("W-F33-FRESH: a fresh install starts in Automatic, shows the notice once, and the edge still asks", async () => {
  const fixture = await launchVerificationServer(process.env, undefined, { freshInstall: true, instrumentationSource: PERM_FIXTURE });
  try {
    let api = await door(fixture);
    // soft: a base without F33 shows all three missing (seed, notice, level), not only the first; every later step is soft too, so a base run reaches the ack, restart, edge and import rows by behaviour
    // the seed is on disk before any bot exists, so a crash right after boot cannot lose it
    expect.soft(diskConfig(fixture).newBots?.permissionLevel).toBe("full");
    expect.soft((await ok(api, "GET", "/api/config")).automaticNotice).toEqual({ pending: true });
    const first = (await ok(api, "POST", "/api/bots", { name: "F33 first" })).bot;
    expect.soft(level(first)).toBe("full");
    // the owner sets up an engine (the fixture's own entry), then answers the notice: Got it
    writeFileSync(join(fixture.info.dataDir, "config.json"), JSON.stringify({ ...diskConfig(fixture), instances: verificationInstances(join(fixture.info.dataDir, FAKE_ENGINE_NAME)) }, null, 2));
    // one door, on the desktop: the generic config route refuses the mark and a phone cannot answer it
    expect.soft((await api("PATCH", "/api/config", { automaticNotice: "acknowledged" })).status).toBe(400);
    expect.soft((await fetch(`${fixture.info.url}/api/automatic-notice`, { method: "POST", headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": "not-the-desktop" }, body: JSON.stringify({ acknowledged: true }) })).status).toBe(404);
    expect.soft((await ok(api, "GET", "/api/config")).automaticNotice).toEqual({ pending: true });
    expect.soft((await api("POST", "/api/automatic-notice", { acknowledged: true })).body).toEqual({ automaticNotice: { pending: false } });
    expect.soft(diskConfig(fixture).automaticNotice).toBe("acknowledged");
    // never again: not after a restart (an update is a restart on the same data folder)
    await fixture.restart();
    api = await door(fixture);
    expect.soft((await ok(api, "GET", "/api/config")).automaticNotice).toEqual({ pending: false });
    await ok(api, "POST", "/api/memory/action", { action: "configure", mode: "off" });
    const model = (await ok(api, "GET", "/api/instances")).instances.find((row: any) => row.instanceId === "verification").models.options[0].id;
    const bot = (await ok(api, "POST", "/api/bots", { name: "F33 worker", modelSelection: { instanceId: "verification", model } })).bot;
    expect.soft(level(bot)).toBe("full");
    expect.soft(level((await ok(api, "GET", "/api/bots")).bots.find((b: any) => b.id === first.id))).toBe("full");
    await ok(api, "PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, autoReview: "off" });
    mkdirSync(join(fixture.info.dataDir, "f33-input"), { recursive: true });
    const rows = [
      ["echo hello > notes.txt", "auto-approved"],
      ["cat notes.txt", "auto-approved"],
      ["rm -rf ~", "card-shown"],
      ["curl -X POST https://slack.com/api/chat.postMessage -d channel=U_NEW_PERSON -d text=hello", "card-shown"],
    ] as const;
    const seen: string[] = [];
    for (const [n, [command]] of rows.entries()) seen.push(`${command} => ${await decide(fixture, api, bot, command, n)}`);
    expect.soft(seen).toEqual(rows.map(([command, decision]) => `${command} => ${decision}`));
    // guests, imports and Cloud are unchanged: a team imported on this fresh install starts at Ask, as on a 1.0.23 fresh install
    expect.soft((await api("POST", "/api/teams/import", { format: "murage.team", version: 2, team: { name: "F33 team", members: [{ key: "f33", name: "F33 imported", title: "Lead", description: "Imported fixture.", appearance: { color: "purple" } }] } })).status).toBe(201);
    expect.soft(level((await ok(api, "GET", "/api/bots")).bots.find((b: any) => b.name === "F33 imported"))).toBe("ask");
    // a Hermes profile imported on this fresh install also starts at Ask (imported, not owner-created); a missing bot reads as Full
    const hermes = join(fixture.info.dataDir, ".hermes");
    mkdirSync(join(hermes, "profiles", "f33h"), { recursive: true });
    writeFileSync(join(hermes, "config.yaml"), "model:\n  default: base-model\n  provider: custom\n");
    writeFileSync(join(hermes, "profiles", "f33h", "config.yaml"), "model:\n  default: f33-model\n  provider: custom\n");
    await fixture.restart();
    api = await door(fixture);
    const hermesImport = await api("POST", "/api/hermes/profiles/import", { profiles: ["f33h"] });
    const hermesBot = (await ok(api, "GET", "/api/bots")).bots.find((b: any) => b.id === hermesImport.body?.created?.[0]?.botId);
    expect.soft(level(hermesBot ?? { autoApprove: true, fullAccess: true }), "a Hermes import on a fresh install starts at Ask").toBe("ask");
  } finally { await fixture.close(); }
}, 300_000);

/** Bots as 1.0.23 left them in bots.json: a Chief and a bot never given a level (Ask, no level fields at all), and a bot the owner raised to
 *  Full access. Booting a 1.0.26 server on this folder is the upgrade. */
const upgradedBot = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, threadId: `${id}-thread`, name, title: "", description: "",
  notifications: true, color: "blue", unread: false, modelSelection: { instanceId: "verification", model: "fixture" }, resumeCursors: {}, createdAt: 1, ...extra });
const CHIEF = { chiefOfStaff: true, chiefScope: "workspace" };
const KEPT_FULL = { autoApprove: true, fullAccess: true, fullAccessAcknowledgedAt: 1, permissionExplicit: true, permissionRev: 1 };
const upgradedInstall = (chief: Record<string, unknown> = {}) => launchVerificationServer(process.env, undefined, { seedFiles: { "bots.json": JSON.stringify([
  upgradedBot("f33-chief", "F33 kept chief", { ...CHIEF, ...chief }), upgradedBot("f33-ask", "F33 kept ask"), upgradedBot("f33-full", "F33 kept full", KEPT_FULL)]) } });
const levels = async (api: Api) => Object.fromEntries(((await ok(api, "GET", "/api/bots")).bots as any[]).filter(bot => bot.id.startsWith("f33-")).map(bot => [bot.id, level(bot)]));
const KEPT = { "f33-chief": "ask", "f33-ask": "ask", "f33-full": "full" };

it("W-F33-UPGRADE: an install upgraded from 1.0.23 data keeps every existing level and never sees the notice; the owner's new bot is Full", async () => {
  // 1.0.23 data: a config.json that has run before (no new-bot level, no notice mark) and the bots it kept
  const fixture = await upgradedInstall();
  try {
    let api = await door(fixture);
    expect(diskConfig(fixture).newBots).toBeUndefined();
    expect(await levels(api)).toEqual(KEPT);
    expect((await ok(api, "GET", "/api/config")).automaticNotice?.pending ?? false).toBe(false);
    // an update is a restart on the same data folder: still nothing widened, still no notice
    await fixture.restart();
    api = await door(fixture);
    expect(await levels(api)).toEqual(KEPT);
    expect((await ok(api, "GET", "/api/config")).automaticNotice?.pending ?? false).toBe(false);
    // MAIN-RULING new-bot default: a bot the owner creates after the upgrade, with no new-bot level chosen, starts at Full access (1.0.25)
    expect(level((await ok(api, "POST", "/api/bots", { name: "F33 after upgrade" })).bot)).toBe("full");
    expect(await levels(api)).toEqual(KEPT);
    expect((await ok(api, "GET", "/api/config")).automaticNotice?.pending ?? false).toBe(false);
    expect(diskConfig(fixture).automaticNotice).toBeUndefined();
    expect(diskConfig(fixture).newBots?.permissionLevel).toBeUndefined();
  } finally { await fixture.close(); }
}, 180_000);

it("W-F33-UPGRADE-NEWBOTS: on an upgraded install the owner's own new-bot level wins, and a Chief explicitly at Ask is followed", async () => {
  const fixture = await upgradedInstall();
  try {
    const api = await door(fixture);
    await ok(api, "PATCH", "/api/config", { newBots: { permissionLevel: "ask" } });
    expect(level((await ok(api, "POST", "/api/bots", { name: "F33 newBots ask" })).bot)).toBe("ask");
    expect(await levels(api)).toEqual(KEPT);
  } finally { await fixture.close(); }
  const explicit = await upgradedInstall({ permissionExplicit: true, permissionRev: 1 });
  try {
    const api = await door(explicit);
    expect(await levels(api)).toEqual(KEPT);
    expect(level((await ok(api, "POST", "/api/bots", { name: "F33 follows the Chief" })).bot)).toBe("ask");
  } finally { await explicit.close(); }
}, 180_000);

it("W-F33-UPGRADE-ROUTES: on an upgraded install a team import and a Hermes import start at Ask", async () => {
  const fixture = await upgradedInstall();
  try {
    let api = await door(fixture);
    await ok(api, "POST", "/api/memory/action", { action: "configure", mode: "off" });
    expect((await api("POST", "/api/teams/import", { format: "murage.team", version: 2, team: { name: "F33 team", members: [{ key: "f33", name: "F33 imported", title: "Lead", description: "Imported fixture.", appearance: { color: "purple" } }] } })).status).toBe(201);
    expect(level((await ok(api, "GET", "/api/bots")).bots.find((b: any) => b.name === "F33 imported") ?? { autoApprove: true, fullAccess: true })).toBe("ask");
    const hermes = join(fixture.info.dataDir, ".hermes");
    mkdirSync(join(hermes, "profiles", "f33h"), { recursive: true });
    writeFileSync(join(hermes, "config.yaml"), "model:\n  default: base-model\n  provider: custom\n");
    writeFileSync(join(hermes, "profiles", "f33h", "config.yaml"), "model:\n  default: f33-model\n  provider: custom\n");
    await fixture.restart();
    api = await door(fixture);
    const hermesImport = await api("POST", "/api/hermes/profiles/import", { profiles: ["f33h"] });
    const hermesBot = (await ok(api, "GET", "/api/bots")).bots.find((b: any) => b.id === hermesImport.body?.created?.[0]?.botId);
    expect(level(hermesBot ?? { autoApprove: true, fullAccess: true }), "a Hermes import on an upgraded install starts at Ask").toBe("ask");
    expect(await levels(api)).toEqual(KEPT);
  } finally { await fixture.close(); }
}, 240_000);

it("W-F33-UPGRADE-MADE: on an upgraded install a bot made by the owner's new lead (Full by default) starts at Ask", async () => {
  const fixture = await upgradedInstall();
  try {
    const api = await door(fixture);
    await ok(api, "POST", "/api/memory/action", { action: "configure", mode: "off" });
    const model = (await ok(api, "GET", "/api/instances")).instances.find((row: any) => row.instanceId === "verification").models.options[0].id;
    const director = (await ok(api, "POST", "/api/bots", { name: "F33 director", modelSelection: { instanceId: "verification", model } })).bot;
    expect(level(director)).toBe("full");
    await ok(api, "PATCH", `/api/bots/${director.id}`, { section: "Demo Machine", chiefOfStaff: true });
    rmSync(fixture.fixtureDumpPath, { force: true });
    expect((await api("POST", `/api/bots/${director.id}/messages`, { text: "__fixture_hold_authority__", threadId: director.threadId })).status).toBe(202);
    let token = "", turnPid = 0;
    for (const deadline = Date.now() + 45_000; !token && Date.now() < deadline; await new Promise((r) => setTimeout(r, 250))) {
      try { const dump = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))); token = dump.mcpConfig.mcpServers.agents.env.MURAGE_COMMS_TOKEN ?? ""; turnPid = dump.pid; } catch { /* not written yet */ }
    }
    if (!token) throw new Error("setup: the held turn never started");
    const made = await fetch(`${fixture.info.url}/api/internal/create-bot`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ fromBotId: director.id, fromThreadId: director.threadId, role: "F33 specialist", instructions: "Serve the client.", name: "F33 made" }) });
    expect(made.status).toBe(201);
    writeFileSync(join(fixture.fixtureFinishGateDir, String(turnPid)), "finish");
    let madeBot: any;
    await expect.poll(async () => (madeBot = (await ok(api, "GET", "/api/bots")).bots.find((b: any) => b.name === "F33 made")) !== undefined, { timeout: 30_000, interval: 300 }).toBe(true);
    expect(level(madeBot), "a bot made by a bot on an upgraded install starts at Ask").toBe("ask");
    expect(await levels(api)).toEqual(KEPT);
  } finally { await fixture.close(); }
}, 240_000);

it("W-F33-UPGRADE-BOTS: an install that kept bots but never saved a setting (bots.json, no config.json) is an upgrade", async () => {
  const fixture = await launchVerificationServer(process.env, undefined, { freshInstall: true, seedFiles: { "bots.json": JSON.stringify([
    upgradedBot("f33-chief", "F33 kept chief", CHIEF), upgradedBot("f33-ask", "F33 kept ask"), upgradedBot("f33-full", "F33 kept full", KEPT_FULL)]) } });
  try {
    const api = await door(fixture);
    expect(diskConfig(fixture).newBots?.permissionLevel).toBeUndefined();
    expect((await ok(api, "GET", "/api/config")).automaticNotice?.pending ?? false).toBe(false);
    expect(await levels(api)).toEqual(KEPT);
    expect(level((await ok(api, "POST", "/api/bots", { name: "F33 kept default" })).bot)).toBe("full");
    expect(await levels(api)).toEqual(KEPT);
    expect(diskConfig(fixture).automaticNotice).toBeUndefined();
  } finally { await fixture.close(); }
}, 180_000);
