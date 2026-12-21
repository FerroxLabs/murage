// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// MAIN rulings :33059 and :34406 supersede option B for the owner's own live view. A non-owner stream still gets no credential text.
import { chmodSync, readFileSync } from "node:fs";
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
let fixture: VerificationServer, headers: Record<string, string> = {}, stream: SseRecorder, strictStream: SseRecorder;
const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${fixture.info.url}${path}`, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: await res.json().catch(() => null) as any };
};
async function poll<T>(read: () => T | null, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) { const value = read(); if (value) return value; if (Date.now() > deadline) return null; await new Promise(r => setTimeout(r, 300)); }
}

describe("q1025-ownerstream: only the owner's own stream shows a label and its value across deltas", () => {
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
    const installationKey = readFileSync(join(fixture.info.dataDir, "mcp-access.token"), "utf8").trim();
    strictStream = await openSse(`${fixture.info.url}/api/events`, { authorization: `Bearer ${installationKey}` });
  }, 90_000);
  afterAll(async () => { stream?.close(); strictStream?.close(); await fixture?.close(); });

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
    await strictStream.until(f => f?.kind === "runtime" && f.event?.threadId === bot.threadId && f.event?.type === "turn.completed", 20_000);
    const strictFrames = strictStream.frames.filter(f => (f?.threadId ?? f?.event?.threadId) === bot.threadId);
    expect(strictFrames.some(f => f?.kind === "runtime" && f.event?.type === "content.delta")).toBe(true);
    const strict = JSON.stringify(strictFrames) + strictFrames.map(f => f?.event?.delta ?? "").join("");
    expect(strict.includes(KEY) || /hunter[234]|blue house\.|orchard/.test(strict)).toBe(false);
  }, 240_000);

  it("THINK-LABEL the owner reads the separate label and value together with the words after it", () => {
    expect(shown).toContain("**password**:\nhunter3\nfor later. Plain thinking stays.");
  });

  it("THINK-TAIL the owner reads the complete last word at the turn's end", () => {
    expect(shown).toContain("Last one, **password**:\nhunter4");
  });

  it("SAY-LABEL the owner reads the reply's label and value across deltas", () => {
    expect(said).toContain("**password**:\nhunter2\nis the value.");
  });

  it("SAY-SPAN the owner reads the whole value and the words after it", () => {
    expect(said).toContain("blue house.\nThe reply stays.");
  });

  it("SAY-FAR the owner reads a value more than 512 characters after its label and the words that follow", () => {
    expect(said).toContain("orchard\nFar words stay.");
  });

  it("SAY-AFTER the reply's words after that value still stream, never one bare marker", () => {
    expect(said).toContain("The plain words stay.");
  });
});
