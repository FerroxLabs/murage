// SPDX-License-Identifier: AGPL-3.0-or-later
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { fakeHostDescriptorSource } from "./testing/fake-host-descriptor.ts";
import { LEDGER_REFUSAL_LINE } from "./ledger-refusal-line.ts";
import { TURN_STOPPED_DESKTOP_ACTION_NOTE } from "./turn-outcome.ts";

// The same script stands in for a room tool. Rooms have no host screen mount.
const driverSource = `
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const dir = process.env.FIXTURE_DIR ?? process.argv[2];
const log = text => appendFileSync(dir + "/steps", text + "\\n");
const tools = process.env.FIXTURE_DIR ? ["list_windows", "bring_to_front", "get_window_state", "drag"] : ["hold"];
createInterface({ input: process.stdin }).on("line", async line => {
  const { id, method, params } = JSON.parse(line);
  if (method === "notifications/cancelled") {
    writeFileSync(dir + "/cancelled", String(Date.now()));
    log("cancel " + params.requestId);
  }
  if (id === undefined) return;
  if (method === "stop" && existsSync(dir + "/confirm")) {
    log("stop " + id);
    writeFileSync(dir + "/ack", String(Date.now()));
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result: { stopped: true } }) + String.fromCharCode(10));
    return;
  }
  let result = method === "stop" ? { stopped: false } : { content: [{ type: "text", text: "done" }] };
  if (method === "initialize") result = { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } };
  if (method === "tools/list") result = { tools: tools.map(name => ({ name, description: name, inputSchema: { type: "object" } })) };
  if (method === "tools/call") {
    log(params.name + " " + id);
    if (params.name === "drag" && existsSync(dir + "/confirm") && !existsSync(dir + "/ack")) {
      while (existsSync(dir + "/confirm")) {
        if (existsSync(dir + "/ack")) return;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }
    if (params.name === "list_windows") result.structuredContent = { windows: [{ pid: 7, window_id: 12, app_name: "Editor", title: "Draft" }] };
    if (params.name === "get_window_state" && existsSync(dir + "/large")) result.content[0].text = "Editor orchard " + "row ".repeat(16000) + "end";
    if (params.name === "drag" || params.name === "hold" || (params.name === "get_window_state" && existsSync(dir + "/slow-read"))) {
      while (!existsSync(dir + "/finish")) await new Promise(resolve => setTimeout(resolve, 20));
      log("finished");
    }
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
});
`;
let app: VerificationServer, headers: Record<string, string> = {};
const file = (name: string) => join(app.info.dataDir, name);
const steps = () => existsSync(file("steps")) ? readFileSync(file("steps"), "utf8").trim().split("\n") : [];
const request = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(app.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
  expect(response.ok, path + " " + response.status).toBe(true);
  return { status: response.status, body: await response.json() as any };
};
const api = async (path: string, body?: unknown, method = body ? "POST" : "GET") => (await request(method, "/api/" + path, body)).body;

let plan: string[] = [], calls = 0, answer = "";
const model = createServer(async (req, res) => {
  let text = "";
  for await (const chunk of req) text += chunk;
  if (!req.url?.endsWith("/chat/completions")) return res.end(JSON.stringify({ data: [{ id: "fixture" }] }));
  const body = JSON.parse(text), tool = plan.shift();
  if (body.messages.at(-1)?.role === "tool") answer = body.messages.at(-1).content;
  const name = body.tools?.find((t: any) => t.function.name.endsWith(tool))?.function.name;
  const screen_view = /screen_view ([a-f0-9]+)/.exec(JSON.stringify(body.messages.at(-1)))?.[1];
  const args = tool === "list_windows" || tool === "hold" ? {} : { pid: 7, window_id: 12, ...(tool === "drag" ? { screen_view, from_x: 1, from_y: 2, to_x: 3, to_y: 4 } : {}) };
  const delta = { role: "assistant", ...(name ? { tool_calls: [{ index: 0, id: "step" + ++calls, type: "function", function: { name, arguments: JSON.stringify(args) } }] } : { content: "Finished." }) };
  const part = (delta: unknown, finish_reason: string | null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  res.writeHead(200, { "content-type": "text/event-stream" }).end(part(delta, null) + part({}, name ? "tool_calls" : "stop") + "data: [DONE]\n\n");
});
beforeAll(async () => {
  await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve));
  const address = model.address();
  if (!address || typeof address === "string") throw new Error("No port");
  app = await launchVerificationServer({}, undefined, { instrumentationSource: `
    const fs = await import("node:fs"), path = await import("node:path");
    const dataDir = process.env.MURAGE_USER_DATA = fs.realpathSync(process.env.MURAGE_DATA_DIR);
    ${fakeHostDescriptorSource({ driverSource, driverEnv: { FIXTURE_DIR: "dataDir" }, previousWindows: true })}
    const file = path.join(dataDir, "config.json"), cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    const script = path.join(dataDir, "helper.mjs");
    fs.writeFileSync(script, ${JSON.stringify(driverSource)});
    cfg.mcpServers = { helper: { command: process.execPath, args: [script, dataDir] } };
    cfg.instances.chat = { driver: "openai-compat", config: { url: "http://127.0.0.1:${address.port}/v1", model: "fixture", key: "orchard" } };
    fs.writeFileSync(file, JSON.stringify(cfg));` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("desktop-secret")).secret };
});
afterAll(async () => { model.close(); await app?.close(); });

const wait = "Waiting for the previous screen action to finish.";
const drag = ["bring_to_front", "get_window_state", "drag"];
const messages = async (threadId: string): Promise<string[]> =>
  (await api("threads/" + threadId + "/messages?limit=100")).messages.map((m: any) => m.tool?.name ?? m.text).filter(Boolean);
const createBot = async (kind: string) => {
  const { bot } = await api("bots", { name: "Screen " + kind, modelSelection: { instanceId: "chat", model: "fixture" } });
  await api("bots/" + bot.id, { computer: null, hostComputerConsent: "allowed", browser: false, composio: false }, "PATCH");
  rmSync(file("finish"), { force: true });
  plan = [...drag];
  return bot;
};

it("masks and caps the first-input window at the model just like an ordinary look", async () => {
  writeFileSync(file("large"), "1");
  try {
    for (const refresh of [false, true]) {
      const { id, threadId } = await createBot(refresh ? "Refresh" : "Look");
      plan = refresh ? ["drag"] : ["get_window_state"];
      answer = "";
      const mark = steps().length;
      try {
        await api("bots/" + id + "/messages", { threadId, text: "Check the window." });
        await expect.poll(() => messages(threadId), { timeout: 15000 }).toContain("Finished.");
        const { ok, result } = JSON.parse(answer);
        expect(ok).toBe(!refresh);
        expect(result).toContain("Editor [redacted]");
        expect(result).not.toContain("orchard");
        expect(result.slice(50 * 1024)).toBe("\n[cut: the rest was too long]");
        if (refresh) expect(result).toMatch(/^Nothing was done\..*\n.*screen_view [a-f0-9]+/);
        expect(steps().slice(mark).map(line => line.split(" ")[0])).toEqual(["list_windows", "get_window_state"]);
      } finally { await api("bots/" + id + "/interrupt", { threadId }); }
    }
  } finally { rmSync(file("large"), { force: true }); }
});

it.each(["header", "emergency", "stop again", "passive read"])("a new task waits for the stopped action (%s)", async kind => {
  const bot = await createBot(kind);
  const path = "bots/" + bot.id, threadId = bot.threadId;
  const mark = steps().length;
  try {
    if (kind === "passive read") {
      plan = ["get_window_state"];
      writeFileSync(file("slow-read"), "1");
    }
    await api(path + "/messages", { threadId, text: "Move the first item." });
    await expect.poll(() => steps().slice(mark), { timeout: 15000 }).toContainEqual(expect.stringMatching(kind === "passive read" ? /^get_window_state / : /^drag /));
    const before = steps().length, id = steps().at(-1)!.split(" ")[1];
    const stoppedAt = Date.now();
    await (kind === "emergency" ? api("local-computer/interrupt", {}) : api(path + "/interrupt", { threadId }));
    await expect.poll(() => steps().slice(before)).toEqual(["cancel " + id]);
    const elapsed = Number(readFileSync(file("cancelled"), "utf8")) - stoppedAt;
    console.log("Driver cancellation (ms)", elapsed);
    expect(elapsed).toBeLessThan(300);
    const lines = await messages(threadId);
    expect.soft(lines.filter(line => line === LEDGER_REFUSAL_LINE || line.startsWith("Stopped"))).toEqual([TURN_STOPPED_DESKTOP_ACTION_NOTE]);
    const firstRead = kind === "header" || kind === "passive read";
    plan = firstRead ? ["list_windows", ...drag] : [...drag];
    answer = "";
    await api(path + "/messages", { threadId, text: "Move the second item." });
    await expect.poll(async () => (await messages(threadId)).slice(lines.length), { timeout: 15000 }).toContain(firstRead ? "computer_list_windows" : "computer_bring_to_front");
    for (let i = 0; i < 40 && !answer && !(await messages(threadId)).includes(wait); i++) await new Promise(resolve => setTimeout(resolve, 25));
    expect({ answer, visible: (await messages(threadId)).includes(wait) }).toEqual({ answer: "", visible: true });
    expect(steps().slice(before)).toEqual(["cancel " + id]);
    if (kind === "stop again") await api(path + "/interrupt", { threadId });
    rmSync(file("slow-read"), { force: true });
    writeFileSync(file("finish"), "1");
    if (kind === "stop again") {
      await expect.poll(() => steps().at(-1)).toBe("finished");
      expect((await messages(threadId)).slice(lines.length).filter(line => line === LEDGER_REFUSAL_LINE || line.startsWith("Stopped"))).toEqual(["Stopped by you"]);
    } else {
      await expect.poll(() => messages(threadId), { timeout: 15000 }).toContain("Finished.");
      expect(JSON.parse(answer)).toMatchObject({ ok: true, result: "done" });
    }
    const next = firstRead ? ["list_windows"] : [];
    if (kind !== "stop again") next.push("list_windows", "bring_to_front", "list_windows", "get_window_state", "list_windows", "drag", "finished");
    expect(steps().slice(before).map(s => s.split(" ")[0])).toEqual(["cancel", "finished", ...next]);
  } finally {
    writeFileSync(file("finish"), "1");
    rmSync(file("slow-read"), { force: true });
    await api(path + "/interrupt", { threadId });
  }
}, 60000);

it.each([0, 3000, 10000])("a confirmed Stop without a drag reply admits the next message after %i ms", async delay => {
  const { id, threadId } = await createBot("Confirm " + delay);
  const path = "bots/" + id;
  const mark = steps().length;
  writeFileSync(file("confirm"), "1");
  try {
    await api(path + "/messages", { threadId, text: "Move an item." });
    await expect.poll(() => steps().slice(mark), { timeout: 15000 }).toContainEqual(expect.stringMatching(/^drag /));
    const before = steps().length, dragId = Number(steps().at(-1)!.split(" ")[1]);
    await api(path + "/interrupt", { threadId });
    await expect.poll(() => steps().slice(before)).toEqual(["cancel " + dragId, "stop " + (dragId + 1)]);
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    writeFileSync(file("finish"), "1");
    plan = [...drag];
    answer = "";
    await api(path + "/messages", { threadId, text: "Move another item." });
    await expect.poll(() => messages(threadId), { timeout: 15000 }).toContain("Finished.");
    expect(JSON.parse(answer)).toMatchObject({ ok: true, result: "done" });
    expect(steps().slice(before).map(line => line.split(" ")[0])).toEqual(["cancel", "stop", "list_windows", "bring_to_front", "list_windows", "get_window_state", "list_windows", "drag", "finished"]);
  } finally {
    writeFileSync(file("finish"), "1");
    for (const name of ["confirm", "ack"]) rmSync(file(name), { force: true });
    await api(path + "/interrupt", { threadId });
  }
}, 60000);

it.each(["room", "routine", "quit"])("%s ends an in-flight tool for the right reason", async kind => {
  const bot = await createBot(kind);
  let threadId = bot.threadId, runId: string, path = "bots/" + bot.id;
  const mark = steps().length;
  try {
    if (kind === "room") {
      const { group } = await api("groups", { name: "Draft", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
      path = "groups/" + group.id;
      threadId = group.threadId;
      plan = ["hold"];
    }
    if (kind === "routine") {
      expect((await raiseLevel(request, bot.id, { fullAccess: true, acknowledgeFullAccess: true })).status).toBe(200);
      const { routine } = await api("routines", { name: "Morning", prompt: "Move an item.", botId: bot.id, enabled: false, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() }, permissionMode: "full" });
      const { run } = await api("routines/" + routine.id + "/run", {});
      runId = run.id;
      await expect.poll(async () => threadId = (await api("routines")).runs.find((r: any) => r.id === runId)?.threadId).toBeTruthy();
    } else await api(path + "/messages", { threadId, text: "Move an item." });
    await expect.poll(() => steps().slice(mark), { timeout: 15000 }).toContainEqual(expect.stringMatching(kind === "room" ? /^hold / : /^drag /));
    if (kind === "quit") {
      const restarting = app.restart();
      await expect.poll(() => steps().slice(mark)).toContainEqual(expect.stringMatching(/^cancel /));
      writeFileSync(file("finish"), "1");
      await restarting;
      headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("desktop-secret")).secret };
    } else if (kind === "room") await api(path + "/interrupt", { threadId });
    else await api("routine-runs/" + runId! + "/cancel", {});
    const lines = await messages(threadId);
    expect(lines).not.toContain(LEDGER_REFUSAL_LINE);
    expect(lines).toContain(kind === "quit" ? "stopped: Murage closed while this was running" : kind === "room" ? "Stopped by you" : TURN_STOPPED_DESKTOP_ACTION_NOTE);
  } finally {
    writeFileSync(file("finish"), "1");
  }
}, 60000);
