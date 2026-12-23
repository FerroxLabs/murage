import { appendLegacyFixtureMessage } from './testing/approval-card.ts';
// The one-time confirmation before a bot on Auto first acts on this computer:
// who is asked, who is grandfathered, and what is (and is not) remembered.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { database } from "./database.ts";
import { randomUUID } from "node:crypto";
import { serviceQueue } from "./narrow-denials.ts";
import { serviceQueueFixture } from "./testing/service-queue-fixture.ts";
import { openFixtureApproval } from "./testing/approval-card.ts";
import { messagesHighWater, openCardIndexDone } from "./message-db.ts";
import { indexOpenCardsChunk } from "./transcript-backfill.ts";
import { settleStaleCardPage } from "./peer-approval.ts";
import { readApproval } from "./decision/index.ts";
import { flushApprovalPresentation } from "./testing/channel-approval-fixture.ts";
import { DATA_DIR } from "./config.ts";
import type { ModelSelection } from "./contracts.ts";
import {
  awaitHostComputerConsent,
  cancelHostComputerConsentForThread,
  dismissStaleHostConsentCards,
  grandfatheredHostComputerConsent,
  hostConsentState,
  staleHostConsentCardKind,
  HOST_CONSENT_TOOL,
  resolveHostComputerConsent,
} from "./host-computer-consent.ts";
import type { ApprovalBus } from "./peer-approval.ts";
import { Store, type BotRecord } from "./store.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "claude-sonnet-5" });
const bus = (store: Store, extra: Partial<ApprovalBus> = {}): ApprovalBus => {
  const fixture = serviceQueueFixture(store);
  fixture.queue(serviceQueue('host-computer'));
  return { store, broadcast: () => {}, authorityFor: fixture.authorityFor, ...extra };
};
const consentCards = (store: Store, threadId: string) => store.messagesFor(threadId).filter((m) => m.card?.tool === HOST_CONSENT_TOOL);
const allowedHostCard = (answered: string) => ({
  role: "bot" as const, kind: "options" as const,
  card: { title: "Local computer approval", subtitle: "click", options: ["Allow", "Deny"], requestId: `r-${answered}`, tool: "mcp__computer__click", approvalScope: "local-computer" as const, answered },
});

describe("who is asked", () => {
  it("asks only a bot on Auto, and only where Auto reaches this computer", () => {
    expect(hostConsentState({ computer: undefined }, "darwin")).toBe("ask");
    expect(hostConsentState({ computer: undefined, hostComputerConsent: "declined" }, "darwin")).toBe("declined");
    expect(hostConsentState({ computer: undefined, hostComputerConsent: "allowed" }, "darwin")).toBe("allowed");
    // The owner chose This computer: that choice is the consent.
    expect(hostConsentState({ computer: "local" }, "darwin")).toBe("not-needed");
    expect(hostConsentState({ computer: "cloud" }, "darwin")).toBe("not-needed");
    // Auto reaches the host on Linux and Windows too (MAIN-RULING n4:13486 B, flipped from not-needed): asked once, as on macOS.
    expect(hostConsentState({ computer: undefined }, "linux")).toBe("ask");
    expect(hostConsentState({ computer: undefined }, "win32")).toBe("ask");
    expect(hostConsentState({ computer: undefined }, "freebsd")).toBe("not-needed");
  });

  it("grandfathers only a bot that has already used this computer", () => {
    const none = new Set<string>();
    const base = { threadId: "t1", tasks: [{ threadId: "t1", autoApprove: false }, { threadId: "t2", autoApprove: false }] } as Pick<BotRecord, "threadId" | "tasks">;
    expect(grandfatheredHostComputerConsent({ ...base, computer: undefined }, none)).toBe("ask");
    expect(grandfatheredHostComputerConsent({ ...base, computer: "local" }, none)).toBe("allowed");
    expect(grandfatheredHostComputerConsent({ ...base, computer: undefined, autoApprove: true }, none)).toBe("allowed");
    expect(grandfatheredHostComputerConsent({ ...base, computer: undefined, tasks: [{ ...base.tasks![0]!, autoApprove: true }] as BotRecord["tasks"] }, none)).toBe("allowed");
    // Auto mode on a bot that is on a cloud box never saw the local warning.
    expect(grandfatheredHostComputerConsent({ ...base, computer: "cloud", autoApprove: true }, none)).toBe("ask");
    expect(grandfatheredHostComputerConsent({ ...base, computer: undefined }, new Set(["t2"]))).toBe("allowed");
    expect(grandfatheredHostComputerConsent({ ...base, computer: undefined }, new Set(["someone-else"]))).toBe("ask");
  });
});

describe("the card", () => {
  beforeEach(() => { removeTempDirSync(DATA_DIR); });

  it("shows one card for concurrent actions and remembers the owner's Allow", async () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const first = awaitHostComputerConsent(bus(store), bot, bot.threadId, 5_000);
    await flushApprovalPresentation();
    const second = awaitHostComputerConsent(bus(store), bot, bot.threadId, 5_000);
    await flushApprovalPresentation();
    const cards = consentCards(store, bot.threadId);
    expect(cards).toHaveLength(1);
    const remembered: Array<[string, string]> = [];
    expect(resolveHostComputerConsent(cards[0]!.card!.requestId!, "allow", (id, consent) => remembered.push([id, consent]))).toBe(true);
    expect(await first).toBe("allowed");
    expect(await second).toBe("allowed");
    expect(remembered).toEqual([[bot.id, "allowed"]]);
    expect(consentCards(store, bot.threadId)[0]!.card).toMatchObject({ answered: "allow", dismissed: false });
    // A settled card is no longer anyone's to answer.
    expect(resolveHostComputerConsent(cards[0]!.card!.requestId!, "allow", () => {})).toBe(false);
  });

  it("remembers Deny as declined", async () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const waiting = awaitHostComputerConsent(bus(store), bot, bot.threadId, 5_000);
    await flushApprovalPresentation();
    const remembered: string[] = [];
    resolveHostComputerConsent(consentCards(store, bot.threadId)[0]!.card!.requestId!, "deny", (_id, consent) => remembered.push(consent));
    expect(await waiting).toBe("declined");
    expect(remembered).toEqual(["declined"]);
  });

  it("keeps the card open when an action stops waiting, so a later answer still counts", async () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    expect(await awaitHostComputerConsent(bus(store), bot, bot.threadId, 20)).toBe("waiting");
    const [card] = consentCards(store, bot.threadId);
    expect(card!.card!.answered).toBeUndefined();
    // a retry joins the same card rather than opening another
    const retry = awaitHostComputerConsent(bus(store), bot, bot.threadId, 5_000);
    await flushApprovalPresentation();
    expect(consentCards(store, bot.threadId)).toHaveLength(1);
    const remembered: string[] = [];
    expect(resolveHostComputerConsent(card!.card!.requestId!, "allow", (_id, consent) => remembered.push(consent))).toBe(true);
    expect(await retry).toBe("allowed");
    expect(remembered).toEqual(["allowed"]);
  });

  it("closes the card unanswered when the turn stops, and remembers nothing", async () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const waiting = awaitHostComputerConsent(bus(store), bot, bot.threadId, 5_000);
    await flushApprovalPresentation();
    const [card] = consentCards(store, bot.threadId);
    cancelHostComputerConsentForThread(bot.threadId);
    expect(await waiting).toBe("waiting");
    expect(consentCards(store, bot.threadId)[0]!.card).toMatchObject({ answered: "unavailable", dismissed: true });
    expect(resolveHostComputerConsent(card!.card!.requestId!, "allow", () => { throw new Error("must not remember"); })).toBe(false);
    // the next action asks again with a fresh card
    void awaitHostComputerConsent(bus(store), bot, bot.threadId, 10);
    await flushApprovalPresentation();
    expect(consentCards(store, bot.threadId)).toHaveLength(2);
    cancelHostComputerConsentForThread(bot.threadId);
  });

  it("settles a card a previous run left open", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const stale = openFixtureApproval(database(), bot.threadId, { id: randomUUID(), role: "bot" as const, kind: "options" as const, card: { title: "Let @x use this computer?", subtitle: "", options: ["Allow", "Deny"], requestId: "stale", tool: HOST_CONSENT_TOOL } });
    store.appendMessage(bot.threadId, stale, stale.id);
    expect(dismissStaleHostConsentCards(bus(store))).toBe(1);
    expect(consentCards(store, bot.threadId)[0]!.card).toMatchObject({ answered: "unavailable", dismissed: true });
  });
  it("settles a legacy card a previous run left open", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    appendLegacyFixtureMessage(store, bot.threadId, { role: "bot", kind: "options", card: { title: "Let @x use this computer?", subtitle: "", options: ["Allow", "Deny"], requestId: "stale", tool: HOST_CONSENT_TOOL } });
    expect(dismissStaleHostConsentCards(bus(store))).toBe(1);
    expect(consentCards(store, bot.threadId)[0]!.card).toMatchObject({ answered: "unavailable", dismissed: true });
  });
  it("startup card pages cancel stale host consent and retain registered engine approvals", () => {
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const host = openFixtureApproval(database(), bot.threadId, { id: randomUUID(), role: "bot" as const, kind: "options" as const,
      card: { title: "Use this computer?", subtitle: "", options: ["Allow", "Deny"], requestId: "stale-host", tool: HOST_CONSENT_TOOL } });
    const engine = openFixtureApproval(database(), bot.threadId, { id: randomUUID(), role: "bot" as const, kind: "options" as const,
      card: { title: "Run a command?", subtitle: "", options: ["Allow", "Deny"], requestId: "live-engine", tool: "Bash" } });
    store.appendMessage(bot.threadId, host, host.id);
    store.appendMessage(bot.threadId, engine, engine.id);
    indexOpenCardsChunk(database());
    expect(openCardIndexDone()).toBe(true);
    const result = settleStaleCardPage(bus(store), [staleHostConsentCardKind(), { tools: ["Bash"], keep: () => false }], null, 10, messagesHighWater());
    expect(result?.dismissed).toBe(1);
    expect(store.messageById(bot.threadId, host.id)?.card).toMatchObject({ answered: "unavailable", dismissed: true });
    expect(readApproval(store.messageById(bot.threadId, host.id)!.card!.approvalId!)?.state).toBe("cancelled");
    expect(readApproval(store.messageById(bot.threadId, engine.id)!.card!.approvalId!)?.state).toBe("open");
    expect(store.messageById(bot.threadId, engine.id)?.card?.answered).toBeUndefined();
  });
});

describe("grandfathering on load", () => {
  beforeEach(() => { removeTempDirSync(DATA_DIR); });

  it("starts a new bot at ask", () => {
    const store = new Store(selection);
    expect(store.createBot({}, { seedMessages: false }).hostComputerConsent).toBe("ask");
  });

  it("evaluates each existing bot once, from what it has already done", () => {
    const store = new Store(selection);
    const fresh = store.createBot({ name: "Fresh" }, { seedMessages: false });
    const autoMode = store.createBot({ name: "Auto mode" }, { seedMessages: false });
    const usedIt = store.createBot({ name: "Used it" }, { seedMessages: false });
    const deniedIt = store.createBot({ name: "Denied it" }, { seedMessages: false });
    const explicit = store.createBot({ name: "Explicit" }, { seedMessages: false });
    store.appendMessage(usedIt.threadId, allowedHostCard("allow"));
    store.appendMessage(deniedIt.threadId, allowedHostCard("deny"));
    // what a build before this one wrote: no hostComputerConsent at all
    const botsFile = join(DATA_DIR, "bots.json");
    const legacy: BotRecord[] = JSON.parse(readFileSync(botsFile, "utf8"));
    for (const record of legacy) {
      delete record.hostComputerConsent;
      if (record.id === autoMode.id) { record.autoApprove = true; record.tasks![0]!.autoApprove = true; }
      if (record.id === explicit.id) record.computer = "local";
    }
    writeFileSync(botsFile, JSON.stringify(legacy));

    const reloaded = new Store(selection);
    expect(reloaded.bot(fresh.id)?.hostComputerConsent).toBe("ask");
    expect(reloaded.bot(autoMode.id)?.hostComputerConsent).toBe("allowed");
    expect(reloaded.bot(usedIt.id)?.hostComputerConsent).toBe("allowed");
    expect(reloaded.bot(deniedIt.id)?.hostComputerConsent).toBe("ask");
    expect(reloaded.bot(explicit.id)?.hostComputerConsent).toBe("allowed");
    const persisted: BotRecord[] = JSON.parse(readFileSync(botsFile, "utf8"));
    expect(persisted.find((record) => record.id === autoMode.id)?.hostComputerConsent).toBe("allowed");

    // Once evaluated, later evidence never grants it silently: only the
    // owner's own answer on the card does.
    reloaded.appendMessage(fresh.threadId, allowedHostCard("allow"));
    expect(new Store(selection).bot(fresh.id)?.hostComputerConsent).toBe("ask");
  });
});

// In a scheduled or manual routine run the card is held open like a
// permission card (no 15-minute close), and the run hears when it opens and
// is answered, so a turn that ended meanwhile carries on once it is.
// GROK-STOPPED F1 (1.0.10): the owner's card never expires, in a direct chat too.
describe("the card in a direct chat", () => {
  beforeEach(() => { removeTempDirSync(DATA_DIR); });

  it("stays open past a day after the action's own wait ends, and the owner's answer still lands", async () => {
    // The store (and the database it opens) comes up on the real clock: its background upkeep (the recall-view tick re-arms every 50 ms,
    // the checkpointer watchdog, ...) must not be armed on the fake clock, or advancing a day runs ~1.7 million upkeep ticks synchronously.
    // Only the card's own timers, armed below, are on the fake clock.
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const approvalBus = bus(store);
    vi.useFakeTimers();
    try {
      const waiting = awaitHostComputerConsent(approvalBus, bot, bot.threadId, 20);
      await flushApprovalPresentation();
      vi.advanceTimersByTime(20);
      expect(await waiting).toBe("waiting");
      vi.advanceTimersByTime(15 * 60_000 + 1);
      vi.advanceTimersByTime(24 * 60 * 60_000);
      const [card] = consentCards(store, bot.threadId);
      expect(card!.card!.answered).toBeUndefined();
      let remembered: string | undefined;
      expect(resolveHostComputerConsent(card!.card!.requestId!, "allow", (_id, consent) => { remembered = consent; })).toBe(true);
      expect(remembered).toBe("allowed");
    } finally { vi.useRealTimers(); }
  });
});

describe("the card in a routine run", () => {
  beforeEach(() => { removeTempDirSync(DATA_DIR); });

  it("is never closed for waiting, and reports its answer to the run", async () => {
    // As above: the store's background upkeep stays on the real clock; only the card's own timers are faked.
    const store = new Store(selection);
    const bot = store.createBot({}, { seedMessages: false });
    const events: string[] = [];
    const held = bus(store, { routineCard: {
      opened: (_threadId, _requestId, summary) => { events.push(`opened:${summary}`); return true; },
      closed: (_threadId, _requestId, answer) => { events.push(`closed:${answer}`); return true; },
    } });
    vi.useFakeTimers();
    try {
      const waiting = awaitHostComputerConsent(held, bot, bot.threadId, 20);
      await flushApprovalPresentation();
      vi.advanceTimersByTime(20);
      expect(await waiting).toBe("waiting");
      vi.advanceTimersByTime(60 * 60_000);
      const [card] = consentCards(store, bot.threadId);
      expect(card!.card!.answered).toBeUndefined();
      expect(resolveHostComputerConsent(card!.card!.requestId!, "allow", () => {})).toBe(true);
      await flushApprovalPresentation();
      expect(events).toEqual([`opened:Let @${bot.name} use this computer?`, "closed:allow"]);
    } finally { vi.useRealTimers(); }
  });
});
