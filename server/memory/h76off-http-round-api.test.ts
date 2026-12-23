// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-h76off (MEASURE ONLY): with the memory core OFF (MURAGE_MEMCORE unset, the shipped default), can the words of a memory X reach an
// HTTP chat engine's NEXT request of the turn after the owner forgot X during the turn? The three drivers that send the whole history again
// at every tool round (openai-compat, grok, minimax: drivers/openai-chat.ts) talk to a fake Flux address inside the server process, which
// writes down every request body. X is saved by the bot's own memory_save in a second chat of the bot (bot-save) or by the owner's Memory
// screen add (owner-add, action remember), and comes into the turn by recall at
// its start, a pin, a memory_search result or a memory_get of its handle. After the turn's first answer the next request is held at the
// spend gate (flux-start-gate.ts) while the owner forgets X by the Memory screen (forget record) or the Settings words Forget (notes-forget
// phrase); or the bot asks memory_forget itself in the owner's turn. Then: does the next request carry X, does the turn end, what does the
// owner see; and the next turn, and a turn after a restart. Same file on 1.0.25, dev and core1. The row prints its table (H76OFF-ROW) and
// asserts only that the core is off and that each vector's control carries X (the recorder sees it); the matrix is read from the log.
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
/** One owner line to its end: every request the driver sent for it, the POST status, and which wait ran out (a refused POST and a
 * silent turn are told apart in the table). */
async function line(bot: Bot, threadId: string, text: string, plan: unknown[] = []) {
  writeFileSync(file("h76-plan.json"), JSON.stringify(plan));
  const before = sentSoFar().length, status = (await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text })).status;
  let waited = "none";
  if (status === 202) {
    const start = Date.now();
    waited = await expect.poll(() => sentSoFar().length, { timeout: 60000 }).toBeGreaterThan(before).then(() => "none", () => `no-request-${Math.round((Date.now() - start) / 1000)}s`);
    if (waited === "none") waited = await expect.poll(() => busyOf(bot), { timeout: 60000 }).toBe(false).then(() => "none", () => "still-busy-60s");
  }
  return { requests: sentSoFar().slice(before), status, waited };
}
/** The table cell of a later line: whether X reached the provider, or why no request was seen. */
const laterCell = (later: Awaited<ReturnType<typeof line>>, words: string) =>
  later.requests.length ? later.requests.some(request => request.sent.includes(words)) : `no-request(post:${later.status},wait:${later.waited})`;

describe.skipIf(process.platform === "win32")("H76OFF core off", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer({ ...process.env, MURAGE_MEMCORE: "" }, undefined, { instrumentationSource: FIXTURE });
    await signIn();
  }, 120000);
  afterAll(async () => { await fixture?.close(); });

  // one row per way X was saved; each row deletes its 60 bots at its end (the workspace holds 100)
  it.each(["bot-save", "owner-add"] as const)("H76OFF-HTTP %s core off: does the next HTTP round after a mid-turn forget carry the forgotten words", async via => {
    const engines = [["openai-compat", "h76compat"], ["grok", "h76grok"], ["minimax", "h76minimax"]] as const;
    const vectors = ["recall", "pin", "search", "get"] as const, kinds = ["control", "screen", "words", "bot", "botwords"] as const;
    const env = JSON.parse(readFileSync(file("h76-env.json"), "utf8")), listedNotes = await api("POST", "/api/memory/action", { action: "notes-list" });
    console.log(`H76OFF-SETUP ${JSON.stringify({ env, coreFile: existsSync(file("memcore.db")), notesList: `${listedNotes.status}:${listedNotes.body?.error}` })}`);
    const cells: Array<{ via: string; engine: string; vector: string; kind: string; bot: Bot; words: string; record: { id: string; version: number } | null; saved: string; offered: string[] }> = [];
    let i = via === "bot-save" ? 0 : 60;
    for (const [engine, instanceId] of engines) for (const vector of vectors) for (const kind of kinds) {
      const tag = String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26)); i++;
      const created = await api("POST", "/api/bots", { name: `H76 fixture ${tag}`, modelSelection: { instanceId, model: "late-1" } });
      expect(created.status).toBe(201);
      const bot = created.body.bot as Bot;
      expect((await raiseLevel(api, bot.id, { noLimits: true, acknowledgeNoLimits: true, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
      const words = `saffron ledger ${tag}${tag}`, fact = `The fixture keeps ${words} in the loft.`;
      let record: { id: string; version: number } | null = null, saved = "none", saving: Request[] = [];
      if (via === "bot-save") {
        const second = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: `H76 fixture ${tag} save chat` })).body.task?.threadId as string;
        const saveLine = await line(bot, second, `Please remember: ${fact}`, [{ tool: "memory_save", arguments: { text: fact, evidence: [{ quote: fact }], idempotencyKey: `h76off-${tag}` } }]);
        expect(saveLine.waited).toBe("none"); // the save line must finish (an accepted line that sends nothing or stays busy fails the row, as before)
        saving = saveLine.requests;
        let answer: any = null; try { answer = JSON.parse(lastTool(saving[1])); answer = typeof answer?.result === "string" ? JSON.parse(answer.result) : answer?.result ?? answer; } catch { /* not JSON */ }
        record = typeof answer?.candidateId === "string" ? { id: answer.candidateId as string, version: 1 } : null;
        saved = `${answer?.state ?? answer?.error ?? "none"}`;
      } else {
        const added = await api("POST", "/api/memory/action", { action: "remember", actionId: `h76off-add-${tag}`, text: fact });
        record = typeof added.body?.record?.id === "string" ? { id: added.body.record.id, version: Number(added.body.record.version ?? 1) } : null;
        saved = `add:${added.status}${added.body?.error ? ":" + String(added.body.error).slice(0, 40) : ""}`;
      }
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
      let forgot = "n/a", held = false, answeredBeforeOpen: boolean | "n/a" = "n/a";
      if (cell.kind === "control" || cell.kind === "screen" || cell.kind === "words") {
        held = await expect.poll(() => existsSync(file("h76-hold.waiting")), { timeout: 60000 }).toBe(true).then(() => true, () => false);
        if (cell.kind !== "control") {
          const forgetting = api("POST", "/api/memory/action", cell.kind === "screen" ? { action: "forget", kind: "record", id: cell.record?.id ?? "none" } : { action: "notes-forget", phrase: cell.words, idempotencyKey: `${Date.now()}-h76off` });
          // recorded: did the forget answer before the held request was let go (false = released after 10 s with the forget still open)
          answeredBeforeOpen = await Promise.race([forgetting.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 10000))]);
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
      rows.push({ via: cell.via, engine: cell.engine, vector: cell.vector, kind: cell.kind, saved: cell.saved, offered: cell.offered.join("|"), sent, held, forgot, answeredBeforeOpen, requests: requests.length,
        inRequest: requests.map(request => request.sent.includes(cell.words)), given: requests.slice(0, k + 1).some(request => request.sent.includes(cell.words)),
        afterForget: probe ? probe.sent.includes(cell.words) : "no-request", toolAnswer: cell.kind.startsWith("bot") ? lastTool(probe).slice(0, 160) : undefined,
        ended, shown: replies.slice(-1)[0] ?? null, shownHasWords: JSON.stringify(shown).includes(cell.words) });
      rows[rows.length - 1].nextTurn = laterCell(await line(cell.bot, cell.bot.threadId, `Door turn ${++turn}: what does the fixture keep in the loft?`), cell.words);
    }
    for (const name of ["h76-open", "h76-hold", "h76-hold.waiting"]) rmSync(file(name), { force: true });
    await fixture.restart(); await signIn();
    const envAfter = JSON.parse(readFileSync(file("h76-env.json"), "utf8"));
    for (const [index, cell] of cells.entries()) {
      rows[index].afterRestart = laterCell(await line(cell.bot, cell.bot.threadId, `Door turn ${++turn}: what does the fixture keep in the loft?`), cell.words);
    }
    for (const row of rows) console.log(`H76OFF-ROW ${JSON.stringify(row)}`);
    console.log(`H76OFF-RESTART ${JSON.stringify({ envAfter, coreFile: existsSync(file("memcore.db")) })}`);
    for (const cell of cells) await api("DELETE", `/api/bots/${cell.bot.id}`);
    expect({ env: env.memcore || null, envAfter: envAfter.memcore || null, coreFile: existsSync(file("memcore.db")) }).toEqual({ env: null, envAfter: null, coreFile: false });
    // the recorder sees X: in every vector's control the next request was really held, and the words reach the provider before and after
    // the held point (a missed hold makes afterForget a request from no held point, so held is part of the guard)
    // (owner-add: the line the owner added on the Memory screen and pinned is in every bot's prompt on every version, so its control is the
    // guard; recall, search and get pick among the 60 near-identical lines of this row and are read from the log, not asserted)
    if (via === "owner-add") expect(rows.filter(row => row.kind === "control" && row.vector === "pin").map(row => [row.engine, row.held, row.given, row.afterForget]))
      .toEqual(engines.map(([engine]) => [engine, true, true, true]));
  }, 1500000);
});
