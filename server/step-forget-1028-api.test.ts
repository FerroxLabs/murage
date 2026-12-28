// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The owner forgets a line while its turn is still at work. What a later step of that turn is called, sums up, is read out as or failed with
// goes through the check its reply goes through, so the forgotten word is not stored again, shown live, or given again to a window that reconnects. Real server, its own Forget; a scripted engine.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer, headers: Record<string, string>;
const at = (name: string) => join(fixture.info.dataDir, name);
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const result = await response.json() as any;
  expect(response.status, `${method} ${path} ${JSON.stringify(result)}`).toBeLessThan(300);
  return result;
};

/** The turn events a window gets from `cursor` on (a reconnect), or from now on. */
async function frames(cursor?: string) {
  const control = new AbortController(), seen: any[] = [];
  streams.push(control);
  const response = await fetch(`${fixture.info.url}/api/events`, { headers: { ...headers, ...(cursor ? { "last-event-id": cursor } : {}) }, signal: control.signal });
  let hello: string | undefined, text = "";
  void (async () => {
    const decoder = new TextDecoder();
    for await (const part of response.body!) {
      text += decoder.decode(part, { stream: true });
      for (let end; (end = text.indexOf("\n\n")) >= 0; text = text.slice(end + 2)) {
        const data = text.slice(0, end).split("\n").find(line => line.startsWith("data: "));
        const frame = data ? JSON.parse(data.slice(6)) : undefined;
        if (frame?.kind === "hello") hello = frame.cursor ?? "";
        if (frame?.kind === "runtime") seen.push(frame.event);
      }
    }
  })().catch(() => { /* closed at the end */ });
  await expect.poll(() => hello, { timeout: 10_000 }).toBeDefined();
  // what a reconnect is given again comes at once
  if (cursor) await new Promise(done => setTimeout(done, 500));
  return { seen, cursor: hello! };
}
const streams: AbortController[] = [];
const steps = (events: any[], threadId: string) => events.filter(event => event.threadId === threadId && event.itemType === "tool").map(event => JSON.stringify(event));

beforeAll(async () => {
  const anchor = 'emit({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Hello from late", threadId: turn.threadId, turnId });';
  const engine = `void (async () => {
    const of = { threadId: turn.threadId, turnId }, word = String(turn.text).includes("quillfern") ? "quillfern" : "plain";
    const start = (itemId, name, more = {}) => emit({ type: "item.started", itemType: "tool", origin: "engine", itemId, title: "Look in " + name, summary: "reading " + name, ...more, ...of });
    const end = (itemId, detail) => emit({ type: "item.completed", itemType: "tool", itemId, ok: false, detail, ...of });
    start("before", "the plan"); start("early", word + " before"); end("early", word + " was there");
    fs.writeFileSync(path.join(process.env.MURAGE_DATA_DIR, "at-work-" + word), "");
    while (!fs.existsSync(path.join(process.env.MURAGE_DATA_DIR, "go-on-" + word))) await new Promise(done => setTimeout(done, 20));
    end("before", "no " + word + " in the plan");
    start("after", word + " notes"); end("after", word + " notes are gone");
    start("shell", word, { title: "Bash", input: { command: "open " + word } }); end("shell", "stopped");
    start("web", word, { title: "WebSearch", input: { query: word + " seeds" } }); end("web", "stopped");
    active.delete(turn.threadId);
    emit({ type: "turn.completed", ok: true, ...of });
  })(); return;`;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path'); const { registerHooks } = await import('node:module');
    registerHooks({ load(url, context, next) {
      if (!url.endsWith('/fake-late-terminal-driver.ts')) return next(url, context);
      const source = "import * as fs from 'node:fs'; import * as path from 'node:path';\\n" + fs.readFileSync(new URL(url), 'utf8');
      if (!source.includes(${JSON.stringify(anchor)})) throw Error('engine fixture anchor changed');
      return { format: 'module-typescript', shortCircuit: true, source: source.replaceAll(${JSON.stringify(anchor)}, () => ${JSON.stringify(engine)}) };
    } });
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(new URL("./drivers/builtIn.ts", import.meta.url).href)});
    const { makeLateTerminalDriver } = await import(${JSON.stringify(new URL("./testing/fake-late-terminal-driver.ts", import.meta.url).href)});
    BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
    const file = path.join(process.env.MURAGE_DATA_DIR, 'config.json'), config = JSON.parse(fs.readFileSync(file, 'utf8'));
    config.instances.steps = { driver: 'fakeLateTerminal' }; fs.writeFileSync(file, JSON.stringify(config));` });
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}, 60_000);
afterAll(async () => { for (const stream of streams) stream.abort(); await fixture?.close(); });

it.each([["quillfern", true], ["plain", false]] as const)("a step written or closed after a Forget of its turn's line (%s)", async (word, forgets) => {
  const { bot } = await api("POST", "/api/bots", { name: `Steps ${word}`, modelSelection: { instanceId: "steps", model: "late-1" } });
  const live = await frames(), from = live.cursor;
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: word });
  await expect.poll(() => existsSync(at(`at-work-${word}`)), { timeout: 20_000 }).toBe(true);
  // The engine marker can reach disk before its first three events reach the window.
  await expect.poll(() => live.seen.some(event => event.threadId === bot.threadId && event.itemType === "tool" && event.type === "item.completed"), { timeout: 20_000 }).toBe(true);
  if (forgets) {
    const line = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).messages.find((row: any) => row.role === "user");
    // a step shown before the Forget holds the word: a reconnect after it is not given that step again
    await expect.poll(() => steps(live.seen, bot.threadId).some(step => step.includes(word)), { timeout: 20_000 }).toBe(true);
    expect(steps((await frames(from)).seen, bot.threadId).some(step => step.includes(word)), "setup: a reconnect before the Forget is given it").toBe(true);
    await api("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${bot.threadId}:${line.id}` });
  }
  const shown = live.seen.length;
  writeFileSync(at(`go-on-${word}`), "");
  await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).bots.find((row: any) => row.id === bot.id)?.busy, { timeout: 20_000 }).toBeFalsy();
  await expect.poll(() => live.seen.some(event => event.threadId === bot.threadId && event.type === "turn.completed"), { timeout: 20_000 }).toBe(true);
  const after = steps(live.seen.slice(shown), bot.threadId), again = steps((await frames(from)).seen, bot.threadId);
  expect(after.length).toBe(7);
  expect(after.filter(step => step.includes(word)).length, "live, after").toBe(forgets ? 0 : 5);
  expect(again.filter(step => step.includes(word)), "given again to a reconnect").toEqual(forgets ? [] : steps(live.seen, bot.threadId).filter(step => step.includes(word)));
  const db = new DatabaseSync(at("messages.db"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT json FROM messages WHERE thread_id=? AND json_extract(json,'$.tool.name') IS NOT NULL ORDER BY rowid").all(bot.threadId).map(row => String(row.json)).filter(json => !JSON.parse(json).murageLine);
    expect(rows.length).toBe(5);
    // the step that had ended before the Forget stays as it was
    const later = rows.filter(json => !String(JSON.parse(json).tool.name).endsWith(" before"));
    const tools = later.map(json => JSON.parse(json).tool);
    expect(tools.length).toBe(4);
    expect(tools[0].name).toBe("Look in the plan");
    if (forgets) expect(later.filter(json => json.includes(word))).toEqual([]);
    else expect(tools.map(tool => [tool.name, tool.summary, tool.errorDetails])).toEqual([["Look in the plan", "reading the plan", "no plain in the plan"], ["Look in plain notes", "reading plain notes", "plain notes are gone"],
      ["Bash", "reading plain", "stopped"], ["WebSearch", "reading plain", "stopped"]]);
  } finally { db.close(); }
}, 60_000);
