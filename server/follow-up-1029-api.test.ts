// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// On a booted server with a stand-in engine that takes a second message into the running turn: that message is never lost and never answered
// twice, whatever ends the turn, also with a full disk, a held database or a kill in between. Where nobody can say whether the bot got it, its
// line says so and only the owner sends it again. Every row counts the engine's prompts, the lines and the notices, and again after two starts.
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { sendNoticeCode } from "../shared/send-notice.ts";
import { armDiskFull,DISK_FULL_SEAM_SOURCE, diskFullLog, freeDisk } from "./testing/disk-full-after-commit.ts";
import { armLockAfterCommit, LOCK_AFTER_COMMIT_SOURCE, lockAfterCommitLog, releaseLockAfterCommit } from "./testing/lock-after-commit.ts";
import { prepareRestoredDatabase } from "./restore-prep-core.ts";
import { POWER_BLOCK_UNWRAP_SOURCE } from "./testing/power-block-test.ts";
import { fixtureRequested } from "./testing/fixture-request.ts";

const FAKE_ACP = join(dirname(fileURLToPath(import.meta.url)), "testing", "fake-acp-cli.ts");
/** How the turn that took the message goes on once its gate opens. */
const ENGINES: Record<string, Record<string, string>> = {
  fails: { FAKE_ACP_MODE: "gated-result:error" },
  worksThenFails: { FAKE_ACP_MODE: "gated-result:error", FAKE_ACP_GATED_TOOL: "1" },
  finishes: { FAKE_ACP_MODE: "gated-result:text" },
  answersLate: { FAKE_ACP_MODE: "gated-result:error", FAKE_ACP_INTERJECT: "silent", FAKE_ACP_LATE_ECHO_MS: "9500" },
  worked: { FAKE_ACP_MODE: "cancel-ack", FAKE_ACP_INTERJECT_TOOL: "1" },
  stops: { FAKE_ACP_MODE: "cancel-ack" },
  stopsUnanswered: { FAKE_ACP_MODE: "cancel-ack", FAKE_ACP_INTERJECT: "silent", FAKE_ACP_LATE_ECHO_MS: "9500" },
  refusesLate: { FAKE_ACP_MODE: "gated-result:error", FAKE_ACP_INTERJECT: "late-error", FAKE_ACP_LATE_ECHO_MS: "13000" },
};
// what the server writes: the marker that a steer's words are out, and its line with the row's state
const LINE = "UPDATE owner_sends SET status=\\?,message_id=\\? WHERE seq", OPENED = "INSERT INTO transcript_index_state\\(name,done,cursor,skipped\\) VALUES\\(\\?,0,0,0\\)", PUT_BACK = "UPDATE owner_sends SET status='queued', dispatched=0, existing_message_id";
const SETTLED = "UPDATE transcript_index_state SET name=\\?,done=\\? WHERE name";
/** What the record of a second message says (follow-up-store.ts), by its send id. */
const STATE = "SELECT json_extract(substr(f.name,instr(f.name,char(10))+1),'$.state') AS state FROM transcript_index_state f JOIN owner_sends s ON f.name>='follow_up_1029:'||s.queue_id||char(10) AND f.name<'follow_up_1029:'||s.queue_id||char(11) WHERE s.send_id=?";
const WORDS = "and add the totals";

let fixture: VerificationServer, headers: Record<string, string> = {}, count = 0;
const at = (name: string) => join(fixture.info.dataDir, name);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function api(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) };
}
const signIn = async () => { headers = {}; headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret }; };
const restart = async () => { await fixture.restart(); await signIn(); };
async function kill() {
  const gone = new Promise(resolve => fixture.child.once("exit", resolve));
  process.kill(fixture.child.pid!, "SIGKILL"); await gone;
}
function sql<T>(query: string, ...args: string[]): T[] {
  const db = new DatabaseSync(at("messages.db"), { readOnly: true });
  try { db.exec("PRAGMA busy_timeout=5000"); return db.prepare(query).all(...args) as T[]; } finally { db.close(); }
}
const enginePrompts = (engine: string) => (existsSync(at(`${engine}.rpc`)) ? readFileSync(at(`${engine}.rpc`), "utf8") : "").split("\n").filter(Boolean).map(line => JSON.parse(line) as { method?: string; params?: { prompt?: { text?: string }[] } })
  .filter(call => call.method === "session/prompt").map(call => call.params?.prompt ?? []);
const prompts = (engine: string, words: string) => enginePrompts(engine).filter(prompt => JSON.stringify(prompt).includes(words)).length;
interface Chat { id: string; threadId: string; engine: string; tag: string }
/** What the owner has: the message's lines (true: it says the bot may not have got it), the notices, the chips, and how often the engine got it as a turn. */
const has = async (chat: Chat, words = `${WORDS} ${chat.tag}`) => {
  const rows = (await api("GET", `/api/threads/${chat.threadId}/messages?limit=200`)).body.messages as any[];
  return { lines: rows.filter(row => row.role === "user" && row.text === words).map(row => row.steerUnconfirmed === true),
    notices: rows.filter(row => row.tool?.notice && sendNoticeCode(row.tool.name) === "notConfirmed").length,
    chips: ((await api("GET", "/api/bots?view=sidebar")).body.pendingSends?.[chat.threadId] ?? []).length, prompts: prompts(chat.engine, words) };
};
const queued = async (chat: Chat) => await expect.poll(() => sql<{ status: string }>("SELECT status FROM owner_sends WHERE send_id=?", `send-1029-second-${chat.tag}`)[0]?.status, { timeout: 20_000 }).toBe("queued");
const busy = async (chat: Chat) => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === chat.id)?.busy === true;
const openGate = (chat: Chat) => writeFileSync(at(`${chat.engine}.gate`), "");
/** A chat whose bot is in the middle of a turn. */
async function working(engine: string): Promise<Chat> {
  rmSync(at(`${engine}.gate`), { force: true });
  rmSync(at(`${engine}.events`), { force: true });
  // the server knows the engine's version, without which it refuses the turn
  await expect.poll(async () => (await api("GET", "/api/instances?fresh=1")).body.instances.find((one: any) => one.instanceId === engine)?.snapshot?.version ?? null, { timeout: 90_000, interval: 5_000 }).not.toBeNull();
  const tag = `n${++count}`, made =await api("POST", "/api/bots", { name: `Second ${tag}`, modelSelection: { instanceId: engine, model: "fake-acp-model" } });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const chat = { id: made.body.bot.id, threadId: made.body.bot.threadId, engine, tag };
  expect((await api("PATCH", `/api/bots/${chat.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  expect((await api("POST", `/api/bots/${chat.id}/messages`, { text: `Count the invoices ${tag}`, sendId: `send-1029-first-${tag}` })).status).toBe(202);
  await expect.poll(() => prompts(engine, `Count the invoices ${tag}`), { timeout: 40_000, interval: 100 }).toBe(1);
  return chat;
}
const second = (chat: Chat) => api("POST", `/api/bots/${chat.id}/messages`, { text: `${WORDS} ${chat.tag}`, sendId: `send-1029-second-${chat.tag}` });
/** Nothing more happens for `ms`, and the state stays what it is. */
async function stays(chat: Chat, expected: Awaited<ReturnType<typeof has>>, ms = 2_500) {
  await expect.poll(() => has(chat), { timeout: 30_000, interval: 200 }).toEqual(expected);
  await sleep(ms);
  expect(await has(chat)).toEqual(expected);
  if (chat.engine === "worksThenFails" || chat.engine === "finishes") {
    const output = readFileSync(at(`${chat.engine}.events`), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line).params?.update);
    const tools = output.filter(update => update?.toolCallId === "tc-gated").length;
    const replies = output.filter(update => update?.content?.text === "late reply").length;
    expect([tools, replies]).toEqual(chat.engine === "worksThenFails" ? [1, 0] : [0, 1]);
  }
}
const twoStarts = async (chat: Chat, expected: Awaited<ReturnType<typeof has>>) => { for (let start = 0; start < 2; start++) { await restart(); await stays(chat, expected); } };
const ONCE = { lines: [false], notices: 0, chips: 0, prompts: 1 }, SHOWN = { lines: [true], notices: 1, chips: 0, prompts: 0 };

describe.skipIf(process.platform === "win32")("a second message sent into a running turn", () => {
  beforeAll(async () => {
    chmodSync(FAKE_ACP, 0o755);
    fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 90_000, instrumentationSource: `${LOCK_AFTER_COMMIT_SOURCE}${DISK_FULL_SEAM_SOURCE}${POWER_BLOCK_UNWRAP_SOURCE}
      {
        const fs = await import("node:fs"), { join } = await import("node:path"), { registerHooks } = await import("node:module");
        const flag = name => join(process.env.MURAGE_DATA_DIR, name);
        globalThis.waitAt = async name => {
          if (!fs.existsSync(flag(name))) return;
          fs.writeFileSync(flag(name + ".waiting"), "");
          while (fs.existsSync(flag(name))) await new Promise(resolve => setTimeout(resolve, 20));
        };
        registerHooks({ load(url, context, next) {
          if (!url.endsWith("/server/index.ts")) return next(url, context);
          let source = fs.readFileSync(new URL(url), "utf8");
          for (const [anchor, pause] of [
            ["const turnSpendKey = opts?.runOn", 'if (opts?.queuedDrain) await globalThis.waitAt("claim");'],
            ["const stopCall = signalled ?? Promise.resolve(registry", 'await globalThis.waitAt("interrupt");'],
          ]) {
            if (!source.includes(anchor)) throw Error("missing wait point");
            source = source.replace(anchor, pause + anchor);
          }
          return { format: "module-typescript", shortCircuit: true, source };
        } });
        // Only this writer meets SQLITE_BUSY. Other commits can overtake its retry.
        const { DatabaseSync } = await import("node:sqlite"), prepare = DatabaseSync.prototype.prepare;
        DatabaseSync.prototype.prepare = function(sql, ...args) {
          const name = sql.startsWith("UPDATE owner_sends SET status=?,message_id=? WHERE seq") ? "line-lock"
            : sql.startsWith("UPDATE owner_sends SET status='refused', stopped=1") ? "stop-lock"
            : sql.includes("status IN ('dispatched','unconfirmed','delivered','started') AND queue_id IN") ? "boot-lock" : "";
          if (name && fs.existsSync(flag(name))) {
            fs.writeFileSync(flag(name + ".waiting"), "");
            throw Object.assign(new Error("database is locked"), { errcode: 5 });
          }
          return prepare.call(this, sql, ...args);
        };
      }
      process.env.MURAGE_FUIGO_FALLBACK_GRACE_MS = "500";
      { const fs = await import("node:fs"), path = await import("node:path"), data = process.env.MURAGE_DATA_DIR, file = path.join(data, "config.json"), cfg = JSON.parse(fs.readFileSync(file, "utf8"));
        for (const [name, own] of Object.entries(${JSON.stringify(ENGINES)})) cfg.instances[name] = { driver: "grokAgent", config: { cli: ${JSON.stringify(FAKE_ACP)}, fullAuto: true },
          environment: { FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized", FAKE_ACP_INTERJECT: "fallback", FAKE_ACP_PROMPT_GATE: path.join(data, name + ".gate"), FAKE_ACP_RPC_FULL_LOG: path.join(data, name + ".rpc"), FAKE_ACP_OUTPUT_LOG: path.join(data, name + ".events"), ...own } };
        fs.writeFileSync(file, JSON.stringify(cfg)); }` });
    await signIn();
  }, 150_000);
  afterAll(async () => { await fixture?.close(); });

  it("the engine accepts but fails silently: only the owner can send again", async () => {
    const chat = await working("fails");
    expect((await second(chat)).body).toMatchObject({ steered: true });
    openGate(chat);
    await stays(chat, SHOWN);
    await twoStarts(chat, SHOWN);
  }, 180_000);

  it("a retried post and a later ordinary turn do not replay uncertain words", async () => {
    const chat = await working("fails");
    const replies = await Promise.all([second(chat), second(chat)]);
    expect(replies.map(r => r.status)).toEqual([202, 202]);
    openGate(chat);
    await stays(chat, SHOWN);
    await restart();
    expect((await api("POST", `/api/bots/${chat.id}/messages`, { text: "new question", sendId: "ordinary-after-failure" })).status).toBe(202);
    await expect.poll(() => prompts(chat.engine, "new question"), { timeout: 30_000 }).toBe(1);
    await stays(chat, SHOWN);
    await twoStarts(chat, SHOWN);
  }, 180_000);

  it("the turn used a tool after it and then failed: it is shown to the owner and never sent again by itself", async () => {
    const chat = await working("worksThenFails");
    expect((await second(chat)).body).toMatchObject({ steered: true });
    openGate(chat);
    await stays(chat, SHOWN);
    await twoStarts(chat, SHOWN);
  }, 180_000);

  it("the turn finishes: nothing is sent again", async () => {
    const chat = await working("finishes");
    expect((await second(chat)).body).toMatchObject({ steered: true });
    openGate(chat);
    await expect.poll(() => busy(chat), { timeout: 30_000 }).toBe(false);
    await stays(chat, { ...ONCE, prompts: 0 });
    await twoStarts(chat, { ...ONCE, prompts: 0 });
  }, 180_000);

  describe.each(["full disk", "held database"] as const)("%s while its line is written", fault => {
    // `turnEnds`: the turn's own end can still be written, so there is room for all but this line, or the lock begins once the line is there
    const begin = async (id: string, turnEnds = false) => {
      if (fault === "full disk") return armDiskFull(fixture.info.dataDir, LINE, id, turnEnds ? "each" : true, turnEnds ? "at write \\(" : undefined);
      armLockAfterCommit(fixture.info.dataDir, turnEnds ? LINE : OPENED, 0, id); await sleep(100);
    };
    const end = (id: string) => fault === "full disk" ? freeDisk(fixture.info.dataDir) : releaseLockAfterCommit(fixture.info.dataDir, id);
    const landed = (id: string) => expect.poll(() => fault === "full disk" ? diskFullLog(fixture.info.dataDir) : lockAfterCommitLog(fixture.info.dataDir), { timeout: 20_000, interval: 100 }).toContain(`${fault === "full disk" ? "full" : "taken"} ${id}`);

    it("the turn fails meanwhile: one uncertain line once there is room again", async () => {
      const chat = await working("fails"), id = `live-${chat.tag}`;
      await begin(id, true);
      const sent = second(chat);
      await landed(id);
      openGate(chat);
      await sleep(4_000);
      await end(id);
      expect((await sent).status).toBeLessThan(300);
      await expect.poll(() => has(chat), { timeout: 60_000, interval: 300 }).toEqual(SHOWN);
      await stays(chat, SHOWN);
      await twoStarts(chat, SHOWN);
    }, 240_000);

    it("Murage is killed meanwhile: the next start shows it once and sends nothing", async () => {
      const chat = await working("fails"), id = `kill-${chat.tag}`;
      await begin(id);
      const sent = second(chat).catch(() => undefined);
      await landed(id);
      openGate(chat);
      await sleep(2_000);
      await kill(); await sent;
      if (fault === "full disk") await freeDisk(fixture.info.dataDir);
      await restart();
      await stays(chat, SHOWN);
      await twoStarts(chat, SHOWN);
    }, 240_000);

    it("its chat is deleted meanwhile: the chat that gets its number has none of its words", async () => {
      const chat = await working("fails"), id = `gone-${chat.tag}`;
      await begin(id, true);
      const sent = second(chat).catch(() => undefined);
      await landed(id);
      openGate(chat);
      await sleep(1_500);
      await end(id);
      // a chat that is still ending its turn is not deleted yet
      await expect.poll(async () => { const gone = await api("DELETE", `/api/bots/${chat.id}`); return gone.status < 300 ? "deleted" : JSON.stringify(gone.body); }, { timeout: 40_000, interval: 500 }).toBe("deleted");
      await sent;
      const next = await working("fails");
      expect((await second(next)).body).toMatchObject({ steered: true });
      openGate(next);
      await stays(next, SHOWN);
      const before = prompts("fails", `${WORDS} ${chat.tag}`);
      await sleep(3_000);
      expect([before === 0, prompts("fails", `${WORDS} ${chat.tag}`) === before]).toEqual([true, true]);
      expect(sql("SELECT 1 FROM messages WHERE text=?", `${WORDS} ${chat.tag}`)).toEqual([]);
    }, 240_000);
  });

  it("the engine says only after the turn failed that it has the message: it stays shown", async () => {
    const chat = await working("answersLate");
    await second(chat);
    openGate(chat);
    await stays(chat, SHOWN, 5_000);
    await twoStarts(chat, SHOWN);
  }, 180_000);

  it("the engine refuses it late: that proves nothing was taken, and it runs once", async () => {
    const chat = await working("refusesLate");
    await second(chat);
    await queued(chat);
    openGate(chat);
    await stays(chat, ONCE);
    await twoStarts(chat, ONCE);
  }, 180_000);

  it("the disk is full when it is put back: one turn once there is room", async () => {
    const chat = await working("refusesLate");
    expect((await second(chat)).body).toMatchObject({ steered: true });
    await armDiskFull(fixture.info.dataDir, PUT_BACK, `back-${chat.tag}`, true);
    await expect.poll(() => diskFullLog(fixture.info.dataDir), { timeout: 20_000 }).toContain(`full back-${chat.tag}`);
    await sleep(2_000);
    await freeDisk(fixture.info.dataDir);
    openGate(chat);
    await expect.poll(() => has(chat), { timeout: 60_000, interval: 300 }).toEqual(ONCE);
    await twoStarts(chat, ONCE);
  }, 240_000);

  /** Every way the owner has to stop the turn of a chat. */
  const STOPS: Record<string, (chat: Chat) => Promise<{ status: number; body: any }>> = {
    "the Stop button": chat => api("POST", `/api/bots/${chat.id}/interrupt`, { threadId: chat.threadId, queueIds: [] }),
    "an older app's Stop button": chat => api("POST", `/api/bots/${chat.id}/interrupt`, { threadId: chat.threadId }),
    "a typed stop": chat => api("POST", `/api/bots/${chat.id}/messages`, { text: "Stop!", sendId: `send-1029-stop-${chat.tag}` }),
    "Stop for everything the bot does": chat => api("POST", `/api/bots/${chat.id}/interrupt`, { all: true }),
    "Stop on the message itself": async chat => {
      const sendId = `send-1029-first-${chat.tag}`, state = (await api("GET", `/api/bots/${chat.id}/turn-state?threadId=${chat.threadId}&sendId=${sendId}`)).body;
      return api("POST", `/api/bots/${chat.id}/interrupt`, { contract: 1, actionId: `stop-action-${chat.tag}`, threadId: chat.threadId, sendId, attemptId: state.attemptId, receiptRevision: state.receiptRevision, bindingEpoch: state.bindingEpoch, turnId: state.turnId });
    },
  };
  const HELD = { lines: [false], notices: 0, chips: 1, prompts: 0 };
  const ENDED = { lines: [false], notices: 0, chips: 0, prompts: 0 };
  const pause = (name: string) => { rmSync(at(name + ".waiting"), { force: true }); writeFileSync(at(name), ""); };
  const reached = (name: string) => expect.poll(() => existsSync(at(name + ".waiting")), { timeout: 30_000 }).toBe(true);
  const release = (name: string) => rmSync(at(name), { force: true });
  const state = (chat: Chat) => sql<{ state: string }>(STATE, `send-1029-second-${chat.tag}`)[0]?.state;

  it("a successful end overtakes the locked line: one line and the next message runs", async () => {
    const chat = await working("finishes");
    pause("line-lock");
    try {
      expect((await second(chat)).body).toMatchObject({ steered: true });
      await reached("line-lock");
      openGate(chat);
      await expect.poll(() => busy(chat), { timeout: 30_000 }).toBe(false);
      expect([state(chat), (await has(chat)).lines]).toEqual(["open", []]);
    } finally { release("line-lock"); }
    const text = `next question ${chat.tag}`;
    expect((await api("POST", `/api/bots/${chat.id}/messages`, { text, sendId: "after-locked-line" })).status).toBe(202);
    await expect.poll(() => prompts(chat.engine, text), { timeout: 30_000 }).toBe(1);
    expect([state(chat), await has(chat)]).toEqual(["done", ENDED]);
  }, 120_000);

  it.each(["kill", "resume", "typed", "all", "boot lock"] as const)("Stop before binding a claimed follow-up: %s", async mode => {
    const chat = await working("refusesLate");
    expect((await second(chat)).body).toMatchObject({ steered: true });
    await queued(chat);
    pause("claim");
    try {
      openGate(chat);
      await reached("claim");
      expect(state(chat)).toBe("claimed");
      const way = mode === "typed" ? "a typed stop" : mode === "all" ? "Stop for everything the bot does" : "the Stop button";
      if (mode !== "boot lock") expect((await STOPS[way]!(chat)).status).toBeLessThan(300);
      if (mode !== "resume") await kill();
    } finally { release("claim"); }
    if (mode === "boot lock") {
      pause("boot-lock");
      try { await restart(); await reached("boot-lock"); } finally { release("boot-lock"); }
      expect((await api("POST", `/api/bots/${chat.id}/messages`, { text: `Continue the count ${chat.tag}`, sendId: "after-boot-start" })).status).toBe(202);
      // The recovered row may have been claimed again by the time the POST returns. Inspect the binding once that batch runs.
      await expect.poll(() => prompts(chat.engine, `Continue the count ${chat.tag}`), { timeout: 30_000 }).toBe(1);
      expect(sql("SELECT binding_epoch FROM send_attempts WHERE send_id=?", `send-1029-second-${chat.tag}`)).toEqual([{ binding_epoch: 1 }]);
      await expect.poll(() => prompts(chat.engine, `${WORDS} ${chat.tag}`), { timeout: 30_000 }).toBe(1);
      return;
    }
    if (mode !== "resume") await restart();
    await sleep(2500);
    expect(await has(chat)).toEqual({ ...ENDED, chips: 1 });
    const chip = (await api("GET", "/api/bots?view=sidebar")).body.pendingSends[chat.threadId][0];
    expect([chip.text, chip.state, chip.notice, typeof chip.stopGen]).toEqual([`${WORDS} ${chat.tag}`, "refused", "notConfirmed", "string"]);
    await restart();
    await stays(chat, { ...ENDED, chips: 1 });
  }, 180_000);

  const stopsDuringStart = ["a typed stop", "the Stop button", "an older app's Stop button", "Stop for everything the bot does"];
  it.each(stopsDuringStart)("mixed start stays together under %s", async way => {
    const chat = await working("refusesLate");
    const words = [`${WORDS} ${chat.tag}`, `show the invoices ${chat.tag}`];
    expect((await second(chat)).body).toMatchObject({ steered: true });
    await queued(chat);
    expect((await api("POST", `/api/bots/${chat.id}/messages`, { text: words[1], sendId: `send-1029-ordinary-${chat.tag}` })).body).toMatchObject({ queued: true });
    pause("claim");
    try {
      openGate(chat);
      await reached("claim");
      expect(state(chat)).toBe("claimed");
      expect(sql("SELECT status FROM owner_sends WHERE send_id=?", `send-1029-ordinary-${chat.tag}`)).toEqual([{ status: "started" }]);
      expect((await STOPS[way]!(chat)).status).toBeLessThan(300);
    } finally { release("claim"); }
    await sleep(2500);
    const pending = async () => (await api("GET", "/api/bots?view=sidebar")).body.pendingSends?.[chat.threadId] ?? [];
    const held = async () => [words.map(text => prompts(chat.engine, text)), (await pending()).map((chip: any) => [chip.text, chip.state, chip.notice, typeof chip.stopGen])];
    const expected = [[0, 0], words.map(text => [text, "refused", "notConfirmed", "string"])];
    expect(await held()).toEqual(expected);
    if (way === "a typed stop") {
      await restart();
      expect(await held()).toEqual(expected);
      const before = enginePrompts(chat.engine).length;
      const chips = await pending();
      for (const chip of chips) {
        const press = { text: chip.text, sendId: chip.sendId, threadId: chat.threadId, resend: true, stopGen: chip.stopGen, actionId: `again-${chip.sendId}` };
        expect((await api("POST", `/api/bots/${chat.id}/messages`, press)).status).toBe(202);
        await expect.poll(() => prompts(chat.engine, chip.text), { timeout: 30_000 }).toBe(1);
        await expect.poll(() => busy(chat)).toBe(false);
      }
      // Earlier turns may appear in replay. Count the new instruction of each prompt.
      const requests = enginePrompts(chat.engine).slice(before).map(parts => parts.map(part => part.text).join("\n"));
      expect(requests.map(request => words.filter(text => fixtureRequested(request, text)))).toEqual([[words[0]], [words[1]]]);
      // each press took its chip: nothing is offered a second time, and nothing is left to dismiss
      expect(await pending()).toEqual([]);
      for (const chip of chips) expect((await api("DELETE", `/api/bots/${chat.id}/queue/${chip.queueId}`)).status).toBe(404);
    }
  }, 180_000);

  it.each(stopsDuringStart)("locked claim reports failure under %s", async way => {
    const chat = await working("refusesLate");
    await second(chat);
    await queued(chat);
    pause("claim");
    try {
      openGate(chat);
      await reached("claim");
      pause("stop-lock");
      const result = await STOPS[way]!(chat);
      await reached("stop-lock");
      expect(state(chat)).toBe("claimed");
      if (way === "Stop for everything the bot does") expect(result.body).toMatchObject({ stopped: 0, unconfirmed: 1 });
      else expect(result.status).toBeGreaterThanOrEqual(500);
    } finally { release("stop-lock"); release("claim"); }
  }, 180_000);

  it.each(["the Stop button", "a typed stop"])("ordinary start still runs under %s", async way => {
    const chat = await working("fails"), text = `count again ${chat.tag}`;
    expect((await api("POST", `/api/bots/${chat.id}/messages`, { text, noSteer: true, sendId: `send-1029-plain-${chat.tag}` })).body).toMatchObject({ queued: true });
    pause("claim");
    try {
      openGate(chat);
      await reached("claim");
      const result = await STOPS[way]!(chat);
      expect(result.status).toBeLessThan(300);
      if (way === "a typed stop") expect(result.body).toMatchObject({ queued: true });
    } finally { release("claim"); }
    await expect.poll(() => prompts(chat.engine, text), { timeout: 30_000 }).toBe(1);
  }, 180_000);

  it("Restore after a held Stop keeps the uncertainty visible", async () => {
    const chat = await working("stops");
    expect((await second(chat)).body).toMatchObject({ steered: true });
    await armDiskFull(fixture.info.dataDir, SETTLED, "restore-held", "each");
    expect((await STOPS["the Stop button"]!(chat)).status).toBeGreaterThanOrEqual(500);
    await kill(); await freeDisk(fixture.info.dataDir);
    const db = new DatabaseSync(at("messages.db"));
    try {
      prepareRestoredDatabase(db, { generation: "restore-held", profile: "archive", quarantineId: "restore-held", modifications: [],
        state: fixture.info.dataDir, files: new Set(), sharingBots: [], sharingGroups: [], botIds: new Set([chat.id]), persistRosters() {} });
    } finally { db.close(); }
    await restart();
    expect(await has(chat)).toEqual(SHOWN);
    await restart();
    await stays(chat, SHOWN);
  }, 180_000);

  it("a boot lock leaves a delivered follow-up for the chat to recover", async () => {
    const chat = await working("fails");
    expect((await second(chat)).body).toMatchObject({ steered: true });
    await kill(); pause("boot-lock");
    try { await restart(); await reached("boot-lock"); } finally { release("boot-lock"); }
    expect((await api("POST", `/api/bots/${chat.id}/messages`, { text: "Continue the count", sendId: "message-after-boot-line" })).status).toBe(202);
    openGate(chat);
    expect(await has(chat)).toEqual(SHOWN);
  }, 120_000);

  it("a new message while Stop waits for the engine runs outside the stopped turn", async () => {
    const chat = await working("stops");
    pause("interrupt");
    const stop = STOPS["the Stop button"]!(chat);
    try {
      await reached("interrupt");
      expect((await second(chat)).body).toMatchObject({ queued: true });
    } finally { release("interrupt"); await stop; }
    await stays(chat, ONCE);
    await STOPS["the Stop button"]!(chat);
  }, 120_000);

  it("work after the follow-up leaves no offer on Stop or restart", async () => {
    const chat = await working("worked");
    expect((await second(chat)).body).toMatchObject({ steered: true });
    await expect.poll(async () => {
      const rows = (await api("GET", `/api/threads/${chat.threadId}/messages`)).body.messages;
      return rows.some((row: any) => row.tool && !row.tool.notice && row.turnId);
    }, { timeout: 20_000 }).toBe(true);
    expect((await STOPS["the Stop button"]!(chat)).status).toBeLessThan(300);
    await stays(chat, ENDED);
    await twoStarts(chat, ENDED);
  }, 180_000);

  it.each(Object.keys(STOPS))("%s holds the unanswered message for Send again", async way => {
    const chat = await working("stops");
    expect((await second(chat)).body).toMatchObject({ steered: true });
    const stop = await STOPS[way]!(chat);
    expect(stop.status, JSON.stringify(stop.body)).toBeLessThan(300);
    await expect.poll(() => busy(chat), { timeout: 30_000 }).toBe(false);
    await stays(chat, HELD);
    const cards = (await api("GET", "/api/bots")).body.pendingSends[chat.threadId];
    expect(cards).toMatchObject([{ text: `${WORDS} ${chat.tag}`, state: "refused", notice: "notConfirmed", stopGen: expect.any(String) }]);
    await twoStarts(chat, HELD);
  }, 180_000);

  it("stopped while the engine has not said whether it took it: held for Send again", async () => {
    const chat = await working("stopsUnanswered"), sent = second(chat);
    await expect.poll(() => sql(STATE, `send-1029-second-${chat.tag}`).length, { timeout: 20_000 }).toBe(1);
    expect((await STOPS["the Stop button"]!(chat)).status).toBeLessThan(300);
    expect((await sent).status).toBeLessThan(300);
    await expect.poll(() => busy(chat), { timeout: 30_000 }).toBe(false);
    await sleep(3_000);
    const now = await has(chat);
    expect([now.lines.length, now.chips, now.prompts]).toEqual([1, 1, 0]);
    await twoStarts(chat, now);
  }, 180_000);

  it("the disk is full as the Stop settles: the Stop says so, nothing is sent, and the offer appears once there is room", async () => {
    const chat = await working("stops");
    expect((await second(chat)).body).toMatchObject({ steered: true });
    await armDiskFull(fixture.info.dataDir, SETTLED, `stop-${chat.tag}`, "each");
    const stop = await STOPS["the Stop button"]!(chat);
    expect(stop.status, JSON.stringify(stop.body)).toBeGreaterThanOrEqual(500);
    await sleep(3_000);
    expect(await has(chat)).toEqual(ENDED);
    await freeDisk(fixture.info.dataDir);
    await expect.poll(() => sql<{ state: string }>(STATE, `send-1029-second-${chat.tag}`)[0]?.state, { timeout: 45_000 }).toBe("cancelled");
    await stays(chat, HELD);
    await twoStarts(chat, HELD);
  }, 240_000);

  /** The continuation's way to the engine, by what is stored last before the kill. */
  const CLAIMED = "SET status='dispatched', dispatched=1, notice=NULL, updated_at", BOUND = "INSERT INTO send_attempt_bindings VALUES";
  const diesAt = async (pattern: string, chat: Chat, before: () => void) => {
    armLockAfterCommit(fixture.info.dataDir, pattern, -1, `dies-${chat.tag}`); await sleep(100);
    const gone = new Promise(resolve => fixture.child.once("exit", resolve));
    before(); await gone;
    expect(lockAfterCommitLog(fixture.info.dataDir)).toContain(`killed dies-${chat.tag}`);
    rmSync(at("lock-after-commit.json"), { force: true }); // or the next start dies at the same statement
    await restart();
  };
  it.each([["put back in line", PUT_BACK], ["taken from the line", CLAIMED], ["bound to its own turn", BOUND]] as const)("killed as it was %s: no engine had it, so it runs once", async (_name, pattern) => {
    const chat = await working("refusesLate");
    expect((await second(chat)).body).toMatchObject({ steered: true });
    if (pattern !== PUT_BACK) await queued(chat);
    await diesAt(pattern, chat, () => { if (pattern !== PUT_BACK) openGate(chat); });
    await expect.poll(() => has(chat), { timeout: 60_000, interval: 300 }).toEqual(ONCE);
    await twoStarts(chat, ONCE);
  }, 240_000);

  it("killed once its own turn was with the engine: not sent a second time", async () => {
    const chat = await working("refusesLate");
    expect((await second(chat)).body).toMatchObject({ steered: true });
    await queued(chat);
    openGate(chat);
    await expect.poll(() => prompts(chat.engine, `${WORDS} ${chat.tag}`), { timeout: 60_000, interval: 5 }).toBe(1);
    await kill(); await restart();
    await sleep(5_000);
    const now = await has(chat);
    expect([now.lines.length, now.prompts]).toEqual([1, 1]);
    await twoStarts(chat, now);
  }, 240_000);

  it("killed while the turn that took it still runs: shown once, never sent", async () => {
    const chat = await working("fails");
    expect((await second(chat)).body).toMatchObject({ steered: true });
    await kill(); await restart();
    await stays(chat, SHOWN);
    await twoStarts(chat, SHOWN);
  }, 180_000);

  it("killed after the answer was stored, before its end was: nothing is shown or sent", async () => {
    const chat = await working("finishes");
    expect((await second(chat)).body).toMatchObject({ steered: true });
    await armDiskFull(fixture.info.dataDir, SETTLED, `answered-${chat.tag}`, "each");
    openGate(chat);
    await expect.poll(() => diskFullLog(fixture.info.dataDir), { timeout: 30_000 }).toContain(`full answered-${chat.tag}`);
    await kill(); await freeDisk(fixture.info.dataDir); await restart();
    await stays(chat, ENDED);
    await twoStarts(chat, ENDED);
  }, 180_000);

  it.each(["the Stop button", "Stop on the message itself"])("Stop before the queued continuation is claimed holds that continuation via %s", async way => {
    const chat = await working("refusesLate");
    expect((await second(chat)).body).toMatchObject({ steered: true });
    await queued(chat);
    expect((await STOPS[way]!(chat)).status).toBeLessThan(300);
    expect(sql("SELECT status, stopped FROM owner_sends WHERE send_id=?", `send-1029-second-${chat.tag}`)).toEqual([{ status: "refused", stopped: 1 }]);
    openGate(chat);
    await expect.poll(() => busy(chat), { timeout: 30_000 }).toBe(false);
    expect(await has(chat)).toEqual(HELD);
    await twoStarts(chat, HELD);
  }, 180_000);

  it("killed at the Stop receipt: the same commit held its second message", async () => {
    const chat = await working("stops");
    expect((await second(chat)).body).toMatchObject({ steered: true });
    await diesAt("UPDATE send_attempts SET phase='terminal'", chat, () => { void STOPS["the Stop button"]!(chat).catch(() => undefined); });
    expect(sql("SELECT terminal_outcome FROM send_attempts WHERE send_id=?", `send-1029-first-${chat.tag}`)).toEqual([{ terminal_outcome: "stopped" }]);
    expect(await has(chat)).toEqual(HELD);
    await twoStarts(chat, HELD);
  }, 180_000);

  it("killed before the owner's Stop could end it: a chip with the words, which only the owner sends", async () => {
    const chat = await working("stops");
    expect((await second(chat)).body).toMatchObject({ steered: true });
    await armDiskFull(fixture.info.dataDir, SETTLED, `held-${chat.tag}`, "each");
    expect((await STOPS["the Stop button"]!(chat)).status).toBeGreaterThanOrEqual(500);
    await kill(); await freeDisk(fixture.info.dataDir); await restart();
    await stays(chat, HELD);
    await twoStarts(chat, HELD);
    const chip = (await api("GET", "/api/bots?view=sidebar")).body.pendingSends[chat.threadId][0];
    expect([chip.text, chip.state, chip.notice]).toEqual([`${WORDS} ${chat.tag}`, "refused", "notConfirmed"]);
    const press = { text: chip.text, sendId: chip.sendId, threadId: chat.threadId, resend: true, stopGen: chip.stopGen, actionId: `again-${chat.tag}` };
    const pressed = await Promise.all([api("POST", `/api/bots/${chat.id}/messages`, press), api("POST", `/api/bots/${chat.id}/messages`, press)]);
    expect(pressed.map(one => one.status < 300)).toEqual([true, true]);
    await expect.poll(() => prompts("stops", chip.text), { timeout: 30_000 }).toBe(1);
    await sleep(3_000);
    expect(prompts("stops", chip.text)).toBe(1);
  }, 240_000);
});
