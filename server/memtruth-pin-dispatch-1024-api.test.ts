// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1024-memtruth (ASTRA-MEMCLAIMS row 3, FABLE :9399 H3 / :9549 H1, OPUS :9547 H1): owner pins the frame has no room for stay in force, so
// the engine prompt of a real owner turn names each one left out by {id, version} for memory_get. Real server, memory active, the
// repository's fake Claude CLI dumping every turn it runs; the pins are written as an install upgraded from before the Pin check holds
// them (every note pinned, far past the share). Synthetic text, loopback only.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const value = await response.json() as any;
  expect(response.status, `${method} ${path}: ${JSON.stringify(value)}`).toBeLessThan(300);
  return value;
};
const idle = async () => { const state = await api("GET", "/api/bots?messages=0"); return !state.bots.some((bot: any) => bot.busy) && !state.groups.some((group: any) => group.busyBotId || group.working); };
/** What the engine read on the first turn whose prompt carries `tag`: its prompt and system prompt as one text. */
async function engineRead(tag: string): Promise<string> {
  let found: any;
  await expect.poll(() => {
    let lines: string[] = [];
    try { lines = readFileSync(fixture.fixtureDumpLogPath, "utf8").split("\n"); } catch { return false; }
    for (const line of lines) {
      if (!line) continue;
      let dump: any;
      try { dump = JSON.parse(line); } catch { continue; } // a line still being appended is "not yet"
      if (JSON.stringify(dump.prompt ?? null).includes(tag)) { found = dump; return true; }
    }
    return false;
  }, { timeout: 45000 }).toBe(true);
  await expect.poll(idle, { timeout: 30000 }).toBe(true);
  return `${JSON.stringify(found.prompt ?? null)}\n${String(found.systemPrompt ?? "")}`;
}

posixOnly("q1024-memtruth row 3: owner pins left out of the frame stay addressable on a real owner turn", () => {
  let moss: { id: string; threadId: string }, recordIds: string[] = [];
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, instrumentationSource: "process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';" });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
    expect((await api("GET", "/api/memory/status")).mode).toBe("active");
    const model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
    moss = (await api("POST", "/api/bots", { name: "Moss", modelSelection: { instanceId: "verification", model } })).bot;
    await api("PATCH", `/api/bots/${moss.id}`, { computer: "off", browser: false, composio: false });
    mkdirSync(join(fixture.info.dataDir, "workspaces", moss.id, "memory"), { recursive: true });
    writeFileSync(join(fixture.info.dataDir, "workspaces", moss.id, "memory", "garden.md"),
      Array.from({ length: 60 }, (_, i) => `- Garden note ${i}: the greenhouse bed ${i} is watered at ${i % 12 + 1} o'clock and fed every third day.`).join("\n"));
    const preview = await api("POST", "/api/memory/action", { action: "import-preview", selections: [{ kind: "bot", botId: moss.id, topic: "garden.md" }] });
    const committed = await api("POST", "/api/memory/action", { action: "import-commit", previewId: preview.previewId, track: false });
    recordIds = committed.recordIds as string[];
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    try { db.exec("PRAGMA busy_timeout=5000"); for (const id of recordIds) db.prepare("UPDATE memory_records SET owner_pinned=1 WHERE id=? AND version=1").run(id); }
    finally { db.close(); }
  }, 90000);
  afterAll(async () => { await fixture?.close(); });

  it("W3-DISPATCH the owner's turn tells the engine which pins were left out, each as {id, version} of a real pinned record", async () => {
    expect(recordIds.length).toBeGreaterThan(1);
    const tag = `pin-dispatch-${Date.now()}`;
    await api("POST", `/api/bots/${moss.id}/messages`, { threadId: moss.threadId, text: `How is the greenhouse? ${tag}` });
    const read = (await engineRead(tag)).replaceAll('\\"', '"');
    const named = [...read.matchAll(/\{"id":"([^"]+)","version":(\d+)\}/g)].map(match => ({ id: match[1]!, version: Number(match[2]) }));
    expect(read).toContain("Owner-pinned memories left out of this frame for space (still in force; read them with memory_get, each entry as {id, version})");
    expect(named.length).toBeGreaterThan(0);
    expect(named.every(pin => recordIds.includes(pin.id) && pin.version === 1)).toBe(true);
  }, 90000);
});
