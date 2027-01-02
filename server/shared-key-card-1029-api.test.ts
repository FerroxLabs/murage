// secret-scan: fixture (fake paths, policy test rows)
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A No limits bot goes on after its owner answers a key card. It goes on as the owner only while every turn that asked for that card was
// one the owner typed; work that came from somebody else, or that another turn passed on, keeps being asked about unread PowerShell and deletes.
// Real server and routes: the owner's message, POST /api/webhooks deliveries, /api/internal/ask-bot, /api/internal/request-credential and
// the card's dismiss route. Only the engine is a fake: it asks about one command, and nothing asked about runs.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { raiseLevel } from "./testing/raise-level.ts";

const HOLD = "__fixture_hold_authority__";
const DECLINED = "Murage credential update: the user declined";
const POWERSHELL = { tool: "PowerShell", command: "& $cmd" }, DELETE = { tool: "Bash", command: "rm -rf /srv/reports/old" };
const WIPE = { tool: "Bash", command: "rm -rf /" }, ORDINARY = { tool: "Bash", command: "ls" };
type Step = typeof POWERSHELL;
type Chat = { id: string; threadId: string };
type Turn = { pid: number; mcpConfig?: { mcpServers?: Record<string, { env?: Record<string, string> }> } };

let fixture: VerificationServer, desktop: Record<string, string>, model: string, made = 0;
const data = (...names: string[]) => join(fixture.info.dataDir, ...names);
const api = async (method: string, path: string, body?: unknown, headers = desktop) => {
  const res = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) as any };
};
const ok = async (method: string, path: string, body?: unknown) => {
  const answer = await api(method, path, body);
  if (answer.status >= 300) throw new Error(`setup: ${method} ${path} answered ${answer.status} ${JSON.stringify(answer.body)}`);
  return answer.body;
};
const signIn = async () => { desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret", undefined, {})).body.secret }; };

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { dumpLog: true, instrumentationSource: `
    const fs = await import('node:fs'); const path = await import('node:path'); const { registerHooks } = await import('node:module');
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN = '1';
    process.env.FAKE_CLAUDE_PERM_TOOL_FILE = path.join(process.env.MURAGE_DATA_DIR, 'step', 'tool');
    process.env.FAKE_CLAUDE_PERM_INPUT_FILE = path.join(process.env.MURAGE_DATA_DIR, 'step', 'input.json');
    registerHooks({ load(url, context, next) {
      const edit = (from, to) => {
        const source = fs.readFileSync(new URL(url), 'utf8');
        if (!source.includes(from)) throw new Error('fixture anchor changed: ' + from);
        return { format: 'module-typescript', shortCircuit: true, source: source.replace(from, () => to) };
      };
      // the model's step after the answered card: it asks about one command
      if (url.endsWith('/server/index.ts')) return edit('or briefly explain the limitation. Do not ask them to paste it into chat.\`', 'or briefly explain the limitation. Do not ask them to paste it into chat.\\\\n__fixture_permission_tool__\`');
      // an engine without tools, for as long as the test says so
      if (url.endsWith('/server/engine-capabilities.ts')) return edit('return capabilitiesHaveTools(capabilities);', 'return !process.getBuiltinModule("node:fs").existsSync(process.env.MURAGE_DATA_DIR + "/no-tools") && capabilitiesHaveTools(capabilities);');
      if (url.endsWith('/server/webhooks.ts')) return edit('kind: "webhook-event" }),', 'kind: "webhook-event" }), "${HOLD}",');
      return next(url, context);
    } });
  ` });
  mkdirSync(data("step"), { recursive: true });
  await signIn();
  await ok("POST", "/api/memory/action", { action: "configure", mode: "off" });
  model = (await ok("GET", "/api/instances")).instances.find((row: any) => row.instanceId === "verification").models.options[0].id;
}, 120_000);
afterAll(async () => { await fixture?.close(); });

const LEVELS = {
  "No limits": { noLimits: true, acknowledgeNoLimits: true, approvePeerComms: true },
  "Full access": { autoApprove: true, fullAccess: true, acknowledgeFullAccess: true, acknowledgeLocalAuto: true, approvePeerComms: true },
};
const newBot = async (level: keyof typeof LEVELS = "No limits"): Promise<Chat> => {
  const { bot } = await ok("POST", "/api/bots", { name: `Bot ${++made}`, modelSelection: { instanceId: "verification", model } });
  await ok("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, autoReview: "off" });
  const raised = await raiseLevel(api, bot.id, LEVELS[level]);
  if (raised.status !== 200) throw new Error(`setup: raising answered ${raised.status} ${JSON.stringify(raised.body)}`);
  return bot;
};
const turnFor = async (tag: string, also = ""): Promise<Turn> => {
  let line: string | undefined;
  await expect.poll(() => {
    try { line = readFileSync(fixture.fixtureDumpLogPath, "utf8").split("\n").slice(0, -1).findLast(row => row.includes(tag) && row.includes(also)); } catch { /* not yet */ }
    return Boolean(line);
  }, { timeout: 40_000, message: `setup: no turn for ${tag}` }).toBe(true);
  return withTurnSecrets(JSON.parse(line!) as Turn);
};
const env = (turn: Turn) => Object.values(turn.mcpConfig?.mcpServers ?? {}).map(server => server.env).find(row => row?.MURAGE_COMMS_TOKEN)!;
const idle = (bot: Chat) => expect.poll(async () => (await ok("GET", "/api/bots")).bots.find((row: any) => row.id === bot.id)?.busy === true, { timeout: 20_000 }).toBe(false);
const finish = async (turn: Turn, bot: Chat) => { writeFileSync(join(fixture.fixtureFinishGateDir, String(turn.pid)), "finish"); await idle(bot); };

const ownerTurn = async (bot: Chat) => {
  const tag = `OWNER_${++made}_`;
  await ok("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `${HOLD} ${tag}` });
  return turnFor(tag);
};
const webhookTurn = async (bot: Chat) => {
  const tag = `HOOK_${++made}_`, hook = await ok("POST", "/api/webhooks", { name: tag, prompt: `${tag} ${HOLD}`, botId: bot.id });
  const sent = await fetch(hook.credential.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ status: "failed" }) });
  if (sent.status !== 202) throw new Error(`setup: the webhook answered ${sent.status}`);
  const { runId } = await sent.json() as { runId?: string };
  expect(runId).toBeTruthy();
  return { turn: await turnFor(tag), runId };
};
/** The turn of another bot asks this one, in this one's own chat with the owner. */
const askedBy = async (turn: Turn, from: Chat, bot: Chat) => {
  const tag = `PEER_${++made}_`, own = env(turn);
  void api("POST", "/api/internal/ask-bot", { fromBotId: from.id, fromThreadId: own.MURAGE_THREAD_ID, toBotId: bot.id, message: `${HOLD} ${tag}`, depth: 0 }, { authorization: `Bearer ${own.MURAGE_COMMS_TOKEN}` }).catch(() => {});
  const asked = await turnFor(tag);
  if (env(asked).MURAGE_THREAD_ID !== bot.threadId) throw new Error("setup: not the bot's own chat");
  return asked;
};
/** The turn asks for the key and ends; `known`: it got the card that was already there. */
const keyCard = async (bot: Chat, turn: Turn, known?: string): Promise<string> => {
  const asked = await api("POST", "/api/internal/request-credential", { fromBotId: bot.id, fromThreadId: bot.threadId, credentialId: "xaiApiKey" }, { authorization: `Bearer ${env(turn).MURAGE_COMMS_TOKEN}` });
  if (asked.status !== (known ? 200 : 201) || known && asked.body.messageId !== known) throw new Error(`setup: key card answered ${asked.status} ${JSON.stringify(asked.body)}`);
  await finish(turn, bot);
  return asked.body.messageId;
};
const shareCard = async (bot: Chat, other: Chat, card: string, outside: boolean) => {
  const { turn, runId } = outside ? await webhookTurn(other) : { turn: await ownerTurn(other), runId: undefined };
  try {
    await keyCard(bot, await askedBy(turn, other, bot), card);
  } finally {
    await finish(turn, other);
  }
  // A webhook holds a scheduler slot until its detached turn settles.
  if (runId) await expect.poll(async () => {
    const { runs } = await ok("GET", "/api/routines");
    return runs.find((run: { id: string; status: string }) => run.id === runId)?.status;
  }, { timeout: 20_000 }).toBe("completed");
};
const step = (next: Step) => { writeFileSync(data("step", "tool"), next.tool); writeFileSync(data("step", "input.json"), JSON.stringify({ command: next.command })); };
const decline = (bot: Chat, card: string) => ok("POST", `/api/bots/${bot.id}/secret-cards/${card}/dismiss`, { threadId: bot.threadId });
/** Whether the turn after the answer asked the owner about its step. */
const outcome = async (bot: Chat): Promise<string> => {
  let row: any;
  await expect.poll(async () => {
    row = (await ok("GET", "/api/decisions?limit=500")).decisions.find((item: any) => item.botId === bot.id && ["card-shown", "auto-approved"].includes(item.decision));
    return Boolean(row);
  }, { timeout: 30_000, message: "setup: no decision" }).toBe(true);
  await turnFor(DECLINED, bot.threadId);
  await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
  await idle(bot);
  return row.decision === "auto-approved" ? "ran" : "asked";
};
const after = async (bot: Chat, card: string, next: Step) => { step(next); await decline(bot, card); return outcome(bot); };

describe.skipIf(process.platform !== "linux")("the turn after the owner answers a key card at No limits", () => {
  it.each([["unread PowerShell", POWERSHELL, "ran"], ["a delete", DELETE, "ran"], ["a wipe", WIPE, "asked"]] as const)("the owner alone, %s: goes on as the owner did", async (_what, next, expected) => {
    const bot = await newBot();
    expect(await after(bot, await keyCard(bot, await ownerTurn(bot)), next)).toBe(expected);
  }, 120_000);

  it("the owner asks for the same key twice: nothing is asked", async () => {
    const bot = await newBot(), card = await keyCard(bot, await ownerTurn(bot));
    await keyCard(bot, await ownerTurn(bot), card);
    expect(await after(bot, card, POWERSHELL)).toBe("ran");
  }, 120_000);

  it.each([["an outside event", "unread PowerShell", POWERSHELL], ["an outside event", "a delete", DELETE], ["an outside event", "a wipe", WIPE],
    ["another bot's turn", "unread PowerShell", POWERSHELL], ["another bot's turn", "a delete", DELETE]] as const)("the owner's open card, asked for again through a teammate by %s, %s: asked", async (whose, _what, next) => {
    const bot = await newBot(), other = await newBot(), card = await keyCard(bot, await ownerTurn(bot));
    await shareCard(bot, other, card, whose === "an outside event");
    expect(await after(bot, card, next)).toBe("asked");
  }, 150_000);

  it("shared with an outside event, then asked for by the owner once more: still asked", async () => {
    const bot = await newBot(), other = await newBot(), card = await keyCard(bot, await ownerTurn(bot));
    await shareCard(bot, other, card, true);
    await keyCard(bot, await ownerTurn(bot), card);
    expect(await after(bot, card, POWERSHELL)).toBe("asked");
  }, 150_000);

  /** The owner's answer waits for an engine with tools; Murage stops, `saved` edits what is on disk, and Murage starts again with one. */
  const heldThenRestarted = async (level: keyof typeof LEVELS, next: Step, saved: (db: DatabaseSync, card: string) => void) => {
    const bot = await newBot(level), card = await keyCard(bot, await ownerTurn(bot));
    writeFileSync(data("no-tools"), "");
    try {
      step(next);
      await decline(bot, card);
      await expect.poll(async () => JSON.stringify((await ok("GET", `/api/threads/${bot.threadId}/messages?limit=100`)).messages).includes('"held":{"count":1'), { timeout: 20_000, message: "setup: nothing held" }).toBe(true);
      process.kill(fixture.info.pid, "SIGKILL");
      await expect.poll(() => { try { process.kill(fixture.info.pid, 0); return true; } catch { return false; } }, { timeout: 10_000 }).toBe(false);
      const db = new DatabaseSync(data("messages.db"));
      try { saved(db, card); } finally { db.close(); }
    } finally { rmSync(data("no-tools"), { force: true }); }
    await fixture.restart();
    await signIn();
    return outcome(bot);
  };
  /** The held turn as Murage 1.0.28 and earlier saved it: a bare true. */
  const asBefore = () => {
    const file = ["bots.json", "store.json"].map(name => data(name)).find(name => existsSync(name) && readFileSync(name, "utf8").includes('"ownerRaisedCard"'));
    if (!file) throw new Error("setup: the held turn was not found on disk");
    const saved = JSON.parse(readFileSync(file, "utf8"), (key, value) => key === "ownerRaisedCard" ? true : value);
    writeFileSync(file, JSON.stringify(saved));
  };
  it.each([["Full access", "an ordinary command", ORDINARY, "ran"], ["No limits", "an ordinary command", ORDINARY, "ran"],
    ["No limits", "unread PowerShell", POWERSHELL, "asked"], ["No limits", "a delete", DELETE, "asked"]] as const)("a held turn an earlier version saved, at %s, %s: goes on as it did there", async (level, _what, next, expected) => {
    expect(await heldThenRestarted(level, next, asBefore)).toBe(expected);
  }, 150_000);
  it("a held turn of the owner's alone, saved by this version: nothing is asked", async () => {
    expect(await heldThenRestarted("No limits", POWERSHELL, () => {})).toBe("ran");
  }, 150_000);
  it("a held turn saved with the owner's proof, whose card an outside event shares: asked", async () => {
    expect(await heldThenRestarted("No limits", POWERSHELL, (db, card) => {
      const changed = db.prepare("UPDATE messages SET json=json_set(json,'$.continueAt',json(?)) WHERE id=?").run(JSON.stringify({ permissionMode: "unlimited", triggerSource: "event", outside: true }), card).changes;
      if (changed !== 1) throw new Error("setup: no card on disk");
    })).toBe("asked");
  }, 150_000);
});
