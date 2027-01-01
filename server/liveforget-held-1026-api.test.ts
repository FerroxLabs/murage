// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// M15 WITNESSES SENDS-1 and SENDS-4 (DESIGN-liveforget.md place 2), on typedstop's close-hold harness. Owners: these witnesses =
// cl-liveforget (MC63); the harness shape (typed-stop-exact-close-1026.test.ts heldAfterRestart, fake-acp-cli.ts FAKE_ACP_CLOSE_HOLD) =
// q1026-typedstop; the live word Forget (memory/forget-one.ts) = q1025-memraw-forget; rulings = MAIN. OPEN NO-OWNER: none.
// A held chip is made the way the owner makes it: a steer the engine took mid-turn, the owner's "Stop!" whose close the engine never gives,
// a restart (recover() holds the unanswered line as a chip with the Stop's token). The live word Forget runs in the server's own process: a
// second --import preload polls <home>/forget-request.json {words, reach} and runs the real forgetOne with the memory core on
// (MURAGE_MEMCORE=1), as liveforget-fixture.ts does for the fake ask engine. Every prompt the engine got is in its full rpc log.
//   SENDS-1 held chip, Forget (FLIPPED, cl-fencebuild2, ADDENDUM 2 item 2): the chip shows the Forget hold (notice "refused" for an older
//           app, noticeDetail "forgotten") and none of the words; a retry with the old words, every Send again and a restart send nothing
//   SENDS-4 a Forget while Send again of a held chip is in flight: nothing keeps the words and nothing is sent again on its own
// Made-up words only.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it, onTestFailed } from "vitest";

import { sendFingerprint } from "./send-idempotency.ts";
import { setSenderSubject } from "./sender-subject-store.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { openPhoneDoor } from "./testing/paired-phone-door.ts";
import { freePortBlock } from "./testing/ports.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";
import { writeWhole } from "./testing/whole-file.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");
/** The fake engine holds a prompt whose last line carries this open until it is cancelled (fake-acp-cli.ts). */
const HOLD = "\n__fixture_cancel_ack__";
const INSTANCE = "held";
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** This Forget's door in the server process: the real forgetOne, for the request the test writes. */
const forgetPreload = (serverDir: string) => `
const fs = await import("node:fs"); const path = await import("node:path");
const dir = process.env.LIVEFORGET_DIR;
const request = path.join(dir, "forget-request.json"), result = path.join(dir, "forget-result.json");
setInterval(async () => {
  if (!fs.existsSync(request)) return;
  const { words, reach } = JSON.parse(fs.readFileSync(request, "utf8"));
  fs.rmSync(request);
  const { forgetOne } = await import(${JSON.stringify(pathToFileURL(join(serverDir, "memory", "forget-one.ts")).href)});
  let reply;
  try { const body = await forgetOne(words, reach); reply = { status: 200, messages: body.messages }; }
  catch (error) { reply = { status: error.status ?? 500, message: String(error.message) }; }
  fs.writeFileSync(result + ".part", JSON.stringify(reply)); fs.renameSync(result + ".part", result);
}, 20).unref();
`;

interface Server { child: ChildProcess; base: string; headers: Record<string, string>; log: { text: string } }
type Bot = { id: string; threadId: string };

let home = "";
const settings = () => join(home, ".murage", "config.json");
const profileSubject = () => JSON.parse(readFileSync(settings(), "utf8")).profile?.subject;
async function bootServer(port: number, term: boolean): Promise<Server> {
  const base = `http://127.0.0.1:${port}`;
  mkdirSync(join(home, ".murage"), { recursive: true });
  mkdirSync(join(home, ".fuigo"), { recursive: true });
  writeFileSync(join(home, ".fuigo", "auth.json"), "{}");
  const preload = join(home, "forget-preload.mjs");
  writeFileSync(preload, forgetPreload(SERVER_DIR));
  const saved = existsSync(settings()) ? JSON.parse(readFileSync(settings(), "utf8")) : {};
  writeFileSync(settings(), JSON.stringify({ ...saved, engineDiscovery: "explicit", instances: { [INSTANCE]: {
    driver: "fuigoAgent",
    environment: {
      FAKE_ACP_RPC_LOG: join(home, "rpc.log"), FAKE_ACP_RPC_FULL_LOG: join(home, "rpc-full.log"), FAKE_ACP_INTERJECT: "fallback", FAKE_ACP_MCP_READY: "1",
      // the close the Stop asks for, held until the test opens the gate (typed-stop-exact-close-1026.test.ts closeRestart)
      ...(term ? { FAKE_ACP_TERM: "gate", FAKE_ACP_TERM_MARK: join(home, "term"), FAKE_ACP_EXIT_GATE: join(home, "gate"), FAKE_ACP_PID_FILE: join(home, "pid"),
        FAKE_ACP_CLOSE_HOLD: join(home, "gate"), FAKE_ACP_CLOSE_HOLD_PID: join(home, "holder") } : {}),
    },
    config: { cli: FAKE_ACP, fullAuto: false },
  } } }));
  const log = { text: "" };
  const child = spawn(process.execPath, [...fakeEngineImportArgs(), "--import", pathToFileURL(preload).href, join(SERVER_DIR, "index.ts")], {
    windowsHide: true,
    cwd: join(SERVER_DIR, ".."),
    env: { ...powerBlockTestEnv(),
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      HOME: home, USERPROFILE: home, LIVEFORGET_DIR: home,
      // the live word Forget needs the memory core (forget-one.ts MEMORY_FORGET_WORDS_NEEDS_CORE)
      MURAGE_MEMCORE: "1",
      MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1),
      MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
      MURAGE_MODEL_PROVIDER_CONNECTIONS: "", MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "",
      MURAGE_FUIGO_INTERJECT_ACK_MS: "500", MURAGE_FUIGO_FALLBACK_GRACE_MS: "500",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr!.on("data", chunk => (log.text += chunk));
  child.stdout!.on("data", chunk => (log.text += chunk));
  const deadline = Date.now() + 20_000;
  for (;;) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`server never came up. log:\n${log.text}`);
    await sleep(150);
  }
  const proof = (await fetch(`${base}/api/desktop-secret`).then(res => res.json())) as { secret: string };
  return { child, base, log, headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret } };
}

const api = (server: Server) => {
  const request = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${server.base}${path}`, { method, headers: { ...server.headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  return {
    request,
    busy: async (botId: string) => (await request("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === botId)?.busy,
    send: (bot: Bot, text: string, extra: Record<string, unknown> = {}) => request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, ...extra }),
    chips: async (threadId: string) => ((await request("GET", "/api/bots")).body.pendingSends?.[threadId] ?? []) as any[],
  };
};

/** Every session/prompt the engine got, whole (its params), in order. */
const promptsGot = () => {
  const file = join(home, "rpc-full.log");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as { method: string; params: unknown })
    .filter(line => line.method === "session/prompt").map(line => JSON.stringify(line.params)) : [];
};
/** Every request the engine got after the first `from` lines of its full log that holds `word` (prompts, steers, anything). */
const engineGotWord = (from: number, word: string) => {
  const file = join(home, "rpc-full.log");
  return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).slice(from).filter(line => line.includes(word)).length : 0;
};
const engineLines = () => { const file = join(home, "rpc-full.log"); return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).length : 0; };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pidIn = (path: string) => (existsSync(path) ? Number(readFileSync(path, "utf8")) : 0);

/** owner_sends and send_attempts columns that still hold `word` (read only). */
function storedWord(bot: Bot, word: string) {
  const db = new DatabaseSync(join(home, ".murage", "messages.db"), { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=5000");
    const sends = db.prepare("SELECT status, text, prompt FROM owner_sends WHERE thread_id=?").all(bot.threadId) as Array<{ status: string; text: string | null; prompt: string | null }>;
    return sends.filter(row => [row.text, row.prompt].some(value => (value ?? "").includes(word))).map(row => `owner_sends:${row.status}`);
  } finally { db.close(); }
}

async function forgetWords(words: string[], bot: Bot) {
  rmSync(join(home, "forget-result.json"), { force: true });
  writeWhole(join(home, "forget-request.json"), JSON.stringify({ words, reach: { botId: bot.id, threadId: bot.threadId } }));
  await expect.poll(() => existsSync(join(home, "forget-result.json")), { timeout: 60_000 }).toBe(true);
  return JSON.parse(readFileSync(join(home, "forget-result.json"), "utf8")) as { status: number; message?: string };
}

posixOnly("M15 owner_sends: the live word Forget and a held chip (SENDS-1, SENDS-4 on the close-hold harness)", () => {
  let server: Server | undefined;
  const homes: string[] = [];
  afterAll(async () => {
    for (const dir of homes) writeFileSync(join(dir, "gate"), "");
    if (server) await waitForExit(server.child, { signal: "SIGTERM" });
    for (const dir of homes) await removeTempDir(dir);
  });
  const restart = async (port: number) => {
    await waitForExit(server!.child, { signal: "SIGTERM" });
    server = await bootServer(port, false);
    return api(server);
  };
  async function startFixture(term: boolean) {
    if (server) await waitForExit(server.child, { signal: "SIGTERM" });
    home = mkdtempSync(join(tmpdir(), "murage-liveforget-held-"));
    homes.push(home);
    const port = await freePortBlock([0, 1]);
    server = await bootServer(port, term);
    const a = api(server);
    const created = await a.request("POST", "/api/bots", { name: "Liveforget held", modelSelection: { instanceId: INSTANCE, model: "fake-acp-model" } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const bot = created.body.bot as Bot;
    expect((await a.request("PATCH", `/api/bots/${bot.id}`, { autoApprove: true, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
    return { a, bot, port, srv: server };
  }
  /** No new prompt reaches the engine for `ms`. */
  const noSend = async (count: number, ms: number, why: string) => {
    const until = Date.now() + ms;
    while (Date.now() < until) { expect(promptsGot().length, why).toBe(count); await sleep(200); }
  };

  /** typedstop's heldAfterRestart: a steer the engine took mid-turn, "Stop!" whose close stays held, a restart: the line is a held chip. */
  async function heldAfterRestart(line: string, beforeBoot?: (bot: Bot, sendId: string) => void) {
    const { a, bot, port, srv } = await startFixture(true);
    const subject = profileSubject();
    onTestFailed(() => console.log(`server log:\n${srv.log.text.split("\n").filter(text => /acp |\[stop|\[turn|\[sends|forget/i.test(text)).join("\n").slice(-30_000)}`));
    expect((await a.send(bot, `Count the invoices${HOLD}`)).status).toBe(202);
    await expect.poll(() => promptsGot().length, { timeout: 30_000 }).toBe(1);
    const sendId = randomUUID();
    const steer = await a.send(bot, line, { sendId });
    expect(steer.body).toMatchObject({ steered: true });
    void a.send(bot, "Stop!").catch(() => undefined); // the server goes away under it
    await expect.poll(() => existsSync(join(home, "term")), { timeout: 15_000 }).toBe(true);
    await expect.poll(() => alive(pidIn(join(home, "holder"))), { timeout: 5_000 }).toBe(true);
    await sleep(1_000);
    await waitForExit(srv.child, { signal: "SIGKILL" }); // a quit waits for the close, and then there is nothing left to hold
    writeFileSync(join(home, "gate"), "");
    beforeBoot?.(bot, sendId);
    server = await bootServer(port, false);
    const b = api(server);
    await noSend(1, 10_000, "the unanswered line was sent by itself after the restart");
    const chips = await b.chips(bot.threadId);
    expect(chips.map(item => [item.text, item.state, item.notice, typeof item.stopGen]), "setup: the restart held the line as a chip").toEqual([[line, "refused", "notConfirmed", "string"]]);
    return { bot, port, b, chip: chips[0], subject };
  }
  const press = (b: ReturnType<typeof api>, bot: Bot, chip: any, text = chip.text as string) =>
    b.send(bot, text, { sendId: chip.sendId, resend: true, actionId: randomUUID(), ...(chip.stopGen ? { stopGen: chip.stopGen } : {}) });

  async function receiptAction(b: ReturnType<typeof api>, bot: Bot, chip: any) {
    const path = `/api/bots/${bot.id}`;
    const { sendId, stopGen } = chip, { threadId } = bot;
    const state = await b.request("GET", `${path}/turn-state?threadId=${threadId}&sendId=${sendId}`);
    expect(state.status).toBe(200);
    const { attemptId, receiptRevision, bindingEpoch } = state.body;
    const action = { contract: 1, kind: "resend", actionId: randomUUID(), replacementSendId: randomUUID(),
      threadId, sendId, stopGen, attemptId, receiptRevision, bindingEpoch, confirmDuplicate: false };
    return (fields: Partial<typeof action> = {}) => b.request("POST", `${path}/send-actions`, { ...action, ...fields });
  }

  async function expectPrivateTurn(srv: Server, bot: Bot, text: string) {
    const path = `/api/threads/${bot.threadId}/messages`;
    type Line = { id: string; role: string; text?: string };
    const read = async (request: ReturnType<typeof api>["request"]): Promise<Line[]> => {
      const response = await request("GET", path);
      expect(response.status).toBe(200);
      return response.body.messages;
    };
    const turn = async () => (await read(api(srv).request)).filter(row => row.text === text || row.text === "hello from fake acp");
    await expect.poll(async () => (await turn()).map(row => row.role), { timeout: 20_000 }).toEqual(["user", "bot"]);
    const ids = new Set((await turn()).map(row => row.id));
    const phoneDoor = await openPhoneDoor(srv.base, process.env.MURAGE_TEST_DOOR_TOKEN!);
    const devices: string[] = [];
    try {
      const demo = await phoneDoor.pair("demo");
      devices.push(demo.deviceId);
      const owner = await phoneDoor.pair("own");
      devices.push(owner.deviceId);
      expect((await read(owner.api)).filter(row => ids.has(row.id))).toHaveLength(2);
      expect((await read(demo.api)).filter(row => ids.has(row.id)).map(row => row.role)).toEqual([]);
    } finally {
      try { for (const id of devices) phoneDoor.registry().revoke(id); }
      finally { await phoneDoor.close(); }
    }
  }

  it.each([
    ["message", "same"], ["receipt", "same"], ["message", "new"], ["receipt", "new"],
  ])("only an explicit %s action sends a held follow-up once after reopening the chat with the %s profile", async (door, profile) => {
    const text = "Count the blue folders";
    const { bot, b, chip, subject } = await heldAfterRestart(text, () => {
      if (profile === "new") {
        const config = JSON.parse(readFileSync(settings(), "utf8"));
        delete config.profile;
        writeFileSync(settings(), JSON.stringify(config));
      }
    });
    expect(subject).toEqual(expect.any(String));
    expect(profileSubject()).toEqual(expect.any(String));
    expect(profileSubject() === subject).toBe(profile === "same");
    const lines = async () => ((await b.request("GET", `/api/threads/${bot.threadId}/messages`)).body.messages as Array<{ id: string; role: string; text: string }>)
      .filter(row => row.role === "user" && row.text === text).map(row => row.id);
    const original = await lines();
    expect(original).toHaveLength(1);
    await b.send(bot, text, { sendId: chip.sendId });
    expect(await b.chips(bot.threadId)).toEqual([chip]);
    expect(promptsGot()).toHaveLength(1);

    const actionId = randomUUID();
    const send = door === "receipt" ? await receiptAction(b, bot, chip)
      : (fields?: Record<string, unknown>) => b.send(bot, text, { sendId: chip.sendId, stopGen: chip.stopGen, resend: true, actionId, ...fields });
    const first = await send();
    expect(first.status, first.body.code ?? first.body.error).toBe(202);
    expect(first.body.existing).not.toBe(true);
    await expect.poll(() => promptsGot().slice(1), { timeout: 20_000 }).toEqual([expect.stringContaining(text)]);
    await send();
    await send({ actionId: randomUUID(), replacementSendId: randomUUID() });
    await expect.poll(() => b.busy(bot.id), { timeout: 20_000 }).toBe(false);
    await noSend(2, 3_000, "a repeat press sent another prompt");
    expect(await lines()).toEqual(original);
    expect(await b.chips(bot.threadId)).toEqual([]);
  }, 300_000);

  it.each(["message", "receipt"])("keeps a legacy stopped follow-up and its answer private after an explicit %s action", async door => {
    const text = "Check the old index cards";
    const { bot, b, chip } = await heldAfterRestart(text, (bot, sendId) => {
      const db = new DatabaseSync(join(home, ".murage", "messages.db"), { timeout: 5_000 });
      try {
        const row = db.prepare("SELECT queue_id FROM owner_sends WHERE thread_id=? AND send_id=?").get(bot.threadId, sendId);
        setSenderSubject(db, "s", String(row?.queue_id), null);
        const result = db.prepare(`UPDATE messages SET json=json_remove(json, '$.senderSubject')
          WHERE thread_id=? AND json_extract(json, '$.queueId')=? AND role='user'`).run(bot.threadId, String(row?.queue_id));
        expect(result.changes).toBe(1);
      } finally { db.close(); }
    });
    const sent = door === "receipt" ? await (await receiptAction(b, bot, chip))() : await press(b, bot, chip);
    expect(sent.status, sent.body.code ?? sent.body.error).toBe(202);
    await expectPrivateTurn(server!, bot, text);
    expect(promptsGot().slice(1)).toEqual([expect.stringContaining(text)]);
  }, 300_000);

  it.each(["message", "receipt"])("keeps a legacy send and its answer private after an explicit %s action", async door => {
    const { bot, port, srv } = await startFixture(false);
    await waitForExit(srv.child, { signal: "SIGTERM" });
    const text = "Sort the old index cards", sendId = randomUUID(), attemptId = randomUUID(), queueId = randomUUID();
    const now = Date.now(), fingerprint = createHash("sha256").update(sendFingerprint(text)).digest("hex");
    const db = new DatabaseSync(join(home, ".murage", "messages.db"), { timeout: 5_000 });
    try {
      // 1.0.25 SendStore's persisted refused row and settled receipt, with their default columns omitted.
      db.prepare(`INSERT INTO owner_sends (kind,owner_id,thread_id,send_id,queue_id,fingerprint,text,origin,status,notice,created_at,updated_at)
        VALUES ('bot',?,?,?,?,?,?,'desktop','refused','refused',?,?)`).run(bot.id, bot.threadId, sendId, queueId, fingerprint, text, now, now);
      db.prepare(`INSERT INTO send_attempts (attempt_id,owner_id,bot_id,thread_id,send_id,fingerprint,isolated,queue_only,phase,delivery,
        replay_policy,revision,binding_epoch,queue_id,terminal_outcome,terminal_at,cleanup_owed,created_at,updated_at)
        VALUES (?,?,?,?,?,?,0,0,'terminal','not_submitted','exclude',3,1,?,'refused',?,0,?,?)`)
        .run(attemptId, bot.id, bot.id, bot.threadId, sendId, fingerprint, queueId, now, now, now);
      db.prepare(`INSERT INTO send_attempt_bindings (attempt_id,binding_epoch,generation,provider_instance_id,released_writes,
        invocation_released,sealed,active,thread_id) VALUES (?,1,?,'server',0,0,1,0,?)`).run(attemptId, `accept-${attemptId}`, bot.threadId);
      db.prepare(`INSERT INTO turn_cleanup_owed (thread_id,generation,kind,attempt_id,terminal_revision,status)
        SELECT ?,?,value,?,3,'done' FROM json_each('["tools","replies","images","approvals","publication","release"]')`)
        .run(bot.threadId, `accept-${attemptId}`, attemptId);
    } finally { db.close(); }
    server = await bootServer(port, false);
    const b = api(server);
    expect(await b.chips(bot.threadId)).toEqual([expect.objectContaining({ sendId, text, state: "refused" })]);
    expect(promptsGot()).toHaveLength(0);
    const sent = door === "receipt" ? await (await receiptAction(b, bot, { sendId }))() : await press(b, bot, { sendId, text });
    expect(sent.status, sent.body.code ?? sent.body.error).toBe(202);

    await expectPrivateTurn(server, bot, text);
    expect(promptsGot()).toEqual([expect.stringContaining(text)]);
  }, 300_000);

  it("leaves a held follow-up in place when its transcript line belongs to a different queue item", async () => {
    const { bot, b, chip } = await heldAfterRestart("Check the blue folders", (bot, sendId) => {
      const db = new DatabaseSync(join(home, ".murage", "messages.db"), { timeout: 5_000 });
      try {
        const result = db.prepare(`UPDATE messages SET json=json_set(json, '$.queueId', ?)
          WHERE thread_id=? AND id=(SELECT message_id FROM owner_sends WHERE thread_id=? AND send_id=?)`)
          .run(randomUUID(), bot.threadId, bot.threadId, sendId);
        expect(result.changes).toBe(1);
      } finally { db.close(); }
    });
    const send = await receiptAction(b, bot, chip);
    expect(await send()).toMatchObject({ status: 409, body: { code: "stale_action" } });
    await noSend(1, 3_000, "a press sent a line linked to another queue item");
    expect(await b.chips(bot.threadId)).toEqual([chip]);
  }, 300_000);

  // FLIPPED (cl-fencebuild2; DESIGN-FORGET-FENCE-1216 ADDENDUM 2 item 2 and GAP-CHECK "liveforget-held-1026-api.test.ts:234 expects rewritten
  // execution: strengthen to require permanent hold and zero submissions"): it asserted that Send again sends the chip's rewritten line once.
  // A line under a Forget hold is held for good: the chip shows the hold (noticeDetail "forgotten", none of the words), and no retry, no
  // Send again and no restart ever submits it.
  it("SENDS-1 held chip, Forget: the chip shows the Forget hold and none of the words; no retry, Send again or restart ever sends it", async () => {
    const word = "Tansowick", phrase = "about the sign", line = `Ring ${word} ${phrase}`;
    const { bot, port, b, chip: heldChip } = await heldAfterRestart(line);
    const from = engineLines();
    const forgot = await forgetWords([word], bot);
    const chips = await b.chips(bot.threadId);
    const chip = chips[0];
    // a retry that still carries the old words (an app that kept them)
    const stale = await press(b, bot, { ...heldChip, stopGen: chip?.stopGen ?? heldChip.stopGen }, line);
    await noSend(1, 3_000, "a retry with the forgotten words was sent");
    const first = await press(b, bot, chip);
    await noSend(1, 5_000, "Send again on a chip under a Forget hold was sent");
    const second = await press(b, bot, chip);
    await noSend(1, 3_000, "a second Send again on a held chip was sent");
    const c = await restart(port);
    await noSend(1, 10_000, "a restart sent a line under a Forget hold");
    const third = await press(c, bot, chip);
    await noSend(1, 5_000, "a Send again after the restart sent a line under a Forget hold");
    const after = await c.chips(bot.threadId);
    console.info("LIVEFORGET-SENDS-1", JSON.stringify({ forgot, chips, after, stale: [stale.status, stale.body?.code ?? stale.body?.error], presses: [first.status, second.status, third.status] }));
    expect({ forgot: forgot.status }, "setup: the Forget ran").toEqual({ forgot: 200 });
    expect({
      chip: chips.map(item => [item.state, item.noticeDetail, item.text.includes(word)]),
      afterRestart: after.map(item => [item.state, item.noticeDetail, item.text.includes(word)]),
      sends: promptsGot().length, wordToEngine: engineGotWord(from, word),
    }).toEqual({
      chip: [["refused", "forgotten", false]], afterRestart: [["refused", "forgotten", false]], sends: 1, wordToEngine: 0,
    });
  }, 300_000);

  it("SENDS-4 a Forget while Send again of a held chip is in flight: nothing keeps the words and nothing is sent again on its own", async () => {
    const word = "Larkspindle", phrase = "after lunch", line = `Call ${word} ${phrase}${HOLD}`;
    const { bot, port, b, chip } = await heldAfterRestart(line);
    // Send again: the engine holds this turn open until it is cancelled, so the Forget comes while it runs
    const again = await press(b, bot, chip);
    expect(again.status, String(again.body?.code ?? again.body?.error ?? '')).toBe(202);
    await expect.poll(() => promptsGot().length, { timeout: 20_000 }).toBe(2);
    await expect.poll(() => b.busy(bot.id), { timeout: 10_000 }).toBe(true);
    const from = engineLines();
    const forgot = await forgetWords([word], bot);
    // the Forget does not stop the running turn (DESIGN-FORGET-FENCE-1216): the owner presses Stop
    expect((await b.request("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status, "Stop").toBe(200);
    await expect.poll(() => b.busy(bot.id), { timeout: 20_000 }).toBe(false);
    await noSend(2, 5_000, "the stopped Send again ran again after the Forget");
    const after = storedWord(bot, word);
    const chips = await b.chips(bot.threadId);
    const c = await restart(port);
    await noSend(2, 10_000, "a line was sent on its own after the restart");
    const chipsRestart = await c.chips(bot.threadId);
    console.info("LIVEFORGET-SENDS-4", JSON.stringify({ again: again.status, forgot, after, chips, chipsRestart }));
    expect({ again: again.status, forgot: forgot.status }, "setup: Send again was in flight at the Forget").toEqual({ again: 202, forgot: 200 });
    // the press before the Forget sent the words once (they were not forgotten yet); after it, nothing keeps them and nothing goes again
    expect({ wordStored: after, endStored: storedWord(bot, word), wordToEngine: engineGotWord(from, word),
      chipsWithWord: [...chips, ...chipsRestart].filter(item => item.text.includes(word)).length, sends: promptsGot().length })
      .toEqual({ wordStored: [], endStored: [], wordToEngine: 0, chipsWithWord: 0, sends: 2 });
  }, 300_000);
});
