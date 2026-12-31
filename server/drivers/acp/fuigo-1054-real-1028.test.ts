// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Real Fuigo through the driver against a loopback provider. Only the edit row also passes on 1.0.53.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { launchVerificationServer } from "../../../scripts/control-murage.ts";
import { ensureDirs } from "../../config.ts";
import { recordEvents } from "../../testing/events.ts";
import { recordAdmittedEvents } from "../../testing/admitted-events.ts";
import { useOutsideStoreFixture } from "../../testing/outside-store-fixture.ts";
import { FuigoAgentDriver } from "./fuigo.ts";

const binary = process.env.FUIGO_REAL_ENGINE_BINARY;
useOutsideStoreFixture();
type Reply = { tool?: boolean | number | { name: string; args: object }; before?: () => void; text?: string; edit?: { file_path: string; old_string: string; new_string: string; replace_all?: boolean }; end?: "stop" | "length" | "broke" };
const BROKE = "The AI provider broke off before this reply was complete. Please try again.";

describe.runIf(Boolean(binary) || process.env.FUIGO_REAL_ENGINE_REQUIRED === "1")("the real Fuigo through Murage's driver", () => {
  let fixture: Awaited<ReturnType<typeof launchVerificationServer>>, home: string, port: number, runs = 0;
  let script: Reply[] = [], asked: string[] = [];
  let windowTokens: number | undefined;
  let searches = 0;
  const model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString("utf8");
    if (req.url?.endsWith("/responses") && JSON.parse(body).model === "fixture-search") {
      searches++;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ id: "reply", object: "response", created_at: 1, status: "completed", model: "fixture-search", output: [],
        usage: { input_tokens: 13, input_tokens_details: { cached_tokens: 0 }, output_tokens: 7, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 20 } }));
      return;
    }
    if (!req.url?.endsWith("/chat/completions")) { res.writeHead(404).end(); return; }
    const main = body.includes('"search_replace"');
    if (main) asked.push(body);
    if (windowTokens) {
      // The stand-in tokenizes the UTF-8 prompt in three-byte groups and reserves 2,048 tokens for output.
      const { messages, tools } = JSON.parse(body);
      const tokens = Math.ceil(Buffer.byteLength(JSON.stringify({ messages, tools })) / 3);
      const bytes = messages.filter((m: { role: string }) => m.role === "tool").map((m: { content: string }) => Buffer.byteLength(m.content));
      if (main) console.info({ tokens, bytes });
      if (tokens + 2048 > windowTokens) {
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: {
          type: "invalid_request_error", code: "context_length_exceeded", message: "Maximum context length exceeded" } }));
        return;
      }
    }
    const reply: Reply = main ? script.shift() ?? { text: "Done." } : { text: "Title" };
    reply.before?.();
    const chunk = (delta: object, finish_reason: string | null, more: object = {}) =>
      res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "fixture-model", choices: [{ index: 0, delta, finish_reason }], ...more })}\n\n`);
    res.setHeader("content-type", "text/event-stream");
    const call = typeof reply.tool === "object" ? { name: reply.tool.name, arguments: JSON.stringify(reply.tool.args) }
      : reply.tool ? { name: "use_tool", arguments: JSON.stringify({ tool_name: "agents__page", tool_input: {} }) }
      : reply.edit ? { name: "search_replace", arguments: JSON.stringify(reply.edit) } : undefined;
    chunk({ role: "assistant", ...(reply.text ? { content: reply.text } : {}), ...(call ? { tool_calls: Array.from({ length: typeof reply.tool === "number" ? reply.tool : 1 }, (_, index) => ({ index, id: `call-${asked.length}-${index}`, type: "function", function: call })) } : {}) }, null);
    if (reply.end === "broke") chunk({}, "stop", { error: { code: "provider_broke_off", type: "api_error", message: BROKE, param: null } });
    else chunk({}, reply.end ?? (call ? "tool_calls" : "stop"), { usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 } });
    res.end("data: [DONE]\n\n");
  });
  beforeAll(async () => {
    expect(binary).toBeTruthy();
    fixture = await launchVerificationServer(process.env, undefined, { separateHome: true });
    await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve));
    port = (model.address() as { port: number }).port;
    home = join(fixture.info.dataDir, "real-engine-home");
    mkdirSync(join(home, ".fuigo"), { recursive: true });
    ensureDirs();
  }, 120_000);
  afterAll(async () => { model.closeAllConnections(); model.close(); await fixture?.close(); });
  const make = () => FuigoAgentDriver.create({ instanceId: `fuigo-1054-${++runs}`, displayName: "Fuigo", enabled: true,
    environment: { HOME: home, USERPROFILE: home, FUIGO_HOME: join(home, ".fuigo"), FIXTURE_MODEL_KEY: "fixture-only", FUIGO_API_KEY: ["sk", "flux", "fixture-only"].join("-"),
      // The stand-in is Flux too: nothing leaves this computer, and Fuigo ends a broken-off reply at once only on the Flux route.
      FUIGO_API_BASE_URL: `http://127.0.0.1:${port}/v1`, FUIGO_MODELS_BASE_URL: `http://127.0.0.1:${port}/v1` },
    config: { cli: binary!, fullAuto: false } });
  // The folder question is a step of its own and not one of the reply's.
  const ofReply = (event: any) => event.itemType === "tool" && !String(event.itemId).startsWith("folder-trust-");
  // Deltas can disappear on reset. Only completed text counts as a kept reply.
  const leftOf = (all: any[]) => all.filter(e => e.type === "item.completed" && e.itemType === "assistant_text").map(e => e.text).join("");
  /** One owner turn; the folder question and every edit card are allowed. */
  async function turn(replies: Reply[], files: Record<string, string> = {}, server?: string, window?: number, config = "") {
    windowTokens = window;
    writeFileSync(join(home, ".fuigo", "config.toml"), `[model."fixture-model"]\nmodel = "fixture-model"\nbase_url = "http://127.0.0.1:${port}/v1"\nname = "Fixture"\nenv_key = "FIXTURE_MODEL_KEY"\napi_backend = "chat_completions"\n${windowTokens ? `context_window = ${windowTokens}\n` : ""}${config}`);
    script = replies; asked = [];
    const cwd = join(home, `work-${runs}`), threadId = `real-${runs}`;
    mkdirSync(cwd);
    for (const [name, text] of Object.entries(files)) writeFileSync(join(cwd, name), text);
    const driver = await make();
    const events = server ? recordAdmittedEvents(driver.adapter) : recordEvents(driver.adapter);
    const stop = driver.adapter.onEvent(event => {
      if (event.type !== "request.opened") return;
      void driver.adapter.respondToRequest(threadId, event.requestId!, event.folderTrust ? { behavior: "answer", answers: [{ id: "folderTrust", selected: ["Trust this folder"] }] } : { behavior: "allow" });
    });
    try {
      const { turnId } = await driver.adapter.sendTurn({ cwd, threadId, model: "fixture-model", text: server ? "Read the page" : "write the files please",
        ...(server ? { integrations: { agents: { command: process.execPath, args: [server], env: {} } } } : {}) });
      const end = await events.until(event => event.type === "turn.completed" && event.turnId === turnId, 60_000);
      const all = events.events as any[];
      return { cwd, end: end as any, all, left: leftOf(all), steps: all.filter(e => ofReply(e) && e.type === "item.completed"), starts: all.filter(e => ofReply(e) && e.type === "item.started"),
        said: all.filter(e => e.itemType === "assistant_message" || e.type === "content.delta").map(e => e.text ?? e.delta ?? "").join("") };
    } finally { stop(); events.stop(); await driver.dispose(); }
  }

  function pageServer(page: string) {
    const server = join(home, "page.mjs");
    writeFileSync(server, `
      import { createInterface } from "node:readline";
      import { markMcpListedAfterFlush } from ${JSON.stringify(pathToFileURL(join(__dirname, "../../mcp-listed.ts")).href)};
      for await (const line of createInterface({ input: process.stdin })) {
        const { method, params, id } = JSON.parse(line);
        if (id === undefined) continue;
        const result = method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "pages", version: "1" } }
          : method === "tools/list" ? { tools: [{ name: "page", description: "Read a page", inputSchema: { type: "object", properties: {} } }] }
          : method === "tools/call" ? { content: [{ type: "text", text: ${JSON.stringify(page)} }] } : {};
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
        if (method === "tools/list") markMcpListedAfterFlush();
      }`);
    return server;
  }

  it.each([[1], [2], [1, 1]].map(calls => ({ calls })))("a 32768-token turn answers after 100 KiB tool calls $calls", async ({ calls }) => {
    const page = "row ".repeat(25_600);
    const run = await turn([...calls.map(tool => ({ tool })), { text: "Read the page." }], {}, pageServer(page), 32_768);
    expect({ ok: run.end.ok, reply: run.left }).toEqual({ ok: true, reply: "Read the page." });
    const results = JSON.parse(asked.at(-1)!).messages.filter((m: { role: string }) => m.role === "tool");
    expect(results).toHaveLength(calls.reduce((sum, n) => sum + n));
    for (const result of results) expect(result.content.startsWith(page.slice(0, 24_576) + "\n\n[MCP output truncated:")).toBe(true);
  }, 90_000);

  it.each([
    ["lower environment", "150000", 262144, 150000],
    ["higher environment", "150000", 64000, 150000],
    ["small environment alone", "12000", undefined, 12000],
    ["small config alone", undefined, 64000, 64000],
    ["no setting", undefined, undefined, 131072],
  ] as const)("limits the tool result sent to the model with %s", async (_, env, config, expected) => {
    vi.stubEnv("FUIGO_MAX_MCP_OUTPUT_BYTES", env);
    vi.stubEnv("MAX_MCP_OUTPUT_BYTES", undefined);
    try {
      const page = "row ".repeat(40_000);
      const toml = config ? `[mcp]\nmax_output_bytes = ${config}\n` : "";
      const run = await turn([{ tool: true }, { text: "Done." }], {}, pageServer(page), undefined, toml);
      expect(run.end).toMatchObject({ ok: true });
      const answer = JSON.parse(asked[1]).messages.find((m: { role: string }) => m.role === "tool").content;
      expect(answer.indexOf("\n\n[MCP output truncated:")).toBe(expected);
      expect(answer.startsWith(page.slice(0, expected))).toBe(true);
    } finally { vi.unstubAllEnvs(); }
  }, 90_000);

  it("uses a larger config.toml-only limit for the actual tool result", async () => {
    const page = "row ".repeat(40_000);
    const run = await turn([{ tool: true }, { text: "Done." }], {}, pageServer(page), undefined, "[mcp]\nmax_output_bytes = 262_144\n");
    expect(run.end).toMatchObject({ ok: true });
    const answer = JSON.parse(asked[1]).messages.find((m: { role: string }) => m.role === "tool").content;
    expect(answer === page, `received ${Buffer.byteLength(answer)} of ${Buffer.byteLength(page)} bytes`).toBe(true);
  }, 90_000);

  it.each([["Latin", "a"], ["Thai", "ก"], ["emoji", "🪁"]])("use_tool returns the whole %s page to the model", async (_, character) => {
    const page = JSON.stringify({ text: "<outside>" + character.repeat(24_000) + "</outside>", id: "page-end", next_offset: 24000 });
    const server = pageServer(page);
    const run = await turn([{ tool: true }, { text: "Done." }], {}, server);
    expect(run.end).toMatchObject({ ok: true });
    const answer = JSON.parse(asked[1]).messages.find((m: { role: string }) => m.role === "tool").content;
    expect(answer === page, `received ${Buffer.byteLength(answer)} of ${Buffer.byteLength(page)} bytes`).toBe(true);
  }, 90_000);

  it("a stale write leaves the owner's edit intact and tells the bot to read again", async () => {
    const file = join(home, `work-${runs}`, "note.txt");
    const read = { tool: { name: "read_file", args: { target_file: "note.txt" } } };
    const run = await turn([read, { before: () => writeFileSync(file, "owner revision"),
      tool: { name: "write", args: { file_path: "note.txt", content: "obsolete" } } }, read, { text: "Done." }], { "note.txt": "original draft" });
    expect(readFileSync(file, "utf8")).toBe("owner revision");
    expect(asked[1]).toContain("original draft");
    expect(asked[2]).toContain("Read it again");
    expect(asked[3]).toContain("owner revision");
    expect(run.steps).toMatchObject([{ ok: true }, { ok: false, detail: expect.stringMatching(/ changed since you last read or wrote it\. Read it again before overwriting it\.\s*$/) }, { ok: true }]);
    expect(run.end.ok).toBe(true);
  }, 90_000);

  it("counts web search once alongside the two replies with Fuigo memory off", async () => {
    searches = 0;
    const run = await turn([{ tool: { name: "web_search", args: { query: "orchards" } } }, { text: "Done." }], {}, undefined, undefined,
      `[models]\nweb_search = "fixture-search"\n[model.fixture-search]\nmodel = "fixture-search"\nbase_url = "http://127.0.0.1:${port}/v1"\nenv_key = "FIXTURE_MODEL_KEY"\napi_backend = "responses"\n`);
    expect(searches).toBe(1);
    expect(run.steps).toMatchObject([{ ok: true }]);
    expect(run.end).toMatchObject({ ok: true, usage: { input: 35, output: 13 } });
  }, 90_000);

  it("an edit reads as one done step on its file: one place, a place inside a line, many places at once, a new file, a long file with thousands of places", async () => {
    const long = Array.from({ length: 4_000 }, (_, i) => `row ${i} alpha`).join("\n");
    const cases: [string, NonNullable<Reply["edit"]>, string][] = [
      ["one.txt", { file_path: "one.txt", old_string: "alpha", new_string: "beta" }, "alpha\n"],
      ["inside.txt", { file_path: "inside.txt", old_string: "alpha", new_string: "beta" }, "        x = alpha;\n"],
      ["many.txt", { file_path: "many.txt", old_string: "alpha", new_string: "beta", replace_all: true }, "alpha\n".repeat(500)],
      ["long.txt", { file_path: "long.txt", old_string: "alpha", new_string: "beta", replace_all: true }, long],
    ];
    const run = await turn([...cases.map(([, edit]) => ({ edit })), { edit: { file_path: "new.txt", old_string: "", new_string: "fresh\n" } }, { text: "Done." }], Object.fromEntries(cases.map(([name, , text]) => [name, text])));
    expect(run.end).toMatchObject({ ok: true });
    expect(run.steps.map(step => [step.ok, step.notRun]), JSON.stringify(run.steps.map(s => s.detail))).toEqual(Array(5).fill([true, undefined]));
    expect(run.starts.map(step => step.summary)).toEqual([...cases.map(([name]) => expect.stringContaining(name)), expect.stringContaining("new.txt")]);
    for (const [name, , text] of cases) expect(readFileSync(join(run.cwd, name), "utf8")).toBe(text.replaceAll("alpha", "beta"));
  }, 120_000);

  it("a step in an answer that was cut off is ended as not run, with its file; the reply goes on", async () => {
    const run = await turn([{ edit: { file_path: "half.txt", old_string: "", new_string: "half" }, end: "length" }, { text: "Second try." }]);
    expect(run.end).toMatchObject({ ok: true });
    expect(run.steps).toMatchObject([{ ok: false, notRun: true, notRunFile: "half.txt" }]);
    expect(() => readFileSync(join(run.cwd, "half.txt"))).toThrow();
  }, 90_000);

  it("a cut edit leaves the existing good file intact", async () => {
    const original = "keep this line\noriginal text\n";
    const run = await turn([{ edit: { file_path: "good.txt", old_string: "original text", new_string: "partial" }, end: "length" },
      { text: "Second try." }], { "good.txt": original });
    expect(readFileSync(join(run.cwd, "good.txt"))).toEqual(Buffer.from(original));
    expect(run.steps).toMatchObject([{ ok: false, notRun: true, notRunFile: "good.txt" }]);
    expect(run.end).toMatchObject({ ok: true });
  }, 90_000);

  it("a provider that breaks off ends the reply at once: asked once, the words that arrived stay, and the reason is said", async () => {
    const run = await turn([{ text: "Words that arrived.", end: "broke" }]);
    expect(run.end).toMatchObject({ ok: false });
    expect(asked, "the same request is not sent again").toHaveLength(1);
    expect(run.said).toContain("Words that arrived.");
    expect(run.left, "what the chat still shows once the turn is over").toContain("Words that arrived.");
    expect(run.all.filter(e => e.type === "runtime.error").map(e => e.message).join("\n")).toContain("broke off");
  }, 90_000);
});
