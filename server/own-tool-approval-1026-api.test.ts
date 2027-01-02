// SPDX-License-Identifier: AGPL-3.0-or-later
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import type { DecisionRow } from "./decision-log.ts";
import type { Routine, RoutineRun } from "./routines.ts";
import { makeTestHome, removeTempDir } from "./testing/cleanup.ts";
import { fixturePlatformEnv, stopFixtureServer } from "./testing/platform-fixtures.ts";
import { freePortBlock } from "./testing/ports.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";
import { raiseLevel } from "./testing/raise-level.ts";

const serverDir = fileURLToPath(new URL(".", import.meta.url));
const call = (title: string, kind?: string, rawInput: object = {}) => ({
  toolCallId: "tc-ask", title, ...(kind ? { kind } : {}), rawInput,
});
const stamped = (mount: string) => ({
  ...call("list_bots", "other"),
  _meta: { "fuigo/tool": { version: 1, namespace: "mcp", name: `${mount}__list_bots`, kind: "other", read_only: false } },
});
const unstamped = {
  read: call("list_bots", "other"),
  bare: call("list_bots"),
  write: call("memory_save", "other", { text: "A fixture note" }),
  bareWrite: call("memory_save", undefined, { text: "A fixture note" }),
};
const singleCalls = {
  ...unstamped,
  qualified: call("agents__list_bots", "other"),
  own: stamped("agents"),
  foreign: stamped("elsewhere"),
  custom: stamped("fixturetools"),
  // The fake ACP engine only asks and reports the reply. It never executes this command.
  wipe: call("Remove the home folder", "execute", { command: "rm -rf ~" }),
};
const twoCalls = { twoOther: unstamped.read, twoBare: unstamped.bare, twoOwn: singleCalls.own };
type Shape = keyof typeof singleCalls | keyof typeof twoCalls | "question";
type Level = "task" | "bot" | "full" | "ask";
type Trigger = "manual" | "schedule" | "webhook";

let child: ChildProcess | undefined;
let home: string;
let base: string;
let desktop: Record<string, string>;
let output = "";
let active: { botId: string; threadId: string } | undefined;
const dataDir = () => join(home, ".murage");
const dumpPath = (shape: Shape) => join(home, `${shape}.json`);

async function api<Body = unknown>(method: string, path: string, body?: unknown, headers = desktop) {
  const response = await fetch(base + path, {
    method,
    headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as Body };
}

async function until<T>(read: () => T | undefined | Promise<T | undefined>, timeout = 20_000): Promise<T | undefined> {
  const deadline = Date.now() + timeout;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise(resolve => setTimeout(resolve, 150));
  } while (Date.now() < deadline);
  return undefined;
}

beforeAll(async () => {
  home = makeTestHome("murage-own-approval-");
  mkdirSync(dataDir(), { recursive: true });
  const calls = { ...singleCalls, ...twoCalls, question: undefined };
  const instances = Object.fromEntries(Object.entries(calls).map(([name, toolCall]) => {
    const shape = name as Shape;
    const twice = name in twoCalls;
    return [name, {
      driver: "grokAgent",
      config: { cli: join(serverDir, "testing", "fake-acp-cli.ts"), fullAuto: true },
      environment: {
        FAKE_ACP_MODE: shape === "question" ? "question-tool" : "permission",
        FAKE_ACP_MCP_LIST: "all:ready",
        FAKE_ACP_MCP_READY: "1",
        FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized",
        FAKE_ACP_PERMISSION_SESSION: "1",
        FAKE_ACP_DUMP: dumpPath(shape),
        FAKE_ACP_PERMISSION_TOOLCALL: JSON.stringify(toolCall),
        ...(twice
          ? { FAKE_ACP_PERMISSION_TWICE: "1", FAKE_ACP_PERMISSION_TOOLCALL_NEXT: JSON.stringify({ ...unstamped.write, toolCallId: "tc-ask-2" }) }
          : { FAKE_ACP_TOOL_KIND: "think" }),
      },
    }];
  }));
  writeFileSync(join(dataDir(), "config.json"), JSON.stringify({
    instances,
    mcpServers: {
      fixturetools: {
        command: process.execPath, args: [join(serverDir, "testing", "fake-c11-mcp.mjs")],
        env: { FIXTURE_TOOLS: JSON.stringify(["list_bots"]) },
      },
    },
  }));
  const port = await freePortBlock([0, 1], 18_799, 200);
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [
    ...fakeEngineImportArgs(), "--import", new URL("./testing/idle-load-preload.mjs", import.meta.url).href,
    join(serverDir, "index.ts"),
  ], {
    cwd: join(serverDir, ".."),
    windowsHide: true,
    env: {
      ...powerBlockTestEnv(), ...fixturePlatformEnv(), PATH: process.env.PATH,
      HOME: home, USERPROFILE: home, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1),
      MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  child.stdout!.on("data", chunk => { output += chunk; });
  child.stderr!.on("data", chunk => { output += chunk; });
  const healthy = await until(async () => {
    try { if ((await fetch(base + "/api/health")).ok) return true; } catch { /* still booting */ }
  }, 30_000);
  if (!healthy) throw new Error(`Fixture server did not start:\n${output}`);
  const proof = await api<{ secret: string }>("GET", "/api/desktop-secret", undefined, {});
  expect(proof.status).toBe(200);
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
}, 40_000);

afterEach(async () => {
  if (!active) return;
  const { botId, threadId } = active;
  active = undefined;
  await api("POST", `/api/bots/${botId}/interrupt`, { threadId });
});

afterAll(async () => {
  await stopFixtureServer(child);
  if (home) await removeTempDir(home);
});

async function freshBot(shape: Shape, level: Level) {
  rmSync(dumpPath(shape), { force: true });
  const result = await api<{ bot: { id: string; threadId: string } }>("POST", "/api/bots", {
    name: `Approval ${shape}`, modelSelection: { instanceId: shape, model: "fake-model" },
  });
  expect(result.status).toBe(201);
  const bot = result.body.bot;
  expect((await api("PATCH", `/api/bots/${bot.id}`, {
    computer: "off", browser: false, composio: false, autoReview: "off",
  })).status).toBe(200);
  const noLimits = { noLimits: true, acknowledgeNoLimits: true };
  const raised = level === "task" || level === "ask"
    ? await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, level === "ask" ? { autoApprove: false } : noLimits)
    : await raiseLevel(api, bot.id, level === "bot" ? noLimits : {
      autoApprove: true, acknowledgeLocalAuto: true, fullAccess: true, acknowledgeFullAccess: true,
    });
  expect(raised.status).toBe(200);
  return bot;
}

function permissionDump(shape: Shape) {
  try {
    return JSON.parse(readFileSync(dumpPath(shape), "utf8")) as {
      decision?: { outcome?: { optionId?: string; outcome?: string } };
    };
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function mountedNames(shape: Shape): string[] {
  const mounts = JSON.parse(readFileSync(`${dumpPath(shape)}.mcp.json`, "utf8")) as { name: string }[];
  return mounts.map(mount => mount.name);
}

async function observe(botId: string, threadId: string, shape: Shape, mark: number, asks = 1) {
  active = { botId, threadId };
  const snapshot = async () => {
    const page = await api<{ messages: { id: string; card?: { requestHandle?: string; requestId?: string } }[] }>("GET", `/api/threads/${threadId}/messages?limit=200`);
    expect(page.status).toBe(200);
    const cards = page.body.messages
      .filter(message => message.card?.requestHandle || message.card?.requestId);
    const log = output.slice(mark).split("\n");
    const auto = log.filter(line => line.includes(`approvals: resolved bot=${botId} `) && line.endsWith("behavior=allow source=auto")).length;
    const asked = log.find(line => line.includes(`approvals: asked bot=${botId} `));
    const answer = permissionDump(shape)?.decision?.outcome;
    const option = answer?.optionId ?? (answer?.outcome === "cancelled" ? "cancelled" : null);
    return { cards, auto, asked, option };
  };
  const observed = await until(async () => {
    const row = await snapshot();
    if (row.cards.length || (row.option && (row.option !== "allow-once" || row.auto >= asks))) return row;
  });
  if (!observed) {
    const last = await snapshot();
    throw new Error(`ACP ask did not settle on ${shape}: ${JSON.stringify(last)}`);
  }
  expect(permissionDump(shape), "the configured ACP engine reached this turn").toBeDefined();
  if (!observed.cards.length) return observed;
  // A published card must not race with an automatic answer to the same ask.
  await new Promise(resolve => setTimeout(resolve, 1_500));
  return snapshot();
}

async function chat(shape: Shape, level: Level, isOwner = true) {
  const bot = await freshBot(shape, level);
  const mark = output.length;
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, {
    threadId: bot.threadId, text: "Run the next step.",
  }, isOwner ? desktop : {});
  expect(sent.status).toBe(202);
  return { ...await observe(bot.id, bot.threadId, shape, mark, shape in twoCalls ? 2 : 1), threadId: bot.threadId };
}

function outcome(row: Awaited<ReturnType<typeof observe>>) {
  return { cards: row.cards.length, automaticAllows: row.auto, engineAnswer: row.option };
}
const allowed = (count = 1) => ({ cards: 0, automaticAllows: count, engineAnswer: "allow-once" });

function cardReason(row: Awaited<ReturnType<typeof chat>>) {
  const db = new DatabaseSync(join(dataDir(), "messages.db"), { readOnly: true });
  try {
    return row.cards.map(card => db.prepare("SELECT why FROM approval_records WHERE thread_id=? AND chat_message_id=?")
      .get(row.threadId, card.id)?.why ?? null);
  } finally { db.close(); }
}

const levels = ["task", "bot"] as const;
for (const level of levels) {
  it.each(Object.keys(unstamped) as (keyof typeof unstamped)[])(`W1 No limits on ${level}: %s`, async shape => {
    const row = await chat(shape, level);
    expect(outcome(row), row.asked).toEqual(allowed());
  }, 45_000);

  it.each(Object.keys(twoCalls) as (keyof typeof twoCalls)[])(`W1b No limits on ${level}: %s and a second ask`, async shape => {
    const row = await chat(shape, level);
    expect(outcome(row), row.asked).toEqual(allowed(2));
  }, 45_000);

  it(`W2a No limits on ${level}: a home wipe still asks`, async () => {
    const row = await chat("wipe", level);
    expect({ reasons: cardReason(row), permits: row.auto, answer: row.option }).toEqual({ reasons: ["wipe"], permits: 0, answer: null });
  }, 45_000);

  it(`W2b No limits on ${level}: the engine's question still asks`, async () => {
    const row = await chat("question", level);
    expect({ reasons: cardReason(row), permits: row.auto, answer: row.option }).toEqual({ reasons: ["question"], permits: 0, answer: null });
  }, 45_000);
}

it.each(["read", "qualified"] as const)("W3a Full access: a title supplies no proof (%s)", async shape => {
  const row = await chat(shape, "full");
  expect(mountedNames(shape)).toContain("agents");
  expect({ ...outcome(row), asked: row.asked }).toEqual({
    cards: 1, automaticAllows: 0, engineAnswer: null, asked: expect.stringMatching(/reason=unread-call:identity origin=owner .*level=full/),
  });
}, 45_000);

it("W3b Full access: a stamp for an unmounted server still asks", async () => {
  const row = await chat("foreign", "full");
  const mounts = mountedNames("foreign");
  expect(mounts).toContain("agents");
  expect(mounts).not.toContain("elsewhere");
  expect({ ...outcome(row), asked: row.asked }).toEqual({
    cards: 1, automaticAllows: 0, engineAnswer: null, asked: expect.stringMatching(/reason=unread-call:identity origin=owner .*level=full/),
  });
}, 45_000);

async function decisionSource(threadId: string) {
  return until(async () => {
    const log = await api<{ decisions: DecisionRow[] }>("GET", "/api/decisions");
    expect(log.status).toBe(200);
    return log.body.decisions.find(entry => entry.threadId === threadId && entry.decision === "auto-approved")?.source;
  }, 4_000);
}

it("W3c a mounted custom read gets only the access its level gives it", async () => {
  const full = await chat("custom", "full");
  expect(mountedNames("custom")).toContain("fixturetools");
  const fullSource = await decisionSource(full.threadId);

  const own = await chat("own", "ask");
  expect(mountedNames("own")).toContain("agents");
  const ownSource = await decisionSource(own.threadId);

  // The earlier Full access return masks own-read relief. Ask distinguishes
  // a custom record from an own read with the same tool name.
  const custom = await chat("custom", "ask");
  expect(mountedNames("custom")).toContain("fixturetools");
  expect({ full: outcome(full), fullSource, own: outcome(own), ownSource, custom: outcome(custom), asked: custom.asked }).toEqual({
    full: allowed(), fullSource: "full-access", own: allowed(), ownSource: "own-unasked",
    custom: { cards: 1, automaticAllows: 0, engineAnswer: null }, asked: expect.stringMatching(/reason=no-grant origin=owner .*level=ask/),
  });
}, 90_000);

// Guest and other-human: no-limits-origin-r3.test.ts; draft-only: draft-only-sends.api.test.ts;
// owner channel messages off: no-limits-external-r3.test.ts.
it("W4 a send without desktop proof keeps its Ask card on a No limits bot", async () => {
  const row = await chat("read", "bot", false);
  expect({ ...outcome(row), asked: row.asked }).toEqual({
    cards: 1, automaticAllows: 0, engineAnswer: null, asked: expect.stringMatching(/reason=unread-call:identity origin=other .*level=ask/),
  });
}, 45_000);

async function triggered(shape: Shape, trigger: Trigger, permissionMode?: "ask") {
  const bot = await freshBot(shape, "bot");
  const mark = output.length;
  const prompt = "List the bots.";
  let matches: (run: RoutineRun) => boolean;
  if (trigger === "webhook") {
    const made = await api<{ credential: { url: string } }>("POST", "/api/webhooks", { name: "Inbound", prompt, botId: bot.id, runOn: "ember" });
    expect(made.status).toBe(201);
    const sent = await fetch(made.body.credential.url, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ event: "fixture" }),
    });
    expect(sent.status).toBe(202);
    const { runId } = await sent.json() as { runId: string };
    matches = run => run.id === runId;
  } else {
    const enabled = trigger === "schedule";
    const made = await api<{ routine: Routine }>("POST", "/api/routines", {
      name: `Fixture routine ${shape} ${trigger}`, prompt, botId: bot.id, runOn: "ember", enabled, permissionMode,
      schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() + (enabled ? 3_000 : 3_600_000) },
    });
    expect(made.status).toBe(201);
    if (enabled) expect(made.body.routine.nextRunAt).toBeGreaterThan(0);
    if (permissionMode) expect(made.body.routine).toMatchObject({ permissionMode, permissionExplicit: true });
    const routineId = made.body.routine.id;
    if (enabled) matches = run => run.routineId === routineId && run.triggerSource === "schedule";
    else {
      const sent = await api<{ run: RoutineRun }>("POST", `/api/routines/${routineId}/run`);
      expect(sent.status).toBe(201);
      matches = run => run.id === sent.body.run.id;
    }
  }
  const run = await until(async () => {
    const list = await api<{ runs: RoutineRun[] }>("GET", "/api/routines");
    expect(list.status).toBe(200);
    return list.body.runs.find(run => matches(run) && run.threadId);
  }, trigger === "schedule" ? 100_000 : 25_000);
  expect(run?.triggerSource).toBe(trigger);
  if (!run?.threadId) throw new Error("Routine run did not start a conversation");
  return observe(bot.id, run.threadId, shape, mark);
}

for (const [id, trigger] of [["W5a", "manual"], ["W5b", "schedule"]] as const) {
  it.each(["read", "bare"] as const)(`${id} ${trigger}: unstamped %s uses its bot's No limits level`, async shape => {
    const row = await triggered(shape, trigger);
    expect(outcome(row), row.asked).toEqual(allowed());
  }, 140_000);
}

// Sean :13699 keeps the unreadable-action stop for a webhook even at No limits.
it.each(["read", "bare"] as const)("W5c webhook: an unstamped %s waits at No limits", async shape => {
  const row = await triggered(shape, "webhook");
  expect(outcome(row)).toEqual({ cards: 1, automaticAllows: 0, engineAnswer: null });
}, 140_000);

it("W5c webhook: a stamped own tool uses its bot's No limits level", async () => {
  const row = await triggered("own", "webhook");
  expect(mountedNames("own")).toContain("agents");
  expect(outcome(row), row.asked).toEqual(allowed());
}, 140_000);

it("W5d a manual routine with an explicit Ask level still asks", async () => {
  const row = await triggered("read", "manual", "ask");
  expect({ ...outcome(row), asked: row.asked }).toEqual({
    cards: 1, automaticAllows: 0, engineAnswer: null, asked: expect.stringMatching(/reason=unread-call:identity origin=routine .*level=ask/),
  });
}, 90_000);
