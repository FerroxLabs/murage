// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// BOOTED (real server, real HTTP, fake engines). A bot whose helper's turn failed read "its provider had an error" or "it did not say why",
// while the helper's own chat named the reason. The asking bot, and the owner in its chat, now read the kind of failure, in fixed words. The
// service's own text still stays in the helper's chat: it can hold a key's name, an address or a path.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

/** What the fake service says for a bill that is not paid; the last words stand for text that must not travel. */
const UNPAID = "API Error: 402 Your credit balance is too low. FIXTURE-SERVICE-TEXT";
let fixture: VerificationServer, desktop: Record<string, string>;
const post = async (path: string, body: unknown, headers: Record<string, string> = desktop, method = "POST") => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const newBot = async (name: string, instanceId?: string) => {
  const bot = (await post("/api/bots", { name })).body.bot as { id: string; threadId: string };
  if (instanceId) expect((await post(`/api/bots/${bot.id}`, { modelSelection: { instanceId, model: "claude-sonnet-5" } }, desktop, "PATCH")).status).toBe(200);
  return bot;
};
type Turn = { pid: number; mcpConfig?: { mcpServers?: Record<string, { env?: Record<string, string> }> } };
/** The asking bot's turn, held open by the fake engine; its comms token is what its tools answer with. */
async function heldTurn(bot: { id: string; threadId: string }, tag: string): Promise<{ token: string; finish: () => void }> {
  expect((await post(`/api/bots/${bot.id}/messages`, { text: `${tag} __fixture_hold_authority__` })).status).toBeLessThan(300);
  let turn: Turn | undefined;
  await expect.poll(() => {
    let lines: string[] = [];
    try { lines = readFileSync(fixture.fixtureDumpLogPath, "utf8").split("\n"); } catch { /* not yet */ }
    const line = lines.findLast(text => text.includes(tag));
    if (line) turn = withTurnSecrets(JSON.parse(line) as Turn);
    return turn !== undefined;
  }, { timeout: 40_000 }).toBe(true);
  const token = Object.values(turn!.mcpConfig?.mcpServers ?? {}).map(server => server.env?.MURAGE_COMMS_TOKEN).find(Boolean)!;
  return { token, finish: () => writeFileSync(join(fixture.fixtureFinishGateDir, String(turn!.pid)), "finish") };
}

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, instrumentationSource: `
    const fs = await import("node:fs"), path = await import("node:path");
    const file = path.join(process.env.MURAGE_DATA_DIR, "config.json"), cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    cfg.instances.unpaid = { ...cfg.instances.verification, displayName: "Unpaid fixture", environment: { ...(cfg.instances.verification.environment ?? {}),
      FAKE_CLAUDE_MODE: "api-error", FAKE_CLAUDE_API_ERROR: ${JSON.stringify(UNPAID)} } };
    cfg.instances.unnamed = { ...cfg.instances.unpaid, displayName: "Unnamed ending fixture", environment: { ...cfg.instances.unpaid.environment, FAKE_CLAUDE_MODE: "api-error-no-reason" } };
    cfg.instances.gone = { ...cfg.instances.verification, displayName: "Gone fixture", environment: { ...(cfg.instances.verification.environment ?? {}), FAKE_CLAUDE_MODE: "exit-early" } };
    fs.writeFileSync(file, JSON.stringify(cfg));
  ` });
  const secret = (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret;
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
}, 90_000);
afterAll(async () => { await fixture?.close(); });

it("an asked helper whose engine stopped without an answer: the asking bot is told so", async () => {
  const lead = await newBot("Lead ask"), helper = await newBot("Helper ask", "gone");
  const turn = await heldTurn(lead, "ASK_1028");
  try {
    const asked = await post("/api/internal/ask-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: helper.id, message: "Look this up." }, { authorization: `Bearer ${turn.token}` });
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    expect(asked.body.text).toBe("(the bot's turn did not finish: its engine did not start, or stopped before it finished)");
  } finally { turn.finish(); }
}, 120_000);

it.each([["refuses over payment", "unpaid", "hand"], ["refuses over payment and ends the turn without a stop reason", "unnamed", "noreason"]])("a helper whose AI service %s: the result row in the asking chat says so", async (_case, instance, tag) => {
  const lead = await newBot(`Lead ${tag}`), helper = await newBot(`Helper ${tag}`, instance);
  const turn = await heldTurn(lead, `HAND_1028_${tag}`);
  const sent = await post("/api/internal/delegate-bot", { fromBotId: lead.id, fromThreadId: lead.threadId, toBotId: helper.id, message: "Do this." }, { authorization: `Bearer ${turn.token}` });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  turn.finish();
  const rows = () => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { return JSON.stringify(db.prepare("SELECT text, json FROM messages WHERE thread_id = ?").all(lead.threadId)); } finally { db.close(); }
  };
  await expect.poll(rows, { timeout: 60_000, interval: 250 }).toContain("did not finish");
  expect(rows()).toContain("did not finish: Delegated turn did not finish: its AI service refused it over payment, a spending limit or account access");
}, 150_000);
