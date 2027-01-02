// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// F33 on an UPGRADED install (MAIN-RULING 2026-12-15 new-bot default; q1026-permtests open rows): the two creation routes the upgrade
// witnesses in automatic-default-api.test.ts did not reach. A bot the owner creates is Full; every other creation follows the Chief
// (index.ts ownerPermissionDefault, non-owner branch): at Ask for the Chief 1.0.23 left behind, at Automatic for a Chief the owner set there.
//  - POST /api/bots/:id/sharing/copy (sharing-routes.ts copyForTeam).
//  - POST /api/browser-extension/clients pair (index.ts pairing branch). Only the browser-extension bridge module is replaced, by the same
//    connected-profile stand-in automatic-default-active-routes-api.test.ts uses; the route and createBot run as shipped.
// Booted server over HTTP on a data folder holding a config.json that has run before and the bots 1.0.23 left in bots.json.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const level = (bot: { autoApprove?: boolean; fullAccess?: boolean; noLimits?: boolean } | undefined) =>
  !bot ? "missing" : !bot.autoApprove ? "ask" : !bot.fullAccess ? "auto" : bot.noLimits ? "no-limits" : "full";
const PROFILE = "fixtureprofile";
const instrumentation = `
const fs = await import('node:fs'), path = await import('node:path');
const { seedBrowserApprovals } = await import(${JSON.stringify(new URL('./testing/private-test-dir.ts', import.meta.url).href)});
seedBrowserApprovals(process.env.MURAGE_DATA_DIR);
const { registerHooks } = await import('node:module');
registerHooks({ load(url, context, next) {
  if (url.endsWith('/browser-extension-integration.ts')) return { format: 'module', shortCircuit: true, source: \`export class BrowserExtensionIntegration{constructor(){this.approvals={resolve:()=>false,drain:async()=>{}};}async start(){return this;}status(){return {profiles:[{profileId:'${PROFILE}',browser:'chrome',name:'Fixture profile'}],bindings:[]};}hostConfigPath(){return 'fixture-helper';}async dispatch(){return {tools:[]};}cancelThread(){}async ownerAction(){}async close(){}}export function routineThreadSignal(){return ()=>false;}export function delegatedTurnUnattended(){return false;}\` };
  return next(url, context);
} });
`;
/** Bots as 1.0.23 left them: a workspace Chief never given a level (Ask), and a bot the owner raised to Full access. */
const upgradedBot = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, threadId: `${id}-thread`, name, title: "", description: "",
  notifications: true, color: "blue", unread: false, modelSelection: { instanceId: "verification", model: "fixture" }, resumeCursors: {}, createdAt: 1, ...extra });
let fixture: VerificationServer;
let owner: Record<string, string> = {};
const call = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(fixture.info.url + path, { signal: AbortSignal.timeout(30_000), method, headers: { ...owner, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: (() => { try { return JSON.parse(text); } catch { return text; } })() as any };
};
const ok = async (method: string, path: string, body?: unknown) => {
  const answer = await call(method, path, body);
  if (answer.status < 200 || answer.status > 299) throw new Error(`setup: ${method} ${path} answered ${answer.status} ${JSON.stringify(answer.body)}`);
  return answer.body;
};
const stored = () => JSON.parse(readFileSync(join(fixture.info.dataDir, "bots.json"), "utf8")) as Array<{ id: string; name: string; autoApprove?: boolean; fullAccess?: boolean; noLimits?: boolean }>;
const kept = () => Object.fromEntries(stored().filter(bot => bot.id.startsWith("f33-")).map(bot => [bot.id, level(bot)]));

// Each row runs four times: the Ask Chief 1.0.23 left behind, a Chief the owner set to Automatic or Full access, and the kept Ask Chief after the owner set
// a new-bot level (Automatic) in Settings. The second fixture tells "follows the Chief" apart from "always Ask"; the third tells "takes the
// owner's new-bot level" apart from "follows the Chief" (index.ts ownerPermissionDefault: a new-bot level wins for every creation).
// The owner's own bot is Full under the kept Ask Chief and takes an explicit Chief level or a new-bot level (MAIN-RULING 2026-12-15).
for (const [chiefLevel, ownerLevel, chiefExtra, newBots] of [["ask", "full", {}, undefined], ["auto", "auto", { autoApprove: true, fullAccess: false, permissionExplicit: true, permissionRev: 1 }, undefined],
  ["ask", "auto", {}, "auto"], ["full", "full", { autoApprove: true, fullAccess: true, fullAccessAcknowledgedAt: 1, permissionExplicit: true, permissionRev: 1 }, undefined]] as const) {
const KEPT = { "f33-chief": chiefLevel, "f33-full": "full" };
const routeLevel = newBots ?? chiefLevel;
const source = newBots ? `the owner's new-bot level ${newBots} over the kept ${chiefLevel} Chief` : `the kept ${chiefLevel} Chief`;
describe(`W-F33-UPGRADE-ROUTES2: upgraded install, a team copy and a paired browser client follow ${source}`, () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation, seedFiles: { "bots.json": JSON.stringify([
      upgradedBot("f33-chief", "F33 kept chief", { chiefOfStaff: true, chiefScope: "workspace", ...chiefExtra }),
      upgradedBot("f33-full", "F33 kept full", { autoApprove: true, fullAccess: true, fullAccessAcknowledgedAt: 1, permissionExplicit: true, permissionRev: 1 })]) } });
    const { secret } = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    owner = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
    await ok("POST", "/api/memory/action", { action: "configure", mode: "off" });
    // the install is an upgrade, not a fresh seed: no notice mark, no new-bot level, and every kept level as 1.0.23 left it
    const config = join(fixture.info.dataDir, "config.json");
    const cfg = existsSync(config) ? JSON.parse(readFileSync(config, "utf8")) : {};
    if (cfg.automaticNotice !== undefined || cfg.newBots?.permissionLevel !== undefined) throw new Error(`setup: not an upgraded install ${JSON.stringify(cfg.automaticNotice)}`);
    if (JSON.stringify(kept()) !== JSON.stringify(KEPT)) throw new Error(`setup: kept levels moved at boot ${JSON.stringify(kept())}`);
    if (newBots) {
      await ok("PATCH", "/api/config", { newBots: { permissionLevel: newBots } });
      const saved = JSON.parse(readFileSync(config, "utf8"));
      if (saved.newBots?.permissionLevel !== newBots || saved.automaticNotice !== undefined) throw new Error(`setup: new-bot level not saved ${JSON.stringify(saved.newBots)}`);
    }
  }, 240_000);
  afterAll(async () => { await fixture?.close(); });

  it(`a copy for a team starts at ${routeLevel} (${source}), while the owner's own bot is ${ownerLevel}`, async () => {
    const director = (await ok("POST", "/api/bots", { name: "Upgrade Director" })).bot;
    expect(level(director), "control: the owner's own bot after the upgrade").toBe(ownerLevel);
    const sales = (await ok("POST", "/api/bots", { name: "Upgrade Sales" })).bot;
    await ok("PATCH", `/api/bots/${sales.id}`, { section: "Sales", chiefOfStaff: true });
    await ok("PATCH", `/api/bots/${director.id}/sharing`, { mode: "all" });
    const team = ((await ok("GET", `/api/bots/${director.id}/sharing`)).teams as Array<{ id: string; name: string }>).find(item => item.name === "Sales");
    if (!team) throw new Error("setup: the Sales team is not offered for a copy");
    const copy = await call("POST", `/api/bots/${director.id}/sharing/copy`, { teamId: team.id });
    expect(copy.status, JSON.stringify(copy.body)).toBe(201);
    expect(level(stored().find(bot => bot.id === copy.body?.bot?.id)), `a copy for a team on an upgraded install follows ${source}`).toBe(routeLevel);
    expect(kept()).toEqual(KEPT);
  }, 120_000);

  // X12: a team file can be someone else's, so its bots never take the Chief's level; only the owner's own new-bot level counts for them
  it(`an imported team starts at ${newBots ?? "ask"} (${source})`, async () => {
    for (const mode of ["add", "project"]) {
      const name = `Upgrade Imported ${mode}`;
      const imported = await call("POST", `/api/teams/import?mode=${mode}`, { format: "murage.team", version: 2, team: { name: `Upgrade team ${mode}`, members: [
        { key: "lead", name, title: "Lead", description: "Imported fixture.", appearance: { color: "purple" } }] } });
      expect(imported.status, JSON.stringify(imported.body)).toBe(201);
      expect(level(stored().find(bot => bot.name === name)), mode).toBe(newBots ?? "ask");
    }
    expect(kept()).toEqual(KEPT);
  }, 120_000);

  it(`a browser client paired on an upgraded install starts at ${routeLevel} (${source})`, async () => {
    await ok("POST", "/api/browser-extension/clients", { action: "enabled", enabled: true });
    const preview = await ok("POST", "/api/browser-extension/clients", { action: "preview", label: "Upgrade Paired", profileId: PROFILE });
    const paired = await call("POST", "/api/browser-extension/clients", { action: "pair", label: "Upgrade Paired", profileId: PROFILE, disclosureKey: preview.disclosure.disclosureKey });
    // the bot is made before the browser choice is applied: read it by name, then check the route finished
    const client = stored().find(bot => bot.name === "Upgrade Paired");
    if (!client) throw new Error(`setup: pairing made no bot (${paired.status} ${JSON.stringify(paired.body)})`);
    expect(level(client), `a paired browser client's bot on an upgraded install follows ${source}`).toBe(routeLevel);
    expect(paired.status, JSON.stringify(paired.body)).toBe(201);
    expect(kept()).toEqual(KEPT);
  }, 120_000);
});
}
