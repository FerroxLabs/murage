// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-ownerstream (MAIN-RULING 2026-12-01T14:34:26Z, option B). Owners: lane q1025-ownerstream owns this witness and the check in
// server/index.ts ownerStreamEmission; rulings = MAIN; the owner stream itself came from q1024-gh52.
//
// Real server (scripts/control-murage.ts), real dispatch (POST /api/bots/:id/messages), the real Claude driver over the fake CLI. A tool
// prints a key, so the turn's secret scan latches and the owner's own chat streams the bot's words with keys masked in place. A
// `**password**:` label goes out in one delta and its value comes in the next: the value is never shown live, in the thinking or in the
// reply, and the words after it (the owner zone masks the value's line) still stream, in the same delta.
import { chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";

const FAKE_CLAUDE = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-claude-cli.ts");
const KEY = "Hy3Pz8Qa" + "5Rc1Vb6M" + "n2Ks7Lx4";
const SCRIPT = [[["tool", `checked the notes: the line \`token: ${KEY}\` is still there.\n`],
  ["think", "Noting the **password**:\n"], ["think", "hunter3\nfor later. "], ["think", "Plain thinking stays. "], ["think", "Last one, **password**:\n"], ["think", "hunter4"],
  ["delta", "Here it is. **password**:\n"], ["delta", "hunter2\nis the value. "], ["delta", "Again **password**:\n"], ["delta", "blue "], ["delta", "house.\nThe reply stays. "], ["delta", "Far **password**:\n" + " ".repeat(520)], ["delta", "orchard\nFar words stay. "], ["delta", "The plain words stay."], ["text", "Done."]]];

let shown = "", said = "";
let fixture: VerificationServer, headers: Record<string, string> = {}, stream: SseRecorder;
const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${fixture.info.url}${path}`, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) as any };
};
async function poll<T>(read: () => T | null, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) { const value = read(); if (value) return value; if (Date.now() > deadline) return null; await new Promise(r => setTimeout(r, 300)); }
}

describe("q1025-ownerstream: a label in one streamed delta and its value in the next are never shown live in the owner's chat", () => {
  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    const instances = { label: { driver: "claudeAgent", displayName: "Claude fixture label", config: { cli: FAKE_CLAUDE }, environment: { FAKE_CLAUDE_SCRIPT: JSON.stringify(SCRIPT) } } };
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
  afterAll(async () => { stream?.close(); await fixture?.close(); });

  it("TURN a latched turn runs to its end", async () => {
    const created = await api("POST", "/api/bots", { name: "Fixture label", modelSelection: { instanceId: "label", model: "claude-sonnet-5" } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const from = stream.frames.length;
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Check the notes." })).status).toBe(202);
    const mine = () => stream.frames.slice(from).filter(f => f?.kind === "runtime" && f.event?.threadId === bot.threadId);
    expect(await poll(() => mine().some(f => f.event?.type === "turn.completed") ? true : null, 90_000)).toBe(true);
    const streamed = (kind: string) => mine().filter(f => f.event?.type === "content.delta" && f.event?.streamKind === kind).map(f => String(f.event.delta)).join("");
    await poll(() => streamed("assistant_text").includes("stay.") ? true : null, 5_000);
    shown = streamed("reasoning_text"); said = streamed("assistant_text");
    // reach guard: the latched turn's thinking streamed in place up to the label, so the rows below read the owner stream
    expect(shown).toContain("Noting the **password**:");
  }, 240_000);

  it("THINK-LABEL the value after a label in the previous thinking delta is never shown live, it is masked in place and the words after it stay", () => {
    expect(shown).not.toContain("hunter3");
    expect(shown).toContain("**password**:\n«redacted 7 chars»\nfor later. Plain thinking stays.");
  });

  it("THINK-TAIL a value held as the stream's last word goes out at the turn's end masked in place after its label", () => {
    expect(shown).not.toContain("hunter4");
    expect(shown).toContain("Last one, **password**:\n«redacted 7 chars»");
  });

  it("SAY-LABEL the value after a label in the previous reply delta is never shown live, it is masked in place and its words stay", () => {
    expect(said).not.toContain("hunter2");
    expect(said).toContain("**password**:\n«redacted 7 chars»\nis the value.");
  });

  it("SAY-SPAN a value that runs over several deltas after its label is never shown, the words after it still stream", () => {
    expect(said).not.toContain("house.");
    expect(said).toContain("The reply stays.");
    // the mask that grew goes out again whole, never as a broken half marker
    expect(said).toMatch(/«redacted \d+ chars»\.\nThe reply stays\./);
  });

  it("SAY-FAR a value more than 512 characters after its label, on the lines below it, is never shown, the words after it stream", () => {
    expect(said).not.toContain("orchard");
    expect(said).toContain("Far words stay.");
  });

  it("SAY-AFTER the reply's words after that value still stream, never one bare marker", () => {
    expect(said).toContain("The plain words stay.");
  });
});
