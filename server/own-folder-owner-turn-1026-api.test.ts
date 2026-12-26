// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-ownfolder: the bot's own folder holds the owner's notes (MEMORY.md) and the files of the owner's other chats. When the owner is not
// behind the turn (a channel contact, a webhook, a caller nobody proved), the engine's file tools reach this conversation's own folder with no
// card and nothing else in it (server/index.ts ownWorkspace, ownerBehindTurn). The owner's own turns are unchanged: a chat, a room, a routine,
// the owner's linked account. Real server, real Slack ingress and permission relay; only the engine and the Slack SDK are fixtures.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createProxyHandler } from "../companion/src/proxy.ts";
import { OWNER_FIRST_MAX_DEFER_MS } from "./owner-first.ts";
import { freePortBlock } from "./testing/ports.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const NOTE = "blue", FILED = "green", ASK = "__fixture_permission_tool__";
/** An automatic start (a schedule, a webhook) waits while the whole computer is overloaded, at most this long (owner-first.ts). */
const START_WAIT_MS = OWNER_FIRST_MAX_DEFER_MS + 30_000;
const secret = randomBytes(32).toString("hex");

describe.skipIf(process.platform === "win32")("the bot's own folder on a turn that is not the owner's", () => {
  let home: string, data: string, dump: string, plan: string, answers: string, port: number, child: ChildProcess, stderr = "";
  let events = 0;
  let chief: any, peer: any, third: string, notes: string, peerNotes: string, chatFile: string;
  const desktop = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
  const request = async (method: string, path: string, body?: unknown, headers: Record<string, string> = desktop) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json().catch(() => null) as any };
  };
  const api = async (method: string, path: string, body?: unknown) => { const r = await request(method, path, body); expect(r.status, `${path} ${JSON.stringify(r.body)}`).toBeLessThan(300); return r.body; };
  const event = (id: string, text: string) => child.send({ kind: "slack-fixture-event", body: { type: "event_callback", team_id: "TEAM", api_app_id: "APP", event_id: id, event_time: Math.floor(Date.now() / 1000), authorizations: [{ team_id: "TEAM", user_id: "UBOT", is_bot: true }], event: { type: "message", channel_type: "im", channel: "DOTHER", user: "UOTHER", text } } });
  const until = async (read: () => unknown, wanted: unknown) => {
    for (const end = Date.now() + START_WAIT_MS; ;) {
      const got = await read();
      if (got === wanted) return;
      if (Date.now() > end) throw new Error(`still ${String(got)}: ${stderr.slice(-1500)}`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  };
  const settle = () => until(async () => (await request("GET", "/api/bots?messages=0")).body.bots.every((b: any) => !b.busy), true);
  let hook: string | undefined, linked = false;
  const verdicts = (): string[] => existsSync(answers) ? readFileSync(answers, "utf8").trim().split("\n").filter(Boolean) : [];
  const allTasks = async () => (await api("GET", "/api/bots?messages=0")).bots.flatMap((b: any) => b.tasks.map((t: any) => ({ botId: b.id as string, threadId: t.threadId as string })));
  const rooms: Array<{ id: string; threadId: string }> = [];
  /** Conversations with an approval card nobody has answered. */
  const openCards = async () => {
    const open: string[] = [];
    for (const threadId of [...(await allTasks()).map((t: any) => t.threadId), ...rooms.map(r => r.threadId)]) {
      const rows = (await api("GET", `/api/threads/${threadId}/messages?limit=50`)).messages ?? [];
      if (rows.some((m: any) => m.kind === "options" && m.card?.requestHandle && m.card.answered === undefined)) open.push(threadId);
    }
    return open;
  };
  /** Ends whatever still waits, so the next case starts on a free bot and never reads this one's card. */
  const clear = async () => {
    rmSync(plan, { force: true });
    for (const t of await allTasks()) await request("POST", `/api/bots/${t.botId}/interrupt`, { threadId: t.threadId });
    for (const r of rooms) await request("POST", `/api/groups/${r.id}/interrupt`, { threadId: r.threadId });
    await settle();
    await until(async () => (await openCards()).length, 0);
  };
  type Step = { tool: string; input: Record<string, unknown> };
  /** What the server answered the engine's one ask: "allowed" with no card, or held for the owner ("card") or refused ("denied"). An ask that
   *  never reached the server fails here, so a case cannot pass because nothing was asked. */
  const outcome = async (step: Step, send: () => unknown): Promise<string> => {
    await clear();
    rmSync(answers, { force: true });
    writeFileSync(plan, JSON.stringify({ messages: [[{ ...step, ask: true }]] }));
    await send();
    for (const end = Date.now() + START_WAIT_MS; ;) {
      const got = verdicts();
      if (got.length) return JSON.parse(got[0]).verdict.startsWith("allowed") ? "allowed" : "denied";
      if ((await openCards()).length) return "card";
      if (Date.now() > end) throw new Error("the engine's ask was never judged: " + stderr.slice(-1500));
      await new Promise(resolve => setTimeout(resolve, 150));
    }
  };
  const read = (file_path: string): Step => ({ tool: "Read", input: { file_path } });
  const write = (file_path: string): Step => ({ tool: "Write", input: { file_path, content: `The garden gate colour is ${FILED}.` } });
  /** The same, asked by the teammate this turn hands its question to. The first engine reads its plan when its turn starts (the dump is written
   *  in that same step), then waits for GO, so the teammate's engine reads the second plan. */
  const teammateOutcome = async (step: Step, send: () => unknown): Promise<string> => {
    await clear();
    rmSync(answers, { force: true }); rmSync(dump, { force: true });
    const tool = "mcp__agents__ask_bot";
    writeFileSync(plan, JSON.stringify({ messages: [[{ tool, input: { bot_id: peer.id, message: ASK }, via: "agents", waitFor: "GO" }]] }));
    await send();
    await until(() => existsSync(dump), true);
    await new Promise(resolve => setTimeout(resolve, 300));
    writeFileSync(plan, JSON.stringify({ messages: [[{ ...step, ask: true }]] }));
    appendFileSync(answers, `${JSON.stringify({ tool: "GO", verdict: "GO" })}\n`);
    for (const end = Date.now() + 30_000; ;) {
      const got = verdicts().map(line => JSON.parse(line));
      const judged = got.find(line => line.tool === step.tool);
      if (judged) return judged.verdict.startsWith("allowed") ? "allowed" : "denied";
      if ((await openCards()).length) return "card";
      if (Date.now() > end) throw new Error(`the teammate's ask was never judged: ${JSON.stringify(got)} ${JSON.stringify(Object.keys(JSON.parse(readFileSync(dump, "utf8")).mcpConfig?.mcpServers ?? {}))}`);
      await new Promise(resolve => setTimeout(resolve, 150));
    }
  };
  const held = (value: string) => value === "card" || value === "denied" ? "held" : value;
  const channel = () => event(`Ev${++events}`, ASK);
  const sendHook = async () => {
    hook ??= (await api("POST", "/api/webhooks", { name: "Incoming", prompt: ASK, botId: chief.id })).credential.url;
    expect((await fetch(hook!, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ n: ++events }) })).status).toBe(202);
  };
  const relink = async (as: "owner" | "person") => {
    await clear();
    let binding = (await api("POST", "/api/memory/action", { action: "humans" })).bindings[0];
    if (binding.state === "linked") {
      await api("POST", "/api/memory/action", { action: "human-link", bindingId: binding.id, expectedRevision: binding.revision, as: "unlink" });
      binding = (await api("POST", "/api/memory/action", { action: "humans" })).bindings[0];
    }
    await api("POST", "/api/memory/action", { action: "human-link", bindingId: binding.id, expectedRevision: binding.revision, as });
  };
  /** The channel conversation's own folder: the thread whose turn waits on a card for another bot's file (held whoever asks). */
  const channelFolder = async () => {
    expect(await outcome(read(peerNotes), channel)).toBe("card");
    const [threadId, ...rest] = await openCards();
    expect(rest).toEqual([]);
    const dir = join(data, "workspaces", chief.id, "threads", threadId);
    mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "note.txt"), "own");
    return dir;
  };

  afterAll(async () => { if (child) await waitForExit(child, { signal: "SIGTERM" }); if (home) await removeTempDir(home); });
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "murage-guest-files-")); data = join(home, "data"); dump = join(home, "turn.json"); plan = join(home, "plan.json"); answers = join(home, "answers.jsonl");
    const staticDir = join(home, "static");
    mkdirSync(data); mkdirSync(join(staticDir, "assets"), { recursive: true });
    writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>Files fixture</title>"); writeFileSync(join(staticDir, "assets/test.css"), "body{}");
    writeFileSync(join(data, "config.json"), JSON.stringify({ engineDiscovery: "explicit", newBots: { permissionLevel: "ask" }, instances: { fixtureClaude: { driver: "claudeAgent", config: { cli: join(root, "server/testing/fake-claude-cli.ts") } } } }));
    port = await freePortBlock([0, 1]);
    const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, MURAGE_DATA_DIR: data, MURAGE_STATIC_DIR: staticDir, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_DEV_DESKTOP_SECRET: secret, PATH: process.env.PATH,
      FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_DUMP_EACH_TURN: "1", FAKE_CLAUDE_PERM_ANY_LINE: "1", FAKE_CLAUDE_PERM_WRITE: "1", FAKE_CLAUDE_PERM_STEPS_FILE: plan, FAKE_CLAUDE_PERM_STEPS_OUT: answers };
    child = spawn(process.execPath, ["--import", pathToFileURL(join(root, "server/testing/slack-sdk-preload.mjs")).href, join(root, "server/index.ts")], { cwd: root, env, stdio: ["ignore", "ignore", "pipe", "ipc"] });
    child.stderr!.on("data", chunk => { stderr += chunk; });
    await until(async () => { if (child.exitCode !== null) throw new Error(stderr); try { return (await request("GET", "/api/health")).status; } catch { return 0; } }, 200);
    // The bot works in a folder of the owner's, so every path in its own folder is judged by the server, never by the engine's own folder rule.
    const project = join(home, "project"); mkdirSync(project);
    // Ask, so only the own-folder rule can answer without a card: at Auto the level itself would.
    const plain = { autoApprove: false, computer: "off", browser: false, composio: false, modelSelection: { instanceId: "fixtureClaude", model: "claude-sonnet-5" } };
    chief = (await api("GET", "/api/bots")).bots[0];
    await api("PATCH", `/api/bots/${chief.id}`, { name: "Alpha", chiefOfStaff: true, chiefScope: "workspace", cwd: project, ...plain });
    peer = (await api("POST", "/api/bots", { name: "Bravo", modelSelection: plain.modelSelection })).bot;
    await api("PATCH", `/api/bots/${peer.id}`, { autoApprove: false });
    await api("POST", `/api/bots/${chief.id}/messages`, { threadId: chief.threadId, text: "Hello" });
    await until(() => existsSync(dump), true); await settle();
    const folder = (id: string) => join(data, "workspaces", id);
    const other = (await api("POST", `/api/bots/${chief.id}/tasks`, { title: "Other chat" })).task.threadId; notes = join(folder(chief.id), "MEMORY.md"); peerNotes = join(folder(peer.id), "MEMORY.md"); chatFile = join(folder(chief.id), "threads", other, "plan.txt");
    mkdirSync(dirname(peerNotes), { recursive: true }); mkdirSync(dirname(chatFile), { recursive: true });
    writeFileSync(notes, `# Memory\n\n- The garden shed colour is ${NOTE}.\n`); writeFileSync(peerNotes, "# Memory\n"); writeFileSync(chatFile, `The garden shed colour is ${NOTE}.\n`);
    third = (await api("POST", `/api/bots/${chief.id}/tasks`, { title: "Third chat" })).task.threadId;
    await api("PATCH", "/api/config?secretStorage=external", { slack: { appToken: "xapp-fixture-not-real", botToken: "xoxb-fixture-not-real", teamId: "TEAM", appId: "APP", ownerUserId: "UOTHER" } });
    const pairing = await api("POST", "/api/slack/pair", { targetBotId: chief.id });
    event("EvPAIR", "/pair " + pairing.code);
    await until(async () => (await api("GET", "/api/slack/status")).paired, true);
    await relink("person");
  }, 180_000);

  const cases: Array<[string, () => Step]> = [["read the owner's notes", () => read(notes)], ["write the owner's notes", () => write(notes)], ["read another chat's file", () => read(chatFile)]];

  describe("the owner is behind the turn: no card, as before", () => {
    it.each(cases)("the owner's own chat: %s", async (_name, step) => {
      expect(await outcome(step(), () => api("POST", `/api/bots/${chief.id}/messages`, { threadId: chief.threadId, text: ASK }))).toBe("allowed");
    }, START_WAIT_MS + 60_000);

    it.each(cases)("the owner's turn in a room: %s", async (_name, step) => {
      if (!rooms.length) rooms.push((await api("POST", "/api/groups", { name: "Room", memberIds: [chief.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: chief.id } } })).group);
      expect(await outcome(step(), () => api("POST", `/api/groups/${rooms[0].id}/messages`, { text: ASK }))).toBe("allowed");
    }, START_WAIT_MS + 60_000);

    it.each(cases)("a routine's Run now: %s", async (_name, step) => {
      const routine = (await api("POST", "/api/routines", { botId: chief.id, name: "Notes", prompt: ASK, enabled: false, schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() } })).routine;
      expect(await outcome(step(), () => api("POST", `/api/routines/${routine.id}/run`))).toBe("allowed");
    }, START_WAIT_MS + 60_000);

    it("a routine's Run now in a project room writes the notes", async () => {
      const project = await api("POST", "/api/projects", { clientId: "own-folder-project", purpose: "Own folder", mode: "bots", members: [chief.id], leadBotId: chief.id });
      const group = (await api("GET", "/api/bots?messages=0")).groups.find((g: any) => g.id === (project.groupId ?? project.group?.id ?? project.project?.groupId));
      rooms.push(group);
      const routine = (await api("POST", "/api/routines", { botId: chief.id, name: "Project notes", prompt: ASK, target: "room-goal", groupId: group.id, enabled: false, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() } })).routine;
      expect(await outcome(write(notes), () => api("POST", `/api/routines/${routine.id}/run`))).toBe("allowed");
    }, START_WAIT_MS + 60_000);

    it("a scheduled routine writes the notes", async () => {
      expect(await outcome(write(notes), () => api("POST", "/api/routines", { botId: chief.id, name: "Due", prompt: ASK, schedule: { type: "once", at: Date.now() + 1_500 } }))).toBe("allowed");
    }, START_WAIT_MS + 60_000);
  });

  describe("someone else is behind the turn", () => {
    it.each(cases)("a channel contact: %s", async (_name, step) => {
      expect(held(await outcome(step(), channel))).toBe("held");
    }, START_WAIT_MS + 60_000);

    it("a channel contact's turn still reads and writes its own conversation's folder with no card", async () => {
      const dir = await channelFolder();
      expect(await outcome(read(join(dir, "note.txt")), channel)).toBe("allowed");
      expect(await outcome(write(join(dir, "note.txt")), channel)).toBe("allowed");
    }, START_WAIT_MS + 60_000);

    it.each(cases)("a caller nobody proved is the owner: %s", async (_name, step) => {
      expect(held(await outcome(step(), async () => expect((await request("POST", `/api/bots/${chief.id}/messages`, { threadId: third, text: ASK }, { "content-type": "application/json" })).status).toBe(202)))).toBe("held");
    }, START_WAIT_MS + 60_000);

    /** A message through the real phone door, from a phone paired with the demo code or from the owner's own. */
    const fromPhone = async (demo: boolean) => {
      const door: Server = createServer(createProxyHandler({ harnessPort: port, companionToken: String(process.env.MURAGE_TEST_DOOR_TOKEN), redeem: () => ({ error: "unused" }), serverName: () => "Fixture",
        authenticate: given => given === "demo-device" ? { id: "demo-phone", cloudDesktopAccess: false, ...(demo ? { demo: true } : {}) } : null } as Parameters<typeof createProxyHandler>[0]));
      await new Promise<void>(done => door.listen(0, "127.0.0.1", done));
      try {
        const url = `http://127.0.0.1:${(door.address() as AddressInfo).port}/api/bots/${chief.id}/messages`;
        const sent = await fetch(url, { method: "POST", headers: { authorization: "Bearer demo-device", "content-type": "application/json" }, body: JSON.stringify({ threadId: third, text: ASK }) });
        expect(sent.status, await sent.text()).toBe(202);
      } finally { door.closeAllConnections(); door.close(); }
    };

    it.each(cases)("a phone paired with the demo code: %s", async (_name, step) => {
      expect(held(await outcome(step(), () => fromPhone(true)))).toBe("held");
    }, START_WAIT_MS + 60_000);

    it("Full access: the owner's desktop and own phone act with no card, a phone paired with the demo code does not", async () => {
      // a command Full access runs and Automatic asks about
      const step = { tool: "Bash", input: { command: "sudo apt-get install jq" } };
      await clear();
      await api("PATCH", `/api/bots/${chief.id}/tasks/${third}`, { fullAccess: true, acknowledgeFullAccess: true });
      try {
        expect(await outcome(step, () => api("POST", `/api/bots/${chief.id}/messages`, { threadId: third, text: ASK }))).toBe("allowed");
        expect(await outcome(step, () => fromPhone(false))).toBe("allowed");
        expect(held(await outcome(step, () => fromPhone(true)))).toBe("held");
        expect(await outcome(step, () => api("POST", `/api/bots/${chief.id}/messages`, { threadId: third, text: ASK }))).toBe("allowed");
      } finally { await clear(); await api("PATCH", `/api/bots/${chief.id}/tasks/${third}`, { fullAccess: false, autoApprove: false }); }
    }, START_WAIT_MS + 120_000);

    it("a chat whose chosen folder is the bot's own: the owner's phone works in it, a phone paired with the demo code in the chat's own", async () => {
      const chosen = join(data, "workspaces", chief.id), cwd = async (demo: boolean) => { await clear(); rmSync(dump, { force: true }); await fromPhone(demo); await until(() => existsSync(dump), true); const at = JSON.parse(readFileSync(dump, "utf8")).cwd; await clear(); return at; };
      await clear();
      await api("PATCH", `/api/bots/${chief.id}/tasks/${third}`, { cwd: chosen });
      try { expect([await cwd(false), await cwd(true), await cwd(false)]).toEqual([chosen, join(chosen, "threads", third), chosen]); }
      finally { await api("PATCH", `/api/bots/${chief.id}/tasks/${third}`, { cwd: join(home, "project") }); }
    }, START_WAIT_MS + 60_000);

    it.each(cases)("a webhook: %s", async (_name, step) => {
      expect(held(await outcome(step(), sendHook))).toBe("held");
    }, START_WAIT_MS + 60_000);

    it("the owner's press on a contact's line runs nothing", async () => {
      const threadId = (await channelFolder()).split("/").at(-1)!;
      await clear();
      const db = new DatabaseSync(join(data, "messages.db"), { readOnly: true });
      const rows = () => db.prepare("SELECT json FROM messages WHERE thread_id=? AND role='user' ORDER BY rowid").all(threadId).map((row: any) => JSON.parse(row.json));
      try {
        const before = rows(), line = before.findLast(row => String(row.text).includes(ASK));
        expect(line, JSON.stringify(before)).toBeDefined();
        const pressed = await request("POST", `/api/bots/${chief.id}/messages/${line.id}/edit`, { threadId, text: line.text });
        expect([403, 409], JSON.stringify(pressed)).toContain(pressed.status);
        expect(rows().length).toBe(before.length);
      } finally { db.close(); }
      expect((await openCards()).length).toBe(0);
    }, START_WAIT_MS + 60_000);

    it("another bot's notes stay behind a card for the contact", async () => {
      expect(held(await outcome(read(peerNotes), channel))).toBe("held");
    }, START_WAIT_MS + 60_000);
  });

  describe("a teammate the turn asks reads its own notes", () => {
    it("asked from the owner's chat: no card, as before", async () => {
      expect(await teammateOutcome(read(peerNotes), () => api("POST", `/api/bots/${chief.id}/messages`, { threadId: chief.threadId, text: ASK }))).toBe("allowed");
    }, START_WAIT_MS + 60_000);

    it("asked from a webhook's turn: held", async () => {
      expect(held(await teammateOutcome(read(peerNotes), sendHook))).toBe("held");
    }, START_WAIT_MS + 60_000);

    it("asked from a routine's Run now: no card, as before", async () => {
      const routine = (await api("POST", "/api/routines", { botId: chief.id, name: "Ask", prompt: ASK, enabled: false, schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() } })).routine;
      expect(await teammateOutcome(read(peerNotes), () => api("POST", `/api/routines/${routine.id}/run`))).toBe("allowed");
    }, START_WAIT_MS + 60_000);

    it("a channel contact's turn is given no tool to ask a teammate with", async () => {
      const mounts = async (send: () => unknown) => { await clear(); rmSync(dump, { force: true }); await send(); await until(() => existsSync(dump), true); return Object.keys(JSON.parse(readFileSync(dump, "utf8")).mcpConfig?.mcpServers ?? {}); };
      expect(await mounts(() => api("POST", `/api/bots/${chief.id}/messages`, { threadId: chief.threadId, text: "Hello" }))).toContain("agents");
      const contact = await mounts(() => event(`Ev${++events}`, "Hello"));
      expect(contact.length).toBeGreaterThan(0);
      expect(contact).not.toContain("agents");
    }, START_WAIT_MS + 60_000);
  });

  it.each(cases)("the owner's own linked account, no card as before: %s", async (_name, step) => {
    if (!linked) { await relink("owner"); linked = true; }
    expect(await outcome(step(), channel)).toBe("allowed");
  }, START_WAIT_MS + 60_000);

  it("a teammate asked from the owner's own linked account reads its own notes, no card as before", async () => {
    if (!linked) { await relink("owner"); linked = true; }
    expect(await teammateOutcome(read(peerNotes), channel)).toBe("allowed");
  }, START_WAIT_MS + 60_000);
});
