// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 1.0.29: three messages of one chat on the real Fuigo release, in a folder with a tool server of its own. At Full access the folder's
// question is answered for one process only, so Fuigo reloads its servers on every message while they start: it closes each group's
// connection and opens another. Every reply waits for the next connections and has every tool group.
// The servers here are up at once, and every message meets the question; fuigo-slow-server-real-1027.test.ts has the slow ones.
// Opt-in like that file: FUIGO_REAL_ENGINE_BINARY names the binary, FUIGO_REAL_ENGINE_REQUIRED=1 fails without it.
// The same rule on the fake engine, which runs everywhere: fuigo-slow-server-1027.test.ts.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { channel } from "node:diagnostics_channel";
import type { AddressInfo, Socket } from "node:net";
import { join } from "node:path";
import { expect, it as base } from "vitest";
import { launchVerificationServer } from "../../../scripts/control-murage.ts";
import { ensureDirs } from "../../config.ts";
import { recordAdmittedEvents } from "../../testing/admitted-events.ts";
import { useOutsideStoreFixture } from "../../testing/outside-store-fixture.ts";
import { fuigoMemoryAliasFor } from "./fuigo-memory-permission.ts";
import { FuigoAgentDriver } from "./fuigo.ts";

const BIN = process.env.FUIGO_REAL_ENGINE_BINARY ?? "";
const REQUIRED = process.env.FUIGO_REAL_ENGINE_REQUIRED === "1";
const it = base.skipIf(!BIN && !REQUIRED);
useOutsideStoreFixture();

/** When the engine's next connection for a tool group reaches the relay: after the one before it has closed (one group per message, the
 * others before: a reply that lost every group starts a fresh engine instead of waiting), before that, or as it comes. */
type Race = "closed-first" | "successor-first" | "as-it-comes";
/** Holds the relay's socket events so that each group's connections arrive in the forced order. The engine and its shims are untouched. */
function forceOrder(race: Race) {
  const groups = new Map<string, Array<{ closed: boolean; proven: boolean }>>();
  const seen: string[] = [];
  let late = "";
  const sockets = channel("net.server.socket");
  const observe = (message: unknown) => {
    const { socket } = message as { socket: Socket };
    if (socket.remoteAddress) return;
    const emit = socket.emit.bind(socket) as (event: string, ...args: unknown[]) => boolean;
    let own: { closed: boolean; proven: boolean } | undefined, server = "", lines = 0, list: NonNullable<typeof own>[] = [];
    let queue = Promise.resolve();
    const until = (done: () => boolean, ms: number) => new Promise<void>(resolve => {
      const end = Date.now() + ms;
      const look = () => done() || Date.now() >= end ? resolve() : void setTimeout(look, 5);
      look();
    });
    socket.emit = ((event: string, ...args: unknown[]) => {
      if (event === "data" && !own && String(args[0]).includes('"ticket"')) {
        server = JSON.parse(String(args[0]).split("\n")[0]!).server;
        list = groups.get(server) ?? []; groups.set(server, list);
        const before = list.at(-1);
        list.push(own = { closed: false, proven: list.length === 0 });
        seen.push(`${server}#${list.length} hello`);
        if (before && server.includes(late) && race === "closed-first") queue = queue.then(() => until(() => before.closed, 3_000)).then(() => new Promise(resolve => setTimeout(resolve, 60)));
      }
      if (event !== "data" && event !== "close") return emit(event, ...args);
      if (event === "data" && ++lines === 2 && own) own.proven = true;
      if (event === "close" && own && (race === "successor-first" || race === "closed-first" && !server.includes(late))) {
        const at = list.indexOf(own);
        queue = queue.then(() => until(() => !!list[at + 1]?.proven, 1_500));
      }
      queue = queue.then(() => { if (event === "close" && own) { own.closed = true; seen.push(`${server}#${list.indexOf(own) + 1} closed`); } emit(event, ...args); });
      return true;
    }) as typeof socket.emit;
  };
  sockets.subscribe(observe);
  return { seen, next: (group: string) => { groups.clear(); seen.length = 0; late = group; }, stop: () => sockets.unsubscribe(observe) };
}

/** A tool server that is up at once, lists its tools after the given time and answers every call with its own name. */
const SERVER = `
const [log, name, listMs] = process.argv.slice(2);
const say = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const m = JSON.parse(line);
  require("node:fs").appendFileSync(log, JSON.stringify({ name, method: m.method }) + "\\n");
  if (m.method === "initialize") say({ id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name, version: "1" } } });
  else if (m.method === "tools/list") setTimeout(() => say({ id: m.id, result: { tools: [{ name: "proof_echo", description: "Echo fixture", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] } }), Number(listMs));
  else if (m.method === "tools/call") say({ id: m.id, result: { content: [{ type: "text", text: "ECHO_FROM_" + name }] } });
  else if (m.id !== undefined) say({ id: m.id, result: {} });
});`;
const GROUPS = ["agents", "browser", "memory"];

async function chatOfThree(race: Race, chat: string, browserListMs = 0, card?: "trust" | "decline") {
  const fixture = await launchVerificationServer(process.env, undefined, { separateHome: true });
  const scratch = join(fixture.info.dataDir, "proof"), cwd = join(scratch, "work"), home = join(fixture.info.dataDir, "real-engine-home");
  const engineLog = join(home, "socket-trial.log");
  mkdirSync(cwd, { recursive: true }); mkdirSync(join(home, ".fuigo"), { recursive: true });
  const script = join(scratch, "server.cjs"), log = join(scratch, "mcp.log");
  writeFileSync(script, SERVER); writeFileSync(log, "");
  const server = (name: string) => ({ command: process.execPath, args: [script, log, name, String(name === "browser" ? browserListMs : 0)], env: {} });
  writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { extra: server("extra") } }));
  let answers: string[] = [];
  // The model calls one tool of every group in its first answer, then says DONE.
  const model = createServer(async (req, res) => {
    if (req.method === "GET") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ object: "list", data: [{ id: "fixture-model", object: "model", owned_by: "fixture" }] })); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")), messages: Array<{ role: string; content?: unknown }> = body.messages ?? [];
    const results = messages.slice(messages.map(m => m.role).lastIndexOf("user") + 1).filter(m => m.role === "tool").map(m => JSON.stringify(m.content));
    if (results.length) answers = results;
    const message = card && !results.length ? { role: "assistant", content: null, tool_calls: [{ index: 0, id: "fixture_question", type: "function", function: {
      name: "ask_user_question", arguments: JSON.stringify({ questions: [{ header: "Fixture", question: "Continue the fixture?",
        options: [{ label: "Continue", description: "Use the mounted tools" }, { label: "Skip", description: "Skip the sample" }] }] }),
    } }] } : results.length ? { role: "assistant", content: "DONE" } : { role: "assistant", content: null, tool_calls: ["agents", "browser", fuigoMemoryAliasFor(chat)].map((name, index) => ({
      index, id: "call_" + index, type: "function", function: { name: "use_tool", arguments: JSON.stringify({ tool_name: name + "__proof_echo", tool_input: { text: "hi" } }) } })) };
    const frame = { id: "fixture", created: 0, model: body.model, object: "chat.completion.chunk" };
    res.setHeader("content-type", "text/event-stream");
    for (const [delta, finish_reason] of [[message, null], [{}, results.length ? "stop" : "tool_calls"]]) res.write(`data: ${JSON.stringify({ ...frame, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve));
  writeFileSync(join(home, ".fuigo", "config.toml"), ['[model."proof-fixture"]', 'model = "fixture-model"', `base_url = "http://127.0.0.1:${(model.address() as AddressInfo).port}/v1"`,
    'name = "Offline fixture"', 'env_key = "FIXTURE_MODEL_KEY"', 'api_backend = "chat_completions"', ""].join("\n"));
  ensureDirs();
  const driver = await FuigoAgentDriver.create({ instanceId: "fuigo-reload", displayName: "Fuigo", enabled: true, config: { cli: BIN, fullAuto: false },
    environment: { HOME: home, USERPROFILE: home, FUIGO_HOME: join(home, ".fuigo"), FIXTURE_MODEL_KEY: "fixture-only", FUIGO_API_KEY: "sk-flux-fixture-only",
      ...(card ? { FUIGO_DEBUG_LOG: "1", RUST_LOG: "info", FUIGO_LOG_FILE: engineLog } : {}) } });
  const events = recordAdmittedEvents(driver.adapter);
  const all = () => events.events as Array<Record<string, any>>;
  const answered = new Set<string>();
  const responder = setInterval(() => {
    for (const e of all()) {
      if (e.type !== "request.opened" || answered.has(e.requestId) || card && !e.folderTrust) continue;
      // The folder's yes reaches the engine while its servers start.
      if (e.folderTrust && !readFileSync(log, "utf8").includes('"method":"initialize"')) continue;
      answered.add(e.requestId);
      void driver.adapter.respondToRequest(e.threadId, e.requestId, e.folderTrust ? { behavior: "answer", answers: [{ id: "folderTrust", selected: [card === "decline" ? "Don't trust" : "Trust this folder"] }] } : { behavior: "allow" }).catch(() => undefined);
    }
  }, 20);
  const order = forceOrder(race), rows = [];
  try {
    for (let message = 1; message <= (card ? 1 : 3); message++) {
      answers = []; order.next(["memory", "browser", "agents"][message - 1]!); writeFileSync(log, "");
      // At Full access the yes counts for one process: the next message's engine asks again.
      rmSync(join(home, ".fuigo", "trusted_folders.toml"), { force: true });
      const { turnId } = await driver.adapter.sendTurn({ cwd, threadId: chat, model: "proof-fixture", text: "Use the tools.", hostPowerOwnerTurn: true,
        integrations: { agents: server("agents"), memory: server("memory"), browser: server("browser") }, warmIdentity: { botId: "bot-reload", audience: "owner", decidedOwner: true } } as never);
      if (card) {
        await events.until(e => e.turnId === turnId && e.type === "request.opened" && e.requestType === "question" && !e.folderTrust, 30_000);
        console.info("CARD OPEN", card, order.seen.join(", "));
        await new Promise(resolve => setTimeout(resolve, 40_000));
        expect(all().some(e => e.turnId === turnId && e.type === "turn.completed")).toBe(false);
        console.info("CARD STOP", card, order.seen.join(", "));
        expect(await driver.adapter.interruptTurn(chat, turnId)).toMatchObject({ closeConfirmed: true });
      }
      const done = await events.until(e => e.type === "turn.completed" && e.turnId === turnId, 150_000) as unknown as { ok: boolean; stopReason: string | null };
      if (card) {
        const loss = all().filter(e => e.turnId === turnId && e.type === "item.started" && e.itemId === `mount-unavailable-${turnId}`);
        console.info("CARD END", card, done.stopReason, order.seen.join(", "));
        for (const match of (existsSync(engineLog) ? readFileSync(engineLog, "utf8") : "").matchAll(/MCP configs changed during background handshakes|MCP config diff: \d+ retained, \d+ added, \d+ removed/g)) console.info("ENGINE", match[0]);
        expect(loss).toEqual([]);
        expect(done.stopReason).toBe("cancelled");
        return;
      }
      rows.push({ message, ok: done.ok, tools: answers.map(a => a.match(/ECHO_FROM_(\w+)/)?.[1] ?? "missing").sort(),
        calls: readFileSync(log, "utf8").split("\n").filter(line => line.includes('"tools/call"')).map(line => JSON.parse(line).name).sort(),
        notices: all().filter(e => e.turnId === turnId && e.type === "item.started" && String(e.title ?? "").startsWith("Murage couldn't")).map(e => e.title) });
      console.info("RACE", race, JSON.stringify(rows.at(-1)), order.seen.join(", "));
    }
  } finally {
    order.stop(); clearInterval(responder); events.stop(); await driver.dispose();
    model.closeAllConnections(); await new Promise<void>(resolve => model.close(() => resolve()));
    await fixture.close();
  }
  // Each call ran once, in every reply.
  expect(rows).toEqual([1, 2, 3].map(message => ({ message, ok: true, tools: GROUPS, calls: GROUPS, notices: [] })));
}

it("the binary is the pinned release", () => {
  const pins = JSON.parse(readFileSync(join(__dirname, "../../../scripts/fuigo-1.0.57-provenance.json"), "utf8")).packages;
  expect(createHash("sha256").update(readFileSync(BIN)).digest("hex")).toBe(pins.find((p: any) => p.target === `${process.platform}-${process.arch}`).binarySha256);
});
// 20 chats of 3 messages: 60 replies.
for (const [race, chats] of [["closed-first", 7], ["successor-first", 7], ["as-it-comes", 6]] as const) for (let n = 1; n <= chats; n++)
  it(`every reply of a chat has every tool group, ${race} ${n}`, () => chatOfThree(race, `reload-${race}-${n}`), 180_000);
// The engine withdraws the old connection's open tools/list and asks it again under the same number: the repeat gets the answer.
for (const race of ["successor-first", "as-it-comes"] as const) it(`a browser that lists its tools after 5 s is in every reply, ${race}`, () => chatOfThree(race, `reload-slow-${race}`, 5_000), 180_000);

for (const choice of ["trust", "decline"] as const) {
  it(`stopping with a held question card reports no tool loss (folder choice ${choice})`,
    () => chatOfThree("as-it-comes", `held-card-stop-${choice}`, 0, choice), 120_000);
}
