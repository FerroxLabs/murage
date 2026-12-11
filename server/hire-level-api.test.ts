// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// SWEEP-1210 SC04 (MAIN-RULING :21186): a bot the first-run Hire adds (POST /api/setup/hire) starts at the level the owner's own new
// bot takes (the Store resolver, index.ts), and the hire card says "each one starts in Automatic" only when that level is Full access.
// Real server over HTTP, fresh install (F33 seeds config.json on the first boot). Owners: fix + witness = q1026-fix-configs1.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FAKE_ENGINE_NAME, launchVerificationServer, verificationInstances, type VerificationServer } from "../scripts/control-murage.ts";
// the hire card's promise, written out so this witness runs on a tree without the SC04 fix
const HIRE_AUTOMATIC_CLAUSE = ", and each one starts in Automatic";

type Api = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;

async function freshInstall(newBots?: Record<string, unknown>): Promise<{ fixture: VerificationServer; api: Api; restart: () => Promise<void> }> {
  const fixture = await launchVerificationServer(process.env, undefined, { freshInstall: true });
  let headers: Record<string, string> = {};
  const api: Api = async (method, path, body) => {
    const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: (await response.json().catch(() => ({}))) as any };
  };
  const config = join(fixture.info.dataDir, "config.json");
  const seeded = JSON.parse(readFileSync(config, "utf8"));
  expect(seeded.automaticNotice, "the first boot ran as a fresh install").toBe("pending");
  writeFileSync(config, JSON.stringify({ ...seeded, instances: verificationInstances(join(fixture.info.dataDir, FAKE_ENGINE_NAME)), ...(newBots ? { newBots } : {}) }, null, 2));
  // a restart gives the desktop a new surface secret, so every restart signs in again
  const restart = async () => {
    await fixture.restart();
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  };
  await restart();
  return { fixture, api, restart };
}

/** The flow up to the hire card, as the owner gets there: Flux passed over, the notification chooser settled. */
async function hireCard(api: Api): Promise<{ subtitle: string }> {
  const chiefId = (await api("GET", "/api/setup")).body.chiefBotId as string;
  expect(chiefId, "a fresh install seats a Chief").toBeTruthy();
  expect((await api("POST", "/api/setup/skip", { step: "flux" })).status).toBe(200);
  let settled = 0; // the notify card lands with a setup read, which under load can take a few reads (409 until it is there)
  for (let i = 0; settled !== 200 && i < 40; i++) { if (i) await new Promise(r => setTimeout(r, 250)); await api("GET", "/api/setup"); settled = (await api("POST", "/api/setup/card", { key: "flux:notify", action: "settle" })).status; } expect(settled).toBe(200);
  await api("GET", "/api/setup");
  const chief = (await api("GET", "/api/bots")).body.bots.find((bot: any) => bot.id === chiefId);
  const card = chief.messages.find((message: any) => message.card?.setup?.key === "chat:hire")?.card;
  expect(card, "the hire card is in the Chief's thread").toBeTruthy();
  return card;
}

const level = (bot: any) => ({ autoApprove: bot.autoApprove === true, fullAccess: bot.fullAccess === true, noLimits: bot.noLimits === true });
const FULL = { autoApprove: true, fullAccess: true, noLimits: false };
const ASK = { autoApprove: false, fullAccess: false, noLimits: false };

async function hire(api: Api, agents: { profileId: string; key: string }[]): Promise<any[]> {
  const hired = await api("POST", "/api/setup/hire", { agents });
  expect(hired.status, JSON.stringify(hired.body)).toBe(200);
  const ids = (hired.body.hired as { botId: string }[]).map(entry => entry.botId);
  expect(ids).toHaveLength(agents.length);
  const bots = (await api("GET", "/api/bots?messages=0")).body.bots as any[];
  return ids.map(id => bots.find(bot => bot.id === id));
}

describe("SC04 fresh install, owner's new-bot level untouched (F33: Full access)", () => {
  let server: Awaited<ReturnType<typeof freshInstall>>;
  beforeAll(async () => { server = await freshInstall(); }, 60_000);
  afterAll(async () => { await server?.fixture.close(); });

  it("every hired bot starts at Full access, and the card promises Automatic", async () => {
    const card = await hireCard(server.api);
    const bots = await hire(server.api, [{ profileId: "starter-solo-business", key: "draft-partner" }, { profileId: "starter-business-team", key: "review-partner" }]);
    for (const bot of bots) expect(level(bot), bot.name).toEqual(FULL);
    // the level its turns run at: the bot's own task carries it too (Store.projectBotForTask reads the task)
    for (const bot of bots) expect(level(bot.tasks.find((task: any) => task.threadId === bot.threadId)), `${bot.name} task`).toEqual(FULL);
    expect(card.subtitle).toContain(HIRE_AUTOMATIC_CLAUSE);
  }, 60_000);

  it("control (ruling :21186 (2)): the same shipped package through the package route stays on Ask", async () => {
    const selection = { agents: ["team-coordinator"], skills: [], instructions: [], routines: [] };
    const before = new Set(((await server.api("GET", "/api/bots?messages=0")).body.bots as any[]).map(candidate => candidate.id as string));
    const preview = await server.api("POST", "/api/starter-profiles", { profileId: "starter-business-team", action: "preview", selection });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    const imported = await server.api("POST", "/api/starter-profiles", { profileId: "starter-business-team", action: "import", selection, archiveSha256: preview.body.archiveSha256, reviewHash: preview.body.reviewHash });
    expect(imported.status, JSON.stringify(imported.body)).toBe(201);
    const bot = ((await server.api("GET", "/api/bots?messages=0")).body.bots as any[]).find(candidate => !before.has(candidate.id));
    expect(bot, "the package route brought the bot in").toBeTruthy();
    expect(level(bot), bot.name).toEqual(ASK);
  }, 60_000);
});

describe("SC04 the owner's new-bot level set to Ask", () => {
  let server: Awaited<ReturnType<typeof freshInstall>>;
  beforeAll(async () => { server = await freshInstall({ permissionLevel: "ask" }); }, 60_000);
  afterAll(async () => { await server?.fixture.close(); });

  it("hired bots start on Ask, and the card does not say Automatic", async () => {
    const card = await hireCard(server.api);
    expect(card.subtitle).not.toContain(HIRE_AUTOMATIC_CLAUSE);
    expect(card.subtitle).toMatch(/what most people ask for first\.$/);
    const bots = await hire(server.api, [{ profileId: "starter-solo-business", key: "draft-partner" }]);
    for (const bot of bots) expect(level(bot), bot.name).toEqual(ASK);
  }, 60_000);
});

/** The hire card as the Chief's thread holds it now. No setup read: the app stops polling setup once it goes idle. */
async function hireCardNow(api: Api): Promise<{ subtitle: string }> {
  const bots = (await api("GET", "/api/bots")).body.bots as any[];
  return bots.flatMap(bot => bot.messages ?? []).find((message: any) => message.card?.setup?.key === "chat:hire")?.card;
}

// ASTRA pre-check fcb028122f + e700c73093 (High): the clause was decided once, when the card was appended, so a card already in the
// thread kept promising Automatic after the owner moved new bots to Ask (and the reverse). One row per trigger: the owner's level change
// through PATCH /api/config with no setup read after it, and a level that changed while Murage was closed (restart, upgrade) on the next
// setup read.
describe("SC04 the new-bot level changes after the hire card is shown", () => {
  it("PATCH /api/config Full access -> Ask: the shown card drops the Automatic promise, and the hire starts on Ask", async () => {
    const server = await freshInstall();
    try {
      expect((await hireCard(server.api)).subtitle, "the card was shown at Full access").toContain(HIRE_AUTOMATIC_CLAUSE);
      expect((await server.api("PATCH", "/api/config", { newBots: { permissionLevel: "ask" } })).status).toBe(200);
      expect((await hireCardNow(server.api)).subtitle).not.toContain(HIRE_AUTOMATIC_CLAUSE);
      const bots = await hire(server.api, [{ profileId: "starter-solo-business", key: "draft-partner" }]);
      for (const bot of bots) expect(level(bot), bot.name).toEqual(ASK);
    } finally { await server.fixture.close(); }
  }, 90_000);

  it("PATCH /api/config Ask -> Full access: the shown card gains the Automatic promise, and the hire starts at Full access", async () => {
    const server = await freshInstall({ permissionLevel: "ask" });
    try {
      expect((await hireCard(server.api)).subtitle, "the card was shown at Ask").not.toContain(HIRE_AUTOMATIC_CLAUSE);
      expect((await server.api("PATCH", "/api/config", { newBots: { permissionLevel: "full" } })).status).toBe(200);
      expect((await hireCardNow(server.api)).subtitle).toContain(HIRE_AUTOMATIC_CLAUSE);
      const bots = await hire(server.api, [{ profileId: "starter-solo-business", key: "draft-partner" }]);
      for (const bot of bots) expect(level(bot), bot.name).toEqual(FULL);
    } finally { await server.fixture.close(); }
  }, 90_000);

  it("restart with the level changed on disk (Full access -> Ask): the next setup read drops the promise", async () => {
    const server = await freshInstall();
    try {
      expect((await hireCard(server.api)).subtitle, "the card was shown at Full access").toContain(HIRE_AUTOMATIC_CLAUSE);
      const config = join(server.fixture.info.dataDir, "config.json");
      writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, "utf8")), newBots: { permissionLevel: "ask" } }, null, 2));
      await server.restart();
      expect((await server.api("GET", "/api/setup")).status).toBe(200);
      expect((await hireCardNow(server.api)).subtitle).not.toContain(HIRE_AUTOMATIC_CLAUSE);
    } finally { await server.fixture.close(); }
  }, 90_000);
});
