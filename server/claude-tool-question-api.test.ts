// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A question a tool server asks through Claude (an MCP elicitation, for example a price to confirm), answered as the app answers
// it: POST /api/threads/:id/respond on the booted server, which gives every answer its own id and waits for the engine's receipt.
// The answer counts as arrived when the write to Claude succeeded: the turn then goes on, the tool is let run once and no line
// says the answer was lost. An answer that could not be written is told to the owner.
// The stand-in lets its tool run each time it reads an accept, so the accepts in its log are the runs of the tool.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const NOT_DELIVERED = /could not be delivered|Nothing was confirmed|Couldn't deliver/;
/** Longer than the server waits for a receipt (10 s). */
const PAST_THE_RECEIPT_WAIT_MS = 12_000;
const PRICE = { subtype: "elicitation", mcp_server_name: "pictures", message: "This task costs USD 0.048. Run it?", mode: "form", elicitation_id: "el-1",
  requested_schema: { type: "object", properties: { confirm: { type: "boolean", title: "Run it" } }, required: ["confirm"] }, property_order: ["confirm"] };
const ORDER = { ...PRICE, message: "How should the picture be made?",
  requested_schema: { type: "object", properties: { size: { type: "string", enum: ["small", "large"] }, confirm: { type: "boolean", title: "Run it" } }, required: ["size", "confirm"] }, property_order: ["size", "confirm"] };
const CASES = ["accept", "decline", "content", "endsafter", "endsopen", "writefails", "twice"] as const;
type Case = (typeof CASES)[number];

let base: string, home: string, child: ChildProcess, headers: Record<string, string>, stderr = "";
const file = (name: Case, kind: "log" | "gate" | "end") => join(home, `${name}.${kind}`);
const request = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${base}${path}`, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json() };
};
const messages = async (threadId: string) => (await request("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const answersRead = (name: Case): any[] => existsSync(file(name, "log"))
  ? readFileSync(file(name, "log"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line).response.response) : [];
const toolRuns = (name: Case) => answersRead(name).filter((answer) => answer?.action === "accept");
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function asked(name: Case) {
  const created = await request("POST", "/api/bots", { name: `Bot ${name}`, modelSelection: { instanceId: name, model: "claude-sonnet-5" } });
  expect(created.status).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await request("PATCH", `/api/bots/${bot.id}`, { autoApprove: true, computer: "off", browser: false, composio: false })).status).toBe(200);
  expect((await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `make the picture ${name}` })).status).toBe(202);
  const question = async () => (await messages(bot.threadId)).find((m) => m.card?.questions?.length && !m.card.answered);
  await expect.poll(async () => Boolean(await question()), { timeout: 30_000 }).toBe(true);
  const card = (await question())!;
  const press = (body: Record<string, unknown>) => request("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: card.card.requestHandle, ...body });
  return {
    press,
    pick: (...options: string[]) => press({ action: "answer", answers: options.map((option, i) => ({ questionHandle: `q.${i}`, optionHandles: [option] })) }),
    cardNow: async () => (await messages(bot.threadId)).find((m) => m.id === card.id).card,
    chat: async () => JSON.stringify(await messages(bot.threadId)),
    busy: async () => (await request("GET", "/api/bots")).body.bots.find((b: any) => b.id === bot.id)?.busy as boolean,
    ended: async function () { await expect.poll(this.busy, { timeout: 30_000 }).toBe(false); await pause(500); },
  };
}

describe.skipIf(process.platform === "win32")("a tool server's question through Claude, answered through the server", () => {
  beforeAll(async () => {
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_CLAUDE, 0o755);
    home = mkdtempSync(join(tmpdir(), "murage-claude-tool-question-"));
    mkdirSync(join(home, ".murage"), { recursive: true });
    // The shared stand-in, plus: it closes its input once it has asked, or it ends its turn while the question is open.
    const cli = join(home, "claude.mjs");
    writeFileSync(cli, `#!/usr/bin/env -S node --experimental-strip-types
import { closeSync, existsSync } from "node:fs";
const write = process.stdout.write.bind(process.stdout);
process.stdout.write = (chunk, ...rest) => {
  const sent = write(chunk, ...rest);
  if (String(chunk).includes('"subtype":"elicitation"')) {
    if (process.env.QUESTION_INPUT_CLOSED === "1") { setInterval(() => {}, 1000); setImmediate(() => { process.stdin.destroy(); closeSync(0); }); }
    const end = process.env.QUESTION_END_GATE;
    if (end) { const timer = setInterval(() => { if (!existsSync(end)) return; clearInterval(timer);
      write(JSON.stringify({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } }) + "\\n"); }, 20); }
  }
  return sent;
};
await import(${JSON.stringify(pathToFileURL(FAKE_CLAUDE).href)});
`, { mode: 0o755 });
    const instance = (name: Case) => ({ driver: "claudeAgent", config: { cli }, environment: {
      FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_REPLY_GATE: file(name, "gate"), FAKE_CLAUDE_ELICIT_LOG: file(name, "log"),
      FAKE_CLAUDE_ELICIT: JSON.stringify([name === "content" ? ORDER : PRICE]),
      ...(name === "writefails" ? { QUESTION_INPUT_CLOSED: "1" } : {}), ...(name === "endsopen" ? { QUESTION_END_GATE: file(name, "end") } : {}),
    } });
    // Only the cases that watch a longer turn keep it open; the others end as soon as the answer is read.
    for (const name of CASES) if (name !== "accept" && name !== "decline") writeFileSync(file(name, "gate"), "");
    writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: Object.fromEntries(CASES.map((name) => [name, instance(name)])) }));
    child = spawn(process.execPath, [...fakeEngineImportArgs(), join(SERVER_DIR, "index.ts")], {
      windowsHide: true, cwd: join(SERVER_DIR, ".."), stdio: ["ignore", "ignore", "pipe"],
      env: { ...powerBlockTestEnv(), ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home,
        MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1" },
    });
    child.stderr!.on("data", (chunk) => (stderr += chunk));
    const deadline = Date.now() + 60_000;
    for (;;) {
      try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
      await pause(150);
    }
    const proof = (await (await fetch(`${base}/api/desktop-secret`)).json()) as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  }, 90_000);

  afterAll(async () => {
    if (child) await waitForExit(child, { signal: "SIGTERM" });
    if (home) await removeTempDir(home);
  });

  it("accept: the answer is taken, the turn goes on past the wait for a receipt, and the tool runs once", async () => {
    const t = await asked("accept");
    expect.soft((await t.pick("o.0.0")).body).toEqual({ ok: true, outcome: "answered" });
    await pause(PAST_THE_RECEIPT_WAIT_MS);
    expect.soft(await t.busy()).toBe(true);
    writeFileSync(file("accept", "gate"), "");
    await t.ended();
    expect.soft(answersRead("accept")).toEqual([{ action: "accept", content: { confirm: true } }]);
    expect.soft((await t.cardNow()).answered).toBe("answer");
    expect.soft(await t.chat()).toContain("reply to: ");
    expect.soft(await t.chat()).not.toMatch(NOT_DELIVERED);
  }, 90_000);

  it("decline: the skip is taken, the turn goes on past the wait for a receipt, and the tool never runs", async () => {
    const t = await asked("decline");
    expect.soft((await t.press({ action: "skip" })).body).toEqual({ ok: true, outcome: "rejected" });
    await pause(PAST_THE_RECEIPT_WAIT_MS);
    expect.soft(await t.busy()).toBe(true);
    writeFileSync(file("decline", "gate"), "");
    await t.ended();
    expect.soft(answersRead("decline")).toEqual([{ action: "decline" }]);
    expect.soft((await t.cardNow()).answered).toBe("skipped");
    expect.soft(await t.chat()).not.toMatch(NOT_DELIVERED);
  }, 90_000);

  it("an answer with content, one part of it No, reaches Claude as it was given", async () => {
    const t = await asked("content");
    expect.soft((await t.pick("o.0.1", "o.1.1")).body).toEqual({ ok: true, outcome: "answered" });
    await t.ended();
    expect.soft(answersRead("content")).toEqual([{ action: "accept", content: { size: "large", confirm: false } }]);
    expect.soft(await t.chat()).not.toMatch(NOT_DELIVERED);
  }, 60_000);

  it("the turn ends right after the answer: the answer still counts as arrived", async () => {
    const t = await asked("endsafter");
    expect.soft((await t.pick("o.0.0")).body).toEqual({ ok: true, outcome: "answered" });
    await t.ended();
    expect.soft(toolRuns("endsafter")).toHaveLength(1);
    expect.soft((await t.cardNow()).answered).toBe("answer");
    expect.soft(await t.chat()).not.toMatch(NOT_DELIVERED);
  }, 60_000);

  it("the turn ends while the card is open: a late answer is refused and the tool never runs", async () => {
    const t = await asked("endsopen");
    writeFileSync(file("endsopen", "end"), "");
    await t.ended();
    expect.soft((await t.pick("o.0.0")).status).toBeGreaterThanOrEqual(400);
    expect.soft(toolRuns("endsopen")).toEqual([]);
    expect.soft((await t.cardNow()).answered).not.toBe("answer");
    expect.soft(await t.chat()).not.toMatch(NOT_DELIVERED);
  }, 60_000);

  it("the write to Claude fails: the owner is told that the answer was not delivered, and the card does not read answered", async () => {
    const t = await asked("writefails");
    await pause(500); // the stand-in has closed its input
    expect.soft((await t.pick("o.0.0")).status).toBeGreaterThanOrEqual(400);
    await t.ended();
    expect.soft(toolRuns("writefails")).toEqual([]);
    expect.soft((await t.cardNow()).answered).not.toBe("answer");
    expect.soft(await t.chat()).toMatch(NOT_DELIVERED);
  }, 60_000);

  it("two presses at once: one answer reaches Claude, the tool runs once, and nothing reads as lost", async () => {
    const t = await asked("twice");
    const presses = await Promise.all([t.pick("o.0.0"), t.pick("o.0.0")]);
    expect.soft(presses.map((p) => p.body)).toContainEqual({ ok: true, outcome: "answered" });
    await t.ended();
    expect.soft(toolRuns("twice")).toHaveLength(1);
    expect.soft((await t.cardNow()).answered).toBe("answer");
    expect.soft(await t.chat()).not.toMatch(NOT_DELIVERED);
  }, 60_000);
});
