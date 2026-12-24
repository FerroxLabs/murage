// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.26 LEDGER B07, unpaired half ("release_pending never shown unpaired"), on a real server over HTTP with the fake Claude CLI.
// The owner picks "My Chrome with the extension" and goes back to the bot's own browser while no extension was ever paired.
// "The old browser connection is still closing" (bot.browserRelease) must not stay. The extension broker fails to start for
// real (its socket path is over the platform limit), as it can on a Mac. Entry point: PATCH /api/bots/:id (server/index.ts browserChoice).
// Same row as BF-E on fix/1026-browserfix-r3 (07afe3f67d, whose releaseBot hunk this lane carries byte-identical), run here on its own
// server so it needs none of that branch's other fakes. Declared fakes: none of the thing under test (the fake Claude CLI only).
// Owners: releaseBot unpaired skip = q1026-browserfix; this witness = q1026-browser-ext; rulings = MAIN.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { confirmedBrowserFields } from "./testing/browser-choice.ts";

const instrumentation = `
const fs = await import('node:fs');
const path = await import('node:path');
const dataDir = fs.realpathSync(process.env.MURAGE_DATA_DIR);
// The extension broker's socket lands over the 100-byte limit, so starting it fails (socket_path_too_long).
process.env.MURAGE_BROWSER_EXTENSION_RUNTIME_ROOT = path.join(dataDir, 'r'.repeat(120));
fs.mkdirSync(process.env.MURAGE_BROWSER_EXTENSION_RUNTIME_ROOT, { recursive: true, mode: 0o700 });
`;

let fixture: VerificationServer;
let model: string;
let headers: Record<string, string> = {};
const api = async (method: string, path: string, body?: unknown) => {
  if (method === "PATCH" && body && typeof body === "object" && ["useMyChrome", "browserTransport"].some((k) => k in (body as object)))
    body = await confirmedBrowserFields(fixture.info.url, headers, path, body as Record<string, unknown>);
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
const state = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === id);

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource: instrumentation, portRange: { from: 19_399, span: 200 } });
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((instance: any) => instance.instanceId === "verification").models.options[0].id;
  expect((await api("PATCH", "/api/config", { features: { browser: true } })).status).toBe(200);
}, 60_000);
afterAll(async () => { await fixture?.close(); });

it("B07 leaving 'My Chrome with the extension' with no extension ever paired leaves no 'still closing' behind", async () => {
  const created = await api("POST", "/api/bots", { name: "Unpaired release fixture", modelSelection: { instanceId: "verification", model } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { composio: false, computer: "off" })).status).toBe(200);
  const toExtension = await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: true, browserTransport: "extension" });
  expect(toExtension.status, JSON.stringify(toExtension.body)).toBe(200);
  expect((await state(bot.id)).browserTransport).toBe("extension");
  const back = await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false });
  expect(back.status, JSON.stringify(back.body)).toBe(200);
  expect((await state(bot.id)).useMyChrome).not.toBe(true);
  // The marker the panel draws as "The old browser connection is still closing".
  expect((await state(bot.id)).browserRelease, "an unpaired bot was left 'still closing'").toBeUndefined();
}, 60_000);

// W-e (DESIGN-BROWSER-1026, F10; ASTRA 5b302ddc71 High 2): no extension paired, the bot is in mode 1 after an earlier switch (the
// extension mode it tried and left), and the owner selects mode 2 ("My Chrome"). Entry point: PATCH /api/bots/:id browserChoice
// (browser-mode-transition.ts:53 throws release_pending for a pending close of any mode). The switch must land and no response
// body or status may carry release_pending or "still closing".
it("W-e no extension paired, mode 1 after an earlier switch: selecting 'My Chrome' lands and never says 'still closing'", async () => {
  const created = await api("POST", "/api/bots", { name: "Unpaired mode two fixture", modelSelection: { instanceId: "verification", model } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { composio: false, computer: "off" })).status).toBe(200);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: true, browserTransport: "extension" })).status).toBe(200);
  // The earlier switch leaves a REAL pending close: an unconfirmed task save left behind (a crash mid-write) counts as a saved task
  // (fail closed, browser-extension-integration.ts savedBindingFor), so leaving the extension mode tries the broker, which cannot start.
  const unconfirmed = join(fixture.info.dataDir, "browser-extension", "state.json.unconfirmed");
  mkdirSync(dirname(unconfirmed), { recursive: true });
  writeFileSync(unconfirmed, "");
  try {
    expect((await api("PATCH", `/api/bots/${bot.id}`, { useMyChrome: false })).status).toBe(200);
    expect((await state(bot.id)).browserMode).toBe("builtin");
    expect((await state(bot.id)).browserRelease?.mode, "the earlier switch left no pending close: the row would not reach browser-mode-transition.ts:53").toBe("chrome-extension");
  } finally { rmSync(unconfirmed, { force: true }); }
  // Nothing of the extension's is saved any more. The owner selects mode 2.
  const preview = await api("GET", `/api/bots/${bot.id}/browser-choice/preview?mode=chrome-direct`);
  expect(preview.status, JSON.stringify(preview.body)).toBe(200);
  const picked = await api("PATCH", `/api/bots/${bot.id}`, { browserChoice: { mode: "chrome-direct", baseRevision: preview.body.baseRevision, disclosureKey: preview.body.disclosure.disclosureKey } });
  const panel = await api("GET", `/api/bots/${bot.id}/browser-extension`);
  const seen = JSON.stringify([picked.body, panel.body, await state(bot.id)]);
  expect(seen, "an unpaired bot's switch to My Chrome was refused as 'still closing'").not.toMatch(/release_pending|still closing/i);
  expect(picked.status, JSON.stringify(picked.body)).toBe(200);
  expect((await state(bot.id)).browserMode, "the switch to My Chrome did not land").toBe("chrome-direct");
}, 60_000);
