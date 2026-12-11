// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1025-memraw-cutover D4 (DESIGN-MEMRAW-1025 section 11, lane 3): with the 1.0.25 core switched on (MURAGE_MEMCORE=1) an owner line in a
// direct chat, with a learning extractor set in Settings, teaches the old store nothing: no captured chunk, no thread checkpoint, no fact
// candidate, and the extractor is never asked. Entered through the started server: the owner line (POST /api/bots/:id/messages), the capture
// job (jobs.ts publishMemoryWork), the memory worker's checkpoint and completed-source hook (worker-controller.ts refreshCheckpoint ->
// consolidate.ts refreshMemoryCheckpoint -> index.ts consolidateCompletedMemorySource). The extractor is a real openai-compat connection to a
// loopback endpoint the server process serves; it answers the owner's own sentence as one candidate (with the switch off this makes
// fact:candidate). Owners: this witness and the jobs/checkpoint/consolidation gates = q1025-memraw-cutover.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { DatabaseSync } from "./testing/sqlite-metered.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
let fixture: VerificationServer, headers: Record<string, string>, model: string;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const value = await response.json() as any;
  expect(response.status, `${method} ${path}: ${JSON.stringify(value)}`).toBeLessThan(300);
  return value;
};
const idle = async () => { const state = await api("GET", "/api/bots?messages=0"); return !state.bots.some((bot: any) => bot.busy) && !state.groups.some((group: any) => group.busyBotId || group.working); };
const messagesDb = <T>(read: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return read(db); } finally { db.close(); }
};
const extractorCalls = (): Array<{ memcore: string | null }> => { const file = join(fixture.info.dataDir, "learn-extractor-calls.jsonl"); return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line)) : []; };

// The loopback extractor, served from the server process before it reads its config: /v1/models names the one model, and every
// chat/completions request is answered with the source's own sentence about the ladles as a candidate (quote and byte range exact).
const LEARN_FIXTURE = `
  process.env.MURAGE_MEMCORE = '1';
  const learnHttp = await import('node:http'), learnFs = await import('node:fs'), learnPath = await import('node:path');
  const learnServer = learnHttp.createServer((req, res) => { let sent = ''; req.on('data', chunk => sent += chunk); req.on('end', () => {
    const reply = (status, body) => { res.writeHead(status, {'content-type':'application/json'}); res.end(JSON.stringify(body)); };
    if (String(req.url).endsWith('/models')) return reply(200, {data:[{id:'learn-fixture-1'}]});
    learnFs.appendFileSync(learnPath.join(process.env.MURAGE_DATA_DIR, 'learn-extractor-calls.jsonl'), JSON.stringify({url:req.url, memcore:process.env.MURAGE_MEMCORE ?? null}) + String.fromCharCode(10));
    let source = ''; try { const messages = JSON.parse(sent).messages; source = String(JSON.parse(String(messages[messages.length - 1].content)).source ?? ''); } catch {}
    const at = source.indexOf('The fixture keeps cerulean ladles'), quote = at < 0 ? '' : source.slice(at, source.indexOf('.', at) + 1);
    const start = Buffer.byteLength(source.slice(0, Math.max(at, 0)));
    const candidates = quote ? [{text:'The owner keeps cerulean ladles.', quote, startByte:start, endByte:start + Buffer.byteLength(quote)}] : [];
    reply(200, {choices:[{finish_reason:'stop', message:{role:'assistant', content:JSON.stringify(candidates)}}], usage:{prompt_tokens:1, completion_tokens:1, total_tokens:2}});
  }); });
  await new Promise(resolve => learnServer.listen(0, '127.0.0.1', resolve));
  const learnFile = learnPath.join(process.env.MURAGE_DATA_DIR, 'config.json'), learnCfg = JSON.parse(learnFs.readFileSync(learnFile, 'utf8'));
  learnCfg.instances.learnfixture = {driver:'openai-compat', config:{url:'http://127.0.0.1:' + learnServer.address().port + '/v1', key:['sk','learn','fixture','only'].join('-'), model:'learn-fixture-1'}};
  learnFs.writeFileSync(learnFile, JSON.stringify(learnCfg));
`;

posixOnly("memraw cutover: learning with the 1.0.25 core switched on", () => {
  beforeAll(async () => {
    // the cutover switch, set in the server process before it serves (as memcore-door-1025-api.test.ts does)
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: LEARN_FIXTURE });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
    model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
  }, 30000);
  afterAll(async () => { await fixture?.close(); });

  it("W-D4-LEARN an owner line in a direct chat, with a learning extractor set in Settings, makes no old-store record and asks no extractor", async () => {
    await api("POST", "/api/memory/action", { action: "configure", mode: "active", extractorInstanceId: "learnfixture" });
    const bot = (await api("POST", "/api/bots", { name: "Learnfixture", modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Please remember this. The fixture keeps cerulean ladles in the second drawer." });
    await expect.poll(idle, { timeout: 20000 }).toBe(true);
    const line = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=50`)).messages.find((message: any) => message.role === "user" && String(message.text).includes("cerulean ladles"));
    const source = `message:${bot.threadId}:${line.id}`;
    // positive control: the line was captured (its capture job completes, so line revoke, delete and Forget still reach its source)
    await expect.poll(() => messagesDb(db => db.prepare("SELECT status FROM memory_jobs WHERE source_id=? AND stage='capture'").get(source)?.status ?? null), { timeout: 30000 }).toBe("complete");
    // the worker's checkpoint and derived-work hook run within seconds of the capture with the switch off (fact:candidate, one extractor call)
    const rows = () => messagesDb(db => db.prepare("SELECT kind,state FROM memory_records WHERE instr(text,'cerulean ladles')>0 ORDER BY kind,state").all().map((row: any) => `${row.kind}:${row.state}`));
    // (the wait ends early only once the extractor was asked and its candidate landed, so a captured chunk or checkpoint alone does not end it)
    const until = Date.now() + 25000;
    while (Date.now() < until && !(extractorCalls().length > 0 && rows().some(row => row.startsWith("fact:")))) await new Promise(resolve => setTimeout(resolve, 500));
    await expect.poll(idle, { timeout: 20000 }).toBe(true);
    expect({ rows: rows(), extractorCalls: extractorCalls().length }).toEqual({ rows: [], extractorCalls: 0 });
  }, 120000);

  // Reveal capture on the completed-source path (index.ts onCompletedSource -> reveal-capture.ts captureBotReveals): with the switch off each
  // completed direct-chat capture job is visited and its first write is a receipt (reveal-capture:<job>; the owner's line settles as
  // reveal-source-gone within seconds). With the switch on no receipt is written. Not covered here: the idle reveal scan (index.ts
  // onIdleConsolidation -> pendingBotRevealJobs) does not run inside this fixture even with the switch off, and no canon is seeded (the
  // switch refuses old-store identity writes), so the reveal-state record branch is not reached either.
  it("W-D4-REVEAL a direct-chat exchange with learning on leaves no reveal-capture receipt in the old store", async () => {
    await api("POST", "/api/memory/action", { action: "configure", mode: "active", extractorInstanceId: "learnfixture" });
    const bot = (await api("POST", "/api/bots", { name: "Revealfixture", modelSelection: { instanceId: "verification", model } })).bot as { id: string; threadId: string };
    await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Tell me about the violet lighthouse." });
    await expect.poll(idle, { timeout: 20000 }).toBe(true);
    const thread = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=50`)).messages;
    const line = thread.find((message: any) => message.role === "user" && String(message.text).includes("violet lighthouse"));
    const reply = thread.find((message: any) => message.role === "bot" && message.kind === "text" && message.turnTerminal === true);
    expect(reply?.turnTerminal, `the bot answered the line with a terminal reply: ${JSON.stringify(thread.map((message: any) => [message.role, message.kind, message.turnTerminal ?? null]))}`).toBe(true);
    // positive control: the line's and the reply's capture jobs complete, which hands them to the completed-source hook
    const complete = (id: string) => messagesDb(db => db.prepare("SELECT 1 FROM memory_jobs WHERE source_id=? AND stage='capture' AND status='complete'").get(`message:${bot.threadId}:${id}`) !== undefined);
    await expect.poll(() => complete(line.id) && complete(reply.id), { timeout: 30000 }).toBe(true);
    const receipts = () => messagesDb(db => (db.prepare("SELECT count(*) AS n FROM memory_scope_bindings WHERE id LIKE 'reveal-capture:%'").get() as { n: number }).n);
    // with the switch off the line's receipt lands within seconds of its capture; the wait ends early only once one does
    const until = Date.now() + 25000;
    while (Date.now() < until && receipts() === 0) await new Promise(resolve => setTimeout(resolve, 500));
    await expect.poll(idle, { timeout: 20000 }).toBe(true);
    expect({ receipts: receipts() }).toEqual({ receipts: 0 });
  }, 120000);
});
