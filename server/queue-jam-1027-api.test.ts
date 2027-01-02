// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Whether a chat may start a turn has one answer, for a typed message and for what waits in the queue (a widget's answer, a shared line).
// A real server and stand-in engine processes. Rows: a turn whose engine settings were saved while it closed; a start on a store as
// 1.0.26 left it, alone and beside programs Murage did not start; Murage closed or killed in the middle of a turn, its engine left running.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TERMS_VERSION } from "../shared/terms.ts";
import { boot, call, until, type World } from "./testing/bots-route.http-fixture.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { builtAddonPath } from "./testing/engine-exclusion-fake.ts";

const CLAUDE = fileURLToPath(new URL("./testing/fake-claude-cli.ts", import.meta.url));
/** The real process list: the stand-in the other tests use holds no real process. */
const ADDON = builtAddonPath();
const MINUTE = 60_000;
type Chat = { botId: string; threadId: string };
type Line = { id: string; role: string; kind: string; text?: string; tool?: { name: string; ok?: boolean }; widget?: { id: string } };
let world: World, dir: string, model: string, output = "";
const strays: ChildProcess[] = [];
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function start(home?: string, env: Record<string, string> = {}) {
  world = await boot(false, null, { ...(home ? { home } : {}), env: { ...env, MURAGE_TERMS_ACCEPTED: TERMS_VERSION, NODE_ENV: "test", MURAGE_ENGINE_EXCLUSION_PATH: ADDON! }, configure: config => {
    config.features = { warmS2r: false }; // an engine that ends after its answer, as on Windows
    // stubborn: an engine that ignores a polite signal and a closed input
    config.instances = { stubborn: { driver: "claudeAgent", config: { cli: CLAUDE }, environment: { CLAUDE_CONFIG_DIR: join(dir, "account"), FAKE_CLAUDE_FINISH_GATE_DIR: join(dir, "finish"),
      FAKE_CLAUDE_DUMP: join(dir, "stubborn.json"), FAKE_CLAUDE_DUMP_EACH_TURN: "1", FAKE_CLAUDE_IGNORE_TERM: "1" } }, jam: { driver: "claudeAgent", config: { cli: CLAUDE }, environment: { CLAUDE_CONFIG_DIR: join(dir, "account"), FAKE_CLAUDE_FINISH_GATE_DIR: join(dir, "finish"),
      FAKE_CLAUDE_DUMP: join(dir, "turn.json"), FAKE_CLAUDE_DUMP_EACH_TURN: "1", FAKE_CLAUDE_DUMP_LOG: join(dir, "queue-prompts.jsonl"), FAKE_CLAUDE_SIGTERM_DELAY_MS: "1", FAKE_CLAUDE_SIGTERM_GATE: join(dir, "may-exit") } } };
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
async function untilAborted(check: () => boolean | Promise<boolean>, signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted();
    if (await check()) return;
    await pause(25);
  }
}
const ran = async (chat: Chat, text: string, ms = 45_000) => {
  try { await until(() => answered(chat, text), text, ms); }
  catch { throw Error(`no answer to "${text}": ${status(chat, text)}, owed ${owed(chat)}; ${JSON.stringify((await lines(chat)).slice(-5).map(line => line.text ?? line.tool?.name))}\n${output.split("\n").filter(line => /\[(queue|sends|turn|earlier-engine|procs)\]|claude mcp gate/.test(line)).slice(-12).join("\n")}`); }
};
const idle = (chat: Chat) => until(async () => ((await call(world, "GET", "/api/bots?messages=0")).body.bots as Array<{ id: string; busy?: boolean }>).find(bot => bot.id === chat.botId)?.busy !== true, "the bot is idle", 30_000);
async function chatOf(name: string, instanceId = "jam"): Promise<Chat> {
  const made = await call(world, "POST", "/api/bots", { name, modelSelection: { instanceId, model } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  expect((await call(world, "PATCH", `/api/bots/${made.body.bot.id}`, { settingsScope: "defaults", computer: "off", browser: false })).status).toBe(200);
  return { botId: made.body.bot.id, threadId: made.body.bot.threadId };
}
const typedSendId = (chat: Chat, text: string) => `jam-${chat.threadId}-${text.replaceAll(" ", "-")}`.slice(0, 80);
async function type(chat: Chat, text: string) {
  const sent = await call(world, "POST", `/api/bots/${chat.botId}/messages`, { threadId: chat.threadId, text, sendId: typedSendId(chat, text) });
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
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const seeded = async (name: string) => { const chat = await chatOf(name); await type(chat, "seed"); await ran(chat, "seed"); await until(() => owed(chat) === 0, "the seed closed", 20_000); return chat; };
const share = { via: "share", queue_only: 1, isolated: 1, origin: "unproven" };

describe.skipIf(!ADDON)("one answer to: may this chat start a turn", () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "queue-jam-")); mkdirSync(join(dir, "finish")); writeFileSync(join(dir, "may-exit"), "");
    chmodSync(CLAUDE, 0o755);
    await start();
    expect((await call(world, "POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
    model = ((await call(world, "GET", "/api/instances")).body.instances as any[]).find(found => found.instanceId === "jam").models.options[0].id;
  }, 120_000);
  afterAll(async () => {
    for (const child of strays) child.kill("SIGKILL");
    if (world?.child.exitCode === null && world.child.signalCode === null) await stop();
    if (world) await removeTempDir(world.home); if (dir) await removeTempDir(dir);
  }, 30_000);

  // Windows has no polite signal: an engine there never closes slowly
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

  it("a store as 1.0.26 left it, the first look at what it left failing: a widget's answer and the message behind it run; what waited goes out only when it is the owner's own and younger than 15 minutes", async () => {
    const names = ["Jam fresh", "Jam old", "Jam share", "Jam answer"] as const, chats: Chat[] = [];
    for (const name of names) { const chat = await chatOf(name); await type(chat, "seed"); await ran(chat, "seed"); await until(() => owed(chat) === 0, "the seed closed", 20_000); chats.push(chat); }
    const [fresh, old, shared, answer] = chats as [Chat, Chat, Chat, Chat];
    await stop();
    for (const chat of chats) leaveNote(chat);
    waiting(fresh, "five minutes old", 5 * MINUTE);
    waiting(old, "twenty minutes old", 20 * MINUTE); waiting(old, "from the future", -5 * MINUTE); waiting(old, "two minutes old", 2 * MINUTE);
    waiting(shared, "shared words", 2 * MINUTE, share);
    const widget = card(answer, "beta");
    // the database is busy at the first read of what is still owed
    const attempts = pathToFileURL(fileURLToPath(new URL("./send-attempt-state.ts", import.meta.url))).href;
    writeFileSync(join(dir, "first-read-fails.mjs"), `if (/[\\\\/]server[\\\\/]index\\.ts$/.test(process.argv[1] ?? "")) {
      const { SendAttemptStore } = await import(${JSON.stringify(attempts)}), proto = SendAttemptStore.prototype, real = proto.owedReleases;
      proto.owedReleases = function () { proto.owedReleases = real; console.log("[sends] fixture: the first read failed"); throw new Error("database is locked"); };
    }`);
    await start(world.home, { NODE_OPTIONS: `--no-warnings --experimental-strip-types --import=${pathToFileURL(join(dir, "first-read-fails.mjs")).href}` });
    const words = await press(answer, widget); await type(answer, "behind the answer");
    await ran(answer, words); await ran(answer, "behind the answer");
    await ran(fresh, "five minutes old"); await ran(old, "two minutes old");
    expect([status(old, "twenty minutes old"), status(old, "from the future"), status(shared, "shared words")]).toEqual(["refused", "refused", "refused"]);
    const chips = (await call(world, "GET", "/api/bots")).body;
    expect(JSON.stringify(chips), "the owner still has the words, with Send again").toContain("twenty minutes old");
    await type(shared, "typed after it"); await ran(shared, "typed after it"); // a chat whose only leftover was refused closes its note at its next start
    await until(() => chats.every(chat => owed(chat) === 0), "nothing is owed any more", 20_000);
    await stop(); await start(world.home); await pause(4_000);
    expect(status(old, "twenty minutes old"), "never sent by itself, not at a later start either").toBe("refused");
    expect((await lines(old)).some(line => line.text === "twenty minutes old")).toBe(false);
  }, 240_000);

  const programs = [
    ["the Codex desktop app", "/Applications/Codex.app/Contents/MacOS/Codex", []],
    ["the OpenCode desktop app", "/Applications/OpenCode.app/Contents/MacOS/opencode", []],
    ["Cursor on Linux", "/usr/share/cursor/cursor", []],
    ["a codex app-server of the same user", "codex", ["app-server"]],
  ] as const;
  const beside = async ([name, argv0, args]: typeof programs[number], signal: AbortSignal, timed: boolean) => {
    const chat = await seeded(`Jam beside ${name}`);
    await stop(); leaveNote(chat); const widget = card(chat, "gamma");
    const program = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", ...args], { argv0, detached: true, stdio: "ignore" });
    strays.push(program); await once(program, "spawn");
    await start(world.home);
    const history = join(dir, "queue-prompts.jsonl");
    const prompts = () => readFileSync(history, "utf8").trim().split("\n");
    const from = prompts().length;
    waiting(chat, "shared after the start", 0, share);
    const text = "typed beside it";
    const [, words] = await Promise.all([type(chat, text), press(chat, widget)]);
    const reply = (line: string) => timed ? ran(chat, line, 15_000) : untilAborted(() => answered(chat, line), signal);
    await reply(text);
    await reply(words);
    const delivery = (sendId: string) => store(db => db.prepare(`SELECT a.delivery, a.terminal_outcome AS outcome, b.provider_turn_id AS turnId
      FROM send_attempts a JOIN send_attempt_bindings b ON b.attempt_id=a.attempt_id AND b.binding_epoch=a.binding_epoch
      WHERE a.thread_id=? AND a.send_id=?`).get(chat.threadId, sendId));
    const sendIds = [typedSendId(chat, text), `widget-${widget}`];
    const completed = { delivery: "submitted", outcome: "completed", turnId: expect.stringMatching(/.+/) };
    const receipts = () => sendIds.map(delivery);
    if (timed) await expect.poll(receipts, { timeout: 15_000 }).toEqual([completed, completed]);
    else {
      await untilAborted(() => receipts().every(row => row?.outcome != null), signal);
      expect(receipts()).toEqual([completed, completed]);
    }
    const written = prompts().slice(from).map(line => {
      const { prompt, steer } = JSON.parse(line) as { prompt?: string; steer?: string };
      return prompt ?? steer;
    });
    for (const word of [text, words]) expect(written.some(prompt => prompt?.includes(word))).toBe(true);
    await reply("shared after the start");
    await until(() => owed(chat) === 0, "nothing is owed any more", 20_000);
    expect([program.exitCode, program.signalCode]).toEqual([null, null]);
    program.kill("SIGKILL");
  };
  it.for(programs)("the same store beside %s, which Murage did not start: a typed message, a widget's answer and a shared line run at once, and it runs on",
    { timeout: 120_000 }, (program, { signal }) => beside(program, signal, false));
  it.for(programs)("the store beside %s delivers its queued messages within the quiet-host budget",
    { timeout: 120_000, tags: ["perf-budget"] }, async (program, { signal }) => {
      const start = performance.now(), cpu = process.threadCpuUsage();
      try { await beside(program, signal, true); }
      finally {
        const { user, system } = process.threadCpuUsage(cpu);
        console.log(`[queue-jam] ${program[0]} wall=${(performance.now() - start).toFixed(2)}ms cpu=${((user + system) / 1000).toFixed(2)}ms`);
      }
    });

  it.each([["quit", "SIGTERM"], ["killed", "SIGKILL"]] as const)("Murage %s in the middle of a turn: after the start a widget's answer runs", async (name, signal) => {
    const chat = await seeded(`Jam ${name}`);
    await stop(); const widget = card(chat, "delta"); await start(world.home);
    await type(chat, "__fixture_hold_authority__ long work");
    await until(() => existsSync(join(dir, "turn.json")) && readFileSync(join(dir, "turn.json"), "utf8").includes("long work"), "the turn reached its engine", 30_000);
    const engine = Number(JSON.parse(readFileSync(join(dir, "turn.json"), "utf8")).pid);
    await stop(signal); await start(world.home);
    await until(() => !alive(engine), "its engine is gone", 10_000);
    const words = await press(chat, widget);
    await ran(chat, words);
    expect((await lines(chat)).filter(line => line.text?.includes("long work") && line.role === "user").length, "the cut turn is not run again").toBe(1);
  }, 240_000);

  it("Murage killed in the middle of a turn whose engine will not end by itself: the next start ends it within 10 s; the next typed message and what waited are answered, never beside it; a share accepted meanwhile is not refused", async () => {
    const held = await seeded("Jam held"), chat = await chatOf("Jam stubborn", "stubborn"), dump = join(dir, "stubborn.json");
    await type(chat, "__fixture_hold_authority__ stubborn work");
    await until(() => existsSync(dump) && readFileSync(dump, "utf8").includes("stubborn work"), "the turn reached its engine", 30_000);
    const engine = Number(JSON.parse(readFileSync(dump, "utf8")).pid);
    await stop("SIGKILL"); leaveNote(held);
    if (posix) expect(alive(engine), "setup: it outlives Murage").toBe(true);
    const restarted = Date.now(); await start(world.home);
    waiting(held, "shared after the start", 0, share);
    await type(chat, "typed after the start");
    await until(() => {
      const second = readFileSync(dump, "utf8").includes("typed after the start"), old = alive(engine);
      if (second && old) throw Error("a second engine started beside the old one");
      return !old;
    }, "the old engine is gone", 10_000 - (Date.now() - restarted));
    await ran(chat, "typed after the start", 30_000); await ran(held, "shared after the start", 30_000);
    await until(() => owed(held) === 0, "nothing is owed any more", 20_000);
  }, 240_000);

  it("the data folder of a running Murage copied and opened by a second one: the first one's turn runs on and is answered", async () => {
    const chat = await chatOf("Jam copied"), dump = join(dir, "turn.json"), first = world, copied = mkdtempSync(join(tmpdir(), "queue-jam-copy-"));
    await type(chat, "__fixture_hold_authority__ copied work");
    await until(() => existsSync(dump) && readFileSync(dump, "utf8").includes("copied work"), "the turn reached its engine", 30_000);
    const engine = Number(JSON.parse(readFileSync(dump, "utf8")).pid), note = join(".murage", "running-engines.json");
    await until(() => existsSync(join(first.home, note)) && readFileSync(join(first.home, note), "utf8").includes(posix ? `"pid":${engine},` : `"pid":`), "the engine is written down", 10_000); // Windows writes down the program that starts it
    // what decides here: the settings and the record. The database of a running Murage is not copied file by file.
    for (const name of ["config.json", "running-engines.json"]) cpSync(join(first.home, ".murage", name), join(copied, ".murage", name));
    try {
      await start(copied); await pause(7_000); // longer than a stubborn engine is given
      expect(alive(engine), "the first one's engine").toBe(true);
      await stop();
    } finally {
      if (world !== first && world.child.exitCode === null && world.child.signalCode === null) await stop();
      world = first; await removeTempDir(copied);
    }
    writeFileSync(join(dir, "finish", String(engine)), "finish");
    await ran(chat, "__fixture_hold_authority__ copied work");
  }, 120_000);

  it.each([["the same run of the computer", false], ["a restart of the computer", true]] as const)("a leftover whose refusal can not be written, after %s: it stays held and a typed message goes past it; killed and started again it does not run and is refused then", async (_name, rebooted) => {
    const chat = await seeded(`Jam unwritten ${rebooted}`), words = `shared before ${rebooted}`, trigger = `keep_refusal_${rebooted}`;
    await stop(); leaveNote(chat); waiting(chat, words, 2 * MINUTE, share);
    store(db => db.exec(`CREATE TRIGGER ${trigger} BEFORE UPDATE OF status ON owner_sends WHEN NEW.status='refused' AND OLD.text='${words}' BEGIN SELECT RAISE(ABORT,'database or disk is full'); END`), false);
    if (rebooted) writeFileSync(join(world.home, ".murage", "last-boot.json"), JSON.stringify({ v: 1, boot: "11111111-2222-4333-8444-555555555555" }));
    await start(world.home);
    for (const text of ["typed past it", "and once more"]) { await type(chat, text); await ran(chat, text); await idle(chat); }
    expect([status(chat, words), (await lines(chat)).some(line => line.text === words)], "held, not run").toEqual(["queued", false]);
    await stop("SIGKILL");
    store(db => db.exec(`DROP TRIGGER ${trigger}`), false);
    await start(world.home);
    await until(() => status(chat, words) !== "queued", "the next start decides about it", 20_000);
    await pause(2_000);
    expect([status(chat, words), (await lines(chat)).some(line => line.text === words)], "refused, never run").toEqual(["refused", false]);
    await type(chat, "after the refusal"); await ran(chat, "after the refusal");
    await until(() => owed(chat) === 0, "nothing is owed any more", 20_000);
  }, 240_000);

  it("after a restart of the computer, what is owed can not be read while the server comes up: a leftover share is still not run, it is refused once it can be read", async () => {
    const chat = await seeded("Jam late look");
    await stop(); leaveNote(chat); waiting(chat, "shared before the late look", 2 * MINUTE, share);
    writeFileSync(join(world.home, ".murage", "last-boot.json"), JSON.stringify({ v: 1, boot: "11111111-2222-4333-8444-555555555555" }));
    // The list of all chats answers the first question, which chats the restart frees, and then fails for 8 s. Windows names no boot, so a start
    // there does not ask that question: the list fails from the first one on.
    const attempts = pathToFileURL(fileURLToPath(new URL("./send-attempt-state.ts", import.meta.url))).href;
    writeFileSync(join(dir, "late-look.mjs"), `if (/[\\\\/]server[\\\\/]index\\.ts$/.test(process.argv[1] ?? "")) {
      const { SendAttemptStore } = await import(${JSON.stringify(attempts)}), proto = SendAttemptStore.prototype, real = proto.owedReleases;
      let first = 0;
      proto.owedReleases = function (threadId) { if (threadId === undefined) { const asked = first; first ||= Date.now(); if ((asked || ${!posix}) && Date.now() - first < 8_000) { console.error("[sends] fixture: a later read failed"); throw new Error("database is locked"); } } return real.call(this, threadId); };
    }`);
    await start(world.home, { NODE_OPTIONS: `--no-warnings --experimental-strip-types --import=${pathToFileURL(join(dir, "late-look.mjs")).href}` });
    await until(() => status(chat, "shared before the late look") !== "queued", "it is decided about", 30_000);
    expect([status(chat, "shared before the late look"), (await lines(chat)).some(line => line.text === "shared before the late look")]).toEqual(["refused", false]);
    expect(world.stderr, "setup: a look failed first").toContain("fixture: a later read failed");
    await type(chat, "after the late look"); await ran(chat, "after the late look");
  }, 120_000);

  // Another program really has the write lock while the start recovers what waited (testing/boot-step-hold-preload.mjs), and lets go once that failed.
  it("the database is busy past the start's own wait: a message under an owner Stop is held for the owner, in a chat with something owed and in one without; other messages run, and a later start changes nothing", async () => {
    const chats: Chat[] = []; for (const name of ["Jam busy owed", "Jam busy", "Jam busy plain"]) chats.push(await seeded(name));
    const [owing, free, plain] = chats as [Chat, Chat, Chat];
    await stop(); leaveNote(owing); leaveNote(plain);
    for (const chat of [owing, free]) waiting(chat, "words under a Stop", 2 * MINUTE, { stopped: 1, stop_gen: null });
    waiting(owing, "shared, its answer still open", 2 * MINUTE, { ...share, status: "sending" });
    waiting(plain, "plain words", 2 * MINUTE);
    const hold = mkdtempSync(join(dir, "hold-")), file = join(world.home, ".murage", "messages.db");
    const other = spawn(process.execPath, ["-e", `const {DatabaseSync}=require("node:sqlite"),fs=require("node:fs"),path=require("node:path"),[file,dir]=process.argv.slice(1);
const nap=()=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5),has=name=>fs.existsSync(path.join(dir,name));
while(!has("go"))nap();const db=new DatabaseSync(file);db.exec("PRAGMA busy_timeout=60000");db.exec("BEGIN IMMEDIATE");fs.writeFileSync(path.join(dir,"held"),"");
while(!has("let"))nap();db.exec("ROLLBACK");db.close();fs.writeFileSync(path.join(dir,"gone"),"");`, file, hold], { stdio: ["ignore", "ignore", "inherit"] });
    strays.push(other);
    const preload = new URL("./testing/boot-step-hold-preload.mjs", import.meta.url).href;
    await start(world.home, { NODE_OPTIONS: `--no-warnings --import=${preload}`, BOOT_STEP_HOLD: JSON.stringify({ dir: hold, sql: "owner_sends", caller: "recoverOwnerSends", mark: "send recovery failed", releaseOnMark: true }) });
    expect(existsSync(join(hold, "gone")), "setup: the start's own recovery met the lock, failed, and the lock went away").toBe(true);
    await ran(plain, "plain words"); await pause(4_000);
    const held = async () => [...await Promise.all([owing, free].map(async chat => [status(chat, "words under a Stop"), (await lines(chat)).some(line => line.text === "words under a Stop")])), status(owing, "shared, its answer still open")];
    expect(await held()).toEqual([["refused", false], ["refused", false], "refused"]);
    for (const chat of chats) { await type(chat, "typed after the lock"); await ran(chat, "typed after the lock"); await idle(chat); }
    expect(await held(), "after typed messages went past them").toEqual([["refused", false], ["refused", false], "refused"]);
    await until(() => chats.every(chat => owed(chat) === 0), "nothing is owed any more", 20_000);
    await stop(); await start(world.home); await pause(4_000);
    expect(await held(), "after a later start").toEqual([["refused", false], ["refused", false], "refused"]);
    await type(owing, "after the later start"); await ran(owing, "after the later start");
  }, 240_000);
});
