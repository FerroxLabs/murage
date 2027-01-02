// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Deleting a conversation through the real server leaves none of its
// content on disk: rows, memory, logs, working folder, skill bundles,
// pictures, and the engine's own transcript of it.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { rustUrlEncode } from "./conversation-deletion.ts";
import { raiseLevel } from "./testing/raise-level.ts";

const FAKE_ACP = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-acp-cli.ts");
const MARKER = "zq-private-marker-5531";
let fixture: VerificationServer, headers: Record<string, string>, data: string;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json() as any };
};
/** What the server said about the engine homes it left pending: the next CI run's evidence of why (a diagnostic only). */
const serverLog = (): string => {
  try { return readFileSync(fixture.info.logPath, "utf8").split("\n").filter((line) => /conversation deletion|engine history|engine reload|NOT_STOPPED/.test(line)).slice(-30).join("\n"); } catch { return "(no server log)"; }
};
const touch = (file: string, text: string) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); };

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs=await import('node:fs');const path=await import('node:path');
    const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    const login=path.join(process.env.HOME,'.fuigo','auth.json');
    const cli=path.join(process.env.MURAGE_DATA_DIR,'fuigo-fixture.mjs');
    fs.writeFileSync(cli,['#!'+process.execPath,'await import('+JSON.stringify(${JSON.stringify(pathToFileURL(FAKE_ACP).href)})+');'].join(String.fromCharCode(10)),{mode:0o755});
    cfg.instances.fuigo={driver:'fuigoAgent',displayName:'Fuigo fixture',config:{cli,fullAuto:false},
      environment:{PATH:path.dirname(process.execPath),FAKE_ACP_MODE:'chat-file-write',FAKE_ACP_VERSION:'fuigo 1.0.57',FAKE_ACP_MCP_READY:'1',FAKE_ACP_MCP_LIST:'all:ready',FAKE_ACP_FUIGO_LOGIN:'1',FUIGO_AUTH_PATH:login}};
    fs.mkdirSync(path.dirname(login),{recursive:true});fs.writeFileSync(login,'{"fixture":"owner-login"}');
    fs.writeFileSync(file,JSON.stringify(cfg));
    const {setMemoryMode}=await import(${JSON.stringify(new URL("./memory/repository.ts", import.meta.url).href)});
    setMemoryMode('capture');
  ` });
  data = realpathSync.native(fixture.info.dataDir);
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}, 30000);
afterAll(async () => { await fixture?.close(); });

/** Every file under `root` whose bytes contain the marker. */
function filesHolding(root: string, skip: (path: string) => boolean): string[] {
  const hits: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (skip(path)) continue;
      const stat = lstatSync(path);
      if (stat.isDirectory()) walk(path);
      else if (stat.isFile() && readFileSync(path).includes(MARKER)) hits.push(path);
    }
  };
  walk(root);
  return hits;
}

it("removes a deleted conversation's content everywhere Murage and its engines put it", async () => {
  const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options;
  const created = await api("POST", "/api/bots", { name: "Delete fixture", modelSelection: { instanceId: "verification", model: models[0].id } });
  expect(created.status).toBe(201);
  const bot = created.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const keep = bot.threadId;
  const doomed = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Doomed" })).body.task.threadId as string;

  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: doomed, text: `remember ${MARKER}` })).status).toBe(202);
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: keep, text: "the other conversation" })).status).toBe(202);
  const desk = join(data, "workspaces", bot.id, "threads", doomed);
  await expect.poll(() => existsSync(join(data, "events", `${doomed}.ndjson`)) && existsSync(desk), { timeout: 20_000 }).toBe(true);
  await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((item: any) => item.id === bot.id).tasks.every((task: any) => !task.busy), { timeout: 20_000 }).toBe(true);

  // What the conversation and its engines leave behind on a real machine.
  touch(join(desk, "notes", "pipeline.md"), MARKER);
  touch(join(data, "skill-state", bot.id, "task-bundles", doomed, "bundle.json"), MARKER);
  touch(join(data, "native", `${doomed}.previous.ndjson`), MARKER);
  const claudeProject = join(data, ".claude", "projects", desk.replace(/[^a-zA-Z0-9]/g, "-"));
  touch(join(claudeProject, "session.jsonl"), `${JSON.stringify({ type: "user", cwd: desk, message: MARKER })}\n`);
  const fuigoSession = join(data, ".fuigo", "sessions", rustUrlEncode(desk));
  touch(join(fuigoSession, "01a0d905", "chat_history.jsonl"), MARKER);
  const otherDesk = join(data, "workspaces", bot.id, "threads", keep);
  touch(join(data, ".fuigo", "sessions", rustUrlEncode(otherDesk), "s", "chat_history.jsonl"), "other conversation");

  // A saved file (Files library) from this conversation: counted in the
  // confirmation, then removed with the conversation.
  touch(join(desk, "report.md"), `# Report ${MARKER}`);
  const saved = await api("POST", "/api/artifacts/register", { botId: bot.id, threadId: doomed, relativePath: "report.md" });
  expect(saved.status, JSON.stringify(saved.body)).toBeLessThan(300);
  const doomedPreview = (await api("GET", `/api/deletion-preview?botId=${bot.id}&threadId=${doomed}`)).body;
  const keepPreview = (await api("GET", `/api/deletion-preview?botId=${bot.id}&threadId=${keep}`)).body;
  expect(doomedPreview).toMatchObject({ savedFiles: 1 });
  expect(keepPreview).toMatchObject({ savedFiles: 0 });
  // The confirmation also counts the messages that go: the typed message and the reply.
  expect(doomedPreview.messages).toBeGreaterThanOrEqual(2);
  expect((await api("GET", `/api/deletion-preview?botId=${bot.id}`)).body).toEqual({ savedFiles: 1, messages: doomedPreview.messages + keepPreview.messages, engines: ["Claude Code"] });
  writeFileSync(join(data, "decisions.ndjson.1"), `${JSON.stringify({ at: new Date().toISOString(), threadId: doomed, botName: "Delete fixture", tool: "Bash", summary: MARKER, decision: "user-allowed", source: "user" })}\n`);
  const deleted = await api("DELETE", `/api/bots/${bot.id}/tasks/${doomed}`);
  expect(deleted.status).toBe(200);
  expect(Array.isArray(deleted.body.leftovers)).toBe(true);
  expect(deleted.body.failed, `${JSON.stringify({ failed: deleted.body.failed, leftovers: deleted.body.leftovers })}\n${serverLog()}`).toBeUndefined();

  for (const path of [desk, join(data, "events", `${doomed}.ndjson`), join(data, "native", `${doomed}.ndjson`), join(data, "native", `${doomed}.previous.ndjson`),
    join(data, "skill-state", bot.id, "task-bundles", doomed), claudeProject, fuigoSession]) expect(existsSync(path), path).toBe(false);
  expect(existsSync(join(data, ".fuigo", "sessions", rustUrlEncode(otherDesk)))).toBe(true);
  expect((await api("GET", `/api/deletion-preview?botId=${bot.id}&threadId=${doomed}`)).status).toBe(404);
  expect(readdirSync(join(data, "artifact-files")).filter((name) => !name.startsWith("."))).toEqual([]);
  expect(existsSync(join(data, "workspaces", bot.id, "MEMORY.md"))).toBe(true);
  expect(existsSync(join(data, "pending-deletions.json")) ? JSON.parse(readFileSync(join(data, "pending-deletions.json"), "utf8")) : []).toEqual([]);
  expect((await api("POST", "/api/deletions/retry")).body.result.still).toEqual([]);
  expect((await api("GET", "/api/deletions/owed")).body.notices).not.toContainEqual(expect.objectContaining({ id: "owed:fuigo" }));

  const db = new DatabaseSync(join(data, "messages.db"), { readOnly: true });
  try {
    expect(db.prepare("SELECT count(*) AS n FROM messages WHERE thread_id=?").get(doomed)?.n).toBe(0);
    expect(db.prepare("SELECT count(*) AS n FROM messages WHERE thread_id=?").get(keep)?.n).not.toBe(0);
    expect(db.prepare("SELECT count(*) AS n FROM memory_sources WHERE thread_id=? AND state!='deleted'").get(doomed)?.n).toBe(0);
  } finally { db.close(); }
  // Nothing on disk still holds the conversation's words. The fake engine's
  // own prompt dump and the scratch folder belong to the fixture, not Murage.
  // Memory's search index drops the record in the background.
  await expect.poll(() => filesHolding(data, (path) => path.endsWith("fake-claude-dump.json") || path === join(data, "tmp")), { timeout: 20_000 }).toEqual([]);
  await fixture.restart();
  headers["x-murage-surface-secret"] = (await api("GET", "/api/desktop-secret")).body.secret;
  expect((await api("GET", `/api/deletion-preview?botId=${bot.id}&threadId=${doomed}`)).status).toBe(404);
  expect((await api("GET", "/api/deletions/owed")).body.notices).not.toContainEqual(expect.objectContaining({ id: "owed:fuigo" }));
  expect(existsSync(join(data, "pending-deletions.json")) ? JSON.parse(readFileSync(join(data, "pending-deletions.json"), "utf8")) : []).toEqual([]);
}, 60_000);

it("opens the file named by a completed Fuigo write in the chat's own folder", async () => {
  const created = await api("POST", "/api/bots", { name: "File writer", modelSelection: { instanceId: "fuigo", model: "fake-acp-model" } });
  expect(created.status).toBe(201);
  const { id, threadId } = created.body.bot;
  expect((await raiseLevel(api, id, { fullAccess: true, acknowledgeFullAccess: true })).status).toBe(200);
  expect((await api("POST", `/api/bots/${id}/messages`, { text: "Write the shopping list here" })).status).toBe(202);
  const path = join(data, "workspaces", id, "threads", threadId, "shopping-list.txt");
  const messages = async () => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).body.messages;
  await expect.poll(async () => {
    if (existsSync(path)) return "written";
    return (await messages()).map((row: { tool?: { name?: string }; text?: string }) => row.tool?.name ?? row.text).filter(Boolean).slice(-4);
  }, { timeout: 20_000 }).toBe("written");
  const cards = async () => {
    return (await messages()).filter((row: { artifactIds?: string[] }) => row.artifactIds?.length);
  };
  await expect.poll(async () => (await cards()).flatMap((card: { artifactIds: string[] }) => card.artifactIds)).toEqual([expect.any(String)]);
  const [card] = await cards();
  expect((await api("GET", `/api/artifacts/${card.artifactIds[0]}/preview`)).body).toMatchObject({
    content: readFileSync(path, "utf8"), artifact: { name: "shopping-list.txt", threadId },
  });
});

it("removes a channel conversation's member folders and engine history, then a bot's with it", async () => {
  const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options;
  const bot = (await api("POST", "/api/bots", { name: "Channel member", modelSelection: { instanceId: "verification", model: models[0].id } })).body.bot;
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
  const group = (await api("POST", "/api/groups", { name: "Delete room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).body.group;
  const keep = group.threadId as string;
  const doomed = (await api("POST", `/api/groups/${group.id}/tasks`, {})).body.group.threadId as string;
  expect(doomed).not.toBe(keep);
  expect((await api("POST", `/api/groups/${group.id}/messages`, { threadId: doomed, text: `channel ${MARKER}` })).status).toBeLessThan(300);
  const desk = join(data, "workspaces", bot.id, "threads", doomed);
  await expect.poll(() => existsSync(join(data, "events", `${doomed}.ndjson`)) && existsSync(desk), { timeout: 20_000 }).toBe(true);
  const fuigoSession = join(data, ".fuigo", "sessions", rustUrlEncode(desk));
  touch(join(fuigoSession, "s", "chat_history.jsonl"), MARKER);

  // refused (409) while the member's turn is still settling
  let deleted = await api("DELETE", `/api/groups/${group.id}/tasks/${doomed}`);
  await expect.poll(async () => deleted.status === 409 ? (deleted = await api("DELETE", `/api/groups/${group.id}/tasks/${doomed}`)).status : deleted.status, { timeout: 20_000 }).toBe(200);
  expect(Array.isArray(deleted.body.leftovers)).toBe(true);
  for (const path of [desk, fuigoSession, join(data, "events", `${doomed}.ndjson`), join(data, "native", `${doomed}.ndjson`)]) expect(existsSync(path), path).toBe(false);

  // Deleting the bot takes every conversation's engine history, not only its folder.
  const botDesk = join(data, "workspaces", bot.id, "threads", bot.threadId);
  mkdirSync(botDesk, { recursive: true });
  const botSession = join(data, ".fuigo", "sessions", rustUrlEncode(botDesk));
  touch(join(botSession, "s", "chat_history.jsonl"), MARKER);
  const rootSession = join(data, ".fuigo", "sessions", rustUrlEncode(join(data, "workspaces", bot.id)));
  touch(join(rootSession, "s", "chat_history.jsonl"), MARKER);
  const removed = await api("DELETE", `/api/bots/${bot.id}`);
  expect(removed.status).toBe(200);
  expect(Array.isArray(removed.body.leftovers)).toBe(true);
  expect(existsSync(join(data, "workspaces", bot.id))).toBe(false);
  expect(existsSync(botSession)).toBe(false);
  expect(existsSync(rootSession)).toBe(false);
}, 60_000);

it("deletes a bot's only conversation and leaves a fresh one, like a channel's", async () => {
  const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options;
  const bot = (await api("POST", "/api/bots", { name: "Only one", modelSelection: { instanceId: "verification", model: models[0].id } })).body.bot;
  const only = bot.threadId as string;
  expect((await api("GET", "/api/bots?messages=0")).body.bots.find((item: any) => item.id === bot.id).tasks).toHaveLength(1);
  // The owner was offered Delete, confirmed it, and got "a bot keeps at least one task".
  const deleted = await api("DELETE", `/api/bots/${bot.id}/tasks/${only}`);
  expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
  expect(deleted.body.bot.threadId).not.toBe(only);
  expect(deleted.body.bot.tasks).toHaveLength(1);
  expect(deleted.body.bot.tasks[0]).toMatchObject({ threadId: deleted.body.bot.threadId, title: "New task" });
  expect(deleted.body.bot.messages).toEqual([]);
  const other = (await api("POST", "/api/bots", { name: "Other", modelSelection: bot.modelSelection })).body.bot;
  for (const [owner, thread] of [[other.id, only], [other.id, deleted.body.bot.threadId], [bot.id, "never-created"]]) {
    const missing = await api("DELETE", `/api/bots/${owner}/tasks/${thread}`);
    expect(missing.status).toBe(404);
    expect(missing.body.error).toBe("That conversation is already gone.");
  }
  const again = await api("DELETE", `/api/bots/${bot.id}/tasks/${only}`);
  expect(again.status).toBe(200);
  expect(again.body.bot.tasks).toEqual(deleted.body.bot.tasks);
  expect(again.body.bot.threadId).toBe(deleted.body.bot.threadId);
}, 30_000);

it("removes a project desk's own folder with its conversation, and nothing beside it", async () => {
  const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options;
  const bot = (await api("POST", "/api/bots", { name: "Desk", modelSelection: { instanceId: "verification", model: models[0].id } })).body.bot;
  const other = bot.threadId as string;
  const home = join(data, "workspaces", bot.id), gone = join(home, "project-threads", other), beside = join(home, "project-threads", "another-desk", "note.md");
  touch(join(gone, "note.md"), MARKER);
  touch(beside, "kept");
  const session = join(data, ".fuigo", "sessions", rustUrlEncode(gone));
  touch(join(session, "s", "chat_history.jsonl"), MARKER);
  const deleted = await api("DELETE", `/api/bots/${bot.id}/tasks/${other}`);
  expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
  expect([existsSync(gone), existsSync(session), existsSync(beside)]).toEqual([false, false, true]);
  // An ordinary conversation leaves a same-named entry under project-threads alone: only a folder that was found is removed.
  const plain = deleted.body.bot.threadId as string, entry = join(home, "project-threads", plain);
  touch(join(home, "threads", plain, "note.md"), MARKER);
  touch(entry, "a file, not a desk");
  const second = await api("DELETE", `/api/bots/${bot.id}/tasks/${plain}`);
  expect(second.status, JSON.stringify(second.body)).toBe(200);
  expect([existsSync(join(home, "threads", plain)), existsSync(entry)]).toEqual([false, true]);
  // Another conversation's project folder, chosen by the owner for this one: it stays, and the answer says so.
  const chosen = dirname(beside), started = await api("POST", `/api/bots/${bot.id}/tasks`, { cwd: chosen });
  expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
  const chooser = started.body.bot.threadId as string;
  expect(chooser).not.toBe(second.body.bot.threadId);
  const third = await api("DELETE", `/api/bots/${bot.id}/tasks/${chooser}`);
  expect(third.status, JSON.stringify(third.body)).toBe(200);
  expect([existsSync(beside), JSON.stringify(third.body.leftovers)]).toEqual([true, expect.stringContaining("another-desk")]);
}, 30_000);

it("Finish now keeps the deleted chat owed while its engine is open or unchecked", async () => {
  const local = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const fs = await import('node:fs'), path = await import('node:path');
    const {EventEmitter} = await import('node:events');
    const {useFakeExclusion, proc} = await import(${JSON.stringify(new URL("./testing/engine-exclusion-fake.ts", import.meta.url).href)});
    const {engineHistoryTestHooks} = await import(${JSON.stringify(new URL("./engine-history-offthread.ts", import.meta.url).href)});
    const {runEngineHistoryJob} = await import(${JSON.stringify(new URL("./engine-history-run.ts", import.meta.url).href)});
    const dir = process.env.MURAGE_DATA_DIR;
    const configPath = path.join(dir, 'config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config.instances.fuigo = {driver: 'fuigoAgent', displayName: 'Fuigo fixture', environment: {FUIGO_HOME: path.join(dir, '.fuigo')}};
    fs.writeFileSync(configPath, JSON.stringify(config));
    const fake = useFakeExclusion();
    fake.onProcesses = () => {
      if (fs.existsSync(path.join(dir, 'fixture-engine-open'))) return [proc('/usr/local/bin/fuigo', ['fuigo'], 4243)];
      if (fs.existsSync(path.join(dir, 'fixture-engine-unchecked'))) return [{...proc('node', ['node'], 4243), argv: null}];
      return [];
    };
    engineHistoryTestHooks.createWorker = () => new class extends EventEmitter {
      threadId = 11;
      postMessage(job) { setImmediate(() => this.emit('message', {type: 'result', result: runEngineHistoryJob(job)})); }
      terminate() { setImmediate(() => this.emit('exit', 0)); return Promise.resolve(0); }
    };
    const clock = Date.now;
    Date.now = () => clock() + (fs.existsSync(path.join(dir, 'fixture-grace-ended')) ? 121000 : 0);
  ` });
  try {
    const data = realpathSync.native(local.info.dataDir);
    const proof = await (await fetch(`${local.info.url}/api/desktop-secret`)).json() as { secret: string };
    const request = async (method: string, route: string, body?: object) => {
      const response = await fetch(`${local.info.url}${route}`, { method, headers: { "content-type": "application/json",
        "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret }, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() as any };
    };
    const models = (await request("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "verification").models.options;
    const bot = (await request("POST", "/api/bots", { name: "Retry fixture", modelSelection: { instanceId: "verification", model: models[0].id } })).body.bot;
    const doomed = (await request("POST", `/api/bots/${bot.id}/tasks`, { title: "Doomed" })).body.task.threadId;
    const desk = join(data, "workspaces", bot.id, "threads", doomed);
    touch(join(desk, "notes.txt"), "delete this");
    const shared = join(data, ".fuigo", "logs", "unified.jsonl");
    const transcript = join(data, ".fuigo", "sessions", rustUrlEncode(desk), "session-fixture", "chat_history.jsonl");
    touch(transcript, MARKER);
    const kept = JSON.stringify({ sid: "another-session", text: "keep this" });
    touch(shared, `${JSON.stringify({ sid: "session-fixture", text: MARKER })}\n${kept}\n`);
    const open = join(data, "fixture-engine-open"), unchecked = join(data, "fixture-engine-unchecked");
    touch(open, "");
    expect((await request("DELETE", `/api/bots/${bot.id}/tasks/${doomed}`)).status).toBe(200);
    touch(transcript, MARKER);
    touch(join(data, "fixture-grace-ended"), "");
    expect((await request("GET", "/api/deletions/owed")).body.notices, readFileSync(local.info.logPath, "utf8").split("\n").filter(line => /conversation deletion|home not read/.test(line)).slice(-10).join("\n")).toContainEqual(expect.objectContaining({ id: "owed:fuigo", tryAgain: true }));
    const retry = () => request("POST", "/api/deletions/retry");
    const whileOpen = await retry();
    expect(whileOpen.body.result.line).toContain("Fuigo is still open");
    expect(whileOpen.body.result.finished).toEqual([]);
    expect(existsSync(transcript) ? readFileSync(transcript, "utf8") : null).toBe(MARKER);
    expect(readFileSync(shared, "utf8")).toContain(MARKER);
    unlinkSync(open);
    touch(unchecked, "");
    const whileUnchecked = await retry();
    expect(whileUnchecked.body.result.line).toContain("could not check whether Fuigo is open");
    expect(whileUnchecked.body.notices).toContainEqual(expect.objectContaining({ id: "owed:fuigo", code: "engine-unchecked", tryAgain: true }));
    expect(existsSync(transcript) ? readFileSync(transcript, "utf8") : null).toBe(MARKER);
    expect(readFileSync(shared, "utf8")).toContain(MARKER);
    unlinkSync(unchecked);
    const finished = await retry();
    expect(finished.body.result.finished).toEqual(["fuigo"]);
    expect(finished.body.notices).toEqual([]);
    expect((await request("GET", "/api/deletions/owed")).body.notices).toEqual([]);
    expect(readFileSync(shared, "utf8")).not.toContain(MARKER);
    expect(readFileSync(shared, "utf8")).toContain(kept);
    expect(existsSync(transcript)).toBe(false);
  } finally { await local.close(); }
}, 60_000);
