// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Stop on every engine Murage starts, in a chat and in a room, at the moments where no engine process answers for the turn. The owner's
// question is the same each time: is the chat free again without a restart, and does it answer the next message.
// Booted server, real routes, real drivers; only the engines are fakes. The one hook delays a driver's start or its answer to a Stop.
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const DIR = dirname(fileURLToPath(import.meta.url));
const cli = (name: string) => join(DIR, "testing", name);
const ACP = ["fuigoAgent", "opencodeGo", "grokAgent", "hermesAgent", "qwenAgent"];
const ENGINES = ["claudeAgent", "codex", ...ACP, "piAgent", "openai-compat"];
// The turns that pause and try again by themselves. With Murage's own tools mounted Codex never starts a turn twice, and Claude only in a room.
const pauses = (engine: string, place: string) => engine === "openai-compat" || (engine === "claudeAgent" && place === "room");
const CASES = ["before the process", "at once", "retry pause", "after it died", "not confirmed, then it ends"] as const;
type Row = { engine: string; place: "chat" | "room"; when: string; stop: string; free: boolean; next: boolean; note: string };

let fixture: VerificationServer, provider: Server, headers: Record<string, string> = {};
const file = (name: string) => join(fixture.info.dataDir, name);
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const until = async (look: () => unknown, ms: number) => { for (const end = Date.now() + ms; ;) { if (await look()) return true; if (Date.now() > end) return false; await sleep(50); } };
/** The live processes of one engine, by the marker in their environment. */
const processes = (engine: string) => readdirSync("/proc").filter(id => /^\d+$/.test(id)).map(Number).filter(id => {
  try { return id !== process.pid && readFileSync(`/proc/${id}/environ`, "utf8").split("\0").includes(`FAKE_STOP_ENGINE=${process.pid}-${engine}`) && !/^State:\s+Z/m.test(readFileSync(`/proc/${id}/status`, "utf8")); } catch { return false; }
});
const held: Record<string, ServerResponse[]> = { chat: [], room: [] };
const rows: Row[] = [];
const shown = (row: Row) => [row.engine, row.place, row.when, `stop=${row.stop}`, `free=${row.free}`, `next=${row.next}`, row.note].join(" | ");

beforeAll(async () => {
  provider = createServer((request, response) => {
    let text = ""; request.on("data", chunk => (text += chunk));
    request.on("end", () => {
      if (!request.url?.endsWith("/chat/completions")) { response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "fixture-1" }] })); return; }
      const place = request.url.split("/")[1]!, mode = `mode-openai-compat-${place}`;
      if (existsSync(file(mode)) && JSON.parse(text).stream) {
        if (readFileSync(file(mode), "utf8") === "retry") { response.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "busy" } })); return; }
        held[place]!.push(response.writeHead(200, { "content-type": "text/event-stream" })); response.write(": open\n\n"); return;
      }
      const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
      if (!JSON.parse(text).stream) { response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "Fixture." }, finish_reason: "stop" }], usage })); return; }
      const part = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
      response.writeHead(200, { "content-type": "text/event-stream" }).end(part({ choices: [{ index: 0, delta: { role: "assistant", content: "Here." }, finish_reason: null }] }) + part({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage }) + "data: [DONE]\n\n");
    });
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    process.env.MURAGE_ALLOW_LOCAL_FIXTURES = '1';
    const fs = await import('node:fs'), path = await import('node:path');
    const file = name => path.join(process.env.MURAGE_DATA_DIR, name), wait = () => new Promise(resolve => setTimeout(resolve, 10));
    const cfg = JSON.parse(fs.readFileSync(file('config.json'), 'utf8'));
    for (const place of ['chat', 'room']) {
    const add = (driver, cli, environment) => { cfg.instances['x-' + driver + '-' + place] = { driver, displayName: driver, config: { cli, fullAuto: true }, environment: { ...environment, FAKE_STOP_ENGINE: '${process.pid}-' + driver + '-' + place } }; };
    const front = (name, when, env, target) => fs.writeFileSync(file(name + '-' + place + '.mjs'), '#!/usr/bin/env node\\nimport fs from "node:fs";\\nif (fs.existsSync(' + JSON.stringify(file(when + '-' + place)) + ')) ' + env + ';\\nawait import(' + JSON.stringify(target) + ');\\n', { mode: 0o755 });
    front('pi-cli', 'mode-piAgent', 'process.env.FAKE_PI_MODE = "hold"', ${JSON.stringify(new URL("./testing/fake-pi-cli.ts", import.meta.url).href)});
    front('claude-cli', 'gone', 'process.env.FAKE_CLAUDE_GONE_SESSION = "*"', ${JSON.stringify(new URL("./testing/fake-claude-cli.ts", import.meta.url).href)});
    add('claudeAgent', file('claude-cli-' + place + '.mjs'), { FAKE_CLAUDE_HOLD_MARKER: 'HOLDTURN', FAKE_CLAUDE_HOLD_GATE: file('gate-claudeAgent-' + place) });
    add('codex', ${JSON.stringify(cli("fake-codex-app-server.ts"))}, { FAKE_CODEX_MODE_FILE: file('mode-codex-' + place), FAKE_CODEX_UNIQUE_THREADS: '1' });
    for (const driver of ${JSON.stringify(ACP)}) add(driver, ${JSON.stringify(cli("fake-acp-cli.ts"))}, { FAKE_ACP_MODE: 'gated-result:text', FAKE_ACP_PROMPT_GATE: file('gate-' + driver + '-' + place), FAKE_ACP_MCP_READY: '1', FAKE_ACP_MCP_CONNECT: '1', FAKE_ACP_MCP_READY_AFTER_LIST: '1', OPENCODE_API_KEY: 'local-fixture-only', ...(driver === 'opencodeGo' ? { FAKE_ACP_MODELS: 'fixture/mock' } : {}), ...(driver === 'grokAgent' ? { FAKE_ACP_MCP_READY_METHOD: '_x.ai/mcp_initialized' } : {}) });
    add('piAgent', file('pi-cli-' + place + '.mjs'), {});
    cfg.instances['x-openai-compat-' + place] = { driver: 'openai-compat', displayName: 'Local', config: { url: ${JSON.stringify(url)} + '/' + place, key: 'fixture', model: 'fixture-1' } };
    }
    fs.writeFileSync(file('config.json'), JSON.stringify(cfg));
    { const home = process.env.FUIGO_HOME || path.join(process.env.HOME, '.fuigo'); fs.mkdirSync(home, { recursive: true }); fs.writeFileSync(path.join(home, 'auth.json'), '{}'); }
    // "before the process": the driver has the turn and waits for the engine's environment; no process exists yet
    (await import('node:module')).registerHooks({ load(url, context, next) {
      const loaded = next(url, context);
      if (!url.endsWith('/server/engine-env.ts')) return loaded;
      const source = String(loaded.source), anchor = 'return handEnv(await captureOwnerEnv(), withOwnerTimeZone(options));';
      if (source.split(anchor).length !== 2) throw Error('engine start anchor moved');
      return { ...loaded, source: source.replace(anchor, 'await globalThis.__beforeProcess(options); ' + anchor) };
    } });
    globalThis.__beforeProcess = async options => {
      const engine = JSON.stringify(options).match(/"FAKE_STOP_ENGINE":"\\d+-([^"]+)"/)?.[1]; if (!engine) return;
      while (fs.existsSync(file('start-' + engine))) { fs.writeFileSync(file('starting-' + engine), ''); await wait(); }
    };
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(new URL("./drivers/builtIn.ts", import.meta.url).href)});
    // the real OpenCode support table with a fixture catalog: the fake cannot answer the destination probe, which is not under test
    const { OpenCodeDriver, openCodeAcpSupport } = await import(${JSON.stringify(new URL("./drivers/acp/opencode-go.ts", import.meta.url).href)});
    const { createAcpDriver } = await import(${JSON.stringify(new URL("./drivers/acp/core.ts", import.meta.url).href)});
    BUILT_IN_DRIVERS[BUILT_IN_DRIVERS.indexOf(OpenCodeDriver)] = createAcpDriver({ ...openCodeAcpSupport(async () => ({ default: 'fixture/mock', options: [{ id: 'fixture/mock', label: 'Mock' }] })),
      effectiveDestination: async () => ({ provider: 'fixture', urls: ['http://127.0.0.1:9/v1'] }), disposeDestination: () => {} });
    for (const driver of BUILT_IN_DRIVERS) {
      if (!${JSON.stringify(ENGINES)}.includes(driver.driverKind)) continue;
      const create = driver.create;
      driver.create = async function (input) {
        const instance = await create.call(this, input);
        if (!String(input.instanceId).startsWith('x-')) return instance;
        const adapter = instance.adapter, send = adapter.sendTurn.bind(adapter), stop = adapter.interruptTurn.bind(adapter);
        adapter.sendTurn = async turn => {
          fs.writeFileSync(file('asked-' + turn.threadId), '');
          if (driver.driverKind !== 'claudeAgent') return send(turn);
          return send({ ...turn, onEngineWrite() {
            turn.onEngineWrite?.();
            fs.writeFileSync(file('submitted-' + turn.threadId), '');
          } });
        };
        adapter.interruptTurn = async (threadId, turnId) => {
          const stopped = stop(threadId, turnId);
          fs.writeFileSync(file('interrupting-' + threadId), '');
          const answer = await stopped;
          if (driver.driverKind === 'codex' && fs.existsSync(file('unsure-' + threadId))) throw new Error('codex shutdown is still pending; the process remains owned');
          return fs.existsSync(file('unsure-' + threadId)) ? { closeConfirmed: false, reason: 'timeout' } : answer;
        };
        return instance;
      };
    }
  ` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
  const engines = (await api("GET", "/api/instances")).body.instances as any[];
  const run = async (engine: string, place: "chat" | "room") => {
    for (const when of CASES) {
      if (when === "retry pause" && !pauses(engine, place)) continue;
      const row: Row = { engine, place, when, stop: "", free: false, next: false, note: "" };
      rows.push(row);
      try { await play(row, engines); } catch (error) { row.note += ` ${String(error).slice(0, 300)}`; }
      finally { release(engine, place); rmSync(file(`start-${engine}-${place}`), { force: true }); }
    }
  };
  // Claude's real tool relays share the runner with every fake engine.
  await Promise.all((["chat", "room"] as const).map(place => run("claudeAgent", place)));
  await Promise.all(ENGINES.filter(engine => engine !== "claudeAgent").flatMap(engine => (["chat", "room"] as const).map(place => run(engine, place))));
}, 600_000);
afterAll(async () => { await fixture?.close(); provider?.closeAllConnections(); await new Promise(resolve => provider ? provider.close(resolve) : resolve(null)); });

const hold = (engine: string, place: string, how: "hold" | "retry") => {
  rmSync(file(`gate-${engine}-${place}`), { force: true });
  if (engine === "codex") writeFileSync(file(`mode-codex-${place}`), "tool-hold");
  else if (engine === "piAgent" || engine === "openai-compat") writeFileSync(file(`mode-${engine}-${place}`), how);
};
const release = (engine: string, place: string) => {
  writeFileSync(file(`gate-${engine}-${place}`), "");
  if (engine === "codex") writeFileSync(file(`mode-codex-${place}`), "happy"); else rmSync(file(`mode-${engine}-${place}`), { force: true });
};
async function play(row: Row, engines: any[]) {
  const { engine, place, when } = row;
  const instance = `x-${engine}-${place}`;
  const model = engines.find(entry => entry.instanceId === `${instance}`)?.models?.options?.[0]?.id ?? (engine === "hermesAgent" ? "hermes-default" : "fixture-1");
  const made = await api("POST", "/api/bots", { name: `${engine} ${place} ${CASES.indexOf(when as any)}`, modelSelection: { instanceId: instance, model } });
  if (made.status !== 201) throw new Error(`bot ${JSON.stringify(made.body)}`);
  const bot = made.body.bot;
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
  let threadId = bot.threadId as string, base = `/api/bots/${bot.id}`;
  if (place === "room") {
    const room = await api("POST", "/api/groups", { name: `Room ${bot.name}`, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    threadId = room.body.group.threadId; base = `/api/groups/${room.body.group.id}`;
  }
  const say = (text: string) => api("POST", `${base}/messages`, { text, threadId });
  const messages = async () => (await api("GET", `/api/threads/${threadId}/messages?limit=60`)).body?.messages as any[] ?? [];
  const replies = async () => (await messages()).filter(message => message.role === "bot" && message.kind === "text").length;
  const quiet = async () => {
    const all = (await api("GET", "/api/bots?messages=0")).body, one = all.bots.find((entry: any) => entry.id === bot.id), group = all.groups.find((entry: any) => base.endsWith(entry.id));
    return !one.busy && !group?.busyBotId && !group?.working && !(place === "chat" && (await api("GET", `/api/bots/${bot.id}/tasks/${threadId}`)).body.task.busy);
  };
  const retrying = () => readFileSync(fixture.info.logPath, "utf8").includes(`turn.retrying thread=${threadId}`);
  const asked = () => existsSync(file(`asked-${threadId}`));
  hold(engine, place, when === "retry pause" ? "retry" : "hold");
  if (when === "retry pause" && engine === "claudeAgent") {
    // the saved session of a room that answered once is gone
    release(engine, place); const greeted = await replies(); await say("first");
    if (!await until(async () => await replies() > greeted && await quiet(), 40_000)) throw new Error("no first answer");
    writeFileSync(file(`gone-${place}`), "");
    for (const id of processes(`${engine}-${place}`)) process.kill(id, "SIGKILL");
    if (!await until(() => processes(`${engine}-${place}`).length === 0, 10_000)) throw new Error("the engine is still there");
  }
  const before = await replies();
  const starting = file(`starting-${engine}-${place}`), start = file(`start-${engine}-${place}`);
  if (when === "before the process") { rmSync(starting, { force: true }); writeFileSync(start, ""); }
  if (when.startsWith("not confirmed")) writeFileSync(file(`unsure-${threadId}`), "");
  const sent = await say("work HOLDTURN");
  if (sent.status !== 202) throw new Error(`send ${sent.status} ${JSON.stringify(sent.body)}`);
  if (when === "retry pause") { if (!await until(retrying, 20_000)) throw new Error(`never paused ${JSON.stringify((await messages()).slice(-3).map(m => m.text ?? m.tool?.name))}`); }
  else if (when !== "at once") {
    if (!await until(asked, 20_000)) throw new Error("engine never asked");
    if (when === "before the process") { if (engine !== "openai-compat") await until(() => existsSync(starting), 10_000); }
    else if (engine === "claudeAgent") {
      if (!await until(() => existsSync(file(`submitted-${threadId}`)), 10_000)) throw new Error("Claude never got the held message");
    } else {
      if (engine === "openai-compat") await until(() => held[place]!.length > 0, 10_000); else await until(() => processes(`${engine}-${place}`).length > 0, 10_000);
      await sleep(1_500);
    }
  }
  if (when === "after it died") {
    if (engine === "openai-compat") for (const response of held[place]!.splice(0)) response.destroy(); else for (const id of processes(`${engine}-${place}`)) process.kill(id, "SIGKILL");
    if (engine === "claudeAgent" && !await until(quiet, 12_000)) throw new Error("the server did not settle the dead engine");
  }
  let answered = false;
  const pressing = api("POST", `${base}/interrupt`, { threadId });
  const markAnswered = () => { answered = true; };
  void pressing.then(markAnswered, markAnswered);
  if (when === "before the process") {
    if (engine !== "openai-compat" && !existsSync(starting)) row.note += " the start was not held";
    const interrupted = await until(() => answered || existsSync(file(`interrupting-${threadId}`)), 10_000);
    rmSync(start, { force: true });
    if (!interrupted) row.note += " Stop never reached the held start";
  }
  const answer = await pressing;
  row.stop = `${answer.status}${answer.body?.code ? ` ${answer.body.code}` : ""}${answer.body?.unconfirmed ? " unconfirmed" : ""}${answer.body?.stopped === false ? " not-running" : ""}`;
  held[place]!.splice(0).forEach(response => response.destroy());
  row.free = await until(quiet, 12_000);
  rmSync(file(`unsure-${threadId}`), { force: true });
  if (!row.free) { const again = await api("POST", `${base}/interrupt`, { threadId }); row.note += ` second-stop=${again.status} ${again.body?.code ?? ""}`; row.note += ` free-after-second=${await until(quiet, 6_000)}`; }
  release(engine, place); if (engine === "claudeAgent") rmSync(file(`gone-${place}`), { force: true }); else await sleep(100);
  const was = Math.max(before, await replies());
  let next = await say("hello again");
  const closed = async () => {
    const transcript = await messages();
    const sentAt = transcript.findLastIndex(message => message.role === "user" && message.text === "hello again");
    return sentAt >= 0 && transcript.slice(sentAt + 1).some(message => / closed before it /.test(message.tool?.name ?? ""));
  };
  row.next = next.status === 202 && await until(async () => await replies() > was || await closed(), 40_000) && await replies() > was;
  // The other engines can lose the process that was warming for the next message too.
  if (!row.next && when === "after it died" && engine !== "claudeAgent" && await closed()) { await until(quiet, 8_000); next = await say("hello once more"); row.next = next.status === 202 && await until(async () => await replies() > was, 40_000); }
  if (!row.next) row.note += ` next=${next.status} ${JSON.stringify((await messages()).slice(-3).map(m => m.text ?? m.tool?.name))}`;
  await until(quiet, 8_000);
}

describe.each(ENGINES)("%s", engine => {
  it.each(["chat", "room"] as const)("a Stop in a %s leaves it free, and it answers again", place => {
    const mine = rows.filter(row => row.engine === engine && row.place === place);
    expect(mine).toHaveLength(pauses(engine, place) ? 5 : 4);
    expect(mine.filter(row => !row.free || !row.next || row.note).map(shown)).toEqual([]);
  });
  it.each(["chat", "room"] as const)("a Stop in a %s that ended is never answered with an error", place => {
    expect(rows.filter(row => row.engine === engine && row.place === place && !row.when.startsWith("not confirmed") && !/^200/.test(row.stop)).map(row => `${row.when}: ${row.stop}`)).toEqual([]);
  });
});
