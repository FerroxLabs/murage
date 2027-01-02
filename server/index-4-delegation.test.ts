// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// API smoke test: boots the real harness server (node server/index.ts)
// against a throwaway home directory and exercises the HTTP surface the
// app depends on. The config pins a local fake engine and inert shadow
// entries so the suite is deterministic with or without agent CLIs installed
// and exercises the shadow-instance behavior end to end.
// This file fires many revokes within a minute (bots, rooms and settings changes). The revoke marker's per-minute write budget and the drain pace
// (server/memory/revoke-budget.ts) have their own tests; here both are lifted in the server child, exactly as index-2.test.ts does, so a turn is not
// held behind marker work they are pacing. Set before the harness module starts the child.
vi.hoisted(() => {
  process.env.MURAGE_TEST_UNBOUNDED_REVOKE_BUDGET = "1";
  // The tests use the mounted HTTP routes and permission pipe directly.
  vi.stubEnv("FAKE_CLAUDE_MCP_CATALOG_ONLY", "1");
});
import { readRoutinesWithRuns } from "./routine-runs-journal.ts";
import { once } from "node:events";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it, vi } from "vitest";
import { LEDGER_REFUSAL_LINE } from "./ledger-refusal.ts";

// These cases need connected apps, which run through Flux Router only: the
// harness points its build at a fake broker when this is set.
vi.hoisted(() => { process.env.MURAGE_TEST_FAKE_FLUX_BROKER = "1"; });
import { BASE, FAKE_CLAUDE_CLI, STATE_ONLY_SELECTION, indexDisplayApis, delayedJsonBody, fakeClaudeDump, home, readJsonFileWhenReady, startInternalFixtureTurn, stopFixtureTurn, storedMessageCount, turnMemoryOutcomes } from "./testing/index-harness.ts";
import { fixtureExecutionMessage } from "./testing/display-fixture.ts";
import { brokerPathAccepted, brokerPathFromArgv } from "./permission-pipe.ts";
// MAIN RULING 2026-11-14 INT-CONFLICT-DEFAULT c9db6389b64 a62419d6d5 3ad2b8f428: native execution evidence belongs to durable rows actually displayed; normal actions use their opaque public handles.
const { api, desktopApi } = indexDisplayApis();
afterAll(() => { vi.unstubAllEnvs(); });
const messageEvidence = (displayed: any[] | undefined) => (displayed ?? []).map(fixtureExecutionMessage);

describe("internal capability authority", () => {
  it("binds agents calls to their actual bot, thread and route family", async () => {
    const source = (await desktopApi("POST", "/api/bots")).body.bot;
    const other = (await desktopApi("POST", "/api/bots")).body.bot;
    const next = await api("POST", `/api/bots/${source.id}/tasks`, { title: "Active authority task" });
    expect(next.status).toBe(201);
    try {
      const turn = await startInternalFixtureTurn(source.id);
      const liveThread = turn.env.MURAGE_THREAD_ID;
      expect(liveThread).toBe(next.body.task.threadId);
      expect((await fetch(`${BASE}/api/internal/agents?self=${source.id}`, { headers: turn.headers })).status).toBe(200);
      expect.soft((await fetch(`${BASE}/api/internal/agents?self=${other.id}`, { headers: turn.headers })).status).toBe(403);
      expect.soft((await fetch(`${BASE}/api/internal/routines?fromBotId=${source.id}&fromThreadId=${source.threadId}`, { headers: turn.headers })).status).toBe(403);
      expect((await fetch(`${BASE}/api/internal/routines?fromBotId=${source.id}&fromThreadId=${liveThread}`, { headers: turn.headers })).status).toBe(200);
      expect.soft((await fetch(`${BASE}/api/internal/computer-control?botId=${source.id}`, { headers: turn.headers })).status).toBe(403);
      const before = storedMessageCount(liveThread);
      const connector = await fetch(`${BASE}/api/internal/connectors/request`, {
        method: "POST", headers: turn.headers,
        body: JSON.stringify({ botId: source.id, threadId: liveThread, slugs: ["gmail"], resumeKey: "fixture-resume-identity" }),
      });
      expect.soft(connector.status).toBe(403);
      expect.soft(storedMessageCount(liveThread)).toBe(before);
      const exposed = JSON.stringify((await desktopApi("GET", "/api/bots?messages=100")).body);
      expect(exposed).not.toContain(turn.env.MURAGE_COMMS_TOKEN);
      expect(JSON.stringify((await desktopApi("GET", "/api/config")).body)).not.toContain(turn.env.MURAGE_COMMS_TOKEN);
    } finally {
      // The source has two tasks, so a Stop that names no thread is refused (thread_required) and the turn would run on,
      // holding the engine: every later deletion then waits on it and holds new turns back. The bot-level Stop reaches it.
      // The idle poll is part of the test: a turn that keeps running after the Stop fails it (the bots are still deleted).
      await api("POST", `/api/bots/${source.id}/interrupt`, { all: true });
      try {
        await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots
          .find((item: { id: string }) => item.id === source.id)?.busy, { timeout: 10_000 }).toBe(false);
      } finally {
        await desktopApi("DELETE", `/api/bots/${source.id}`);
        await desktopApi("DELETE", `/api/bots/${other.id}`);
      }
    }
  });

  it("rejects forged recursion depth before queueing any delegation", async () => {
    const source = (await desktopApi("POST", "/api/bots")).body.bot;
    const target = (await desktopApi("POST", "/api/bots")).body.bot;
    try {
      const turn = await startInternalFixtureTurn(source.id);
      const before = storedMessageCount(source.threadId);
      for (const depth of [-1, 1, "0", "invalid"]) {
        const response = await fetch(`${BASE}/api/internal/delegate-bot`, {
          method: "POST", headers: turn.headers,
          body: JSON.stringify({ fromBotId: source.id, fromThreadId: source.threadId, toBotId: target.id, message: "must not queue", depth }),
        });
        expect(response.status).toBe(403);
      }
      expect(storedMessageCount(source.threadId)).toBe(before);
      expect((await api("GET", "/api/bots?messages=0")).body.bots.find((bot: { id: string }) => bot.id === target.id)?.busy).toBeFalsy();
    } finally {
      await api("POST", `/api/bots/${source.id}/interrupt`);
      await desktopApi("DELETE", `/api/bots/${target.id}`);
      await desktopApi("DELETE", `/api/bots/${source.id}`);
    }
  });

  it("revokes stopped and replaced generations without revoking the new turn", async () => {
    const bot = (await desktopApi("POST", "/api/bots")).body.bot;
    try {
      const first = await startInternalFixtureTurn(bot.id);
      await stopFixtureTurn(bot.id, first);
      expect((await fetch(`${BASE}/api/internal/agents?self=${bot.id}`, { headers: first.headers })).status).toBe(401);
      const second = await startInternalFixtureTurn(bot.id);
      expect(second.env.MURAGE_COMMS_TOKEN).not.toBe(first.env.MURAGE_COMMS_TOKEN);
      expect((await fetch(`${BASE}/api/internal/agents?self=${bot.id}`, { headers: first.headers })).status).toBe(401);
      expect((await fetch(`${BASE}/api/internal/agents?self=${bot.id}`, { headers: second.headers })).status).toBe(200);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it("revalidates a capability after a delayed HTTP body before creating a card", async () => {
    const bot = (await desktopApi("POST", "/api/bots")).body.bot;
    let held: Awaited<ReturnType<typeof delayedJsonBody>> | undefined;
    try {
      const turn = await startInternalFixtureTurn(bot.id);
      held = await delayedJsonBody("POST", "/api/internal/request-credential", {
        fromBotId: bot.id, fromThreadId: bot.threadId,
        credentialId: "openaiImageApiKey", reason: "must not append after revocation",
      }, turn.headers);
      // Idle is not teardown for the Claude driver: interrupt releases the
      // run as soon as the kill is requested (A2 kept Claude's retained
      // sessions on that contract) and the child closes afterwards. Since
      // STOP1 a user Stop settles as cancelled — turn.completed ok:true
      // "cancelled", no "claude exited … before result" chip — so the
      // fixture's end of teardown is the stopped engine process being gone
      // (stopFixtureTurn) and its terminal fold having recorded the memory
      // outcome "cancelled" (STOP2); measure only after both.
      await stopFixtureTurn(bot.id, turn);
      await expect.poll(() => turnMemoryOutcomes(bot.threadId).at(-1), { timeout: 5_000 }).toBe("cancelled");
      const before = storedMessageCount(bot.threadId);
      const response = await held.finish();
      // MAIN RULING 2026-11-14 INT-CONFLICT-DEFAULT 5be0eafbea over c9db6389b64: a captured writer whose turn retires during the body sends only the fixed terminal denial; early retired-token authentication still returns 401.
      expect(response.status).toBe(409);
      expect(response.body).toBe(LEDGER_REFUSAL_LINE);
      expect(storedMessageCount(bot.threadId)).toBe(before);
      expect((await api("GET", "/api/health")).status).toBe(200);
      expect(await api("GET", "/api/health")).toMatchObject({ status: 200, body: { app: "murage" } });
    } finally {
      held?.close();
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
    }
  });

  // Retired 2026-11-29 (MAIN-RULING q1024-suitefix-d): create-bot from a routine/event turn is refused since v1.0.20 (turn-origin.ts routine => content, outside-authority.ts C5); covered by index.test.ts:996-1261.
  // Review round 3: a synchronous ask in an event run is one action, however many times it is repeated.
  const eventAskRun = async (label: string) => {
    const bot = (await desktopApi("POST", "/api/bots")).body.bot;
    const target = (await desktopApi("POST", "/api/bots", { name: `${label} target` })).body.bot;
    expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { section: `${label} test`, chiefOfStaff: true,
      modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).status).toBe(200);
    expect((await desktopApi("PATCH", `/api/bots/${target.id}`, { section: `${label} test`, modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).status).toBe(200);
    const routineId = (await desktopApi("POST", "/api/routines", { name: `${label} event`, prompt: "__fixture_hold_authority__",
      botId: bot.id, enabled: false, schedule: { type: "daily", time: "10:00", weekdays: [1] } })).body.routine.id as string;
    rmSync(fakeClaudeDump, { force: true });
    const queued = await desktopApi("POST", `/api/routines/${routineId}/run`);
    expect(queued.status).toBe(201);
    const runId = queued.body.run.id as string;
    const first = await readJsonFileWhenReady<{ pid: number; mcpConfig: { mcpServers: { agents: { env: Record<string, string> } } } }>(fakeClaudeDump);
    const env = first.mcpConfig.mcpServers.agents.env;
    const headers = { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}`, "content-type": "application/json" };
    const ask = async (message: string) => {
      const response = await fetch(`${BASE}/api/internal/ask-bot`, { method: "POST", headers,
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: env.MURAGE_THREAD_ID, toBotId: target.id, message, depth: 0 }) });
      return { status: response.status, body: await response.json() as { text?: string; botName?: string; timeout?: boolean; taskId?: string; busy?: boolean; error?: string } };
    };
    const delegate = async (message: string) => {
      const response = await fetch(`${BASE}/api/internal/delegate-bot`, { method: "POST", headers,
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: env.MURAGE_THREAD_ID, toBotId: target.id, message, depth: 0 }) });
      return { status: response.status, body: await response.json() as { taskId?: string; queued?: boolean; message?: string; error?: string } };
    };
    const copies = (token: string): number => {
      const db = new DatabaseSync(join(home, ".murage", "messages.db"), { readOnly: true });
      try { return (db.prepare("SELECT COUNT(*) AS count FROM messages WHERE text LIKE ?").get(`%${token}%`) as { count: number }).count; } finally { db.close(); }
    };
    const handoffAdmissions = () => readRoutinesWithRuns(join(home, ".murage", "routines.json")).runs.find((item: { id: string }) => item.id === runId)
      .eventBudget.admissions.filter((item: { kind: string }) => item.kind === "handoff") as Array<{ id: string; receipt?: string }>;
    const cleanup = async () => {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await api("POST", `/api/bots/${target.id}/interrupt`);
      await desktopApi("POST", `/api/routine-runs/${runId}/cancel`);
      await desktopApi("DELETE", `/api/routines/${routineId}`);
      await desktopApi("DELETE", `/api/bots/${target.id}`);
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
    };
    return { ask, delegate, copies, handoffAdmissions, cleanup };
  };

  it("six identical synchronous asks in one event run reach the peer once, charge once and return the same answer", async () => {
    const run = await eventAskRun("Ledger ask");
    try {
      const token = "ledger-ask-token-7731 __fixture_finish_turn__";
      const firstAsk = await run.ask(`Please confirm ${token}`);
      expect(firstAsk, JSON.stringify(firstAsk.body)).toMatchObject({ status: 200 });
      const answered = firstAsk.body.text;
      expect(answered).toBeTruthy();
      const dispatched = run.copies(token);
      expect(dispatched).toBeGreaterThan(0);
      for (let repeat = 0; repeat < 5; repeat++) {
        const again = await run.ask(`Please confirm ${token}`);
        expect(again.status).toBe(200);
        expect(again.body.text).toBe(`You already asked @${firstAsk.body.botName} this in this run. Their answer: ${answered}`);
      }
      expect(run.copies(token)).toBe(dispatched);
      const admissions = run.handoffAdmissions();
      expect(admissions).toHaveLength(1);
      expect(admissions[0].receipt).toMatch(/^answer:/);
    } finally {
      await run.cleanup();
    }
  });

  it("a synchronous ask that timed out into a task returns that same timeout and task every time it is repeated", async () => {
    const run = await eventAskRun("Ledger timeout");
    try {
      // the peer's turn is held open, so the wait ends and the ask becomes a task
      const message = "Take your time __fixture_hold_authority__";
      const firstAsk = await run.ask(message);
      expect(firstAsk, JSON.stringify(firstAsk.body)).toMatchObject({ status: 200, body: { timeout: true } });
      expect(firstAsk.body.taskId).toBeTruthy();
      for (let repeat = 0; repeat < 3; repeat++) {
        const again = await run.ask(message);
        expect(again.status).toBe(200);
        expect(again.body.timeout).toBe(true);
        expect(again.body.taskId).toBe(firstAsk.body.taskId);
      }
      const admissions = run.handoffAdmissions();
      expect(admissions).toHaveLength(1);
      expect(admissions[0].receipt).toBe(`timeout:${firstAsk.body.taskId}`);
    } finally {
      await run.cleanup();
    }
  }, 90_000);

  it("an event run that repeats the same hand-off gets the first delegation back and queues nothing new", async () => {
    const bot = (await desktopApi("POST", "/api/bots")).body.bot;
    const target = (await desktopApi("POST", "/api/bots", { name: "Repeat target" })).body.bot;
    let routineId = "", runId = "";
    try {
      expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { section: "Event repeat test", chiefOfStaff: true,
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).status).toBe(200);
      expect((await desktopApi("PATCH", `/api/bots/${target.id}`, { section: "Event repeat test" })).status).toBe(200);
      routineId = (await desktopApi("POST", "/api/routines", { name: "Repeat event", prompt: "__fixture_hold_authority__",
        botId: bot.id, enabled: false, schedule: { type: "daily", time: "10:00", weekdays: [1] } })).body.routine.id;
      rmSync(fakeClaudeDump, { force: true });
      const queued = await desktopApi("POST", `/api/routines/${routineId}/run`);
      expect(queued.status).toBe(201); runId = queued.body.run.id;
      const first = await readJsonFileWhenReady<{ pid: number; mcpConfig: { mcpServers: { agents: { env: Record<string, string> } } } }>(fakeClaudeDump);
      const env = first.mcpConfig.mcpServers.agents.env;
      const headers = { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}`, "content-type": "application/json" };
      const hand = async () => {
        const response = await fetch(`${BASE}/api/internal/delegate-bot`, { method: "POST", headers,
          body: JSON.stringify({ fromBotId: bot.id, fromThreadId: env.MURAGE_THREAD_ID, toBotId: target.id, message: "Please pay invoice 7", depth: 0 }) });
        return { status: response.status, body: await response.json() as { taskId?: string; queued?: boolean; error?: string } };
      };
      const firstHand = await hand();
      expect(firstHand, JSON.stringify(firstHand.body)).toMatchObject({ status: 200 });
      expect(firstHand.body.taskId).toBeTruthy();
      for (let repeat = 0; repeat < 5; repeat++) {
        const again = await hand();
        expect(again.status).toBe(200);
        expect(again.body.taskId).toBe(firstHand.body.taskId);
      }
      const stored = readRoutinesWithRuns(join(home, ".murage", "routines.json")).runs.find((item: { id: string }) => item.id === runId);
      const handoffs = stored.eventBudget.admissions.filter((item: { kind: string }) => item.kind === "handoff");
      expect(handoffs).toHaveLength(1);
      expect(handoffs[0].receipt).toBe(`delegation:${firstHand.body.taskId}`);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      if (runId) await desktopApi("POST", `/api/routine-runs/${runId}/cancel`);
      if (routineId) await desktopApi("DELETE", `/api/routines/${routineId}`);
      await desktopApi("DELETE", `/api/bots/${target.id}`);
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
    }
  });

  // Review round 4 #4: the ask and delegate routes read every hand-off receipt the same way.
  it("a hand-off asked and then delegated, in an event run, returns what already happened: nothing runs or is charged a second time", async () => {
    const run = await eventAskRun("Ledger cross");
    try {
      const token = "ledger-cross-token-5521 __fixture_finish_turn__";
      const message = `Please confirm ${token}`;
      const firstAsk = await run.ask(message);
      expect(firstAsk, JSON.stringify(firstAsk.body)).toMatchObject({ status: 200 });
      const dispatched = run.copies(token);
      expect(dispatched).toBeGreaterThan(0);
      const delegated = await run.delegate(message);
      expect(delegated.status, JSON.stringify(delegated.body)).toBe(200);
      expect(delegated.body.message).toBe(`You already asked @${firstAsk.body.botName} this in this run. Their answer: ${firstAsk.body.text}`);
      expect(delegated.body.taskId).toBeUndefined();
      expect(run.copies(token)).toBe(dispatched);
      expect(run.handoffAdmissions()).toHaveLength(1);
    } finally {
      await run.cleanup();
    }
  }, 90_000);

  it("a synchronous ask that timed out into a task, then delegated, returns that same task and starts nothing new", async () => {
    const run = await eventAskRun("Ledger cross timeout");
    try {
      const message = "Take your time, cross __fixture_hold_authority__";
      const firstAsk = await run.ask(message);
      expect(firstAsk, JSON.stringify(firstAsk.body)).toMatchObject({ status: 200, body: { timeout: true } });
      const delegated = await run.delegate(message);
      expect(delegated.status, JSON.stringify(delegated.body)).toBe(200);
      expect(delegated.body.taskId).toBe(firstAsk.body.taskId);
      const admissions = run.handoffAdmissions();
      expect(admissions).toHaveLength(1);
      expect(admissions[0].receipt).toBe(`timeout:${firstAsk.body.taskId}`);
    } finally {
      await run.cleanup();
    }
  }, 90_000);

  it("a Not now on hand-offs covers every later hand-off in the run, whoever it is for, and asks nothing more", async () => {
    const bot = (await desktopApi("POST", "/api/bots")).body.bot;
    const targets = [(await desktopApi("POST", "/api/bots", { name: "Ledger target one" })).body.bot, (await desktopApi("POST", "/api/bots", { name: "Ledger target two" })).body.bot];
    let routineId = "", runId = "";
    try {
      // F33 (server/index.ts ownerPermissionDefault): a bot the owner makes on a fresh install starts at Full access, and Full access
      // runs past the event-run limit card. This case is about that card, so the run's bot is set to Ask first.
      expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { section: "Event ledger test", chiefOfStaff: true, autoApprove: false, fullAccess: false,
        modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } })).status).toBe(200);
      for (const target of targets) expect((await desktopApi("PATCH", `/api/bots/${target.id}`, { section: "Event ledger test" })).status).toBe(200);
      routineId = (await desktopApi("POST", "/api/routines", { name: "Ledger event", prompt: "__fixture_hold_authority__",
        botId: bot.id, enabled: false, schedule: { type: "daily", time: "10:00", weekdays: [1] } })).body.routine.id;
      rmSync(fakeClaudeDump, { force: true });
      const queued = await desktopApi("POST", `/api/routines/${routineId}/run`);
      expect(queued.status).toBe(201); runId = queued.body.run.id;
      // The run's fake engine spawn can pass the 20 s default under a loaded runner: on the fixed rig it failed exactly at that wait on X2, X3,
      // U22 and an X2 base run (20.8 to 23.1 s), and passed in 1 to 11 s at lower load. The wait and this test's own bound allow for it.
      const first = await readJsonFileWhenReady<{ pid: number; mcpConfig: { mcpServers: { agents: { env: Record<string, string> } } } }>(fakeClaudeDump, 60_000);
      const env = first.mcpConfig.mcpServers.agents.env;
      const threadId = env.MURAGE_THREAD_ID;
      const headers = { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}`, "content-type": "application/json" };
      const stored = () => readRoutinesWithRuns(join(home, ".murage", "routines.json")).runs.find((item: { id: string }) => item.id === runId);
      const openLimitCard = async (tool: string) => {
        let card: { card: { requestId: string; subtitle: string } } | undefined;
        await expect.poll(async () => {
          const messages = messageEvidence((await desktopApi("GET", `/api/threads/${threadId}/messages`)).body.messages) as Array<{ card?: { tool?: string; answered?: string } }>;
          card = messages?.find(item => item.card?.tool === tool && !item.card.answered) as typeof card;
          return Boolean(card);
        }).toBe(true);
        return card!;
      };
      // four hand-offs, then a fifth asks, and Not now stops them for the rest of the run, whoever they are for
      const hand = async (target: { id: string }, message: string) => {
        const response = await fetch(`${BASE}/api/internal/delegate-bot`, { method: "POST", headers,
          body: JSON.stringify({ fromBotId: bot.id, fromThreadId: threadId, toBotId: target.id, message, depth: 0 }) });
        return { status: response.status, body: await response.json() as { taskId?: string; error?: string } };
      };
      for (let index = 0; index < 4; index++) expect((await hand(targets[0], `Task ${index}`)).status).toBe(200);
      const fifth = hand(targets[0], "Task 4");
      const handCard = await openLimitCard("more_handoffs");
      expect(handCard.card.subtitle).toContain("Not now stops hand-offs for the rest of this run.");
      expect((await desktopApi("POST", `/api/threads/${threadId}/respond`, { requestId: handCard.card.requestId, behavior: "deny" })).status).toBe(200);
      const refused = await fifth;
      expect(refused.status).toBe(409);
      expect(refused.body.error).toBe("The owner said not now to more hand-offs in this run. Nothing more was handed off. Tell them, and finish what you can yourself.");
      const other = await hand(targets[1], "Something else");
      expect(other.status).toBe(409);
      expect(other.body.error).toMatch(/said not now to more hand-offs/);
      const cardsNow = ((await desktopApi("GET", `/api/threads/${threadId}/messages`)).body.messages as Array<{ card?: { tool?: string } }>).filter(item => item.card?.tool === "more_handoffs");
      expect(cardsNow).toHaveLength(1);
      expect(stored().eventBudget.admissions.filter((item: { kind: string }) => item.kind === "handoff")).toHaveLength(4);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      if (runId) await desktopApi("POST", `/api/routine-runs/${runId}/cancel`);
      if (routineId) await desktopApi("DELETE", `/api/routines/${routineId}`);
      for (const target of targets) await desktopApi("DELETE", `/api/bots/${target.id}`);
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
    }
  }, 120_000);

  it("bounds concurrent creates by the server-owned generation budget", async () => {
    const bot = (await desktopApi("POST", "/api/bots")).body.bot;
    const created: string[] = [];
    try {
      expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, {
        section: "Capability creation budget", chiefOfStaff: true, autoApprove: true,
      })).status).toBe(200);
      const turn = await startInternalFixtureTurn(bot.id);
      const results = await Promise.all(Array.from({ length: 6 }, async (_, index) => {
        const response = await fetch(`${BASE}/api/internal/create-bot`, {
          method: "POST", headers: turn.headers,
          body: JSON.stringify({ fromBotId: bot.id, fromThreadId: bot.threadId,
            name: `Budget operator ${index}`, role: "Research operator", instructions: "Report concise findings." }),
        });
        const body = await response.json() as { id?: string };
        if (body.id) created.push(body.id);
        return response.status;
      }));
      expect(results.filter((status) => status === 201)).toHaveLength(4);
      expect(results.filter((status) => status === 429)).toHaveLength(2);
      expect(created).toHaveLength(4);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      for (const id of created) await desktopApi("DELETE", `/api/bots/${id}`);
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it.each([
    { senderAuto: true, recipientAuto: false, outcome: "holds recipient card despite sender Auto" },
    { senderAuto: false, recipientAuto: true, outcome: "allows recipient request despite sender manual mode" },
  ])("N6 delegated recipient permission $outcome", async ({ senderAuto, recipientAuto }) => {
    const startedAt = Date.now();
    const stage = (name: string) => console.info(`N6 recipientAuto=${recipientAuto} +${Date.now() - startedAt}ms ${name}`);
    stage("create source");
    const source = (await desktopApi("POST", "/api/bots", { name: "N6 sender" })).body.bot;
    stage("create recipient");
    const recipient = (await desktopApi("POST", "/api/bots", { name: "N6 recipient" })).body.bot;
    let permissionClient: import("node:net").Socket | undefined;
    try {
      for (const [bot, autoApprove] of [[source, senderAuto], [recipient, recipientAuto]] as const) {
        stage(bot.id === source.id ? "configure source" : "configure recipient");
        const cwd = join(home, `n6-work-${bot.id}`);
        mkdirSync(cwd);
        expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, {
          modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
          autoApprove, alwaysAllow: [], autoReview: "off", approvePeerComms: false,
          computer: "off", browser: false, composio: false, cwd,
        })).status).toBe(200);
      }
      stage("start source and obtain mounted capability");
      const turn = await startInternalFixtureTurn(source.id);
      stage("queue delegation");
      const queued = await fetch(`${BASE}/api/internal/delegate-bot`, {
        method: "POST", headers: turn.headers,
        body: JSON.stringify({ fromBotId: source.id, fromThreadId: source.threadId,
          toBotId: recipient.id, message: "__fixture_hold_authority__ N6 recipient permission", depth: 0 }),
      });
      expect(queued.status).toBe(200);
      expect(await queued.json()).toMatchObject({ queued: true, taskId: expect.any(String) });
      // Natural source completion is the production queue-drain trigger.
      rmSync(fakeClaudeDump, { force: true });
      writeFileSync(join(home, "finish-fake", String(turn.dump.pid)), "finish");
      stage("await naturally dispatched recipient mount");
      const recipientDump = await readJsonFileWhenReady<typeof turn.dump>(fakeClaudeDump);
      expect(recipientDump.pid).not.toBe(turn.dump.pid);
      const env = recipientDump.mcpConfig.mcpServers.agents.env;
      expect(env.MURAGE_BOT_ID).toBe(recipient.id);
      expect(env.MURAGE_THREAD_ID).toBe(recipient.threadId);
      stage("confirm source settled and recipient active");
      await expect.poll(async () => {
        const state = (await api("GET", "/api/bots?messages=0")).body;
        return [state.bots.find((b: { id: string }) => b.id === source.id)?.busy,
          state.bots.find((b: { id: string }) => b.id === recipient.id)?.busy];
      }).toEqual([false, true]);

      // Speak the real mounted proxy protocol; this is only an approval
      // payload, not a file read or command executed by the fixture.
      const socketArg = recipientDump.mcpConfig.mcpServers.muragebox?.args[1];
      expect(socketArg).toBeTruthy();
      const socketPath = brokerPathFromArgv(socketArg!);
      expect(brokerPathAccepted(socketPath)).toBe(true);
      const { connect } = await import("node:net");
      stage("connect recipient permission broker");
      permissionClient = connect(socketPath!);
      permissionClient.on("error", () => {});
      await once(permissionClient, "connect");
      let received = "";
      permissionClient.on("data", chunk => { received += chunk.toString(); });
      const requestId = `n6-recipient-${recipient.id}`;
      // The Read must sit OUTSIDE the recipient's own folder: a path inside it is allowed by the own-folder rule (decision source
      // own-workspace, "Rule 63") before any Auto or manual verdict, so it would never reach an approval card.
      permissionClient.write(JSON.stringify({ t: "ask", id: requestId, tool: "Read",
        input: { file_path: join(home, "n6-outside-recipient-folder", "N6_SYNTHETIC_PERMISSION_ONLY.txt") } }) + "\n");
      stage("permission sent; await recipient decision");
      const messages = async (id: string) => messageEvidence((await desktopApi("GET", "/api/bots?messages=100")).body.bots
        .find((bot: { id: string }) => bot.id === id).messages) as Array<{
          card?: { requestId?: string; tool?: string; title?: string }; tool?: { name?: string };
        }>;
      // The decision is made once; these polls only wait for it to be
      // written down. The default 1 s poll budget is shorter than one
      // transcript write on a loaded Windows or macOS runner (every other
      // stage here takes 1-4 s there), so it read a slow write as a wrong
      // answer. A wrong answer still fails: the held case asserts nothing
      // came back on the broker, and the allowed case asserts an allow.
      const settle = { timeout: 15_000, interval: 100 };
      if (recipientAuto) {
        await expect.poll(() => received, settle).toContain("\n");
        expect(JSON.parse(received.trim())).toMatchObject({ t: "answer", id: requestId, behavior: "allow" });
        await expect.poll(async () => (await messages(recipient.id))
          .some(message => message.tool?.name?.includes("auto-approved Read")), settle).toBe(true);
        expect((await messages(recipient.id)).some(message => message.card?.requestId === requestId)).toBe(false);
      } else {
        await expect.poll(async () => (await messages(recipient.id))
          .find(message => message.card?.requestId === requestId)?.card, settle)
          .toMatchObject({ requestId, tool: "Read", title: "Approval needed" });
        expect(received).toBe("");
        stage("recipient card held with no answer; send owner deny");
        expect((await desktopApi("POST", `/api/threads/${recipient.threadId}/respond`, { requestId, behavior: "deny" })).status).toBe(200);
        stage("owner deny accepted; await broker reply");
        await expect.poll(() => received, settle).toContain("\n");
        expect(JSON.parse(received.trim())).toMatchObject({ t: "answer", id: requestId, behavior: "deny" });
      }
      stage("verify sender has no recipient approval");
      const senderMessages = await messages(source.id);
      expect(senderMessages.some(message => message.card?.requestId === requestId)).toBe(false);
      expect(senderMessages.some(message => message.tool?.name?.includes("auto-approved Read"))).toBe(false);
      stage("all permission assertions passed");
    } finally {
      stage("cleanup recipient");
      permissionClient?.destroy();
      await api("POST", `/api/bots/${recipient.id}/interrupt`);
      stage("cleanup source");
      await api("POST", `/api/bots/${source.id}/interrupt`);
      stage("delete recipient");
      await desktopApi("DELETE", `/api/bots/${recipient.id}`);
      stage("delete source");
      await desktopApi("DELETE", `/api/bots/${source.id}`);
      stage("cleanup complete");
    }
  });

  it("rejects approval-time reuse after the source provider naturally completes", async () => {
    const source = (await desktopApi("POST", "/api/bots")).body.bot;
    const target = (await desktopApi("POST", "/api/bots")).body.bot;
    let pending: Promise<Response> | undefined;
    const abort = new AbortController();
    try {
      // F33 (server/index.ts ownerPermissionDefault): a bot the owner makes on a fresh install starts at Full access, which waives the
      // peer card (handoff-boundary.ts peerCardWaived). This case is about that card, so the source is set to Ask first.
      expect((await desktopApi("PATCH", `/api/bots/${source.id}`, { approvePeerComms: true, autoApprove: false, fullAccess: false })).status).toBe(200);
      expect((await desktopApi("PATCH", `/api/bots/${target.id}`, { modelSelection: STATE_ONLY_SELECTION })).status).toBe(200);
      const targetMessagesBefore = storedMessageCount(target.threadId);
      const turn = await startInternalFixtureTurn(source.id);
      pending = fetch(`${BASE}/api/internal/ask-bot`, {
        method: "POST", headers: turn.headers, signal: abort.signal,
        body: JSON.stringify({ fromBotId: source.id, fromThreadId: source.threadId,
          toBotId: target.id, message: "needs current source authority", depth: 0 }),
      });
      void pending.catch(() => {});
      let requestId = "";
      await expect.poll(async () => {
        const state = (await desktopApi("GET", "/api/bots?messages=100")).body;
        const card = messageEvidence(state.bots.find((bot: { id: string }) => bot.id === source.id)?.messages)
          .find((message: { card?: { tool?: string; requestId?: string } }) => message.card?.tool === "ask_bot")?.card;
        requestId = card?.requestId ?? "";
        return Boolean(requestId);
      }).toBe(true);
      // Natural completion leaves the awaited human decision distinct from
      // explicit Stop's existing peer-approval cancellation mechanism.
      writeFileSync(join(home, "finish-fake", String(turn.dump.pid)), "finish");
      await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots
        .find((bot: { id: string }) => bot.id === source.id)?.busy).toBe(false);
      await desktopApi("POST", `/api/threads/${source.threadId}/respond`, { requestId, behavior: "allow" });
      const retired = await pending;
      // MAIN RULING 2026-11-14 INT-CONFLICT-DEFAULT c9db6389b64 5be0eafbea: this already-captured writer retired while awaiting approval; require the exact fixed denial, with every no-effect assertion retained.
      expect(retired.status).toBe(409);
      expect(await retired.text()).toBe(LEDGER_REFUSAL_LINE);
      const state = (await desktopApi("GET", "/api/bots?messages=0")).body;
      expect(state.groups.filter((group: { memberIds: string[] }) => group.memberIds.includes(source.id) && group.memberIds.includes(target.id))).toHaveLength(0);
      expect(storedMessageCount(target.threadId)).toBe(targetMessagesBefore);
    } finally {
      abort.abort();
      await pending?.catch(() => {});
      await api("POST", `/api/bots/${source.id}/interrupt`);
      await api("POST", `/api/bots/${target.id}/interrupt`);
      await desktopApi("DELETE", `/api/bots/${target.id}`);
      await desktopApi("DELETE", `/api/bots/${source.id}`);
    }
  });

  it("bounds handoffs and lets a fresh source turn read its historical receipt", async () => {
    const source = (await desktopApi("POST", "/api/bots")).body.bot;
    const target = (await desktopApi("POST", "/api/bots")).body.bot;
    const outsider = (await desktopApi("POST", "/api/bots")).body.bot;
    try {
      const first = await startInternalFixtureTurn(source.id);
      const results = await Promise.all(Array.from({ length: 18 }, async (_, index) => {
        const response = await fetch(`${BASE}/api/internal/delegate-bot`, {
          method: "POST", headers: first.headers,
          body: JSON.stringify({ fromBotId: source.id, fromThreadId: source.threadId,
            toBotId: target.id, message: `Independent handoff ${index}`, depth: 0 }),
        });
        return { status: response.status, body: await response.json() as { taskId?: string } };
      }));
      expect(results.filter((result) => result.body.taskId)).toHaveLength(16);
      expect(results.filter((result) => result.status === 429)).toHaveLength(2);
      const receipt = results.find((result) => result.body.taskId)!.body.taskId!;
      await stopFixtureTurn(source.id, first);
      const second = await startInternalFixtureTurn(source.id);
      const url = `${BASE}/api/internal/delegations/${receipt}?fromBotId=${source.id}&fromThreadId=${source.threadId}&wait_ms=0`;
      expect((await fetch(url, { headers: first.headers })).status).toBe(401);
      const historical = await fetch(url, { headers: second.headers });
      expect(historical.status).toBe(200);
      expect(await historical.json()).toHaveProperty("status");
      const other = await startInternalFixtureTurn(outsider.id);
      const foreign = await fetch(`${BASE}/api/internal/delegations/${receipt}?fromBotId=${outsider.id}&fromThreadId=${outsider.threadId}&wait_ms=0`, { headers: other.headers });
      expect(foreign.status).toBe(403);
      expect(await foreign.json()).not.toHaveProperty("result");
      const unknown = await fetch(`${BASE}/api/internal/delegations/unknown-fixture-task?fromBotId=${source.id}&fromThreadId=${source.threadId}&wait_ms=0`, { headers: second.headers });
      // no record of that id: this one check is answered, and the turn that asked still holds its authority
      expect(unknown.status).toBe(404);
      expect((await unknown.json() as { error: string }).error).toContain("unknown task id");
      expect((await fetch(url, { headers: second.headers })).status).toBe(200);
      expect((await api("GET", "/api/bots?messages=0")).body.bots.find((bot: { id: string }) => bot.id === source.id)?.busy).toBe(true);
      expect((await api("GET", "/api/health")).status).toBe(200);
    } finally {
      await api("POST", `/api/bots/${source.id}/interrupt`);
      await api("POST", `/api/bots/${target.id}/interrupt`);
      await api("POST", `/api/bots/${outsider.id}/interrupt`);
      await desktopApi("DELETE", `/api/bots/${outsider.id}`);
      await desktopApi("DELETE", `/api/bots/${target.id}`);
      await desktopApi("DELETE", `/api/bots/${source.id}`);
    }
  });

  it("revokes room-member authority when its room stops", async () => {
    const bot = (await desktopApi("POST", "/api/bots")).body.bot;
    const room = (await api("POST", "/api/groups", {
      name: "Identity room stop", memberIds: [bot.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } },
    })).body.group;
    try {
      const turn = await startInternalFixtureTurn(bot.id, room.id);
      expect(turn.env.MURAGE_THREAD_ID).toBe(room.threadId);
      expect((await fetch(`${BASE}/api/internal/agents?self=${bot.id}`, { headers: turn.headers })).status).toBe(200);
      expect(await api("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId })).toMatchObject({ status: 200, body: { unconfirmed: true } });
      expect((await fetch(`${BASE}/api/internal/agents?self=${bot.id}`, { headers: turn.headers })).status).toBe(200);
      const stopped = await desktopApi("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
      expect(stopped.status).toBe(200);
      expect(stopped.body.unconfirmed).not.toBe(true);
      expect((await fetch(`${BASE}/api/internal/agents?self=${bot.id}`, { headers: turn.headers })).status).toBe(401);
    } finally {
      await desktopApi("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
      await desktopApi("DELETE", `/api/groups/${room.id}`);
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
    }
  });

  it.each(["delete", "model", "reload"] as const)("revokes authority on %s before a retired proxy can act", async (action) => {
    const bot = (await desktopApi("POST", "/api/bots")).body.bot;
    try {
      const turn = await startInternalFixtureTurn(bot.id);
      if (action === "model" || action === "delete") {
        // Changing an active model, or deleting a bot with a running thread
        // (N7, 05cce991), is deliberately refused; it must leave the current
        // grant valid. Stop first, then apply the actual change.
        const refused = action === "model"
          ? await desktopApi("PATCH", `/api/bots/${bot.id}`, { modelSelection: STATE_ONLY_SELECTION })
          : await desktopApi("DELETE", `/api/bots/${bot.id}`);
        expect(refused.status).toBe(409);
        expect((await fetch(`${BASE}/api/internal/agents?self=${bot.id}`, { headers: turn.headers })).status).toBe(200);
        expect(await api("POST", `/api/bots/${bot.id}/interrupt`)).toMatchObject({ status: 200, body: { unconfirmed: true } });
        expect((await fetch(`${BASE}/api/internal/agents?self=${bot.id}`, { headers: turn.headers })).status).toBe(200);
        const stopped = await desktopApi("POST", `/api/bots/${bot.id}/interrupt`);
        expect(stopped.status).toBe(200);
        expect(stopped.body.unconfirmed).not.toBe(true);
        await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots
          .find((candidate: { id: string }) => candidate.id === bot.id)?.busy,
        { timeout: 5_000 }).toBe(false);
      }
      const response = action === "delete"
        ? await desktopApi("DELETE", `/api/bots/${bot.id}`)
        : action === "model"
          ? await desktopApi("PATCH", `/api/bots/${bot.id}`, { modelSelection: STATE_ONLY_SELECTION })
          : await desktopApi("PATCH", "/api/instances/claude", { cli: FAKE_CLAUDE_CLI });
      expect(response.status).toBe(200);
      expect((await fetch(`${BASE}/api/internal/agents?self=${bot.id}`, { headers: turn.headers })).status).toBe(401);
    } finally {
      await desktopApi("POST", `/api/bots/${bot.id}/interrupt`);
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
    }
  });
});
