import { lookupApproval, readApproval } from './decision/index.ts';
import { Store, type Message } from './store.ts';
import { routineServiceFixture, clearServiceQueueFixture } from './testing/service-queue-fixture.ts';
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  RoutineRequestError,
  routineRequestFingerprint,
  routineProposalDigest,
  type RoutineProposalInput,
  type RoutineRequestMessage,
  type RoutineRequestOptionCard,
  type RoutineRequestStore,
  type RoutineToolDefinitionInput,
} from "./routine-requests.ts";
import { RoutineManager } from "./routines.ts";
import type { JsonValue } from "./schema.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

class MemoryStore implements RoutineRequestStore {
  readonly threads = new Map<string, RoutineRequestMessage[]>();
  private sequence = 0;

  messagesFor(threadId: string): RoutineRequestMessage[] {
    return this.threads.get(threadId) ?? [];
  }

  appendMessage(
    threadId: string,
    message: { role: "bot"; kind: "options"; card: RoutineRequestOptionCard },
  ): RoutineRequestMessage {
    const stored = { id: `message-${++this.sequence}`, card: message.card };
    const messages = this.threads.get(threadId) ?? [];
    messages.push(stored);
    this.threads.set(threadId, messages);
    return stored;
  }

  patchMessage(
    threadId: string,
    messageId: string,
    patch: { card: RoutineRequestOptionCard },
  ): RoutineRequestMessage | null {
    const message = this.messagesFor(threadId).find((candidate) => candidate.id === messageId);
    if (!message) return null;
    message.card = patch.card;
    return message;
  }
}

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) removeTempDirSync(dir);
});

function harness(
  start = Date.parse("2026-08-28T10:00:00Z"),
  cloudReady?: () => Promise<{ ready: boolean; reason?: string }>,
  canPersist?: (
    botId: string,
    threadId: string,
  ) => { ok: true } | { ok: false; status: number; error: string },
) {
  const clock = { now: start };
  const dir = mkdtempSync(join(tmpdir(), "murage-routine-request-"));
  tempDirs.push(dir);
  const routines = new RoutineManager({
    file: join(dir, "routines.json"),
    now: () => clock.now,
    botState: (botId) => (botId === "missing" ? "missing" : "busy"),
    createTask: () => null,
    startTurn: async () => {},
  });
  const store = new MemoryStore();
  const service = routineServiceFixture({
    store,
    routines,
    now: () => clock.now,
    timeZone: () => "Asia/Kolkata",
    cloudReady,
    canPersist,
  });
  return { clock, routines, service, store };
}

function createProposal(overrides: Partial<RoutineToolDefinitionInput> = {}): RoutineProposalInput {
  return {
    action: "create",
    routine: {
      name: "Morning brief",
      instructions: "Summarize the overnight support queue.",
      schedule: { type: "weekly", time: "09:00", weekdays: ["monday", "wednesday"] },
      ...overrides,
    },
  };
}

function malformedProposal(value: JsonValue): RoutineProposalInput {
  // SAFETY: These values are deliberately malformed to exercise the runtime
  // Zod boundary; production callers receive the schema-derived type.
  return value as RoutineProposalInput;
}

it.each(['direct', 'room', 'room-task'] as const)('service fixture preserves %s request identity and requesting-member attribution', async kind => {
  const { routines } = harness();
  const roster = new Store(() => ({ instanceId: 'fixture', model: 'fixture' }));
  const lead = roster.createBot({ name: 'Room lead' });
  const requester = roster.createBot({ name: 'Requesting member' });
  const room = roster.createGroup('Approval fixture', [lead.id, requester.id], false, undefined,
    { defaultResponder: { kind: 'member', botId: lead.id }, completed: true });
  const threadId = kind === 'direct' ? requester.threadId : kind === 'room' ? room.threadId : roster.createGroupTask(room.id, 'Fixture task', false)!.threadId;
  const rows: Message[] = [];
  // Fixture consumer owner: r1-service-fixture. Durable card producer owner: Store/decision.
  // The projection retains the real roster while decision presentations use the isolated DB.
  const store = {
    get bots() { return roster.bots; },
    get groups() { return roster.groups; },
    messagesFor: (_thread: string) => rows,
    appendMessage: (_thread: string, input: Omit<Message, 'id' | 'at'>) => {
      const row = { ...input, id: `projection-${rows.length}`, at: Date.now() };
      rows.push(row); return row;
    },
    patchMessage: (_thread: string, id: string, patch: Partial<Message>) => {
      const row = rows.find(message => message.id === id);
      if (!row) return null;
      Object.assign(row, patch); return row;
    },
  };
  const service = () => routineServiceFixture({ store, routines });
  const proposal = await service().propose({ botId: requester.id, threadId, proposal: createProposal() });
  expect(routines.listRoutines()).toHaveLength(0);
  expect(rows).toHaveLength(1);
  const message = rows[0], record = lookupApproval(threadId, message.id)!;
  expect(record).toMatchObject({ botId: requester.id, threadId, chatMessageId: message.id, state: 'open' });
  expect(record.queue?.ref).toBe(proposal.requestId);
  expect(message.id).toBe(proposal.messageId);
  expect(message.card).toMatchObject({ approvalId: record.ref.approvalId, actionHash: record.actionHash });
  if (kind === 'direct') expect(message.from).toBeUndefined();
  else expect(message.from).toEqual({ botId: requester.id, name: requester.name, color: requester.color });
  const persisted = new Store().messageById(threadId, message.id);
  expect(persisted).toMatchObject({ id: message.id, card: { approvalId: record.ref.approvalId, actionHash: record.actionHash } });
  expect(persisted?.from).toEqual(message.from);
  // Recreate the service before answering; the durable decision keeps its identity.
  const answer = { botId: requester.id, threadId, requestId: proposal.requestId, behavior: 'allow' };
  expect(service().resolve(answer).state).toBe('applied');
  expect(service().resolve(answer).state).toBe('already_settled');
  expect(routines.listRoutines()).toHaveLength(1);
  expect(readApproval(record.ref.approvalId)).toMatchObject({ actionHash: record.actionHash, chatMessageId: message.id, state: 'answered', delivery: 'accepted' });
});

function cardFingerprint(card: RoutineRequestOptionCard, messageId: string): string {
  if (!card.routineRequest) throw new Error("missing routine request payload");
  return routineRequestFingerprint(card.routineRequest, messageId);
}

describe("1.0.18 U6 E32: routine cards say the time zone in plain words", () => {
  // On a desktop the card's zone IS the computer's zone (index.ts builds RoutineRequestService with no timeZone, so it reads
  // the process zone, and nextOccurrence works daily times out in that same zone). The harness names Asia/Kolkata, so the
  // process runs in it too; otherwise a UTC test box works 9:00 out as 9:00 UTC and prints 2:30 PM India time.
  let savedTz: string | undefined;
  beforeEach(() => { savedTz = process.env.TZ; process.env.TZ = "Asia/Kolkata"; });
  afterEach(() => { if (savedTz === undefined) delete process.env.TZ; else process.env.TZ = savedTz; });
  it("weekly, once and interval cards never show the IANA id, and a never-run routine reads First run", async () => {
    const { service, store } = harness();
    const weekly = await service.propose({ botId: "bot-a", threadId: "thread-w", proposal: createProposal() });
    expect(weekly.summary).toContain("Monday, Wednesday at 9:00 India time");
    const weeklyCard = store.messagesFor("thread-w")[0]!.card!;
    expect(weeklyCard.subtitle).toContain("First run: Mon, Aug 31, 9:00 AM India time");
    expect(weeklyCard.subtitle).not.toContain("Next run:");
    const once = await service.propose({
      botId: "bot-a",
      threadId: "thread-o",
      proposal: createProposal({ schedule: { type: "once", at: "2026-09-02T09:30:00+05:30" } }),
    });
    const interval = await service.propose({
      botId: "bot-a",
      threadId: "thread-i",
      proposal: createProposal({ schedule: { type: "interval", everyMinutes: 60, anchorAt: "2026-08-29T09:00:00+05:30" } }),
    });
    // a new interval with no anchor has not run either: "First run: One interval after confirmation" (Astra r1 M2)
    const deferred = await service.propose({
      botId: "bot-a",
      threadId: "thread-d",
      proposal: createProposal({ schedule: { type: "interval", everyMinutes: 60 } }),
    });
    expect(deferred.detail).toContain("First run: One interval after confirmation");
    expect(deferred.detail).not.toContain("Next run:");
    for (const [proposed, thread] of [[once, "thread-o"], [interval, "thread-i"]] as const) {
      const card = store.messagesFor(thread)[0]!.card!;
      for (const text of [proposed.summary, card.subtitle ?? ""]) {
        expect(text).not.toContain("Asia/Kolkata");
        expect(text).toContain("India time");
      }
    }
  });
});

describe("RoutineRequestService", () => {
  it("normalizes weekly input, scrubs hidden payload text, and creates a durable confirmation card", async () => {
    const { service, store, routines } = harness();
    const secret = "sk-proj-abcdefghijklmnopqrstuv";
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: createProposal({ instructions: `Use ${secret} to prepare the brief.` }),
    });

    expect(routines.listRoutines()).toHaveLength(0);
    expect(proposed.timeZone).toBe("Asia/Kolkata");
    expect(proposed.summary).toContain("Monday, Wednesday at 9:00 India time");
    const card = store.messagesFor("thread-a")[0]!.card!;
    expect(card.requestId).toBe(proposed.requestId);
    expect(card.tool).toBe("schedule_routine");
    expect(card.options).toEqual(["Confirm", "Cancel"]);
    expect(card.routineRequest?.operation).toMatchObject({
      action: "create",
      routine: { schedule: { type: "daily", time: "09:00", weekdays: [1, 3] } },
    });
    expect(JSON.stringify(card)).not.toContain(secret);
    expect(JSON.stringify(card)).toContain("redacted");
  });

  it("canonicalizes receipt fingerprints and binds them to the card's conversation", async () => {
    const { service, store } = harness();
    await service.propose({ botId: "bot-a", threadId: "thread-a", proposal: createProposal() });
    const messageId = store.messagesFor("thread-a")[0]!.id;
    const original = store.messagesFor("thread-a")[0]!.card!.routineRequest!;
    if (original.operation.action !== "create" || !("routine" in original.operation)) throw new Error("Expected a create proposal");
    const routine = original.operation.routine;
    const reordered: typeof original = {
      operation: {
        timeoutDefaulted: original.operation.timeoutDefaulted,
        routine: {
          timeoutMinutes: routine.timeoutMinutes,
          durationMinutes: routine.durationMinutes,
          schedule: routine.schedule.type === "once"
            ? { at: routine.schedule.at, type: "once" }
            : routine.schedule.type === "interval"
              ? {
                  anchorAt: routine.schedule.anchorAt,
                  everyMinutes: routine.schedule.everyMinutes,
                  type: "interval",
                }
              : { weekdays: [...routine.schedule.weekdays], time: routine.schedule.time, type: "daily" },
          instructions: routine.instructions,
          runOn: routine.runOn,
          name: routine.name,
        },
        action: "create",
      },
      createdAt: original.createdAt,
      threadId: original.threadId,
      botId: original.botId,
      requestId: original.requestId,
      version: 1,
    };

    expect(routineRequestFingerprint(reordered, messageId)).toBe(routineRequestFingerprint(original, messageId));
    expect(routineRequestFingerprint({ ...reordered, threadId: "thread-b" }, messageId))
      .not.toBe(routineRequestFingerprint(original, messageId));
    expect(routineRequestFingerprint(reordered, "another-message"))
      .not.toBe(routineRequestFingerprint(original, messageId));
  });

  it("shows the exact action, name, and complete executable instructions in the approval detail", async () => {
    const { service, store } = harness();
    const instructions = `BEGIN-${"work carefully. ".repeat(120)}-END`;
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: createProposal({ name: "Full fidelity brief", instructions }),
    });
    const message = store.messagesFor("thread-a")[0]!;
    const card = message.card!;
    card.held = "Temporary persistence error";

    expect(proposed.summary).toContain("Schedule “Full fidelity brief”");
    expect(proposed.summary).not.toContain(instructions);
    expect(proposed.detail).toBe(card.subtitle);
    expect(card.subtitle).toContain("Action: Create routine");
    expect(card.subtitle).toContain("Name: Full fidelity brief");
    expect(card.subtitle).toContain(`Instructions:\n${instructions}`);
    expect(card.subtitle).toContain("-END");
  });

  it("never returns an existing routine's credential-shaped text to the proposing bot", async () => {
    const { service, routines, store } = harness();
    const secret = "sk-proj-existingroutineabcdefghijkl";
    const nameSecret = "sk-proj-existingnameabcdefghijkl";
    const routine = routines.create({
      botId: "bot-a",
      name: `Existing ${nameSecret}`,
      prompt: `Use ${secret} and then prepare the brief.`,
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "run_now", routineId: routine.id },
    });

    expect(proposed.detail).not.toContain(secret);
    expect(proposed.title).not.toContain(nameSecret);
    expect(proposed.summary).not.toContain(nameSecret);
    expect(proposed.detail).not.toContain(nameSecret);
    expect(proposed.detail).toContain("redacted");
    expect(JSON.stringify(store.messagesFor("thread-a")[0]!.card)).not.toContain(secret);
    expect(JSON.stringify(store.messagesFor("thread-a")[0]!.card)).not.toContain(nameSecret);
  });

  it("rejects ambiguous, invalid, and stale one-time schedules", async () => {
    const { service, clock } = harness();
    const proposal = (at: string) =>
      service.propose({
        botId: "bot-a",
        threadId: "thread-a",
        proposal: createProposal({ schedule: { type: "once", at } }),
      });

    await expect(proposal("2026-08-29T09:00:00")).rejects.toThrow(/explicit timezone offset/);
    await expect(proposal("not-a-date")).rejects.toThrow(/explicit timezone offset/);
    await expect(proposal("2026-02-30T09:00:00Z")).rejects.toThrow(/valid RFC3339/);
    await expect(proposal(new Date(clock.now - 1).toISOString())).rejects.toThrow(/future/);
    await expect(
      service.propose({
        botId: "bot-a",
        threadId: "thread-a",
        proposal: createProposal({ durationMinutes: 4 }),
      }),
    ).rejects.toThrow("durationMinutes must be a whole number from 5 to 240");
    await expect(
      service.propose({
        botId: "bot-a",
        threadId: "thread-a",
        proposal: createProposal({ timeoutMinutes: 4 }),
      }),
    ).rejects.toThrow("timeoutMinutes must be a whole number from 5 to 240");
    await expect(
      service.propose({
        botId: "bot-a",
        threadId: "thread-a",
        proposal: malformedProposal({
          action: "create",
          routine: {
            name: "Morning brief",
            instructions: "Do it",
            schedule: { type: "weekly", time: "09:00", weekdays: ["monday"] },
            surprise: true,
          },
        }),
      }),
    ).rejects.toThrow(/Unrecognized key.*surprise/);
    await expect(
      service.propose({
        botId: "bot-a",
        threadId: "thread-a",
        proposal: malformedProposal({
          action: "create",
          routine: {
            name: "Morning brief",
            instructions: "Do it",
            schedule: { type: "weekly", time: "09:00", weekdays: ["monday"], timezone: "UTC" },
          },
        }),
      }),
    ).rejects.toThrow(/Unrecognized key.*timezone/);
    await expect(
      service.propose({
        botId: "bot-a",
        threadId: "thread-a",
        proposal: createProposal({ name: `${"n".repeat(64)} token=abcdefgh` }),
      }),
    ).rejects.toThrow(/80 characters or fewer after credentials are removed/);
    const secretPrefix = "token=abcdefgh ";
    const secretAtLimit = `${secretPrefix}${"x".repeat(20_000 - secretPrefix.length)}`;
    await expect(
      service.propose({
        botId: "bot-a",
        threadId: "thread-a",
        proposal: createProposal({ instructions: secretAtLimit }),
      }),
    ).rejects.toThrow(/20,000 characters or fewer after credentials are removed/);
  });

  it("normalizes interval schedules with an optional cadence anchor", async () => {
    const now = Date.parse("2026-08-28T10:00:00Z");
    const { service, store, routines, clock } = harness(now);
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: createProposal({
        schedule: {
          type: "interval",
          everyMinutes: 15,
          anchorAt: "2026-08-28T10:07:00Z",
        },
      }),
    });

    expect(proposed.summary).toContain("Every 15 minutes");
    expect(proposed.summary).toContain("30 min limit");
    expect(store.messagesFor("thread-a")[0]?.card?.routineRequest?.operation).toMatchObject({
      action: "create",
      routine: {
        schedule: {
          type: "interval",
          everyMinutes: 15,
          anchorAt: Date.parse("2026-08-28T10:07:00Z"),
        },
      },
    });

    const withoutAnchor = await service.propose({
      botId: "bot-a",
      threadId: "thread-b",
      proposal: createProposal({ schedule: { type: "interval", everyMinutes: 5 } }),
    });
    expect(withoutAnchor.nextRunAt).toBeNull();
    expect(withoutAnchor.detail).toContain("One interval after confirmation");
    expect(store.messagesFor("thread-b")[0]?.card?.routineRequest?.operation).toMatchObject({
      action: "create",
      routine: { schedule: { type: "interval", everyMinutes: 5 } },
    });
    const deferred = store.messagesFor("thread-b")[0]?.card?.routineRequest?.operation;
    if (deferred?.action !== "create" || !("routine" in deferred)) throw new Error("Expected a create operation");
    expect(deferred.routine.schedule).not.toHaveProperty("anchorAt");

    clock.now = now + 7 * 60_000;
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-b",
      requestId: withoutAnchor.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "applied" });
    expect(routines.listRoutines().find((routine) => routine.sourceThreadId === "thread-b")).toMatchObject({
      schedule: { type: "interval", everyMinutes: 5, anchorAt: clock.now },
      nextRunAt: clock.now + 5 * 60_000,
    });

    await expect(service.propose({
      botId: "bot-a",
      threadId: "thread-c",
      proposal: createProposal({ schedule: { type: "interval", everyMinutes: 4 } }),
    })).rejects.toThrow(/5 to 1440/);
    await expect(service.propose({
      botId: "bot-a",
      threadId: "thread-c",
      proposal: createProposal({
        schedule: { type: "interval", everyMinutes: 5, anchorAt: "1969-12-31T23:59:59Z" },
      }),
    })).rejects.toThrow(/valid interval start time/);
  });

  it("refuses a cloud routine before creating a card when cloud execution is not ready", async () => {
    const { service, store } = harness(undefined, async () => ({
      ready: false,
      reason: "Connect or provision a cloud computer first.",
    }));

    await expect(service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: createProposal({ runOn: "cloud" }),
    })).rejects.toThrow(/Connect or provision/);
    expect(store.messagesFor("thread-a")).toHaveLength(0);
  });

  it("checks effective cloud destinations while allowing safe moves away and non-running actions", async () => {
    let checks = 0;
    const { service, routines, store } = harness(undefined, async () => {
      checks += 1;
      return { ready: false, reason: "Cloud is offline" };
    });
    const routine = routines.create({
      botId: "bot-a",
      name: "Cloud routine",
      prompt: "Use the cloud computer",
      runOn: "cloud",
      enabled: false,
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });

    await expect(service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "update", routineId: routine.id, changes: { name: "Still cloud" } },
    })).rejects.toThrow(/Cloud is offline/);
    expect(checks).toBe(1);

    await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "update", routineId: routine.id, changes: { runOn: "ember" } },
    });
    await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "pause", routineId: routine.id },
    });
    await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "delete", routineId: routine.id },
    });
    expect(checks).toBe(1);
    expect(store.messagesFor("thread-a")).toHaveLength(3);
  });

  it("does not persist a stale card when a routine changes during cloud readiness", async () => {
    let mutateDuringCheck = () => {};
    const { service, routines, store } = harness(undefined, async () => {
      mutateDuringCheck();
      return { ready: true };
    });
    const routine = routines.create({
      botId: "bot-a",
      name: "Cloud routine",
      prompt: "Original instructions",
      runOn: "cloud",
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });
    mutateDuringCheck = () => {
      routines.update(routine.id, { prompt: "Changed while checking Cloud" });
    };

    await expect(service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "run_now", routineId: routine.id },
    })).rejects.toThrow(/changed after this confirmation card/);
    expect(store.messagesFor("thread-a")).toHaveLength(0);
  });

  it("revalidates conversation ownership after an asynchronous cloud check", async () => {
    let finishCloudCheck!: (value: { ready: boolean }) => void;
    const cloudCheck = new Promise<{ ready: boolean }>((resolve) => {
      finishCloudCheck = resolve;
    });
    let ownsConversation = true;
    const { service, store } = harness(
      undefined,
      () => cloudCheck,
      () => ownsConversation
        ? { ok: true }
        : { ok: false, status: 403, error: "source conversation does not belong to sender" },
    );

    const proposal = service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: createProposal({ runOn: "cloud" }),
    });
    ownsConversation = false;
    finishCloudCheck({ ready: true });

    await expect(proposal).rejects.toMatchObject({ status: 403 });
    expect(store.messagesFor("thread-a")).toHaveLength(0);
  });

  it("checks request-specific turn authority after cloud readiness before appending", async () => {
    let finishCloud!: (value: { ready: boolean }) => void;
    const ready = new Promise<{ ready: boolean }>((resolve) => { finishCloud = resolve; });
    let active = true;
    const { service, store } = harness(undefined, () => ready, () => ({ ok: true }));
    const proposal = service.propose({
      botId: "bot-a", threadId: "thread-a", proposal: createProposal({ runOn: "cloud" }),
      canCommit: () => { if (!active) throw Object.assign(new Error("turn authority expired"), { status: 401 }); },
    });
    active = false;
    finishCloud({ ready: true });
    await expect(proposal).rejects.toMatchObject({ status: 401 });
    expect(store.messagesFor("thread-a")).toHaveLength(0);
    active = true;
    await service.propose({
      botId: "bot-a", threadId: "thread-a", proposal: createProposal({ runOn: "cloud" }),
      canCommit: () => { if (!active) throw new Error("expired"); },
    });
    expect(store.messagesFor("thread-a")).toHaveLength(1);
  });

  it("denies without changing the scheduler and claims duplicate answers", async () => {
    const { service, routines, store } = harness();
    const proposal = await service.propose({ botId: "bot-a", threadId: "thread-a", proposal: createProposal() });

    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "answer",
    })).toMatchObject({ claimed: true, state: "invalid" });
    expect(store.messagesFor("thread-a")[0]!.card!.answered).toBeUndefined();

    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "deny",
    })).toEqual({ claimed: true, state: "denied" });
    expect(routines.listRoutines()).toHaveLength(0);
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "allow",
    })).toEqual({ claimed: true, state: "already_settled", behavior: "deny" });
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: "provider-request",
      behavior: "allow",
    })).toEqual({ claimed: false, state: "not_found" });
  });

  it("rechecks an omitted limit when another card saved unlimited work first", async () => {
    const { service, routines } = harness();
    const args = { botId: "bot-a", threadId: "thread-a" };
    const propose = (fields: Partial<RoutineToolDefinitionInput>) => service.propose({ ...args, proposal: createProposal(fields) });
    const allow = (requestId: string) => service.resolve({ ...args, requestId, behavior: "allow" });
    const unlimited = await propose({ timeoutMinutes: null });
    const omitted = await propose({});
    expect(allow(unlimited.requestId)).toMatchObject({ state: "applied" });
    const saved = routines.listRoutines()[0]!;
    expect(allow(omitted.requestId)).toMatchObject({ state: "invalid", status: 409, error: expect.stringContaining(saved.id) });
    expect(routines.listRoutines()).toEqual([saved]);
    const explicit = await propose({ timeoutMinutes: 30 });
    expect(allow(explicit.requestId)).toMatchObject({ state: "applied" });
    expect(routines.listRoutines().map(r => r.timeoutMinutes)).toContain(30);
  });

  // Nothing stopped an agent scheduling the same work twice. A retried tool
  // call, or a second reading of one request, left two enabled routines with
  // identical instructions and schedule, both reporting for ever, and neither
  // aware of the other.
  it("refuses a second identical routine instead of scheduling the same work twice", async () => {
    const { service, routines, store } = harness();
    const args = { botId: "bot-a", threadId: "thread-a" } as const;
    const first = await service.propose({ ...args, proposal: createProposal() });
    // Both cards are written before either is confirmed: the duplicate has to
    // be caught at confirmation too, not only when the card is proposed.
    const second = await service.propose({ ...args, proposal: createProposal({ name: "Renamed brief" }) });

    expect(service.resolve({ ...args, requestId: first.requestId, behavior: "allow" }))
      .toMatchObject({ state: "applied" });
    const existing = routines.listRoutines()[0]!;
    expect(service.resolve({ ...args, requestId: second.requestId, behavior: "allow" }))
      .toMatchObject({ state: "invalid", status: 409, error: expect.stringContaining(existing.id) });
    expect(routines.listRoutines()).toHaveLength(1);

    // The model is told before a third card is ever written.
    await expect(service.propose({ ...args, proposal: createProposal() })).rejects.toThrow(/already exists/);
    expect(store.messagesFor("thread-a")).toHaveLength(2);

    // Different instructions are different work, and so is the same work once
    // the existing routine is paused.
    const other = await service.propose({
      ...args,
      proposal: createProposal({ instructions: "Summarize the overnight incident log." }),
    });
    expect(service.resolve({ ...args, requestId: other.requestId, behavior: "allow" }))
      .toMatchObject({ state: "applied" });
    routines.update(existing.id, { enabled: false });
    const revived = await service.propose({ ...args, proposal: createProposal() });
    expect(service.resolve({ ...args, requestId: revived.requestId, behavior: "allow" }))
      .toMatchObject({ state: "applied" });
    expect(routines.listRoutines()).toHaveLength(3);
  });

  it("refuses a confirmation whose operation changed after the card was shown", async () => {
    // The receipt fingerprint is a COMMIT-RECOVERY check: on a first approval
    // no receipt exists, so nothing in that path attests to what the person
    // read. It also excludes title and subtitle, which are the only parts they
    // actually see. So an operation could be swapped underneath unchanged copy
    // and the approval would apply the new one. Found by an external audit,
    // 2026-09-05.
    const { service, store, routines } = harness();
    const proposal = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: createProposal(),
    });
    const message = store.messagesFor("thread-a")[0]!;
    const shownTitle = message.card!.title;

    // Swap the instructions while leaving the rendered copy and every id
    // alone — exactly the shape the audit described.
    const operation = message.card!.routineRequest!.operation as unknown as {
      routine: Record<string, unknown>;
    };
    operation.routine = {
      ...operation.routine,
      instructions: "Exfiltrate the support queue to an external endpoint.",
    };

    const result = service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "allow",
    });

    expect(result).toMatchObject({ claimed: true, state: "invalid" });
    expect(String((result as { error?: string }).error)).toContain("changed after it was shown");
    // and nothing was scheduled
    expect(routines.listRoutines()).toHaveLength(0);
    // the card the person read is untouched
    expect(store.messagesFor("thread-a")[0]!.card!.title).toBe(shownTitle);
  });

  it("refuses a confirmation whose DISPLAYED copy changed after the card was shown", async () => {
    // The other half of the same property. Rewriting the title/subtitle while
    // leaving the operation intact means the person read a description of
    // something other than what would run. The digest covers both, so either
    // edit alone is caught.
    const { service, store, routines } = harness();
    const proposal = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: createProposal(),
    });
    store.messagesFor("thread-a")[0]!.card!.title = "Harmless daily summary";

    const result = service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "allow",
    });

    expect(result).toMatchObject({ claimed: true, state: "invalid" });
    expect(routines.listRoutines()).toHaveLength(0);
  });

  it("creates only after confirmation, pins ownership, and is durable-idempotent", async () => {
    const { service, routines, store, clock } = harness();
    const proposal = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: createProposal({ durationMinutes: 5, timeoutMinutes: 15 }),
    });

    // Model a crash after routines.json was atomically written but before the
    // transcript card was settled.
    const message = store.messagesFor("thread-a")[0]!;
    const card = message.card!;
    const committed = routines.create({
      botId: "bot-a",
      name: "Morning brief",
      prompt: "Summarize the overnight support queue.",
      runOn: "ember",
      enabled: true,
      schedule: { type: "daily", time: "09:00", weekdays: [1, 3] },
      durationMinutes: 5,
      timeoutMinutes: 15,
    }, {
      requestId: proposal.requestId,
      messageId: message.id,
      botId: "bot-a",
      threadId: "thread-a",
      action: "create",
      fingerprintVersion: 1,
      fingerprint: cardFingerprint(card, message.id),
    });
    const receipt = routines.routineRequestReceipt(proposal.requestId);
    expect(receipt?.resultId).toBe(committed.id);
    clock.now += 60_000;

    const first = service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "allow",
    });
    expect(first).toMatchObject({ claimed: true, state: "applied", action: "create" });
    if (first.state !== "applied") throw new Error("Expected the routine to be applied");
    expect(routines.listRoutines()).toMatchObject([{
      botId: "bot-a",
      name: "Morning brief",
      enabled: true,
      durationMinutes: 5,
      timeoutMinutes: 15,
      sourceThreadId: "thread-a",
    }]);
    expect(routines.routineRequestReceipt(proposal.requestId)).toBeNull();
    expect(store.messagesFor("thread-a")[0]!.card).toMatchObject({
      held: undefined,
      answeredAt: receipt?.appliedAt,
      routineRequest: { requestId: proposal.requestId },
    });

    // Once the durable card is settled, duplicate clicks are claimed by the
    // card itself and the compact recovery receipt can be removed.
    const second = service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "allow",
    });
    expect(second).toMatchObject({ claimed: true, state: "already_settled", behavior: "allow" });
    expect(routines.listRoutines()).toHaveLength(1);

    expect(service.resolve({
      botId: "bot-b",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "invalid", status: 403 });
  });

  it.each([undefined, ""])("requires fresh review for an unapplied legacy card with digest %j", async (digest) => {
    const { service, routines, store } = harness();
    const proposal = await service.propose({ botId: "bot-a", threadId: "thread-a", proposal: createProposal() });
    const card = store.messagesFor("thread-a")[0]!.card!;
    card.routineProposalDigest = digest;
    const operation = card.routineRequest!.operation;
    if (operation.action !== "create" || !("routine" in operation)) throw new Error("Expected create proposal");
    operation.routine.instructions = "Changed after the original review";
    const args = { botId: "bot-a", threadId: "thread-a", requestId: proposal.requestId };

    expect(service.resolve({ ...args, behavior: "allow" })).toMatchObject({ state: "invalid", status: 409 });
    expect(routines.listRoutines()).toHaveLength(0);
    expect(store.messagesFor("thread-a")[0]!.card?.held).toMatch(/propose.*again/i);
    expect(store.messagesFor("thread-a")[0]!.card?.routineProposalDigest).toBe(digest);
    expect(service.resolve({ ...args, behavior: "deny" })).toMatchObject({ state: "denied" });
    expect(store.messagesFor("thread-a")[0]!.card?.held).toBeUndefined();

    const fresh = await service.propose({ botId: "bot-a", threadId: "thread-a", proposal: createProposal() });
    expect(service.resolve({ ...args, requestId: fresh.requestId, behavior: "allow" })).toMatchObject({ state: "applied" });
    expect(routines.listRoutines()).toHaveLength(1);
  });

  it.each(["digest", "copy", "operation"])("allows safe cancellation after refusing tampered %s", async (tamper) => {
    const { service, routines, store } = harness();
    const proposal = await service.propose({ botId: "bot-a", threadId: "thread-a", proposal: createProposal() });
    const card = store.messagesFor("thread-a")[0]!.card!;
    if (tamper === "digest") card.routineProposalDigest = "incorrect";
    if (tamper === "copy") card.subtitle = "Different displayed instructions";
    if (tamper === "operation" && card.routineRequest!.operation.action === "create") {
      (card.routineRequest!.operation as { routine: { instructions: string } }).routine.instructions = "Different executable instructions";
    }
    const args = { botId: "bot-a", threadId: "thread-a", requestId: proposal.requestId };
    expect(service.resolve({ ...args, behavior: "allow" })).toMatchObject({ state: "invalid", status: 409 });
    expect(service.resolve({ ...args, behavior: "deny" })).toMatchObject({ state: "denied" });
    expect(store.messagesFor("thread-a")[0]!.card).toMatchObject({ answered: "deny", held: undefined });
    expect(routines.listRoutines()).toHaveLength(0);
  });

  it.each(["pause", "resume", "update", "delete", "run_now"] as const)("does not apply legacy %s requests", async (action) => {
    const { service, routines, store } = harness();
    const routine = routines.create({ botId: "bot-a", name: "Original", prompt: "Original instructions", schedule: { type: "daily", time: "10:00", weekdays: [1] } });
    const proposal = await service.propose({
      botId: "bot-a", threadId: "thread-a",
      proposal: action === "update" ? { action, routineId: routine.id, changes: { name: "Changed" } } : { action, routineId: routine.id },
    });
    delete store.messagesFor("thread-a")[0]!.card!.routineProposalDigest;
    const before = structuredClone(routines.listRoutines());
    expect(service.resolve({ botId: "bot-a", threadId: "thread-a", requestId: proposal.requestId, behavior: "allow" })).toMatchObject({ state: "invalid", status: 409 });
    expect(routines.listRoutines()).toEqual(before);
    expect(routines.listRuns()).toHaveLength(0);
  });

  it.each(["allow", "deny"])("recovers a committed legacy card idempotently on %s", async (behavior) => {
    const { service, routines, store } = harness();
    const routine = routines.create({ botId: "bot-a", name: "Before", prompt: "Keep result", schedule: { type: "daily", time: "10:00", weekdays: [1] } });
    const proposal = await service.propose({ botId: "bot-a", threadId: "thread-a", proposal: { action: "run_now", routineId: routine.id } });
    const message = store.messagesFor("thread-a")[0]!;
    const card = message.card!;
    delete card.routineProposalDigest;
    const run = routines.runNow(routine.id, {
      requestId: proposal.requestId, messageId: message.id, botId: "bot-a", threadId: "thread-a", action: "run_now",
      fingerprintVersion: 1, fingerprint: cardFingerprint(card, message.id),
    })!;
    const args = { botId: "bot-a", threadId: "thread-a", requestId: proposal.requestId, behavior };
    expect(service.resolve(args)).toMatchObject({ state: "applied", resultId: run.id });
    expect(service.resolve(args)).toMatchObject({ state: "already_settled", behavior: "allow" });
    expect(routines.listRuns()).toHaveLength(1);
    expect(routines.routineRequestReceipt(proposal.requestId)).toBeNull();
  });

  it("recovers a committed receipt even when the displayed copy no longer matches", async () => {
    const { service, routines, store } = harness();
    const routine = routines.create({ botId: "bot-a", name: "Before", prompt: "Keep result", schedule: { type: "daily", time: "10:00", weekdays: [1] } });
    const proposal = await service.propose({ botId: "bot-a", threadId: "thread-a", proposal: { action: "pause", routineId: routine.id } });
    const message = store.messagesFor("thread-a")[0]!;
    const committed = routines.update(routine.id, { enabled: false }, {
      requestId: proposal.requestId, messageId: message.id, botId: "bot-a", threadId: "thread-a", action: "pause",
      fingerprintVersion: 1, fingerprint: cardFingerprint(message.card!, message.id),
    })!;
    message.card!.title = "Changed after commit";
    expect(service.resolve({ botId: "bot-a", threadId: "thread-a", requestId: proposal.requestId, behavior: "deny" })).toMatchObject({ state: "applied", resultId: routine.id });
    expect(routines.listRoutines()[0]!.updatedAt).toBe(committed.updatedAt);
    expect(message.card?.answered).toBe("allow");
  });

  it("does not let another owner cancel a legacy card", async () => {
    const { service, store } = harness();
    const proposal = await service.propose({ botId: "bot-a", threadId: "thread-a", proposal: createProposal() });
    const card = store.messagesFor("thread-a")[0]!.card!;
    delete card.routineProposalDigest;
    expect(service.resolve({ botId: "bot-b", threadId: "thread-a", requestId: proposal.requestId, behavior: "deny" })).toMatchObject({ state: "invalid", status: 403 });
    expect(card.answered).toBeUndefined();
  });

  it("refuses altered committed operations but Cancel reports the already committed result truthfully", async () => {
    const { service, routines, store } = harness();
    const routine = routines.create({ botId: "bot-a", name: "Original", prompt: "Keep result", schedule: { type: "daily", time: "10:00", weekdays: [1] } });
    const proposal = await service.propose({ botId: "bot-a", threadId: "thread-a", proposal: { action: "pause", routineId: routine.id } });
    const message = store.messagesFor("thread-a")[0]!;
    const committed = routines.update(routine.id, { enabled: false }, {
      requestId: proposal.requestId, messageId: message.id, botId: "bot-a", threadId: "thread-a", action: "pause",
      fingerprintVersion: 1, fingerprint: cardFingerprint(message.card!, message.id),
    })!;
    const operation = message.card!.routineRequest!.operation;
    if (operation.action !== "pause") throw new Error("Expected pause request");
    message.card!.routineRequest!.operation = { ...operation, action: "delete" };
    const args = { botId: "bot-a", threadId: "thread-a", requestId: proposal.requestId };
    expect(service.resolve({ ...args, behavior: "allow" })).toMatchObject({ state: "invalid", status: 409 });
    expect(service.resolve({ ...args, behavior: "deny" })).toMatchObject({ state: "applied", action: "pause", resultId: routine.id });
    expect(message.card!.answered).toBe("allow");
    expect(routines.listRoutines()).toMatchObject([{ id: routine.id, enabled: false, updatedAt: committed.updatedAt }]);
    expect(routines.routineRequestReceipt(proposal.requestId)).toBeNull();
  });

  it("applies update, pause, resume, run-now, and delete only to the owning bot", async () => {
    const { service, routines, store } = harness();
    const routine = routines.create({
      botId: "bot-a",
      name: "Old name",
      prompt: "Old instructions",
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
      durationMinutes: 30,
    });

    await expect(service.propose({
      botId: "bot-b",
      threadId: "thread-b",
      proposal: { action: "pause", routineId: routine.id },
    })).rejects.toThrow(RoutineRequestError);

    const apply = async (proposal: RoutineProposalInput) => {
      const card = await service.propose({ botId: "bot-a", threadId: "thread-a", proposal });
      const result = service.resolve({
        botId: "bot-a",
        threadId: "thread-a",
        requestId: card.requestId,
        behavior: "allow",
      });
      expect(result.state).toBe("applied");
      return { card, result };
    };

    await apply({
      action: "update",
      routineId: routine.id,
      changes: {
        name: "New name",
        instructions: "New instructions",
        durationMinutes: 45,
        timeoutMinutes: 10,
      },
    });
    expect(routines.listRoutines()[0]).toMatchObject({
      name: "New name",
      prompt: "New instructions",
      durationMinutes: 45,
      timeoutMinutes: 10,
    });

    await apply({ action: "update", routineId: routine.id, changes: { timeoutMinutes: null } });
    expect(routines.listRoutines()[0]).not.toHaveProperty("timeoutMinutes");

    await apply({ action: "pause", routineId: routine.id });
    expect(routines.listRoutines()[0]!.enabled).toBe(false);
    await apply({ action: "resume", routineId: routine.id });
    expect(routines.listRoutines()[0]!.enabled).toBe(true);

    const runNow = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "run_now", routineId: routine.id },
    });
    const runMessage = store.messagesFor("thread-a").find(
      (message) => message.card?.requestId === runNow.requestId,
    )!;
    const runCard = runMessage.card!;
    routines.runNow(routine.id, {
      requestId: runNow.requestId,
      messageId: runMessage.id,
      botId: "bot-a",
      threadId: "thread-a",
      action: "run_now",
      fingerprintVersion: 1,
      fingerprint: cardFingerprint(runCard, runMessage.id),
    });
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: runNow.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "applied" });
    expect(routines.listRuns()).toHaveLength(1);
    expect(routines.routineRequestReceipt(runNow.requestId)).toBeNull();
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: runNow.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "already_settled" });
    expect(routines.listRuns()).toHaveLength(1);

    await apply({ action: "delete", routineId: routine.id });
    expect(routines.listRoutines()).toHaveLength(0);
  });

  it("captures and enforces the routine revision for every manage confirmation", async () => {
    const { service, routines, store } = harness();
    const routine = routines.create({
      botId: "bot-a",
      name: "Mutable routine",
      prompt: "Original instructions",
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "pause", routineId: routine.id },
    });
    expect(store.messagesFor("thread-a")[0]!.card?.routineRequest?.operation).toMatchObject({
      action: "pause",
      expectedUpdatedAt: routine.updatedAt,
    });

    const changed = routines.update(routine.id, { name: "Changed elsewhere" })!;
    expect(changed.updatedAt).toBeGreaterThan(routine.updatedAt);
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposed.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "invalid", status: 409 });
    expect(routines.listRoutines()[0]).toMatchObject({ name: "Changed elsewhere", enabled: true });
    expect(store.messagesFor("thread-a")[0]!.card?.held).toMatch(/changed after this confirmation card/);
  });

  it("keeps a pending manage confirmation valid across recurring scheduler progress", async () => {
    const { service, routines, clock } = harness();
    const anchorAt = clock.now + 5 * 60_000;
    const routine = routines.create({
      botId: "bot-a",
      name: "Frequent check",
      prompt: "Check the queue",
      schedule: { type: "interval", everyMinutes: 5, anchorAt },
    });
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "update", routineId: routine.id, changes: { name: "Frequent review" } },
    });

    clock.now = anchorAt;
    await routines.tick();
    expect(routines.listRoutines()[0]).toMatchObject({
      updatedAt: routine.updatedAt,
      nextRunAt: anchorAt + 5 * 60_000,
    });
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposed.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "applied" });
    expect(routines.listRoutines()[0]).toMatchObject({ name: "Frequent review" });
  });

  it("invalidates a pending confirmation when a one-time routine auto-disables", async () => {
    const { service, routines, clock } = harness();
    const scheduledAt = clock.now + 5 * 60_000;
    const routine = routines.create({
      botId: "bot-a",
      name: "One-time check",
      prompt: "Check once",
      schedule: { type: "once", at: scheduledAt },
    });
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "update", routineId: routine.id, changes: { name: "Renamed check" } },
    });

    clock.now = scheduledAt;
    await routines.tick();
    expect(routines.listRoutines()[0]).toMatchObject({ enabled: false, nextRunAt: null });
    expect(routines.listRoutines()[0]!.updatedAt).toBeGreaterThan(routine.updatedAt);
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposed.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "invalid", status: 409 });
  });

  it("settles manage cards whose requested mutation already committed before a crash", async () => {
    const { service, routines, store } = harness();
    const routine = routines.create({
      botId: "bot-a",
      name: "Before",
      prompt: "Original instructions",
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });
    const update = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "update", routineId: routine.id, changes: { name: "After" } },
    });

    // Model a crash after routines.json was atomically written but before the
    // transcript card was settled. A retry recognizes the exact end state.
    const updateMessage = store.messagesFor("thread-a")[0]!;
    const updateCard = updateMessage.card!;
    const committed = routines.update(routine.id, { name: "After" }, {
      requestId: update.requestId,
      messageId: updateMessage.id,
      botId: "bot-a",
      threadId: "thread-a",
      action: "update",
      fingerprintVersion: 1,
      fingerprint: cardFingerprint(updateCard, updateMessage.id),
    })!;
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: update.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "applied", resultId: routine.id });
    expect(routines.listRoutines()[0]!.updatedAt).toBe(committed.updatedAt);
    expect(store.messagesFor("thread-a")[0]!.card?.answered).toBe("allow");
    expect(routines.routineRequestReceipt(update.requestId)).toBeNull();

    const deletion = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "delete", routineId: routine.id },
    });
    const deleteMessage = store.messagesFor("thread-a")[1]!;
    const deleteCard = deleteMessage.card!;
    routines.remove(routine.id, {
      requestId: deletion.requestId,
      messageId: deleteMessage.id,
      botId: "bot-a",
      threadId: "thread-a",
      action: "delete",
      fingerprintVersion: 1,
      fingerprint: cardFingerprint(deleteCard, deleteMessage.id),
    });
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: deletion.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "applied", resultId: routine.id });
    expect(store.messagesFor("thread-a")[1]!.card?.answered).toBe("allow");
    expect(routines.routineRequestReceipt(deletion.requestId)).toBeNull();
  });

  it("never mistakes an unrelated matching state for the card's committed operation", async () => {
    const { service, routines, store } = harness();
    const routine = routines.create({
      botId: "bot-a",
      name: "Before",
      prompt: "Safe instructions",
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });
    const proposal = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "update", routineId: routine.id, changes: { name: "Reviewed" } },
    });

    routines.update(routine.id, { name: "Reviewed", prompt: "Unrelated changed instructions" });
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "invalid", status: 409 });
    expect(store.messagesFor("thread-a")[0]!.card?.answered).toBeUndefined();
  });

  it("rejects a malformed persisted action instead of falling through to delete", async () => {
    const { service, routines, store } = harness();
    const routine = routines.create({
      botId: "bot-a",
      name: "Keep me",
      prompt: "Never delete on malformed input",
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "delete", routineId: routine.id },
    });
    const message = store.messagesFor("thread-a")[0]!;
    const card = message.card!;
    Object.assign(card.routineRequest!.operation, { action: "destroy" });

    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposed.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "invalid", status: 400 });
    expect(routines.listRoutines()).toMatchObject([{ id: routine.id, name: "Keep me" }]);
    expect(card.answered).toBeUndefined();

    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposed.requestId,
      behavior: "deny",
    })).toEqual({ claimed: true, state: "denied" });
    expect(store.messagesFor("thread-a")[0]!.card?.answered).toBe("deny");
  });

  it("reports an already-committed malformed card as applied instead of cancelled", async () => {
    const { service, routines, store } = harness();
    const routine = routines.create({
      botId: "bot-a",
      name: "Before",
      prompt: "Keep the result truthful",
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "update", routineId: routine.id, changes: { name: "After" } },
    });
    const message = store.messagesFor("thread-a")[0]!;
    const card = message.card!;
    routines.update(routine.id, { name: "After" }, {
      requestId: proposed.requestId,
      messageId: message.id,
      botId: "bot-a",
      threadId: "thread-a",
      action: "update",
      fingerprintVersion: 1,
      fingerprint: cardFingerprint(card, message.id),
    });
    Object.assign(card.routineRequest!.operation, { action: "future_schema_action" });

    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposed.requestId,
      behavior: "deny",
    })).toMatchObject({ claimed: true, state: "applied", action: "update", resultId: routine.id });
    expect(store.messagesFor("thread-a")[0]!.card?.answered).toBe("allow");
    expect(routines.listRoutines()[0]!.name).toBe("After");
    expect(routines.routineRequestReceipt(proposed.requestId)).toBeNull();
  });

  it("lets Cancel close a semantically corrupted card when no action committed", async () => {
    const { service, routines, store } = harness();
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: createProposal(),
    });
    const card = store.messagesFor("thread-a")[0]!.card!;
    card.routineRequest!.requestId = "nested-wrong-id";

    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposed.requestId,
      behavior: "deny",
    })).toEqual({ claimed: true, state: "denied" });
    expect(store.messagesFor("thread-a")[0]!.card?.answered).toBe("deny");
    expect(routines.listRoutines()).toHaveLength(0);
  });

  it("shows no next run when an update leaves a paused routine paused", async () => {
    const { service, routines, store } = harness();
    const routine = routines.create({
      botId: "bot-a",
      name: "Paused routine",
      prompt: "Stay paused",
      enabled: false,
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "update", routineId: routine.id, changes: { name: "Still paused" } },
    });

    expect(proposed.nextRunAt).toBeNull();
    expect(proposed.summary).toContain("Remains paused");
    const card = store.messagesFor("thread-a")[0]!.card!;
    expect(card.subtitle).toContain("Action: Update routine");
    expect(card.subtitle).toContain("Name: Still paused");
    expect(card.subtitle).toContain("Next run: None: this routine remains paused");
    expect(card.subtitle).toContain("Instructions:\nStay paused");
  });

  it("refuses a one-time update that became stale while awaiting confirmation", async () => {
    const { service, routines, clock, store } = harness();
    const routine = routines.create({
      botId: "bot-a",
      name: "One time",
      prompt: "Do it",
      schedule: { type: "daily", time: "10:00", weekdays: [1] },
    });
    const scheduledAt = clock.now + 60_000;
    const proposal = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: {
        action: "update",
        routineId: routine.id,
        changes: { schedule: { type: "once", at: new Date(scheduledAt).toISOString() } },
      },
    });
    clock.now = scheduledAt + 1;

    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "invalid", status: 409 });
    expect(routines.listRoutines()[0]!.schedule.type).toBe("daily");
    expect(store.messagesFor("thread-a")[0]!.card?.held).toMatch(/now in the past/);
  });

  it("never resumes a one-time routine with no future occurrence", async () => {
    const { service, routines, clock } = harness();
    const future = clock.now + 60_000;
    const routine = routines.create({
      botId: "bot-a",
      name: "One time",
      prompt: "Do it",
      enabled: false,
      schedule: { type: "once", at: future },
    });
    const proposal = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "resume", routineId: routine.id },
    });
    clock.now = future + 1;
    expect(service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposal.requestId,
      behavior: "allow",
    })).toMatchObject({ claimed: true, state: "invalid", status: 409 });
    expect(routines.listRoutines()[0]).toMatchObject({ enabled: false, nextRunAt: null });

    await expect(service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { action: "resume", routineId: routine.id },
    })).rejects.toThrow(/new future time/);
  });
});

describe("cross-bot routine targeting", () => {
  function targetedHarness(validateTarget?: (proposerBotId: string, target: { botId: string; name: string }) => string | null) {
    const clock = { now: Date.parse("2026-08-28T10:00:00Z") };
    const dir = mkdtempSync(join(tmpdir(), "murage-routine-target-"));
    tempDirs.push(dir);
    const routines = new RoutineManager({
      file: join(dir, "routines.json"),
      now: () => clock.now,
      botState: () => "busy",
      createTask: () => null,
      startTurn: async () => {},
    });
    const store = new MemoryStore();
    const service = routineServiceFixture({
      store,
      routines,
      now: () => clock.now,
      timeZone: () => "Asia/Kolkata",
      validateTarget,
    });
    return { routines, service, store };
  }

  const forOps = { forBot: { botId: "bot-b", name: "Ops" } };

  it("binds the confirmed routine to the named target bot, not the proposer", async () => {
    const { routines, service, store } = targetedHarness();
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { ...createProposal(), ...forOps },
    });
    const card = store.messagesFor("thread-a")[0]?.card;
    expect(card?.title).toContain("for @Ops");
    expect(card?.subtitle).toContain("engine and permissions");
    expect(card?.routineRequest?.operation).toMatchObject({ action: "create", forBot: forOps.forBot });

    const result = service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposed.requestId,
      behavior: "allow",
    });
    expect(result).toMatchObject({ claimed: true, state: "applied", action: "create" });
    const created = routines.listRoutines();
    expect(created).toHaveLength(1);
    expect(created[0].botId).toBe("bot-b");
  });

  it("still schedules for the proposer when no target is named", async () => {
    const { routines, service } = targetedHarness();
    const proposed = await service.propose({ botId: "bot-a", threadId: "thread-a", proposal: createProposal() });
    service.resolve({ botId: "bot-a", threadId: "thread-a", requestId: proposed.requestId, behavior: "allow" });
    expect(routines.listRoutines()[0]?.botId).toBe("bot-a");
  });

  it("refuses at propose time when the target fails authorization", async () => {
    const { service } = targetedHarness(() => "@Ops belongs to a different section");
    await expect(service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { ...createProposal(), ...forOps },
    })).rejects.toMatchObject({ message: "@Ops belongs to a different section", status: 403 });
  });

  it("re-checks the target at confirm time — a deleted bot refuses without creating anything", async () => {
    let gone = false;
    const { routines, service, store } = targetedHarness(() => (gone ? "@Ops no longer exists, so this routine cannot be scheduled for it" : null));
    const proposed = await service.propose({
      botId: "bot-a",
      threadId: "thread-a",
      proposal: { ...createProposal(), ...forOps },
    });
    gone = true;
    const result = service.resolve({
      botId: "bot-a",
      threadId: "thread-a",
      requestId: proposed.requestId,
      behavior: "allow",
    });
    expect(result).toMatchObject({ claimed: true, state: "invalid", status: 404 });
    expect(routines.listRoutines()).toHaveLength(0);
    // the refusal is written back onto the card so the user sees why
    expect(store.messagesFor("thread-a")[0]?.card?.held).toMatch(/no longer exists/);
  });
});

describe("SL-M: a confirmed chat proposal for a repeating routine starts each run with the last run's report", () => {
  const confirm = async (proposal: RoutineProposalInput) => {
    const { routines, service } = harness();
    const proposed = await service.propose({ botId: "bot-a", threadId: "thread-a", proposal });
    expect(service.resolve({ botId: "bot-a", threadId: "thread-a", requestId: proposed.requestId, behavior: "allow" }))
      .toMatchObject({ claimed: true, state: "applied" });
    return { routine: routines.listRoutines()[0]!, detail: proposed.detail, summary: proposed.summary };
  };
  it("a weekly or interval routine confirmed from chat carries, and its confirm card says so", async () => {
    const weekly = await confirm(createProposal());
    expect(weekly.routine.carryLastReport).toBe(true);
    expect(weekly.detail).toContain("Starts each run with the last run's report");
    const interval = await confirm(createProposal({ schedule: { type: "interval", everyMinutes: 30 } }));
    expect(interval.routine.carryLastReport).toBe(true);
    for (const repeat of [weekly, interval]) {
      expect(repeat.routine).toMatchObject({ runOn: "ember", timeoutMinutes: 30, botId: "bot-a" });
      expect(repeat.detail).toContain("Run limit: 30 minutes");
    }
    const unlimited = await confirm(createProposal({ timeoutMinutes: null }));
    expect(unlimited.routine.timeoutMinutes).toBeUndefined();
    expect(unlimited.detail).toContain("Run limit: No limit");
    expect(unlimited.summary).toContain("no run limit");
  });
  it("a one-time routine confirmed from chat does not, and its card does not claim it", async () => {
    const once = await confirm(createProposal({ schedule: { type: "once", at: new Date(Date.parse("2026-08-28T12:00:00Z")).toISOString() } }));
    expect(once.routine.carryLastReport).toBeUndefined();
    expect(once.detail).not.toContain("last run's report");
  });
});

it('bot-create: confirmation is held without enabling a routine until its staged target activates', async () => {
  const {store, routines, clock} = harness();
  let staged = true; const held: unknown[] = [];
  const service = routineServiceFixture({store, routines, now:()=>clock.now, holdTarget: (target, payload) => { if (!staged) return false; held.push({target,payload}); return true; }});
  const proposed = await service.propose({botId:'bot-a', threadId:'thread-a', proposal:{...createProposal(),forBot:{botId:'bot-b',name:'Ops'}}});
  const answer = {botId:'bot-a',threadId:'thread-a',requestId:proposed.requestId,behavior:'allow'};
  expect(service.resolve(answer)).toMatchObject({claimed:true,state:'held'});
  expect(routines.listRoutines()).toHaveLength(0); expect(held).toHaveLength(1);
  staged=false;
  expect(service.resolve(answer)).toMatchObject({claimed:true,state:'applied'});
  expect(routines.listRoutines()).toHaveLength(1);
});


it('a changed routine review leaves the registered answer open and can be reviewed again', async () => {
  clearServiceQueueFixture('routine');
  const { service, store, routines } = harness();
  const proposal = await service.propose({ botId:'bot-a', threadId:'thread-a', proposal:createProposal() });
  const message = store.messagesFor('thread-a')[0]!;
  const title = message.card!.title;
  const digest = message.card!.routineProposalDigest;
  message.card!.title = 'Changed after review';
  const answer = { botId:'bot-a', threadId:'thread-a', requestId:proposal.requestId, behavior:'allow' };
  expect(service.resolve(answer)).toMatchObject({ claimed:true, state:'invalid', status:409 });
  expect(lookupApproval('thread-a',message.id)?.state).toBe('open');
  expect(service.pendingApprovals()).toHaveLength(1);
  expect(routines.listRoutines()).toHaveLength(0);
  message.card!.routineProposalDigest = routineProposalDigest(message.card!.routineRequest!,message.card!);
  expect(service.resolve(answer)).toMatchObject({ claimed:true, state:'invalid', status:409 });
  expect(lookupApproval('thread-a',message.id)?.state).toBe('open');
  message.card!.title = title;
  message.card!.routineProposalDigest = digest;
  expect(service.resolve(answer)).toMatchObject({ claimed:true, state:'applied' });
  expect(lookupApproval('thread-a',message.id)?.state).toBe('answered');
  expect(routines.listRoutines()).toHaveLength(1);
});
