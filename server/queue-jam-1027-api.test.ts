// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Whether a chat may start a turn has one answer, for a typed message and for what waits in the queue (a widget's answer, a shared line).
// A real server and stand-in engine processes. Rows: a turn whose engine settings were saved while it closed; a start on a store as
// 1.0.26 left it, with the earlier engine gone and with it still running; Murage closed in the middle of a turn.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ENGINE_STOP_UNCONFIRMED_SENTENCE } from "../shared/engine-close-copy.ts";
import { TERMS_VERSION } from "../shared/terms.ts";
import { boot, call, until, type World } from "./testing/bots-route.http-fixture.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { builtAddonPath } from "./testing/engine-exclusion-fake.ts";

const CLAUDE = fileURLToPath(new URL("./testing/fake-claude-cli.ts", import.meta.url));
/** The real process list: the stand-in the other tests use names no engine. */
const ADDON = builtAddonPath();
const MINUTE = 60_000;
type Chat = { botId: string; threadId: string };
type Line = { id: string; role: string; kind: string; text?: string; tool?: { name: string; ok?: boolean }; widget?: { id: string } };
let world: World, dir: string, model: string, output = "";
const strays: ChildProcess[] = [];
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function start(home?: string) {
  world = await boot(false, null, { ...(home ? { home } : {}), env: { MURAGE_TERMS_ACCEPTED: TERMS_VERSION, NODE_ENV: "test", MURAGE_ENGINE_EXCLUSION_PATH: ADDON! }, configure: config => {
    config.features = { warmS2r: false }; // an engine that ends after its answer, as on Windows
    config.instances = { jam: { driver: "claudeAgent", config: { cli: CLAUDE }, environment: { CLAUDE_CONFIG_DIR: join(dir, "account"), FAKE_CLAUDE_FINISH_GATE_DIR: join(dir, "finish"),
      FAKE_CLAUDE_DUMP: join(dir, "turn.json"), FAKE_CLAUDE_DUMP_EACH_TURN: "1", FAKE_CLAUDE_SIGTERM_DELAY_MS: "1", FAKE_CLAUDE_SIGTERM_GATE: join(dir, "may-exit") } } };
  } });
  world.headers.connection = "close";
  output = ""; world.child.stdout!.on("data", chunk => { output += chunk; }); world.child.stderr!.on("data", chunk => { output += chunk; });
}
async function stop(signal: NodeJS.Signals = "SIGTERM") {
  const gone = new Promise(resolve => world.child.once("exit", resolve)); world.child.kill(signal); await gone;
}
const store = <T>(work: (db: DatabaseSync) => T, readOnly = true): T => {
  const db = new DatabaseSync(join(world.home, ".murage", "messages.db"), { readOnly, timeout: 5_000 });
  try { return work(db); } finally { db.close(); }
};
const owed = (chat: Chat) => store(db => Number((db.prepare("SELECT count(*) AS n FROM turn_cleanup_owed WHERE thread_id=? AND kind='release' AND status='pending'").get(chat.threadId) as { n: number }).n));
const status = (chat: Chat, text: string) => store(db => (db.prepare("SELECT status FROM owner_sends WHERE thread_id=? AND text=? ORDER BY seq DESC LIMIT 1").get(chat.threadId, text) as { status: string } | undefined)?.status);
const lines = async (chat: Chat) => (await call(world, "GET", `/api/threads/${chat.threadId}/messages?limit=100`)).body.messages as Line[];
const answered = async (chat: Chat, text: string) => {
  const all = await lines(chat), from = all.findIndex(line => line.role === "user" && line.text === text);
  return from >= 0 && all.slice(from + 1).some(line => line.role === "bot" && line.kind === "text");
};
const ran = async (chat: Chat, text: string, ms = 45_000) => {
  try { await until(() => answered(chat, text), text, ms); }
  catch { throw Error(`no answer to "${text}": ${status(chat, text)}, owed ${owed(chat)}; ${JSON.stringify((await lines(chat)).slice(-5).map(line => line.text ?? line.tool?.name))}\n${output.split("\n").filter(line => /\[(queue|sends|turn|earlier-engine)\]/.test(line)).slice(-12).join("\n")}`); }
};
const idle = (chat: Chat) => until(async () => ((await call(world, "GET", "/api/bots?messages=0")).body.bots as Array<{ id: string; busy?: boolean }>).find(bot => bot.id === chat.botId)?.busy !== true, "the bot is idle", 30_000);
async function chatOf(name: string): Promise<Chat> {
  const made = await call(world, "POST", "/api/bots", { name, modelSelection: { instanceId: "jam", model } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  expect((await call(world, "PATCH", `/api/bots/${made.body.bot.id}`, { settingsScope: "defaults", computer: "off", browser: false })).status).toBe(200);
  return { botId: made.body.bot.id, threadId: made.body.bot.threadId };
}
async function type(chat: Chat, text: string) {
  const sent = await call(world, "POST", `/api/bots/${chat.botId}/messages`, { threadId: chat.threadId, text, sendId: `jam-${chat.threadId}-${text.replaceAll(" ", "-")}` });
  expect(sent.status, `${text} ${JSON.stringify(sent.body)}`).toBeLessThan(300);
}
/** Puts an open widget into the chat's newest line, while Murage is closed. */
const card = (chat: Chat, id: string) => store(db => {
  const row = db.prepare("SELECT rowid AS at, id, json FROM messages WHERE thread_id=? AND json LIKE '%\"role\":\"bot\"%' ORDER BY rowid DESC LIMIT 1").get(chat.threadId) as { at: number; id: string; json: string };
  const line = JSON.parse(row.json) as Line;
  db.prepare("UPDATE messages SET json=? WHERE rowid=?").run(JSON.stringify({ ...line, widget: { id: line.id, root: { type: "Card", title: id, confirm: { label: `Pick ${id}`, action: { type: id } }, children: [{ type: "Text", value: id }] } } }), row.at);
  return row.id;
}, false);
async function press(chat: Chat, widgetId: string): Promise<string> {
  const pressed = await call(world, "POST", `/api/threads/${chat.threadId}/widgets/${widgetId}/respond`, { ref: "confirm", rev: 0 });
  expect(pressed.status, JSON.stringify(pressed.body)).toBe(200);
  return pressed.body.text as string;
}
/** A finished turn's note as 1.0.26 leaves it when the engine's close was never seen. */
const leaveNote = (chat: Chat) => store(db => {
  const changed = db.prepare(`UPDATE turn_cleanup_owed SET status='pending' WHERE kind='release' AND terminal_revision IS NOT NULL AND rowid=
    (SELECT max(rowid) FROM turn_cleanup_owed WHERE thread_id=? AND kind='release')`).run(chat.threadId).changes;
  expect(Number(changed), "setup: the note is there").toBe(1);
}, false);
/** A waiting row in the store with its receipt, accepted `ago` ms ago, made from the chat's own finished row. */
const waiting = (chat: Chat, text: string, ago: number, more: Record<string, string | number | null> = {}) => store(db => {
  const row = db.prepare("SELECT * FROM owner_sends WHERE thread_id=? ORDER BY seq DESC LIMIT 1").get(chat.threadId) as Record<string, string | number | null>;
  const { seq: _seq, ...rest } = row, id = `${text.replaceAll(" ", "-")}-${chat.threadId}`;
  const next: Record<string, string | number | null> = { ...rest, queue_id: `q-${id}`, send_id: `s-${id}`, fingerprint: `f-${id}`, text, prompt: null, status: "queued", dispatched: 0, message_id: null, turn_id: null, notice: null, created_at: Date.now() - ago, updated_at: Date.now() - ago, ...more };
  const receipt = db.prepare("SELECT * FROM send_attempts WHERE thread_id=? AND send_id=?").get(chat.threadId, row.send_id!) as Record<string, string | number | null>;
  const attempt: typeof next = { ...receipt, attempt_id: `a-${id}`, send_id: next.send_id!, queue_id: next.queue_id!, fingerprint: next.fingerprint!, isolated: next.isolated!, queue_only: next.queue_only!, phase: "queued", delivery: "not_submitted", replay_policy: "exclude",
    revision: 1, binding_epoch: 0, message_id: null, terminal_outcome: null, terminal_reason: null, terminal_at: null, cleanup_owed: 0, created_at: next.created_at!, updated_at: next.created_at! };
  for (const [table, values] of [["owner_sends", next], ["send_attempts", attempt]] as const) {
    const names = Object.keys(values);
    db.prepare(`INSERT INTO ${table} (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`).run(...Object.values(values));
  }
}, false);
const posix = process.platform !== "win32";

describe.skipIf(!ADDON)("one answer to: may this chat start a turn", () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "queue-jam-")); mkdirSync(join(dir, "finish")); writeFileSync(join(dir, "may-exit"), "");
    chmodSync(CLAUDE, 0o755);
    await start();
    model = ((await call(world, "GET", "/api/instances")).body.instances as any[]).find(found => found.instanceId === "jam").models.options[0].id;
  }, 120_000);
  afterAll(async () => {
    for (const child of strays) child.kill("SIGKILL");
    if (world?.child.exitCode === null && world.child.signalCode === null) await stop();
    if (world) await removeTempDir(world.home); if (dir) await removeTempDir(dir);
  }, 30_000);

  it.skipIf(!posix)("a turn whose engine was still closing when the engine settings were saved: two typed turns, then a shared line, a widget's answer and a message behind them, all run by themselves", async () => {
    const chat = await chatOf("Jam reload"); await type(chat, "seed"); await ran(chat, "seed"); await until(() => owed(chat) === 0, "the seed closed", 20_000);
    await stop(); const widget = card(chat, "alpha"); await start(world.home);
    rmSync(join(dir, "may-exit"));
    await type(chat, "first __fixture_fail_turn__");
    await until(() => owed(chat) === 1, "the failed turn waits for its engine", 30_000);
    const other = join(dir, "cli-2"); writeFileSync(other, `#!/bin/sh\nexec '${process.execPath}' --no-warnings --experimental-strip-types '${CLAUDE}' "$@"\n`); chmodSync(other, 0o755);
    const saving = call(world, "PATCH", "/api/instances/jam", { cli: other });
    await pause(6_000); writeFileSync(join(dir, "may-exit"), "");
    expect((await saving).status).toBe(200);
    await idle(chat);
    await type(chat, "second"); await ran(chat, "second"); await idle(chat);
    await type(chat, "third"); await ran(chat, "third"); await idle(chat);
    waiting(chat, "shared words", 0, { via: "share", queue_only: 1, isolated: 1, origin: "unproven" }); // as the share door leaves it: it always waits for the queue
    const answer = await press(chat, widget); await type(chat, "behind the answer");
    await ran(chat, "shared words"); await ran(chat, answer); await ran(chat, "behind the answer");
    await until(() => owed(chat) === 0, "nothing is owed any more", 20_000);
  }, 240_000);

  it("a store as 1.0.26 left it, its engine gone: a widget's answer and the message behind it run; what waited goes out only when it is the owner's own and younger than 15 minutes", async () => {
    const names = ["Jam fresh", "Jam old", "Jam share", "Jam answer"] as const, chats: Chat[] = [];
    for (const name of names) { const chat = await chatOf(name); await type(chat, "seed"); await ran(chat, "seed"); await until(() => owed(chat) === 0, "the seed closed", 20_000); chats.push(chat); }
    const [fresh, old, share, answer] = chats as [Chat, Chat, Chat, Chat];
    await stop();
    for (const chat of chats) leaveNote(chat);
    waiting(fresh, "five minutes old", 5 * MINUTE);
    waiting(old, "twenty minutes old", 20 * MINUTE); waiting(old, "two minutes old", 2 * MINUTE);
    waiting(share, "shared words", 2 * MINUTE, { via: "share", queue_only: 1, isolated: 1, origin: "unproven" });
    const widget = card(answer, "beta");
    await start(world.home);
    const words = await press(answer, widget); await type(answer, "behind the answer");
    await ran(answer, words); await ran(answer, "behind the answer");
    await ran(fresh, "five minutes old"); await ran(old, "two minutes old");
    expect([status(old, "twenty minutes old"), status(share, "shared words")]).toEqual(["refused", "refused"]);
    const chips = (await call(world, "GET", "/api/bots")).body;
    expect(JSON.stringify(chips), "the owner still has the words, with Send again").toContain("twenty minutes old");
    for (const chat of chats) expect(owed(chat)).toBe(0);
    await stop(); await start(world.home); await pause(4_000);
    expect(status(old, "twenty minutes old"), "never sent by itself, not at a later start either").toBe("refused");
    expect((await lines(old)).some(line => line.text === "twenty minutes old")).toBe(false);
  }, 240_000);

  it.skipIf(!posix)("the same store with that engine still running: nothing starts beside it, typed or queued; the owner reads one line with a way on; it all runs once the engine ends", async () => {
    const chat = await chatOf("Jam alive"); await type(chat, "seed"); await ran(chat, "seed"); await until(() => owed(chat) === 0, "the seed closed", 20_000);
    await stop(); leaveNote(chat); const widget = card(chat, "gamma");
    const stray = spawn(process.execPath, ["--no-warnings", "--experimental-strip-types", CLAUDE, "-p"], { argv0: "claude", detached: true, stdio: ["pipe", "ignore", "ignore"], env: { PATH: process.env.PATH, HOME: dir } });
    strays.push(stray); await pause(1_500); expect(stray.exitCode, "setup: the earlier engine runs").toBeNull();
    await start(world.home);
    await type(chat, "typed beside it"); const words = await press(chat, widget);
    const told = async () => (await lines(chat)).filter(line => line.tool?.name.includes(ENGINE_STOP_UNCONFIRMED_SENTENCE)).length;
    await until(async () => await told() === 1, "the owner's line", 60_000).catch(async error => { throw Error(`${error}; ${JSON.stringify((await lines(chat)).slice(-6).map(line => line.text ?? line.tool?.name))}\n${output.slice(-3_000)}`); });
    await pause(4_000);
    expect([await told(), status(chat, "typed beside it"), status(chat, words), owed(chat)]).toEqual([1, "queued", "queued", 1]);
    const logged = output.split("\n").filter(line => line.startsWith("[queue]") && line.includes(chat.threadId));
    expect(logged.length, output.slice(-2_000)).toBeGreaterThan(0);
    expect(logged.length, logged.join("\n")).toBeLessThanOrEqual(4);
    expect(logged.join("\n")).not.toContain("typed beside it");
    stray.kill("SIGKILL");
    await ran(chat, "typed beside it", 60_000); await ran(chat, words);
    await until(() => owed(chat) === 0, "nothing is owed any more", 20_000);
  }, 240_000);

  it.each([["quit", "SIGTERM"], ["killed", "SIGKILL"]] as const)("Murage %s in the middle of a turn: after the start a widget's answer runs", async (name, signal) => {
    const chat = await chatOf(`Jam ${name}`); await type(chat, "seed"); await ran(chat, "seed"); await until(() => owed(chat) === 0, "the seed closed", 20_000);
    await stop(); const widget = card(chat, "delta"); await start(world.home);
    await type(chat, "__fixture_hold_authority__ long work");
    await until(() => existsSync(join(dir, "turn.json")) && readFileSync(join(dir, "turn.json"), "utf8").includes("long work"), "the turn reached its engine", 30_000);
    const engine = Number(JSON.parse(readFileSync(join(dir, "turn.json"), "utf8")).pid);
    await stop(signal);
    await until(() => { try { process.kill(engine, 0); return false; } catch { return true; } }, "the engine ended with it", 10_000).catch(() => { process.kill(engine, "SIGKILL"); });
    await start(world.home);
    const words = await press(chat, widget);
    await ran(chat, words);
    expect((await lines(chat)).filter(line => line.text?.includes("long work") && line.role === "user").length, "the cut turn is not run again").toBe(1);
  }, 240_000);
});
