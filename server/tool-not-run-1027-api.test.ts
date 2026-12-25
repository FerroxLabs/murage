// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A step the engine ended without running it (tool_call_update failed, _meta["fuigo/notRun"] = "answer_cut") reaches the
// owner's transcript as a typed mark on its row, by the file's name only, and is a search result with Tool calls off.
// Real server (scripts/control-murage.ts), real dispatch, the ACP driver over the scripted fake engine, the transcript and
// search routes. Every other failed step, an unknown marker value and an engine that sends no marker stay as they were.
import { chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const FAKE_ACP = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-acp-cli.ts");
const REASON = "The fixture answer ended before this call was complete.";
const ENDED = "The fixture model's answer was cut off too many times.";
const CUT = { "fuigo/notRun": "answer_cut" };
const text = (words: string) => [{ type: "content", content: { type: "text", text: words } }];
const start = (at: number, id: string, title: string, extra: object = {}) => ({ at, update: { sessionUpdate: "tool_call", toolCallId: id, title, kind: "edit", status: "pending", rawInput: {}, ...extra } });
const end = (at: number, id: string, status: string, extra: object = {}) => ({ at, update: { sessionUpdate: "tool_call_update", toolCallId: id, status, ...extra } });
const say = (at: number, words: string) => ({ at, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: words } } });
const MARKED = [
  start(100, "named", "write zebranamed"), end(150, "named", "failed", { _meta: CUT, content: text(REASON), locations: [{ path: "/fixture/private/report.md" }] }),
  start(200, "windows", "write zebrawindows", { locations: [{ path: "C:\\fixture\\private\\notes.txt" }] }), end(250, "windows", "failed", { _meta: CUT, content: text(REASON) }),
  start(300, "bare", "write zebrabare"), end(350, "bare", "failed", { _meta: CUT, content: text(REASON) }),
  end(400, "unannounced", "failed", { _meta: CUT, title: "write zebraunannounced", locations: [{ path: "/fixture/private/late.md" }] }),
  start(500, "plain", "write zebraplain"), end(550, "plain", "failed", { content: text("permission denied") }),
  start(600, "unknown", "write zebraunknown"), end(650, "unknown", "failed", { _meta: { "fuigo/notRun": "some_later_value" }, content: text(REASON) }),
  start(700, "done", "write zebradone"), end(750, "done", "completed", { _meta: CUT, locations: [{ path: "/fixture/private/report.md" }] }),
  say(800, "Done."), { at: 900, result: { stopReason: "end_turn" } },
];
const FAILS = [start(100, "last", "write zebralast"), end(150, "last", "failed", { _meta: CUT, content: text(REASON) }),
  { at: 300, error: { code: -32603, message: ENDED, data: CUT } }];

let fixture: VerificationServer, headers: Record<string, string> = {};
const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${fixture.info.url}${path}`, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) as any };
};
const rowsOf = async (threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body?.messages ?? []) as any[];
async function turn(name: string, instanceId: string, settled: (row: any) => boolean) {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: "fake-model" } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Write the fixture files." })).status).toBe(202);
  await expect.poll(async () => (await rowsOf(bot.threadId)).some(settled), { timeout: 60_000, interval: 300 }).toBe(true);
  return { threadId: bot.threadId, rows: await rowsOf(bot.threadId) };
}
const tool = (rows: any[], word: string) => rows.find(row => row.tool?.name?.includes(word))?.tool;

beforeAll(async () => {
  chmodSync(FAKE_ACP, 0o755);
  const acp = (script: unknown[]) => ({ driver: "grokAgent", displayName: "ACP fixture", config: { cli: FAKE_ACP, fullAuto: true },
    environment: { FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized", FAKE_ACP_MODE: "fuigo-script", FAKE_ACP_SCRIPT: JSON.stringify(script) } });
  fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 60_000, instrumentationSource: `
    const fs=await import('node:fs'); const path=await import('node:path');
    const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    Object.assign(cfg.instances, ${JSON.stringify({ marked: acp(MARKED), fails: acp(FAILS) })});
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}, 90_000);
afterAll(async () => { await fixture?.close(); });

it("marks only the steps that were not run, with the file's name, in the transcript, the store and search", async () => {
  const { threadId, rows } = await turn("Marked", "marked", row => row.role === "bot" && row.kind === "text" && row.text === "Done.");
  expect.soft(tool(rows, "zebranamed")).toMatchObject({ ok: false, notRun: true, notRunFile: "report.md", errorDetails: REASON });
  expect.soft(tool(rows, "zebrawindows")).toMatchObject({ ok: false, notRun: true, notRunFile: "notes.txt", errorDetails: REASON });
  expect.soft(tool(rows, "zebrabare")).toMatchObject({ ok: false, notRun: true, errorDetails: REASON });
  expect.soft(tool(rows, "zebrabare")).not.toHaveProperty("notRunFile");
  expect.soft(tool(rows, "zebraunannounced")).toMatchObject({ ok: false, notRun: true, notRunFile: "late.md" });
  for (const word of ["zebraplain", "zebraunknown", "zebradone"]) {
    expect.soft(tool(rows, word), word).toBeDefined();
    expect.soft(tool(rows, word), word).not.toHaveProperty("notRun");
    expect.soft(tool(rows, word), word).not.toHaveProperty("notRunFile");
  }
  expect.soft(JSON.stringify(rows)).not.toContain("private");
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try {
    const stored = (db.prepare("SELECT json FROM messages WHERE thread_id=?").all(threadId) as { json: string }[]).map(row => JSON.parse(row.json));
    expect.soft(tool(stored, "zebranamed")).toMatchObject({ notRun: true, notRunFile: "report.md" });
  } finally { db.close(); }
  const hits = async (word: string) => ((await api("GET", `/api/search?q=${word}`)).body?.hits ?? []).length;
  expect.soft(await hits("zebranamed")).toBe(1);
  expect.soft(await hits("zebraplain")).toBe(0);
}, 120_000);

it("a turn that ends on the marked error shows its reason as an error row", async () => {
  const { rows } = await turn("Ended", "fails", row => row.tool?.name?.startsWith("error:"));
  expect(rows.find(row => row.tool?.name?.startsWith("error:"))?.tool).toMatchObject({ name: `error: ${ENDED}`, ok: false });
}, 120_000);
