// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// F33 staged create (train 1, MAIN-RULING TRAIN 1 FINDINGS (d)): on a fresh install a bot made by a bot starts at Ask, also when its
// create is staged while the maker's turn is open (POST /api/internal/create-bot -> botOutsideWrites.staging) and only activates when
// that turn settles. W-F33-ROUTES (automatic-default-routes-api.test.ts) reaches the staged branch only by timing; the fake ACP engine's
// create-peer mode always creates inside the open turn, so the staged seat is the one this test settles. Booted server over HTTP.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { FAKE_ENGINE_NAME, launchVerificationServer, verificationInstances } from "../scripts/control-murage.ts";

const level = (bot: { autoApprove?: boolean; fullAccess?: boolean; noLimits?: boolean } | undefined) =>
  !bot ? "missing" : !bot.autoApprove ? "ask" : !bot.fullAccess ? "auto" : bot.noLimits ? "no-limits" : "full";

it("W-F33-STAGED: on a fresh install a bot made inside an open turn activates at Ask, not at its maker's Automatic level", async () => {
  const cli = fileURLToPath(new URL("./testing/fake-acp-cli.ts", import.meta.url));
  // only the engine's sign-in file is written before boot: config.json must not exist yet, or the install is not fresh
  const fixture = await launchVerificationServer(process.env, undefined, { freshInstall: true, instrumentationSource: `
    const fs = await import('node:fs'), path = await import('node:path');
    fs.mkdirSync(path.join(process.env.HOME, '.fuigo'), {recursive:true});
    fs.writeFileSync(path.join(process.env.HOME, '.fuigo', 'auth.json'), '{}');
  ` });
  try {
    const dataDir = fixture.info.dataDir, gate = join(dataDir, "finish-staged");
    const config = join(dataDir, "config.json");
    const saved = JSON.parse(readFileSync(config, "utf8"));
    expect(saved.automaticNotice, "the install is fresh-seeded").toBeDefined();
    writeFileSync(config, JSON.stringify({ ...saved, instances: { ...verificationInstances(join(dataDir, FAKE_ENGINE_NAME)),
      creator: { driver: "fuigoAgent", displayName: "Bot creation fixture", environment: { FAKE_ACP_MODE: "create-peer", FAKE_ACP_MCP_READY: "1",
        FAKE_BOTCREATE_TWO: "0", FAKE_BOTCREATE_NAME: "Staged Made", FAKE_BOTCREATE_GATE: gate }, config: { cli, fullAuto: true } } } }, null, 2));
    await fixture.restart();
    const { secret } = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    const api = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(fixture.info.url + path, { signal: AbortSignal.timeout(30_000), method, headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": secret, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const text = await res.text();
      return { status: res.status, body: (() => { try { return JSON.parse(text); } catch { return text; } })() as any };
    };
    const bots = () => JSON.parse(readFileSync(join(dataDir, "bots.json"), "utf8")) as any[];
    await api("POST", "/api/memory/action", { action: "configure", mode: "off" });
    // The restart replaced the seeded chief's engine. Birth can copy that chief when the creator has no listed models.
    const engine = (await api("GET", "/api/instances")).body.instances.find((item: any) => item.instanceId === "verification");
    const modelSelection = { instanceId: engine.instanceId, model: engine.models.options[0].id };
    expect((await api("PATCH", `/api/bots/${bots()[0].id}`, { modelSelection })).status).toBe(200);
    const made = await api("POST", "/api/bots", { name: "Staged Lead", section: "Studio", modelSelection: { instanceId: "creator", model: "fake-model" } });
    if (made.status !== 201) throw new Error(`setup: POST /api/bots answered ${made.status} ${JSON.stringify(made.body)}`);
    const lead = made.body.bot;
    // control row: the owner's own bot takes the seeded Automatic level, so a copy of the maker's level would be Full
    expect(level(lead), "the owner's own bot").toBe("full");
    const patched = await api("PATCH", `/api/bots/${lead.id}`, { chiefOfStaff: true, chiefScope: "section", computer: "off", browser: false, composio: false });
    if (patched.status !== 200) throw new Error(`setup: PATCH lead answered ${patched.status} ${JSON.stringify(patched.body)}`);
    expect((await api("POST", `/api/bots/${lead.id}/messages`, { text: "Create Staged Made." })).status).toBe(202);
    // create-peer delegates once before waiting at the gate. That write changes the staged revision.
    const seat = () => bots().find(bot => bot.name === "Staged Made");
    await expect.poll(() => {
      const staged = seat()?.staged;
      return [staged?.reason, staged?.heldWork.length];
    }, { timeout: 30_000, interval: 250 }).toEqual(["turn-open", 1]);
    const id = seat().id;
    writeFileSync(gate, "1");
    let settled: any;
    await expect.poll(() => {
      settled = seat();
      return settled?.id === id && !settled.staged;
    }, { timeout: 30_000, interval: 250 }).toBe(true);
    // THE ASSERTION: the activated seat is at Ask
    expect(level(settled), "a bot made by a bot, staged then activated, starts at Ask").toBe("ask");
  } finally { await fixture.close(); }
}, 240_000);
