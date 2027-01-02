// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1024-gh52 (GitHub issue 52: "I used to be able to see what the bots were thinking ... now much of that is redacted"). Owner: lane
// q1024-gh52 owns this witness and the change in server/index.ts ownerStreamEmission + owner-display.ts ownerReasoningDelta; ruling = MAIN
// (the owner's own chat never hides a whole reply or the thinking: only a real secret value is masked, in place).
//
// Real server (scripts/control-murage.ts), real dispatch (POST /api/bots/:id/messages), the real Claude driver over the fake CLI. A tool prints a
// key, so the turn's secret scan latches; the bot's thinking then quotes the key among plain words. The owner's live thinking (the SSE
// runtime frames of the window) must keep the plain words and mask only the key (RE-PINNED q1026-ownerverb r21: now all as written).
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const WS = mkdtempSync(join(tmpdir(), "ownerthinking-ws-"));
const KEY = "Hy3Pz8Qa" + "5Rc1Vb6M" + "n2Ks7Lx4";
const TOOL_OUT = `checked the notes: the line \`token: ${KEY}\` is still there, unchanged.\n`;
const THINK_A = "Let me look at the notes file first. ";
const THINK_B = `The key in it is ${KEY} so I will not repeat it, and then I will continue with the plan.`;
// the key again, split over two thinking deltas and over two reply deltas (no space in either half)
const THINK_C1 = `And once more: ${KEY.slice(0, 11)}`, THINK_C2 = `${KEY.slice(11)} stays hidden. `;
// a token-shaped value whose first part alone is longer than 256 characters, split in the middle of that part
const JWT_HEAD = "eyJ" + "Qa5Rc1Vb".repeat(40), JWT_REST = ["Hy3Pz8Qa5Rc1Vb6M", "n2Ks7Lx4Hy3Pz8Qa"].join(".");
const THINK_D1 = `A third: ${JWT_HEAD.slice(0, 300)}`, THINK_D2 = `${JWT_HEAD.slice(300)}.${JWT_REST} is the last. `;
// one unbroken word of 70,000 characters in one delta: more than the owner stream will hold, so it is masked whole
const THINK_E = "Z";
// one word of 80,000 characters over two deltas, its delimiter in the same delta that ends it; and one that crosses the cap in the first
// delta and goes on in the second (the continuation belongs to the withheld word)
const THINK_F1 = "Y", THINK_F2 = "Y";
const THINK_G1 = "X", THINK_G2 = "X";
const SAY_1 = `The key is ${KEY.slice(0, 13)}`, SAY_2 = `${KEY.slice(13)} and the notes are unchanged.`;
const SCRIPT = [[["tool", TOOL_OUT], ["think", THINK_A], ["think", THINK_B], ["think", THINK_C1], ["think", THINK_C2], ["think", THINK_D1], ["think", THINK_D2], ["think", THINK_E, 70_000], ["think", " done. "], ["think", THINK_F1, 40_000], ["think", THINK_F2, 40_000, " endf. "], ["think", THINK_G1, 70_000], ["think", THINK_G2, 100, " endg. "], ["delta", SAY_1], ["delta", SAY_2], ["text", "Done, the notes are unchanged."]]];

let seen: { shown: string; said: string; frames: any[] };
let fixture: VerificationServer, headers: Record<string, string> = {}, stream: SseRecorder;
const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${fixture.info.url}${path}`, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) as any };
};
async function poll<T>(read: () => T | null, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) { const value = read(); if (value) return value; if (Date.now() > deadline) return null; await new Promise(r => setTimeout(r, 300)); }
}

describe("q1024-gh52: the owner's own chat shows the bot's thinking, masking only the key", () => {
  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    const instances = { think: { driver: "claudeAgent", displayName: "Claude fixture think", config: { cli: FAKE_CLAUDE }, environment: { FAKE_CLAUDE_SCRIPT: JSON.stringify(SCRIPT) } } };
    fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 60_000, instrumentationSource: `${POWER_BLOCK_UNWRAP_SOURCE}
      const fs=await import('node:fs'); const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      Object.assign(cfg.instances, ${JSON.stringify(instances)});
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    stream = await openSse(`${fixture.info.url}/api/events`, headers);
  }, 90_000);
  afterAll(async () => { stream?.close(); await fixture?.close(); rmSync(WS, { recursive: true, force: true }); });

  it("TURN a latched turn runs to its end", async () => {
    const created = await api("POST", "/api/bots", { name: "Fixture think", modelSelection: { instanceId: "think", model: "claude-sonnet-5" } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const from = stream.frames.length;
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Check the notes." })).status).toBe(202);
    const done = await poll(() => stream.frames.slice(from).some(f => f?.kind === "runtime" && f.event?.threadId === bot.threadId && f.event?.type === "turn.completed") ? true : null, 90_000);
    expect(done).toBe(true);
    // the last word of the thinking waits for the turn's end (a key split over two deltas is masked whole), so read until it is there
    const streamed = (kind: string) => stream.frames.slice(from).filter(f => f?.kind === "runtime" && f.event?.threadId === bot.threadId && f.event?.type === "content.delta" && f.event?.streamKind === kind).map(f => String(f.event.delta)).join("");
    await poll(() => streamed("reasoning_text").includes("endg.") && streamed("assistant_text").includes("unchanged.") ? true : null, 5_000);
    seen = { shown: streamed("reasoning_text"), said: streamed("assistant_text"), frames: stream.frames.slice(from).filter(f => f?.kind === "runtime" && f.event?.threadId === bot.threadId) };
  }, 240_000);

  // RE-PINNED q1026-ownerverb r21 (MAIN-RULING 2026-12-16T10:31:07Z, Sean 12-16 "owner sees everything verbatim; only real credentials
  // masked where text leaves the owner"; r8 3455d903d9 W-CROSS owner live frames): these frames are the owner's own desktop window on his
  // own bot, so the thinking and the reply stream as written. Was: the key masked in place and over-long words masked whole. The stored
  // strict reply and every shared reader keep the mask (masked-values-1022 storedRows, redactbuild-1026 W-CROSS).
  it("THINK the live thinking is the owner's own view: the plain words and a value with no credential shape as written; the one marker stands for the clear key", () => {
    expect(seen.shown).toContain(THINK_A + THINK_B);
    expect(seen.shown.match(/«redacted/g)).toHaveLength(1);
  });

  it("SPLIT a value split over two thinking deltas streams whole as written; a token longer than 256 characters split in two is masked in place", () => {
    expect(seen.shown).toContain(THINK_C1 + THINK_C2);
    // RE-PINNED 1.0.29 (MAIN r2304): the owner reads every word as written, and only a clear key is masked in place
    expect(seen.shown).toContain(`A third: «redacted ${JWT_HEAD.length + 1 + JWT_REST.length} chars» is the last. `);
  });

  it("OVER a word longer than the old owner stream cap streams as written, never cut", () => {
    expect(seen.shown).toContain(`${THINK_E.repeat(70_000)} done. `);
  });

  it("OVER2 a word longer than the old cap that ends in the same delta as its delimiter streams as written", () => {
    expect(seen.shown).toContain(`${THINK_F1.repeat(80_000)} endf. `);
  });

  it("OVER3 a word that crossed the old cap in an earlier delta streams whole as written", () => {
    expect(seen.shown).toContain(`${THINK_G1.repeat(70_000)}${THINK_G2.repeat(100)} endg. `);
  });

  it("SAY the live reply is the owner's own view: the key split over two deltas streams as written, never one bare marker", () => {
    expect(seen.said).toContain(SAY_1 + SAY_2);
    expect(seen.said).not.toContain("«redacted");
  });

  it("ORDER the held last word of the reply goes out before the turn's end, not after it", () => {
    const lastWord = seen.frames.findLastIndex(f => f.event.type === "content.delta" && f.event.streamKind === "assistant_text" && String(f.event.delta).includes("unchanged."));
    expect(lastWord).toBeGreaterThanOrEqual(0);
    expect(lastWord).toBeLessThan(seen.frames.findIndex(f => f.event.type === "turn.completed"));
  });
});
