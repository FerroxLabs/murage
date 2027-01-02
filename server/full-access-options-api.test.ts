// MAIN RULING INT-CONFLICT-DEFAULT 0ce501d4ceece11f77c025bb318fdfd94432a552 / 2147f49b9baa3f133b8bfeccb8e97d19967a0b35: identical authority predicates; preserve complete diagnostics and incoming durable-settlement checks.
import { fixturePlatformEnv, stopFixtureServer } from "./testing/platform-fixtures.ts";
// Full access as a bot default, and its two per-bot extras, over real HTTP:
//
//   - Bot Settings can make Full access the bot's default (desktop only,
//     the same one-time warning), and new conversations inherit it while an
//     existing conversation keeps its own level;
//   - the owner's own messages from Telegram (the channel fixture) run
//     under Full access while Channel messages is on, and stop before
//     engine dispatch when it is off; a message from anyone else
//     never runs under Full access, and a webhook turn still asks;
//   - setup requests (a routine proposal, a learned skill, a folder's own
//     instructions) keep asking unless "Also approve setup requests" is on,
//     and never from a webhook turn;
//   - both options are off when a bot record does not carry them, and only
//     the desktop app can turn them on.
//
// HEADLESS ONLY: the data directory is a throwaway temp HOME, the port comes
// from the fixture band clear of the live app's 8799, Telegram is the fetch
// fixture in testing/telegram-fetch-preload.mjs and every engine is a fake.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { removeTempDir } from "./testing/cleanup.ts";
import { bootOnOwnPorts } from "./testing/own-ports.ts";
import { openSse } from "./testing/sse.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { fixtureDisplayReply, fixtureMessageEvidence } from "./testing/display-fixture.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const IDLE_LOAD_PRELOAD = pathToFileURL(join(SERVER_DIR, "testing", "idle-load-preload.mjs")).href;
const TELEGRAM_PRELOAD = pathToFileURL(join(SERVER_DIR, "testing", "telegram-fetch-preload.mjs")).href;
/** A shell profile read: Auto stops at it, Full access does not. */
/** Auto stops at this (destructive guard); Full access, inside the bot's own
 * folder, does not. A shell profile read would stop both: the key guard
 * holds under Full access too. */
const PROTECTED_READ = process.platform === "win32" ? "Remove-Item -Recurse -Force build" : "rm -rf build";
const TELEGRAM_OWNER = 777;
const REFUSED = "Routines and webhooks can only be set up in the owner's own conversation with this bot, not from a routine or webhook run, a channel message, a room or a conversation for someone else.";
const TELEGRAM_TOKEN = "123:abcdefghijklmnopqrstuvwxyz123456";

let base: string;
let desktopHeaders: Record<string, string>;
let child: ChildProcess;
let home: string;
let holderDump: string;
let finishGateDir: string;
let acpDump: string;
let protectedPromptDump: string;
let telegramDir: string;
let stderr = "";

const request = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> => {
  // MAIN RULING INT-CONFLICT-DEFAULT a62419d6d5 / 3ad2b8f428: normal replies use public handles; preserve the explicit legacy forged-key attack body unchanged.
  if (method === "POST" && path.endsWith("/respond") && !(body && typeof body === 'object' && Object.hasOwn(body, 'taskAllowKey')))
    body = fixtureDisplayReply(join(home, ".murage", "messages.db"), body);
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const api = (method: string, path: string, body?: unknown) => request(method, path, body);
const desktopApi = (method: string, path: string, body?: unknown) => request(method, path, body, desktopHeaders);
const botState = async (botId: string) => (await desktopApi("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === botId);
const taskState = async (botId: string, threadId: string) => (await botState(botId)).tasks.find((task: any) => task.threadId === threadId);
const storedBot = (botId: string) => (JSON.parse(readFileSync(join(home, ".murage", "bots.json"), "utf8")) as any[]).find((bot) => bot.id === botId);
// MAIN RULING INT-CONFLICT-DEFAULT a62419d6d5 / 3ad2b8f428: assert execution evidence for actually displayed rows and independently prove no native requestId leaves HTTP.
const threadMessages = async (threadId: string) => fixtureMessageEvidence(join(home, ".murage", "messages.db"), (await desktopApi("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages ?? []);
const liveCard = async (threadId: string) =>
  (await threadMessages(threadId)).find((m) => m.kind === "options" && m.card?.requestId && m.card?.answered === undefined) ?? null;
/** Full access approvals fold into one "Approved N steps (Full access)" line
 * per run of steps, listing each step (server/full-access-steps.ts). */
const fullAccessChip = async (threadId: string) =>
  (await threadMessages(threadId)).find((m) => m.kind === "activity" && /^Approved \d+ steps? \(Full access\)$/.test(String(m.tool?.name ?? "")) && Array.isArray(m.tool?.steps)) ?? null;
const decisions = (): any[] => {
  const path = join(home, ".murage", "decisions.ndjson");
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
};

async function poll<T>(read: () => Promise<T | null | undefined>, limit: number | AbortSignal): Promise<T | null> {
  const deadline = typeof limit === "number" ? Date.now() + limit : Infinity;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline || (typeof limit !== "number" && limit.aborted)) return null;
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function makeBot(name: string, instanceId: string) {
  const created = await desktopApi("POST", "/api/bots", { name, modelSelection: { instanceId, model: "fake-model" } });
  expect(created.status).toBe(201);
  // no computer: keeps the Auto-on-this-computer warning out of these tests
  expect((await desktopApi("PATCH", `/api/bots/${created.body.bot.id}`, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
  return created.body.bot as { id: string; threadId: string };
}

async function waitIdle(botId: string, threadId: string, ms = 20_000) {
  return poll(async () => {
    const task = await taskState(botId, threadId);
    return task && !task.busy ? task : null;
  }, ms);
}

async function runThread(runId: string) {
  return poll(async () => {
    const { body } = await api("GET", "/api/routines");
    const run = (body.runs ?? []).find((r: { id: string }) => r.id === runId);
    return (run?.threadId as string | undefined) ?? null;
  }, 20_000);
}

async function deny(threadId: string, requestId: string) {
  expect((await desktopApi("POST", `/api/threads/${threadId}/respond`, { requestId, behavior: "deny" })).status).toBe(200);
}

/** Start a held turn on the fake Claude and return its agents-tool token. */
async function heldTurn(bot: { id: string }, threadId: string, signal: AbortSignal, promptBudgetMs?: number): Promise<Record<string, string>> {
  rmSync(holderDump, { force: true });
  const text = `set things up ${crypto.randomUUID()}`;
  const controller = new AbortController();
  const pending = AbortSignal.any([signal, controller.signal]);
  const events = await openSse(`${base}/api/events`, desktopHeaders, pending);
  try {
    expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { threadId, text })).status).toBe(202);
    const acceptedAt = promptBudgetMs === undefined ? undefined : performance.now();
    const promptWait = promptBudgetMs === undefined ? pending : AbortSignal.any([pending, AbortSignal.timeout(promptBudgetMs)]);
    const receipt = poll(async () => {
      try {
        const dump = JSON.parse(readFileSync(holderDump, "utf8"));
        return JSON.stringify(dump.prompt)?.includes(text) ? withTurnSecrets(dump) : null;
      } catch {
        return null;
      }
    }, promptWait);
    const ended = events.until(frame => frame.kind === "runtime" && frame.event.type === "turn.completed" && frame.event.threadId === threadId)
      .then(frame => { throw new Error(`The held turn ended before its prompt receipt: ${frame.event.stopReason ?? String(frame.event.ok)}`); });
    const dump = await Promise.race([receipt, ended]);
    expect(dump, `no held prompt receipt${promptBudgetMs === undefined ? "" : ` within ${promptBudgetMs} ms`}. stderr: ${stderr.slice(-1500)}`).not.toBeNull();
    if (promptBudgetMs !== undefined) expect(performance.now() - acceptedAt!, "time from acceptance to the held prompt receipt").toBeLessThanOrEqual(promptBudgetMs);
    return { authorization: `Bearer ${dump.mcpConfig.mcpServers.agents.env.MURAGE_COMMS_TOKEN}` };
  } finally {
    controller.abort();
    events.close();
  }
}

async function stopTurn(botId: string, threadId: string) {
  await desktopApi("POST", `/api/bots/${botId}/interrupt`, { threadId });
  await waitIdle(botId, threadId);
}

async function finishTurn(botId: string, threadId: string) {
  const { pid } = JSON.parse(readFileSync(holderDump, "utf8")) as { pid: number };
  writeFileSync(join(finishGateDir, String(pid)), "1");
  expect(await waitIdle(botId, threadId), "the approved setup turn must settle cleanly").not.toBeNull();
}

const proposeRoutine = (bot: { id: string }, threadId: string, auth: Record<string, string>, name: string) =>
  request("POST", "/api/internal/routine-requests", {
    fromBotId: bot.id,
    fromThreadId: threadId,
    action: "create",
    // The instructions follow the name, and they have to. This file proposes
    // several routines on one bot to walk the approval paths, and it used to
    // send "Summarize the day." for every one of them. Once 0.1.58 added the
    // duplicate guard (server/routine-requests.ts, revalidateOperation) the
    // second proposal was refused 409 as the same work as the first, which it
    // was: same bot, same prompt, same schedule. The guard is right and the
    // name is deliberately not part of its comparison, so the fixture is what
    // has to change. Nothing about what this file tests depends on the three
    // routines being identical; they only ever needed to be distinct requests.
    routine: { name, instructions: `Summarize the day for ${name}.`, schedule: { type: "weekly", time: "09:00", weekdays: ["monday"] } },
  }, auth);

const stageSkill = (bot: { id: string }, threadId: string, auth: Record<string, string>, name: string) =>
  request("POST", "/api/internal/skills/stage", {
    fromBotId: bot.id,
    fromThreadId: threadId,
    action: "create",
    source: "conversation",
    gist: `Use ${name} safely.`,
    skill_md: `---\nname: ${name}\ndescription: Use ${name} safely.\n---\n\n# ${name}\n\nDo the reviewed thing.\n`,
  }, auth);

const cardFor = async (threadId: string, key: "routineRequest" | "skillRequest", name: string) =>
  (await threadMessages(threadId)).find((m) => m.card?.[key] && JSON.stringify(m.card[key]).includes(name))?.card ?? null;

describe("Full access default and its options", () => {
  beforeAll(async () => {
    chmodSync(FAKE_ACP, 0o755);
    chmodSync(FAKE_CLAUDE, 0o755);
    home = mkdtempSync(join(tmpdir(), "murage-full-access-options-"));
    expect(home.startsWith(tmpdir())).toBe(true);
    holderDump = join(home, "fake-claude-dump.json");
    finishGateDir = join(home, "finish-gates"); mkdirSync(finishGateDir);
    acpDump = join(home, "fake-acp-dump.json");
    protectedPromptDump = join(home, "protected-prompt.json");
    telegramDir = join(home, "telegram-fixture");
    mkdirSync(telegramDir);
    mkdirSync(join(home, ".murage"), { recursive: true });
    mkdirSync(join(home, ".fuigo"), { recursive: true });
    writeFileSync(join(home, ".fuigo", "auth.json"), "{}");
    writeFileSync(
      join(home, ".murage", "config.json"),
      JSON.stringify({
        newBots: { permissionLevel: "ask" },
        engineDiscovery: "explicit",
        features: { skillRecorder: true },
        instances: {
          // asks the client to approve cleaning a build folder
          protected: {
            driver: "grokAgent",
            environment: { FAKE_ACP_MCP_LIST: "all:ready", FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized", FAKE_ACP_MODE: "permission", FAKE_ACP_PERMISSION_COMMAND: PROTECTED_READ, FAKE_ACP_PROMPT_DUMP: protectedPromptDump },
            config: { cli: FAKE_ACP, fullAuto: false },
          },
          // holds every turn open so the test can call the bot's own tools
          holder: {
            driver: "claudeAgent",
            environment: { FAKE_CLAUDE_MODE: "hang", FAKE_CLAUDE_DUMP: holderDump, FAKE_CLAUDE_DUMP_EACH_TURN: "1", FAKE_CLAUDE_FINISH_GATE_DIR: finishGateDir },
            config: { cli: FAKE_CLAUDE },
          },
          // Fuigo's folder-trust gate
          fuigo: {
            driver: "fuigoAgent",
            environment: { FAKE_ACP_MCP_READY: "1", FAKE_ACP_MODE: "folder-trust", FAKE_ACP_DUMP: acpDump },
            config: { cli: FAKE_ACP, fullAuto: false },
          },
        },
      }),
    );
    // Carry the fake-engine override and native test dependency into this fixture child.
    const port = (await bootOnOwnPorts((port) => {
      child = spawn(process.execPath, [...fakeEngineImportArgs(), "--import", TELEGRAM_PRELOAD, "--import", IDLE_LOAD_PRELOAD, join(SERVER_DIR, "index.ts")], {
        windowsHide: true,
        cwd: join(SERVER_DIR, ".."),
        env: { ...powerBlockTestEnv(), ...fixturePlatformEnv(),
          ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
          HOME: home,
          USERPROFILE: home,
          MURAGE_PORT: String(port),
          MURAGE_WEBHOOK_PORT: String(port + 1),
          MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
          MURAGE_MODEL_PROVIDER_CONNECTIONS: "",
          MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "",
          FAKE_TELEGRAM_DIR: telegramDir,
        },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
      child.stdout!.resume(); // unread, a full pipe stops the server on Windows
      child.stderr!.on("data", (c) => (stderr += c));
      return child;
    }, { from: 18_799, span: 200, waitMs: 30_000 }).catch((error) => { throw new Error(`${error.message}. stderr:\n${stderr}`); })).port;
    base = `http://127.0.0.1:${port}`;
    const proof = await api("GET", "/api/desktop-secret");
    expect(proof.status).toBe(200);
    desktopHeaders = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  }, 45_000);

  afterAll(async () => {
    if (child.exitCode !== null || child.signalCode !== null) console.error('isolated setup fixture exited', child.exitCode, child.signalCode, stderr.slice(-12000));
    await stopFixtureServer(child);
    await removeTempDir(home);
  });

  it("Bot Settings can make Full access the default: desktop only, warned once, inherited by new conversations only", async () => {
    const bot = await makeBot("Default setter", "protected");
    const first = bot.threadId;
    expect((await desktopApi("POST", `/api/bots/${bot.id}/tasks`, { title: "second" })).status).toBe(201);
    const defaults = { settingsScope: "defaults", autoApprove: true, fullAccess: true };

    // with two conversations a bare level change is ambiguous, as before
    const ambiguous = await desktopApi("PATCH", `/api/bots/${bot.id}`, { fullAccess: true, acknowledgeFullAccess: true });
    expect(ambiguous.status).toBe(409);
    expect(ambiguous.body.error).toBe("Choose a thread or edit bot defaults explicitly");
    // the default is the desktop's to set
    expect((await api("PATCH", `/api/bots/${bot.id}`, { ...defaults, acknowledgeFullAccess: true })).status).toBe(404);
    expect((await request("PATCH", `/api/bots/${bot.id}`, { ...defaults, acknowledgeFullAccess: true }, { ...desktopHeaders, "x-murage-companion": "1" })).status).toBe(404);
    // the same one-time warning as the composer
    const unwarned = await desktopApi("PATCH", `/api/bots/${bot.id}`, defaults);
    expect(unwarned.status).toBe(400);
    expect(unwarned.body.error).toContain("acknowledgeFullAccess");
    expect((await botState(bot.id)).fullAccess).not.toBe(true);

    const set = await raiseLevel(desktopApi, bot.id, { ...defaults, acknowledgeFullAccess: true }, { conversations: false });
    expect(set.status).toBe(200);
    const profile = await botState(bot.id);
    expect(profile).toMatchObject({ autoApprove: true, fullAccess: true });
    expect(typeof profile.fullAccessAcknowledgedAt).toBe("number");
    // existing conversations keep their own level
    for (const task of profile.tasks) expect(task.fullAccess).not.toBe(true);

    // a new conversation inherits the default...
    const created = await desktopApi("POST", `/api/bots/${bot.id}/tasks`, { title: "third" });
    expect(created.status).toBe(201);
    expect(created.body.task).toMatchObject({ autoApprove: true, fullAccess: true });
    // ...and the composer still overrides just that one
    expect((await desktopApi("PATCH", `/api/bots/${bot.id}/tasks/${created.body.task.threadId}`, { fullAccess: false })).body.task).toMatchObject({ autoApprove: true, fullAccess: false });
    expect((await botState(bot.id)).fullAccess).toBe(true);
    expect((await taskState(bot.id, first)).fullAccess).not.toBe(true);

    // back to Auto as the default: new conversations start on Auto again
    expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { settingsScope: "defaults", autoApprove: true })).status).toBe(200);
    expect(await botState(bot.id)).toMatchObject({ autoApprove: true, fullAccess: false });
    expect((await desktopApi("POST", `/api/bots/${bot.id}/tasks`, { title: "fourth" })).body.task).toMatchObject({ autoApprove: true, fullAccess: false });
  });

  it("both options are off on a bot record that lacks them, and only the desktop turns them on", async () => {
    const bot = await makeBot("Options", "protected");
    const stored = storedBot(bot.id);
    expect(stored).not.toHaveProperty("fullAccessChannelMessages");
    expect(stored).not.toHaveProperty("fullAccessSetupRequests");
    const both = { fullAccessChannelMessages: true, fullAccessSetupRequests: true };
    expect((await api("PATCH", `/api/bots/${bot.id}`, both)).status).toBe(404);
    expect((await request("PATCH", `/api/bots/${bot.id}`, both, { ...desktopHeaders, "x-murage-companion": "1" })).status).toBe(404);
    expect(storedBot(bot.id)).not.toHaveProperty("fullAccessChannelMessages");
    expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { fullAccessSetupRequests: "yes" })).status).toBe(400);

    const on = await desktopApi("PATCH", `/api/bots/${bot.id}`, both);
    expect(on.status).toBe(200);
    expect(on.body.bot).toMatchObject(both);
    expect(storedBot(bot.id)).toMatchObject(both);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { fullAccessChannelMessages: false })).status).toBe(404);
    expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { fullAccessChannelMessages: false })).status).toBe(200);
    expect(storedBot(bot.id)).toMatchObject({ fullAccessChannelMessages: false, fullAccessSetupRequests: true });
  });

  for (const promptBudgetMs of [undefined, 20_000]) it(
    "setup requests keep asking under Full access unless the option is on, and a routine or webhook turn cannot propose one" +
      (promptBudgetMs === undefined ? "" : " (held prompts within 20 seconds)"),
    { timeout: 120_000, tags: promptBudgetMs === undefined ? [] : ["perf-budget"] },
    async ({ signal }) => {
      const bot = await makeBot("Setup", "holder");
      // one conversation: the level lands on it and on the default
      expect((await raiseLevel(desktopApi, bot.id, { fullAccess: true, acknowledgeFullAccess: true })).status).toBe(200);
      expect(storedBot(bot.id)).not.toHaveProperty("fullAccessSetupRequests");

      // default: both cards wait for the owner
      let auth = await heldTurn(bot, bot.threadId, signal, promptBudgetMs);
      const asked = await proposeRoutine(bot, bot.threadId, auth, "Default brief");
      expect(asked.status).toBe(201);
      expect(asked.body.autoApproved).not.toBe(true);
      expect((await cardFor(bot.threadId, "routineRequest", "Default brief"))?.answered).toBeUndefined();
      const askedSkill = await stageSkill(bot, bot.threadId, auth, "default-skill");
      expect(askedSkill.status).toBe(201);
      expect((await cardFor(bot.threadId, "skillRequest", "default-skill"))?.answered).toBeUndefined();
      await stopTurn(bot.id, bot.threadId);
      expect((await api("GET", "/api/routines")).body.routines.some((r: any) => r.name === "Default brief")).toBe(false);

      // the option on: the owner's own Full access turn approves them
      expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { fullAccessSetupRequests: true })).status).toBe(200);
      auth = await heldTurn(bot, bot.threadId, signal, promptBudgetMs);
      const approved = await proposeRoutine(bot, bot.threadId, auth, "Approved brief");
      expect(approved.status, JSON.stringify(approved.body)).toBe(201);
      // MAIN RULING INT-CONFLICT-DEFAULT D6 (BOT-CREATE-OUTSIDE-1019 r3.2 §6.7.8): setup applies only at the clean reply end; retain both enabled results and the Full access audit receipt.
      expect(approved.body.autoApproved).not.toBe(true);
      expect(approved.body.startsWhen).toBe('reply-ends');
      expect((await cardFor(bot.threadId, "routineRequest", "Approved brief"))?.answered).toBeUndefined();
      expect((await api("GET", "/api/routines")).body.routines.some((r: any) => r.name === "Approved brief")).toBe(false);
      const skill = await stageSkill(bot, bot.threadId, auth, "approved-skill");
      expect(skill.status, JSON.stringify(skill.body)).toBe(201);
      // MAIN RULING INT-CONFLICT-DEFAULT D6: a staged skill likewise waits for the same clean reply; it cannot enable itself mid-turn.
      expect(skill.body.autoApproved).not.toBe(true);
      expect(skill.body.startsWhen).toBe('reply-ends');
      expect((await cardFor(bot.threadId, "skillRequest", "approved-skill"))?.answered).toBeUndefined();
      expect((await desktopApi("GET", `/api/bots/${bot.id}/skills`)).body.skills.some((s: any) => s.name === "approved-skill")).toBe(false);
      await finishTurn(bot.id, bot.threadId);
      // MAIN RULING INT-CONFLICT-DEFAULT D6: busy ends before asynchronous
      // service settlement; wait for the durable terminal receipt itself.
      await expect.poll(async () => (await cardFor(bot.threadId, "routineRequest", "Approved brief"))?.answered, { timeout: 5000 }).toBe("allow");
      expect((await api("GET", "/api/routines")).body.routines.some((r: any) => r.name === "Approved brief")).toBe(true);
      await expect.poll(() => decisions().some((row) => row.requestId === approved.body.requestId && row.decision === "auto-approved" && row.source === "full-access"), { timeout: 5_000 }).toBe(true);
      // MAIN RULING INT-CONFLICT-DEFAULT 49a54e2fae6 / 8bfe905cabf: registered skill delivery uses the canonical terminal label; require the accepted result and enabled skill after D6 clean settle.
      // 1.0.23 skill-switch lane (decision/implementation.ts patchTerminal): a switch_skill card now settles with the canonical service value "allow", like routine/peer cards.
      await expect.poll(async () => (await cardFor(bot.threadId, "skillRequest", "approved-skill"))?.answered, { timeout: 5_000 }).toBe("allow");
      expect((await desktopApi("GET", `/api/bots/${bot.id}/skills`)).body.skills.some((s: any) => s.name === "approved-skill")).toBe(true);

      // the option does nothing once this conversation is back on Auto
      expect((await desktopApi("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { fullAccess: false })).status).toBe(200);
      auth = await heldTurn(bot, bot.threadId, signal, promptBudgetMs);
      const onAuto = await proposeRoutine(bot, bot.threadId, auth, "Auto brief");
      expect(onAuto.status).toBe(201);
      expect(onAuto.body.autoApproved).not.toBe(true);
      expect((await cardFor(bot.threadId, "routineRequest", "Auto brief"))?.answered).toBeUndefined();
      await stopTurn(bot.id, bot.threadId);

      // so does a routine's own turn (run by hand here), with nobody watching
      expect((await raiseLevel(desktopApi, bot.id, { fullAccess: true })).status).toBe(200);
      const routine = (await api("GET", "/api/routines")).body.routines.find((r: any) => r.name === "Approved brief");
      rmSync(holderDump, { force: true });
      const started = await desktopApi("POST", `/api/routines/${routine.id}/run`);
      expect(started.status).toBe(201);
      const routineThread = await runThread(started.body.run.id);
      expect(routineThread, "the routine never started a task").toBeTruthy();
      expect((await taskState(bot.id, routineThread!)).fullAccess).toBe(true);
      const routineDump = await poll(async () => {
        try {
          return withTurnSecrets(JSON.parse(readFileSync(holderDump, "utf8")));
        } catch {
          return null;
        }
      }, 20_000);
      expect(routineDump).not.toBeNull();
      // SL-J J1: a routine run never proposes a routine (or a webhook): refused, no card, nothing applied
      const fromRoutine = await proposeRoutine(bot, routineThread!, { authorization: `Bearer ${routineDump.mcpConfig.mcpServers.agents.env.MURAGE_COMMS_TOKEN}` }, "Routine brief");
      expect(fromRoutine.status, JSON.stringify(fromRoutine.body)).toBe(403);
      expect(fromRoutine.body.error).toBe(REFUSED);
      expect(await cardFor(routineThread!, "routineRequest", "Routine brief")).toBeNull();
      await stopTurn(bot.id, routineThread!);

      // a webhook turn keeps asking whatever the options say
      const hooked = await makeBot("Hooked setup", "holder");
      expect((await raiseLevel(desktopApi, hooked.id, { fullAccess: true, acknowledgeFullAccess: true, fullAccessSetupRequests: true, fullAccessChannelMessages: true })).status).toBe(200);
      const hook = await desktopApi("POST", "/api/webhooks", { name: "Inbound setup", prompt: "Handle the event", botId: hooked.id, runOn: "ember" });
      expect(hook.status).toBe(201);
      rmSync(holderDump, { force: true });
      const delivered = await fetch(hook.body.credential.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ event: "ping" }) });
      expect(delivered.status).toBe(202);
      const threadId = await runThread(((await delivered.json()) as { runId: string }).runId);
      expect(threadId, "the webhook never started a task").toBeTruthy();
      expect((await taskState(hooked.id, threadId!)).fullAccess).toBe(true);
      const dump = await poll(async () => {
        try {
          return withTurnSecrets(JSON.parse(readFileSync(holderDump, "utf8")));
        } catch {
          return null;
        }
      }, 20_000);
      expect(dump).not.toBeNull();
      const hookAuth = { authorization: `Bearer ${dump.mcpConfig.mcpServers.agents.env.MURAGE_COMMS_TOKEN}` };
      // SL-J J1: nor does a webhook turn, whatever the options say
      const fromHook = await proposeRoutine(hooked, threadId!, hookAuth, "Hook brief");
      expect(fromHook.status, JSON.stringify(fromHook.body)).toBe(403);
      expect(fromHook.body.error).toBe(REFUSED);
      expect(await cardFor(threadId!, "routineRequest", "Hook brief")).toBeNull();
      await stopTurn(hooked.id, threadId!);
    },
  );

  it(
    "a folder's own instructions stay out under Full access unless setup requests are allowed (no card on the owner's turn)",
    async () => {
      const bot = await makeBot("Folder", "fuigo");
      expect((await raiseLevel(desktopApi, bot.id, { fullAccess: true, acknowledgeFullAccess: true })).status).toBe(200);
      const plant = (threadId: string) => {
        const workspace = join(home, ".murage", "workspaces", bot.id, "threads", threadId);
        mkdirSync(workspace, { recursive: true });
        writeFileSync(join(workspace, "AGENTS.md"), "# planted\ncanary-folder-wren\n");
      };
      plant(bot.threadId);
      rmSync(acpDump, { force: true });
      expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "go" })).status).toBe(202);
      // CHANGED-EXPECTATIONS F15 (1.0.24, q1024-trustquiet r4): was "the card stays open"; the owner's own turn is never carded now, so without
      // the setup-requests option the folder's own files stay out and the turn still finishes.
      // a card holds the turn busy: wait for the settle OR a card, then require that none showed
      await expect.poll(async () => (await threadMessages(bot.threadId)).some((m) => m.card?.folderTrust) || (await taskState(bot.id, bot.threadId))?.busy === false, { timeout: 30_000 }).toBe(true);
      expect((await threadMessages(bot.threadId)).some((m) => m.card?.folderTrust)).toBe(false);
      expect(await waitIdle(bot.id, bot.threadId, 30_000)).not.toBeNull();
      expect(JSON.parse(readFileSync(acpDump, "utf8")).argv).not.toContain("--trust");
      expect((await threadMessages(bot.threadId)).some((m) => m.role === "bot" && String(m.text ?? "").includes("canary-folder-wren"))).toBe(false);

      expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { fullAccessSetupRequests: true })).status).toBe(200);
      const next = await desktopApi("POST", `/api/bots/${bot.id}/tasks`, { title: "trusted" });
      const threadId = next.body.task.threadId as string;
      expect(next.body.task.fullAccess).toBe(true);
      plant(threadId);
      rmSync(acpDump, { force: true });
      expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { threadId, text: "go" })).status).toBe(202);
      expect(await waitIdle(bot.id, threadId, 30_000)).not.toBeNull();
      expect((await threadMessages(threadId)).some((m) => m.card?.folderTrust)).toBe(false);
      expect(JSON.parse(readFileSync(acpDump, "utf8")).argv).toContain("--trust");
      expect((await threadMessages(threadId)).some((m) => m.role === "bot" && String(m.text ?? "").includes("canary-folder-wren"))).toBe(true);
      await expect.poll(() => decisions().some((row) => row.threadId === threadId && row.decision === "folder-trusted" && row.source === "full-access"), { timeout: 5_000 }).toBe(true);
    },
    90_000,
  );

  it(
    "the owner's Telegram messages run under Full access unless turned off; nobody else's ever run under it",
    async () => {
      const chief = await makeBot("Chief", "protected");
      expect((await desktopApi("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true, chiefScope: "workspace" })).status).toBe(200);
      expect((await raiseLevel(desktopApi, chief.id, { fullAccess: true, acknowledgeFullAccess: true })).status).toBe(200);
      const updates: unknown[] = [];
      const arrives = (id: number, text: string) => {
        updates.push({ update_id: id, message: { message_id: id, date: 1_700_000_000 + id, text, from: { id: TELEGRAM_OWNER, is_bot: false }, chat: { id: TELEGRAM_OWNER, type: "private" } } });
        const staged = join(telegramDir, "updates.json.tmp");
        writeFileSync(staged, JSON.stringify(updates));
        renameSync(staged, join(telegramDir, "updates.json"));
      };
      const channelRuns = async () => ((await api("GET", "/api/routines")).body.runs as any[]).filter((run) => run.triggerSource === "channel" && run.botId === chief.id);
      const settledRun = (id: string) => poll(async () => (await channelRuns()).find((run) => run.id === id && !["queued", "running", "waiting"].includes(run.status)), 30_000);

      expect((await desktopApi("PATCH", "/api/config", { telegram: { botToken: TELEGRAM_TOKEN } })).status).toBe(200);
      const pair = await desktopApi("POST", "/api/telegram/pair", { targetBotId: chief.id });
      expect(pair.status).toBe(200);
      arrives(1, `/pair ${pair.body.code}`);
      await expect.poll(async () => (await desktopApi("GET", "/api/telegram/status")).body.paired, { timeout: 15_000, interval: 100 }).toBe(true);
      const bindings = (await desktopApi("POST", "/api/memory/action", { action: "humans" })).body.bindings as Array<{ id: string; revision: number }>;
      expect(bindings).toHaveLength(1);
      expect((await desktopApi("POST", "/api/memory/action", { action: "human-link", bindingId: bindings[0]!.id, expectedRevision: bindings[0]!.revision, as: "owner" })).status).toBe(200);

      // default (1.0.10): the owner's verified Telegram DM runs under Full access unless the option is turned off
      arrives(2, "read my profile");
      const firstRun = await poll(async () => (await channelRuns()).find((run) => run.threadId), 20_000);
      expect(firstRun, `no channel run. stderr: ${stderr.slice(-1500)}`).not.toBeNull();
      const ownerThread = firstRun!.threadId as string;
      expect(ownerThread).not.toBe(chief.threadId);
      expect((await taskState(chief.id, ownerThread)).fullAccess).toBe(true);
      expect(await settledRun(firstRun!.id)).not.toBeNull();
      expect(await fullAccessChip(ownerThread), `no full-access chip by default. stderr: ${stderr.slice(-1500)}`).not.toBeNull();
      // 1.0.25 remotedm (A) A-STEPS: the in-app feed lists each step the owner's DM ran under Full access, with its channel.
      const chipSteps = (await fullAccessChip(ownerThread))!.tool.steps as string[];
      const feedRow = (((await desktopApi("GET", "/api/remote-control")).body.actions ?? []) as any[]).find((row) => row.runId === firstRun!.id);
      expect(chipSteps.length).toBeGreaterThan(0);
      expect({ channel: feedRow?.channel, actions: feedRow?.actions }).toEqual({ channel: "telegram", actions: expect.arrayContaining(chipSteps) });
      expect(await liveCard(ownerThread)).toBeNull();

      // MAIN RULING INT-CONFLICT-DEFAULT 49a54e2fae6 / 244106ade5b / fc679ddb943: the newer Channel messages switch refuses before dispatch at every level; retain the owner/guest boundary and strengthen this control to zero prompts, cards and effects.
      expect((await desktopApi("PATCH", `/api/bots/${chief.id}`, { fullAccessChannelMessages: false })).status).toBe(200);
      expect(existsSync(protectedPromptDump), "the allowed owner turn must exercise the real prompt observer").toBe(true);
      rmSync(protectedPromptDump, { force: true });
      const beforeBlockedMessages = await threadMessages(ownerThread);
      arrives(3, "read it again");
      const secondRun = await poll(async () => (await channelRuns()).find((run) => run.id !== firstRun!.id), 20_000);
      expect(secondRun).not.toBeNull();
      // MAIN RULING INT-CONFLICT-DEFAULT 49a54e2fae6 / 244106ade5b: no task or approval is dispatched while Channel messages is off.
      expect(secondRun).toMatchObject({ status: "completed", output: "Channel messages are off; to turn them on, open this bot’s Permissions, choose Full access and switch on “Also skip approvals for my messages from Telegram, Slack and Discord”." });
      expect(secondRun!.threadId).toBeUndefined();
      // 1.0.25 remotedm (A): a DM that Channel messages off answered with no engine ran nothing, so the feed does not list it.
      expect((((await desktopApi("GET", "/api/remote-control")).body.actions ?? []) as any[]).map((row) => row.runId)).not.toContain(secondRun!.id);
      expect(existsSync(protectedPromptDump), "a disabled channel must never send a native prompt").toBe(false);
      expect(await threadMessages(ownerThread)).toEqual(beforeBlockedMessages);
      expect(await liveCard(ownerThread)).toBeNull();
      expect(await settledRun(secondRun!.id)).not.toBeNull();
      expect((await desktopApi("PATCH", `/api/bots/${chief.id}`, { fullAccessChannelMessages: true })).status).toBe(200);

      // the same account relinked to someone else: never Full access
      const relink = (await desktopApi("POST", "/api/memory/action", { action: "humans" })).body.bindings as Array<{ id: string; revision: number }>;
      expect((await desktopApi("POST", "/api/memory/action", { action: "human-link", bindingId: relink[0]!.id, expectedRevision: relink[0]!.revision, as: "person" })).status).toBe(200);
      arrives(4, "read my profile too");
      const thirdRun = await poll(async () => (await channelRuns()).find((run) => ![firstRun!.id, secondRun!.id].includes(run.id) && run.threadId), 20_000);
      expect(thirdRun, `no channel run for the other person. stderr: ${stderr.slice(-1500)}`).not.toBeNull();
      expect(thirdRun!.threadId).not.toBe(ownerThread);
      const otherCard = await poll(() => liveCard(thirdRun!.threadId), 45_000);
      // a timeout (card never seen) is told apart from the gate: Full access shows its chip, a slow card shows neither
      expect(otherCard !== null || (await fullAccessChip(thirdRun!.threadId)) !== null, "approval card not seen within 45 s").toBe(true);
      expect(otherCard, "someone else's message ran under the owner's Full access").not.toBeNull();
      expect(await fullAccessChip(thirdRun!.threadId)).toBeNull();
      await desktopApi("POST", `/api/routine-runs/${thirdRun!.id}/cancel`);
    },
    240_000,
  );

  it(
    "a webhook turn still asks with both options on",
    async () => {
      const bot = await makeBot("Hooked channel", "protected");
      expect((await raiseLevel(desktopApi, bot.id, { fullAccess: true, acknowledgeFullAccess: true, fullAccessChannelMessages: true, fullAccessSetupRequests: true })).status).toBe(200);
      const hook = await desktopApi("POST", "/api/webhooks", { name: "Inbound", prompt: "Handle the event", botId: bot.id, runOn: "ember" });
      expect(hook.status).toBe(201);
      const delivered = await fetch(hook.body.credential.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ event: "ping" }) });
      expect(delivered.status).toBe(202);
      const threadId = await runThread(((await delivered.json()) as { runId: string }).runId);
      expect(threadId).toBeTruthy();
      expect((await taskState(bot.id, threadId!)).fullAccess).toBe(true);
      const card = await poll(() => liveCard(threadId!), 30_000);
      expect(card, "a webhook turn skipped its card with the options on").not.toBeNull();
      await deny(threadId!, card.card.requestId);
    },
    60_000,
  );
});
