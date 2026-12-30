// WHICH ENGINE A BRAND NEW BOT LANDS ON, AND WHO PAYS FOR IT.
//
// Two rules pull against each other here and both matter.
//
// Fuigo is the engine Murage ships and the one the zero-terminal promise
// rests on. On the machine this product is actually for, nothing else
// installed, it is the only usable engine in the list and it wins.
//
// But "signed in" is the signal that says the person ALREADY PAYS FOR THIS.
// A flat-rate Claude Code subscription costs them nothing more per sentence;
// our router is metered. This ordering was briefly inverted, to put our
// engine above everything, and the result was that a machine with Claude
// signed in moved onto our meter the moment a Flux key landed. That is
// charging somebody twice for the same reply and letting them find out on a
// bill.
//
// So the sign-in ranking comes first and Fuigo wins inside it. Both rules
// hold, because an engine nobody signed into is not a subscription, it is a
// dead end, and it ranks below ours.
//
// Scope: this is the INTERACTIVE assistant. Where SCHEDULED work runs is a
// separate question, because a subscription is flat-rate but rate-limited
// and draining it with background routines would make Murage the thing that
// broke the tool they bought for their day job.

import { describe, expect, it, vi } from "vitest";
import { ProviderRegistry } from "./harness/registry.ts";
import { makeFakeDriver } from "./testing/fake-driver.ts";
import { DATA_DIR } from "./config.ts";
import { Store } from "./store.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

import { nativeTurnModel, pickDefaultEngine, type EngineReading } from "./default-engine.ts";

const engine = (over: Partial<EngineReading> & { instanceId: string }): EngineReading => ({
  snapshot: { state: "available" },
  models: { default: "a-model" },
  ...over,
});

const FUIGO = engine({ instanceId: "fuigo", driverKind: "fuigoAgent", models: { default: "flux/auto" } });
const CLAUDE_SIGNED_IN = engine({
  instanceId: "claude",
  driverKind: "claudeAgent",
  snapshot: { state: "available", authenticated: true },
  models: { default: "claude-sonnet-5" },
});

describe("which engine a brand new bot lands on", () => {
  it.each(["grokAgent", "copilotAgent", "openclawAgent", "ompAgent", "hermesAgent", "piAgent", "customAcp",
    "qwenAgent", "droidAgent", "geminiAgent", "devinAgent", "kiroAgent"])("new bot keeps the subscription preference for %s", async kind => {
    const { driver } = makeFakeDriver({ kind });
    const registry = new ProviderRegistry([driver]);
    await registry.load({ plan: { driver: kind } });
    try {
      for (const authenticated of [true, false, undefined]) {
        registry.get("plan")!.snapshot = async () => ({ state: "available", version: null, authenticated });
        const [plan] = await registry.describe();
        expect(pickDefaultEngine([FUIGO, plan]).instanceId).toBe(authenticated ? "plan" : "fuigo");
        expect(pickDefaultEngine([plan, CLAUDE_SIGNED_IN]).instanceId).toBe("claude");
      }
    } finally { await registry.disposeAll(); }
  });

  it("does not move somebody off a subscription they already pay for", () => {
    // THE ONE THAT COSTS REAL MONEY IF IT IS WRONG.
    //
    // "Signed in" is the signal that says they already pay for this. A
    // flat-rate Claude Code subscription costs them nothing more per
    // sentence; our router is metered. Preferring ours here charges somebody
    // twice for the same reply and they find out on a bill.
    //
    // This was briefly inverted, to put the engine we ship above everything,
    // and this assertion is the one that would have caught it.
    expect(pickDefaultEngine([CLAUDE_SIGNED_IN, FUIGO]).instanceId).toBe("claude");
    expect(pickDefaultEngine([FUIGO, CLAUDE_SIGNED_IN]).instanceId).toBe("claude");
  });

  it("a Flux-keyed Fuigo (authenticated:true) still does not outrank a signed-in CLI", () => {
    const fuigoKeyed = engine({ instanceId: "fuigo", driverKind: "fuigoAgent", snapshot: { state: "available", authenticated: true }, models: { default: "flux/auto" } });
    expect(pickDefaultEngine([fuigoKeyed, CLAUDE_SIGNED_IN]).instanceId).toBe("claude");
    expect(pickDefaultEngine([CLAUDE_SIGNED_IN, fuigoKeyed]).instanceId).toBe("claude");
    expect(pickDefaultEngine([fuigoKeyed]).instanceId).toBe("fuigo");
  });

  it("a bot does not start on an engine whose sign-in could not be verified while a verified or ready one is there", () => {
    const unverified = engine({ instanceId: "claude", driverKind: "claudeAgent", snapshot: { state: "available", authUnverified: true } });
    const unverifiedFuigo = engine({ instanceId: "fuigo", driverKind: "fuigoAgent", snapshot: { state: "available", authUnverified: true } });
    const ready = engine({ instanceId: "hermes", driverKind: "hermesAgent" });
    const verified = engine({ instanceId: "grok", driverKind: "grokAgent", snapshot: { state: "available", authenticated: true } });
    const out = engine({ instanceId: "codex", driverKind: "codex", snapshot: { state: "available", authenticated: false } });
    expect(pickDefaultEngine([unverified, ready]).instanceId).toBe("hermes");
    expect(pickDefaultEngine([unverifiedFuigo, ready]).instanceId).toBe("hermes");
    expect(pickDefaultEngine([unverified, unverifiedFuigo, verified]).instanceId).toBe("grok");
    expect(pickDefaultEngine([out, unverified]).instanceId).toBe("claude");
  });

  it("picks the one we ship on the machine this product is actually for", () => {
    // Nothing else installed: the only usable engine is ours, which is the
    // common case and the one the zero-terminal promise is about.
    expect(pickDefaultEngine([FUIGO])).toEqual({ instanceId: "fuigo", model: "flux/auto" });

    // ...and an engine sitting there signed OUT is not a subscription, it is
    // a dead end. Ours wins over that.
    const codexSignedOut = engine({
      instanceId: "codex",
      driverKind: "codex",
      snapshot: { state: "available", authenticated: false },
      models: { default: "gpt-5.6" },
    });
    expect(pickDefaultEngine([codexSignedOut, FUIGO]).instanceId).toBe("fuigo");
  });

  it("does not pick it when it cannot actually answer", () => {
    // The catalogue check is what keeps the preference honest. A Fuigo with
    // no key and no login merges its catalogue down to nothing, and handing
    // somebody a bot that looks configured and cannot answer is the failure
    // this whole function exists to avoid.
    const empty = engine({ instanceId: "fuigo", driverKind: "fuigoAgent", models: {} });
    expect(pickDefaultEngine([empty, CLAUDE_SIGNED_IN]).instanceId).toBe("claude");

    // Same when the binary is not on this machine at all.
    const missing = engine({
      instanceId: "fuigo",
      driverKind: "fuigoAgent",
      snapshot: { state: "unavailable" },
      models: { default: "flux/auto" },
    });
    expect(pickDefaultEngine([missing, CLAUDE_SIGNED_IN]).instanceId).toBe("claude");
  });

  it("still prefers a signed-in engine over one that says it is not, among the rest", () => {
    // The sign-in ranking keeps its job everywhere Fuigo is not in play. This
    // is the F2 regression: a new bot used to be handed codex on a machine
    // where codex had never been signed in.
    const codexSignedOut = engine({
      instanceId: "codex",
      driverKind: "codex",
      snapshot: { state: "available", authenticated: false },
      models: { default: "gpt-5.6" },
    });
    expect(pickDefaultEngine([codexSignedOut, CLAUDE_SIGNED_IN]).instanceId).toBe("claude");

    // ...and an engine that does not answer keeps the benefit of the doubt
    // over one that says no.
    const quiet = engine({ instanceId: "kimi", driverKind: "kimiAgent", models: { default: "k3" } });
    expect(pickDefaultEngine([codexSignedOut, quiet]).instanceId).toBe("kimi");
  });

  it("answers nothing rather than something that cannot run", () => {
    // Deliberately no fallback to the first described engine: handing a bot a
    // CLI that is not installed makes it look ready and then fail on send
    // with a raw spawn error.
    expect(pickDefaultEngine([])).toEqual({ instanceId: "", model: "" });
    expect(pickDefaultEngine([engine({ instanceId: "grok", snapshot: { state: "unavailable" } })]))
      .toEqual({ instanceId: "", model: "" });
  });
});

// 1.0.4 SL-K K5 (168): an engine that lists models but names no default still gives a new bot a model.
describe("an engine with models but no default model", () => {
  it("lands a new bot on the first listed model", () => {
    const listed = engine({ instanceId: "local", models: { default: "", options: [{ id: "a" }, { id: "b" }] } });
    expect(pickDefaultEngine([listed])).toEqual({ instanceId: "local", model: "a" });
  });
  it("still skips an engine that lists nothing (Fuigo with no key)", () => {
    const empty = engine({ instanceId: "fuigo", driverKind: "fuigoAgent", models: { default: "", options: [] } });
    expect(pickDefaultEngine([empty])).toEqual({ instanceId: "", model: "" });
  });
  it("keeps the ranking for engines that name a default", () => {
    const listed = engine({ instanceId: "local", models: { default: "", options: [{ id: "a" }] } });
    expect(pickDefaultEngine([listed, CLAUDE_SIGNED_IN]).instanceId).toBe("claude");
    expect(pickDefaultEngine([CLAUDE_SIGNED_IN]).model).toBe("claude-sonnet-5");
  });
});

// Who picked a bot's engine: Murage (re-pickable when Fuigo becomes usable) or the owner (never changed).
describe("the marker for an engine Murage picked itself", () => {
  it("a bot made with the default is marked, one made with an explicit selection is not, and any later selection clears it", () => {
    removeTempDirSync(DATA_DIR);
    const store = new Store(() => ({ instanceId: "claude", model: "sonnet" }));
    const ember = store.createBot({});
    expect(store.bot(ember.id)?.engineAutoPicked).toBe(true);
    const owned = store.createBot({ modelSelection: { instanceId: "claude", model: "sonnet" } });
    expect(store.bot(owned.id)?.engineAutoPicked).toBeUndefined();
    // Cloud home only: Murage's own re-pick carries the marker and keeps it. A desktop never lets a patch write the mark.
    vi.stubEnv("MURAGE_CLOUD_ROLE", "home");
    try {
      store.patchBot(ember.id, { modelSelection: { instanceId: "fuigo", model: "flux-auto" }, engineAutoPicked: true });
      expect(store.bot(ember.id)?.engineAutoPicked).toBe(true);
    } finally { vi.unstubAllEnvs(); }
    // The owner's pick (the PATCH route sends only the selection) clears it, so it is never re-picked.
    store.patchBot(ember.id, { modelSelection: { instanceId: "claude", model: "sonnet" } });
    expect(store.bot(ember.id)?.engineAutoPicked).toBeUndefined();
    removeTempDirSync(DATA_DIR);
  });
  it("an owner's engine pick on a task of an empty bot (patchTask adoption) clears the mark", () => {
    removeTempDirSync(DATA_DIR);
    const store = new Store(() => ({ instanceId: "", model: "" }));
    const ember = store.createBot({});
    expect(store.bot(ember.id)?.engineAutoPicked).toBe(true);
    store.bot(ember.id)!.modelSelection = { instanceId: "", model: "" };
    const threadId = store.bot(ember.id)!.threadId;
    store.patchTask(ember.id, threadId, { modelSelection: { instanceId: "claude", model: "sonnet" } });
    expect(store.bot(ember.id)?.modelSelection.instanceId).toBe("claude");
    expect(store.bot(ember.id)?.engineAutoPicked).toBeUndefined();
    removeTempDirSync(DATA_DIR);
  });
});

it.each(["sonnet", ""])("selects the advertised native default %s for a new engine pick", name => {
  const models = { default: name, options: [{ id: "sonnet", selectionId: "claude@sonnet" }] };
  expect(pickDefaultEngine([{ ...CLAUDE_SIGNED_IN, models }]).model).toBe("claude@sonnet");
});

it("keeps an existing blank turn on its configured gateway alias after discovery", () => {
  const models = { default: "sonnet", options: [{ id: "sonnet", selectionId: "claude@sonnet" }] };
  expect(nativeTurnModel({ driverKind: "claudeAgent", models }, "")).toBe("sonnet");
});
