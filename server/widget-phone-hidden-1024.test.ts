// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// GH51 (ASTRA q1024-gh51 13cf9eb214 High): the paired phone may press and reopen a chat widget
// (POST /api/threads/:id/widgets/:id/respond|reopen), but only in a thread its sidebar shows. A bot hidden after
// the phone kept its thread and widget ids answers exactly like a conversation that does not exist: nothing is
// sent, settled or reopened. The desktop still sees the hidden bot. Real isolated server, real phone launch proof.
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { readFileSync } from "node:fs";

const COMPANION_TOKEN = "c".repeat(64);
// the paired phone, as the companion forwards it: the launch credential it shares with this harness
const PHONE = { "x-test-bare-loopback": "1", "x-murage-companion": "1", "x-murage-companion-token": COMPANION_TOKEN };
let fixture: VerificationServer; let desktop: Record<string, string> = {}; let model = "";
const instrumentation = `
process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';
process.env.FAKE_CLAUDE_MODE='hang';
`;
async function api(method: string, path: string, body?: unknown, extra: Record<string, string> = desktop) {
  const res = await fetch(fixture.info.url + path, { method, headers: { ...extra, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => ({})) as any };
}
const dump = () => { try { return withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8"))); } catch { return undefined; } };
/** Polls `probe` until it answers something truthy (beforeAll has no expect.poll); throws after `ms`. */
async function waitFor<T>(probe: () => T | undefined | Promise<T | undefined>, ms: number): Promise<T> {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 150))) {
    const value = await probe();
    if (value) return value;
  }
  throw new Error("fixture: timed out waiting");
}
async function showWidget(bot: any, marker: string, widget: unknown): Promise<string> {
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `__fixture_hold_authority__ ${marker}` })).status).toBe(202);
  const token = await waitFor(() => { const d = dump(); return JSON.stringify(d?.prompt ?? "").includes(marker) ? d.mcpConfig?.mcpServers?.agents?.env?.MURAGE_COMMS_TOKEN as string | undefined : undefined; }, 20000);
  try {
    const res = await fetch(fixture.info.url + "/api/internal/show-widget", { method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: JSON.stringify({ widget }) });
    expect(res.status).toBe(201);
    return ((await res.json()) as any).widgetId as string;
  } finally {
    await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
    await waitFor(async () => !(await api("GET", "/api/bots?messages=0")).body.bots.some((one: any) => one.id === bot.id && one.busy) || undefined, 15000);
  }
}
const ownerSends = (sendId: string) => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return (db.prepare("SELECT COUNT(*) AS n FROM owner_sends WHERE send_id = ?").get(sendId) as { n: number }).n; } finally { db.close(); }
};
const widgetRows = async (threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[]).filter((message) => message.widget);
const CHOICE = { type: "Card", title: "Pick one", confirm: { label: "Go", action: { type: "go" } }, children: [{ type: "Select", name: "pick", label: "Pick", options: [{ label: "A", value: "a" }, { label: "B", value: "b" }] }] };

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, { instrumentationSource: instrumentation, env: { MURAGE_COMPANION_TOKEN: COMPANION_TOKEN } });
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  model = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
}, 60000);
afterAll(async () => { await fixture?.close(); });

// One fixture: a bot with three widgets (one answered on the desktop, so it can be reopened; two left open), then hidden.
// Each witness is its own test, so the pre-fix server reaches every one of them on its own.
let bot: any; let settledId = ""; let openId = ""; let controlId = "";
const press = async (widgetId: string) => ({ ref: "confirm", rev: (await widgetRows(bot.threadId)).find((m) => m.widget.id === widgetId).widget.rev, values: { pick: "a" } });
// the answer a conversation that does not exist already had before GH51 (no bot owns the thread)
const MISSING = [404, { error: "unknown conversation" }];
beforeAll(async () => {
  bot = (await api("POST", "/api/bots", { name: "Widget visibility fixture", modelSelection: { instanceId: "verification", model } })).body.bot;
  await api("PATCH", `/api/bots/${bot.id}`, { browser: false, computer: "off", composio: false });
  settledId = await showWidget(bot, "widget to settle", CHOICE);
  openId = await showWidget(bot, "widget left open", CHOICE);
  controlId = await showWidget(bot, "widget for the control", CHOICE);
  expect((await api("POST", `/api/threads/${bot.threadId}/widgets/${settledId}/respond`, await press(settledId))).status).toBe(200);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { hidden: true })).status).toBe(200);
}, 120000);

it("a hidden bot's widget, reopened from the phone with retained ids, answers like a missing conversation and reopens nothing", async () => {
  const widgetsBefore = (await widgetRows(bot.threadId)).length;
  const hiddenReopen = await api("POST", `/api/threads/${bot.threadId}/widgets/${settledId}/reopen`, {}, PHONE);
  expect([hiddenReopen.status, hiddenReopen.body]).toEqual(MISSING);
  expect((await widgetRows(bot.threadId)).length).toBe(widgetsBefore);
}, 60000);

it("a hidden bot's open widget, pressed from the phone with retained ids, answers like a missing conversation: nothing settled, nothing sent", async () => {
  const hiddenPress = await api("POST", `/api/threads/${bot.threadId}/widgets/${openId}/respond`, await press(openId), PHONE);
  expect([hiddenPress.status, hiddenPress.body]).toEqual(MISSING);
  expect(ownerSends(`widget-${openId}`)).toBe(0);
  expect((await widgetRows(bot.threadId)).find((m) => m.widget.id === openId).widget.settled).toBeUndefined();
}, 60000);

it("that is exactly how a thread that does not exist answers the phone", async () => {
  const missingPress = await api("POST", "/api/threads/no-such-thread/widgets/no-such-widget/respond", await press(openId), PHONE);
  const missingReopen = await api("POST", "/api/threads/no-such-thread/widgets/no-such-widget/reopen", {}, PHONE);
  expect([missingPress.status, missingPress.body]).toEqual(MISSING);
  expect([missingReopen.status, missingReopen.body]).toEqual(MISSING);
}, 60000);

it("control: the desktop still reopens in the hidden bot, and once shown again the same phone press goes through", async () => {
  expect((await api("POST", `/api/threads/${bot.threadId}/widgets/${settledId}/reopen`, {})).status).toBe(201);
  expect((await api("PATCH", `/api/bots/${bot.id}`, { hidden: false })).status).toBe(200);
  // the refusals above were the visibility check, not the phone's proof
  const shownPress = await api("POST", `/api/threads/${bot.threadId}/widgets/${controlId}/respond`, await press(controlId), PHONE);
  expect(shownPress.status).toBe(200);
  expect(ownerSends(`widget-${controlId}`)).toBe(1);
}, 60000);
