// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SE17 (SWEEP-1210): the line a bot relays when its phone tools stop being offered mid-turn named
// "Settings → Feature previews → Phone tools", a place that does not exist (the switch is the "Preview" card's
// "Phone tools (preview)" row on the Phone and other devices page), and it said the same where the switch cannot
// help. Boots the real server (scripts/control-murage.ts) with a registered phone and a held turn that was handed
// the phone-jobs capability, then POSTs that turn's own token to /api/internal/device/call after
// (A) the owner turns phone tools off, and (B) the owner shares a bot (Settings sharing route), which no longer turns phone tools off.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

const instrumentation = `process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';`;

let fixture: VerificationServer;
let headers: Record<string, string> = {};
let token: string | undefined;
let botId = "";
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const dump = () => { try { return withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))); } catch { return null; } };
const deviceCall = async () => {
  const response = await fetch(fixture.info.url + "/api/internal/device/call", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ tool: "phone_reminders_read", args: {} }), signal: AbortSignal.timeout(15_000) });
  return { status: response.status, body: await response.json() as any };
};

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource: instrumentation, portRange: { from: 45_400, span: 90 } });
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  expect((await api("PATCH", "/api/config", { features: { phoneTools: true } })).status).toBe(200);
  // a registered phone (the app's own contract registration, through the door's phone envelope)
  const registration = JSON.parse(readFileSync(join(import.meta.dirname, "..", "apps", "mobile", "contract", "phone-jobs.json"), "utf8")).registration.valid;
  await fetch(`${fixture.info.url}/api/phones/self`, { method: "PUT", body: JSON.stringify(registration), headers: { "content-type": "application/json", "x-test-bare-loopback": "1",
    "x-murage-door-token": "c".repeat(64), "x-murage-phone-device": "22222222-2222-4222-8222-222222222222", "x-murage-phone-scope": "jobs" } }).then((response) => response.text(), () => "");
  const model = (await api("GET", "/api/instances")).body.instances.find((instance: any) => instance.instanceId === "verification").models.options[0].id;
  const created = await api("POST", "/api/bots", { name: "Phone off fixture", modelSelection: { instanceId: "verification", model } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  botId = created.body.bot.id;
  expect((await api("PATCH", `/api/bots/${botId}`, { composio: false, computer: "off", browser: false, autoApprove: true, phoneApps: { reminders: "read" } })).status).toBe(200);
  expect((await api("POST", `/api/bots/${botId}/messages`, { threadId: created.body.bot.threadId, text: "__fixture_hold_authority__ phone-off-se17" })).status).toBe(202);
  for (let waited = 0; waited < 30_000 && !JSON.stringify(dump()?.prompt ?? "").includes("phone-off-se17"); waited += 100) await new Promise((resolve) => setTimeout(resolve, 100));
  token = (dump()?.mcpConfig?.mcpServers as Record<string, { env?: Record<string, string> }> | undefined)?.phoneJobs?.env?.MURAGE_CONTROL_TOKEN;
}, 90_000);

afterAll(async () => { await fixture?.close(); });

it("SE17 A: phone tools turned off mid-turn: the bot is told the real switch", async () => {
  expect(token, "the held turn was handed the phone-jobs capability").toBeTruthy();
  expect((await api("PATCH", "/api/config", { features: { phoneTools: false } })).status).toBe(200);
  const answer = await deviceCall();
  expect(answer.body).toEqual({ ok: false, code: "off", text: "Phone tools are off. Turn them on in Settings → Your phone → More → New phone features → Phone tools (preview)." });
}, 60_000);

it("SE17 B: a bot was shared mid-turn: the private chat's phone call still works, with the card (PHONESHARED-1028)", async () => {
  expect(token, "the held turn was handed the phone-jobs capability").toBeTruthy();
  expect((await api("PATCH", "/api/config", { features: { phoneTools: true } })).status).toBe(200);
  const other = await api("POST", "/api/bots", { name: "Shared fixture" });
  expect(other.status, JSON.stringify(other.body)).toBe(201);
  // the desktop sharing route (server/sharing-routes.ts PATCH /api/bots/<id>/sharing) marks the bot shared (store.ts partitionedAt)
  const shared = await api("PATCH", `/api/bots/${other.body.bot.id}/sharing`, { mode: "all" });
  expect(shared.status, JSON.stringify(shared.body)).toBe(200);
  const door = { "content-type": "application/json", "x-test-bare-loopback": "1", "x-murage-door-token": "c".repeat(64), "x-murage-phone-device": "22222222-2222-4222-8222-222222222222", "x-murage-phone-scope": "jobs" };
  const call = deviceCall();
  let offer: any;
  await expect.poll(async () => (offer = ((await (await fetch(`${fixture.info.url}/api/phones/self/jobs`, { headers: door })).json()) as any).jobs?.[0]) !== undefined, { timeout: 10_000 }).toBe(true);
  expect(offer).toMatchObject({ action: "reminders.read", bot: { id: botId } });
  expect(offer).not.toHaveProperty("permission");
  await fetch(`${fixture.info.url}/api/phones/self/jobs/${offer.operationId}/decline`, { method: "POST", headers: door, body: JSON.stringify({ offerId: offer.offerId }) });
  expect((await call).body).toMatchObject({ ok: false, code: "declined" });
}, 60_000);
