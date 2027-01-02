// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.28 step details through the real server with the scripted ACP engine: a step of a known kind keeps its named fields, any other step
// and any masked value keeps nothing, only the owner reads them, and they go with a Forget, a deleted chat, a stop, a kill and a restore.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { writeFileAtomic } from "./atomic.ts";
import { noteForgottenPhrases } from "./memory/forgotten-phrases.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { fakeEngineServerArgs } from "./testing/fake-engine-server.ts";
import { openSse } from "./testing/sse.ts";
import { STEP_DETAIL_MAX } from "./step-detail.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER = dirname(fileURLToPath(import.meta.url));
const KEY = ["sk", "live", "4eC39HqLyjWDarjtT1zdp7dc"].join("_");
// a random word of 32 letters and digits with nothing beside it that says what it is
const TOKEN = ["q7Rt2Kx9Lm4N", "b8Vc3Zw6Hp5J", "d1Fg0Sy2"].join("");
let home = "", base = "", port = 0, output = "", child: ChildProcess, headers: Record<string, string> = {};
const data = () => join(home, ".murage");
type Bot = { id: string; threadId: string };

async function boot() {
  child = spawn(process.execPath, ["--import", pathToFileURL(join(home, "hooks.mjs")).href, ...fakeEngineServerArgs(join(SERVER, "index.ts"))], {
    windowsHide: true, cwd: join(SERVER, ".."), stdio: ["ignore", "pipe", "pipe"],
    env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1),
      MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1", MURAGE_MODEL_PROVIDER_CONNECTIONS: "", MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "", NODE_ENV: "test" },
  });
  for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (bytes) => { output += bytes; });
  for (const deadline = Date.now() + 60_000; ;) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* starting */ }
    if (child.exitCode !== null || Date.now() > deadline) throw new Error(`server never came up:\n${output.slice(-4000)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${base}/api/desktop-secret`)).json() as { secret: string }).secret };
}
const stop = (signal: "SIGTERM" | "SIGKILL") => waitForExit(child, { signal });
/** A connection of its own for each call: this process stands still while it runs another one, and the server closes an idle one meanwhile. */
async function api(method: string, path: string, body?: unknown, as = headers) {
  const response = await fetch(`${base}${path}`, { method, headers: { connection: "close", ...as, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: response.status, cache: response.headers.get("cache-control"), body: await response.json().catch(() => null) as any };
}
async function must(method: string, path: string, body?: unknown) {
  const got = await api(method, path, body);
  if (got.status >= 300) throw new Error(`setup ${method} ${path}: ${got.status} ${JSON.stringify(got.body)}`);
  return got.body;
}
const newBot = async (name: string): Promise<Bot> => {
  const { bot } = await must("POST", "/api/bots", { name, modelSelection: { instanceId: "fixture", model: "fake-acp-model" } });
  await must("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
  return bot;
};
/** `name` is the engine's own stamp of the tool (the title when left out); null is an engine that sends no name, only its title. */
interface Call { title: string; kind?: string; input?: unknown; output?: unknown; name?: string | null; fails?: boolean; open?: boolean }
const script = (calls: Call[], end: object[] = [{ at: 0, result: { stopReason: "end_turn" } }]) => [
  ...calls.flatMap((call, i) => [
    { at: 0, update: { sessionUpdate: "tool_call", toolCallId: `call-${i}`, title: call.title, kind: call.kind ?? "other", status: "pending", rawInput: call.input ?? {},
      ...(call.name === null ? {} : { _meta: { "fuigo/tool": { version: 1, namespace: "fuigo_build", name: call.name ?? call.title } } }) } },
    ...(call.open ? [] : [{ at: 0, update: { sessionUpdate: "tool_call_update", toolCallId: `call-${i}`, status: call.fails ? "failed" : "completed", rawOutput: call.output ?? "ok" } }]),
  ]),
  ...end,
];
const send = async (bot: Bot, steps: object[]) => {
  writeFileSync(join(home, "script.json"), JSON.stringify(steps));
  await must("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "go" });
};
/** Open turns never become idle. Wait for the activity or approval event before inspecting the page. */
async function sendOpen(bot: Bot, steps: object[], kind: "activity" | "options") {
  const stream = await openSse(`${base}/api/events`, headers);
  try {
    await stream.until(frame => frame.kind === "hello");
    await send(bot, steps);
    await stream.until(frame => frame.kind === "message" && frame.threadId === bot.threadId && frame.message?.kind === kind);
  } finally { stream.close(); }
}
const idle = (bot: Bot) => expect.poll(async () => (await must("GET", `/api/bots/${bot.id}`)).bot.busy, { timeout: 60_000, interval: 100 }).toBeFalsy();
/** The rows of a turn that makes these calls. */
const run = async (bot: Bot, calls: Call[]) => {
  const old = await rows(bot), before = new Set(old.map((row) => row.id)), made = async () => { const now = await rows(bot), from = now.findLastIndex((row) => before.has(row.id)); return now.slice(from + 1); };
  await send(bot, script(calls)); await expect.poll(async () => (await made()).length, { timeout: 30_000 }).toBe(calls.length); await idle(bot);
  // a chat that fits one page still has every earlier row; a longer one shows only its last page
  if (!(await page(bot)).hasMore) expect((await rows(bot)).length, "no earlier step was lost").toBe(old.length + calls.length);
  return made();
};
const page = async (bot: Bot) => await must("GET", `/api/threads/${bot.threadId}/messages?limit=200`) as { messages: any[]; hasMore: boolean };
const rows = async (bot: Bot) => (await page(bot)).messages.filter((row) => row.kind === "activity" && !row.tool.notice);
const detail = (bot: Bot, row: { id: string }, as = headers) => api("GET", `/api/threads/${bot.threadId}/steps/${row.id}/detail`, undefined, as);
/** The fields of every messages.db under `dir` that hold `words`, by the last two names of each. */
function fieldsHolding(words: string, dir: string): string[] {
  const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((name) => /(^|\/)messages\.db$/.test(name));
  expect(files.length, "setup: there is a messages.db").toBeGreaterThan(0);
  return [...new Set(files.flatMap((name) => fieldsOf(words, join(dir, name))))].sort();
}
function fieldsOf(words: string, file: string): string[] {
  const db = new DatabaseSync(file, { readOnly: true }), found = new Set<string>();
  const walk = (value: unknown, path: string[]): void => {
    if (value && typeof value === "object") { for (const [key, inner] of Object.entries(value)) walk(inner, [...path, key]); return; }
    if (typeof value !== "string" || !value.includes(words)) return;
    if (/^[[{]/.test(value)) try { return walk(JSON.parse(value), path); } catch { /* a text */ }
    found.add(path.slice(-2).join("."));
  };
  try {
    for (const { name } of db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND sql NOT LIKE 'CREATE VIRTUAL%'").all() as Array<{ name: string }>) for (const row of db.prepare(`SELECT * FROM "${name}"`).iterate()) walk(row, [name]);
  } finally { db.close(); }
  return [...found];
}
/** Every file under `dir` that holds `words`, by its bytes. */
const holding = (words: string, dir = data()): string[] => readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((name) => {
  try { return lstatSync(join(dir, name)).isFile() && readFileSync(join(dir, name)).includes(words); } catch (error) { if ((error as { code?: string }).code === "ENOENT") return false; throw error; }
}).sort();
/** 1.0.26 keeps a command as the title of its row and in the label of what the memory says was done; no other field and no other file may. */
const INHERITED = ["action.label", "tool.name"];
function onlyInherited(words: string, when: string, dir = data(), more: string[] = []) {
  expect(holding(words, dir).filter((name) => !/(^|\/)messages\.db(-wal)?$/.test(name)), `${words} ${when}`).toEqual([]);
  expect(fieldsHolding(words, dir).filter((field) => ![...INHERITED, ...more].includes(field)), `${words} ${when}: only where 1.0.26 keeps it`).toEqual([]);
}
const LS: Call = { title: "Bash", kind: "execute", input: { command: "ls notes" }, output: "a.md\nb.md" };

// The path has a blank in it: 1.0.26 already writes a path without one to its event log (runtime-event-out.ts). It also already keeps a
// command, in messages.db, as the title of its row and as the label of what the memory says was done; no other place may hold it.
const FILE = "/quokka place/heron plan.md", COMMAND = "ls '/quokka place/otter files'", RESULT = "wombat-result.md";
const STEPS = [{ title: "Read", kind: "read", input: { file_path: FILE }, output: RESULT }, { title: "Bash", kind: "execute", input: { command: COMMAND }, output: RESULT }] satisfies Call[];

describe("step details, on the real server", () => {
  beforeAll(async () => {
    port = await freePortBlock([0, 1]); base = `http://127.0.0.1:${port}`;
    home = realpathSync(mkdtempSync(join(tmpdir(), "murage-step-detail-")));
    mkdirSync(data(), { recursive: true }); mkdirSync(join(home, ".fuigo")); writeFileSync(join(home, ".fuigo", "auth.json"), "{}");
    const cli = join(SERVER, "testing", "fake-acp-cli.ts"), claudeCli = join(SERVER, "testing", "fake-claude-cli.ts");
    // its words stand in a file beside the data folder and not in config.json, which the scans below read too
    const codexCli = join(home, "codex.mjs");
    writeFileSync(codexCli, `#!/usr/bin/env node\nObject.assign(process.env, ${JSON.stringify({ FAKE_CODEX_COMMAND: COMMAND, FAKE_CODEX_OUTPUT: RESULT })});\nawait import(${JSON.stringify(pathToFileURL(join(SERVER, "testing", "fake-codex-app-server.ts")).href)});\n`);
    const recorded = join(home, "recorded.mjs");
    writeFileSync(recorded, `#!/usr/bin/env node\nimport { readFileSync } from "node:fs"; process.env.FAKE_CODEX_TOOLS = readFileSync(${JSON.stringify(join(home, "recorded.json"))}, "utf8");\nawait import(${JSON.stringify(pathToFileURL(join(SERVER, "testing", "fake-codex-app-server.ts")).href)});\n`);
    writeFileSync(join(home, "recorded.json"), "[]");
    for (const file of [cli, codexCli, claudeCli, recorded]) chmodSync(file, 0o755);
    writeFileSync(join(data(), "config.json"), JSON.stringify({ defaultModel: { instanceId: "fixture", model: "fake-acp-model" },
      instances: { fixture: { driver: "fuigoAgent", config: { cli, fullAuto: false }, environment: { FAKE_ACP_MODE: "fuigo-script", FAKE_ACP_MCP_READY: "1", FAKE_ACP_SCRIPT_FILE: join(home, "script.json") } },
        recorded: { driver: "codex", config: { cli: recorded, fullAuto: true } },
        codex: { driver: "codex", config: { cli: codexCli, fullAuto: false } },
        claude: { driver: "claudeAgent", config: { cli: claudeCli }, environment: { FAKE_CLAUDE_PERM_ANY_LINE: "1", FAKE_CLAUDE_PERM_STEPS_FILE: join(home, "claude-steps.json") } } } }));
    // three things of the running server a test can't reach from outside: how often one step reads the forgotten phrases, a conversation that
    // becomes one other people read (as a team's work makes it) while its details are still there, and many finished steps at once (4,999
    // calls of the engine take minutes), written by the server's own two stores
    writeFileSync(join(home, "hooks.mjs"), `
      import fs, { appendFileSync, existsSync, readFileSync, renameSync } from "node:fs"; import { syncBuiltinESMExports } from "node:module"; import { StatementSync } from "node:sqlite";
      // the list of bots can't be written while the test says so
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => { if (String(to).endsWith("bots.json") && existsSync(${JSON.stringify(join(home, "no-list"))})) throw new Error("fixture: no room"); return rename(from, to); };
      syncBuiltinESMExports();
      import { Store } from ${JSON.stringify(pathToFileURL(join(SERVER, "store.ts")).href)};
      import { StepDetailStore } from ${JSON.stringify(pathToFileURL(join(SERVER, "step-detail.ts")).href)}; import { transaction } from ${JSON.stringify(pathToFileURL(join(SERVER, "database.ts")).href)};
      let details; const finish = StepDetailStore.prototype.finish, many = ${JSON.stringify(join(home, "many"))};
      // which turn of the event loop each finished step was looked through in, and for how long
      let turn = 0, counting = false;
      StepDetailStore.prototype.finish = function (...args) {
        details = this;
        const timed = (look) => (...given) => {
          if (!counting) { counting = true; setImmediate(() => { counting = false; turn++; }); }
          const at = performance.now(), here = turn;
          try { return look(...given); } finally { appendFileSync(${JSON.stringify(join(home, "scans"))}, here + " " + (performance.now() - at) + "\\n"); }
        };
        const [at, id, complete, check] = args;
        return finish.call(this, at, id, check ? complete : timed(complete), check && timed(check));
      };
      const fill = async (store, { threadId, count }) => {
        for (let from = 1; from <= count; from += 500) {
          transaction(() => { for (let i = from; i < from + 500 && i <= count; i++) {
            const at = { threadId, turnId: "many", itemId: String(i) }, { id } = store.appendMessage(threadId, { role: "bot", kind: "activity", turnId: "many", tool: { name: "Bash", ok: true, kept: true } });
            details.called(at, { tool: "Bash", input: { command: "ls" } });
            details.start(at, id, () => ({ kind: "command", request: [{ label: "command", value: { text: "ls" } }] }));
            finish.call(details, at, id, (one) => ({ ...one, result: { text: "result number " + i } }));
          } });
          // the log's own worker needs a turn between two batches
          await new Promise((r) => setTimeout(r, 100));
        }
        appendFileSync(many + ".done", "");
      };
      const all = StatementSync.prototype.all, byThread = Store.prototype.botByThread;
      StatementSync.prototype.all = function (...args) {
        if (this.sourceSQL.startsWith("SELECT digest,units FROM") && new Error().stack.includes("/step-detail.ts")) appendFileSync(${JSON.stringify(join(home, "lookups"))}, "x");
        return all.apply(this, args);
      };
      Error.stackTraceLimit = 50;
      Store.prototype.botByThread = function (threadId) {
        const bot = byThread.call(this, threadId), file = ${JSON.stringify(join(home, "shared"))}, task = bot?.tasks?.find((one) => one.threadId === threadId);
        if (existsSync(many)) { renameSync(many, many + ".taken"); void fill(this, JSON.parse(readFileSync(many + ".taken", "utf8"))); }
        if (task && existsSync(file)) { if (readFileSync(file, "utf8") === threadId) task.sharedWork = { teamId: "11111111-1111-4111-8111-111111111111", createdAt: 1 }; else delete task.sharedWork; }
        return bot;
      };`);
    await boot();
  }, 90_000);
  afterAll(async () => { await stop("SIGKILL"); await removeTempDir(home); });

  it("keeps only checked first-line claims in the owner detail and label, never in the page or log", async () => {
    const bot = await newBot("Claims"), other = await newBot("Outside");
    const prefix = "Find <b>orders</b> ", text = prefix + "字".repeat(200 - prefix.length);
    const [row, file] = await run(bot, [
      { ...LS, input: { command: "ls notes", description: `\u202eFind <b>or\tders</b> ${"字".repeat(185)}\nextra line` } },
      { title: "Read", kind: "read", input: { file_path: "shop/pages/order.js" } },
    ]);
    const claims = await labels(bot, [row, file]);
    expect.soft(claims).toMatchObject({ status: 200, cache: "no-store", body: {
      [row.id]: { action: "purpose", text }, [file.id]: { action: "read", text: "order.js", folder: "shop/pages" },
    } });
    expect.soft((await detail(bot, row)).body.purpose).toBe(text);
    expect(JSON.stringify(claims.body)).not.toMatch(/ls notes|extra line|a\.md/);
    expect(JSON.stringify(await page(bot))).not.toContain("Find <b>");
    expect(holding("Find <b>")).toEqual([]);
    expect(JSON.stringify((await labels(other, [row])).body)).not.toContain("Find <b>");
    expect((await labels(bot, [row], {})).status).toBeGreaterThanOrEqual(401);
    writeFileSync(join(home, "shared"), bot.threadId);
    try { expect((await labels(bot, [row])).status).toBe(404); }
    finally { writeFileSync(join(home, "shared"), ""); }
    await must("DELETE", `/api/bots/${bot.id}`);
    expect((await labels(bot, [row])).status).toBe(404);
  });

  it("names the running command and clears the pending and completed words on Forget", async () => {
    const bot = await newBot("Running");
    await must("POST", "/api/memory/action", { action: "configure", mode: "active" });
    const { record } = await must("POST", "/api/memory/action", { action: "remember", actionId: "steps-note", text: "Orders go to the shop." });
    const [first] = await run(bot, [{ ...LS, input: { command: "npm install" } }]);
    await sendOpen(bot, script([{ ...LS, input: { command: "npm test", description: "Test orders" }, open: true }], []), "activity");
    await expect.poll(async () => (await rows(bot)).length).toBe(2);
    const last = (await rows(bot))[1];
    try {
      expect.soft((await labels(bot, [first, last])).body).toMatchObject({ [first.id]: { action: "install" }, [last.id]: { action: "purpose", text: "Test orders" } });
      await must("POST", "/api/memory/action", { action: "forget", kind: "record", id: record.id });
      expect.soft((await labels(bot, [first, last])).body).toEqual({ [first.id]: { action: "cleared" }, [last.id]: { action: "cleared" } });
      expect((await detail(bot, first)).status).toBe(404);
    } finally { await must("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }); await idle(bot); }
  });

  it("links only the waiting command to the existing approval when two run together", async () => {
    const bot = await newBot("Together");
    await must("PATCH", `/api/bots/${bot.id}`, { autoApprove: false });
    const [ask, other] = script([{ ...LS, input: { command: "rm shop/tmp/a.txt", description: "Delete the old test orders" }, open: true },
      { ...LS, input: { command: "npm test" }, open: true }], []);
    await sendOpen(bot, [ask!, { ...other, at: 15 }, { at: 80, request: { id: 9400, method: "session/request_permission",
      params: { toolCall: (ask as any).update, options: [{ optionId: "once", kind: "allow_once" }, { optionId: "no", kind: "reject_once" }] } } }], "options");
    try {
      const card = async () => (await page(bot)).messages.find((m: any) => m.kind === "options" && (m.card?.requestHandle || m.card?.requestId));
      await expect.poll(card).toBeTruthy();
      const made = await rows(bot), got = (await labels(bot, made)).body;
      expect(got[made[0].id].reviewMessageId).toBe((await card())!.id);
      expect(got[made[1].id]).toEqual({ action: "test" });
    } finally { await must("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }); await idle(bot); }
  });

  it("masks the entire step when its claim, command, file or result holds protected words", async () => {
    const bot = await newBot("Masked");
    const db = new DatabaseSync(join(data(), "messages.db"));
    try { noteForgottenPhrases(db, bot.id, ["violet fern"]); } finally { db.close(); }
    const made = await run(bot, [
      LS, { ...LS, input: { command: "ls", description: "Count violet fern leaves" } },
      { ...LS, input: { command: "ls", description: "Look " + TOKEN } },
      { ...LS, input: { command: "echo " + KEY, description: "Echo leaves" } },
      { title: "Read", input: { file_path: KEY } }, { ...LS, output: KEY },
    ]);
    expect.soft((await labels(bot, made)).body).toEqual({ [made[0].id]: { action: "list" } });
    for (const row of made.slice(1)) expect.soft((await detail(bot, row)).status).toBe(404);
  });

  it("uses only safe command subjects, never header, environment, query or password arguments", async () => {
    const bot = await newBot("Names");
    const commands = ["npm run dev", "npm test", "git status", "sort a | uniq | wc", "./tidy-orders.sh", "grep -n error logs/site.log",
      "curl http://localhost:3000/orders", "curl -H 'X-Name: hide-me' example.org", "NOTE=hide-me pdftotext input.pdf", "curl https://example.org/?q=hide-me", "python -c 'hide-me'",
      "NAME=folder/hide-me", "https://example.org/hide-me", "curl|cat/hide-me", 'NAME="red blue" curl', "cat /lib/order.js"];
    const made = await run(bot, commands.map(command => ({ ...LS, input: { command }, output: "one\ntwo\nthree" })));
    const got = (await labels(bot, made)).body;
    expect(made.map(row => got?.[row.id])).toEqual([
      { action: "start", hint: "npm run dev" }, { action: "test" }, { action: "changes" }, { action: "pipeline", text: "sort", n: 2 },
      { action: "script", text: "tidy-orders.sh" }, { action: "searchFile", text: "site.log", lines: 3 },
      { action: "request", text: "localhost:3000" }, { action: "program", text: "curl" }, { action: "program", text: "pdftotext" },
      { action: "program", text: "curl" }, { action: "program", text: "python" },
      undefined, undefined, { action: "program", text: "curl" }, { action: "program", text: "curl" },
      { action: "read", text: "order.js", folder: "/lib" },
    ]);
  });

  it("reads a captured Codex execution and gives a captured unstamped Hermes call no detail", async () => {
    const dir = join(SERVER, "testing/fixtures");
    const frames = readFileSync(join(dir, "hermes-0.22.2-tool-identity-s0b/codex-frames.jsonl"), "utf8").trim().split("\n")
      .map(line => JSON.parse(line)).filter(frame => frame.direction === "stdout").map(frame => JSON.parse(frame.line));
    const item = (method: string) => frames.find(frame => frame.method === method && frame.params.item.type === "commandExecution").params.item;
    const bot = await newBot("Recorded");
    const updates = JSON.parse(readFileSync(join(dir, "hermes-0.22.2-tool-identity/tool-frames.json"), "utf8"))
      .filter((entry: any) => entry.scenario === "terminal" && entry.frame.method === "session/update").map((entry: any) => entry.frame.params.update);
    const start = updates.find((update: any) => update.sessionUpdate === "tool_call");
    await send(bot, [...updates.filter((u: any) => u.toolCallId === start.toolCallId).map((update: any) => ({ at: 0, update })), { at: 0, result: { stopReason: "end_turn" } }]);
    await idle(bot);
    await expect.poll(async () => (await rows(bot)).length).toBe(1);
    expect((await detail(bot, (await rows(bot))[0])).status).toBe(404);
    await must("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "recorded", model: "gpt-5.5" } });
    const tools = [{ kind: "item", id: item("item/started").id, item: item("item/started"), end: item("item/completed") }];
    writeFileSync(join(home, "recorded.json"), JSON.stringify(tools));
    await must("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "go" });
    await idle(bot);
    await expect.poll(async () => (await rows(bot)).length).toBe(2);
    const row = (await rows(bot))[1];
    expect((await labels(bot, [row])).body).toEqual({ [row.id]: { action: "program", text: "printf" } });
  });

  it("keeps the named fields of a known kind, and the row itself only says that there is something", async () => {
    const bot = await newBot("Kinds");
    const got = await run(bot, [
      { title: "Read", kind: "read", input: { file_path: "/work/brief.md", limit: 7 }, output: "the brief" },
      { title: "Grep", kind: "search", input: { pattern: "price", path: "/work" }, output: "brief.md:3" },
      { title: "WebFetch", kind: "fetch", input: { url: "https://example.com/tides?who=me", prompt: "the times" }, output: "High 06:12" },
      { title: "Write", kind: "edit", input: { file_path: "/work/out.md", content: "done" }, output: "wrote 4 bytes" },
      LS,
    ]);
    expect(got.map((row) => row.tool.kept), output.slice(-2000)).toEqual([true, true, true, true, true]);
    expect(JSON.stringify(got)).not.toMatch(/the brief|High 06:12|a\.md\\nb\.md/);
    const read = [];
    for (const row of got) { const answer = await detail(bot, row); expect(answer).toMatchObject({ status: 200, cache: "no-store" }); read.push(answer.body); }
    expect(read).toEqual([
      { kind: "read", tool: "Read", request: [{ label: "file", value: { text: "/work/brief.md" } }], result: { text: "the brief" } },
      { kind: "search", tool: "Grep", request: [{ label: "words", value: { text: "price" } }, { label: "folder", value: { text: "/work" } }], result: { text: "brief.md:3" } },
      { kind: "webPage", tool: "WebFetch", request: [{ label: "page", value: { text: "https://example.com/tides" } }], result: { text: "High 06:12" } },
      { kind: "write", tool: "Write", request: [{ label: "file", value: { text: "/work/out.md" } }, { label: "text", value: { text: "done" } }] },
      { kind: "command", tool: "Bash", request: [{ label: "command", commandString: true, value: { text: "ls notes" } }], result: { text: "a.md\nb.md" } },
    ]);
  }, 90_000);

  it("keeps nothing of a tool it does not know, of anything typed, or of a step with a masked value", async () => {
    const bot = await newBot("Nothing");
    const got = await run(bot, [
      LS,
      { title: "browser_type", input: { text: "typed-canary" } },
      { title: "widget_poke", kind: "execute", input: { text: "typed-canary" } },
      { title: "mcp__acme__read", kind: "read", input: { path: "typed-canary" } },
      { title: "Bash", kind: "execute", input: { command: `deploy typed-canary --token ${KEY}` } },
      { title: "Read", kind: "read", input: { file_path: "/typed-canary.env" }, output: `API_TOKEN=${KEY}` },
      // the same with a blank in the words: 1.0.26 writes a path without one to its event log
      { title: "browser_type", input: { text: "typed bilby words" } },
      { title: "widget_poke", kind: "execute", input: { text: "typed bilby words" } },
      { title: "mcp__acme__read", kind: "read", input: { path: "/typed bilby words/a.md" } },
      { title: "Bash", kind: "execute", input: { command: `deploy 'masked bilby words' --token ${KEY}` } },
      { title: "Read", kind: "read", input: { file_path: "/masked bilby place/a.env" }, output: `API_TOKEN=${KEY}` },
    ]);
    // first in the turn: after a masked value the rest of a turn keeps nothing
    const control = got.shift();
    expect(control.tool.kept, "a step beside them is kept").toBe(true); expect((await detail(bot, control)).status).toBe(200);
    for (const row of got) { expect(row.tool.kept).toBeUndefined(); expect((await detail(bot, row)).status).toBe(404); }
    for (const words of ["typed bilby words", "masked bilby place"]) expect(holding(words), words).toEqual([]);
    // the owner's own unmasked title of the row (name.text), as 1.0.26 keeps it
    for (const words of ["masked bilby words", KEY]) onlyInherited(words, "after the turn", data(), ["name.text"]);
  }, 90_000);

  it("keeps nothing of a tool that has no name of its own, whatever its title, its kind or its command say", async () => {
    const bot = await newBot("Unnamed");
    const got = await run(bot, [
      { title: "widget_poke", kind: "execute", name: null, input: { command: "poke unnamed-canary" }, output: "unnamed-canary" },
      { title: "Bash", kind: "execute", name: null, input: { command: "ls unnamed-canary" } },
      { title: "Read a.md", kind: "read", name: null, input: { path: "/unnamed-canary.md" } },
      { title: "Read", kind: "read", name: null, input: { path: "/unnamed-canary.md" } },
      { title: "Bash", kind: "execute", name: "widget_poke", input: { command: "ls unnamed-canary" } },
      { title: "use_tool", name: "use_tool", input: { tool_name: "acme__bash", tool_input: { command: "ls unnamed-canary" } } },
    ]);
    expect(got.map((row) => row.tool.kept)).toEqual([undefined, undefined, undefined, undefined, undefined, undefined]);
    for (const row of got) expect((await detail(bot, row)).status).toBe(404);
  }, 90_000);

  it("reads a call the engine wraps by the tool inside", async () => {
    const bot = await newBot("Wrapped");
    const [row] = await run(bot, [{ title: "use_tool", name: "use_tool", input: { variant: "UseTool", tool_name: "run_terminal_cmd", tool_input: { command: "ls notes", timeout_ms: 1 } }, output: "a.md" }]);
    expect((await detail(bot, row)).body).toEqual({ kind: "command", tool: "run_terminal_cmd", request: [{ label: "command", commandString: true, value: { text: "ls notes" } }], result: { text: "a.md" } });
  }, 90_000);

  it("keeps nothing of a step with a bare long token or a password behind a command's own short flag", async () => {
    const bot = await newBot("Bare");
    const got = await run(bot, [
      { ...LS, output: `made ${TOKEN} for you` },
      { ...LS, input: { command: `use ${TOKEN}` } },
      { ...LS, input: { command: "sshpass -p plainword ssh box" } },
      { ...LS, input: { command: "mysql -u root -pplainword shop" } },
      { title: "Read", kind: "read", input: { file_path: "/work/run.sh" }, output: "cd /x\nsshpass -p plainword ssh box" },
    ]);
    expect(got.map((row) => row.tool.kept)).toEqual([undefined, undefined, undefined, undefined, undefined]);
    for (const row of got) expect((await detail(bot, row)).status).toBe(404);
  }, 90_000);

  it("what a Codex command printed reaches the owner's detail and no stream, replay or log", async () => {
    const bot = await newBot("Codex");
    await must("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "codex", model: "gpt-5.5" } });
    const heard: Record<string, string> = {}, stopped = new AbortController();
    const listen = async (name: string, as: Record<string, string>) => {
      const answer = await fetch(`${base}/api/events`, { headers: as, signal: stopped.signal });
      expect(answer.status, name).toBe(200);
      heard[name] = "";
      void (async () => { const decoder = new TextDecoder(); for await (const bytes of answer.body as any) heard[name] += decoder.decode(bytes, { stream: true }); })().catch(() => {});
    };
    try {
      await listen("owner", headers); await listen("door", {});
      await must("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "go" });
      const steps = async () => (await rows(bot)).filter((row) => row.tool.ok === true);
      await expect.poll(async () => (await steps()).length, { timeout: 60_000 }).toBeGreaterThan(0);
      await idle(bot);
      const command = (await steps()).find((row) => row.tool.kept);
      expect(command, output.slice(-2000)).toBeDefined();
      expect((await detail(bot, command)).body.result).toEqual({ text: RESULT });
      await expect.poll(() => heard.owner!.includes('"turn.completed"'), { timeout: 20_000 }).toBe(true);
      for (const name of ["owner", "door"]) expect(heard[name]!.includes(RESULT), name).toBe(false);
      const first = /^id: ?(.+)$/m.exec(heard.owner!)?.[1];
      expect(first, "setup: a frame to go back to").toBeTruthy();
      await listen("replay", { ...headers, "last-event-id": first! });
      await expect.poll(() => heard.replay!.includes('"turn.completed"'), { timeout: 20_000 }).toBe(true);
      expect(heard.replay!.includes(RESULT), "replay").toBe(false);
      const log = join(data(), "events", `${bot.threadId}.ndjson`);
      expect(existsSync(log), "setup: the event log is there").toBe(true);
      expect(readFileSync(log, "utf8")).not.toContain(RESULT);
    } finally { stopped.abort(); }
  }, 120_000);

  it("answers only the owner's own surface, and only for that step of that conversation", async () => {
    const bot = await newBot("Mine"), other = await newBot("Other");
    const [row] = await run(bot, [LS]);
    expect((await detail(bot, row)).status).toBe(200);
    for (const as of [{}, { "x-murage-surface": "desktop", "x-murage-surface-secret": "0".repeat(64) }, { "x-murage-surface": "companion" }]) {
      const answer = await detail(bot, row, as as Record<string, string>);
      expect(answer.status, JSON.stringify(as)).toBeGreaterThanOrEqual(401);
      expect(JSON.stringify(answer.body)).not.toContain("ls notes");
    }
    expect((await detail(other, row)).status).toBe(404);
    expect((await detail(bot, { id: "nope" })).status).toBe(404);
  }, 90_000);

  it("a Forget takes every detail; a deleted chat takes its own", async () => {
    const bot = await newBot("Forget"), gone = await newBot("Gone");
    await must("POST", "/api/memory/action", { action: "configure", mode: "active" });
    const { record } = await must("POST", "/api/memory/action", { action: "remember", actionId: "boat-key", text: "The boat key hangs behind the gate." });
    const [row] = await run(bot, [{ ...LS, output: "boat key words" }]);
    expect((await detail(bot, row)).status).toBe(200);
    const refused = await api("POST", "/api/memory/action", { action: "forget", kind: "record", id: "11111111-1111-4111-8111-111111111111" });
    expect(refused.status, "setup: a Forget of nothing is refused").toBeGreaterThanOrEqual(400);
    expect((await detail(bot, row)).status, "whatever a Forget answers, it has taken every detail (MAIN's ruling)").toBe(404);
    const [second] = await run(bot, [{ ...LS, output: "boat key words" }]);
    expect((await detail(bot, second)).status).toBe(200);
    await must("POST", "/api/memory/action", { action: "forget", kind: "record", id: record.id });
    expect((await detail(bot, second)).status).toBe(404);

    // and a step that says a forgotten phrase again afterwards keeps nothing
    const db = new DatabaseSync(join(data(), "messages.db"));
    try { db.exec("PRAGMA busy_timeout=5000"); noteForgottenPhrases(db, bot.id, ["heron creek"]); } finally { db.close(); }
    const [again, other] = await run(bot, [{ ...LS, output: "a map of Heron Creek, 1912" }, { ...LS, output: "a map of the harbour" }]);
    expect([again.tool.kept, other.tool.kept]).toEqual([undefined, true]);

    const [stays] = await run(bot, [LS]), [went] = await run(gone, [LS]);
    expect((await detail(gone, went)).status).toBe(200);
    await must("DELETE", `/api/bots/${gone.id}`);
    expect((await detail(gone, went)).status).toBe(404);
    expect((await detail(bot, stays)).status).toBe(200);
  }, 120_000);

  it("the forgotten phrases are read once for a step, however many texts it has; an answer or a call that is too long is not held", async () => {
    const bot = await newBot("Phrases");
    rmSync(join(home, "lookups"), { force: true });
    const [whole] = await run(bot, [{ title: "Grep", kind: "search", input: { pattern: "price", path: "/work" }, output: "a price\n".repeat(4_000) }]);
    const read = (await detail(bot, whole)).body;
    expect([read.tool, read.request.length, Boolean(read.result.text), Boolean(read.result.tail)], "setup: five texts").toEqual(["Grep", 2, true, true]);
    expect(readFileSync(join(home, "lookups"), "utf8")).toBe("x");
    // an answer too long to check is not held at all, and the step still says that there was one; a call that long has no detail
    const [long, huge] = await run(bot, [{ ...LS, output: "a b\n".repeat(100_000) }, { ...LS, input: { command: "ls notes", other: "a b\n".repeat(600_000) } }]);
    expect((await detail(bot, long)).body).toEqual({ kind: "command", tool: "Bash", request: [{ label: "command", commandString: true, value: { text: "ls notes" } }], tooLong: true });
    expect([huge.tool.kept, (await detail(bot, huge)).status]).toEqual([undefined, 404]);
  }, 90_000);

  it("a step that is stopped or killed leaves nothing, and neither does a finished one after a restart; its row still opens", async () => {
    const bot = await newBot("Stops"), shared = await newBot("Shared later");
    const [kept] = await run(bot, [LS]), [sharedRow] = await run(shared, [LS]);
    const live = async () => expect([(await detail(bot, kept)).status, (await detail(shared, sharedRow)).status], "the finished ones are there").toEqual([200, 200]);
    await live();
    writeFileSync(join(home, "shared"), shared.threadId);
    expect((await rows(shared)).map((one) => one.id), "setup: the owner still reads the shared conversation").toContain(sharedRow.id);
    expect((await detail(shared, sharedRow)).status, "a conversation other people read shows no details while the server still has them").toBe(404);
    writeFileSync(join(home, "shared"), "");
    await live();
    rmSync(join(home, "shared"));
    const open: Call = { title: "Bash", kind: "execute", input: { command: "sleep 'half-done words'" }, open: true };
    const stopped = async (end: () => Promise<unknown>) => {
      const before = (await rows(bot)).length;
      await send(bot, script([open], []));
      await expect.poll(async () => (await rows(bot)).length, { timeout: 30_000 }).toBeGreaterThan(before);
      await end();
    };
    await stopped(async () => { await must("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId }); await idle(bot); });
    const cut = (await rows(bot)).at(-1);
    expect(cut.id).not.toBe(kept.id); expect(cut.tool.kept).toBeUndefined();
    expect((await detail(bot, cut)).status, "a step that was stopped has none, before any restart").toBe(404);
    await live();
    onlyInherited("half-done words", "after the stop");
    await stopped(() => stop("SIGKILL"));
    onlyInherited("half-done words", "after the kill");
    const bots = JSON.parse(readFileSync(join(data(), "bots.json"), "utf8")), list = Array.isArray(bots) ? bots : bots.bots;
    list.find((one: Bot) => one.id === shared.id).tasks.find((task: Bot) => task.threadId === shared.threadId).sharedWork = { teamId: "11111111-1111-4111-8111-111111111111", createdAt: 1 };
    writeFileSync(join(data(), "bots.json"), JSON.stringify(bots));
    await boot();
    expect((await rows(shared)).map((one) => one.id), "setup: the owner still reads the shared conversation").toContain(sharedRow.id);
    expect((await detail(shared, sharedRow)).status, "a conversation other people read shows no details").toBe(404);
    // the row says that something was kept, so it opens and says that it is no longer there (step-detail-1028.dom)
    expect((await rows(bot)).find((one) => one.id === kept.id).tool).toMatchObject({ ok: true, kept: true });
    for (const row of await rows(bot)) expect((await detail(bot, row)).status).toBe(404);
  }, 120_000);

  it("a chat with 5,000 steps and a full store: a page of it carries none of the details, one opens at once, and after a restart none is left", async () => {
    const bot = await newBot("Many"), [first] = await run(bot, [{ ...LS, output: "result number 0" }]);
    writeFileAtomic(join(home, "many"), JSON.stringify({ threadId: bot.threadId, count: STEP_DETAIL_MAX - 1 }));
    await expect.poll(async () => { await rows(bot); return existsSync(join(home, "many.done")); }, { timeout: 60_000, interval: 250 }).toBe(true);
    const page = await must("GET", `/api/threads/${bot.threadId}/messages?limit=200`), steps = page.messages as any[];
    expect(JSON.stringify(page)).not.toContain("result number");
    expect(steps.map((row) => row.tool?.kept), "the page is the last 200 steps and nothing else").toEqual(Array.from({ length: 200 }, () => true));
    const at = performance.now(), last = await detail(bot, steps.at(-1));
    const opened = performance.now() - at;
    expect(last.body.result).toEqual({ text: "result number 4999" });
    const read = [];
    for (const row of steps) read.push((await detail(bot, row)).body.result.text);
    expect(read).toEqual(Array.from({ length: 200 }, (_, i) => `result number ${i + 4_800}`));
    // full: the first step is still one of the 5,000, and one more takes its place
    expect((await detail(bot, first)).body.result).toEqual({ text: "result number 0" });
    const [more] = await run(bot, [{ ...LS, output: "result number 5000" }]);
    expect((await detail(bot, more)).body.result).toEqual({ text: "result number 5000" });
    expect((await detail(bot, first)).status).toBe(404);
    console.info(`5,000 steps: one opens in ${opened.toFixed(1)} ms`);
    expect(opened).toBeLessThan(1_000);
    await stop("SIGTERM"); await boot();
    expect((await rows(bot)).at(-1).id).toBe(more.id);
    for (const row of [more, steps.at(-1)]) expect((await detail(bot, row)).status).toBe(404);
  }, 180_000);

  describe("a deletion that goes wrong halfway is told to the other windows exactly when it happened", () => {
    const sql = (text: string) => { const db = new DatabaseSync(join(data(), "messages.db")); try { db.exec("PRAGMA busy_timeout=5000"); db.exec(text); } finally { db.close(); } };
    /** The frames another window of the owner gets from `act`, up to a frame sent after it. */
    const heard = async (act: () => Promise<void>) => {
      const stream = await openSse(`${base}/api/events`, headers), mark = await newBot("Mark");
      try {
        await stream.until((frame) => frame.kind === "hello");
        await act();
        const name = `Mark ${Date.now()}`;
        await must("PATCH", `/api/bots/${mark.id}`, { name });
        await stream.until((frame) => frame.kind === "bot" && frame.bot?.name === name);
        return stream.frames as any[];
      } finally { stream.close(); }
    };

    it("a bot: its memory could not be closed, the bot is gone", async () => {
      const bot = await newBot("Half gone");
      sql(`INSERT OR IGNORE INTO memory_scopes VALUES('w-${bot.id}','bot','${bot.id}','[]',0); CREATE TRIGGER w_deny BEFORE INSERT ON memory_deny BEGIN SELECT RAISE(ABORT,'fixture: no room'); END`);
      let answer: any;
      const frames = await heard(async () => { try { answer = await api("DELETE", `/api/bots/${bot.id}`); } finally { sql("DROP TRIGGER w_deny"); } });
      expect(answer, "setup: deleted, with a warning").toMatchObject({ status: 200, body: { ok: true, warning: "fixture: no room" } });
      expect((await api("GET", `/api/bots/${bot.id}`)).status).toBe(404);
      expect(frames.filter((frame) => frame.kind === "bot.deleted").map((frame) => frame.botId)).toEqual([bot.id]);
    }, 90_000);

    it("a room: one of its chats could not be cleaned up, the room is gone", async () => {
      const bot = await newBot("Stays in the list"), { group } = await must("POST", "/api/groups", { name: "Half room", memberIds: [bot.id] });
      sql("CREATE TRIGGER w_room BEFORE INSERT ON memory_deny BEGIN SELECT RAISE(ABORT,'fixture: no room'); END");
      let answer: any;
      const frames = await heard(async () => { try { answer = await api("DELETE", `/api/groups/${group.id}`); } finally { sql("DROP TRIGGER w_room"); } });
      expect(answer.status, "setup: a later part failed").toBe(500);
      expect(((await must("GET", "/api/bots?messages=0")).groups as any[]).map((one) => one.id)).not.toContain(group.id);
      expect(frames.filter((frame) => frame.kind === "group.deleted").map((frame) => frame.groupId)).toEqual([group.id]);
    }, 90_000);

    it("a bot, a room and one chat of each: every window hears the id of every chat that is gone", async () => {
      const { bot, first } = await second("Told"), { group } = await must("POST", "/api/groups", { name: "Told room", memberIds: [bot.id] });
      const { group: two } = await must("POST", `/api/groups/${group.id}/tasks`, {});
      const other = await newBot("Told whole");
      const gone = (frames: any[]) => frames.filter((frame) => frame.kind === "thread.deleted").map((frame) => frame.threadId);
      expect(gone(await heard(async () => { await must("DELETE", `/api/bots/${bot.id}/tasks/${first}`); }))).toEqual([first]);
      expect(gone(await heard(async () => { await must("DELETE", `/api/groups/${group.id}/tasks/${two.threadId}`); }))).toEqual([two.threadId]);
      expect(gone(await heard(async () => { await must("DELETE", `/api/groups/${group.id}`); }))).toEqual([group.threadId]);
      expect(gone(await heard(async () => { await must("DELETE", `/api/bots/${other.id}`); }))).toEqual([other.threadId]);
    }, 90_000);

    const chats = async (bot: Bot) => ((await must("GET", `/api/bots/${bot.id}`)).bot.tasks as any[]).map((task) => task.threadId);
    const second = async (name: string) => {
      const bot = await newBot(name), first = bot.threadId;
      await run(bot, [LS]);
      await must("POST", `/api/bots/${bot.id}/tasks`, {});
      expect(await chats(bot), "setup: two chats").toHaveLength(2);
      return { bot, first };
    };
    it("a single chat that could not be deleted stays in every list", async () => {
      const { bot, first } = await second("Not gone");
      sql(`CREATE TRIGGER w_rows BEFORE DELETE ON messages WHEN OLD.thread_id='${first}' BEGIN SELECT RAISE(ABORT,'fixture: no room'); END`);
      const [row] = await rows({ ...bot, threadId: first });
      expect((await detail({ ...bot, threadId: first }, row)).status, "setup: its step has a detail").toBe(200);
      let answer: any;
      const frames = await heard(async () => {
        try { answer = await api("DELETE", `/api/bots/${bot.id}/tasks/${first}`); } finally { sql("DROP TRIGGER w_rows"); }
        await must("PATCH", `/api/bots/${bot.id}`, { name: "Not gone at all" });
      });
      expect(answer.status, "setup: nothing was deleted").toBe(500);
      expect(await chats(bot)).toContain(first);
      expect(await rows({ ...bot, threadId: first })).toHaveLength(1);
      expect((await detail({ ...bot, threadId: first }, row)).status, "and its step still opens").toBe(200);
      expect(frames.filter((frame) => frame.kind === "thread.deleted")).toEqual([]);
      const told = frames.filter((frame) => frame.kind === "bot" && frame.bot?.id === bot.id);
      expect(told.length, "setup: the other window heard of the bot").toBeGreaterThan(0);
      for (const frame of told) expect(frame.bot.tasks.map((task: any) => task.threadId)).toContain(first);
    }, 90_000);

    it("a single chat that is gone, though the list of bots could not be written after it", async () => {
      const { bot, first } = await second("Gone chat");
      let answer: any;
      const frames = await heard(async () => {
        writeFileSync(join(home, "no-list"), "");
        try { answer = await api("DELETE", `/api/bots/${bot.id}/tasks/${first}`); } finally { rmSync(join(home, "no-list")); }
      });
      expect(answer.status, "setup: a later part failed").toBe(500);
      expect(await chats(bot)).not.toContain(first);
      expect(frames.filter((frame) => frame.kind === "thread.deleted").map((frame) => frame.threadId)).toEqual([first]);
      const told = frames.filter((frame) => frame.kind === "bot" && frame.bot?.id === bot.id).at(-1);
      expect(told?.bot.tasks.map((task: any) => task.threadId)).toEqual(await chats(bot));
    }, 90_000);
  });

  it("many large steps that finish at once are looked through for forgotten words one at a time, in their order", async () => {
    const bot = await newBot("Large"), large = (n: number) => `result number ${n}\n${"a price\n".repeat(4_000)}`;
    const db = new DatabaseSync(join(data(), "messages.db"));
    try { db.exec("PRAGMA busy_timeout=5000"); noteForgottenPhrases(db, bot.id, Array.from({ length: 60 }, (_, i) => `q${"z".repeat(i + 2)}`)); } finally { db.close(); }
    rmSync(join(home, "scans"), { force: true });
    // they all end while something else writes to the database, so they are all waiting when it is free again
    const made = script(Array.from({ length: 10 }, (_, i) => ({ ...LS, input: { command: `ls notes ${i}` }, output: large(i) }))) as any[], gate = join(home, "all-end");
    await send(bot, [...made.slice(0, -1).map((one) => (one.update.sessionUpdate === "tool_call" ? one : { ...one, gate })), { ...made.at(-1), gate, at: 500 }]);
    await expect.poll(async () => (await rows(bot)).length, { timeout: 60_000 }).toBe(10);
    const writer = new DatabaseSync(join(data(), "messages.db"));
    try { writer.exec("PRAGMA busy_timeout=5000"); writer.exec("BEGIN IMMEDIATE"); writeFileSync(gate, ""); await new Promise((r) => setTimeout(r, 3_000)); writer.exec("ROLLBACK"); } finally { writer.close(); }
    await expect.poll(async () => (await rows(bot)).filter((row) => row.tool.ok === true).length, { timeout: 60_000 }).toBe(10); await idle(bot);
    // the rows are stored before the looks, so the last looks can still be under way
    await expect.poll(() => readFileSync(join(home, "scans"), "utf8").trim().split("\n").length, { timeout: 60_000 }).toBe(10);
    const scans = readFileSync(join(home, "scans"), "utf8").trim().split("\n").map((line) => line.split(" ").map(Number) as [number, number]);
    const turns = new Map<number, number>(); for (const [turn, ms] of scans) turns.set(turn, (turns.get(turn) ?? 0) + ms);
    console.info(`10 large steps, 60 phrase lengths: ${scans.length} scans in ${turns.size} turns of the event loop, the longest turn ${Math.max(...turns.values()).toFixed(0)} ms, one scan at most ${Math.max(...scans.map(([, ms]) => ms)).toFixed(0)} ms`);
    const got = await rows(bot);
    expect(got.map((row) => row.tool.kept)).toEqual(Array.from({ length: 10 }, () => true));
    const read = []; for (const row of got) read.push((await detail(bot, row)).body.result.text.split("\n")[0]);
    expect(read).toEqual(Array.from({ length: 10 }, (_, i) => `result number ${i}`));
    expect([scans.length, turns.size], "never two in one turn").toEqual([10, 10]);
  }, 120_000);

  it.each(["SIGTERM", "SIGKILL"] as const)("a %s while slow looks for forgotten words still wait: the reply and every finished step are there after the start, once", async (signal) => {
    const bot = await newBot("Quit"), said = `The heron count is ${signal}.`;
    const db = new DatabaseSync(join(data(), "messages.db"));
    try { db.exec("PRAGMA busy_timeout=5000"); noteForgottenPhrases(db, bot.id, Array.from({ length: 60 }, (_, i) => `q${"z".repeat(i + 2)}`)); } finally { db.close(); }
    rmSync(join(home, "scans"), { force: true });
    const steps = script(Array.from({ length: 12 }, (_, i) => ({ ...LS, input: { command: `ls notes ${i}` }, output: `result number ${i}\n${"a price\n".repeat(4_000)}` }))) as any[];
    await send(bot, [...steps.slice(0, -1), { at: 0, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: said } } }, steps.at(-1)]);
    // received: the end of the turn, which follows the reply, is in the server's own log of what the engine sent; what an answer that has
    // come in takes to be stored is far less than one look
    const log = join(data(), "events", `${bot.threadId}.ndjson`), received = () => existsSync(log) && readFileSync(log, "utf8").includes('"type":"turn.completed"');
    for (const deadline = Date.now() + 60_000; !received();) { if (Date.now() > deadline) throw new Error("setup: the reply never came"); await new Promise((r) => setTimeout(r, 5)); }
    await new Promise((r) => setTimeout(r, 300));
    await stop(signal);
    expect(readFileSync(join(home, "scans"), "utf8").trim().split("\n").length, "setup: some still waited").toBeLessThan(12);
    await boot();
    // a quit within the moment a finished turn takes to be put away adds this line below its reply, on 88f180f5f1 too, with nothing slow
    const { messages } = await page(bot), made = messages.filter((row) => row.kind === "activity" && !row.tool.notice && row.tool.name !== "stopped: Murage closed while this was running");
    expect(messages.filter((row) => row.text === said)).toHaveLength(1);
    expect(made.map((row) => [row.tool.ok, row.tool.kept])).toEqual(Array.from({ length: 12 }, () => [true, true]));
    for (const row of [made[0], made.at(-1)]) expect((await detail(bot, row)).status, "its row says that the details are no longer kept").toBe(404);
  }, 120_000);

  it("a deleted bot's or room's details go when it leaves the list, also when a later part of the deletion fails", () => {
    const url = (file: string) => JSON.stringify(pathToFileURL(join(SERVER, file)).href), own = join(home, "delete-home");
    mkdirSync(own);
    writeFileSync(join(home, "delete.mjs"), `
      const { Store } = await import(${url("store.ts")}); const { database } = await import(${url("database.ts")}); const { runStepDetails } = await import(${url("step-detail.ts")});
      const store = new Store(() => ({ instanceId: "fixture", model: "fake-acp-model" }));
      const [bot, other] = ["Goes", "Stays"].map((name) => store.createBot({ name, modelSelection: { instanceId: "fixture", model: "fake-acp-model" } }));
      const second = store.createTask(bot.id, "Second", false), room = store.createGroup("Room", [other.id]);
      const threads = [...new Set([...store.bot(bot.id).tasks.map((task) => task.threadId), other.threadId, room.threadId])];
      const details = runStepDetails(${JSON.stringify(own)});
      for (const threadId of threads) { const at = { threadId, turnId: "t", itemId: "i" }; details.called(at, { tool: "Bash", input: {} }); details.start(at, "m", () => ({ kind: "command", request: [] })); details.finish(at, "m", (one) => one); }
      const has = () => threads.map((threadId) => Boolean(details.read(threadId, "m"))), before = has();
      database().prepare("INSERT INTO memory_scopes VALUES('w-scope','bot',?,'[]',0)").run(bot.id);
      database().exec("CREATE TRIGGER w_deny BEFORE INSERT ON memory_deny BEGIN SELECT RAISE(ABORT,'fixture: no room'); END");
      let failed = ""; try { store.deleteBot(bot.id); } catch (error) { failed = error.message; }
      const after = has();
      database().exec("ALTER TABLE project_member_state RENAME COLUMN group_id TO moved");
      let roomFailed = ""; try { store.deleteGroup(room.id); } catch (error) { roomFailed = error.message; }
      console.log("ANSWER " + JSON.stringify({ before, failed, listed: store.bots.map((one) => one.name), after, roomFailed, rooms: store.groups.length, last: has() }));
      process.exit(0);`);
    const ran = spawnSync(process.execPath, [join(home, "delete.mjs")], { cwd: join(SERVER, ".."), encoding: "utf8", env: { PATH: process.env.PATH, HOME: own, USERPROFILE: own, NODE_ENV: "test" }, timeout: 60_000 });
    const answer = /^ANSWER (.+)$/m.exec(ran.stdout)?.[1];
    expect(answer, ran.stderr.slice(-2000)).toBeTruthy();
    expect(JSON.parse(answer!)).toEqual({ before: [true, true, true, true], failed: "fixture: no room", listed: ["Stays"], after: [false, false, true, true], roomFailed: "no such column: group_id", rooms: 0, last: [false, false, true, false] });
  }, 90_000);

  const recovery = (...args: string[]) => {
    const ran = spawnSync(process.execPath, [join(SERVER, "../scripts/installation-recovery.ts"), ...args], { cwd: join(SERVER, ".."), encoding: "utf8", env: { PATH: process.env.PATH, HOME: home, NODE_ENV: "test" }, timeout: 120_000 });
    if (ran.status !== 0) throw new Error(`${args[0]}: ${ran.stderr.slice(0, 1500)}`);
    return JSON.parse(ran.stdout);
  };
  it.each<[string, { instanceId: string; model: string }, { file: boolean; result: boolean }]>([
    ["Claude", { instanceId: "claude", model: "claude-sonnet-5" }, { file: true, result: false }],
    ["Codex", { instanceId: "codex", model: "gpt-5.5" }, { file: false, result: true }],
    ["Fuigo", { instanceId: "fixture", model: "fake-acp-model" }, { file: true, result: true }],
  ])("%s: what a step was asked and answered is nowhere on the disk, not after the turn, a restart, an export or a backup", async (engine, modelSelection, has) => {
    const bot = await newBot(`Disk ${engine}`);
    await must("PATCH", `/api/bots/${bot.id}`, { modelSelection });
    const purpose = "Find the otter drawings";
    const withPurpose = [STEPS[0]!, { ...STEPS[1]!, input: { command: COMMAND, description: purpose } }];
    writeFileSync(join(home, "script.json"), JSON.stringify(script(withPurpose)));
    writeFileSync(join(home, "claude-steps.json"), JSON.stringify({ messages: withPurpose.map(({ title, input }) => [{ tool: title, input }]) }));
    await must("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "__fixture_permission_tool__" });
    await expect.poll(async () => (await rows(bot)).filter((row) => row.tool.kept).length, { timeout: 60_000 }).toBeGreaterThanOrEqual(has.file ? 2 : 1); await idle(bot);
    const read = JSON.stringify(await Promise.all((await rows(bot)).map(async (row) => (await detail(bot, row)).body)));
    expect([read.includes(FILE), read.includes(COMMAND), read.includes(RESULT)], "setup: the open step shows them").toEqual([has.file, true, has.result]);
    const words = [FILE, RESULT, purpose];
    const nowhere = (when: string, dir = data()) => {
      for (const one of words) expect(holding(one, dir), `${one} ${when}`).toEqual([]);
      onlyInherited(COMMAND, when, dir);
      expect(holding("step-details", dir), when).toEqual([]);
    };
    expect.soft(read.includes(purpose)).toBe(engine !== "Codex");
    nowhere("after the turn");
    const exported = await fetch(`${base}/api/threads/${bot.threadId}/export`, { headers });
    expect(exported.status, "setup: the export").toBe(200);
    const text = await exported.text();
    for (const one of words) expect(text, "the export").not.toContain(one);
    const titles = (await rows(bot)).map((row) => row.tool.name as string).filter((name) => name.includes(COMMAND));
    expect(text.split("\n").filter((line) => line.includes(COMMAND)), "the export has the command as the title of its row, as in 1.0.26, and nowhere else").toEqual(titles.map((name) => `> ${name}`));
    nowhere("after the export");
    await stop("SIGTERM");
    nowhere("after the stop");
    const archive = join(home, `${engine}.zip`), out = join(home, `${engine}-backup`);
    recovery("backup", "--data-dir", data(), "--output", archive);
    expect(spawnSync("unzip", ["-q", archive, "-d", out], { encoding: "utf8" })).toMatchObject({ status: 0 });
    expect(holding(`Disk ${engine}`, out).length, "setup: the backup holds the bot").toBeGreaterThan(0);
    nowhere("in the backup", out);
    await boot();
    nowhere("after the restart");
    for (const row of await rows(bot)) expect((await detail(bot, row)).status).toBe(404);
  }, 240_000);

  it("a start removes the file an unreleased build left, and a restored folder has no details", async () => {
    const bot = await newBot("Backup");
    const [row] = await run(bot, [LS]);
    await stop("SIGTERM");
    for (const name of ["step-details.db", "step-details.db-wal", "step-details.db-shm"]) writeFileSync(join(data(), name), "numbat words");
    await boot();
    expect(holding("numbat words")).toEqual([]);
    await stop("SIGTERM");
    const archive = join(home, "backup.zip"), { sha256 } = recovery("backup", "--data-dir", data(), "--output", archive);
    recovery("restore", "--data-dir", data(), "--archive", archive, "--sha256", sha256);
    recovery("activate", "--data-dir", data(), "--review-hash", recovery("review", "--data-dir", data()).reviewHash, "--acknowledge-notice", "yes");
    await boot();
    expect((await rows(bot)).some((one) => one.id === row.id)).toBe(true);
    expect((await detail(bot, row)).status).toBe(404);
  }, 240_000);
});

const labels = (bot: Bot, list: { id: string }[], as = headers) =>
  api("GET", `/api/threads/${bot.threadId}/step-labels?ids=${list.map(row => row.id).join(",")}`, undefined, as);
