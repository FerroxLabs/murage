// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// H285: a message waits behind an earlier run whose engine Murage never saw close. "Check and continue" asks the engine: over means the
// message goes, once; still there or no answer means nothing is sent. A real server and stand-in engine processes.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TERMS_VERSION } from "../shared/terms.ts";
import { boot, call, until, type World } from "./testing/bots-route.http-fixture.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { checkEarlierRun, EARLIER_RUN_CHECK_MS, type EngineSays } from "./earlier-run-check.ts";

describe("the check decides on what the engine says", () => {
  const look = (says: (ms: number) => EngineSays, holds = (_ms: number) => true) => {
    let ms = 0, released = 0;
    return checkEarlierRun({ holds: () => !released && holds(ms), engine: () => says(ms), release: () => { released++; }, now: () => ms, sleep: async (more) => { ms += more; } })
      .then((state) => ({ state, released, ms }));
  };
  it("over: given up once, at once", async () => { expect(await look(() => "gone")).toEqual({ state: "ended", released: 1, ms: 0 }); });
  it("still there: said after a moment, nothing given up", async () => { expect(await look(() => "there")).toMatchObject({ state: "running", released: 0 }); });
  it("just closing: its own close ends the wait", async () => { expect(await look(() => "there", (ms) => ms < 1_000)).toMatchObject({ state: "ended", released: 0 }); });
  it("no answer: not taken for an end, and said within 10 s", async () => {
    const answer = await look(() => "unknown");
    expect(answer).toMatchObject({ state: "unknown", released: 0 });
    expect(answer.ms).toBeLessThan(10_000);
    expect(EARLIER_RUN_CHECK_MS).toBeLessThan(10_000);
  });
});

const CLAUDE = fileURLToPath(new URL("./testing/fake-claude-cli.ts", import.meta.url));
type Chat = { botId: string; threadId: string };
let world: World, dir: string, model: string;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const posix = process.platform !== "win32";

/** The engine's close is lost while "lost" is there: its end is never reported, as with a close watch that failed. The engine itself says, once
 * asked, that it holds no child of that turn any more. With "die" there, Murage is killed in the step between the check and the send. */
const preload = () => {
  const file = join(dir, "lost-close.mjs");
  const at = (name: string) => JSON.stringify(pathToFileURL(fileURLToPath(new URL(name, import.meta.url))).href);
  writeFileSync(file, `if (/[\\\\/]server[\\\\/]index\\.ts$/.test(process.argv[1] ?? "")) {
    const { existsSync } = await import("node:fs");
    const { TurnStopProofs } = await import(${at("./drivers/turn-stop-proofs.ts")}), { SendStore } = await import(${at("./send-store.ts")});
    const set = TurnStopProofs.prototype.set, drainable = SendStore.prototype.drainable;
    TurnStopProofs.prototype.set = function (turnId, proof) {
      if (existsSync(${JSON.stringify(join(dir, "lost"))}) && proof.child) { proof.closed.then(() => { proof.child = false; }, () => {}); proof.closed = new Promise(() => {}); proof.promise = Promise.resolve({ closeConfirmed: false, reason: "stop-failed" }); }
      return set.call(this, turnId, proof);
    };
    SendStore.prototype.drainable = function (threadId, kind) {
      const rows = drainable.call(this, threadId, kind);
      if (rows.length && existsSync(${JSON.stringify(join(dir, "die"))})) process.kill(process.pid, "SIGKILL");
      return rows;
    };
  }`);
  return `--no-warnings --experimental-strip-types --import=${pathToFileURL(file).href}`;
};
async function start(home?: string) {
  world = await boot(false, null, { ...(home ? { home } : {}), env: { MURAGE_TERMS_ACCEPTED: TERMS_VERSION, NODE_ENV: "test", NODE_OPTIONS: preload() }, configure: (config) => {
    config.features = { warmS2r: false };
    config.instances = { jam: { driver: "claudeAgent", config: { cli: CLAUDE }, environment: { CLAUDE_CONFIG_DIR: join(dir, "account"), FAKE_CLAUDE_FINISH_GATE_DIR: join(dir, "finish"),
      FAKE_CLAUDE_DUMP: join(dir, "turn.json"), FAKE_CLAUDE_SIGTERM_DELAY_MS: "1", FAKE_CLAUDE_SIGTERM_GATE: join(dir, "may-exit") } } };
  } });
  world.headers.connection = "close";
}
const status = (chat: Chat, text: string): string[] => {
  const db = new DatabaseSync(join(world.home, ".murage", "messages.db"), { readOnly: true, timeout: 5_000 });
  try { return (db.prepare("SELECT status FROM owner_sends WHERE thread_id=? AND text=?").all(chat.threadId, text) as { status: string }[]).map((row) => row.status); } finally { db.close(); }
};
/** The place in line, as the window knows it: Stop the earlier run names the messages that stay. */
const queueId = async (chat: Chat, text: string) => {
  const row = ((await call(world, "GET", "/api/bots?messages=0")).body.pendingSends?.[chat.threadId] as Array<{ queueId: string; text: string }>)?.find((entry) => entry.text === text);
  if (!row) throw new Error("no waiting message");
  return row.queueId;
};
const lines = async (chat: Chat) => (await call(world, "GET", `/api/threads/${chat.threadId}/messages?limit=100`)).body.messages as Array<{ role: string; kind: string; text?: string }>;
const said = async (chat: Chat, text: string) => (await lines(chat)).filter((line) => line.role === "user" && line.text === text).length;
const answered = async (chat: Chat, text: string) => { const all = await lines(chat), at = all.findIndex((line) => line.role === "user" && line.text === text); return at >= 0 && all.slice(at + 1).some((line) => line.role === "bot" && line.kind === "text"); };
const type = async (chat: Chat, text: string) => expect((await call(world, "POST", `/api/bots/${chat.botId}/messages`, { threadId: chat.threadId, text, sendId: `s-${chat.threadId}-${text}`.replaceAll(" ", "-").slice(0, 80) })).status).toBeLessThan(300);
const waits = async (chat: Chat) => (await call(world, "GET", `/api/bots/${chat.botId}/earlier-run?threadId=${chat.threadId}`)).body.waiting;
const check = async (chat: Chat) => (await call(world, "POST", `/api/bots/${chat.botId}/earlier-run`, { threadId: chat.threadId })).body.state;
const chatOf = async (name: string): Promise<Chat> => {
  const made = await call(world, "POST", "/api/bots", { name, modelSelection: { instanceId: "jam", model } });
  await call(world, "PATCH", `/api/bots/${made.body.bot.id}`, { settingsScope: "defaults", computer: "off", browser: false });
  return { botId: made.body.bot.id, threadId: made.body.bot.threadId };
};
/** A run that is over but whose engine will not close, and a message behind it. */
const jammed = async (name: string) => {
  const chat = await chatOf(name);
  rmSync(join(dir, "may-exit"), { force: true }); rmSync(join(dir, "may-exit.seen"), { force: true }); writeFileSync(join(dir, "lost"), "");
  await type(chat, "first __fixture_fail_turn__");
  await until(() => existsSync(join(dir, "may-exit.seen")), "the ended run's engine was asked to close", 30_000);
  await type(chat, "second");
  await until(async () => (await waits(chat)) === true, "the message waits behind the earlier run", 30_000);
  return chat;
};
/** The engine ends, and the time in which its close would have been told passes. */
const gone = async () => { writeFileSync(join(dir, "may-exit"), ""); await pause(8_000); };

// Windows has no polite signal: an engine there never closes slowly
describe.skipIf(!posix)("a message behind an earlier run", () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "earlier-run-")); mkdirSync(join(dir, "finish"));
    chmodSync(CLAUDE, 0o755);
    await start();
    model = ((await call(world, "GET", "/api/instances")).body.instances as any[]).find((found) => found.instanceId === "jam").models.options[0].id;
  }, 120_000);
  afterAll(async () => {
    if (world?.child.exitCode === null && world.child.signalCode === null) { const over = new Promise((resolve) => world.child.once("exit", resolve)); world.child.kill("SIGTERM"); await over; }
    if (world) await removeTempDir(world.home); if (dir) await removeTempDir(dir);
  }, 30_000);

  it("its engine is still there: said so, and nothing is sent; its engine is gone but was never seen to close: the message waits until Check and continue, then goes once, pressed twice or not", async () => {
    const chat = await jammed("Earlier gone");
    expect(await check(chat)).toBe("running");
    expect(status(chat, "second")).toEqual(["queued"]);
    await gone();
    expect([await waits(chat), status(chat, "second"), await said(chat, "second")], "nobody tells the chat").toEqual([true, ["queued"], 0]);
    expect(await Promise.all([check(chat), check(chat)])).toEqual(["ended", "ended"]);
    await until(() => answered(chat, "second"), "second is answered", 45_000);
    await pause(1_500);
    expect([await said(chat, "second"), status(chat, "second"), await waits(chat)]).toEqual([1, [], false]);
  }, 120_000);

  it("Murage is killed between the check and the send: the message is still there after the start, and goes once", async () => {
    const chat = await jammed("Earlier killed");
    await gone();
    const over = new Promise((resolve) => world.child.once("exit", (_code, signal) => resolve(signal)));
    writeFileSync(join(dir, "die"), "");
    await check(chat).catch(() => undefined);
    expect(await over).toBe("SIGKILL");
    rmSync(join(dir, "die")); rmSync(join(dir, "lost"));
    expect(status(chat, "second"), "the words are kept").toEqual(["queued"]);
    await start(world.home);
    await until(() => answered(chat, "second"), "second is answered", 45_000);
    await pause(3_000);
    expect([await said(chat, "second"), status(chat, "second")]).toEqual([1, []]);
  }, 180_000);

  it("Stop the earlier run: the waiting message is not stopped with it, and goes by itself, once", async () => {
    const chat = await jammed("Earlier stopped");
    const stopped = call(world, "POST", `/api/bots/${chat.botId}/interrupt`, { threadId: chat.threadId, queueIds: [await queueId(chat, "second")] });
    await gone();
    expect((await stopped).status).toBeLessThan(500);
    await until(() => answered(chat, "second"), "second is answered", 45_000);
    await pause(1_500);
    expect([await said(chat, "second"), status(chat, "second")]).toEqual([1, []]);
  }, 120_000);

  it("a bot that is simply at work: its next message is no message behind an earlier run", async () => {
    writeFileSync(join(dir, "may-exit"), ""); rmSync(join(dir, "lost"), { force: true });
    const chat = await chatOf("Earlier none");
    await type(chat, "__fixture_hold_authority__ long work");
    await until(async () => (await said(chat, "__fixture_hold_authority__ long work")) === 1, "the long run began", 30_000);
    await type(chat, "second");
    expect(await waits(chat)).toBe(false);
  }, 60_000);
});
