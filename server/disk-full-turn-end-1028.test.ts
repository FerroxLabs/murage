// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The disk fills between a message and the engine's start, so the end of that turn cannot be stored. The chat must show the disk sentence, start
// no engine, and work again without a restart once there is room. A real server on a really full small disk (`--tmpfs /strict`); nothing about
// the disk is simulated. Runs only where /strict is a real mount, as low-disk-repro.test.ts; elsewhere it is skipped.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, statfsSync, truncateSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { TERMS_VERSION } from "../shared/terms.ts";
import { DISK_FLOOR_OWNER_COPY } from "./db-busy.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER = dirname(fileURLToPath(import.meta.url)), STRICT = "/strict";
const mounted = (() => { try { return readFileSync("/proc/mounts", "utf8").split("\n").some(line => line.split(" ")[1] === STRICT); } catch { return false; } })();
const settle = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const DISK_LINE = `error: ${DISK_FLOOR_OWNER_COPY}`, CLOSED = "Murage closed while this was running", REPLY = "hello from fake claude";
interface Row { id: string; role: string; kind: string; text?: string; queueId?: string; tool?: { name?: string; ok?: boolean } }
interface Bot { id: string; threadId: string; busy?: boolean }

describe.skipIf(!mounted)("the disk fills while a turn starts", () => {
  let child: ChildProcess | undefined, n = 0, log = "";
  const root = join(STRICT, "turn-end"), data = join(root, "home", ".murage"), cli = join(root, "cli.sh"), fills = [join(STRICT, "fill-a"), join(STRICT, "fill-b")];
  const arm = "/tmp/disk-full-arm", filled = "/tmp/disk-full-done", turnLog = "/tmp/disk-full-turns.jsonl", gate = "/tmp/disk-full-gate", held = "/tmp/disk-full-held", wait = "/tmp/disk-full-wait", HOLD = "__hold_this_turn__";
  const room = () => { for (const file of [...fills, join(STRICT, "fill-c")]) rmSync(file, { force: true }); };
  afterEach(async context => { if (context.task.result?.state === "fail") console.log("server log:", log.split("\n").slice(-60).join("\n")); room(); if (child && child.exitCode === null) await waitForExit(child, { signal: "SIGKILL" }); child = undefined; rmSync(root, { recursive: true, force: true }); });
  /** The engine fills the disk in its version check, which runs after the message is stored and before the engine starts, or as it starts. A new
   * program file each time, so the server asks for the version again. */
  const program = () => { writeFileSync(cli, `#!/bin/sh
# build ${++n}
fill() { if [ -e ${arm} ]; then rm -f ${arm}; dd if=/dev/zero of=${fills[0]} bs=1M 2>/dev/null; dd if=/dev/zero of=${fills[1]} bs=512 2>/dev/null; echo done > ${filled}; fi; }
case "$1 $* " in "--version "*) if [ "$(cat ${arm} 2>/dev/null)" = version ]; then while [ -e ${wait} ]; do sleep 0.1; done; fill; fi;; *--input-format*) [ "$(cat ${arm} 2>/dev/null)" = start ] && fill;; esac
exec ${process.execPath} --no-warnings --experimental-strip-types ${join(SERVER, "testing/fake-claude-cli.ts")} "$@"
`); chmodSync(cli, 0o755); };
  let base = "", port = 0, headers: Record<string, string> = {};
  const secret = randomBytes(32).toString("hex");
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", connection: "close", ...headers }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30_000) });
    return { status: response.status, body: await response.json().catch(() => ({})) as Record<string, any> };
  };
  const up = async () => {
    child = spawn(process.execPath, ["--no-warnings", join(SERVER, "index.ts")], { cwd: join(SERVER, ".."), stdio: ["ignore", "pipe", "pipe"], env: {
      PATH: process.env.PATH, HOME: join(root, "home"), TMPDIR: "/tmp", LANG: "C.UTF-8", MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
      MURAGE_DEV_DESKTOP_SECRET: secret, MURAGE_ANNOUNCEMENTS_URL: "off", MURAGE_TERMS_ACCEPTED: String(TERMS_VERSION), FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_DUMP_LOG: turnLog,
      FAKE_CLAUDE_HOLD_MARKER: HOLD, FAKE_CLAUDE_HOLD_GATE: gate, FAKE_CLAUDE_HOLD_SEEN: held } });
    child.stdout!.on("data", chunk => { log += chunk; }); child.stderr!.on("data", chunk => { log += chunk; });
    await expect.poll(async () => { try { return (await call("GET", "/api/health")).status; } catch { return child!.exitCode; } }, { timeout: 90_000, interval: 200, message: "setup: the server answers" }).toBe(200);
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
    await settle(2_000);
  };
  const start = async () => {
    rmSync(root, { recursive: true, force: true }); for (const file of [arm, filled, turnLog, gate, held, wait]) rmSync(file, { force: true });
    log = ""; headers = {}; mkdirSync(data, { recursive: true }); program(); port = await freePortBlock([0, 1]); base = `http://127.0.0.1:${port}`;
    writeFileSync(join(data, "config.json"), JSON.stringify({ engineDiscovery: "explicit", instances: { e: { driver: "claudeAgent", config: { cli } } } }));
    await up();
  };
  const newBot = async (name: string): Promise<Bot> => {
    const listed = (await call("GET", "/api/instances")).body.instances.find((i: { instanceId: string }) => i.instanceId === "e");
    const made = await call("POST", "/api/bots", { name, modelSelection: { instanceId: "e", model: listed?.models?.default || listed?.models?.options?.[0]?.id || "fixture-model" } });
    expect(made.status, `setup: ${JSON.stringify(made.body)}`).toBeLessThan(300);
    await call("PATCH", `/api/bots/${made.body.bot.id}`, { settingsScope: "defaults", computer: "off", browser: false });
    return made.body.bot;
  };
  const send = (bot: Bot, text: string) => call("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId: `disk-${randomBytes(12).toString("hex")}` });
  const rows = async (bot: Bot, query = "limit=80"): Promise<Row[]> => (await call("GET", `/api/threads/${bot.threadId}/messages?${query}`)).body.messages ?? [];
  const lines = async (bot: Bot, query?: string) => (await rows(bot, query)).map(row => row.text || row.tool?.name || row.kind);
  const after = (all: string[], text: string) => all.slice(all.lastIndexOf(text) + 1);
  const answered = async (bot: Bot, text: string) => { const all = await lines(bot); return all.includes(text) && after(all, text).includes("hello from fake claude"); };
  /** How often an engine was started for a message: the newest of the known messages in its prompt (older ones may stand there as history). */
  const turnsFor = (text: string, known: string[]) => !existsSync(turnLog) ? 0 : readFileSync(turnLog, "utf8").split("\n").filter(Boolean)
    .map(line => { const prompt = String(JSON.parse(line).prompt ?? ""); return known.map(words => [prompt.lastIndexOf(words), words] as const).sort((a, b) => b[0] - a[0])[0]; })
    .filter(found => found && found[0] >= 0 && found[1] === text).length;
  const stored = (bot: Bot) => { const db = new DatabaseSync(join(data, "messages.db"), { readOnly: true }); try { return db.prepare("SELECT id, json FROM messages WHERE thread_id=?").all(bot.threadId) as Array<{ id: string; json: string }>; } finally { db.close(); } };
  const fillAt = (when: "version" | "start") => { program(); writeFileSync(arm, when); };
  /** ONE starts, TWO is accepted in line behind it, then the disk fills in ONE's version check: ONE cannot run and its end cannot be stored. */
  const fullWithOneWaiting = async (bot: Bot) => {
    rmSync(filled, { force: true }); writeFileSync(wait, "wait"); fillAt("version");
    expect((await send(bot, ONE)).status).toBe(202); await settle(1_000);
    const second = await send(bot, TWO); expect([second.status, second.body.queued], "setup: the second message waits in line").toEqual([202, true]);
    rmSync(wait); await waitFull();
    await expect.poll(() => lines(bot), { timeout: 15_000, message: "the chat shows the disk sentence" }).toContain(DISK_LINE);
  };
  const busy = async (bot: Bot) => (await call("GET", "/api/bots?messages=0")).body.bots.find((b: Bot) => b.id === bot.id)?.busy ?? false;
  const waitFull = async () => { await expect.poll(() => existsSync(filled), { timeout: 30_000, message: "setup: the disk was filled" }).toBe(true); expect(statfsSync(STRICT).bavail, "setup: no byte is free").toBe(0); };
  const dd = (file: string, bs: string) => new Promise(resolve => spawn("dd", ["if=/dev/zero", `of=${file}`, `bs=${bs}`], { stdio: "ignore" }).on("exit", resolve));
  const fill = async () => { await dd(fills[0]!, "1M"); await dd(fills[1]!, "512"); };
  const ONE = "question one", TWO = "question two", THREE = "question three", ALL = [ONE, TWO, THREE];

  it("between the message and the engine: the chat says so, and works again without a restart", async () => {
    await start();
    const bot = await newBot("Ada"); fillAt("version");
    expect((await send(bot, ONE)).status).toBe(202);
    await waitFull();
    await expect.poll(() => lines(bot), { timeout: 15_000, message: "the chat shows the disk sentence" }).toContain(DISK_LINE);
    for (const query of ["view=switch", "view=switch&limit=20", ""]) expect(after(await lines(bot, query), ONE), query).toEqual([DISK_LINE]);
    const listed = (await call("GET", "/api/bots?messages=20")).body.bots.find((b: Bot) => b.id === bot.id);
    expect(listed.messages.at(-1).tool.name).toBe(DISK_LINE); expect(listed.activeLeafId).toBe(listed.messages.at(-1).id);
    const id = (await rows(bot)).find(row => row.tool?.name === DISK_LINE)!.id;
    const second = await send(bot, TWO), refused = second.status === 503;
    if (refused) expect(second.body.error).toContain(DISK_FLOOR_OWNER_COPY); else expect(second.status).toBe(202);
    console.log("a second message on the full disk:", second.status, refused ? "refused with the sentence" : `accepted, ${second.body.queued ? "waiting in line" : "own turn"}`);
    const tried = () => log.split("the owed settle").length - 1, before = tried();
    await settle(12_000);
    expect(tried() - before, "slow repeats").toBeLessThanOrEqual(5);
    expect(after(await lines(bot), ONE)).toEqual([DISK_LINE]);
    expect(turnsFor(ONE, ALL)).toBe(0);
    room();
    await expect.poll(() => stored(bot).filter(row => row.id === id && row.json.includes(DISK_FLOOR_OWNER_COPY)).length, { timeout: 25_000, message: "the same line is stored" }).toBe(1);
    if (!refused) await expect.poll(() => answered(bot, TWO), { timeout: 40_000, message: "the message that waited is answered" }).toBe(true);
    await expect.poll(async () => (await call("GET", "/api/bots?messages=0")).body.bots.find((b: Bot) => b.id === bot.id).busy ?? false, { timeout: 30_000 }).toBe(false);
    expect((await send(bot, THREE)).status).toBe(202);
    await expect.poll(() => answered(bot, THREE), { timeout: 40_000, message: "the next message is answered" }).toBe(true);
    await settle(6_000);
    expect([ONE, TWO, THREE].map(text => turnsFor(text, ALL))).toEqual([0, refused ? 0 : 1, 1]);
    expect((await lines(bot)).filter(line => line === DISK_LINE)).toHaveLength(1);
  }, 240_000);

  it("the server is killed while the disk is full: after the start one line, and the next message is answered once", async () => {
    await start();
    const bot = await newBot("Bea"); fillAt("version");
    expect((await send(bot, ONE)).status).toBe(202);
    await waitFull();
    await expect.poll(() => lines(bot), { timeout: 15_000, message: "the chat shows the disk sentence" }).toContain(DISK_LINE);
    await waitForExit(child!, { signal: "SIGKILL" });
    room(); await up();
    await expect.poll(async () => after(await lines(bot), ONE).filter(line => line.startsWith(CLOSED) || line === DISK_LINE).length, { timeout: 20_000 }).toBe(1);
    expect((await send(bot, THREE)).status).toBe(202);
    await expect.poll(() => answered(bot, THREE), { timeout: 40_000, message: "the next message is answered" }).toBe(true);
    await settle(6_000);
    expect([turnsFor(ONE, ALL), turnsFor(THREE, ALL)]).toEqual([0, 1]);
  }, 240_000);

  it("a new message on the full disk is never silent", async () => {
    await start();
    const bots = [await newBot("Cleo"), await newBot("Dora"), await newBot("Emil")];
    await fill();
    const seen: string[] = [];
    for (const bot of bots) for (const text of [ONE, TWO]) {
      const answer = await send(bot, text);
      if (answer.status === 503) { expect(String(answer.body.error)).toMatch(/couldn't record that message|disk is almost full/); seen.push("503"); continue; }
      expect(answer.status).toBe(202);
      await expect.poll(async () => { const all = await lines(bot); return all.includes(DISK_LINE); }, { timeout: 15_000, message: `silent after 202: ${text}` }).toBe(true);
      seen.push("202 and the sentence");
    }
    console.log("full disk, new messages:", seen.join(", "));
    room();
    for (const bot of bots) {
      await expect.poll(async () => { const got = await send(bot, THREE); return got.status; }, { timeout: 30_000, interval: 2_000 }).toBe(202);
      await expect.poll(() => answered(bot, THREE), { timeout: 60_000, message: "answered after there is room" }).toBe(true);
    }
  }, 300_000);

  it("a message accepted behind the turn that could not end is not silent, and is answered once", async () => {
    await start();
    const bot = await newBot("Gina"); fillAt("version");
    expect((await send(bot, ONE)).status).toBe(202);
    await waitFull();
    await expect.poll(() => log.includes("gave its thread back"), { timeout: 15_000, message: "setup: the turn failed" }).toBe(true);
    await settle(500);
    if (!log.includes("receipt settlement pending")) {
      // the other way: the last free bytes held the end but not its line, so the chat is free and nothing waits
      console.log("the end was stored, its line was not");
      await expect.poll(() => lines(bot), { timeout: 15_000, message: "silent: the line could not be stored" }).toContain(DISK_LINE);
      room();
      await expect.poll(() => stored(bot).filter(row => row.json.includes(DISK_FLOOR_OWNER_COPY)).length, { timeout: 25_000, message: "the line is stored" }).toBe(1);
      expect((await send(bot, TWO)).status).toBe(202);
      await expect.poll(() => answered(bot, TWO), { timeout: 60_000, message: "the next message is answered" }).toBe(true);
      await settle(6_000);
      expect([turnsFor(ONE, ALL), turnsFor(TWO, ALL)]).toEqual([0, 1]);
      return;
    }
    // room for one small write, then full again: the message goes in line behind the turn that has not ended
    rmSync(fills[1]!, { force: true }); truncateSync(fills[0]!, statSync(fills[0]!).size - 512 * 1024);
    const second = await send(bot, TWO);
    rmSync(join(STRICT, "fill-c"), { force: true }); await dd(join(STRICT, "fill-c"), "512");
    console.log("a message behind it:", second.status, JSON.stringify(second.body).slice(0, 200));
    expect(second.status).toBe(202);
    if (!(await answered(bot, TWO))) await expect.poll(async () => { const all = await lines(bot); return all.includes(DISK_LINE) || after(all, TWO).includes("hello from fake claude"); }, { timeout: 15_000, message: "silent after 202" }).toBe(true);
    room(); rmSync(join(STRICT, "fill-c"), { force: true });
    await expect.poll(() => answered(bot, TWO), { timeout: 60_000, message: "the message that waited is answered" }).toBe(true);
    await settle(6_000);
    expect([turnsFor(ONE, ALL), turnsFor(TWO, ALL)]).toEqual([0, 1]);
  }, 240_000);

  it("with a second message already waiting: the chat says so, and works again without a restart", async () => {
    await start();
    const bot = await newBot("Ada"); await fullWithOneWaiting(bot);
    for (const query of ["view=switch", "view=switch&limit=20", ""]) expect((await lines(bot, query)).filter(line => line === DISK_LINE), query).toHaveLength(1);
    const listed = (await call("GET", "/api/bots?messages=20")).body.bots.find((b: Bot) => b.id === bot.id);
    expect(listed.messages.at(-1).tool.name).toBe(DISK_LINE); expect(listed.activeLeafId).toBe(listed.messages.at(-1).id);
    const id = (await rows(bot)).find(row => row.tool?.name === DISK_LINE)!.id;
    await settle(12_000);
    expect(log.split("ended turns wait to be stored").length - 1, "one log line for the whole wait").toBeLessThanOrEqual(1);
    expect(log.split("the owed settle").length - 1, "no log line for each try").toBe(0);
    expect((await lines(bot)).filter(line => line === DISK_LINE)).toHaveLength(1);
    expect(turnsFor(ONE, ALL)).toBe(0);
    room();
    await expect.poll(() => stored(bot).filter(row => row.id === id && row.json.includes(DISK_FLOOR_OWNER_COPY)).length, { timeout: 25_000, message: "the same line is stored" }).toBe(1);
    await expect.poll(() => answered(bot, TWO), { timeout: 60_000, message: "the message that waited is answered" }).toBe(true);
    await expect.poll(() => busy(bot), { timeout: 30_000 }).toBe(false);
    expect((await send(bot, THREE)).status).toBe(202);
    await expect.poll(() => answered(bot, THREE), { timeout: 40_000, message: "the next message is answered" }).toBe(true);
    await settle(6_000);
    expect(ALL.map(text => turnsFor(text, ALL))).toEqual([0, 1, 1]);
    const all = await lines(bot); expect(all.filter(line => line === DISK_LINE)).toHaveLength(1); expect(all.filter(line => line === REPLY)).toHaveLength(2);
  }, 240_000);

  /** Stop while the end waits to be stored. `hit`: the end was still not stored when the Stop had been answered, which is the case in question. */
  const STOPS = { "just after there is room": async (press: () => Promise<number>) => {
    // the first Stop the store takes again, so it falls between that moment and the next try
    room(); let status = 0; for (const until = Date.now() + 10_000; (status = await press()) !== 200 && Date.now() < until;) await settle(50); return status;
  }, "while only small writes fit": async (press: () => Promise<number>) => {
    rmSync(fills[1]!, { force: true }); truncateSync(fills[0]!, statSync(fills[0]!).size - 512 * 1024); const status = await press(); await dd(join(STRICT, "fill-c"), "512"); await settle(6_000); return status;
  }, "on the full disk": async (press: () => Promise<number>) => { const status = await press(); await settle(1_000); return status; } };
  it.each(Object.keys(STOPS) as Array<keyof typeof STOPS>)("Stop %s: the chat is free, and the next message is answered", async how => {
    await start(); let hits = 0; const seen: string[] = [];
    // the disk fills in the engine's version check, or as the engine starts (the turn then reads as "dispatching")
    for (const [name, when] of [["Ivy", "version"], ["Jon", "start"], ["Kim", "start"]] as const) {
      // each chat has its own words, so the engine turns of the three can be told apart
      const one = `${ONE} from ${name}`, three = `${THREE} from ${name}`, known = [one, three];
      const bot = await newBot(name); rmSync(filled, { force: true }); fillAt(when);
      expect((await send(bot, one)).status).toBe(202); await waitFull();
      // an engine that had the message before the disk was full goes on with it: no disk sentence then, and its reply waits for room (not a hit)
      let line: string | undefined; for (const until = Date.now() + 15_000; !(line = (await rows(bot)).find(row => row.tool?.name === DISK_LINE)?.id) && Date.now() < until;) await settle(250);
      if (when === "version") expect(line, "the chat shows the disk sentence").toBeTruthy();
      const status = await STOPS[how](async () => (await call("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status);
      const hit = line !== undefined && !stored(bot).some(row => row.id === line); if (hit) hits += 1;
      room();
      await expect.poll(() => busy(bot), { timeout: 20_000, message: `the chat is free after the Stop (${when}, answered ${status}, end stored before it: ${!hit})` }).toBe(false);
      await expect.poll(async () => (await send(bot, three)).status, { timeout: 20_000, interval: 1_000, message: "the next message is accepted" }).toBe(202);
      await expect.poll(() => answered(bot, three), { timeout: 40_000, message: `the next message is answered (${when}, Stop ${status})` }).toBe(true);
      await expect.poll(async () => after(await lines(bot), three).includes(DISK_LINE), { timeout: 8_000, message: "the disk sentence does not stay as the newest row" }).toBe(false);
      seen.push(`${when}: Stop ${status}, ${hit ? "end not stored yet" : line ? "end stored" : "the engine had the message"}, ${JSON.stringify(after(await lines(bot), one))}`);
      expect(known.map(text => turnsFor(text, known))[1]).toBe(1);
    }
    console.log(`Stop ${how}:`, seen.join(" | "));
    expect(hits, "setup: a Stop met an end that was not stored").toBeGreaterThan(0);
  }, 300_000);

  it("the chat is deleted while its line waits: the delete is taken once there is room, and nothing comes back", async () => {
    await start();
    const gone = await newBot("Lea"), other = await newBot("Mio"); fillAt("version");
    expect((await send(gone, ONE)).status).toBe(202); await waitFull();
    await expect.poll(() => lines(gone), { timeout: 15_000, message: "the chat shows the disk sentence" }).toContain(DISK_LINE);
    // while the end waits to be stored the delete is refused with words; it is taken as soon as that end is stored
    const refused = await call("DELETE", `/api/bots/${gone.id}`); expect(refused.status, JSON.stringify(refused.body)).toBeGreaterThanOrEqual(400); expect(String(refused.body.error)).not.toBe("");
    room();
    let answer: unknown; const remove = async () => { const got = await call("DELETE", `/api/bots/${gone.id}`); answer = got.body; return got.status < 300; };
    await expect.poll(remove, { timeout: 30_000, interval: 300, message: "the delete is taken once there is room" }).toBe(true);
    console.log("delete:", JSON.stringify(refused.body), JSON.stringify(answer).slice(0, 200));
    await settle(12_000);
    expect(child!.exitCode).toBeNull();
    expect(stored(gone).filter(row => row.json.includes(DISK_FLOOR_OWNER_COPY))).toEqual([]);
    expect((await send(other, THREE)).status).toBe(202);
    await expect.poll(() => answered(other, THREE), { timeout: 40_000, message: "another chat is answered" }).toBe(true);
    expect(turnsFor(ONE, ALL)).toBe(0);
  }, 240_000);

  it("the message is forgotten while its line waits: the Forget is taken, and the next message is answered", async () => {
    await start();
    const bot = await newBot("Nia"); fillAt("version");
    expect((await send(bot, ONE)).status).toBe(202); await waitFull();
    await expect.poll(() => lines(bot), { timeout: 15_000, message: "the chat shows the disk sentence" }).toContain(DISK_LINE);
    const message = (await rows(bot)).find(row => row.text === ONE)!.id;
    room();
    let answer: unknown; const forget = async () => { const got = await call("POST", "/api/memory/action", { action: "forget", kind: "source", id: `message:${bot.threadId}:${message}` }); answer = got.body; return got.status; };
    await expect.poll(forget, { timeout: 30_000, interval: 1_000, message: "the Forget is taken" }).toBe(200);
    await settle(8_000); console.log("Forget:", JSON.stringify(answer).slice(0, 200), JSON.stringify(await lines(bot)));
    // this Forget takes the words out of memory; the chat keeps its own rows, each once
    expect((await lines(bot)).filter(line => line === DISK_LINE || line === ONE)).toEqual([ONE, DISK_LINE]);
    expect((await send(bot, THREE)).status).toBe(202);
    await expect.poll(() => answered(bot, THREE), { timeout: 40_000, message: "the next message is answered" }).toBe(true);
    expect(turnsFor(ONE, ALL)).toBe(0);
  }, 240_000);

  it("in the middle of a reply: the reply arrives by itself once there is room", async () => {
    await start();
    const bot = await newBot("Hugo");
    expect((await send(bot, `${ONE} ${HOLD}`)).status).toBe(202);
    await expect.poll(() => existsSync(held), { timeout: 30_000, message: "setup: the engine works on the message" }).toBe(true);
    await settle(1_500); await fill(); writeFileSync(gate, "open");
    await settle(12_000);
    console.log("full disk in the middle of a reply:", JSON.stringify(await lines(bot)), "server exit:", child!.exitCode, "\n" + log.split("\n").filter(line => /full|ENOSPC|owed|settle/.test(line)).slice(0, 25).join("\n"));
    expect(child!.exitCode).toBeNull();
    room();
    await expect.poll(async () => after(await lines(bot), `${ONE} ${HOLD}`).filter(line => line === "hello from fake claude").length, { timeout: 30_000, message: "the reply arrives" }).toBe(1);
    expect((await send(bot, THREE)).status).toBe(202);
    await expect.poll(() => answered(bot, THREE), { timeout: 60_000, message: "the next message is answered" }).toBe(true);
    await settle(4_000);
    expect((await lines(bot)).filter(line => line === "hello from fake claude")).toHaveLength(2);
    expect(turnsFor(THREE, ALL)).toBe(1);
  }, 240_000);

  it("while the engine answers: the chat is not silent and works again without a restart", async () => {
    await start();
    const bot = await newBot("Finn"); fillAt("start");
    expect((await send(bot, ONE)).status).toBe(202);
    await waitFull();
    await settle(12_000);
    console.log("full disk during the answer:", JSON.stringify(await lines(bot)), "server exit:", child!.exitCode, log.split("\n").filter(line => /full|ENOSPC|owed/.test(line)).slice(0, 12).join("\n"));
    expect(child!.exitCode).toBeNull();
    expect(after(await lines(bot), ONE).length, "something stands below the message").toBeGreaterThan(0);
    const failed = (await lines(bot)).includes(DISK_LINE), end = failed ? DISK_LINE : REPLY;
    if (failed) expect(after(await lines(bot), ONE), "the disk sentence stands below the message").toEqual([DISK_LINE]); else expect(await lines(bot)).not.toContain(REPLY);

    room();
    await settle(12_000);
    expect((await send(bot, THREE)).status).toBe(202);
    await expect.poll(() => answered(bot, THREE), { timeout: 60_000, message: "the next message is answered" }).toBe(true);
    await settle(4_000);
    expect(after(await lines(bot), ONE).filter(line => [DISK_LINE, THREE, REPLY].includes(line))).toEqual([end, THREE, REPLY]);
    expect([turnsFor(ONE, ALL) <= 1, turnsFor(THREE, ALL)]).toEqual([true, 1]);
  }, 240_000);
});
