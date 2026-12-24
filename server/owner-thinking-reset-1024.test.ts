// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1024-gh52 (retry take-back in the owner's live stream). Owner: lane q1024-gh52 owns this witness and the content.reset handling in
// server/index.ts ownerStreamEmission; the pi driver owns its frames (drivers/pi.ts message_start after an errored message); ruling = MAIN.
//
// Real server (scripts/control-murage.ts), real dispatch (POST /api/bots/:id/messages), the real pi driver over the fake pi CLI. A tool
// prints a key (the turn's secret scan latches), the first attempt's thinking streams and ends in an error, pi retries and the driver emits
// content.reset. What the first attempt left waiting in the owner stream (an unfinished word) must not touch the
// retry's thinking. MAIN-RULING 2026-12-16T10:31:07Z (a): the owner sees every word, so a word longer than the stream's cap goes out whole.
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_PI = join(SERVER_DIR, "testing", "fake-pi-cli.ts");
const DIR = mkdtempSync(join(tmpdir(), "ownerreset-"));
const KEY = "Hy3Pz8Qa" + "5Rc1Vb6M" + "n2Ks7Lx4";
const think = (delta: string) => ({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta } });
const say = (delta: string) => ({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta } });
const opened = { type: "message_start", message: { role: "assistant" } }, usage = { input: 10, output: 2 };
// the first attempt: a tool prints the key, the thinking streams (STALE is what is left over), the reply streams, the message ends in an error;
// the second attempt streams FRESH thinking and a reply
const frames = (stale: string[]) => [{ type: "agent_start" }, { type: "turn_start" }, opened,
  { type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: {} },
  { type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: { content: [{ type: "text", text: `checked: token: ${KEY}\n` }] }, isError: false },
  ...stale.map(think), say("Stale reply words "),
  { type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "terminated" } }, { type: "turn_end", message: { role: "assistant", stopReason: "error" }, toolResults: [] },
  { type: "agent_end", willRetry: true }, { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 50, errorMessage: "terminated" }, { type: "agent_start" },
  opened, think("Fresh thought. "), say("Fresh reply."), { type: "message_end", message: { role: "assistant", stopReason: "stop", usage } },
  { type: "turn_end", message: { role: "assistant", stopReason: "stop", usage }, toolResults: [] },
  { type: "agent_end", willRetry: false }, { type: "auto_retry_end", success: true }, { type: "agent_settled", aborted: false }];

let fixture: VerificationServer, headers: Record<string, string> = {}, stream: SseRecorder;
const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${fixture.info.url}${path}`, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) as any };
};
async function poll<T>(read: () => T | null, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) { const value = read(); if (value) return value; if (Date.now() > deadline) return null; await new Promise(r => setTimeout(r, 300)); }
}
/** One owner line on a new bot of that instance; the thinking the owner's stream carried for the turn. */
async function ownerThinking(instanceId: string): Promise<string> {
  const created = await api("POST", "/api/bots", { name: `Fixture ${instanceId}`, modelSelection: { instanceId, model: "ollama-cloud/glm-5.2" } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const from = stream.frames.length;
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Check the notes." })).status).toBe(202);
  const mine = () => stream.frames.slice(from).filter(f => f?.kind === "runtime" && f.event?.threadId === bot.threadId);
  expect(await poll(() => mine().some(f => f.event.type === "turn.completed") ? true : null, 90_000)).toBe(true);
  const shown = () => mine().filter(f => f.event.type === "content.delta" && f.event.streamKind === "reasoning_text").map(f => String(f.event.delta)).join("");
  await poll(() => shown().includes("Fresh thought.") ? true : null, 3_000);
  return shown();
}
let tailShown = "", overShown = "";

describe("q1024-gh52: a retry's content.reset clears what the owner stream held from the abandoned attempt", () => {
  beforeAll(async () => {
    chmodSync(FAKE_PI, 0o755);
    const script = (name: string, stale: string[]) => { const file = join(DIR, name); writeFileSync(file, JSON.stringify(frames(stale))); return file; };
    const instances = {
      pitail: { driver: "piAgent", displayName: "Pi fixture tail", config: { cli: FAKE_PI, fullAuto: true }, environment: { FAKE_PI_SCRIPT: script("tail.json", ["Stale thought stop"]) } },
      piover: { driver: "piAgent", displayName: "Pi fixture over", config: { cli: FAKE_PI, fullAuto: true }, environment: { FAKE_PI_SCRIPT: script("over.json", ["Stale thought ", "w".repeat(70_000)]) } },
    };
    fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 60_000, instrumentationSource: `${POWER_BLOCK_UNWRAP_SOURCE}
      const fs=await import('node:fs'); const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      Object.assign(cfg.instances, ${JSON.stringify(instances)});
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    stream = await openSse(`${fixture.info.url}/api/events`, headers);
    tailShown = await ownerThinking("pitail");
    overShown = await ownerThinking("piover");
  }, 240_000);
  afterAll(async () => { stream?.close(); await fixture?.close(); rmSync(DIR, { recursive: true, force: true }); });

  it("RESET-TAIL the unfinished word of the abandoned thinking is not glued to the retry's first word", () => {
    expect(tailShown).toContain("Fresh thought. ");
    expect(tailShown).not.toContain("stopFresh");
  });

  it("RESET-OVER an oversized word of the abandoned thinking goes out whole and once, and the retry's thinking follows it whole", () => {
    const wanted = `Stale thought ${"w".repeat(70_000)}Fresh thought. `;
    expect({ length: overShown.length, asWritten: overShown === wanted }).toEqual({ length: wanted.length, asWritten: true });
  });
});
