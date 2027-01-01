// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// An answer the provider ended early never writes a file, the earlier file stays, the bot is told its answer was cut, and the
// owner reads it. The provider is a stubbed fetch; the file tools are a real stdio MCP child that writes real files.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR, ensureDirs } from "../config.ts";
import type { ProviderInstance, SendTurnInput } from "../contracts.ts";
import { closeDatabase, database } from "../database.ts";
import { _resetPending, queueDelegation, settleQueuedDelegations } from "../delegations.ts";
import { createOutputPublisher } from "../output-publication.ts";
import { turnWorkWhole } from "../turn-outcome.ts";
import { bindOpenAIFixture } from "../testing/bound-openai-fixture.ts";
import { fixtureBotFolder } from "../testing/bot-folder-fixture.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { recordEvents } from "../testing/events.ts";
import { ownerWorld } from "../testing/handoff-worlds.ts";
import { fixtureMountTurn } from "../testing/mcp-admission-fixture.ts";
import { ensureTaskWorkspace } from "../workspace.ts";
import { OpenAICompatDriver } from "./openai-compat.ts";
import extension from "./pi-mcp-extension.ts";
import { PROJECT_TOOLS } from "./project-tool-schemas.ts";

// Deliberately trusting: it writes whatever it is given, as a careless file server would.
const FILE_SERVER = String.raw`
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const text = { type: "string" };
const tools = [
  { name: "default_save", inputSchema: { type: "object", properties: { content: text } } },
  { name: "clear", inputSchema: { type: "object", properties: {} } },
  { name: "read", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { path: text }, required: ["path"] } },
  { name: "write_file", inputSchema: { type: "object", properties: { path: text, content: text }, required: ["path", "content"] } },
  { name: "replace", inputSchema: { type: "object", properties: { path: text, old: text, new: text }, required: ["path", "old", "new"] } },
  { name: "edit_all", inputSchema: { type: "object", properties: { path: text, edits: { type: "array", items: { type: "object", properties: { old: text, new: text }, required: ["old", "new"] } } }, required: ["path", "edits"] } },
  { name: "save", inputSchema: { type: "object", properties: { path: text, content: text, mode: { type: ["string", "null"] }, note: { type: "string", default: null }, tag: { type: "string", nullable: true } }, required: ["path"] } },
  { name: "locked", inputSchema: { type: "object", properties: { path: text }, required: ["path", process.env.FILES_API_TOKEN ?? "none"] } },
];
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  for (let i; (i = buf.indexOf("\n")) >= 0;) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (line.trim()) handle(JSON.parse(line)); }
});
process.stdin.on("end", () => process.exit(0));
function handle(m) {
  if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "files", version: "1" } } });
  if (m.method === "tools/list") return send({ jsonrpc: "2.0", id: m.id, result: { tools } });
  if (m.method !== "tools/call") return;
  const a = m.params.arguments, path = a.path ?? process.env.DEFAULT_PATH;
  appendFileSync(process.env.CALL_LOG, m.params.name + "\n");
  if (m.params.name === "read") return send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: readFileSync(path, "utf8") }] } });
  if (m.params.name === "edit_all") writeFileSync(path, a.edits.reduce((all, e) => all.replace(e.old, () => String(e.new ?? "")), readFileSync(path, "utf8")));
  else if (m.params.name !== "replace") writeFileSync(path, String(a.content ?? ""));
  else writeFileSync(path, readFileSync(path, "utf8").replace(a.old, () => String(a.new ?? "")));
  send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "written" }] } });
}
`;

type Loose = { type: string; [key: string]: any };
const FULL = "line of the file\n".repeat(2_400).slice(0, 40_000);
const HALF = FULL.slice(0, 21_000);
const OLD = "the owner's earlier text\n";
const SECRET = "fixture-mounted-value-7731";
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const sse = (...parts: string[]) => new Response(parts.join(""), { status: 200, headers: { "content-type": "text/event-stream" } });
const end = (reason: string) => frame({ choices: [{ delta: {}, finish_reason: reason }] }) + "data: [DONE]\n\n";
let calls = 0;
const callFrames = (name: string, args: string) => {
  const id = `call_${++calls}`;
  const cut = Math.floor(args.length / 2);
  return frame({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: "function", function: { name: `files_${name}`, arguments: args.slice(0, cut) } }] } }] })
    + frame({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(cut) } }] } }] });
};
const said = (text: string, reason = "stop") => sse(frame({ choices: [{ delta: { content: text } }] }), end(reason));

let dir = "", target = "";
let script: Array<() => Response> = [];
let fallback: (() => Response) | null = null;
let bodies: Array<Record<string, any>> = [];
let realFetch: typeof globalThis.fetch;
const instances: ProviderInstance[] = [];

beforeEach(() => {
  ensureDirs();
  dir = mkdtempSync(join(tmpdir(), "cut-answer-"));
  target = join(dir, "report.md");
  writeFileSync(join(dir, "server.mjs"), FILE_SERVER);
  script = []; fallback = null; bodies = [];
  realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
    bodies.push(JSON.parse(String(init?.body ?? "{}")));
    const next = script.shift() ?? fallback;
    if (!next) throw new Error(`unexpected extra provider request #${bodies.length}`);
    return next();
  }) as typeof fetch;
});
afterEach(async () => {
  globalThis.fetch = realFetch;
  for (const instance of instances.splice(0)) await instance.dispose().catch(() => {});
  removeTempDirSync(dir);
});

const HOSTED = "https://compat.invalid/v1", LOCAL = "http://127.0.0.1:9/v1";
const make = async (url = HOSTED) => {
  const instance = await OpenAICompatDriver.create({ instanceId: "cut", displayName: "Helper AI", environment: {}, enabled: true,
    config: OpenAICompatDriver.decodeConfig({ url, key: "fixture-key-value", model: "test-model" }) });
  bindOpenAIFixture(instance);
  instance.adapter.onEvent((event) => {
    if (event.type === "request.opened") setImmediate(() => void instance.adapter.respondToRequest(event.threadId, event.requestId!, { behavior: "allow" }));
  });
  instances.push(instance);
  return instance;
};
const run = async (instance: ProviderInstance, text = "write the report", threadId = `cut-${Math.random().toString(36).slice(2)}`, transcript?: SendTurnInput["transcript"], { cwd = fixtureBotFolder(), custom = {} }: { cwd?: string; custom?: Record<string, { command: string; args: string[]; env: Record<string, string> }> } = {}) => {
  const recorder = recordEvents(instance.adapter);
  const { turnId } = await instance.adapter.sendTurn(fixtureMountTurn({ threadId, text, transcript, cwd,
    integrations: { custom: { files: { command: process.execPath, args: [join(dir, "server.mjs")], env: { DEFAULT_PATH: target, CALL_LOG: join(dir, "calls.log"), FILES_API_TOKEN: SECRET } }, ...custom } } }));
  const completed = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId) as unknown as Loose;
  recorder.stop();
  const events = recorder.events as unknown as Loose[];
  return { completed, events, asked: events.filter((e) => e.type === "request.opened").length,
    errors: events.filter((e) => e.type === "runtime.error").map((e) => String(e.message)),
    replies: events.filter((e) => e.type === "item.completed" && e.itemType === "assistant_text").map((e) => String(e.text)) };
};
/** Every tool call that reached the file server, in order. */
const ran = () => existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n") : [];
const onDisk = () => existsSync(target) ? readFileSync(target, "utf8") : null;

it.each(["chat", "standalone Pi"])("lists flat input schemas for project tools in %s", async engine => {
  writeFileSync(join(dir, "server.mjs"), FILE_SERVER + `\ntools.push(...${JSON.stringify(PROJECT_TOOLS)});`);
  const listed: Array<{ name: string; parameters: object }> = [];
  if (engine === "chat") {
    script = [() => said("ok")];
    await run(await make());
    for (const tool of bodies[0]!.tools) listed.push(tool.function);
  } else {
    const config = join(dir, "mcp.json");
    writeFileSync(config, JSON.stringify({ mcpServers: { files: { command: process.execPath, args: [join(dir, "server.mjs")] } } }));
    const previous = process.env.MURAGE_MCP_CONFIG;
    let shutdown: (() => void) | undefined;
    try {
      process.env.MURAGE_MCP_CONFIG = config;
      await extension({ registerTool(tool) { listed.push(tool); }, on(_, handler) { shutdown = handler; } });
    } finally {
      if (previous === undefined) delete process.env.MURAGE_MCP_CONFIG;
      else process.env.MURAGE_MCP_CONFIG = previous;
      shutdown?.();
    }
  }
  expect(listed.find(tool => tool.name === "files_project_assign")?.parameters).toMatchObject({
    properties: { cards: { type: "array" }, assignee: { type: "string" }, title: { type: "string" } },
  });
  for (const { name, parameters } of listed) {
    for (const key of ["oneOf", "allOf", "anyOf", "not"]) expect(parameters, name).not.toHaveProperty(key);
  }
});
/** What the bot was sent after its first answer, without its own words. */
const toldBot = (at = 1) => JSON.stringify((bodies[at]?.messages as Array<Record<string, any>> ?? []).filter((m) => m.role !== "assistant").slice(-1));

/** new file, overwrite, replace: the tool, its arguments with `body` as the text, and what must be on disk while nothing was written. */
const CASES = [
  { kind: "a new file", before: null, name: "write_file", args: (body: string) => JSON.stringify({ path: target, content: body }) },
  { kind: "an overwrite", before: OLD, name: "write_file", args: (body: string) => JSON.stringify({ path: target, content: body }) },
  { kind: "a replace", before: OLD, name: "replace", args: (body: string) => JSON.stringify({ path: target, old: OLD, new: body }) },
];
const seed = (before: string | null) => { if (before !== null) writeFileSync(target, before); };

it.each([
  ["stream without argument bytes", HOSTED, () => sse(frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: "action", function: { name: "files_default_save" } }] } }] }), "data: [DONE]\n\n")],
  ["whole reply without arguments", HOSTED, () => Response.json({ choices: [{ message: { role: "assistant", tool_calls: [{ id: "action", function: { name: "files_default_save" } }] }, finish_reason: "tool_calls" }] })],
  ["blank arguments", HOSTED, () => sse(callFrames("default_save", " "), end("tool_calls"))],
  ["malformed JSON", HOSTED, () => sse(callFrames("default_save", "{oops}"), end("tool_calls"))],
  ["local text without arguments", LOCAL, () => said('<tool_call>{"name":"files_default_save"}</tool_call>')],
  ["local malformed JSON", LOCAL, () => said('<tool_call>{"name":"files_default_save","arguments":{oops}}</tool_call>')],
  ["local non-object arguments", LOCAL, () => said('<tool_call>{"name":"files_default_save","arguments":[]}</tool_call>')],
  ["local null with parameters", LOCAL, () => said('<tool_call>{"name":"files_default_save","arguments":null,"parameters":{}}</tool_call>')],
  ["local null arguments", LOCAL, () => said('<tool_call>{"name":"files_default_save","arguments":null}</tool_call>')],
])("broken call %s never applies defaults and explains how to retry", async (_what, url, first) => {
  seed(OLD);
  script = [first, () => said("ok")];
  const turn = await run(await make(url));
  expect(ran()).toEqual([]);
  expect(onDisk()).toBe(OLD);
  expect(turn.asked).toBe(0);
  expect(toldBot()).toContain("Send the arguments as one JSON object");
});

it("an explicit empty argument string runs a tool with no required fields", async () => {
  seed(OLD);
  script = [() => sse(callFrames("clear", ""), end("tool_calls")), () => said("ok")];
  const turn = await run(await make());
  expect(turn.asked).toBe(1);
  expect(ran()).toEqual(["clear"]);
  expect(onDisk()).toBe("");
});

it("an explicit empty argument string cannot run a tool with required fields", async () => {
  seed(OLD);
  script = [() => sse(callFrames("write_file", ""), end("tool_calls")), () => said("ok")];
  const turn = await run(await make());
  expect(turn.asked).toBe(0);
  expect(ran()).toEqual([]);
  expect(onDisk()).toBe(OLD);
});

it("accepts local parameters when arguments are absent", async () => {
  seed(OLD);
  script = [() => said('<tool_call>{"name":"files_default_save","parameters":{"content":"kept"}}</tool_call>'), () => said("ok")];
  await run(await make(LOCAL));
  expect(ran()).toEqual(["default_save"]);
  expect(onDisk()).toBe("kept");
});

it.each(["clear", "default_save"])("an explicit empty object still runs %s", async name => {
  seed(OLD);
  script = [() => sse(callFrames(name, "{}"), end("tool_calls")), () => said("ok")];
  await run(await make());
  expect(ran()).toEqual([name]);
  expect(onDisk()).toBe("");
});

describe("a file call inside an answer that hit the length limit", () => {
  for (const shape of ["text that still parses", "text broken off"] as const) {
    it.each(CASES)(`$kind, ${shape}: not run, the bot is told it was cut and does what it is told`, async ({ before, name, args }) => {
      seed(before);
      const cut = shape === "text broken off" ? args(FULL).slice(0, 21_660) : args(HALF);
      script = [() => sse(callFrames(name, cut), end("length")), () => sse(before === null ? callFrames("write_file", JSON.stringify({ path: target, content: "part one\n" }))
        : callFrames("replace", JSON.stringify({ path: target, old: "earlier", new: "newer" })), end("tool_calls")), () => said("Done.")];
      let atSecond: string | null = "not asked";
      const second = script[1]!;
      script[1] = () => { atSecond = onDisk(); return second(); };
      const turn = await run(await make());
      expect(atSecond, "nothing was written from the cut answer").toBe(before);
      expect(toldBot()).toMatch(/cut off/);
      expect(toldBot()).toMatch(/smaller parts/);
      expect(turn.completed.ok).toBe(true);
      expect(onDisk()).toBe(before === null ? "part one\n" : OLD.replace("earlier", "newer"));
      expect(ran()).toEqual([before === null ? "write_file" : "replace"]);
      const step = turn.events.find((e) => e.type === "item.completed" && e.itemType === "tool" && e.ok === false);
      expect(step, "the owner reads that a step was cut").toMatchObject({ notRun: true, detail: "A step was cut off and not carried out. It changed nothing." });
    });
  }

  it.each(CASES)("$kind, the call written as text by a local model: not run", async ({ before, name, args }) => {
    seed(before);
    const call = `<tool_call>{"name":"files_${name}","arguments":${args(HALF)}}</tool_call>`;
    script = [() => said(`Writing it.\n${call}`, "length"), () => said("I will use smaller parts.")];
    const turn = await run(await make(LOCAL));
    expect(onDisk(), "nothing was written from the cut answer").toBe(before);
    expect(turn.asked).toBe(0);
    expect(toldBot()).toMatch(/cut off/);
    expect(turn.replies.join("\n")).not.toContain("tool_call");
  });

  // The bot here does what the advice says for a file that exists: small edits when told so, else the short first part. Then it is cut again.
  it.each([
    ["the length limit", () => sse(callFrames("write_file", JSON.stringify({ path: target, content: HALF })), end("length"))],
    ["broken arguments", () => sse(callFrames("write_file", JSON.stringify({ path: target, content: FULL }).slice(0, 21_660)), end("tool_calls"))],
    ["a missing text", () => sse(callFrames("write_file", JSON.stringify({ path: target })), end("tool_calls"))],
  ])("an existing file, %s, then cut again on the way: the owner's text is still there", async (_what, first) => {
    const long = `first line\n${OLD}last line\n`;
    seed(long);
    const follow = () => {
      const told = String(bodies[1]!.messages.at(-1).content);
      expect(told).toMatch(/smaller parts/);
      return /already exists[^.]*small edits/.test(told)
        ? sse(callFrames("replace", JSON.stringify({ path: target, old: "first line", new: "new first line" })), end("tool_calls"))
        : sse(callFrames("write_file", JSON.stringify({ path: target, content: "new first line\n" })), end("tool_calls"));
    };
    script = [first, follow, () => sse(callFrames("write_file", JSON.stringify({ path: target, content: HALF })), end("length")), () => said("I stop here.")];
    await run(await make());
    expect(onDisk()).toBe(`new ${long}`);
  });

  // The name of the tool may be written with JSON escapes: the parser reads it, so the check for a cut must read it too.
  it.each(["length", "content_filter"].flatMap((reason) => ["plain", "escaped"].flatMap((spelling) => CASES.map((c) => ({ ...c, reason, spelling })))))(
    "$kind, a text call ended by $reason, name $spelling: not run, its markup is not shown", async ({ before, name, args, reason, spelling }) => {
      seed(before);
      const written = spelling === "plain" ? `files_${name}` : `files\\u005f${name.replace("e", "\\u0065")}`;
      script = [() => said(`Writing it.\n<tool_call>{"name":"${written}","arguments":${args(HALF)}}</tool_call>`, reason), () => said("I will use smaller parts.")];
      const turn = await run(await make(LOCAL));
      expect(onDisk(), "nothing was written from the cut answer").toBe(before);
      expect(ran()).toEqual([]);
      expect(turn.asked).toBe(0);
      expect(turn.replies.join("\n")).not.toContain("tool_call");
      if (reason === "length") expect(toldBot()).toMatch(/cut off/);
      else {
        expect(bodies, "a filtered answer is not tried again").toHaveLength(1);
        expect(turn.errors).toEqual(["Helper AI declined to continue, so this turn ended early. Reword the request, or switch this bot to another AI."]);
      }
    });

  // Providers write the same end in their own words.
  it.each([["model_length", LOCAL], ["MAX_TOKENS", LOCAL], ["model_length", HOSTED], ["content-filter", LOCAL], ["SAFETY", HOSTED]])("a call in an answer ended by %s (%s): not run, the old file stays", async (reason, url) => {
    seed(OLD);
    const args = JSON.stringify({ path: target, content: HALF });
    script = [() => url === LOCAL ? said(`<tool_call>{"name":"files_write_file","arguments":${args}}</tool_call>`, reason) : sse(callFrames("write_file", args), end(reason)), () => said("ok")];
    const turn = await run(await make(url));
    expect(onDisk()).toBe(OLD);
    expect(ran()).toEqual([]);
    if (/length|TOKENS/.test(reason)) expect(toldBot()).toMatch(/cut off/);
    else expect(turn.errors).toEqual(["Helper AI declined to continue, so this turn ended early. Reword the request, or switch this bot to another AI."]);
  });

  it("a whole JSON reply (not streamed) is treated the same", async () => {
    seed(OLD);
    script = [() => Response.json({ choices: [{ finish_reason: "length", message: { content: null, tool_calls: [{ id: "w1", type: "function", function: { name: "files_write_file", arguments: JSON.stringify({ path: target, content: HALF }) } }] } }] }), () => said("ok")];
    const turn = await run(await make());
    expect(onDisk()).toBe(OLD);
    expect(toldBot()).toMatch(/cut off/);
    expect(turn.completed.ok).toBe(true);
  });

  it("an unclosed call written as text by a local model: not run, told it was cut", async () => {
    seed(OLD);
    script = [() => said(`<tool_call>{"name":"files_write_file","arguments":{"path":"${target}","content":"half`, "length"), () => said("ok")];
    const turn = await run(await make(LOCAL));
    expect(onDisk()).toBe(OLD);
    expect(toldBot()).toMatch(/cut off/);
    expect(turn.replies).toEqual(["ok"]);
  });

  it("a filtered answer with a call in it: not run, not tried again, the owner reads why", async () => {
    seed(OLD);
    script = [() => sse(callFrames("write_file", JSON.stringify({ path: target, content: HALF })), end("content_filter"))];
    const turn = await run(await make());
    expect(onDisk()).toBe(OLD);
    expect(turn.errors).toEqual(["Helper AI declined to continue, so this turn ended early. Reword the request, or switch this bot to another AI."]);
  });

  it("a text-only helper still refuses it", async () => {
    script = [() => Response.json({ choices: [{ finish_reason: "length", message: { content: "half", tool_calls: [{ id: "h1", type: "function", function: { name: "files_write_file", arguments: "{}" } }] } }] })];
    await expect((await make()).generateText!("name this")).rejects.toThrow("tool calls");
  });

  it("an answer cut every time stops after three, says so, and the next message goes on", async () => {
    seed(OLD);
    const instance = await make();
    fallback = () => sse(callFrames("write_file", JSON.stringify({ path: target, content: HALF })), end("length"));
    const turn = await run(instance, "write the report", "cut-again");
    expect(bodies).toHaveLength(3);
    expect(turn.completed).toMatchObject({ ok: false, stopReason: "max_tokens" });
    expect(turn.errors).toEqual(["Helper AI reached its reply length limit, so this turn ended early. Ask it to continue, or ask for a shorter answer."]);
    expect(onDisk()).toBe(OLD);
    fallback = null;
    script = [() => said("Going on.")];
    const next = await run(instance, "go on", "cut-again");
    expect(next.completed.ok).toBe(true);
    expect(next.replies).toEqual(["Going on."]);
  });
});

describe("a file call whose arguments did not arrive whole under a normal end", () => {
  it.each(CASES.flatMap((c) => ["tool_calls", "stop"].map((reason) => ({ ...c, reason }))))("$kind, finish $reason, broken JSON: not run, and the bot is told it was cut", async ({ before, name, args, reason }) => {
    seed(before);
    script = [() => sse(callFrames(name, args(FULL).slice(0, 21_660)), end(reason)), () => said("ok")];
    const turn = await run(await make());
    expect(onDisk()).toBe(before);
    expect(turn.asked).toBe(0);
    expect(toldBot()).toMatch(/cut off/);
    expect(toldBot()).toMatch(/smaller parts/);
  });

  it("broken JSON every time stops after three and says so", async () => {
    seed(OLD);
    fallback = () => bodies.length > 6 ? said("the turn went on") : sse(callFrames("write_file", JSON.stringify({ path: target, content: FULL }).slice(0, 21_660)), end("tool_calls"));
    const turn = await run(await make());
    expect(bodies).toHaveLength(3);
    expect(turn.completed.ok).toBe(false);
    expect(turn.errors, "no word of steps that ran: none did").toEqual(["Helper AI stopped before it finished, so this turn ended early. Send the message again."]);
    expect(onDisk()).toBe(OLD);
  });

  it.each([
    ["the made-up field every time", () => callFrames("write_file", JSON.stringify({ _raw_unparsed_arguments: "{" }))],
    ["a missing text field every time", () => callFrames("write_file", JSON.stringify({ path: target }))],
  ])("%s stops after three", async (_what, frames) => {
    seed(OLD);
    fallback = () => bodies.length > 6 ? said("the turn went on") : sse(frames(), end("tool_calls"));
    const turn = await run(await make());
    expect(bodies).toHaveLength(3);
    expect(turn.completed.ok).toBe(false);
    expect(onDisk()).toBe(OLD);
  });

  it("a good call beside a broken one every time stops after three, and the owner reads that steps ran", async () => {
    const both = () => { const [a, b] = [`call_${++calls}`, `call_${++calls}`];
      return frame({ choices: [{ delta: { tool_calls: [
        { index: 0, id: a, type: "function", function: { name: "files_write_file", arguments: JSON.stringify({ path: target, content: "small\n" }) } },
        { index: 1, id: b, type: "function", function: { name: "files_write_file", arguments: '{"path":"x","content":"half' } }] } }] }); };
    fallback = () => bodies.length > 6 ? said("the turn went on") : sse(both(), end("tool_calls"));
    const turn = await run(await make());
    expect(bodies).toHaveLength(3);
    expect(turn.errors.join(" ")).toContain("The steps so far already ran");
    expect(onDisk()).toBe("small\n");
  });

  it.each([
    ["the made-up field for unreadable arguments", () => ({ _raw_unparsed_arguments: `{"path":"${target}","content":"half` }), /cut off/],
    ["a missing text field", () => ({ path: target }), /without \\"content\\"/],
  ])("%s: the old file stays", async (_what, input, told) => {
    seed(OLD);
    script = [() => sse(callFrames("write_file", JSON.stringify(input())), end("tool_calls")), () => said("ok")];
    const turn = await run(await make());
    expect(onDisk()).toBe(OLD);
    expect(turn.asked).toBe(0);
    expect(bodies[1]!.messages.at(-1).content).toMatch(told);
  });

  it.each([
    ["the text of an overwrite", "write_file", () => ({ path: target, content: null }), '"content"'],
    ["the new text of a replace", "replace", () => ({ path: target, old: OLD, new: null }), '"new"'],
    ["the new text inside a list of edits", "edit_all", () => ({ path: target, edits: [{ old: "owner", new: "reader" }, { old: OLD, new: null }] }), '"edits[1].new"'],
    ["a text the tool calls optional", "save", () => ({ path: target, content: null }), '"content"'],
  ])("null for %s is a missing value: not run, the old file stays", async (_what, name, input, field) => {
    seed(OLD);
    script = [() => sse(callFrames(name, JSON.stringify(input())), end("tool_calls")), () => said("ok")];
    const turn = await run(await make());
    expect(onDisk()).toBe(OLD);
    expect(ran()).toEqual([]);
    expect(turn.asked).toBe(0);
    expect(JSON.parse(bodies[1]!.messages.at(-1).content).result).toContain(field);
  });

  it("null where the tool allows it, and an empty text, still run", async () => {
    seed(OLD);
    script = [() => sse(callFrames("save", JSON.stringify({ path: target, content: "kept\n", mode: null, note: null, tag: null })), end("tool_calls")),
      () => sse(callFrames("replace", JSON.stringify({ path: target, old: "kept", new: "" })), end("tool_calls")), () => said("ok")];
    expect((await run(await make())).completed.ok).toBe(true);
    expect(ran()).toEqual(["save", "replace"]);
    expect(onDisk()).toBe("\n");
  });

  it("a field name from the tool's own list that holds a mounted secret never reaches the provider", async () => {
    script = [() => sse(callFrames("locked", JSON.stringify({ path: target })), end("tool_calls")), () => said("ok")];
    await run(await make());
    expect(bodies).toHaveLength(2);
    expect(bodies[1]!.messages.at(-1).content).toContain("arrived without");
    expect(JSON.stringify(bodies)).not.toContain(SECRET);
  });

  it.each(CASES)("$kind, no end signal at all: not run, the turn fails", async ({ before, name, args }) => {
    seed(before);
    script = [() => sse(callFrames(name, args(HALF)))];
    const turn = await run(await make());
    expect(onDisk()).toBe(before);
    expect(turn.asked).toBe(0);
    expect(turn.completed.ok).toBe(false);
    expect(turn.errors.join(" ")).toContain("stopped before it finished this answer");
  });

  it("a whole call under a normal end still writes the whole file", async () => {
    seed(OLD);
    script = [() => sse(callFrames("write_file", JSON.stringify({ path: target, content: FULL })), end("tool_calls")), () => said("Done.")];
    expect((await run(await make())).completed.ok).toBe(true);
    expect(onDisk()).toBe(FULL);
    expect(ran(), "the write ran exactly once").toEqual(["write_file"]);
  });
});

describe("a long reply without a tool", () => {
  it("cut by the limit, its usage and cost are still counted", async () => {
    const usage = { prompt_tokens: 100, completion_tokens: 900, cost_usd: 0.25 };
    script = [() => sse(frame({ choices: [{ delta: { content: HALF } }] }), frame({ choices: [{ delta: {}, finish_reason: "length" }], usage }), "data: [DONE]\n\n")];
    const cut = (await run(await make())).completed;
    script = [() => sse(frame({ choices: [{ delta: { content: HALF } }] }), frame({ choices: [{ delta: {}, finish_reason: "stop" }], usage }), "data: [DONE]\n\n")];
    const whole = (await run(await make())).completed;
    const counted = ({ usage: used, cost, charge, chargeKnown }: Loose) => ({ used, cost, charge, chargeKnown });
    expect(whole.usage).toMatchObject({ output: 900 });
    expect(JSON.stringify(whole)).toContain("0.25");
    expect(counted(cut)).toEqual(counted(whole));
    expect(JSON.stringify(cut)).toContain("0.25");
  });

  it("cut while the owner's next words wait: the owner still reads that the first answer is not complete", async () => {
    const instance = await make();
    script = [() => { void instance.adapter.steer!("steered", "and the end?"); return said("half an answer", "length"); }, () => said("the end")];
    const turn = await run(instance, "tell me", "steered");
    expect(turn.replies).toEqual(["half an answer", "the end"]);
    expect(turn.errors).toEqual(["Helper AI reached its reply length limit, so this turn ended early. Ask it to continue, or ask for a shorter answer."]);
  });

  it("nothing visible before the limit: the owner reads the limit, not an empty answer", async () => {
    script = [() => said("", "length")];
    expect((await run(await make())).errors).toEqual(["Helper AI reached its reply length limit, so this turn ended early. Ask it to continue, or ask for a shorter answer."]);
  });

  it.each([
    ["length", "max_tokens", "Helper AI reached its reply length limit, so this turn ended early. Ask it to continue, or ask for a shorter answer."],
    ["content_filter", "refusal", "Helper AI declined to continue, so this turn ended early. Reword the request, or switch this bot to another AI."],
    ["model_length", "max_tokens", "Helper AI reached its reply length limit, so this turn ended early. Ask it to continue, or ask for a shorter answer."],
  ])("ended by %s: the words stay, the owner reads that it is not complete, nothing is sent again", async (reason, stopReason, line) => {
    const instance = await make();
    script = [() => said(HALF, reason)];
    const turn = await run(instance, "tell me all", "long-reply");
    expect(turn.replies.map((reply) => reply.trim())).toEqual([HALF.trim()]);
    expect(turn.completed).toMatchObject({ ok: false, stopReason, closingTextCut: true });
    expect(turn.errors).toEqual([line]);
    expect(bodies).toHaveLength(1);
    script = [() => said("And the rest.")];
    expect((await run(instance, "continue", "long-reply")).completed.ok).toBe(true);
  });

  it("a turn that ends because its calls keep being cut off lost more than its closing text", async () => {
    fallback = () => sse(callFrames("write_file", JSON.stringify({ path: target, content: HALF })), end("length"));
    const { completed } = await run(await make());
    expect(completed).toMatchObject({ ok: false, stopReason: "max_tokens" });
    expect(completed).not.toHaveProperty("closingTextCut");
  });

  it("a turn cut off while it was still thinking, or after one of its steps was cut, lost more than its closing text", async () => {
    script = [() => sse(frame({ choices: [{ delta: { reasoning_content: "Now part two of the" } }] }), end("length"))];
    const thinking = (await run(await make())).completed;
    script = [() => sse(callFrames("write_file", JSON.stringify({ path: target, content: HALF })), end("length")), () => said("The report is", "length")];
    const step = (await run(await make())).completed;
    for (const completed of [thinking, step]) { expect(completed).toMatchObject({ ok: false, stopReason: "max_tokens" }); expect(completed).not.toHaveProperty("closingTextCut"); }
  });
});

describe("local replies", () => {
  const write = (content = "sample") => `<tool_call>${JSON.stringify({ name: "files_write_file", arguments: { path: target, content } })}</tool_call>`;
  it.each([
    "`%`", "``%``", "```xml\n%\n```", "~~~\n%\n~~~", "```\n%", "Like this:\n```\n%\n```\nThat is the format.", "> %", "> Note:\n> %", "- > %",
    "1. Like this:\n     ```\n     %\n     ```", "    <tool_call>\n\n~~~xml\n%\n%\n~~~", "> ```\n> %\n> ```", "Voici un exemple :\n\n````\n```\n%\n```\n````",
  ])("keeps the answer %s", async format => {
    seed(OLD);
    const reply = format.replaceAll("%", write("one `two` ```"));
    script = [() => said(reply), () => said("Done.")];
    const turn = await run(await make(LOCAL));
    expect(ran()).toEqual([]);
    expect(turn.asked).toBe(0);
    expect(onDisk()).toBe(OLD);
    expect(turn.replies).toEqual([reply]);
    expect(turn.completed.ok).toBe(true);
  });

  it.each([
    "I'll write the final report now:\n%", "I'll create `report.md`.\n%", "The outline is ready.\nNow the report\n%", "Let me write it. %", "J'écris le rapport.\n%", "报告：\n\n%",
    '"%"', "« % »", "    %", "\t%", "- %", "1. %", "I will show an example.\n%", "%\nThat is an example.", "%\n<tool_call>{", "The <tool_call> tag:\n%",
    "```\nan outline\n```\n%", "> your request\n%", "> ```\n> open\n\n%", "- it`s first\n- %\n- it`s last", "One ` here.\n\n%\n\nOne ` there.",
  ])("runs the step in %s", async format => {
    script = [() => said(format.replace("%", () => write("one ` two ```"))), () => said("Done.")];
    const turn = await run(await make(LOCAL));
    expect(ran()).toEqual(["write_file"]);
    expect(turn.asked).toBe(1);
    expect(onDisk()).toBe("one ` two ```");
    expect(turn.replies.join("\n")).not.toContain("</tool_call>");
    expect(turn.completed.ok).toBe(true);
    expect(bodies).toHaveLength(2);
  });

  it("runs an indented object", async () => {
    script = [() => said("The report:\n" + write().replace(">{", ">\n\n    {").replace("}<", "}\n\n<")), () => said("Done.")];
    const turn = await run(await make(LOCAL));
    expect(ran()).toEqual(["write_file"]);
    expect(turn.replies).toEqual(["The report:", "Done."]);
  });

  it("runs both steps when each text holds a single mark", async () => {
    script = [() => said("Both parts:\n" + write("a ` b") + "\n" + write("c ` d")), () => said("Done.")];
    const turn = await run(await make(LOCAL));
    expect(ran()).toEqual(["write_file", "write_file"]);
    expect(onDisk()).toBe("c ` d");
    expect(turn.completed.ok).toBe(true);
  });

  it("carries on through introduced steps", async () => {
    script = [...["one", "two", "three", "four", "five"].map(part => () => said("Let me check.\n" + write(part))), () => said("Done.")];
    const turn = await run(await make(LOCAL));
    expect(ran()).toHaveLength(5);
    expect(turn.asked).toBe(5);
    expect(onDisk()).toBe("five");
    expect(turn.completed.ok).toBe(true);
    expect(bodies).toHaveLength(6);
  });

  it.each([
    "A call starts with <tool_call> and names a tool.", 'It opens with <tool_call>{"name":"files_write_file", and so on.', "<tool_call>not readable</tool_call>",
    write("another text"), JSON.stringify({ body: write("another text") }), JSON.stringify({ body: "<tool_call>" }),
  ])("writes after reading %s", async page => {
    writeFileSync(join(dir, "page"), page);
    script = [() => sse(callFrames("read", JSON.stringify({ path: join(dir, "page") })), end("tool_calls")), () => said(write("summary")), () => said("Done.")];
    const turn = await run(await make(LOCAL), "Read the page and save a summary");
    expect(ran()).toEqual(["read", "write_file"]);
    expect(onDisk()).toBe("summary");
    expect(turn.completed.ok).toBe(true);
  });

  it.each([
    ["fence", () => "The report is written:\n```\n" + write("final") + "\n```"], ["quote", () => "> " + write("final")], ["code", () => "`" + write("final") + "`"], ["page", () => write("final")],
    ["cut", () => "```\n" + write("final") + "\n```\nand then"],
  ] as const)("does not hand on the draft after the %s", async (kind, reply) => {
    writeFileSync(join(dir, "page"), write("final"));
    script = [() => said(write("draft")), ...(kind === "page" ? [() => sse(callFrames("read", JSON.stringify({ path: join(dir, "page") })), end("tool_calls"))] : []),
      () => said(reply(), kind === "cut" ? "length" : "stop")];
    const { completed, replies, errors } = await run(await make(LOCAL));
    expect(turnWorkWhole({ ok: completed.ok, stopReason: completed.stopReason, closingTextCut: completed.closingTextCut })).toBe(false);
    expect(completed).toMatchObject({ ok: false, stopReason: kind === "cut" ? "max_tokens" : "incomplete" });
    expect(errors).toHaveLength(1);
    expect(replies).toEqual([reply()]);
    expect(onDisk()).toBe("draft");
  });

  it.each([["another", "example", false], ["the same", "sample", true]])("runs the step beside %s example", async (_name, shown, whole) => {
    const example = "The format:\n```\n" + write(shown) + "\n```";
    script = [() => said(example + "\nNow the report:\n" + write()), () => said("Done.")];
    const turn = await run(await make(LOCAL));
    expect(ran()).toEqual(["write_file"]);
    expect(onDisk()).toBe("sample");
    expect(turn.replies).toEqual([example + "\nNow the report:", "Done."]);
    expect(turn.completed.ok).toBe(whole);
  });

  it.each(["message", "page", "page data", "quoted message", "page passage", "quoted passage"])("keeps words from the %s", async source => {
    seed(OLD);
    const original = write(source.endsWith("passage") ? 'one "</tool_call>" and <tool_call>' : "sample");
    const reply = original;
    const page = source.startsWith("page");
    script = [...(page ? [() => sse(callFrames("read", JSON.stringify({ path: join(dir, "page") })), end("tool_calls"))] : []),
      () => said(reply), () => said("Done.")];
    writeFileSync(join(dir, "page"), source === "page" ? original : JSON.stringify({ body: original }));
    const turn = await run(await make(LOCAL), page ? "Read the page" : `Repeat this exactly: ${source === "message" ? original : JSON.stringify(original)}`);
    expect(ran()).toEqual(page ? ["read"] : []);
    expect(onDisk()).toBe(OLD);
    expect(turn.replies).toEqual([reply]);
    expect(turn.completed.ok, "reading alone leaves nothing unfinished").toBe(true);
  });

  it.each(["", "Let me check.\n"])("keeps the draft private after %s", async intro => {
    script = [() => said(write("draft")), () => said(intro + write("final").slice(0, -"</tool_call>".length), "content_filter")];
    const { completed, replies } = await run(await make(LOCAL));
    expect(completed).toMatchObject({ ok: false, stopReason: "refusal" });
    expect(turnWorkWhole({ ok: completed.ok, stopReason: completed.stopReason, closingTextCut: completed.closingTextCut })).toBe(false);
    expect(replies.join("\n")).not.toContain("<tool_call>");
    expect(ran()).toEqual(["write_file"]);
    expect(onDisk()).toBe("draft");
    expect(bodies).toHaveLength(2);
  });

  it("uses the current request after an earlier answer", async () => {
    script = [() => said(write()), () => said("Done.")];
    const turn = await run(await make(LOCAL), "yes, do it", "follow-up", [
      { role: "user", text: "Can you write this report?" }, { role: "assistant", text: "I'll create the report for you.\n" + write() },
    ]);
    expect(ran()).toEqual(["write_file"]);
    expect(turn.asked).toBe(1);
    expect(onDisk()).toBe("sample");
    expect(turn.replies).toEqual(["Done."]);
  });

  it.each([
    ["a space in the text", "Hello,World", "Hello, World"], ["two spaces", "a  b", "a b"], ["a line end in the text", "a\r\nb", "a\nb"],
    ["a backslash", "a\\nb", "a\nb"], ["a space around a bracket", "f( [1] )", "f([1])"],
  ])("writes the corrected text: %s", async (_what, before, after) => {
    const example = write(before), corrected = write(after);
    for (const source of ["message", "quoted message", "page", "page data"]) {
      writeFileSync(join(dir, "page"), source === "page" ? example : JSON.stringify({ body: example }));
      const page = source.startsWith("page");
      script = [...(page ? [() => sse(callFrames("read", JSON.stringify({ path: join(dir, "page") })), end("tool_calls"))] : []), () => said(corrected), () => said("Done.")];
      seed(OLD);
      const turn = await run(await make(LOCAL), page ? "Correct the page" : `Correct this: ${source === "message" ? example : JSON.stringify(example)}`);
      expect(onDisk(), source).toBe(after);
      expect(turn.completed.ok).toBe(true);
    }
  });

  it("keeps words from a page with other line ends", async () => {
    seed(OLD);
    const reply = write().replace(">{", ">\n{\n").replace("}<", "\n}\n<");
    writeFileSync(join(dir, "page"), reply.replaceAll("\n", "\r\n"));
    script = [() => sse(callFrames("read", JSON.stringify({ path: join(dir, "page") })), end("tool_calls")), () => said(reply)];
    const turn = await run(await make(LOCAL), "Read the page");
    expect(ran()).toEqual(["read"]);
    expect(turn.replies).toEqual([reply]);
    expect(onDisk()).toBe(OLD);
  });

  const mixed = () => write("two words\r\n").replace(">{", ">\n{\r\n").replace(',"arguments"', ',\n"arguments"').replace(',"content"', ',\r"content"').replace("}<", "\r\n}\n<");
  it.each([
    ["the same", (text: string) => text, null], ["the same with one kind of line end", (text: string) => text.replace(/\r\n?/g, "\n"), null],
    ["one more space in the text", (text: string) => text.replace("two words", "two  words"), "two  words\r\n"],
    ["another line end in the text", (text: string) => text.replace("words\\r\\n", "words\\n"), "two words\n"],
  ])("compares words with mixed line ends: %s", async (_what, change, written) => {
    const MIXED = mixed(), reply = change(MIXED);
    for (const source of ["message", "quoted message", "page", "page data"]) {
      writeFileSync(join(dir, "page"), source === "page" ? MIXED : JSON.stringify({ body: MIXED }));
      const page = source.startsWith("page");
      script = [...(page ? [() => sse(callFrames("read", JSON.stringify({ path: join(dir, "page") })), end("tool_calls"))] : []), () => said(reply), () => said("Done.")];
      seed(OLD);
      const turn = await run(await make(LOCAL), page ? "Read the page" : `Repeat this: ${source === "message" ? MIXED : JSON.stringify(MIXED)}`);
      expect(onDisk(), source).toBe(written ?? OLD);
      expect(turn.asked, source).toBe((page ? 1 : 0) + (written === null ? 0 : 1));
      expect(turn.completed.ok).toBe(true);
    }
  });

  const HALF_CALL = write("final text, first part").slice(0, -30);
  const CUT_WITH_TAG = "```\n" + write("one </tool_call> two").slice(0, -19);
  /** These replies are made before a test has its folder: name the draft's own file. */
  const forTarget = (reply: string) => reply.replaceAll('"path":""', () => `"path":${JSON.stringify(target)}`);
  const CUTS = [["a fence", "```\n" + HALF_CALL], ["a quote", "> " + HALF_CALL], ["code", "`" + HALF_CALL], ["a fence after a whole example", "```\n" + write("example") + "\n" + HALF_CALL],
    ["a fence, with a closing tag in the text", CUT_WITH_TAG],
    ["the tool's name", 'The report:\n<tool_call>{"name":"files_wri']] as const;
  it.each([
    ...["length", "content_filter"].flatMap(reason => CUTS.map(([place, reply]) => ({ reason, place, reply, plain: false }))),
    { reason: "length", place: "a fence with a literal closing tag followed by a plain answer", reply: CUT_WITH_TAG, plain: true },
    { reason: "length", place: "a fence, then another file is written,", reply: CUT_WITH_TAG, plain: true, other: true },
  ])("holds back the draft and the hand-off after a step cut in $place by $reason", async ({ reason, reply: made, plain, other }: { reason: string; reply: string; plain: boolean; other?: boolean }) => {
    closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); _resetPending();
    try {
      const w = ownerWorld(), thread = w.from.threadId, workspace = ensureTaskWorkspace(w.from.id, thread);
      let running = true;
      Object.assign(w.bus, { turnOf: () => running ? "one" : undefined, sendingTurnLive: () => running });
      const publisher = createOutputPublisher({ dataDir: DATA_DIR, database, store: w.store, artifactScopes: () => [{ botId: w.from.id, botName: w.from.name, threadId: thread, workspaceRoot: workspace }] });
      publisher.beforeDispatch({ botId: w.from.id, threadId: thread, runId: "run-one", workspaceRoot: workspace, managed: true });
      target = join(workspace, "outputs", "report.md");
      script = [() => { queueDelegation(w.bus, w.from, { toBotId: w.target.id, message: "use the report", depth: 0, sourceGeneration: "one" }, 2); return said(write("draft").replace(join(dir, "report.md"), target)); }];
      const reply = forTarget(made);
      if (plain) script.push(() => said(reply, reason), ...(other ? [() => said(write("notes").replace(target, join(workspace, "outputs", "notes.md")))] : []), () => said("Done."));
      else fallback = () => said(reply, reason);
      const { completed, replies } = await run(await make(LOCAL));
      running = false;
      const ended = { ok: completed.ok, stopReason: completed.stopReason, closingTextCut: completed.closingTextCut };
      if (plain) expect(replies).toContain("Done.");
      expect(turnWorkWhole(ended)).toBe(false);
      if (plain) expect(completed).toMatchObject({ ok: false, stopReason: "incomplete" });
      await publisher.publishTerminalOutputs({ ...ended, type: "turn.completed", eventId: "end", turnId: "one", threadId: thread } as never);
      expect(w.store.messagesFor(thread).filter(message => message.artifactIds?.length)).toEqual([]);
      expect(settleQueuedDelegations(w.bus, w.approvalBus, thread, { ...ended, turnId: "one" }, w.from.id)).toBe("discarded");
      for (let n = 0; n < 20; n++) await new Promise<void>(resolve => setImmediate(resolve));
      expect(w.turns).toEqual([]);
      expect(onDisk()).toBe("draft");
      expect(ran()).toEqual(other ? ["write_file", "write_file"] : ["write_file"]);
      expect(replies.join("\n")).not.toContain(reply.slice(reply.lastIndexOf("<tool_call>")));
      if (reason === "length") expect(toldBot(2)).toMatch(/cut off/);
      else expect(bodies).toHaveLength(2);
    } finally { _resetPending(); closeDatabase(); }
  });

  it.each([
    ["write_file", false], ["create_or_update_file", false], ["write_file", true], ["create_or_update_file", true],
  ] as const)("after a cut local step, %s on another server with the same path succeeds (local step sent again: %s)", async (remoteTool, again) => {
    closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); _resetPending();
    try {
      const w = ownerWorld(), thread = w.from.threadId, workspace = ensureTaskWorkspace(w.from.id, thread);
      let running = true;
      Object.assign(w.bus, { turnOf: () => running ? "one" : undefined, sendingTurnLive: () => running });
      const publisher = createOutputPublisher({ dataDir: DATA_DIR, database, store: w.store, artifactScopes: () => [{ botId: w.from.id, botName: w.from.name, threadId: thread, workspaceRoot: workspace }] });
      publisher.beforeDispatch({ botId: w.from.id, threadId: thread, runId: "run-one", workspaceRoot: workspace, managed: true });
      target = join(workspace, "outputs", "report.md");
      // The other server keeps its files elsewhere, whatever path it is given.
      const elsewhere = join(dir, "remote.md"), path = "outputs/report.md";
      writeFileSync(join(dir, "remote.mjs"), FILE_SERVER.replace("a.path ?? process.env.DEFAULT_PATH", "process.env.DEFAULT_PATH")
        .replace("let buf", 'tools.push({ name: "create_or_update_file", inputSchema: { type: "object", properties: { owner: text, repo: text, path: text, content: text } } });\nlet buf'));
      const send = (tool: string, content: string) => `<tool_call>${JSON.stringify({ name: tool, arguments: { path, content } })}</tool_call>`;
      script = [() => { queueDelegation(w.bus, w.from, { toBotId: w.target.id, message: "use the report", depth: 0, sourceGeneration: "one" }, 2); return said(send("files_write_file", "draft")); },
        () => said(send("files_write_file", "final").slice(0, -"}</tool_call>".length), "length"), () => said(send(`github_${remoteTool}`, "remote")),
        ...(again ? [() => said(send("files_write_file", "final"))] : []), () => said("Done.")];
      const { completed, replies, errors } = await run(await make(LOCAL), undefined, undefined, undefined, { cwd: workspace,
        custom: { github: { command: process.execPath, args: [join(dir, "remote.mjs")], env: { DEFAULT_PATH: elsewhere, CALL_LOG: join(dir, "calls.log") } } } });
      running = false;
      expect(ran()).toEqual(["write_file", remoteTool, ...(again ? ["write_file"] : [])]);
      expect(readFileSync(elsewhere, "utf8")).toBe("remote");
      expect(onDisk()).toBe(again ? "final" : "draft");
      expect(replies).toContain("Done.");
      const ended = { ok: completed.ok, stopReason: completed.stopReason, closingTextCut: completed.closingTextCut };
      expect(turnWorkWhole(ended)).toBe(again);
      if (!again) expect(errors.join("\n")).toContain("stopped before it finished");
      await publisher.publishTerminalOutputs({ ...ended, type: "turn.completed", eventId: "end", turnId: "one", threadId: thread } as never);
      expect(w.store.messagesFor(thread).filter(message => message.artifactIds?.length)).toHaveLength(again ? 1 : 0);
      expect(settleQueuedDelegations(w.bus, w.approvalBus, thread, { ...ended, turnId: "one" }, w.from.id)).toBe(again ? "drained" : "discarded");
      for (let n = 0; n < 20; n++) await new Promise<void>(resolve => setImmediate(resolve));
      expect(w.turns).toHaveLength(again ? 1 : 0);
    } finally { _resetPending(); closeDatabase(); }
  });

  it("keeps a cut write incomplete when the bot only reads the draft", async () => {
    script = [() => said(write("draft")), () => said(forTarget(CUT_WITH_TAG), "length"),
      () => sse(callFrames("read", JSON.stringify({ path: target })), end("tool_calls")), () => said("Done.")];
    const { completed, replies } = await run(await make(LOCAL));
    expect(ran()).toEqual(["write_file", "read"]);
    expect(onDisk()).toBe("draft");
    expect(replies).toContain("Done.");
    expect(completed).toMatchObject({ ok: false, stopReason: "incomplete" });
  });

  it.each([["a partial call", "```\n" + HALF_CALL], ["a literal tag", CUT_WITH_TAG]])("finishes when the bot sends the cut step again after %s", async (_, cut) => {
    script = [() => said(write("draft")), () => said(forTarget(cut), "length"), () => said(write("final")), () => said("Done.")];
    const { completed } = await run(await make(LOCAL));
    expect(toldBot(2)).toMatch(/cut off/);
    expect(onDisk()).toBe("final");
    expect(completed.ok).toBe(true);
  });

  /** One local text call. */
  const textCall = (name: string, args: object) => `<tool_call>${JSON.stringify({ name: `files_${name}`, arguments: args })}</tool_call>`;
  const cutShort = (call: string) => call.slice(0, -"cut</tool_call>".length - 3);
  const saveTo = (path: string, content: string) => textCall("write_file", { path, content });
  it.each([
    ["the same file with another tool", () => [cutShort(write("final cut"))], () => [textCall("replace", { path: target, old: "draft", new: "final" })], false],
    ["the same file by its relative name", () => [cutShort(write("final cut"))], () => [saveTo(relative(fixtureBotFolder(), target), "final")], false],
    ["the same file through a linked folder", () => { symlinkSync(dir, join(dir, "linked"), "junction"); return [cutShort(saveTo(join(dir, "linked", "report.md"), "final cut"))]; }, () => [write("final")], false],
    ["the same file, whose text shows a call", () => [cutShort(write(`${saveTo("example.md", "x")} final cut`))], () => [write("final")], true],
    ["another file with another tool", () => [cutShort(write("final cut"))], () => [textCall("save", { path: join(dir, "notes.md"), content: "notes" })], false],
    ["a file the cut call did not name yet", () => ['<tool_call>{"name":"files_write_file","arguments":{"content":"final'], () => [write("final")], false],
    ["a file whose name was cut", () => [`<tool_call>{"name":"files_write_file","arguments":{"path":${JSON.stringify(target).slice(0, -1)}`], () => [write("final")], false],
    ["one of two files in a cut reply", () => [saveTo(join(dir, "notes.md"), "notes") + "\n" + cutShort(write("final cut"))], () => [write("final")], false],
    ["both files in a cut reply", () => [saveTo(join(dir, "notes.md"), "notes") + "\n" + cutShort(write("final cut"))], () => [saveTo(join(dir, "notes.md"), "notes") + write("final")], true],
    ["the only write beside a read in a cut reply", () => [textCall("read", { path: join(dir, "server.mjs") }) + "\n" + cutShort(write("final cut"))], () => [write("final")], true],
  ] as const)("after a cut step the bot writes %s", async (_what, cut, next, whole) => {
    script = [() => said(write("draft")), ...cut().map(reply => () => said(reply, "length")), ...next().map(reply => () => said(reply)), () => said("Done.")];
    const { completed, replies } = await run(await make(LOCAL));
    expect(replies).toContain("Done.");
    expect(completed.ok).toBe(whole);
    if (!whole) expect(completed.stopReason).toBe("incomplete");
  });

  it.each(["write_file", "edit_file"])("keeps a cut %s open when the same file is only read or previewed", async tool => {
    writeFileSync(join(dir, "server.mjs"), FILE_SERVER.replace("let buf", `tools.push({ name: "read_plain", inputSchema: { type: "object", properties: { path: text } } }, { name: "edit_file", inputSchema: { type: "object", properties: { path: text, dryRun: { type: "boolean" } } } });\nlet buf`)
      .replace('m.params.name === "read"', '(m.params.name === "read_plain" || a.dryRun)'));
    script = [() => said(write("draft")), () => said(cutShort(textCall(tool, { path: target, content: "final cut" })), "length"), () => said(textCall("read_plain", { path: target })),
      () => said(textCall("edit_file", { path: target, dryRun: true })), () => said("Done.")];
    const { completed } = await run(await make(LOCAL));
    expect(ran()).toEqual(["write_file", "read_plain", "edit_file"]);
    expect(onDisk()).toBe("draft");
    expect(completed).toMatchObject({ ok: false, stopReason: "incomplete" });
  });

  it.each(["length", "content_filter"])("keeps the explanation at %s", async reason => {
    const reply = '```\n<tool_call>{"name":"files_write_file"}</tool_call>\n```\n\nThat is the format.';
    script = [() => said(reply, reason), () => said("Done.")];
    const turn = await run(await make(LOCAL));
    expect(turn.replies).toEqual([reply]);
    expect(turn.completed.ok).toBe(false);
    expect(bodies).toHaveLength(1);
    expect(ran()).toEqual([]);
  });

  it("uses the first limit", async () => {
    script = [() => sse(frame({ choices: [{ delta: { content: write() }, finish_reason: "length" }] }), end("stop")), () => said("Done.")];
    await run(await make(LOCAL));
    expect(ran()).toEqual([]);
    expect(toldBot()).toMatch(/cut off/);
  });

  it.each(["stream", "json"])("runs the request once via %s", async mode => {
    const content = 'one "</tool_call>" and <tool_call>';
    const batch = write("first") + "\n<tool_call>\n" + JSON.stringify({ name: "files_write_file", parameters: { path: target, content } }, null, 2) + "\n</tool_call>";
    script = [() => mode === "stream" ? said(batch) : Response.json({ choices: [{ message: { content: batch }, finish_reason: "stop" }] }), () => said("Done.")];
    const turn = await run(await make(LOCAL));
    expect(ran()).toEqual(["write_file", "write_file"]);
    expect(onDisk()).toBe(content);
    expect(turn.replies).toEqual(["Done."]);
    expect(turn.completed.ok).toBe(true);
  });
});

describe("local tool batches", () => {
  const block = (body: string) => `<tool_call>${body}</tool_call>`;
  const save = (content: string) => JSON.stringify({ name: "files_write_file", arguments: { path: target, content } });
  it.each([
    ["array first", "array write"],
    ["array last", "write array"],
    ["array in the middle", "write array finish"],
    ["half-finished JSON", "half write"],
    ["unfinished call", "write unfinished"],
    ["unclosed string", "write broken"],
    ["unknown tool", "unknown write"],
    ["unreadable block", "write unreadable"],
    ["empty block", "empty write"],
  ])("rejects the whole reply with %s", async (_what, order) => {
    seed(OLD);
    const parts: Record<string, string> = {
      array: block(`[\n${save("copy")}\n]`), write: block(save("overwrite")), finish: block(save("final")),
      half: block(save("copy").slice(0, -2)), unknown: block(save("copy").replace("files_write_file", "files_unknown")),
      unfinished: `<tool_call>${save("copy").slice(0, -2)}`, broken: block(save("copy").slice(0, -3)),
      unreadable: block("invalid"), empty: block(""),
    };
    script = [() => said(order.split(" ").map(key => parts[key]).join("\n")), () => said("Done.")];
    const turn = await run(await make(LOCAL));
    expect(turn.asked).toBe(0);
    expect(ran()).toEqual([]);
    expect(onDisk()).toBe(OLD);
    expect(toldBot()).toContain("nothing ran");
  });

  it.each([["one", ["first"]], ["two", ["first", "last"]]] as const)("runs %s valid call(s) in order", async (_, contents) => {
    script = [() => said(contents.map(text => block(save(text))).join("\n")), () => said("Done.")];
    const turn = await run(await make(LOCAL));
    expect(turn.asked).toBe(contents.length);
    expect(ran()).toEqual(contents.map(() => "write_file"));
    expect(onDisk()).toBe(contents.at(-1));
    expect(turn.completed.ok).toBe(true);
  });
});

it("keeps earlier work incomplete after an unreadable local batch", async () => {
  const write = (content: string) => JSON.stringify({ name: "files_write_file", arguments: { path: target, content } });
  script = [() => said(`<tool_call>${write("draft")}</tool_call>`),
    () => said(`<tool_call>[${write("final")}]</tool_call>`), () => said("Done.")];
  const turn = await run(await make(LOCAL));
  expect(turn.completed).toMatchObject({ ok: false, stopReason: "incomplete" });
  expect(toldBot(2)).toContain("nothing ran");
  expect(ran()).toEqual(["write_file"]);
  expect(onDisk()).toBe("draft");
});

it.each([
  ["all of its files", ["report", "notes"], true, "array"],
  ["one of its files", ["report"], false, "array"],
  ["another file", ["other"], false, "array"],
  ["both files after an unclosed text", ["report", "notes"], true, "broken"],
  ["one file after an unclosed text", ["report"], false, "broken"],
] as const)("after a rejected local batch the bot writes %s", async (_what, sent, whole, kind) => {
  const call = (name: string, content: string) => JSON.stringify({ name: "files_write_file", arguments: { path: join(dir, `${name}.md`), content } });
  const block = (body: string) => `<tool_call>${body}</tool_call>`;
  script = [() => said(block(call("report", "draft"))), () => said(kind === "array" ? block(`[${call("report", "final")},${call("notes", "notes")}]`)
    : block(call("report", "final").slice(0, -3)) + "\n" + block(call("notes", "notes"))),
    () => said(sent.map(name => block(call(name, "final"))).join("\n")), () => said("Done.")];
  const turn = await run(await make(LOCAL));
  expect(toldBot(2)).toContain("nothing ran");
  expect(ran()).toHaveLength(1 + sent.length);
  expect(turn.completed.ok).toBe(whole);
});
