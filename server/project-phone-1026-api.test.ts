// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBrowserHandler } from "../companion/src/browser.ts";
import { DeviceRegistry } from "../companion/src/devices.ts";
import { createProxyHandler } from "../companion/src/proxy.ts";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer;
const doors: Server[] = [];
async function listen(server: Server) {
  doors.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}
async function request(url: string, method: string, headers: Record<string, string>, body?: unknown) {
  const response = await fetch(url, { method, headers: { "content-type": "application/json", "x-test-bare-loopback": "1", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
}
let device: string, bearer: string, browser: string, askBearer: string, desktop: Record<string, string>;
const api = (path: string, method = "GET", body?: unknown) => request(fixture.info.url + path, method, desktop, body);
const phone = (path: string, body?: unknown) => request(device + path, body ? "POST" : "GET", { authorization: bearer }, body);
const ask = (path: string, body?: unknown, type = "application/json") => request(browser + "/api/phones/self/" + path,
  body ? "POST" : "GET", { authorization: askBearer, "content-type": type }, body);
async function connect() {
  const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}

describe.skipIf(process.platform === "win32")("P09 paired project", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const { join } = await import("node:path");
      process.env.FAKE_CLAUDE_PERM_STEPS_FILE = join(process.env.MURAGE_DATA_DIR, "steps.json");
      process.env.FAKE_CLAUDE_PERM_STEPS_OUT = join(process.env.MURAGE_DATA_DIR, "steps.out");
      process.env.FAKE_CLAUDE_PERM_ANY_LINE = "1";
      process.env.FAKE_CLAUDE_INPUT_LOG = join(process.env.MURAGE_DATA_DIR, "prompts.jsonl");
    ` });
    await connect();
    expect((await api("/api/config", "PATCH", { features: { phoneShareAsk: true } })).status).toBe(200);
    const devices = new DeviceRegistry();
    const options = { harnessPort: Number(new URL(fixture.info.url).port), companionToken: "c".repeat(64) };
    device = await listen(createServer(createProxyHandler({ ...options, serverName: () => "Fixture",
      authenticate: token => devices.authenticate(token),
      redeem: (code, name, id, ip) => devices.redeem(code, name, id, undefined, undefined, undefined, ip) })));
    browser = await listen(createServer(createBrowserHandler({ ...options, devices,
      identity: () => ({ scheme: "http", hosts: new Set(["127.0.0.1"]) }) })));
    expect((await request(device + "/api/bots", "GET", {})).status).toBe(401);
    const pair = await request(device + "/api/pair", "POST", {}, { credential: devices.openPairing().token, deviceName: "Tablet" });
    expect(pair.status).toBe(201);
    bearer = "Bearer " + pair.body.token;
    askBearer = "Bearer " + devices.issuePhoneAskToken(pair.body.device.id)!.token;
  }, 90000);
  afterAll(async () => {
    for (const door of doors) { door.closeAllConnections(); await new Promise<void>(resolve => door.close(() => resolve())); }
    await fixture?.close();
  });

  it.each([10, 1000])("keeps Main outside the newest window, through restart and busy retries (%i messages)", async count => {
    const id = "harbor-" + count, room = "/api/groups/" + id;
    const model = (await api("/api/instances")).body.instances.find((i: any) => i.instanceId === "verification").models.options[0].id;
    const bot = (await api("/api/bots", "POST", { name: "Pilot " + count, modelSelection: { instanceId: "verification", model } })).body.bot;
    expect((await api("/api/bots/" + bot.id, "PATCH", { computer: "off", browser: false, composio: false, autoReview: "off", autoApprove: false })).status).toBe(200);
    const made = await api("/api/projects", "POST", { clientId: id, name: "Harbor " + count, purpose: "Plan the crossing", mode: "chat", members: [bot.id], leadBotId: bot.id });
    expect(made.status).toBe(200);
    const main = made.body.group.threadId;
    const data = (file: string) => join(fixture.info.dataDir, file);
    const history = new DatabaseSync(data("messages.db"), { timeout: 5000 });
    try {
      history.exec("BEGIN IMMEDIATE");
      const add = history.prepare("INSERT INTO messages(thread_id,id,at,role,kind,text,json) VALUES(?,?,?,'bot','text',?,?)");
      for (let n = 1; n <= count; n++) {
        const line = { id: id + "-" + n, at: n, role: "bot", kind: "text", text: "Tide " + n };
        add.run(main, line.id, n, line.text, JSON.stringify(line));
      }
      history.exec("COMMIT");
    } finally { history.close(); }
    const task = async (title: string) => (await api(room + "/tasks", "POST", { title })).body.task.threadId;
    for (let n = 0; n < 10; n++) await task("Channel " + n);
    const reef = await task("Reef"), current = await task("Wharf");
    expect((await api(room + "/tasks/" + reef, "PATCH", { done: true })).status).toBe(200);
    const roster = async (view = "messages=0") => (await phone("/api/bots?" + view)).body.groups.find((g: any) => g.id === id);
    const status = (group: any, thread: string) => group.tasks.find((t: any) => t.threadId === thread)?.projectStatus;
    const snapshot = async (view?: string) => {
      const group = await roster(view);
      return [group.name, group.threadId, group.tasksTotal, status(group, main), status(group, reef)];
    };
    const seen = [await snapshot(), await snapshot("view=sidebar")];
    await fixture.restart();
    await connect();
    seen.push(await snapshot());
    const first = (await phone(room + "/tasks?limit=10")).body;
    const last = (await phone(room + "/tasks?limit=10&before=" + encodeURIComponent(first.next))).body;
    expect(first.tasks.some((t: any) => t.threadId === main)).toBe(false);
    expect(status(last, main)).toBe("idle");

    const direct = (await ask("targets")).body;
    expect(direct.bots.some((b: any) => b.id === bot.id && b.mainThreadId === bot.threadId)).toBe(true);
    for (const threadId of [main, reef]) {
      expect(direct.recent.some((t: any) => t.threadId === threadId)).toBe(false);
      const input = { botId: bot.id, threadId, text: "Room question" };
      expect((await ask("ask", { ...input, askId: "ask-" + threadId })).status).toBe(422);
      const manifest = JSON.stringify({ ...input, shareId: "share-" + threadId, items: [] });
      const body = '--part\r\nContent-Disposition: form-data; name="manifest"\r\nContent-Type: application/json\r\n\r\n' + manifest + '\r\n--part--\r\n';
      const refused = await ask("share", body, "multipart/form-data; boundary=part");
      expect([refused.status, refused.body.code]).toEqual(threadId === main ? [422, "invalid"] : [409, "target_gone"]);
    }
    writeFileSync(data("prompts.jsonl"), "");
    const sent = await ask("ask", { botId: bot.id, text: "Direct question", askId: "direct-question-" + count });
    expect([sent.status, sent.body.threadId]).toEqual([200, bot.threadId]);
    await expect.poll(() => readFileSync(data("prompts.jsonl"), "utf8").includes("Direct question"), { timeout: 30000 }).toBe(true);
    const messages = async (thread: string) => (await api("/api/threads/" + thread + "/messages?limit=20")).body.messages;
    await expect.poll(async () => (await messages(bot.threadId)).some((m: any) => m.role === "bot" && m.kind === "text"), { timeout: 30000 }).toBe(true);

    const steps = data("steps.out");
    writeFileSync(steps, "");
    writeFileSync(data("steps.json"), JSON.stringify({ messages: [[{ tool: "Bash", input: { command: "echo tide" }, ask: true, waitFor: "ready" }]] }));
    const db = new DatabaseSync(data("messages.db"), { readOnly: true });
    const requests = () => db.prepare("SELECT target_thread_id, origin, verb FROM room_requests WHERE group_id=? ORDER BY rowid").all(id);
    const send = async (threadId: string) => {
      const body = { text: "__fixture_permission_tool__ survey " + threadId, threadId, sendId: "survey-" + threadId };
      expect((await phone(room + "/messages", body)).status).toBe(202);
    };
    try {
      expect(requests()).toHaveLength(0);
      await send(main);
      await expect.poll(async () => (await phone(room + "/tasks/" + main)).body.task.projectStatus, { timeout: 15000 }).toBe("working");
      await send(reef);
      await send(main);
      await send(reef);
      await expect.poll(async () => status(await roster(), reef), { timeout: 15000 }).toBe("queued");
      const working = await snapshot();
      appendFileSync(steps, "ready\n");
      for (const threadId of [main, reef]) {
        const pending = async () => (await messages(threadId)).find((m: any) => m.card?.requestHandle && !m.card.answered && !m.card.expired)?.card;
        await expect.poll(async () => Boolean(await pending()), { timeout: 30000 }).toBe(true);
        expect((await phone(room + "/tasks/" + threadId)).body.task.projectStatus).toBe("waiting");
        expect((await api("/api/threads/" + threadId + "/respond", "POST", { requestHandle: (await pending()).requestHandle, action: "deny" })).status).toBe(200);
      }
      await expect.poll(async () => (await roster()).working, { timeout: 30000 }).toBe(false);
      const roots = requests().filter(r => r.verb === "owner_send");
      expect(roots).toEqual([main, reef].map(target_thread_id => ({ target_thread_id, origin: "companion", verb: "owner_send" })));
      expect(requests().filter(r => r.verb === "room_turn").map(r => r.origin)).toEqual(["companion", "companion"]);
      const prompts = readFileSync(data("prompts.jsonl"), "utf8").split("\n");
      expect(prompts.filter(p => p && JSON.parse(p).type === "user")).toEqual([expect.stringContaining("Direct question"), expect.stringContaining("survey " + main), expect.stringContaining("survey " + reef)]);
      expect(readFileSync(steps, "utf8").split("\n").filter(line => line.includes("denied"))).toHaveLength(2);
      const base = ["Harbor " + count, current, 13];
      expect({ seen, working, after: await snapshot() }).toEqual({ seen: Array(3).fill([...base, "idle", "done"]),
        working: [...base, "working", "queued"], after: [...base, "idle", "idle"] });
    } finally {
      db.close();
      await api(room + "/interrupt", "POST", {});
    }
  }, 120000);
});
