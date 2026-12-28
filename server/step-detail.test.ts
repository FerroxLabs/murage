// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.28 step details: what may be kept (step-detail-fields.ts) and for how long (step-detail.ts). The real server is step-detail-api.test.ts.
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { admitAutoRetry, newForgetStamp, withForgetStamp } from "./memory/forget-stamp.ts";
import { acpStepCall, CHECK_MAX, detailOfCall, knownTool, textsOf, untouched, withResult, type StepCall } from "./step-detail-fields.ts";
import { runStepDetails, STEP_DETAIL_MAX, STEP_DETAIL_MAX_BYTES, StepDetailStore } from "./step-detail.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import type { StepDetail } from "../shared/step-detail.ts";

const stamp = (name: string, namespace = "fuigo_build") => ({ version: 1, namespace, name });
/** What a driver's call keeps: nothing for a call it has no name for. */
const kept = (call: StepCall | undefined) => call && detailOfCall(call);
const fields = (detail: StepDetail | undefined) => detail && Object.fromEntries(detail.request.map(({ label, value }) => [label, value.text]));
// put together here, so no key-like text stands in the file
const KEY = ["sk", "live", "4eC39HqLyjWDarjtT1zdp7dc"].join("_");
const TOKEN = ["q7Rt2Kx9Lm4N", "b8Vc3Zw6Hp5J", "d1Fg0Sy2"].join("");

describe("what a detail may hold", () => {
  it.each<[string, StepCall, string, Record<string, string>]>([
    ["read", { tool: "Read", input: { file_path: "/work/a.md", limit: 5 } }, "read", { file: "/work/a.md" }],
    ["list", { tool: "Glob", input: { pattern: "*.md", path: "/work" } }, "list", { folder: "/work", words: "*.md" }],
    ["search", { tool: "Grep", input: { pattern: "price", path: "/work", output_mode: "content" } }, "search", { words: "price", folder: "/work" }],
    ["web search", { tool: "WebSearch", input: { query: "tide tables" } }, "webSearch", { words: "tide tables" }],
    ["web page", { tool: "WebFetch", input: { url: "https://user:pw@example.com/a/b?token=1#x", prompt: "sum it up" } }, "webPage", { page: "https://example.com/a/b" }],
    ["write", { tool: "Write", input: { file_path: "/work/a.md", content: "hello" } }, "write", { file: "/work/a.md", text: "hello" }],
    ["edit", { tool: "Edit", input: { file_path: "/work/a.md", old_string: "a", new_string: "b", replace_all: true } }, "edit", { file: "/work/a.md", before: "a", after: "b" }],
    ["edit, Codex", { tool: "apply_patch", input: { changes: [{ path: "a.md", kind: "update", diff: "-a\n+b" }] } }, "edit", { file: "a.md", change: "-a\n+b" }],
    ["command", { tool: "Bash", input: { command: "ls -la", description: "list" } }, "command", { command: "ls -la" }],
    ["command, Codex", { tool: "shell", input: { command: ["git", "status"], cwd: "/work" } }, "command", { command: "git status", folder: "/work" }],
    ["page a Codex search opened", { tool: "web_search", input: { type: "openPage", url: "https://example.com/a?q=1" } }, "webPage", { page: "https://example.com/a" }],
    ["command, its words name a server file", { tool: "shell", input: { command: "cat __init__.py mcp.json" } }, "command", { command: "cat __init__.py mcp.json" }],
    ["read, an ACP engine's stamp", acpStepCall(stamp("read_file"), { target_file: "/work/a.md" })!, "read", { file: "/work/a.md" }],
    ["command, inside an ACP engine's wrapper", acpStepCall(stamp("use_tool"), { variant: "UseTool", tool_name: "run_terminal_cmd", tool_input: { command: "ls" } })!, "command", { command: "ls" }],
  ])("%s keeps its named fields and nothing else", (_name, call, kind, want) => {
    const detail = detailOfCall(call);
    expect(detail?.kind).toBe(kind);
    expect(detail?.tool, "the name as the engine wrote it").toBe(call.tool);
    expect(fields(detail)).toEqual(want);
  });
  it("an app action keeps the app and the operation names, never what was sent", () => {
    const input = { tools: [{ tool_slug: "GMAIL_SEND_EMAIL", arguments: { body: "private words" } }] };
    const detail = detailOfCall({ tool: "mcp__composio__COMPOSIO_MULTI_EXECUTE_TOOL", input });
    expect(detail).toEqual({ kind: "app", tool: "GMAIL_SEND_EMAIL", request: [{ label: "app", value: { text: "Gmail" } }] });
    expect(withResult(detail!, "private answer")).toEqual(detail);
    expect(kept(acpStepCall(stamp("use_tool"), { tool_name: "composio__COMPOSIO_MULTI_EXECUTE_TOOL", tool_input: input }))).toEqual(detail);
    expect(detailOfCall({ tool: "mcp__acme__COMPOSIO_MULTI_EXECUTE_TOOL", input }), "another server's tool of that name").toBeUndefined();
    expect(detailOfCall({ tool: "mcp__composio__COMPOSIO_SEARCH_TOOLS", input }), "a lookup is no action").toBeUndefined();
  });
  it.each<[string, StepCall | undefined]>([
    ["typing into a page", { tool: "browser_type", input: { text: "hunter2" } }],
    ["typing into a page, as a command", { tool: "browser_type", input: { command: "hunter2" } }],
    ["typing into a phone", { tool: "mcp__phone__type_text", input: { text: "hunter2" } }],
    ["typing into a computer", { tool: "computer", input: { action: "type", text: "hunter2" } }],
    ["an unknown tool", { tool: "widget_poke", input: { path: "hunter2", command: "hunter2" } }],
    ["an added server's tool, by prefix", { tool: "mcp__acme__read", input: { path: "a.md" } }],
    ["an added server's tool, by server and tool", { tool: "acme__read", input: { path: "a.md" } }],
    ["an added server's tool, its two names together a known one", { tool: "web__search", input: { query: "hunter2" } }],
    ["the same, by path", { tool: "web/search", input: { query: "hunter2" } }],
    ["an added server's tool, by path", { tool: "acme/read", input: { path: "a.md" } }],
    ["an added server's tool, by words", { tool: "read (acme MCP Server)", input: { path: "a.md" } }],
    ["words that begin with a tool's name", { tool: "Read a.md", input: { path: "a.md" } }],
    ["an ACP call without a stamp", acpStepCall(undefined, { command: "hunter2" })],
    ["an ACP stamp of another version", acpStepCall({ ...stamp("bash"), version: 2 }, { command: "hunter2" })],
    ["an ACP stamp of an unknown tool", acpStepCall(stamp("widget_poke"), { path: "a.md" })],
    ["an ACP stamp of an added server", acpStepCall(stamp("read", "acme"), { path: "a.md" })],
    ["an ACP wrapper around an added server's tool", acpStepCall(stamp("use_tool"), { tool_name: "acme__bash", tool_input: { command: "hunter2" } })],
    ["an ACP wrapper that names no tool", acpStepCall(stamp("use_tool"), { command: "hunter2" })],
    ["input to a running command", { tool: "write_stdin", input: { chars: "hunter2" } }],
    ["the plan", { tool: "TodoWrite", input: { todos: [] } }],
    ["a kind without its field", { tool: "Read", input: { other: "a.md" } }],
    ["no input", { tool: "Bash", input: undefined }],
    ["a getter on the prototype", { tool: "Read", input: Object.create({ file_path: "a.md" }) }],
  ])("%s keeps nothing", (_name, call) => { expect(kept(call)).toBeUndefined(); });
  it.each([
    ["a key in a command", `curl -H "Authorization: Bearer ${KEY}" https://example.com`],
    ["a password as curl takes it", ["curl", "-u", "alice:Cli8Pw3ZmQvB", "https://example.com"].join(" ")],
    ["a word masked before", "echo «redacted»"],
    ["dots", "echo ••••••"],
    ["an assignment", `API_TOKEN=${KEY} ./run.sh`],
    ["a long random word", `use ${TOKEN}`],
    ["sshpass", "sshpass -p plainword ssh box"],
    ["mysql, joined", "mysql -u root -pplainword shop"],
    ["mysqldump behind a path", "cd /x && /usr/bin/mysqldump --all -p plainword"],
    ["redis-cli", "redis-cli -h box -a plainword ping"],
    ["docker login", "docker login -u me -p plainword"],
    ["an archive", "7z x -pplainword a.7z"],
  ])("%s: the step keeps nothing, not even its other fields", (_name, command) => {
    expect(untouched(command)).toBe(false);
    expect(detailOfCall({ tool: "Bash", input: { command, cwd: "/work" } })).toBeUndefined();
  });
  it.each(["mkdir -p a/b", "docker run -p 80:80 web", "mysql -u root shop", "cp -a a b", "tar -xzf a.tgz && mkdir -p out", "git log -p -- mysql.md", "unzip a.zip; mkdir -p b", "grep -w ldapserver a.md"])("%s is a command like any other", (command) => {
    expect(fields(detailOfCall({ tool: "Bash", input: { command } }))).toEqual({ command });
  });
  it("the check of a long text ends soon, whatever stands in it", () => {
    for (const text of ["mysql ".repeat(40_000), "docker login ".repeat(18_000), `${"a -".repeat(80_000)}`]) {
      const at = performance.now(); untouched(text);
      expect(performance.now() - at).toBeLessThan(5_000);
    }
  });
  it("the tool's name is one of the texts a kept detail is checked by", () => {
    expect(textsOf({ kind: "command", tool: TOKEN, request: [] })).toEqual([TOKEN]);
    expect(knownTool(TOKEN)).toBe(false);
  });
  it("a masked value in the result takes the request with it, wherever it stands", () => {
    const detail = detailOfCall({ tool: "Bash", input: { command: "cat notes.txt" } })!;
    const lines = Array.from({ length: 900 }, (_, i) => `line ${i} of the notes`);
    expect(withResult(detail, lines.join("\n"))?.result?.left).toBeGreaterThan(1);
    lines[450] = `token=${KEY}`; // in the part that would be cut out
    expect(withResult(detail, lines.join("\n"))).toBeUndefined();
    expect(withResult(detail, JSON.stringify({ user: "a", password: "plain words" }))).toBeUndefined();
  });
  it("a long text keeps its first and last lines whole and says how many are missing", () => {
    const detail = detailOfCall({ tool: "Bash", input: { command: "make" } })!;
    const lines = Array.from({ length: 4_000 }, (_, i) => `row ${i} é`);
    const result = withResult(detail, { stdout: lines.join("\n"), stderr: "" })!.result!;
    const kept = [...result.text.split("\n"), ...result.tail!.split("\n")];
    expect(kept.length + result.left!).toBe(4_000);
    expect(result.text.split("\n")).toEqual(lines.slice(0, result.text.split("\n").length));
    expect(result.tail!.split("\n")).toEqual(lines.slice(-result.tail!.split("\n").length));
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(20 * 1024);
    const oneLine = withResult(detail, "é".repeat(30_000))!.result!;
    expect(oneLine.text + oneLine.tail).not.toContain("\ufffd");
  });
  it("a result too long to check is not kept, and says so", () => {
    const detail = detailOfCall({ tool: "Bash", input: { command: "make" } })!;
    expect(withResult(detail, "a b\n".repeat(CHECK_MAX))).toEqual({ ...detail, tooLong: true });
  });
  it.each([
    ["a text", "out"], ["text blocks", [{ type: "text", text: "out" }, { type: "image", data: "x" }]], ["ACP blocks", [{ type: "content", content: { type: "text", text: "out" } }]],
    ["Codex", { exitCode: 0, aggregatedOutput: "out" }], ["an output field", { output: "out", other: "hidden" }],
  ])("the result is read from %s", (_name, result) => {
    expect(withResult(detailOfCall({ tool: "Bash", input: { command: "ls" } })!, result)?.result).toEqual({ text: "out" });
  });
  it("an unknown shape of result shows none", () => {
    const detail = detailOfCall({ tool: "Bash", input: { command: "ls" } })!;
    expect(withResult(detail, { secretish: "words" })).toEqual(detail);
  });
});

const dirs: string[] = [];
afterEach(async () => { vi.useRealTimers(); for (const dir of dirs.splice(0)) await removeTempDir(dir); });
const folder = () => { const dir = mkdtempSync(join(tmpdir(), "step-detail-")); dirs.push(dir); return dir; };
const body = (text: string): StepDetail => ({ kind: "command", request: [{ label: "command", value: { text } }] });
const at = (threadId: string, itemId: string) => ({ threadId, turnId: "turn", itemId });
const begin = (store: StepDetailStore, thread: string, id: string, text: string) => { store.called(at(thread, id), { tool: "Bash", input: {} }); store.start(at(thread, id), id, () => body(text)); };
const end = (store: StepDetailStore, thread: string, id: string) => store.finish(at(thread, id), id, (detail) => detail);
const keep = (store: StepDetailStore, thread: string, id: string, text: string) => { begin(store, thread, id, text); return end(store, thread, id); };

describe("how long a detail stays", () => {
  it("a step is there once it ended, and one its turn left open is not", () => {
    const store = new StepDetailStore();
    begin(store, "a", "1", "half done");
    expect(store.read("a", "1")).toBeUndefined();
    store.endTurn("a", "turn");
    expect(end(store, "a", "1")).toBe(false);
    expect(keep(store, "a", "2", "ls")).toBe(true);
    expect(textsOf(store.read("a", "2")!)).toEqual(["ls"]);
    expect(store.read("b", "2")).toBeUndefined();
  });
  it("a call is its own turn's, holds what its driver handed over, and an unknown tool is not held at all", () => {
    const store = new StepDetailStore(), made: unknown[] = [];
    const run = (turnId: string, tool: string, answer: string) => {
      const where = { threadId: "a", turnId, itemId: "same" };
      store.called(where, { tool, input: turnId });
      return { where, answer };
    };
    const one = run("t1", "Bash", "first"), two = run("t2", "Bash", "second"), other = run("t3", "widget_poke", "third");
    for (const { where, answer } of [two, one, other]) { store.start(where, where.turnId, (call) => { made.push(call); return body(String(call.input)); }); store.returned(where, answer); }
    expect(made).toEqual([{ tool: "Bash", input: "t2" }, { tool: "Bash", input: "t1" }]);
    const ended = [one, two, other].map(({ where }) => store.finish(where, where.turnId, (detail, result) => ({ ...detail, result: { text: String(result) } })));
    expect(ended).toEqual([true, true, false]);
    expect(store.read("a", "t1")).toEqual({ ...body("t1"), result: { text: "first" } });
    expect(store.read("a", "t2")).toEqual({ ...body("t2"), result: { text: "second" } });
  });
  it("a slow look for forgotten words holds up nothing: one in a turn, in their order, and no detail is read before its own", async () => {
    const store = new StepDetailStore(), looked: string[] = [], rest = () => new Promise((done) => setTimeout(done, 5));
    const later = (id: string, look = () => true) => { begin(store, "a", id, id); return store.finish(at("a", id), id, (one) => one, () => { looked.push(id); return look(); }); };
    for (const id of ["1", "2", "3", "4", "5"]) expect(later(id, () => { if (id === "3") throw new Error("no database"); return id !== "2"; })).toBe(true);
    expect(looked).toEqual([]);
    expect([store.read("a", "4"), looked]).toEqual([body("4"), ["4"]]);
    const together: number[] = [];
    while (looked.length < 5) { const before = looked.length; await new Promise((done) => setImmediate(done)); together.push(looked.length - before); }
    expect(Math.max(...together), "never two in one turn").toBe(1);
    expect(looked).toEqual(["4", "1", "2", "3", "5"]);
    expect(["1", "2", "3", "4", "5"].map((id) => Boolean(store.read("a", id))), "one that says such words, or could not be looked through, is not kept").toEqual([true, false, false, true, true]);
    // what goes while it waits is not looked through any more
    later("6"); store.drop("a"); later("7"); store.clear();
    for (let i = 0; i < 4; i++) await rest();
    expect([looked.length, store.read("a", "6"), store.read("a", "7")]).toEqual([5, undefined, undefined]);
  });
  it("nothing is written, a restart starts with none, and the file an unreleased build left goes, that one only", () => {
    const dir = folder(), left = ["step-details.db", "step-details.db-shm", "step-details.db-wal"], others = ["messages.db", "messages.db-wal", "my-step-details.db", "step-details.db.txt"];
    for (const name of [...left, ...others]) writeFileSync(join(dir, name), "words");
    const store = runStepDetails(dir);
    expect(readdirSync(dir).sort()).toEqual(others.sort());
    keep(store, "a", "1", "ls");
    expect(readdirSync(dir).sort()).toEqual(others.sort());
    expect(runStepDetails(dir).read("a", "1")).toBeUndefined();
  });
  it("a deleted chat takes its own, a step that runs included; a Forget takes all", () => {
    const store = new StepDetailStore();
    keep(store, "a", "1", "of a"); begin(store, "a", "2", "of a"); keep(store, "b", "1", "of b"); begin(store, "b", "2", "of b");
    store.drop("a");
    expect([store.read("a", "1"), end(store, "a", "2")]).toEqual([undefined, false]);
    expect(store.read("b", "1")).toEqual(body("of b"));
    store.clear();
    store.returned(at("b", "2"), "late answer");
    expect([store.read("b", "1"), end(store, "b", "2")]).toEqual([undefined, false]);
  });
  it.each([["count", STEP_DETAIL_MAX, "x"], ["memory", 1_000, "x".repeat(STEP_DETAIL_MAX_BYTES / 2 / 1_000 - 100)]])("over the limit in %s the oldest go first, only as many as it takes", (_name, fits, text) => {
    const store = new StepDetailStore(), more = Math.ceil(fits / 10);
    for (let i = 0; i < fits * 2; i++) keep(store, "a", `${i}`, text);
    const left = Array.from({ length: fits * 2 }, (_, i) => i).filter((i) => store.read("a", `${i}`));
    expect(left).toEqual(Array.from({ length: left.length }, (_, i) => fits * 2 - left.length + i));
    expect(left.length).toBeGreaterThanOrEqual(fits); expect(left.length).toBeLessThan(fits + more);
  });

  const coded = (message: string, status?: number) => Object.assign(new Error(message), status === undefined ? {} : { status });
  // MAIN's ruling for r5: whatever a Forget answers, it has taken every detail
  it.each<[string, Error | undefined]>([
    ["is done", undefined], ["finds no such item", coded("MEMORY_NOT_FOUND")], ["finds a changed item", coded("MEMORY_CHANGED", 409)], ["is not the owner's to make", coded("MEMORY_FORGET_OWNER_ONLY", 403)],
    ["is rolled back whole", coded("MEMORY_FORGET_NOT_STARTED: disk full. Nothing was forgotten.", 500)], ["is cut short", coded("MEMORY_FORGET_CORE_LEFT", 500)],
    ["leaves the notebook", coded("MEMORY_NOTEBOOK_NOT_CLEANED", 503)], ["fails in an unknown way", coded("disk I/O error")],
  ])("a Forget that %s takes every detail: before it deletes anything, and again what came while it worked, before it is told", async (_name, error) => {
    const store = runStepDetails(folder()), db = new DatabaseSync(":memory:"), seen: unknown[] = [];
    keep(store, "a", "1", "ls");
    const run = () => { seen.push(store.read("a", "1")); keep(store, "a", "2", "meanwhile"); if (error) throw error; return "done"; };
    const answer = withForgetStamp(() => db, run, () => { seen.push(store.read("a", "2")); });
    if (error) await expect(answer).rejects.toBe(error); else expect(await answer).toBe("done");
    expect(seen).toEqual([undefined, undefined]);
    expect([store.read("a", "1"), store.read("a", "2")]).toEqual([undefined, undefined]);
  });
  it("a Forget that is refused before its own work takes them too: no stamp could be written, or a send does not settle", async () => {
    const store = runStepDetails(folder()), db = new DatabaseSync(":memory:");
    keep(store, "a", "1", "ls");
    await expect(withForgetStamp(() => { throw new Error("no database"); }, () => "done", () => {})).rejects.toThrow("MEMORY_FORGET_NOT_STARTED");
    expect(store.read("a", "1")).toBeUndefined();
    vi.useFakeTimers();
    const release = admitAutoRetry(newForgetStamp(db), () => db)!;
    keep(store, "a", "1", "ls");
    const refused = expect(withForgetStamp(() => db, () => "done", () => {})).rejects.toThrow("MEMORY_FORGET_NOT_STARTED");
    await vi.advanceTimersByTimeAsync(30_000);
    await refused; release();
    expect(store.read("a", "1")).toBeUndefined();
  });

  it("a call too large to have a detail is not held, whatever part of it is large", () => {
    const store = new StepDetailStore(), made: string[] = [], long = "x".repeat(3 * 1024 * 1024);
    for (const [id, input] of Object.entries({ text: { command: long }, deep: { command: "ls", other: [{ more: [long] }] }, many: { command: "ls", other: Array.from({ length: 300_000 }, () => 1) }, small: { command: "ls" } })) {
      store.called(at("a", id), { tool: "Bash", input });
      store.start(at("a", id), id, () => { made.push(id); return body("ls"); });
    }
    expect(made).toEqual(["small"]);
  });
  it("a long answer is held as the fact that it was long, and only the words of any answer", () => {
    const store = new StepDetailStore(), got: unknown[] = [], detail = detailOfCall({ tool: "Bash", input: { command: "make" } })!;
    for (const answer of [{ aggregatedOutput: "a b\n".repeat(CHECK_MAX), other: "x" }, [{ type: "text", text: "out" }, { type: "image", data: "x".repeat(1_000_000) }]]) {
      store.called(at("a", "1"), { tool: "Bash", input: { command: "make" } });
      store.start(at("a", "1"), "1", () => detail);
      store.returned(at("a", "1"), answer);
      store.finish(at("a", "1"), "1", (one, result) => { got.push(String(JSON.stringify(result)).length < 100); return withResult(one, result); });
      got.push(store.read("a", "1"));
    }
    expect(got).toEqual([true, { ...detail, tooLong: true }, true, { ...detail, result: { text: "out" } }]);
  });
  it("calls that wait for their row or their end count in the same memory: never more than the limit, the oldest go first", () => {
    const store = new StepDetailStore(), text = "x".repeat(250_000), made: number[] = [], fits = Math.floor(STEP_DETAIL_MAX_BYTES / (text.length * 2));
    keep(store, "a", "kept", "ls");
    for (let i = 0; i < 200; i++) store.called(at("a", `${i}`), { tool: "Bash", input: { command: text } });
    expect(store.read("a", "kept"), "the finished ones are older").toBeUndefined();
    for (let i = 0; i < 200; i++) store.start(at("a", `${i}`), `${i}`, () => { made.push(i); return body("ls"); });
    expect(made).toEqual(Array.from({ length: made.length }, (_, i) => 200 - made.length + i));
    expect(made.length).toBeLessThanOrEqual(fits); expect(made.length).toBeGreaterThan(fits - 2);
    // the same for what they answered
    for (const i of made) store.returned(at("a", `${i}`), text);
    for (let i = 200; i < 250; i++) { store.called(at("a", `${i}`), { tool: "Bash", input: {} }); store.start(at("a", `${i}`), `${i}`, () => body("ls")); store.returned(at("a", `${i}`), text); }
    let left = 0;
    for (let i = 0; i < 250; i++) if (store.finish(at("a", `${i}`), `${i}`, (one) => one)) left++;
    expect(left).toBeLessThanOrEqual(fits); expect(left).toBeGreaterThan(fits - 2);
    // and nothing is left behind in the count, however a call ends: a finished step is not pushed out by calls that are gone
    keep(store, "b", "0", "ls");
    for (const gone of [() => store.endTurn("a", "turn"), () => store.drop("a"), (i: string) => end(store, "a", i), (i: string) => store.start(at("a", i), i, () => undefined)]) {
      for (let i = 0; i < 100; i++) { store.called(at("a", `${i}`), { tool: "Bash", input: { command: text } }); store.returned(at("a", `${i}`), text); gone(`${i}`); }
    }
    expect(store.read("b", "0")).toEqual(body("ls"));
  });
});
