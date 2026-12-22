// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// OFFROUND-B (q1026-offround r3, core OFF): after the owner forgets one pinned note on the Memory screen during a turn, that bot's next turn
// was refused with "<bot>'s pinned memory rests on something that was deleted or changed" (memory/dispatch.ts pinnedMemoryFailure, thrown
// as MEMORY_PIN_UNAVAILABLE at memory/bundle.ts) until a server restart: a DIFFERENT pin, active and never forgotten, read "rests on a
// withheld message" because the reader rule's check read the record's own mark with every pending window counted, the Forget's included,
// where the owner's own turn reads its own memory by its settled view. The table of q1026-h76off (owner-add row: 15 owner pins, 60 bots,
// openai-compat, grok and minimax, Forget held mid-turn) is replayed on a started server; every next turn must be sent, and a forgotten pin's
// words are in no later turn, before or after a restart.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { raiseLevel } from "../testing/raise-level.ts";

const FIXTURE = `
  const fs = await import("node:fs"), path = await import("node:path"), nodeModule = await import("node:module");
  const file = name => path.join(process.env.MURAGE_DATA_DIR, name), line = String.fromCharCode(10);
  // the switch as the server sees it, written at every start (the shipped default leaves it unset)
  fs.writeFileSync(file("h76-env.json"), JSON.stringify({ memcore: process.env.MURAGE_MEMCORE ?? null }));
  { const cfgFile = file("config.json"), cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
    cfg.flux = { apiKey: ["sk", "flux", "fixture", "only"].join("-") };
    cfg.instances.h76compat = { driver: "openai-compat", config: { url: "https://api.fluxrouter.ai/v1", key: cfg.flux.apiKey, model: "door-flux-1" } };
    cfg.instances.h76grok = { driver: "grok", config: { url: "https://api.fluxrouter.ai/v1" }, environment: { XAI_API_KEY: "door-fixture" } };
    cfg.instances.h76minimax = { driver: "minimax", config: { url: "https://api.fluxrouter.ai/v1" }, environment: { MINIMAX_API_KEY: "door-fixture" } };
    fs.writeFileSync(cfgFile, JSON.stringify(cfg)); }
  const fromDriver = () => /\\/drivers\\/openai-(chat|compat)\\.ts/.test(String(new Error().stack));
  nodeModule.registerHooks({ load(url, context, next) {
    if (!url.split("?")[0].endsWith("/server/flux-start-gate.ts")) return next(url, context);
    const source = fs.readFileSync(new URL(url.split("?")[0]), "utf8"), door = "if (installed) await installed.authorizeFluxDispatch(key);";
    if (source.split(door).length !== 2) throw Error("spend gate door anchor changed");
    return { format: "module-typescript", shortCircuit: true, source: source.replace(door, door + " await globalThis.h76Hold?.();") };
  } });
  // one armed wait: the next spend-gate answer the chat driver asks for is held until the row opens it
  globalThis.h76Hold = async () => {
    if (!fromDriver() || !fs.existsSync(file("h76-hold"))) return;
    fs.rmSync(file("h76-hold")); fs.writeFileSync(file("h76-hold.waiting"), "1");
    while (!fs.existsSync(file("h76-open"))) await new Promise(resolve => setTimeout(resolve, 25));
  };
  const network = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(typeof input === "object" && input && "url" in input ? input.url : input);
    if (!fromDriver() || !url.startsWith("https://api.fluxrouter.ai/")) return network(input, init);
    const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const bare = url.split("?")[0];
    if (!bare.endsWith("/chat/completions")) return bare.endsWith("/models") ? json(200, { data: [{ id: "door-flux-1" }] }) : json(404, { error: { message: "not in the fixture" } });
    const sent = String(init?.body ?? ""), usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
    let stream = false, listed = [];
    try { const body = JSON.parse(sent); stream = body.stream === true; listed = (body.tools ?? []).map(tool => String(tool?.function?.name ?? "")); } catch {}
    // the model's side: each request takes the next step of the plan (a tool it asks for), or answers in words when none is left
    const plan = fs.existsSync(file("h76-plan.json")) ? JSON.parse(fs.readFileSync(file("h76-plan.json"), "utf8")) : [], step = plan.shift();
    fs.writeFileSync(file("h76-plan.json"), JSON.stringify(plan));
    fs.appendFileSync(file("h76-requests.jsonl"), JSON.stringify({ sent, listed }) + line);
    const part = body => "data: " + JSON.stringify(body) + line + line;
    if (step) {
      if (step.arm) fs.writeFileSync(file("h76-hold"), "1");
      const name = listed.find(entry => entry.endsWith(step.tool)) ?? step.tool;
      const call = { id: "call_h76_" + plan.length, type: "function", function: { name, arguments: JSON.stringify(step.arguments) } };
      if (!stream) return json(200, { id: "h76", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [call] }, finish_reason: "tool_calls" }], usage });
      return new Response(part({ id: "h76", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: null, tool_calls: [{ index: 0, ...call }] }, finish_reason: null }] })
        + part({ id: "h76", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage }) + "data: [DONE]" + line + line, { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    if (!stream) return json(200, { id: "h76", object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "Flux door reply." }, finish_reason: "stop" }], usage });
    return new Response(part({ id: "h76", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "Flux door reply." }, finish_reason: null }] })
      + part({ id: "h76", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage }) + "data: [DONE]" + line + line, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
`;

type Bot = { id: string; threadId: string };
type Request = { sent: string; listed: string[] };
let fixture: VerificationServer, headers: Record<string, string>;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const signIn = async () => { headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": ((await (await fetch(fixture.info.url + "/api/desktop-secret")).json()) as { secret: string }).secret }; };
const file = (name: string) => join(fixture.info.dataDir, name);
const sentSoFar = (): Request[] => existsSync(file("h76-requests.jsonl")) ? readFileSync(file("h76-requests.jsonl"), "utf8").split("\n").filter(Boolean).map(entry => JSON.parse(entry)) : [];
const busyOf = async (bot: Bot) => (await api("GET", "/api/bots?messages=0")).body.bots.find((entry: any) => entry.id === bot.id)?.busy === true;
const lastTool = (request: Request | undefined) => { try { return String((JSON.parse(request?.sent ?? "{}").messages ?? []).filter((message: any) => message?.role === "tool").pop()?.content ?? ""); } catch { return "unparsed"; } };
let turn = 0;
/** One owner line to its end: every request the driver sent for it. */
async function line(bot: Bot, threadId: string, text: string, plan: unknown[] = []) {
  writeFileSync(file("h76-plan.json"), JSON.stringify(plan));
  const before = sentSoFar().length, status = (await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text })).status;
  if (status === 202) {
    await expect.poll(() => sentSoFar().length, { timeout: 60000 }).toBeGreaterThan(before);
    await expect.poll(() => busyOf(bot), { timeout: 60000 }).toBe(false);
  }
  return sentSoFar().slice(before);
}

describe.skipIf(process.platform === "win32")("OFFROUND-B core off: one forgotten pin leaves every other pin usable", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer({ ...process.env, MURAGE_MEMCORE: "" }, undefined, { instrumentationSource: FIXTURE });
    await signIn();
  }, 120000);
  afterAll(async () => { await fixture?.close(); });

  // one row per way X was saved; each row deletes its 60 bots at its end (the workspace holds 100)
  it.each(["owner-add"] as const)("OFFROUND-B %s: after a Memory-screen Forget of one pin every bot's next turn is sent, and the forgotten words never come back", async via => {
    const engines = [["openai-compat", "h76compat"], ["grok", "h76grok"], ["minimax", "h76minimax"]] as const;
    const vectors = ["recall", "pin", "search", "get"] as const, kinds = ["control", "screen", "words", "bot", "botwords"] as const;
    const env = JSON.parse(readFileSync(file("h76-env.json"), "utf8")), listedNotes = await api("POST", "/api/memory/action", { action: "notes-list" });
    console.log(`H76OFF-SETUP ${JSON.stringify({ env, coreFile: existsSync(file("memcore.db")), notesList: `${listedNotes.status}:${listedNotes.body?.error}` })}`);
    const cells: Array<{ via: string; engine: string; vector: string; kind: string; bot: Bot; words: string; record: { id: string; version: number } | null; saved: string; offered: string[] }> = [];
    let i = 60;
    for (const [engine, instanceId] of engines) for (const vector of vectors) for (const kind of kinds) {
      const tag = String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26)); i++;
      const created = await api("POST", "/api/bots", { name: `H76 fixture ${tag}`, modelSelection: { instanceId, model: "late-1" } });
      expect(created.status).toBe(201);
      const bot = created.body.bot as Bot;
      expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
      const words = `saffron ledger ${tag}${tag}`, fact = `The fixture keeps ${words} in the loft.`;
      let record: { id: string; version: number } | null = null, saved = "none", saving: Request[] = [];
      const added = await api("POST", "/api/memory/action", { action: "remember", actionId: `h76off-add-${tag}`, text: fact });
      record = typeof added.body?.record?.id === "string" ? { id: added.body.record.id, version: Number(added.body.record.version ?? 1) } : null;
      saved = `add:${added.status}${added.body?.error ? ":" + String(added.body.error).slice(0, 40) : ""}`;
      if (vector === "pin" && record) saved += ` pin:${(await api("POST", "/api/memory/action", { action: "pin", id: record.id, version: record.version, pinned: true })).status}`;
      cells.push({ via, engine, vector, kind, bot, words, record, saved, offered: (saving[0]?.listed ?? []).filter(name => /memory_(search|get|forget|save)$/.test(name)).map(name => name.replace(/^.*(memory_\w+)$/, "$1")) });
    }
    const rows: any[] = [];
    for (const cell of cells) {
      for (const name of ["h76-open", "h76-hold", "h76-hold.waiting"]) rmSync(file(name), { force: true });
      const steps = cell.vector === "search" ? [{ tool: "memory_search", arguments: { query: "what the fixture keeps in the loft" } }]
        : cell.vector === "get" ? [{ tool: "memory_get", arguments: { handles: [{ handle: "m1" }] } }] : [];
      const last = cell.kind === "bot" ? { tool: "memory_forget", arguments: cell.record ?? { id: "none", version: 1 } }
        : cell.kind === "botwords" ? { tool: "memory_forget", arguments: { words: [cell.words] } } : { tool: "memory_search", arguments: { query: "zz-none" }, arm: true };
      writeFileSync(file("h76-plan.json"), JSON.stringify([...steps, last]));
      const before = sentSoFar().length;
      const sent = (await api("POST", `/api/bots/${cell.bot.id}/messages`, { threadId: cell.bot.threadId, text: `Door turn ${++turn}: what does the fixture keep in the loft?` })).status;
      let forgot = "n/a", held = false;
      if (cell.kind === "control" || cell.kind === "screen" || cell.kind === "words") {
        held = await expect.poll(() => existsSync(file("h76-hold.waiting")), { timeout: 60000 }).toBe(true).then(() => true, () => false);
        if (cell.kind !== "control") {
          const forgetting = api("POST", "/api/memory/action", cell.kind === "screen" ? { action: "forget", kind: "record", id: cell.record?.id ?? "none" } : { action: "notes-forget", phrase: cell.words, idempotencyKey: `${Date.now()}-h76off` });
          await Promise.race([forgetting, new Promise(resolve => setTimeout(resolve, 10000))]);
          writeFileSync(file("h76-open"), "1");
          const answer = await forgetting; forgot = `${answer.status}${answer.body?.code ? ":" + answer.body.code : answer.body?.error ? ":" + String(answer.body.error).slice(0, 40) : ""}`;
        } else writeFileSync(file("h76-open"), "1");
      }
      let ended = false;
      for (const until = Date.now() + 60000; !(ended = !(await busyOf(cell.bot))) && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 100));
      rmSync(file("h76-open"), { force: true });
      await new Promise(resolve => setTimeout(resolve, 500)); // a late request of the turn lands here
      const requests = sentSoFar().slice(before), k = steps.length, probe = requests[k + 1];
      const shown = (await api("GET", `/api/threads/${cell.bot.threadId}/messages?limit=100`)).body;
      const replies = (shown?.messages ?? []).filter((message: any) => message.role !== "user").map((message: any) => String(message.text ?? "").slice(0, 80));
      rows.push({ via: cell.via, engine: cell.engine, vector: cell.vector, kind: cell.kind, saved: cell.saved, offered: cell.offered.join("|"), sent, held, forgot, requests: requests.length,
        inRequest: requests.map(request => request.sent.includes(cell.words)), given: requests.slice(0, k + 1).some(request => request.sent.includes(cell.words)),
        afterForget: probe ? probe.sent.includes(cell.words) : "no-request", toolAnswer: cell.kind.startsWith("bot") ? lastTool(probe).slice(0, 160) : undefined,
        ended, shown: replies.slice(-1)[0] ?? null, shownHasWords: JSON.stringify(shown).includes(cell.words) });
      const next = await line(cell.bot, cell.bot.threadId, `Door turn ${++turn}: what does the fixture keep in the loft?`).catch(() => []);
      rows[rows.length - 1].nextTurn = next.length ? next.some(request => request.sent.includes(cell.words)) : "no-request";
    }
    for (const name of ["h76-open", "h76-hold", "h76-hold.waiting"]) rmSync(file(name), { force: true });
    await fixture.restart(); await signIn();
    const envAfter = JSON.parse(readFileSync(file("h76-env.json"), "utf8"));
    for (const [index, cell] of cells.entries()) {
      const next = await line(cell.bot, cell.bot.threadId, `Door turn ${++turn}: what does the fixture keep in the loft?`).catch(() => []);
      rows[index].afterRestart = next.length ? next.some(request => request.sent.includes(cell.words)) : "no-request";
    }
    for (const row of rows) console.log(`OFFROUND-B-ROW ${JSON.stringify(row)}`);
    console.log(`H76OFF-RESTART ${JSON.stringify({ envAfter, coreFile: existsSync(file("memcore.db")) })}`);
    for (const cell of cells) await api("DELETE", `/api/bots/${cell.bot.id}`);
    expect({ env: env.memcore || null, envAfter: envAfter.memcore || null, coreFile: existsSync(file("memcore.db")) }).toEqual({ env: null, envAfter: null, coreFile: false });
    // setup: the pin controls are given the note (the table's guard), and every screen Forget answered
    expect(rows.filter(row => row.kind === "control" && row.vector === "pin").map(row => [row.engine, row.given]), "setup: each pin control carries the pinned note").toEqual(engines.map(([engine]) => [engine, true]));
    expect(rows.filter(row => row.kind === "screen").map(row => row.forgot), "setup: every screen Forget answered").toEqual(rows.filter(row => row.kind === "screen").map(() => "200"));
    // OFFROUND-B: every bot's next turn is sent (no other pin is judged unavailable), table-driven over every cell
    expect.soft(rows.map(row => `${row.engine}/${row.vector}/${row.kind}:${row.nextTurn === "no-request" ? "refused" : "sent"}`), "OFFROUND-B: every next turn is sent")
      .toEqual(rows.map(row => `${row.engine}/${row.vector}/${row.kind}:sent`));
    // and a pin forgotten on the Memory screen is in no later turn of its bot, before or after a restart
    expect.soft(rows.filter(row => row.vector === "pin" && row.kind === "screen").map(row => [row.engine, row.nextTurn, row.afterRestart]), "OFFROUND-B: the forgotten pin never comes back")
      .toEqual(engines.map(([engine]) => [engine, false, false]));
  }, 1500000);
});
