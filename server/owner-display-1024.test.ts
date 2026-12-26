// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1024-s-display (DEEPDIVE-display rows 1, 2, 3; Sean ruling owner-chat-no-holds). Owners: lane q1024-s-display owns these witnesses
// and the changes to transcript-page.ts (sanitizeDisplayTextUnit, the owner read of a stored row), owner-display.ts (shownErrorReason,
// shownErrorDetails) and index.ts (the runtime-event fold: audienceMasked, tool rows, error rows); rulings = MAIN.
//
// In the owner's own direct chat the owner reads his tool rows, his error reasons and every field of his rows, with credential
// shapes masked in place. One secret hit never blanks a sibling field, deletes the row's attachments, withholds a tool's name or
// hides why a turn failed. Shared audiences keep the whole-row mask (asserted below). Rows 2 and 3 run on the real server
// (scripts/control-murage.ts, POST /api/bots/:id/messages, the real Claude driver over the fake CLI); row 1 enters through
// transcript-page.ts wireThread, the function every transcript route calls with the route's own ownerOnly proof.
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";
import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import { Store } from "./store.ts";
import { wireThread } from "./transcript-page.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const WS = mkdtempSync(join(tmpdir(), "sdisplay-ws-"));
// generated fixture values, assembled at run time
const LONG24 = "Hy3Pz8Qa" + "5Rc1Vb6M" + "n2Ks7Lx4";
const SHAPED = "gh" + "p_" + "Q7wE2rT9yU4iO1pA6sD3fG8hJ5kL0zXcVbN4";
const KEY_TOOL_OUT = `checked the notes: the line \`token: ${LONG24}\` is still there, unchanged.\n`;
const WITHHELD_TOOL = "Tool details withheld";
const WITHHELD_ERROR = "Murage could not show the reason for this error.";
const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });

describe("q1024-s-display (1) the owner's read of a stored row masks per field", () => {
  beforeEach(() => removeTempDirSync(DATA_DIR));
  // the hit sits in an attachment name: the store's write scan covers a tool's own fields, the read scan covers every display field
  const row = () => ({ role: "bot", kind: "activity", tool: { name: "Read the deploy notes", summary: "two files", detail: "plain detail" },
    attachments: [{ name: `${SHAPED}.txt`, mime: "text/plain", path: "/work/report.txt" }, { name: "second.txt", mime: "text/plain", path: "/work/second.txt" }], widget: { id: "booking", root: { type: "Card", children: [{ type: "DatePicker", name: "date" }] } } });
  function readRow(ownerOnly: boolean) {
    const store = new Store(selection), bot = store.createBot();
    const saved = store.appendMessage(bot.threadId, row() as never);
    const reader = new Store(selection);
    const wire = wireThread(reader, bot.threadId, { messages: reader.messagesFor(bot.threadId) }, { ownerOnly });
    return wire.messages.find((m: any) => m.id === saved.id) as any;
  }
  it("OV-SIBLINGS one hit in a field keeps the row's other fields and both attachments for the owner", () => {
    const shown = readRow(true);
    // base dd347755ae: name, summary and detail were blanked by the one hit in the attachment name, and the attachments deleted
    expect([shown.tool.name, shown.tool.summary, shown.tool.detail]).toEqual(["Read the deploy notes", "two files", "plain detail"]);
    expect([shown.attachments?.map((a: any) => a.path), shown.widget?.id]).toEqual([["/work/report.txt", "/work/second.txt"], "booking"]);
    // RE-PINNED q1026-ownerverb r19 (MAIN-RULING 2026-12-17T15:39:49Z, owner chat verbatim): the owner's own read shows the attachment name as written (was: not.toContain(SHAPED));
    // OV-SHARED below keeps the shared reader's whole-row mask
    expect(shown.attachments?.map((a: any) => a.name)).toEqual([`${SHAPED}.txt`, "second.txt"]);
  });
  it("the level a card's turn asked at stays in the store: no reader gets it", () => {
    const store = new Store(selection), bot = store.createBot();
    store.setCardLevel(() => ({ permissionMode: "ask", triggerSource: "manual" }));
    const saved = store.appendMessage(bot.threadId, { role: "bot", kind: "secret", text: "A key is needed" } as never) as any;
    expect(saved.continueAt).toEqual({ permissionMode: "ask", triggerSource: "manual" });
    for (const slim of [true, false]) expect(wireThread(store, bot.threadId, { message: saved }, { slim, ownerOnly: true }).message).not.toHaveProperty("continueAt");
  });
  it("OV-SHARED a shared reader of the same row keeps the whole-row mask and loses the attachments", () => {
    const shown = readRow(false);
    expect(JSON.stringify(shown)).not.toContain(SHAPED);
    expect(shown.tool.name).toBe("«redacted»");
    expect(shown.attachments).toBeUndefined();
  });
});

let fixture: VerificationServer, headers: Record<string, string> = {};
const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${fixture.info.url}${path}`, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) as any };
};
const transcript = async (threadId: string): Promise<any[]> => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body?.messages ?? []) as any[];
async function poll<T>(read: () => Promise<T | null> | T | null, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) { const value = await read(); if (value) return value; if (Date.now() > deadline) return null; await new Promise(r => setTimeout(r, 300)); }
}
type Step = [kind: "text" | "tool" | "die", text: string, code?: number];
const again = (steps: Step[]) => [steps, steps, steps, steps];
// the first tool result prints a labelled key: the turn's own secret scan latches, which on base masks every LATER row of the turn
const SCRIPTS: Record<string, Step[][]> = {
  toolsrows: again([["tool", KEY_TOOL_OUT], ["tool", "second step ran fine\n"], ["tool", "third step ran fine\n"], ["text", "All three steps ran."]]),
  errlatched: again([["tool", KEY_TOOL_OUT], ["die", "fixturecli: the plan limit was reached for this workspace", 7]]),
};
async function createBot(script: string) {
  const created = await api("POST", "/api/bots", { name: `Fixture ${script}`, modelSelection: { instanceId: script, model: "claude-sonnet-5" } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return bot;
}
/** Send one message, wait until the transcript holds a row matching `done` and stops growing, return the turn's rows. */
async function turn(bot: { id: string; threadId: string }, text: string, done: (rows: any[]) => boolean) {
  const seeded = new Set((await transcript(bot.threadId)).map(m => m.id));
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text });
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  let last = -1, still = 0;
  const ended = await poll(async () => {
    const rows = (await transcript(bot.threadId)).filter(m => !seeded.has(m.id));
    still = rows.length === last ? still + 1 : 0; last = rows.length;
    return done(rows) && still >= 4 ? rows : null;
  }, 90_000);
  return { ended: ended !== null, rows: ended ?? (await transcript(bot.threadId)).filter(m => !seeded.has(m.id)) };
}
const toolRows = (rows: any[]) => rows.filter(m => m.role === "bot" && m.kind === "activity" && m.tool && !/^(error:|Loading |Memory wasn't ready)/.test(String(m.tool.name))); // not the server's own readiness rows
const errorRows = (rows: any[]) => rows.filter(m => m.role === "bot" && m.kind === "activity" && String(m.tool?.name ?? "").startsWith("error:"));

describe("q1024-s-display (2, 3) the owner's own chat after a turn whose secret scan latched", () => {
  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    const instances = Object.fromEntries(Object.entries(SCRIPTS).map(([name, turns]) => [name, { driver: "claudeAgent", displayName: `Claude fixture ${name}`, config: { cli: FAKE_CLAUDE }, environment: { FAKE_CLAUDE_SCRIPT: JSON.stringify(turns) } }]));
    fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 60_000, instrumentationSource: `${POWER_BLOCK_UNWRAP_SOURCE}
      const fs=await import('node:fs'); const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      Object.assign(cfg.instances, ${JSON.stringify(instances)});
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 90_000);
  afterAll(async () => { await fixture?.close(); rmSync(WS, { recursive: true, force: true }); });

  it("OT-TOOLS (2) every tool row of the turn keeps its own name and its result; none reads \"Tool details withheld\"", async () => {
    const t = await turn(await createBot("toolsrows"), "Run the three steps.", rows => rows.some(m => m.role === "bot" && m.kind === "text"));
    expect(t.ended).toBe(true);
    const tools = toolRows(t.rows);
    expect(tools.length).toBeGreaterThanOrEqual(3);
    // base dd347755ae: the first tool row reads "Bash", every later one of the latched turn reads the withheld line
    expect(tools.map(m => m.tool.name)).not.toContain(WITHHELD_TOOL);
    expect(tools.map(m => String(m.tool.name).startsWith("Bash"))).toEqual(tools.map(() => true));
    // and its action (what the tool did) is kept on every row, the turn-wide mask never drops it for the owner (audienceMasked)
    expect(tools.map(m => Boolean(m.tool.action))).toEqual(tools.map(() => true));
    // the owner's read never carries the key itself
    expect(JSON.stringify(t.rows)).not.toContain(LONG24);
  }, 240_000);

  it("OT-ERROR (3) the owner reads why the turn failed; the error row is not the withheld sentence", async () => {
    const t = await turn(await createBot("errlatched"), "Run the step.", rows => errorRows(rows).length > 0);
    expect(t.ended).toBe(true);
    const errors = errorRows(t.rows);
    const said = errors.map(m => `${m.tool.name}\n${m.tool.errorDetails ?? ""}`).join("\n");
    // base dd347755ae: "error: Murage could not show the reason for this error." after the latched tool result
    expect(said).not.toContain(WITHHELD_ERROR);
    expect(said).toContain("the plan limit was reached for this workspace");
    expect(said).not.toContain(LONG24);
  }, 240_000);
});
