// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A hand-off waits for the end of the turn that made it: it runs when that turn succeeds, and never when the turn is stopped or fails. Real server and
// routes (POST /api/internal/delegate-bot with the turn's own token, the owner's Stop); only the engine is a fixture, whose turns end when told to.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";

type Turn = { pid: number; mcpConfig: { mcpServers: { agents?: { env: Record<string, string> } } } };
type Bot = { id: string; threadId: string };

describe("a hand-off and the turn that made it", () => {
  let fixture: VerificationServer, desktop: Record<string, string> = {}, model = "", count = 0;
  const api = async (method: string, path: string, body?: unknown, headers = desktop) => {
    const response = await fetch(fixture.info.url + path, { method, signal: AbortSignal.timeout(20_000), headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  };
  const signIn = async () => { desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret }; };
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, env: { FAKE_CLAUDE_MODE: "hang", FAKE_CLAUDE_DUMP_EACH_TURN: "1" } });
    await signIn();
    model = (await api("GET", "/api/instances")).body.instances.find((row: any) => row.instanceId === "verification").models.options[0].id;
  }, 120_000);
  afterAll(async () => { await fixture?.close(); });

  const allTurns = (): Turn[] => !existsSync(fixture.fixtureDumpLogPath) ? [] : readFileSync(fixture.fixtureDumpLogPath, "utf8").trimEnd().split("\n").filter(Boolean)
    .map(line => withTurnSecrets(JSON.parse(line) as Turn));
  /** Every turn of a bot, in any conversation. */
  const turns = (bot: Bot): Turn[] => allTurns().filter(turn => turn.mcpConfig?.mcpServers.agents?.env.MURAGE_BOT_ID === bot.id);
  const turnOn = async (bot: Bot, nth = 1): Promise<Turn> => {
    await expect.poll(() => turns(bot).length, { timeout: 20_000 }).toBeGreaterThanOrEqual(nth);
    return turns(bot)[nth - 1]!;
  };
  const finish = (turn: Turn) => writeFileSync(join(fixture.fixtureFinishGateDir, String(turn.pid)), "finish");
  // nothing of one case runs on into the next one
  afterEach(async () => {
    // a turn that ends may let a hand-off start, which then has to end too
    await expect.poll(async () => { for (const turn of allTurns()) finish(turn); return (await api("GET", "/api/bots?messages=0")).body.bots.some((bot: any) => bot.busy); }, { timeout: 40_000, interval: 250 }).toBe(false);
  }, 60_000);
  const busy = async (bot: Bot) => (await api("GET", `/api/bots/${bot.id}`)).body.bot.busy === true;
  const idle = (bot: Bot) => expect.poll(() => busy(bot), { timeout: 20_000 }).toBe(false);
  const newBot = async (name: string): Promise<Bot> => {
    const created = await api("POST", "/api/bots", { name: `${name} ${++count}`, modelSelection: { instanceId: "verification", model } });
    expect(created.status).toBe(201);
    expect((await api("PATCH", `/api/bots/${created.body.bot.id}`, { computer: "off", browser: false, composio: false, autoReview: "off", approvePeerComms: false })).status).toBe(200);
    return { id: created.body.bot.id, threadId: created.body.bot.threadId };
  };
  const say = async (bot: Bot, nth: number) => {
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: `Work ${++count}` })).status).toBe(202);
    return turnOn(bot, nth);
  };
  const handOver = async (turn: Turn, to: Bot): Promise<string> => {
    const env = turn.mcpConfig.mcpServers.agents!.env;
    const said = await api("POST", "/api/internal/delegate-bot", { fromBotId: env.MURAGE_BOT_ID, fromThreadId: env.MURAGE_THREAD_ID, toBotId: to.id, message: `Task ${++count}` }, { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}` });
    expect(said.body, JSON.stringify(said.body)).toMatchObject({ queued: true });
    return said.body.taskId;
  };
  const database = <T>(work: (db: DatabaseSync) => T, readOnly = true): T => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly, timeout: 5000 });
    try { return work(db); } finally { db.close(); }
  };
  const queued = (id: string) => database(db => db.prepare("SELECT phase FROM pending_delegations WHERE id=?").get(id) !== undefined);
  const stop = async (bot: Bot) => { expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status).toBeLessThan(300); };
  /** Time for a hand-off that was let go to start: one that may start does so within a second here. */
  const aWhile = () => new Promise(resolve => setTimeout(resolve, 3_000));

  /** The sender's first turn handed work to a busy teammate, which waits; its second turn, still running, has handed work to a free one. Then the busy teammate is free. */
  const secondTurn = async () => {
    const sender = await newBot("Sender"), busyOne = await newBot("Busy"), free = await newBot("Free");
    const holding = await say(busyOne, 1);
    const first = await say(sender, 1);
    await handOver(first, busyOne);
    finish(first); await idle(sender);
    const second = await say(sender, 2), id = await handOver(second, free);
    finish(holding);
    // the older hand-off runs now: its sending turn succeeded long ago
    await turnOn(busyOne, 2);
    await aWhile();
    return { sender, free, second, id };
  };

  it("does not start while that turn runs, and starts once it succeeded", async () => {
    const { free, second, id } = await secondTurn();
    expect(turns(free), "the hand-off started before its own turn ended").toHaveLength(0);
    expect(queued(id)).toBe(true);
    finish(second);
    await turnOn(free, 1);
  }, 120_000);

  it.each(["stopped", "failed"])("never starts when that turn is %s", async how => {
    const { sender, free, second, id } = await secondTurn();
    if (how === "stopped") await stop(sender); else process.kill(second.pid, "SIGKILL");
    await idle(sender);
    await expect.poll(() => queued(id), { timeout: 20_000 }).toBe(false);
    await aWhile();
    expect(turns(free), "the hand-off of a turn that did not finish was run").toHaveLength(0);
  }, 120_000);

  it("a restart during that turn runs it once", async () => {
    const { free, id } = await secondTurn();
    await fixture.restart(); await signIn();
    await turnOn(free, 1);
    await aWhile();
    expect(turns(free)).toHaveLength(1);
    expect(id).toBeTruthy();
  }, 120_000);

  /** The database refuses to remove a queued hand-off, as a held or damaged file or a full disk makes it. */
  const refuseRemovals = (refuse: boolean) => database(db => db.exec(refuse
    ? "CREATE TRIGGER fixture_refuses BEFORE DELETE ON pending_delegations BEGIN SELECT RAISE(ABORT, 'refused'); END" : "DROP TRIGGER IF EXISTS fixture_refuses"), false);
  const stoppedUnsaved = async () => {
    const sender = await newBot("Sender"), free = await newBot("Free");
    const first = await say(sender, 1), id = await handOver(first, free);
    refuseRemovals(true);
    await stop(sender); await idle(sender);
    await aWhile();
    expect(queued(id), "setup: the removal was not refused").toBe(true);
    return { sender, free, id };
  };

  it("a Stop whose removal could not be saved keeps the hand-off back, and the removal is written as soon as it can be", async () => {
    const { sender, free, id } = await stoppedUnsaved();
    try {
      // the sender's next turn succeeds, which runs what waits in its conversation
      finish(await say(sender, 2)); await idle(sender);
      await aWhile();
      expect(turns(free), "the stopped turn's hand-off was run").toHaveLength(0);
    } finally { refuseRemovals(false); }
    finish(await say(sender, 3));
    await expect.poll(() => queued(id), { timeout: 20_000 }).toBe(false);
    expect((await api("GET", `/api/threads/${sender.threadId}/messages?limit=100`)).body.messages.filter((row: any) => /queued delegation dropped/.test(row.tool?.name ?? ""))).toHaveLength(1);
    expect(turns(free)).toHaveLength(0);
  }, 120_000);

  it("a Stop whose removal could not be saved holds over a restart too", async () => {
    const { free, id } = await stoppedUnsaved();
    await fixture.stop();
    refuseRemovals(false);
    await fixture.restart(); await signIn();
    await expect.poll(() => queued(id), { timeout: 20_000 }).toBe(false);
    await aWhile();
    expect(turns(free), "the stopped turn's hand-off was run after the restart").toHaveLength(0);
    expect(existsSync(join(fixture.info.dataDir, "handoff-removals.json"))).toBe(false);
  }, 120_000);

  /** Another program holds the database's write lock while `work` runs. */
  const whileLocked = async <T>(work: () => Promise<T>): Promise<T> => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    db.exec("BEGIN IMMEDIATE");
    try { return await work(); } finally { db.exec("ROLLBACK"); db.close(); }
  };
  const room = async (member: Bot): Promise<string> => {
    const made = await api("POST", "/api/groups", { name: `Room ${++count}`, memberIds: [member.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: member.id } } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    return made.body.group.id;
  };

  it.each(["its own chat", "a room"])("a Stop in %s pressed while the database is locked, and Murage gone before the lock is: the hand-off never starts", async where => {
    const sender = await newBot("Sender"), free = await newBot("Free");
    let path = `/api/bots/${sender.id}/interrupt`, body: unknown = { threadId: sender.threadId }, turn: Turn;
    if (where === "a room") {
      const id = await room(sender);
      expect((await api("POST", `/api/groups/${id}/messages`, { text: `Work ${++count}` })).status).toBeLessThan(300);
      turn = await turnOn(sender);
      path = `/api/groups/${id}/interrupt`; body = {};
    } else turn = await say(sender, 1);
    const id = await handOver(turn, free);
    await whileLocked(async () => {
      void api("POST", path, body).catch(() => {});
      await aWhile();
      const gone = new Promise(resolve => fixture.child.once("close", resolve));
      fixture.child.kill("SIGKILL");
      await gone;
    });
    expect(queued(id), "setup: the removal was written after all").toBe(true);
    await fixture.restart(); await signIn();
    await expect.poll(() => queued(id), { timeout: 20_000 }).toBe(false);
    await aWhile();
    expect(turns(free), "the stopped turn's hand-off was run after the restart").toHaveLength(0);
  }, 120_000);
});
