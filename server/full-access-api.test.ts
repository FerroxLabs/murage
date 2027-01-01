import { fixturePlatformEnv, stopFixtureServer } from "./testing/platform-fixtures.ts";
// Full access, end to end: the approval level above Auto.
//
// The unit tests in full-access.test.ts pin the RULES; these pin the WIRING
// over real HTTP with the fake ACP agent asking for permission mid-turn:
//
//   - only the desktop app can switch Full access on, and only after its
//     one-time warning for that bot;
//   - ordinary local work on a proven owner turn runs at Full access;
//   - at Auto the stop line still names a delete outside the work folder,
//     and "Allow for this task" covers only that place in the same task;
//   - a webhook still asks, and an owner routine uses its agreed ceiling.
//   (No limits on the owner's own turn: nolimits-owner-turn-1025.test.ts.)
//
// HEADLESS ONLY: the data directory is a throwaway temp HOME and the port is
// probed from the fixture band, clear of the live app's 8799.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeTestHome, removeTempDir } from "./testing/cleanup.ts";
import { assertSafeToWipe } from "./testing/safe-wipe.mjs";
import { bootOnOwnPorts } from "./testing/own-ports.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";
import { fixtureDisplayReply, fixtureMessageEvidence } from "./testing/display-fixture.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
// The server is a child process, so its load probe is answered from a preload: see the file for why.
const IDLE_LOAD_PRELOAD = pathToFileURL(join(SERVER_DIR, "testing", "idle-load-preload.mjs")).href;
const FAKE_CLI = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
// Grok waits for this real protocol notification before its first prompt.
// The permission fixture must acknowledge readiness rather than spend the
// production handshake deadline waiting for a notification it never emits.
// Bound mounts also require the per-server list, as the real Grok CLI provides.
const GROK_MCP_READY = { FAKE_ACP_MCP_LIST: "all:ready", FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized", FAKE_ACP_PERMISSION_SESSION: "1" };
const windows = process.platform === "win32";
/** A shell profile (an Auto "sensitive" stop) and a personal folder. */
const PROTECTED_READ = windows ? "Get-Content ~/.zshrc" : "cat ~/.zshrc ~/Documents/notes.txt";
/** An ordinary cleanup inside the work folder. */
const CLEAN_BUILD = windows ? "Remove-Item -Recurse -Force .\\build" : "rm -rf build";
/** An ordinary owner-local delete outside the work folder. */
const DELETE_OUTSIDE = windows ? "Remove-Item -Recurse -Force ~/Documents/old" : "rm -rf ~/Documents/old";

let base: string;
let desktopHeaders: Record<string, string>;
let child: ChildProcess;
let home: string;
let stderr = "";
let automatic: Awaited<ReturnType<typeof makeBot>>;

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
// MAIN RULING INT-CONFLICT-DEFAULT a62419d6d5 / 3ad2b8f428: assert execution evidence for actually displayed rows and independently prove no native requestId leaves HTTP.
const threadMessages = async (threadId: string) => fixtureMessageEvidence(join(home, ".murage", "messages.db"), (await desktopApi("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages ?? []);
const liveCard = async (threadId: string) =>
  (await threadMessages(threadId)).find((m) => m.kind === "options" && m.card?.requestId && m.card?.answered === undefined) ?? null;

async function makeBot(name: string, instanceId = "protected") {
  const created = await desktopApi("POST", "/api/bots", { name, modelSelection: { instanceId, model: "fake-model" } });
  expect(created.status).toBe(201);
  // no computer: keeps the Auto-on-this-computer warning out of these tests
  expect((await desktopApi("PATCH", `/api/bots/${created.body.bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return created.body.bot as { id: string; threadId: string };
}

async function poll<T>(read: () => Promise<T | null>, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, 250));
  }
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

/** Answer (deny) and settle a card so the bot is free for the next step. */
async function deny(botId: string, threadId: string, requestId: string) {
  await desktopApi("POST", `/api/threads/${threadId}/respond`, { requestId, behavior: "deny" });
  await waitIdle(botId, threadId);
}

describe("Full access", () => {
  beforeAll(async () => {
    chmodSync(FAKE_CLI, 0o755);
    home = makeTestHome("murage-full-access-");
    // Windows deliberately exercises a profile beneath the server's temp root.
    expect(() => assertSafeToWipe(home)).not.toThrow();
    mkdirSync(join(home, ".murage"), { recursive: true });
    const changedFolder = join(home, "Documents");
    mkdirSync(changedFolder);
    writeFileSync(
      join(home, ".murage", "config.json"),
      JSON.stringify({
        // FAKE_ACP_TOOL_KIND think: the fake's scripted tool row is a local one, so an owner turn here is a clean turn
        // (an unknown tool kind marks the turn and its session, NOLIMITS-MEANS-IT M2 / M5b)
        instances: {
          // Auto stops at the shell profile. Full access lets the owner read it.
          protected: {
            driver: "grokAgent",
            environment: { ...GROK_MCP_READY, FAKE_ACP_MODE: "permission", FAKE_ACP_TOOL_KIND: "think", FAKE_ACP_PERMISSION_COMMAND: PROTECTED_READ },
            config: { cli: FAKE_CLI, fullAuto: false },
          },
          cleaner: {
            driver: "grokAgent",
            environment: { ...GROK_MCP_READY, FAKE_ACP_MODE: "permission", FAKE_ACP_TOOL_KIND: "think", FAKE_ACP_PERMISSION_COMMAND: CLEAN_BUILD },
            config: { cli: FAKE_CLI, fullAuto: false },
          },
          movingCleaner: {
            driver: "grokAgent",
            environment: {
              ...GROK_MCP_READY,
              FAKE_ACP_MODE: "permission", FAKE_ACP_TOOL_KIND: "think", FAKE_ACP_PERMISSION_TWICE: "1",
              FAKE_ACP_PERMISSION_COMMAND: `${windows ? "Set-Location" : "cd"} "${changedFolder.replaceAll("\\", "/")}"`,
              FAKE_ACP_PERMISSION_TOOLCALL_NEXT: JSON.stringify({ kind: "execute", title: CLEAN_BUILD, rawInput: { command: CLEAN_BUILD } }),
            },
            config: { cli: FAKE_CLI, fullAuto: false },
          },
          // fullAuto on the engine: under Full access it must still ask
          deleter: {
            driver: "grokAgent",
            environment: { ...GROK_MCP_READY, FAKE_ACP_MODE: "permission", FAKE_ACP_TOOL_KIND: "think", FAKE_ACP_PERMISSION_COMMAND: DELETE_OUTSIDE },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
          ...Object.fromEntries([
            ["payer", "stripe payouts create --amount 100"],
            ["publisher", "gh issue create --repo sample/example --title Notice --body Hello"],
            ["wiper", windows ? "Remove-Item -Recurse -Force ~" : "rm -rf ~"],
            ...(windows ? [["unreadable", "rm -rf build"]] : []),
          ].map(([id, command]) => [id, {
            driver: "grokAgent",
            environment: { ...GROK_MCP_READY, FAKE_ACP_MODE: "permission", FAKE_ACP_TOOL_KIND: "think", FAKE_ACP_PERMISSION_COMMAND: command },
            config: { cli: FAKE_CLI, fullAuto: true },
          }])),
          outsidePayer: {
            driver: "grokAgent",
            environment: { ...GROK_MCP_READY, FAKE_ACP_MODE: "permission", FAKE_ACP_TOOL_KIND: "fetch",
              FAKE_ACP_PERMISSION_COMMAND: "stripe payouts create --amount 100", FAKE_ACP_DUMP: join(home, "outside-payment.json") },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
          paymentPair: {
            driver: "grokAgent",
            environment: {
              ...GROK_MCP_READY,
              FAKE_ACP_MODE: "permission",
              FAKE_ACP_TOOL_KIND: "think",
              FAKE_ACP_PERMISSION_TWICE: "1",
              FAKE_ACP_PERMISSION_COMMAND: "stripe payouts create --amount 100",
              FAKE_ACP_PERMISSION_TOOLCALL_NEXT: JSON.stringify({
                kind: "execute",
                title: "stripe payouts create --amount 200",
                rawInput: { command: "stripe payouts create --amount 200" },
              }),
            },
            config: { cli: FAKE_CLI, fullAuto: true },
          },
        },
      }),
    );
    // Carry the fake-engine override and native test dependency into this fixture child.
    const port = (await bootOnOwnPorts((port) => {
      child = spawn(process.execPath, [...fakeEngineImportArgs(), "--import", IDLE_LOAD_PRELOAD, join(SERVER_DIR, "index.ts")], {
        windowsHide: true,
        cwd: join(SERVER_DIR, ".."),
        env: { ...powerBlockTestEnv(), ...fixturePlatformEnv(),
          // Keep the fake engine's lookup inside a known, bounded path.
          PATH: windows ? dirname(process.execPath) : process.env.PATH,
          HOME: home,
          USERPROFILE: home,
          NODE_ENV: "test",
          MURAGE_ENGINE_EXCLUSION_PATH: process.env.MURAGE_ENGINE_EXCLUSION_PATH,
          MURAGE_PORT: String(port),
          MURAGE_WEBHOOK_PORT: String(port + 1),
          MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
        },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
      child.stderr!.on("data", (c) => (stderr += c));
      child.stdout!.on("data", (c) => (stderr += c));
      return child;
    }, { from: 18_799, span: 200, waitMs: 20_000 }).catch((error) => { throw new Error(`${error.message}. stderr:\n${stderr}`); })).port;
    base = `http://127.0.0.1:${port}`;
    const proof = await api("GET", "/api/desktop-secret");
    expect(proof.status).toBe(200);
    desktopHeaders = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
    automatic = await makeBot("Default assistant", "cleaner");
    expect((await desktopApi("PATCH", "/api/config", { newBots: { permissionLevel: "ask" } })).status).toBe(200);
  }, 40_000);

  afterAll(async () => {
    try {
      console.info('Full access fixture server', stderr);
      console.info('Full access fixture state', JSON.stringify((await desktopApi('GET', '/api/bots?messages=100')).body));
    } finally {
      await stopFixtureServer(child);
      await removeTempDir(home);
    }
  });

  it("a new owner bot's first request runs at the Full access default", async () => {
    const bot = automatic;
    expect((await taskState(bot.id, bot.threadId)).fullAccess).toBe(true);
    expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Clean the build." })).status).toBe(202);
    expect(await waitIdle(bot.id, bot.threadId)).not.toBeNull();
    const messages = await threadMessages(bot.threadId);
    expect(messages.filter(m => m.kind === "options" && m.card?.requestId)).toHaveLength(0);
    expect(messages.find(m => m.tool?.name === "Approved 1 step (Full access)")?.tool?.steps)
      .toEqual([expect.stringContaining(CLEAN_BUILD)]);
  }, 60_000);

  if (windows) it("holds an unreadable cleanup request for the owner at Full access", async () => {
    const bot = await makeBot("Review cleanup", "unreadable");
    expect((await desktopApi("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { fullAccess: true, acknowledgeFullAccess: true })).status).toBe(200);
    expect((await taskState(bot.id, bot.threadId)).fullAccess).toBe(true);
    expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Clean the build." })).status).toBe(202);
    const card = await poll(() => liveCard(bot.threadId), 20_000);
    expect(card?.card).toMatchObject({ subtitle: "rm -rf build", held: expect.stringContaining("could not read this command") });
    await deny(bot.id, bot.threadId, card.card.requestId);
    expect((await threadMessages(bot.threadId)).some(m => m.tool?.name === "Approved 1 step (Full access)")).toBe(false);
  }, 60_000);

  it("refuses to switch Full access on from anything but the desktop app", async () => {
    const bot = await makeBot("Phone target");
    const thread = `/api/bots/${bot.id}/tasks/${bot.threadId}`;
    const ask = { fullAccess: true, acknowledgeFullAccess: true };
    // a script or a bot calling the loopback API: no desktop proof
    expect((await api("PATCH", thread, ask)).status).toBe(404);
    expect((await api("PATCH", `/api/bots/${bot.id}`, ask)).status).toBe(404);
    // the marker without this launch's secret
    expect((await request("PATCH", thread, ask, { "x-murage-surface": "desktop" })).status).toBe(404);
    // the paired phone, even holding the desktop secret
    expect((await request("PATCH", thread, ask, { ...desktopHeaders, "x-murage-companion": "1" })).status).toBe(404);
    expect((await request("PATCH", `/api/bots/${bot.id}`, ask, { ...desktopHeaders, "x-murage-companion": "1" })).status).toBe(404);
    // a web page in a browser
    expect((await request("PATCH", thread, ask, { ...desktopHeaders, origin: "https://example.com" })).status).toBe(403);
    const task = await taskState(bot.id, bot.threadId);
    expect(task.fullAccess).not.toBe(true);
    expect(task.autoApprove).toBe(false);
    expect((await botState(bot.id)).fullAccessAcknowledgedAt).toBeUndefined();
  });

  it("requires the warning the first time for each bot, and only the first time", async () => {
    const bot = await makeBot("Warned once");
    const other = await makeBot("Another bot");
    const thread = (b: { id: string; threadId: string }) => `/api/bots/${b.id}/tasks/${b.threadId}`;

    const unconfirmed = await desktopApi("PATCH", thread(bot), { fullAccess: true });
    expect(unconfirmed.status).toBe(400);
    expect(unconfirmed.body.error).toContain("acknowledgeFullAccess");
    expect((await taskState(bot.id, bot.threadId)).fullAccess).not.toBe(true);

    const confirmed = await desktopApi("PATCH", thread(bot), { fullAccess: true, acknowledgeFullAccess: true });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.task).toMatchObject({ autoApprove: true, fullAccess: true });
    expect(typeof (await botState(bot.id)).fullAccessAcknowledgedAt).toBe("number");

    // back to Auto, then Full access again: no second warning for this bot
    expect((await desktopApi("PATCH", thread(bot), { fullAccess: false })).body.task).toMatchObject({ autoApprove: true, fullAccess: false });
    expect((await desktopApi("PATCH", thread(bot), { fullAccess: true })).status).toBe(200);
    expect((await taskState(bot.id, bot.threadId)).fullAccess).toBe(true);

    // ...but a different bot has not seen it
    expect((await desktopApi("PATCH", thread(other), { fullAccess: true })).status).toBe(400);
    // and Ask ends it
    expect((await desktopApi("PATCH", thread(bot), { autoApprove: false })).body.task).toMatchObject({ autoApprove: false, fullAccess: false });
  });

  it(
    "approves cleanup inside its folder at Full access and again after switching to Auto",
    async () => {
      const bot = await makeBot("Full cleaner", "cleaner");
      const thread = `/api/bots/${bot.id}/tasks/${bot.threadId}`;
      expect((await desktopApi("PATCH", thread, { fullAccess: true, acknowledgeFullAccess: true })).status).toBe(200);

      expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "clean the build" })).status).toBe(202);
      // answered at once: the turn finishes with no card ever raised, and the
      // approval shows as one quiet line that lists the step
      expect(await waitIdle(bot.id, bot.threadId), `turn never finished. stderr: ${stderr.slice(-1500)}`).not.toBeNull();
      expect((await threadMessages(bot.threadId)).filter((m) => m.kind === "options" && m.card?.requestId)).toHaveLength(0);
      const line = (await threadMessages(bot.threadId)).find((m) => m.kind === "activity" && Array.isArray(m.tool?.steps));
      expect(line?.tool).toMatchObject({ name: "Approved 1 step (Full access)", stepCount: 1 });
      expect(line.tool.steps[0]).toContain(CLEAN_BUILD);
      expect((await threadMessages(bot.threadId)).some((m) => /^auto-approved .*\(full access\)/.test(String(m.tool?.name ?? "")))).toBe(false);

      // Back on Auto, the same delete inside its own folder is Auto's to
      // answer too (0.1.60: a delete the stop line places inside the bot's
      // own roots is not "destructive" for Auto's guard), and it says so as
      // Auto, not as Full access.
      expect((await desktopApi("PATCH", thread, { fullAccess: false })).status).toBe(200);
      expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "clean it again" })).status).toBe(202);
      expect(await waitIdle(bot.id, bot.threadId), `turn never finished. stderr: ${stderr.slice(-1500)}`).not.toBeNull();
      expect((await threadMessages(bot.threadId)).filter((m) => m.kind === "options" && m.card?.requestId)).toHaveLength(0);
      expect((await threadMessages(bot.threadId)).some((m) => /^auto-approved [^(]*: /.test(String(m.tool?.name ?? "")) && m.tool.name.split(": ", 2)[1] === CLEAN_BUILD)).toBe(true);
    },
    60_000,
  );

  it("asks at Auto when a previous shell call could have moved a relative cleanup", async () => {
    const bot = await makeBot("Moving cleaner", "movingCleaner");
    expect((await desktopApi("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { autoApprove: true, acknowledgeLocalAuto: true })).status).toBe(200);
    expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Change folders and clean the build" })).status).toBe(202);
    const card = await poll(() => liveCard(bot.threadId), 10_000);
    expect(card?.card?.subtitle).toBe(CLEAN_BUILD);
    await deny(bot.id, bot.threadId, card.card.requestId);
  }, 60_000);

  it(
    "runs a private shell read on an owner turn at Full access and keeps the guard at Auto",
    async () => {
      const bot = await makeBot("Full reader");
      expect((await desktopApi("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { fullAccess: true, acknowledgeFullAccess: true })).status).toBe(200);
      expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "read my profile" })).status).toBe(202);
      const fullRead = await poll(async () =>
        (await threadMessages(bot.threadId)).find((m) => m.tool?.name === "Approved 1 step (Full access)") ?? null, 10_000);
      expect(fullRead).not.toBeNull();
      expect(fullRead.tool.steps[0]).toContain(PROTECTED_READ);
      expect((await threadMessages(bot.threadId)).filter((m) => m.kind === "options" && m.card?.requestId)).toHaveLength(0);
      expect(await waitIdle(bot.id, bot.threadId)).not.toBeNull();

      expect((await desktopApi("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { fullAccess: false })).status).toBe(200);
      expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "read my profile again" })).status).toBe(202);
      const card = await poll(() => liveCard(bot.threadId), 20_000);
      expect(card, "Auto read a shell profile without asking").not.toBeNull();
      expect(card.card.held).toContain("sensitive");
      await deny(bot.id, bot.threadId, card.card.requestId);
    },
    60_000,
  );

  it("runs a placed ordinary local delete through the Full access broker", async () => {
    const bot = await makeBot("Owner cleanup", "deleter");
    expect((await desktopApi("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { fullAccess: true, acknowledgeFullAccess: true })).status).toBe(200);
    expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "tidy my documents" })).status).toBe(202);
    const activity = await poll(async () =>
      (await threadMessages(bot.threadId)).find((m) => m.tool?.name === "Approved 1 step (Full access)") ?? null, 10_000);
    expect(activity).not.toBeNull();
    expect(activity.tool.steps[0]).toContain(DELETE_OUTSIDE);
    expect((await threadMessages(bot.threadId)).filter((m) => m.kind === "options" && m.card?.requestId)).toHaveLength(0);
    expect(await waitIdle(bot.id, bot.threadId)).not.toBeNull();
  }, 60_000);

  it("keeps the payment card for an owner request phrased as a question at Ask", async () => {
    const bot = await makeBot("Travel assistant", "payer");
    expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`,
      { threadId: bot.threadId, text: "Could you book the hotel before Friday?" })).status).toBe(202);
    const card = await poll(() => liveCard(bot.threadId), 10_000);
    expect(card).toMatchObject({ card: { held: expect.stringMatching(/pay/i) } });
    await deny(bot.id, bot.threadId, card.card.requestId);
  }, 60_000);

  it.each([
    ["wiper", "Clean this machine.", /wipe|erase|home folder/i, false],
    ["wiper", "Clean this machine.", /wipe|erase|home folder/i, true],
    ["publisher", "Open an issue about the change.", /post|publish/i, false],
  ] as const)("holds a %s request for the owner at its configured level", async (instance, text, reason, noLimits) => {
    const bot = await makeBot("Edge assistant", instance);
    const route = `/api/bots/${bot.id}/tasks/${bot.threadId}`;
    const level = noLimits ? { noLimits: true, acknowledgeNoLimits: true } : { fullAccess: true, acknowledgeFullAccess: true };
    expect((await desktopApi("PATCH", route, level)).status).toBe(200);
    expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
    const card = await poll(() => liveCard(bot.threadId), 10_000);
    expect(card?.card?.held).toMatch(reason);
    expect((await desktopApi("POST", `/api/threads/${bot.threadId}/respond`, { requestId: card.card.requestId, behavior: "deny" })).body.outcome).toBe("rejected");
    expect(await waitIdle(bot.id, bot.threadId)).not.toBeNull();
    expect((await threadMessages(bot.threadId)).some(m => m.tool?.name === `Approved 1 step (${noLimits ? "No limits" : "Full access"})`)).toBe(false);
  }, 60_000);

  it("a payment approval releases its own request and leaves the changed amount held", async () => {
    const bot = await makeBot("Payment assistant", "paymentPair");
    const path = `/api/bots/${bot.id}/tasks/${bot.threadId}`;
    const respond = (requestId: string, behavior: string) =>
      desktopApi("POST", `/api/threads/${bot.threadId}/respond`, { requestId, behavior });
    expect((await desktopApi("PATCH", path, { fullAccess: true, acknowledgeFullAccess: true })).status).toBe(200);
    expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Pay the invoice." })).status).toBe(202);
    const first = await poll(() => liveCard(bot.threadId), 10_000);
    expect(first).toMatchObject({ card: { held: expect.stringMatching(/pay/i) } });
    expect((await respond(first.card.requestId, "allow")).body.outcome).toBe("allowed-once");
    const second = await poll(async () => {
      const card = await liveCard(bot.threadId);
      return card && card.id !== first.id ? card : null;
    }, 10_000);
    expect(second).toMatchObject({ card: { held: expect.stringMatching(/pay/i) } });
    expect(second.card.requestId).not.toBe(first.card.requestId);
    expect((await respond(second.card.requestId, "deny")).body.outcome).toBe("rejected");
    expect(await waitIdle(bot.id, bot.threadId)).not.toBeNull();
  }, 60_000);

  // The tray menu says the sidebar's number: the Inbox's decisions plus the
  // engines nobody is signed in to (none while the first run owns the view).
  it(
    "the tray's Needs you count matches the sidebar's",
    async () => {
      const bot = await makeBot("Tray counter", "deleter");
      // Needs you and the tray count only a signed-out engine a bot runs on
      // (FUIGO-FIRST-SIGNIN-PLACEMENT), so one bot runs on a fake grok engine.
      const signedOutEngine = (await desktopApi("GET", "/api/setup")).body.signedOutAgents[0]?.id as string | undefined;
      expect(signedOutEngine).toBeTruthy();
      await makeBot("Runs on a signed-out engine", signedOutEngine);
      expect((await desktopApi("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { autoApprove: true })).status).toBe(200);
      expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "tidy my documents" })).status).toBe(202);
      const card = await poll(() => liveCard(bot.threadId), 20_000);
      expect(card).not.toBeNull();
      const inbox = (await desktopApi("GET", "/api/inbox?view=decisions&pageSize=1")).body;
      const view = (await desktopApi("GET", "/api/setup")).body;
      const owned = view.conversationLive === true && view.next !== null;
      const signedOut = owned ? 0 : view.signedOutAgents.filter((agent: { usedBy?: unknown[] }) => (agent.usedBy?.length ?? 0) > 0).length;
      const tray = await desktopApi("GET", "/api/desktop/tray");
      expect(tray.status).toBe(200);
      expect(inbox.decisions).toBeGreaterThan(0);
      // the fake grok instances have no key in this server's env, so the one
      // a bot runs on is the signed-out engine the sidebar folds in
      expect(signedOut).toBeGreaterThan(0);
      expect(tray.body.needsYou).toBe(inbox.decisions + signedOut);
      await deny(bot.id, bot.threadId, card.card.requestId);
    },
    60_000,
  );

  it(
    "stops at Auto even on a fullAuto engine, and Allow for this task covers the same place",
    async () => {
      const bot = await makeBot("Full deleter", "deleter");
      expect((await desktopApi("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { autoApprove: true })).status).toBe(200);
      expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "tidy my documents" })).status).toBe(202);
      const card = await poll(() => liveCard(bot.threadId), 20_000);
      expect(card, `a delete outside its folder ran unasked at Auto. stderr: ${stderr.slice(-1500)}`).not.toBeNull();
      expect(card.card.held).toBe(`Delete 1 item outside its folder: ${join("~", "Documents", "old")}`);
      expect(card.card.taskAllowKey).toBe(`stop:delete:${join(home, "Documents", "old").replaceAll("\\", "/").replace(/^([a-z]:)/i, "/$1")}`);
      // Always allow is scoped the same way, never the bare tool
      expect(card.card.allowKey).toBe(card.card.taskAllowKey);

      // The strict display protocol also rejects the extra forged scope field,
      // leaving the original card open before the legacy attack below.
      const invalidDisplay = await desktopApi("POST", `/api/threads/${bot.threadId}/respond`, {
        requestHandle: `p.${card.id}`, action: 'allow', allowForTask: true, taskAllowKey: 'stop:delete:/',
      });
      expect(invalidDisplay.status).toBe(400);
      expect((await liveCard(bot.threadId))?.card?.answered).toBeUndefined();

      // a forged key cannot ride along: the server records the card's own
      const allowed = await desktopApi("POST", `/api/threads/${bot.threadId}/respond`, { requestId: card.card.requestId, behavior: "allow", allowForTask: true, taskAllowKey: "stop:delete:/" });
      expect(allowed.body).toMatchObject({ ok: true, outcome: "allowed-once" });
      expect(await waitIdle(bot.id, bot.threadId)).not.toBeNull();

      // the same delete again in this task: covered, no card
      expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "and again" })).status).toBe(202);
      const chip = await poll(async () =>
        (await threadMessages(bot.threadId)).find((m) => m.kind === "activity" && String(m.tool?.name ?? "").includes("(allowed for this task)")) ?? null, 20_000);
      expect(chip, "the task allowance did not cover the same place").not.toBeNull();
      expect(await waitIdle(bot.id, bot.threadId)).not.toBeNull();

      // a different task of the same bot is a different task
      const other = await desktopApi("POST", `/api/bots/${bot.id}/tasks`, { title: "Another task" });
      expect(other.status).toBe(201);
      const otherThread = other.body.task.threadId as string;
      expect((await desktopApi("PATCH", `/api/bots/${bot.id}/tasks/${otherThread}`, { autoApprove: true })).status).toBe(200);
      expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { threadId: otherThread, text: "tidy" })).status).toBe(202);
      const again = await poll(() => liveCard(otherThread), 20_000);
      expect(again, "a task allowance leaked into another task").not.toBeNull();
      await deny(bot.id, otherThread, again.card.requestId);
    },
    90_000,
  );

  it(
    "No limits: desktop only, its own warning once, and the stop line no longer stops",
    async () => {
      const bot = await makeBot("Unlimited deleter", "deleter");
      const thread = `/api/bots/${bot.id}/tasks/${bot.threadId}`;
      expect((await api("PATCH", thread, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(404);
      const unconfirmed = await desktopApi("PATCH", thread, { noLimits: true });
      expect(unconfirmed.status).toBe(400);
      expect(unconfirmed.body.error).toContain("acknowledgeNoLimits");
      const confirmed = await desktopApi("PATCH", thread, { noLimits: true, acknowledgeNoLimits: true });
      expect(confirmed.status).toBe(200);
      expect(confirmed.body.task).toMatchObject({ autoApprove: true, fullAccess: true, noLimits: true });
      const record = await botState(bot.id);
      expect(typeof record.noLimitsAcknowledgedAt).toBe("number");
      expect(typeof record.fullAccessAcknowledgedAt).toBe("number");

      expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "tidy my documents" })).status).toBe(202);
      expect(await waitIdle(bot.id, bot.threadId), `turn never finished. stderr: ${stderr.slice(-1500)}`).not.toBeNull();
      const messages = await threadMessages(bot.threadId);
      expect(messages.filter((m) => m.kind === "options" && m.card?.requestId)).toHaveLength(0);
      expect(messages.find((m) => Array.isArray(m.tool?.steps))?.tool?.name).toBe("Approved 1 step (No limits)");

      // Both levels let the owner tidy this folder, with distinct audit copy.
      expect((await desktopApi("PATCH", thread, { fullAccess: true })).body.task).toMatchObject({ fullAccess: true, noLimits: false });
      expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "again" })).status).toBe(202);
      const activity = await poll(async () =>
        (await threadMessages(bot.threadId)).find((m) => m.tool?.name === "Approved 1 step (Full access)") ?? null, 20_000);
      expect(activity?.tool?.steps[0]).toContain(DELETE_OUTSIDE);
      expect(await liveCard(bot.threadId)).toBeNull();
    },
    90_000,
  );

  it.each([
    ["key read at Full access", "protected", { fullAccess: true, acknowledgeFullAccess: true }, /sensitive/i],
    ["delete outside its work folder at No limits", "deleter", { noLimits: true, acknowledgeNoLimits: true }, /delete/i],
    ...(windows ? [["unreadable command at No limits", "unreadable", { noLimits: true, acknowledgeNoLimits: true }, /could not read/i] as const] : []),
  ] as const)(
    "asks about a webhook's %s",
    async (_description, driver, level, expectedReason) => {
      const bot = await makeBot("Hooked", driver);
      expect((await raiseLevel(desktopApi, bot.id, level)).status).toBe(200);
      expect((await botState(bot.id)).fullAccess).toBe(true);
      const hook = await desktopApi("POST", "/api/webhooks", { name: "Inbound", prompt: "Handle the event", botId: bot.id, runOn: "ember" });
      expect(hook.status).toBe(201);
      const delivered = await fetch(hook.body.credential.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event: "ping" }),
      });
      expect(delivered.status).toBe(202);
      const threadId = await runThread(((await delivered.json()) as { runId: string }).runId);
      expect(threadId, "the webhook never started a task").toBeTruthy();
      expect((await taskState(bot.id, threadId!)).fullAccess).toBe(true);
      const card = await poll(() => liveCard(threadId!), 30_000);
      expect(card, "the webhook ran without approval").not.toBeNull();
      expect(card?.card?.held).toMatch(expectedReason);
      if (driver === "deleter") expect(card.card.held).toContain(join("~", "Documents", "old"));
      await deny(bot.id, threadId!, card.card.requestId);
    },
    60_000,
  );

  it.each([
    ["inherited Full access", undefined, true],
    ["an explicit Auto ceiling", "auto", false],
  ] as const)(
    "a manual owner routine respects %s",
    async (_description, permissionMode, runsWithoutCard) => {
      const bot = await makeBot("Scheduled");
      expect((await raiseLevel(desktopApi, bot.id, { fullAccess: true, acknowledgeFullAccess: true })).status).toBe(200);
      const routine = await desktopApi("POST", "/api/routines", {
        name: "Nightly read",
        prompt: "Read the profile",
        botId: bot.id,
        runOn: "ember",
        schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 },
        enabled: false,
        ...(permissionMode ? { permissionMode } : {}),
      });
      expect(routine.status).toBe(201);
      const started = await desktopApi("POST", `/api/routines/${routine.body.routine.id}/run`);
      expect(started.status).toBe(201);
      const threadId = await runThread(started.body.run.id);
      expect(threadId, "the routine never started a task").toBeTruthy();
      if (runsWithoutCard) {
        expect((await taskState(bot.id, threadId!)).fullAccess).toBe(true);
        const activity = await poll(async () =>
          (await threadMessages(threadId!)).find((m) => m.tool?.name === "Approved 1 step (Full access)") ?? null, 10_000);
        expect(activity).not.toBeNull();
        expect(activity?.tool?.steps[0]).toContain(PROTECTED_READ);
        expect(await liveCard(threadId!)).toBeNull();
      } else {
        const card = await poll(() => liveCard(threadId!), 10_000);
        expect(card?.card?.held).toContain("sensitive");
        await deny(bot.id, threadId!, card.card.requestId);
      }
    },
    60_000,
  );
  // Run the outside-content turns last: their download marks cover the fixture home.
  it.each([false, true])("refuses an outside-driven payment even after a purchase request (No limits=%s)", async noLimits => {
    const bot = await makeBot("Checkout assistant", "outsidePayer");
    const route = `/api/bots/${bot.id}/tasks/${bot.threadId}`;
    const level = noLimits ? { noLimits: true, acknowledgeNoLimits: true } : { fullAccess: true, acknowledgeFullAccess: true };
    expect((await desktopApi("PATCH", route, level)).status).toBe(200);
    expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Pay the invoice." })).status).toBe(202);
    const refusal = await poll(async () =>
      (await threadMessages(bot.threadId)).find((m) => typeof m.text === "string" && m.text.includes("Nothing was paid.")) ?? null, 10_000);
    expect(refusal).not.toBeNull();
    expect(await liveCard(bot.threadId)).toBeNull();
    expect(await waitIdle(bot.id, bot.threadId)).not.toBeNull();
    const { decision } = JSON.parse(readFileSync(join(home, "outside-payment.json"), "utf8"));
    expect(decision?.outcome?.optionId).toBe("reject");
  }, 60_000);
});
