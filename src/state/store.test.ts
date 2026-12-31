import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  StoreProvider,
  agentPlansAfterEvent,
  createStreamDeltaBuffer,
  configStatusFromFrame,
  frameShowsViewedUnread,
  initialState,
  loadSnapshotBoundary,
  openNotificationTarget,
  reducer,
  useStore,
  viewedTaskBot,
  visibleNotificationThread,
  visibleMessages,
  type Action,
  type AppState,
  type Bot,
  type Group,
  type Message,
  type OptionCardData,
} from "./store";
import { intakeChips, type IntakeCardData } from "../../shared/intake-turn.js";
import { openLiveEvents, type LiveEventSourceLike, type LiveEventsPlatform } from "../lib/live-events";
import { openerAt } from "../../shared/bot-openers.js";
import { hostStoppedActivityName } from "../../shared/host-stop";
import type { RoutineRun } from "../lib/routines";
import { httpNow } from "./test-origins";

describe("stream delta buffer", () => {
  it("keeps Fuigo retry-status thought text out of the answer buffer", () => {
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const flushed: Array<Array<[string, { text: string; reasoning: string }]>> = [];
    const buffer = createStreamDeltaBuffer(entries => flushed.push(entries));
    try {
      buffer.push("fuigo18", "reasoning_text", "HTTP 503. Retrying model request.\n\n");
      buffer.push("fuigo18", "assistant_text", "Recovered answer.");
      buffer.flush();
      expect(flushed).toEqual([[["fuigo18", { text: "Recovered answer.", reasoning: "HTTP 503. Retrying model request.\n\n" }]]]);
    } finally { buffer.dispose(); vi.unstubAllGlobals(); }
  });
  it("clearText drops a retried attempt's pending answer text and keeps reasoning", () => {
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const flushed: Array<Array<[string, { text: string; reasoning: string }]>> = [];
    const buffer = createStreamDeltaBuffer(entries => flushed.push(entries));
    try {
      buffer.push("t", "assistant_text", "A1");
      buffer.push("t", "reasoning_text", "why");
      buffer.clearText("t");
      buffer.push("t", "assistant_text", "A2");
      buffer.flush();
      expect(flushed).toEqual([[["t", { text: "A2", reasoning: "why" }]]]);
    } finally { buffer.dispose(); vi.unstubAllGlobals(); }
  });
  it("flushes at about 30 Hz without rAF and emits the pending channels once", () => {
    vi.useFakeTimers();
    const callbacks = new Map<number, FrameRequestCallback>();
    let nextFrame = 1;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      const id = nextFrame++;
      callbacks.set(id, callback);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => callbacks.delete(id));
    const flushed: Array<Array<[string, { text: string; reasoning: string }]>> = [];
    try {
      const buffer = createStreamDeltaBuffer((entries) => flushed.push(entries));
      buffer.push("thread", "assistant_text", "answer");
      buffer.push("thread", "reasoning_text", "because");

      vi.advanceTimersByTime(32);
      expect(flushed).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(flushed).toEqual([[["thread", { text: "answer", reasoning: "because" }]]]);
      for (const callback of callbacks.values()) callback(100);
      expect(flushed).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("drains an intact 64 Ki UTF-16 pending delta without capping accumulated output", () => {
    vi.useFakeTimers();
    vi.stubGlobal("requestAnimationFrame", vi.fn(() => 1));
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const flushed: Array<Array<[string, { text: string; reasoning: string }]>> = [];
    try {
      const delta = "x".repeat(64 * 1024);
      const buffer = createStreamDeltaBuffer((entries) => flushed.push(entries));
      buffer.push("thread", "assistant_text", delta);
      expect(flushed).toEqual([[["thread", { text: delta, reasoning: "" }]]]);
      vi.advanceTimersByTime(100);
      expect(flushed).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("clearing or disposing cancels pending callbacks so stale tails cannot flush", () => {
    vi.useFakeTimers();
    const callbacks = new Map<number, FrameRequestCallback>();
    let staleFrame: FrameRequestCallback | undefined;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      callbacks.set(1, callback);
      staleFrame = callback;
      return 1;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => callbacks.delete(id));
    const flushed: Array<Array<[string, { text: string; reasoning: string }]>> = [];
    try {
      const buffer = createStreamDeltaBuffer((entries) => flushed.push(entries));
      buffer.push("thread", "assistant_text", "ghost");
      buffer.clear("thread");
      staleFrame?.(100);
      vi.advanceTimersByTime(100);
      expect(flushed).toEqual([]);

      buffer.push("other", "reasoning_text", "dispose-me");
      buffer.dispose();
      staleFrame?.(200);
      vi.advanceTimersByTime(100);
      expect(flushed).toEqual([]);

      // React StrictMode re-runs effect setup after cleanup; a fresh stream
      // may reuse this memoized helper without inheriting disposed deltas.
      buffer.push("reactivated", "assistant_text", "fresh");
      buffer.flush();
      expect(flushed).toEqual([[["reactivated", { text: "fresh", reasoning: "" }]]]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

type SnapshotFrame =
  | { kind: "hello"; resumed: boolean; cursor: string }
  | { kind: "message"; threadId: string; message: { id: string } };

class SnapshotEventSource implements LiveEventSourceLike {
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId?: string }) => void) | null = null;
  close = vi.fn();

  constructor(readonly url: string) {}

  message(frame: SnapshotFrame, lastEventId = "") {
    this.onmessage?.({ data: JSON.stringify(frame), lastEventId });
  }
}

describe("live agent plan", () => {
  const read = { content: "Read", status: "pending" as const };
  const fix = { content: "Fix", status: "in_progress" as const };

  it("replaces a thread's whole plan on each update and leaves other threads alone", () => {
    const first = agentPlansAfterEvent({}, { type: "plan.updated", threadId: "t1", entries: [read] });
    expect(first).toEqual({ t1: [read] });
    const second = agentPlansAfterEvent({ ...first, t2: [fix] }, { type: "plan.updated", threadId: "t1", entries: [fix] });
    expect(second).toEqual({ t1: [fix], t2: [fix] });
  });

  it("removes the card when the plan is emptied or the turn ends", () => {
    expect(agentPlansAfterEvent({ t1: [read] }, { type: "plan.updated", threadId: "t1", entries: [] })).toEqual({});
    expect(agentPlansAfterEvent({ t1: [read], t2: [fix] }, { type: "turn.completed", threadId: "t1" })).toEqual({ t2: [fix] });
  });

  it("ignores a malformed update and every other event without a new object", () => {
    const plans = { t1: [read] };
    expect(agentPlansAfterEvent(plans, { type: "plan.updated", threadId: "t1", entries: "Read" })).toBe(plans);
    expect(agentPlansAfterEvent(plans, { type: "content.delta", threadId: "t1" })).toBe(plans);
    expect(agentPlansAfterEvent(plans, { type: "turn.completed", threadId: "t9" })).toBe(plans);
    expect(agentPlansAfterEvent(plans, { type: "plan.updated", entries: [fix] })).toBe(plans);
  });

  it("normalizes what it keeps", () => {
    expect(agentPlansAfterEvent({}, { type: "plan.updated", threadId: "t1", entries: [{ content: " Ship ", status: "later" }] }))
      .toEqual({ t1: [{ content: "Ship", status: "pending" }] });
  });
});

describe("replacement snapshot boundary", () => {
  it("flushes bot frames without reconnecting when a peripheral snapshot fails", async () => {
    const sources: SnapshotEventSource[] = [];
    const applied: unknown[] = [];
    const pending: unknown[] = [];
    const scheduleRetry = vi.fn();
    let hydrated = false;
    const platform: LiveEventsPlatform = {
      createEventSource: (url) => {
        const source = new SnapshotEventSource(url);
        sources.push(source);
        return source;
      },
      isOnline: () => true,
      isVisible: () => true,
      now: Date.now,
    };
    const stop = openLiveEvents(
      {
        onSnapshotRequired: async () => {
          const chatReady = await loadSnapshotBoundary(
            async () => {},
            [{ key: "webhooks", load: async () => Promise.reject(new Error("webhooks unavailable")) }],
            (part, error) => scheduleRetry(part.key, error),
          );
          if (chatReady) {
            hydrated = true;
            applied.push(...pending.splice(0));
          }
          return chatReady;
        },
        onFrame: (frame) => {
          if (hydrated) applied.push(frame);
          else pending.push(frame);
        },
        retryMinMs: 1,
        retryMaxMs: 1,
      },
      platform,
    );

    sources[0]!.message({ kind: "hello", resumed: false, cursor: "stream00:4" });
    sources[0]!.message(
      { kind: "message", threadId: "bot-thread", message: { id: "user-1" } },
      "stream00:5",
    );
    await vi.waitFor(() => expect(applied).toHaveLength(1));

    expect(applied).toEqual([
      { kind: "message", threadId: "bot-thread", message: { id: "user-1" } },
    ]);
    expect(scheduleRetry).toHaveBeenCalledWith("webhooks", expect.any(Error));
    expect(sources).toHaveLength(1);
    expect(sources[0]!.close).not.toHaveBeenCalled();
    stop();
  });
});

describe("Chief-created operators (AUTOOP1)", () => {
  // The harness writes the inherited Auto bit to both the profile and the
  // operator's first task. The composer's mode chip reads the projection
  // below, so this is the shape the person actually sees.
  const operator = {
    id: "op",
    threadId: "op-t1",
    name: "Auto operator",
    title: "Research operator",
    description: "",
    notifications: true,
    color: "green",
    unread: false,
    autoApprove: true,
    computer: "off",
    approvePeerComms: false,
    modelSelection: { instanceId: "x", model: "y" },
    tasks: [{ threadId: "op-t1", title: "Untitled", createdAt: 1, autoApprove: true, alwaysAllow: [], unread: false }],
    messages: [],
  } as unknown as Bot;

  it("shows an inherited-Auto operator as Auto on its first thread, computer off", () => {
    const viewed = viewedTaskBot(operator);
    expect(viewed.autoApprove).toBe(true);
    expect(viewed.computer).toBe("off");
    expect(viewed.alwaysAllow ?? []).toEqual([]);
  });

  it("carries the viewed thread's server turn start, and none for an idle thread", () => {
    const busy = {
      ...operator,
      threadId: "op-t2",
      tasks: [
        { ...operator.tasks![0], busy: false, activity: "idle" },
        { threadId: "op-t2", title: "Busy", createdAt: 2, busy: true, activity: "working", turnStartedAt: 5_000 },
      ],
    } as Bot;
    expect(viewedTaskBot(busy).turnStartedAt).toBe(5_000);
    expect(viewedTaskBot({ ...busy, threadId: "op-t1" }).turnStartedAt).toBeNull();
  });

  it("shows an operator created from an Ask-mode or unattended Chief as Ask", () => {
    const asking = {
      ...operator,
      autoApprove: false,
      tasks: [{ ...operator.tasks![0], autoApprove: false }],
    } as Bot;
    expect(viewedTaskBot(asking).autoApprove).toBe(false);
  });
});

describe("notification routing", () => {
  const bots = [{ id: "bot-1", threadId: "main-thread", tasks: [{ threadId: "detached-thread" }] }];
  const groups = [{
    id: "room-1",
    threadId: "room-thread",
    tasks: [
      { threadId: "room-thread", title: "Current", createdAt: 1 },
      { threadId: "older-room-thread", title: "Older", createdAt: 0 },
    ],
  }];

  it("selects the bot and switches to the notification's exact task", () => {
    const dispatch = vi.fn();

    openNotificationTarget(dispatch, { botId: "bot-1", threadId: "detached-thread" }, { bots, groups });

    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([
      { type: "select", id: "bot-1" },
      { type: "switchTask", botId: "bot-1", threadId: "detached-thread" },
    ]);
  });

  it("opens the room when the thread is a group's — never a bot task switch that would 404", () => {
    // room approval/question notifications carry the asker bot with the
    // GROUP's thread id; the exact destination is the room itself
    const dispatch = vi.fn();

    openNotificationTarget(dispatch, { botId: "bot-1", threadId: "room-thread" }, { bots, groups });

    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([{ type: "select", id: "room-1" }]);
  });

  it("opens the room and restores the exact inactive channel task", () => {
    const dispatch = vi.fn();

    openNotificationTarget(dispatch, { botId: "bot-1", threadId: "older-room-thread" }, { bots, groups });

    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([
      { type: "select", id: "room-1" },
      { type: "switchGroupTask", groupId: "room-1", threadId: "older-room-thread" },
    ]);
  });

  it("lands on a plain bot select for a thread it cannot place, not an error", () => {
    const dispatch = vi.fn();

    openNotificationTarget(dispatch, { botId: "bot-1", threadId: "deleted-task-thread" }, { bots, groups });

    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([{ type: "select", id: "bot-1" }]);
  });

  it("finds the bot from a thread id alone (a phone notification or a deep link)", () => {
    const dispatch = vi.fn();
    expect(openNotificationTarget(dispatch, { threadId: "detached-thread" }, { bots, groups })).toBe(true);
    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([
      { type: "select", id: "bot-1" },
      { type: "switchTask", botId: "bot-1", threadId: "detached-thread" },
    ]);
  });

  it("finds the room from a thread id alone", () => {
    const dispatch = vi.fn();
    expect(openNotificationTarget(dispatch, { threadId: "older-room-thread" }, { bots, groups })).toBe(true);
    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([
      { type: "select", id: "room-1" },
      { type: "switchGroupTask", groupId: "room-1", threadId: "older-room-thread" },
    ]);
  });

  it("opens nothing for a thread nobody on this device owns, and says so", () => {
    // Hidden from this phone by its visibility scope, or deleted since.
    const dispatch = vi.fn();
    expect(openNotificationTarget(dispatch, { threadId: "someone-elses-thread" }, { bots, groups })).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("still returns true on the existing botId path", () => {
    expect(openNotificationTarget(vi.fn(), { botId: "bot-1", threadId: "deleted-task-thread" }, { bots, groups })).toBe(true);
  });

  it("identifies only the exact chat thread currently on screen", () => {
    expect(visibleNotificationThread({
      activeView: "chat",
      selectedId: "bot-1",
      bots,
      groups,
    })).toBe("main-thread");
    expect(visibleNotificationThread({
      activeView: "chat",
      selectedId: "room-1",
      bots,
      groups,
    })).toBe("room-thread");
    expect(visibleNotificationThread({
      activeView: "routines",
      selectedId: "bot-1",
      bots,
      groups,
    })).toBeNull();
  });
});

describe("hydration", () => {
  it("is false until the first snapshot lands", () => {
    expect(initialState.hydrated).toBe(false);
    expect(reducer(initialState, { type: "hydrate", ...httpNow, bots: [], groups: [], computerControl: {} }).hydrated).toBe(true);
  });
});

describe("sidebar section order", () => {
  it("takes the computer's order from hydration and from the live frame", () => {
    expect(initialState.sidebarSectionOrder).toBeUndefined();
    const none = reducer(initialState, { type: "hydrate", ...httpNow, bots: [], groups: [], computerControl: {}, sidebarSectionOrder: null });
    expect(none.sidebarSectionOrder).toBeNull();
    const hydrated = reducer(none, { type: "hydrate", ...httpNow, bots: [], groups: [], computerControl: {}, sidebarSectionOrder: ["section:Ops", "builtin:pinned"] });
    expect(hydrated.sidebarSectionOrder).toEqual(["section:Ops", "builtin:pinned"]);
    const live = reducer(hydrated, { type: "sidebarSectionOrder", order: ["builtin:pinned", "section:Ops"] });
    expect(live.sidebarSectionOrder).toEqual(["builtin:pinned", "section:Ops"]);
  });

  it("takes the projects' own order the same way", () => {
    const hydrated = reducer(initialState, { type: "hydrate", ...httpNow, bots: [], groups: [], computerControl: {}, sidebarProjectOrder: ["p2", "p1"] });
    expect(hydrated.sidebarProjectOrder).toEqual(["p2", "p1"]);
    expect(reducer(hydrated, { type: "sidebarProjectOrder", projects: ["p1", "p2"] }).sidebarProjectOrder).toEqual(["p1", "p2"]);
    expect(reducer(hydrated, { type: "hydrate", ...httpNow, bots: [], groups: [], computerControl: {} }).sidebarProjectOrder).toBeUndefined();
  });

  it("leaves it unknown when the harness does not send one", () => {
    expect(reducer(initialState, { type: "hydrate", ...httpNow, bots: [], groups: [], computerControl: {} }).sidebarSectionOrder).toBeUndefined();
  });
});

describe("config status frames", () => {
  it("keeps the room turn timeout with the existing config fields", () => {
    expect(
      configStatusFromFrame({
        xai: { configured: true },
        composio: { configured: true, mode: "managed" },
        box: { configured: false },
        vps: { configured: true, sshAlias: "homelab" },
        rooms: { turnTimeoutMinutes: 20 },
        localVm: { mode: "per-bot", maxInstances: 3 },
        opencodeGo: { configured: true },
        tts: { configured: true, ready: true, voice: "Ada" },
        profile: { name: "Ian", email: "ian@example.test" },
        features: { skillRecorder: true },
      }),
    ).toEqual({
      xai: { configured: true },
      composio: { configured: true, mode: "managed" },
      box: { configured: false },
      vps: { configured: true, sshAlias: "homelab" },
      rooms: { turnTimeoutMinutes: 20 },
      localVm: { mode: "per-bot", maxInstances: 3 },
      opencodeGo: { configured: true },
      tts: { configured: true, ready: true, voice: "Ada" },
      profile: { name: "Ian", email: "ian@example.test" },
      features: { skillRecorder: true },
    });
  });
});

describe("task rename", () => {
  it("updates the task title in local state immediately", () => {
    const bot = {
      id: "echo",
      threadId: "t1",
      name: "Echo",
      title: "",
      description: "",
      notifications: true,
      color: "green",
      unread: false,
      modelSelection: { instanceId: "x", model: "y" },
      messages: [],
      tasks: [
        { threadId: "t1", title: "New task", createdAt: 1 },
        { threadId: "t2", title: "Other", createdAt: 2 },
      ],
    } satisfies Bot;
    const next = reducer(
      { ...initialState, bots: [bot] },
      { type: "renameTask", botId: bot.id, threadId: "t1", title: "Renamed" },
    );
    expect(next.bots[0]?.tasks?.find((task) => task.threadId === "t1")?.title).toBe("Renamed");
    expect(next.bots[0]?.tasks?.find((task) => task.threadId === "t2")?.title).toBe("Other");
  });

  it("updates a channel task title in local state immediately", () => {
    const group = {
      id: "room",
      threadId: "room-task-1",
      name: "Launch",
      memberIds: [],
      defaultResponder: { kind: "everyone" },
      bulletin: "",
      unread: false,
      createdAt: 1,
      messages: [],
      tasks: [
        { threadId: "room-task-1", title: "New task", createdAt: 1 },
        { threadId: "room-task-2", title: "Other", createdAt: 2 },
      ],
    } satisfies Group;
    const next = reducer(
      { ...initialState, groups: [group] },
      { type: "renameGroupTask", groupId: group.id, threadId: "room-task-1", title: "Renamed" },
    );
    expect(next.groups[0]?.tasks?.find((task) => task.threadId === "room-task-1")?.title).toBe("Renamed");
    expect(next.groups[0]?.tasks?.find((task) => task.threadId === "room-task-2")?.title).toBe("Other");
  });
});

describe("groupPatched task pins", () => {
  const group = {
    id: "room", threadId: "task-1", name: "Launch", memberIds: [], defaultResponder: { kind: "everyone" },
    bulletin: "", unread: false, createdAt: 1, messages: [], pinnedCwd: "/work/launch", pinnedMessageId: "m1",
    tasks: [{ threadId: "task-1", title: "First", createdAt: 1, pinnedCwd: "/work/launch" }],
  } satisfies Group;

  it("drops the previous task's folder lock and pin when the server switches to a task without them", () => {
    const next = reducer({ ...initialState, groups: [group] }, { type: "groupPatched", origin: { source: "stream" }, group: { id: "room", threadId: "task-2" } });
    expect(next.groups[0]?.pinnedCwd).toBeUndefined();
    expect(next.groups[0]?.pinnedMessageId).toBeUndefined();
  });

  it("keeps pins the switch carries, and keeps them on a same-task partial update", () => {
    const switched = reducer({ ...initialState, groups: [group] }, { type: "groupPatched", origin: { source: "stream" }, group: { id: "room", threadId: "task-2", pinnedCwd: null } });
    expect(switched.groups[0]?.pinnedCwd).toBeNull();
    const renamed = reducer({ ...initialState, groups: [group] }, { type: "groupPatched", origin: { source: "stream" }, group: { id: "room", name: "Launch 2" } });
    expect(renamed.groups[0]?.pinnedCwd).toBe("/work/launch");
    expect(renamed.groups[0]?.pinnedMessageId).toBe("m1");
  });
});

describe("Teach a skill feature flag", () => {
  const config = configStatusFromFrame({
    composio: { configured: false },
    box: { configured: false },
    vps: { configured: false, sshAlias: "" },
    rooms: { turnTimeoutMinutes: 5 },
    localVm: { mode: "shared", maxInstances: 2 },
    features: { skillRecorder: true },
  });

  it("opens by default and honours an explicit off", () => {
    expect(reducer({ ...initialState, config: { ...config, features: undefined } }, { type: "showSkillRecorder", via: "entry" }).activeView).toBe("skill-recorder");
    expect(reducer({ ...initialState, config: { ...config, features: { skillRecorder: false } } }, { type: "showSkillRecorder", via: "entry" }).activeView).toBe("chat");
  });

  it("keeps Cloud out of the recorder even with the switch on", () => {
    vi.stubGlobal("location", { protocol: "murage-home:" });
    try {
      expect(reducer({ ...initialState, config }, { type: "showSkillRecorder", via: "entry" }).activeView).toBe("chat");
      expect(reducer({ ...initialState, config: { ...config, features: undefined } }, { type: "showSkillRecorder", via: "entry" }).activeView).toBe("chat");
      expect(reducer({ ...initialState, activeView: "skill-recorder" }, { type: "configStatus", config }).activeView).toBe("chat");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("opens with an explicit on and returns to chat when disabled", () => {
    const enabled = reducer({ ...initialState, config }, { type: "showSkillRecorder", via: "entry" });
    expect(enabled.activeView).toBe("skill-recorder");

    const disabled = reducer(enabled, {
      type: "configStatus",
      config: { ...config, features: { skillRecorder: false } },
    });
    expect(disabled.activeView).toBe("chat");
  });
});

describe("onboarding quiz", () => {
  const quizCard = {
    title: "What do you mostly want help with?",
    subtitle: "Pick whatever's closest; we can always expand from there.",
    options: ["Work & projects"],
  };
describe("where a fresh sign-in lands", () => {
  const member = (id: string, name: string) => ({
    id,
    threadId: `t-${id}`,
    name,
    title: "",
    description: "",
    notifications: true,
    color: "green",
    unread: false,
    modelSelection: { instanceId: "x", model: "y" },
    messages: [],
  }) as unknown as Bot;

  // A phone signs in with no stored selection, so this fallback IS its first
  // impression. It used to be `bots[0]` — creation order — which on Sean's
  // workspace meant landing on a teammate rather than on the Chief of Staff
  // that runs it. On the desktop the same line barely showed, because
  // `selectedId` persists and only a first run reaches it.
  it("opens the Chief of Staff, not whichever bot was made first", () => {
    const bruce = { ...member("bruce", "Bruce"), chiefOfStaff: true } as unknown as Bot;
    const sable = { ...member("sable", "Sable"), chiefOfStaff: true, chiefScope: "workspace" } as unknown as Bot;
    const next = reducer({ ...initialState, selectedId: "" }, {
      type: "hydrate", ...httpNow,
      bots: [bruce, sable],
      groups: [],
      computerControl: {},
    } as never);
    expect(next.selectedId).toBe("sable");
  });

  it("keeps a selection the person already made", () => {
    const sable = { ...member("sable", "Sable"), chiefOfStaff: true, chiefScope: "workspace" } as unknown as Bot;
    const next = reducer({ ...initialState, selectedId: "bruce" }, {
      type: "hydrate", ...httpNow,
      bots: [member("bruce", "Bruce"), sable],
      groups: [],
      computerControl: {},
    } as never);
    expect(next.selectedId).toBe("bruce");
  });

  it("falls back to the first bot when no Chief exists", () => {
    const next = reducer({ ...initialState, selectedId: "" }, {
      type: "hydrate", ...httpNow,
      bots: [member("one", "One"), member("two", "Two")],
      groups: [],
      computerControl: {},
    } as never);
    expect(next.selectedId).toBe("one");
  });

  it("never opens a hidden Chief", () => {
    const hidden = { ...member("ghost", "Ghost"), chiefOfStaff: true, chiefScope: "workspace", hidden: true } as unknown as Bot;
    const next = reducer({ ...initialState, selectedId: "" }, {
      type: "hydrate", ...httpNow,
      bots: [hidden, member("real", "Real")],
      groups: [],
      computerControl: {},
    } as never);
    expect(next.selectedId).toBe("real");
  });

  // 183: a returning person lands on the conversation they left; the Chief stays the landing for everyone else.
  describe("resuming the last conversation", () => {
    const chief = { ...member("sable", "Sable"), chiefOfStaff: true, chiefScope: "workspace" } as unknown as Bot;
    const land = (resumeId: string | undefined, bots: Bot[]) =>
      reducer({ ...initialState, selectedId: "" }, { type: "hydrate", ...httpNow, bots, groups: [], computerControl: {}, ...(resumeId ? { resumeId } : {}) } as never).selectedId;
    it("opens the remembered conversation when it is listed", () => {
      expect(land("bruce", [chief, member("bruce", "Bruce")])).toBe("bruce");
    });
    it("opens the Chief when the remembered one was deleted", () => {
      expect(land("gone", [chief, member("bruce", "Bruce")])).toBe("sable");
    });
    it("opens the Chief when the remembered one is hidden", () => {
      const hidden = { ...member("bruce", "Bruce"), hidden: true } as unknown as Bot;
      expect(land("bruce", [chief, hidden])).toBe("sable");
    });
    it("opens the Chief when the remembered channel is archived", () => {
      const room = { id: "room", name: "Room", hidden: true, messages: [] } as never;
      const next = reducer({ ...initialState, selectedId: "" }, { type: "hydrate", ...httpNow, bots: [chief], groups: [room], computerControl: {}, resumeId: "room" } as never);
      expect(next.selectedId).toBe("sable");
    });
    it("opens the Chief when nothing is remembered (first run, or setup not finished)", () => {
      expect(land(undefined, [chief, member("bruce", "Bruce")])).toBe("sable");
    });
  });
});

  const bot = {
    id: "echo",
    threadId: "t1",
    name: "Echo",
    title: "",
    description: "",
    notifications: true,
    color: "green",
    unread: false,
    modelSelection: { instanceId: "x", model: "y" },
    messages: [
      { id: "g", role: "bot", kind: "text", text: "Hey", at: 1 },
      { id: "q", role: "bot", kind: "options", card: quizCard, at: 2 },
    ],
    activeLeafId: "q",
  } satisfies Bot;

  it("hides the quiz as soon as the person sends a message", () => {
    const state = { ...initialState, bots: [bot], selectedId: bot.id };
    const next = reducer(state, { type: "send", botId: bot.id, text: "Hi bro" });
    expect(next.bots[0]?.messages.find((message) => message.id === "q")?.card?.dismissed).toBe(true);
  });

  // M1'S SECOND HALF. `openOnboardingCard` used to match ANY unanswered
  // options card, an intake turn included, and `send` dismisses what it
  // finds. It never mattered while the composer refused to send with a
  // question open — which is M1 itself. Now that it always sends, a send
  // would dismiss the question a beat before the same keystroke answered it,
  // and the intake route refuses a dismissed card with a 409 the composer
  // swallows: the setup conversation would silently stop on the first
  // sentence. Reproduced in a real browser before this line existed
  // (src/e2e/intake-profile-journey.human.spec.ts, "Tango").
  it("leaves a setup conversation's question alone when the person sends", () => {
    const asking: Bot = {
      ...bot,
      messages: [
        bot.messages[0]!,
        {
          id: "q",
          role: "bot",
          kind: "options",
          at: 2,
          card: { ...quizCard, intake: { step: "open", asked: 1 } },
        } as unknown as Message,
      ],
    };
    const state = { ...initialState, bots: [asking], selectedId: asking.id };
    const next = reducer(state, { type: "send", botId: asking.id, text: "write me a prices file" });
    expect(next.bots[0]?.messages.find((message) => message.id === "q")?.card?.dismissed).toBeUndefined();
  });

  it("hides the quiz when they pick an option", () => {
    const state = { ...initialState, bots: [bot], selectedId: bot.id };
    const next = reducer(state, { type: "answerCard", botId: bot.id, messageId: "q", answer: "Work & projects" });
    expect(next.bots[0]?.messages.find((message) => message.id === "q")?.card).toMatchObject({
      answered: "Work & projects",
      dismissed: true,
    });
  });

  it("puts the quiz back when they ask for it, and does not delete the field", () => {
    const state = { ...initialState, bots: [bot], selectedId: bot.id };
    const hidden = reducer(state, { type: "dismissCard", botId: bot.id, messageId: "q" });
    expect(hidden.bots[0]?.messages.find((message) => message.id === "q")?.card?.dismissed).toBe(true);

    const back = reducer(hidden, { type: "restoreCard", botId: bot.id, messageId: "q" });
    const card = back.bots[0]?.messages.find((message) => message.id === "q")?.card;
    // false, not absent: undefined means nobody decided, and the transcript
    // rule would hide the card again the moment anything follows it
    expect(card?.dismissed).toBe(false);
    expect(card?.answered).toBeUndefined();
    expect(card?.title).toBe(quizCard.title);
  });

  it("leaves a live permission card in place", () => {
    const askBot: Bot = {
      ...bot,
      messages: [
        ...bot.messages,
        {
          id: "ask",
          role: "bot",
          kind: "options",
          card: {
            title: "Approval needed",
            subtitle: "rm",
            options: ["Allow", "Deny"],
            requestId: "r1",
            tool: "Bash",
          },
          at: 3,
        },
      ],
      activeLeafId: "ask",
    };
    const state = { ...initialState, bots: [askBot], selectedId: askBot.id };
    const next = reducer(state, { type: "send", botId: askBot.id, text: "ok" });
    expect(next.bots[0]?.messages.find((message) => message.id === "ask")?.card?.dismissed).toBeUndefined();
    expect(next.bots[0]?.messages.find((message) => message.id === "q")?.card?.dismissed).toBe(true);
  });

  // 0.1.52 ASK2. A question is not a card you can wave away: whoever asked it
  // is waiting, so closing it has to mean something definite.
  const questionBot: Bot = {
    ...bot,
    messages: [
      ...bot.messages,
      {
        id: "ask",
        role: "bot",
        kind: "options",
        card: {
          title: "Question",
          subtitle: "Ship it?",
          options: ["Yes", "No"],
          requestId: "r1",
          questions: [
            { id: "q1", question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }], multiSelect: false, allowOther: true },
          ],
        },
        at: 3,
      },
    ],
    activeLeafId: "ask",
  };
  const questionState = { ...initialState, bots: [questionBot], selectedId: questionBot.id };
  const askCard = (state: ReturnType<typeof reducer>) =>
    state.bots[0]?.messages.find((message) => message.id === "ask")?.card;

  it("never hides a live question locally — the server's patch settles it", () => {
    // Hiding it here would leave the bot waiting on a card nobody can see.
    // dismissCard's request branch sends an explicit skip instead.
    expect(askCard(reducer(questionState, { type: "dismissCard", botId: questionBot.id, messageId: "ask" }))?.dismissed).toBeUndefined();
    expect(askCard(reducer(questionState, { type: "send", botId: questionBot.id, text: "ok" }))?.dismissed).toBeUndefined();
  });

  it("waits for the server on an answer or a skip rather than guessing the outcome", () => {
    const actions: Action[] = [
      { type: "answerQuestion", threadId: "t1", requestId: "r1", behavior: "answer", answers: [{ id: "q1", selected: ["Yes"] }] },
      { type: "answerQuestion", threadId: "t1", requestId: "r1", behavior: "skip" },
      { type: "sendQuestionAsMessage", botId: "echo", threadId: "t1", requestId: "r1", text: "Yes", answers: [{ id: "q1", selected: ["Yes"] }] },
    ];
    for (const action of actions) {
      const next = reducer(questionState, action);
      expect(askCard(next)?.answered).toBeUndefined();
      expect(askCard(next)?.dismissed).toBeUndefined();
      expect(next).toBe(questionState);
    }
  });
});

describe("workspace pane (F4-T3)", () => {
  const member = (id: string, name: string) => ({
    id, threadId: `t-${id}`, name, title: "", description: "", notifications: true, color: "green", unread: false,
    modelSelection: { instanceId: "x", model: "y" }, messages: [],
  }) as unknown as Bot;

  it("starts closed with no tabs", () => {
    expect(initialState.workspacePane).toEqual({ open: false, width: 440, expanded: false, compact: false, section: "files", compactView: "chat", tabs: [], activeTabId: null, closeRequest: null });
  });

  it("routes pane actions to the pane reducer and touches nothing else", () => {
    const state = { ...initialState, bots: [member("a", "A")], selectedId: "a" };
    const next = reducer(state, { type: "workspacePane", action: { type: "open", id: "t1", scope: { botId: "a", threadId: "t-a" }, relativePath: "outputs/report.md" } });
    expect(next.workspacePane.open).toBe(true);
    expect(next.workspacePane.tabs.map((tab) => tab.relativePath)).toEqual(["outputs/report.md"]);
    // Everything but the pane is the same object: the pane is not a reason
    // to re-render the transcript.
    expect(next.bots).toBe(state.bots);
    expect(next.selectedId).toBe("a");
    expect(reducer(next, { type: "workspacePane", action: { type: "activate", id: "missing" } })).toBe(next);
  });

  it("keeps the tabs, their own conversation and the width when another bot is selected", () => {
    const state = { ...initialState, bots: [member("a", "A"), member("b", "B")], selectedId: "a" };
    const opened = reducer(reducer(state,
      { type: "workspacePane", action: { type: "open", id: "t1", scope: { botId: "a", threadId: "t-a" }, relativePath: "notes.md", mode: "edit" } }),
      { type: "workspacePane", action: { type: "setWidth", width: 520 } });
    const switched = reducer(opened, { type: "select", id: "b" });
    expect(switched.selectedId).toBe("b");
    expect(switched.workspacePane).toBe(opened.workspacePane);
    expect(switched.workspacePane.tabs[0]).toMatchObject({ scope: { botId: "a", threadId: "t-a" }, mode: "edit", pinned: true });
    expect(switched.workspacePane.width).toBe(520);
  });

  it("does not take the right slot from the inspector, the computer panel or settings", () => {
    const state = reducer(initialState, { type: "workspacePane", action: { type: "show" } });
    const inspector = reducer(state, { type: "toggleInspector", open: true });
    expect(inspector.inspectorOpen).toBe(true);
    expect(inspector.workspacePane.open).toBe(true);
    const settings = reducer(inspector, { type: "toggleSettings", open: true });
    expect(settings.workspacePane.open).toBe(true);
  });
});

// E1 device acceptance (2026-09-28): a companion's "Messaged @Kessler" chip
// dispatched `select` with a bot⇄bot group id the phone never received
// (visibleToCompanion, server/sse-visibility.ts, keeps `dm: true` groups off
// companions). `selectedId` was set to that id regardless, App.tsx's lookup
// found neither a group nor a bot for it, and fell back to `state.bots[0]` —
// tapping Dax's chip for Kessler opened Numbers instead. `select` on any id
// the client does not have must be inert, on every device.
describe("select with an id neither a group nor a bot (E1, 2026-09-28)", () => {
  const member = (id: string, name: string) => ({
    id, threadId: `t-${id}`, name, title: "", description: "", notifications: true, color: "green", unread: false,
    modelSelection: { instanceId: "x", model: "y" }, messages: [],
  }) as unknown as Bot;

  it("keeps the current selection instead of falling through to another bot", () => {
    const state = { ...initialState, bots: [member("a", "A"), member("b", "B")], selectedId: "a" };
    const next = reducer(state, { type: "select", id: "group-not-sent-to-this-client" });
    expect(next.selectedId).toBe("a");
    expect(next).toBe(state);
  });

  it("still selects a real bot, and a real group, exactly as before", () => {
    const state = { ...initialState, bots: [member("a", "A"), member("b", "B")], selectedId: "a" };
    expect(reducer(state, { type: "select", id: "b" }).selectedId).toBe("b");
    const group = { id: "room-1", name: "Launch", threadId: "t-room", unread: true, members: [], dm: false } as unknown as Group;
    const withRoom = { ...state, groups: [group] };
    const selected = reducer(withRoom, { type: "select", id: "room-1" });
    expect(selected.selectedId).toBe("room-1");
    expect(selected.groups[0].unread).toBe(false);
  });
});

describe("cross-client bot creation", () => {
  it("adds an announced bot before its greeting frames arrive", () => {
    const announced = {
      id: "phone-bot",
      threadId: "phone-thread",
      name: "Scout",
      title: "",
      description: "",
      notifications: true,
      color: "green",
      unread: false,
      modelSelection: { instanceId: "codex", model: "default" },
    } satisfies Omit<Bot, "messages">;

    const added = reducer(initialState, { type: "botPatched", source: "stream", bot: announced });

    expect(added.bots).toEqual([{ ...announced, messages: [], admittedAt: 1 }]);

    const greeting = {
      id: "greeting",
      role: "bot",
      kind: "text",
      // A real opener rather than hand-written copy: the greeting is one of
      // the thirty in shared/bot-openers.ts, and that module's own test bans
      // em and en dashes. Pinning the fixture to it keeps this SSE frame
      // honest and keeps a stray dash from creeping back in here.
      text: openerAt(0, "Scout"),
      at: 2,
    } satisfies Message;
    const greeted = reducer(added, {
      type: "messageAdded",
      threadId: announced.threadId,
      message: greeting,
    });

    expect(greeted.bots[0]?.messages).toEqual([greeting]);
  });
});

describe("routine receipt retention", () => {
  const run = (id: string, scheduledFor: number, status: RoutineRun["status"]): RoutineRun => ({
    id,
    routineId: "routine",
    routineName: "Check inbox",
    target: "bot",
    botId: "echo",
    runOn: "ember",
    scheduledFor,
    status,
    manual: false,
    createdAt: scheduledFor,
  });

  it("trims finished history without hiding older active work", () => {
    const waiting = run("waiting", 0, "waiting");
    const history = Array.from({ length: 2_000 }, (_, index) =>
      run(`finished-${index}`, index + 1, "completed"),
    );

    const hydrated = reducer(initialState, {
      type: "routinesHydrated",
      routines: [],
      runs: [waiting, ...history],
    });
    expect(hydrated.routineRuns).toHaveLength(2_000);
    expect(hydrated.routineRuns).toContainEqual(waiting);

    const running = { ...waiting, status: "running" as const, startedAt: 2_000 };
    const activePatched = reducer(hydrated, {
      type: "routineRunPatched",
      run: running,
    });
    expect(activePatched.routineRuns).toContainEqual(running);

    const next = reducer(activePatched, {
      type: "routineRunPatched",
      run: run("newest", 2_001, "completed"),
    });
    expect(next.routineRuns).toHaveLength(2_000);
    expect(next.routineRuns).toContainEqual(running);
    expect(next.routineRuns[0]?.id).toBe("newest");
  });
});

describe("canonical message races", () => {
  it("does not rewind the active branch when POST repeats a user message after the reply", () => {
    const sent = {
      id: "sent",
      role: "user",
      kind: "text",
      text: "Ship it",
      at: 1,
      parentId: null,
    } satisfies Message;
    const reply = {
      id: "reply",
      role: "bot",
      kind: "text",
      text: "Done",
      at: 2,
      parentId: sent.id,
    } satisfies Message;
    const bot = {
      id: "race-bot",
      threadId: "race-thread",
      name: "Race",
      title: "",
      description: "",
      notifications: true,
      color: "green",
      unread: false,
      modelSelection: { instanceId: "codex", model: "default" },
      messages: [sent, reply],
      activeLeafId: reply.id,
    } satisfies Bot;
    const state = { ...initialState, bots: [bot] };

    const next = reducer(state, {
      type: "messageAdded",
      threadId: bot.threadId,
      message: sent,
    });

    expect(next).toBe(state);
    expect(next.bots[0]?.activeLeafId).toBe(reply.id);
    expect(next.bots[0]?.messages).toEqual([sent, reply]);
  });
});

describe("section Chiefs", () => {
  const bot = (id: string, section: string, chiefOfStaff = false) => ({
    id,
    threadId: `thread-${id}`,
    name: id,
    title: "",
    description: "",
    notifications: true,
    color: "green" as const,
    unread: false,
    modelSelection: { instanceId: "codex", model: "default" },
    section,
    chiefOfStaff,
  });

  /** The Chief carries the workspace tier; a team leader does not. */
  const chief = (id: string, section: string) => ({ ...bot(id, section, true), chiefScope: "workspace" as const });

  // The renderer half of the Chief-vanishes bug. The server half was fixed by
  // exempting the workspace tier from the same-section demotion loop; this
  // reducer kept doing it, and because the server correctly changes nothing
  // it never emits a frame that would put her back. The wrong state sticks
  // until a full hydration — which is why she came back after a restart and
  // looked like a mystery.
  it("never demotes the workspace Chief when a team leader is elected", () => {
    // The DEFAULT workspace: nobody made a section, so the Chief and the new
    // leader share sectionKey "". This is the common case, not an edge one.
    const sable = chief("sable", "");
    const bruce = bot("bruce", "");
    const state = {
      ...initialState,
      bots: [sable, bruce].map((candidate) => ({ ...candidate, messages: [] })),
    };

    const next = reducer(state, { type: "updateBot", botId: bruce.id, patch: { chiefOfStaff: true } });

    const after = next.bots.find((candidate) => candidate.id === sable.id);
    expect(after?.chiefOfStaff, "the Chief was fired by electing a team leader").toBe(true);
    expect(after?.chiefScope).toBe("workspace");
    expect(next.bots.find((candidate) => candidate.id === bruce.id)?.chiefOfStaff).toBe(true);
  });

  it("never demotes the workspace Chief on a broadcast frame either", () => {
    // The same loop exists twice. Fixing only the optimistic one would paint
    // correctly and then get it wrong a network round-trip later.
    const sable = chief("sable", "");
    const bruce = bot("bruce", "");
    const state = {
      ...initialState,
      bots: [sable, bruce].map((candidate) => ({ ...candidate, messages: [] })),
    };

    const next = reducer(state, { type: "botPatched", source: "stream", bot: { ...bruce, chiefOfStaff: true } });

    expect(next.bots.find((candidate) => candidate.id === sable.id)?.chiefOfStaff).toBe(true);
  });

  it("hands off only within the patched bot's section", () => {
    const workChief = bot("work-a", "Work", true);
    const workCandidate = bot("work-b", "Work");
    const personalChief = bot("personal", "Personal", true);
    const state = {
      ...initialState,
      bots: [workChief, workCandidate, personalChief].map((candidate) => ({ ...candidate, messages: [] })),
    };

    const next = reducer(state, {
      type: "botPatched", source: "stream",
      bot: { ...workCandidate, chiefOfStaff: true },
    });

    expect(next.bots.find((candidate) => candidate.id === workChief.id)?.chiefOfStaff).toBe(false);
    expect(next.bots.find((candidate) => candidate.id === workCandidate.id)?.chiefOfStaff).toBe(true);
    expect(next.bots.find((candidate) => candidate.id === personalChief.id)?.chiefOfStaff).toBe(true);
  });

  it("keeps other section Chiefs during an optimistic settings update", () => {
    const workChief = bot("work-a", "Work", true);
    const workCandidate = bot("work-b", "Work");
    const personalChief = bot("personal", "Personal", true);
    const state = {
      ...initialState,
      bots: [workChief, workCandidate, personalChief].map((candidate) => ({ ...candidate, messages: [] })),
    };

    const next = reducer(state, {
      type: "updateBot",
      botId: workCandidate.id,
      patch: { chiefOfStaff: true },
    });

    expect(next.bots.find((candidate) => candidate.id === workChief.id)?.chiefOfStaff).toBe(false);
    expect(next.bots.find((candidate) => candidate.id === workCandidate.id)?.chiefOfStaff).toBe(true);
    expect(next.bots.find((candidate) => candidate.id === personalChief.id)?.chiefOfStaff).toBe(true);
  });

  // The tier and the lone-worker branch ride the same optimistic path as the
  // flag, and both have a shape the renderer must not persist: "section" is
  // a wire word meaning "drop the tier", and `individual: false` is spelled
  // as an absent field everywhere else in the app.
  // CHIEF-TRANSFER D2 (merged after these rows were written): while a workspace Chief exists the role moves only through a committed
  // transfer (the server answers 409 chief-transfer-required to a direct PATCH), so the optimistic updateBot never paints a handover.
  // The three rows that used to assert the painted handover now assert that nothing is painted; the committed transfer arrives as a
  // botPatched from the server, not as this optimistic patch.
  it("does not paint a workspace handover while a workspace Chief exists (the transfer sheet owns it)", () => {
    const ember = { ...bot("ember", ""), chiefOfStaff: true, chiefScope: "workspace" as const };
    const rex = { ...bot("rex", "Sales"), chiefOfStaff: true };
    const state = {
      ...initialState,
      bots: [ember, rex].map((candidate) => ({ ...candidate, messages: [] })),
    };

    const next = reducer(state, {
      type: "updateBot",
      botId: rex.id,
      patch: { chiefOfStaff: true, chiefTier: "workspace", individual: false },
    });

    expect(next.bots.find((candidate) => candidate.id === rex.id)?.chiefScope).toBeUndefined();
    expect(next.bots.find((candidate) => candidate.id === ember.id)?.chiefScope).toBe("workspace");
    expect(next.bots.find((candidate) => candidate.id === ember.id)?.chiefOfStaff).toBe(true);
  });

  it("paints no handover for a member promotion while a workspace Chief exists, whatever its engine or team", () => {
    const ember = { ...bot("ember", "Ops"), chiefOfStaff: true, chiefScope: "workspace" as const };
    const lead = { ...bot("lead", "Ops"), chiefOfStaff: true };
    const rex = { ...bot("rex", "Sales"), chiefOfStaff: false };
    for (const agentsMcp of [false, true]) {
      const state = {
        ...initialState,
        instances: [{ instanceId: "codex", capabilities: { agentsMcp } }] as unknown as typeof initialState.instances,
        bots: [ember, lead, rex].map((candidate) => ({ ...candidate, messages: [] })),
      };
      const next = reducer(state, {
        type: "updateBot",
        botId: rex.id,
        patch: { chiefOfStaff: true, chiefTier: "workspace", individual: false },
      });
      expect(next.bots.find((candidate) => candidate.id === ember.id)?.chiefOfStaff).toBe(true);
      expect(next.bots.find((candidate) => candidate.id === ember.id)?.chiefScope).toBe("workspace");
      expect(next.bots.find((candidate) => candidate.id === lead.id)?.chiefOfStaff).toBe(true);
      expect(next.bots.find((candidate) => candidate.id === rex.id)?.chiefOfStaff).toBe(false);
    }
  });

  it("never folds the wire-only tier word into a bot", () => {
    // no workspace Chief exists here, so the ordinary optimistic path runs (D2 blocks only a move while one exists)
    const rex = { ...bot("rex", "Sales"), chiefOfStaff: true };
    const state = { ...initialState, bots: [{ ...rex, messages: [] }] };

    const next = reducer(state, {
      type: "updateBot",
      botId: rex.id,
      patch: { chiefOfStaff: true, chiefTier: "section", individual: false },
    });

    expect(next.bots[0]?.chiefScope).toBeUndefined();
    expect(JSON.stringify(next.bots[0])).not.toContain("section\":\"section");
  });

  it("spells the lone-worker branch as absent, never false", () => {
    const bruce = { ...bot("bruce", "Market Fixture"), individual: true };
    const state = { ...initialState, bots: [{ ...bruce, messages: [] }] };

    const cleared = reducer(state, {
      type: "updateBot",
      botId: bruce.id,
      patch: { chiefOfStaff: false, chiefTier: null, individual: false },
    });
    expect(cleared.bots[0]?.individual).toBeUndefined();

    const set = reducer(cleared, {
      type: "updateBot",
      botId: bruce.id,
      patch: { chiefOfStaff: false, chiefTier: null, individual: true },
    });
    expect(set.bots[0]?.individual).toBe(true);
  });
});

describe("pending queued chip", () => {
  const bot = {
    id: "b1",
    threadId: "t1",
    name: "Ada",
    title: "",
    description: "",
    notifications: false,
    color: "green",
    unread: false,
    modelSelection: { instanceId: "acp", model: "fake" },
  } satisfies Omit<Bot, "messages">;

  it("shows a send the moment it starts and removes it when the server answers", () => {
    const withBot = reducer(initialState, { type: "botPatched", source: "stream", bot });
    const sending = reducer(withBot, { type: "sendingStarted", threadId: "t1", sendId: "s1", text: "while you work" });
    expect(sending.pendingQueued).toEqual({ t1: [{ queueId: "sending:s1", text: "while you work", sending: true, sendId: "s1", local: true }] });
    // a repeated start (retry) does not double the line
    expect(reducer(sending, { type: "sendingStarted", threadId: "t1", sendId: "s1", text: "while you work" })).toBe(sending);
    // queued: the Sending line is replaced by the server's queued chip
    const queued = reducer(reducer(sending, { type: "sendingSettled", threadId: "t1", sendId: "s1" }), {
      type: "pendingQueued", threadId: "t1", queueId: "q9", text: "while you work",
    });
    expect(queued.pendingQueued).toEqual({ t1: [{ queueId: "q9", text: "while you work" }] });
    // refused or steered: nothing is left behind
    expect(reducer(sending, { type: "sendingSettled", threadId: "t1", sendId: "s1" }).pendingQueued).toEqual({});
    // settling something unknown is a no-op
    expect(reducer(withBot, { type: "sendingSettled", threadId: "t1", sendId: "nope" })).toBe(withBot);
  });

  it("every send goes through the persisted outbox and shows its Sending line, whatever the busy flags say", () => {
    const source = readFileSync(fileURLToPath(new URL("./store.tsx", import.meta.url)), "utf8");
    for (const action of ['case "send": {', 'case "sendGroup": {']) {
      const body = source.slice(source.indexOf(action), source.indexOf("break;", source.indexOf(action) + 400));
      expect(body, action).toContain("deliveryRef.current.submit(");
      // not gated on a client busy flag: that was the invisible interval
      expect(body, action).not.toMatch(/\.busy\b|busyBotId/);
    }
    const delivery = readFileSync(fileURLToPath(new URL("./send-delivery.ts", import.meta.url)), "utf8");
    // inside begin(): the entry is durable in the outbox before its Sending line shows (U36 routes it through a showSending helper)
    const begin = delivery.slice(delivery.indexOf("function begin("));
    expect(begin.indexOf("deps.outbox.add(entry)")).toBeGreaterThanOrEqual(0);
    expect(begin.indexOf("deps.outbox.add(entry)")).toBeLessThan(begin.indexOf("showSending(entry)"));
  });

  it("the server's pending list replaces the chips after a reload and keeps only the sends this device is still delivering", () => {
    const withBot = reducer(initialState, { type: "botPatched", source: "stream", bot });
    const hydrated = reducer(withBot, {
      type: "hydrate", ...httpNow, bots: [{ ...bot, messages: [] }], groups: [], computerControl: {},
      pendingSends: { t1: [
        { queueId: "q1", sendId: "a", text: "queued earlier", state: "queued" },
        { queueId: "sending:b", sendId: "b", text: "being handed over", state: "sending" },
      ] },
    });
    expect(hydrated.pendingQueued.t1).toEqual([
      { queueId: "q1", text: "queued earlier", sendId: "a" },
      { queueId: "sending:b", text: "being handed over", sendId: "b", sending: true },
    ]);
    // a line this device is delivering with no server record yet stays; a stale chip the server no longer lists goes
    const local = reducer(reducer(hydrated, { type: "sendingStarted", threadId: "t1", sendId: "c", text: "mine" }), {
      type: "pendingQueued", threadId: "t1", queueId: "stale", text: "drained meanwhile",
    });
    const next = reducer(local, { type: "serverSends", threadId: "t1", pending: [{ queueId: "q1", sendId: "a", text: "queued earlier", state: "queued" }] });
    expect(next.pendingQueued.t1).toEqual([
      { queueId: "q1", text: "queued earlier", sendId: "a" },
      { queueId: "sending:c", text: "mine", sending: true, sendId: "c", local: true },
    ]);
    // when the server takes the send over (queued under its own id) the local Sending line yields to it
    const taken = reducer(next, { type: "serverSends", threadId: "t1", pending: [{ queueId: "q2", sendId: "c", text: "mine", state: "queued" }] });
    expect(taken.pendingQueued.t1).toEqual([{ queueId: "q2", text: "mine", sendId: "c" }]);
    // nothing pending anywhere: no chips
    expect(reducer(taken, { type: "serverSends", threadId: "t1", pending: [] }).pendingQueued).toEqual({});
  });

  it.each(["first page and switch back", "cache", "delta", "hydrate", "new bot", "creation reply", "live receipt"])(
    "keeps refused decisions when the matching line arrives via %s", (source) => {
      const threadId = bot.threadId;
      const pending = [
        { queueId: "q1", sendId: "a", text: "Check totals", state: "refused", notice: "notConfirmed", noticeDetail: "followUp" },
        { queueId: "q2", sendId: "b", text: "Check dates", state: "refused", notice: "refused" },
      ] as const;
      const messages = pending.map(({ queueId, sendId, text }, at): Message =>
        ({ id: sendId, role: "user", kind: "text", queueId, sendId, text, at }));
      const page = { ...bot, messages };
      const roster = { type: "hydrate" as const, ...httpNow, groups: [], computerControl: {} };
      let state = reducer(initialState, {
        ...roster, bots: source === "new bot" ? [] : [{ ...bot, messages: [], tasks: [{ threadId, title: "Work", createdAt: 1 }] }],
        pendingSends: { [threadId]: [...pending] },
      });
      const cards = state.pendingQueued[threadId];
      expect(cards).toMatchObject([{ refused: { followUp: true } }, { refused: { notice: "refused" } }]);
      const apply = (action: Action) => { state = reducer(state, action); };
      if (source === "first page and switch back") {
        apply({ type: "firstPageStarted", threadId });
        apply({ type: "firstPage", threadId, generation: state.transcriptGeneration[threadId] ?? 0, page: { messages } });
        expect(state.bots[0]!.messages).toEqual(messages);
        expect(state.pendingQueued[threadId]).toEqual(cards);
        apply({ type: "taskSwitched", source: "local", bot: { ...bot, threadId: "t2", messages: [] } });
        expect(state.bots[0]!.threadId).toBe("t2");
        apply({ type: "taskSwitched", source: "local", bot: page });
      } else if (source === "cache") {
        apply({ type: "conversationFromCache", botId: bot.id, entry: { ownerId: bot.id, threadId, messages } });
      } else if (source === "delta") {
        apply({ type: "threadDeltaApplied", ...httpNow, intent: 0, bot: { ...bot, threadDelta: { messages } } });
      } else if (source === "hydrate") {
        apply({ ...roster, bots: [page] });
      } else if (source === "new bot") {
        apply({ type: "botPatched", source: "stream", bot: page });
      } else if (source === "creation reply") {
        apply({ type: "botAdded", ...httpNow, bot: page });
      } else {
        for (const { queueId } of pending) apply({ type: "consumePendingQueued", threadId, queueId });
      }
      if (source !== "live receipt") expect(state.bots[0]!.messages).toEqual(messages);
      expect(state.pendingQueued[threadId]).toEqual(cards);
      apply({ type: "serverSends", threadId, pending: [] });
      expect(state.pendingQueued[threadId]).toBeUndefined();
    },
  );

  it("another client's pending send (a phone) shows on this desktop from the server's list alone", () => {
    const withBot = reducer(initialState, { type: "botPatched", source: "stream", bot });
    const seen = reducer(withBot, { type: "serverSends", threadId: "t1", pending: [{ queueId: "q7", sendId: "phone-1", text: "from my phone", state: "queued" }] });
    expect(seen.pendingQueued.t1).toEqual([{ queueId: "q7", text: "from my phone", sendId: "phone-1" }]);
  });

  it("records queue-fallback text and drops it when that user line lands", () => {
    const withBot = reducer(initialState, { type: "botPatched", source: "stream", bot });
    const queued = reducer(withBot, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "q1",
      text: "later",
    });
    expect(queued.pendingQueued).toEqual({ t1: [{ queueId: "q1", text: "later" }] });
    const landed = reducer(queued, {
      type: "consumePendingQueued",
      threadId: "t1",
      queueId: "q1",
    });
    expect(landed.pendingQueued).toEqual({});
  });

  it("keeps a Shift+Enter multiline message as one entry", () => {
    const withBot = reducer(initialState, { type: "botPatched", source: "stream", bot });
    const queued = reducer(withBot, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "q-ml",
      text: "line one\nline two",
    });
    expect(queued.pendingQueued).toEqual({ t1: [{ queueId: "q-ml", text: "line one\nline two" }] });
    const landed = reducer(queued, {
      type: "consumePendingQueued",
      threadId: "t1",
      queueId: "q-ml",
    });
    expect(landed.pendingQueued).toEqual({});
  });

  it("leaves the chip on the old thread after a task switch", () => {
    const withBot = reducer(initialState, { type: "botPatched", source: "stream", bot });
    const queued = reducer(withBot, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "q-stay",
      text: "stay here",
    });
    const switched = reducer(queued, {
      type: "botPatched", source: "stream",
      bot: { ...bot, threadId: "t2", messages: [] },
    });
    expect(switched.pendingQueued).toEqual({ t1: [{ queueId: "q-stay", text: "stay here" }] });
    expect(switched.pendingQueued[switched.bots[0]!.threadId]).toBeUndefined();
    const drained = reducer(switched, {
      type: "consumePendingQueued",
      threadId: "t1",
      queueId: "q-stay",
    });
    expect(drained.pendingQueued).toEqual({});
  });

  it("consumes only the matching queue id when two pending lines share text", () => {
    const withBot = reducer(initialState, { type: "botPatched", source: "stream", bot });
    const first = reducer(withBot, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "qa",
      text: "same",
    });
    const both = reducer(first, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "qb",
      text: "same",
    });
    expect(both.pendingQueued).toEqual({
      t1: [
        { queueId: "qa", text: "same" },
        { queueId: "qb", text: "same" },
      ],
    });
    const afterOther = reducer(both, {
      type: "consumePendingQueued",
      threadId: "t1",
      queueId: "qa",
    });
    expect(afterOther.pendingQueued).toEqual({ t1: [{ queueId: "qb", text: "same" }] });
  });

  it("does not add a chip when the drain frame arrives before the POST continuation", () => {
    const withBot = reducer(initialState, { type: "botPatched", source: "stream", bot });
    const drained = reducer(withBot, {
      type: "consumePendingQueued",
      threadId: "t1",
      queueId: "q1",
    });
    expect(drained.pendingQueued).toEqual({});
    const late = reducer(drained, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "q1",
      text: "later",
    });
    expect(late.pendingQueued).toEqual({});
    expect(late.consumedQueueIds).toEqual({});
  });

  it("reconciles a missed drain from hydration and rejects its late POST continuation", () => {
    const withBot = reducer(initialState, { type: "botPatched", source: "stream", bot });
    const queued = reducer(withBot, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "q-snapshot",
      text: "already ran",
    });
    const canonical = {
      id: "m-snapshot",
      at: 100,
      role: "user",
      kind: "text",
      text: "already ran",
      queueId: "q-snapshot",
    } satisfies Message;
    const hydrated = reducer(queued, {
      type: "hydrate", ...httpNow,
      bots: [{ ...bot, messages: [canonical] }],
      groups: [],
      computerControl: {},
    });

    expect(hydrated.pendingQueued).toEqual({});
    expect(hydrated.consumedQueueIds["q-snapshot"]).toBe(true);
    const late = reducer(hydrated, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "q-snapshot",
      text: "already ran",
    });
    expect(late.pendingQueued).toEqual({});
    expect(late.consumedQueueIds["q-snapshot"]).toBeUndefined();
  });

  it("bounds unmatched queue tombstones from other clients", () => {
    const withBot = reducer(initialState, { type: "botPatched", source: "stream", bot });
    let state = withBot;
    for (let index = 0; index < 100; index += 1) {
      state = reducer(state, {
        type: "consumePendingQueued",
        threadId: "t1",
        queueId: `foreign-${index}`,
      });
    }

    expect(Object.keys(state.consumedQueueIds)).toHaveLength(64);
    expect(state.consumedQueueIds["foreign-0"]).toBeUndefined();
    expect(state.consumedQueueIds["foreign-99"]).toBe(true);

    const late = reducer(state, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "foreign-99",
      text: "already drained",
    });
    expect(late.pendingQueued).toEqual({});
    expect(late.consumedQueueIds["foreign-99"]).toBeUndefined();
  });

  it("drops a cancelled pending chip without waiting for drain", () => {
    const withBot = reducer(initialState, { type: "botPatched", source: "stream", bot });
    const queued = reducer(withBot, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "q-drop",
      text: "never mind",
    });
    const cancelled = reducer(queued, {
      type: "cancelQueued",
      botId: "b1",
      queueId: "q-drop",
    });
    expect(cancelled.pendingQueued).toEqual({});
  });

  it("drops a cancelled channel follow-up from its original task", () => {
    const queued = reducer(initialState, {
      type: "pendingQueued",
      threadId: "room-task-1",
      queueId: "q-room-drop",
      text: "never mind",
    });
    const cancelled = reducer(queued, {
      type: "cancelGroupQueued",
      groupId: "room-1",
      threadId: "room-task-1",
      queueId: "q-room-drop",
    });
    expect(cancelled.pendingQueued).toEqual({});
  });
});

// Upstream #1527: the desktop holds a page of each thread and pages back.
describe("scrollback pages", () => {
  const message = (id: string, at: number) =>
    ({ id, at, role: "user", kind: "text", text: id }) as never as Message;
  const bot = {
    id: "bot-1",
    threadId: "thread-1",
    messages: [message("m3", 3), message("m4", 4)],
    hasMore: true,
  } as never as Bot;
  const state = { ...initialState, bots: [bot] };

  it("marks the thread loading so one scroll cannot ask twice", () => {
    const loading = reducer(state, { type: "loadOlderMessages", threadId: "thread-1" });
    expect(loading.loadingOlder["thread-1"]).toBe(true);
    expect(reducer(loading, { type: "loadOlderMessages", threadId: "thread-1" })).toBe(loading);
  });

  it("prepends a page, keeps held copies, and clears the flag", () => {
    const loading = reducer(state, { type: "loadOlderMessages", threadId: "thread-1" });
    const next = reducer(loading, {
      type: "olderMessages",
      threadId: "thread-1",
      generation: loading.transcriptGeneration["thread-1"] ?? 0,
      // m3 overlaps the page this client already holds
      messages: [message("m1", 1), message("m2", 2), { ...message("m3", 3), text: "stale copy" }],
      hasMore: false,
    });
    expect(next.bots[0].messages.map((m) => m.id)).toEqual(["m1", "m2", "m3", "m4"]);
    expect(next.bots[0].messages[2].text).toBe("m3");
    expect(next.bots[0].hasMore).toBe(false);
    expect(next.loadingOlder).toEqual({});
  });

  it("drops a page that was in flight across a rewind, and stops the spinner", () => {
    const withLeaf = { ...bot, activeLeafId: "m4" } as never as Bot;
    const loading = reducer({ ...initialState, bots: [withLeaf] }, { type: "loadOlderMessages", threadId: "thread-1" });
    const generation = loading.transcriptGeneration["thread-1"] ?? 0;
    const rewound = reducer(loading, { type: "threadActive", threadId: "thread-1", activeLeafId: "m3" });
    expect(rewound.transcriptGeneration["thread-1"]).not.toBe(generation);
    const landed = reducer(rewound, { type: "olderMessages", threadId: "thread-1", generation, messages: [message("abandoned", 1)], hasMore: false });
    expect(landed.bots[0].messages.map((m) => m.id)).toEqual(["m3", "m4"]);
    expect(landed.bots[0].hasMore).toBe(true);
    expect(landed.loadingOlder).toEqual({});
  });

  it("drops a page asked for in the thread this bot switched away from", () => {
    const generation = state.transcriptGeneration["thread-1"] ?? 0;
    const away = reducer(state, { type: "taskSwitched", source: "local", bot: { ...bot, threadId: "thread-2", messages: [message("n1", 1)], hasMore: false } });
    const back = reducer(away, { type: "taskSwitched", source: "local", bot: { ...bot, messages: [message("m4", 4)], hasMore: true } });
    const landed = reducer(back, { type: "olderMessages", threadId: "thread-1", generation, messages: [message("m3", 3)], hasMore: true });
    expect(landed.bots[0].messages.map((m) => m.id)).toEqual(["m4"]);
  });

  it("drops a page that raced a fresh snapshot", () => {
    const generation = state.transcriptGeneration["thread-1"] ?? 0;
    const hydrated = reducer(state, { type: "hydrate", ...httpNow, bots: [bot], groups: [], computerControl: {} });
    const landed = reducer(hydrated, { type: "olderMessages", threadId: "thread-1", generation, messages: [message("m2", 2)], hasMore: true });
    expect(landed.bots[0].messages.map((m) => m.id)).toEqual(["m3", "m4"]);
  });

  it("still lands a page over messages that arrived while it was on the wire", () => {
    const loading = reducer(state, { type: "loadOlderMessages", threadId: "thread-1" });
    const generation = loading.transcriptGeneration["thread-1"] ?? 0;
    const appended = reducer(loading, { type: "messageAdded", threadId: "thread-1", message: message("m5", 5) });
    const patched = reducer(appended, { type: "messagePatched", threadId: "thread-1", message: { ...message("m4", 4), text: "edited" } });
    const landed = reducer(patched, { type: "olderMessages", threadId: "thread-1", generation, messages: [message("m2", 2)], hasMore: true });
    expect(landed.bots[0].messages.map((m) => m.id)).toEqual(["m2", "m3", "m4", "m5"]);
    expect(landed.bots[0].messages[2].text).toBe("edited");
    expect(landed.loadingOlder).toEqual({});
  });

  it("takes a switched thread's scrollback answer from its own page, never the previous thread's", () => {
    // an unpaged answer: the whole thread, so no marker at all
    const { hasMore: _previous, ...unpaged } = bot;
    const switched = reducer(state, { type: "taskSwitched", source: "local", bot: { ...unpaged, threadId: "thread-2", messages: [message("n1", 1)] } });
    expect(switched.bots[0].hasMore).toBeUndefined();
    // the same move arriving as a bot frame with a transcript
    const framed = reducer(state, { type: "botPatched", source: "stream", bot: { ...unpaged, threadId: "thread-2", tasks: undefined, messages: [message("n1", 1)] } });
    expect(framed.bots[0].threadId).toBe("thread-2");
    expect(framed.bots[0].hasMore).toBeUndefined();
  });

  it("keeps how far this client paged back when a same-thread frame carries a page", () => {
    const paged = reducer(state, { type: "olderMessages", threadId: "thread-1", generation: 0, messages: [message("m1", 1)], hasMore: false });
    const framed = reducer(paged, { type: "botPatched", source: "stream", bot: { ...bot, messages: [message("m4", 4)], hasMore: true } });
    expect(framed.bots[0].messages.map((m) => m.id)).toEqual(["m1", "m3", "m4"]);
    expect(framed.bots[0].hasMore).toBe(false);
  });

  it("answers the scrollback question from a room payload that carries a transcript", () => {
    const group = {
      id: "room",
      threadId: "room-thread",
      name: "Room",
      memberIds: [],
      defaultResponder: { kind: "mentions" },
      createdAt: 1,
      bulletin: "",
      unread: false,
      messages: [message("m9", 9)],
      hasMore: true,
    } as never as Group;
    const withRoom = { ...initialState, groups: [group] };
    const complete = reducer(withRoom, {
      type: "groupPatched", origin: { source: "stream" },
      group: { id: "room", threadId: "room-thread", messages: [message("m8", 8), message("m9", 9)] },
    });
    expect(complete.groups[0].hasMore).toBe(false);
    expect(complete.transcriptGeneration["room-thread"]).toBe(1);
    const renamed = reducer(withRoom, { type: "groupPatched", origin: { source: "stream" }, group: { id: "room", name: "Renamed" } });
    expect(renamed.groups[0].hasMore).toBe(true);
    expect(renamed.transcriptGeneration["room-thread"]).toBeUndefined();
    const older = reducer(withRoom, { type: "olderMessages", threadId: "room-thread", generation: 0, messages: [message("m7", 7)], hasMore: false });
    expect(older.groups[0].messages.map((m) => m.id)).toEqual(["m7", "m9"]);
    expect(older.groups[0].hasMore).toBe(false);
  });
});

describe("messageAdded leaf adoption", () => {
  it("adopts an edited branch only on the authoritative thread event, then its answer", () => {
    const original = { id: "original", at: 1, parentId: null, role: "user", kind: "text", text: "v1" } as Message;
    const reply = { id: "reply", at: 2, parentId: "original", role: "bot", kind: "text", text: "old answer" } as Message;
    const edited = { ...original, id: "edited", at: 3, text: "v2" };
    const state = { ...initialState, bots: [{ id: "bot-1", threadId: "thread-1", messages: [original, reply], activeLeafId: reply.id } as Bot] };
    const fork = reducer(state, { type: "messageAdded", threadId: "thread-1", message: edited });
    expect(fork.bots[0].activeLeafId).toBe(reply.id);
    const selected = reducer(fork, { type: "threadActive", threadId: "thread-1", activeLeafId: edited.id });
    expect(selected.bots[0].activeLeafId).toBe(edited.id);
    const answered = reducer(selected, { type: "messageAdded", threadId: "thread-1", message: { ...reply, id: "new-answer", parentId: edited.id, text: "new answer" } });
    expect(answered.bots[0].activeLeafId).toBe("new-answer");
    expect(visibleMessages(answered.bots[0]).map((message) => message.text)).toEqual(["v2", "new answer"]);
    const late = reducer(answered, { type: "messageAdded", threadId: "thread-1", message: { ...original, id: "unrelated-late-user" } });
    expect(late.bots[0].activeLeafId).toBe("new-answer");
  });

  const baseBot = {
    id: "bot-1",
    threadId: "thread-1",
    messages: [
      { id: "m1", at: 1, role: "bot", kind: "text", text: "turn done" },
      { id: "m2", at: 2, parentId: "m1", role: "user", kind: "text", text: "next question" },
    ],
    activeLeafId: "m2",
  } as never as Bot;
  const state = { ...initialState, bots: [baseBot] };

  it("adopts the leaf for a message chaining onto it", () => {
    const next = reducer(state, {
      type: "messageAdded",
      threadId: "thread-1",
      message: { id: "m3", at: 3, parentId: "m2", role: "bot", kind: "text", text: "reply" } as never as Message,
    });
    expect(next.bots[0].activeLeafId).toBe("m3");
  });

  it("keeps the leaf when a late artifact is chain-inserted mid-branch", () => {
    // the settle-time screenshot arrives parented to m1 while m2 is the leaf
    const next = reducer(state, {
      type: "messageAdded",
      threadId: "thread-1",
      message: { id: "shot", at: 3, parentId: "m1", role: "bot", kind: "screen", png: "x" } as never as Message,
    });
    expect(next.bots[0].activeLeafId).toBe("m2"); // the user's message stays the tail
    expect(next.bots[0].messages.map((m) => m.id)).toContain("shot");
  });
});

describe("messageAdded avatar motion", () => {
  const baseBot = {
    id: "bot-1",
    threadId: "thread-1",
    messages: [{ id: "m1", at: 1, role: "user", kind: "text", text: "do the thing" }],
    activeLeafId: "m1",
  } as never as Bot;
  const state = { ...initialState, bots: [baseBot] };
  const added = (message: Record<string, unknown>) =>
    reducer(state, { type: "messageAdded", threadId: "thread-1", message: { id: "m2", at: 2, parentId: "m1", role: "bot", kind: "activity", ...message } as never as Message });
  const patched = (message: Record<string, unknown>) =>
    reducer(added({ tool: { name: "Bash" } }), { type: "messagePatched", threadId: "thread-1", message: { id: "m2", at: 2, parentId: "m1", role: "bot", kind: "activity", ...message } as never as Message });

  it("plays the failure motion for a failed tool run", () => {
    expect(added({ tool: { name: "Bash", ok: false } }).mascotMotion?.kind).toBe("failure");
    expect(added({ tool: { name: "error: claude exited null before result", ok: false } }).mascotMotion?.kind).toBe("failure");
    expect(patched({ tool: { name: "Bash", ok: false } }).mascotMotion?.kind).toBe("failure");
  });

  it("does not play the failure motion for a step the engine never ran", () => {
    const cut = { tool: { name: "write", ok: false, notRun: true as const, notRunFile: "report.md" } };
    expect(added(cut).mascotMotion).toBeNull();
    expect(patched(cut).mascotMotion?.kind).not.toBe("failure");
  });

  it("does not play the failure motion for a host-stop notice (a neutral stop, STOP2)", () => {
    // shared/host-stop.ts: ok:false with the "stopped:" name is the StoppedRow,
    // never a red card — the avatar must not flinch at it either.
    const stopped = { tool: { name: hostStoppedActivityName("the model connection it was using was changed or turned off"), ok: false } };
    expect(added(stopped).mascotMotion).toBeNull();
    expect(patched(stopped).mascotMotion?.kind).not.toBe("failure");
    // the notice itself still lands in the transcript
    expect(added(stopped).bots[0].messages.map((m) => m.id)).toEqual(["m1", "m2"]);
  });
});

// ── the renderer's half of three wire contracts ────────────────────────
//
// The first two are TYPE contracts, so the test that enforces them is
// `tsc -p tsconfig.json --noEmit` and not this runner: each fixture is
// written with `satisfies`, so deleting the field it pins fails the build
// with a real error. The runtime assertions below them are the weaker half
// — they check the value survives the reducer, which it would even with the
// type missing. Both halves are stated plainly rather than dressed up.
const bare = (id: string, name: string) => ({
  id,
  threadId: `t-${id}`,
  name,
  title: "",
  description: "",
  notifications: true,
  color: "green",
  unread: false,
  modelSelection: { instanceId: "x", model: "y" },
  messages: [],
}) as unknown as Bot;

describe("wire shapes the renderer must declare", () => {
  it("carries an intake payload on an options card", () => {
    // Imported from shared/intake-turn.ts, never re-declared here: the
    // server's OptionCardData holds the same field from the same file, and
    // two declarations of one wire shape is how the two ends drift.
    const intake = {
      step: "confirm",
      outcome: "profile",
      candidate: { slug: "day-trader", name: "Day Trader", skillNames: ["Charting"] },
      asked: 2,
    } satisfies IntakeCardData;
    const card = {
      title: "Set this up?",
      subtitle: "Day Trader",
      // Never matched by label: chips are answered BY INDEX (see the CHIP
      // ORDER note in shared/intake-turn.ts). Built by the shared builder so
      // the wrong order is not expressible.
      options: [...intakeChips("confirm-profile")],
      intake,
    } satisfies OptionCardData;

    const bot = {
      ...bare("echo", "Echo"),
      messages: [{ id: "q", role: "bot", kind: "options", card, at: 1 }],
    } as unknown as Bot;
    const next = reducer({ ...initialState, bots: [bot] }, {
      type: "answerCard",
      botId: "echo",
      messageId: "q",
      answer: card.options[0]!,
    });
    // the payload is not dropped on the way through the reducer
    expect(next.bots[0]?.messages[0]?.card?.intake).toEqual(intake);
  });

  it("carries the installed package's required apps on a bot", () => {
    const installedPackage = {
      id: "trading-desk",
      name: "Trading Desk",
      release: "1.2.0",
      requiredApps: [
        { slug: "gmail", label: "Gmail", reason: "sends the morning note" },
        { slug: "slack", label: "Slack", reason: "posts alerts", optional: true },
      ],
    };
    // `satisfies Bot` is the assertion: without `installedPackage` declared on
    // the client Bot this line is an excess-property error, and no UI could
    // render which connected services the assistant needs.
    const packaged = { ...bare("packaged", "Packaged"), messages: [], installedPackage } satisfies Bot;

    const next = reducer(initialState, { type: "botPatched", source: "stream", bot: packaged } as never);
    expect(next.bots[0]?.installedPackage?.requiredApps.map((app) => app.slug)).toEqual(["gmail", "slack"]);
  });
});

// The one behavioral test of the three. It drives the REAL wrapped dispatch
// out of StoreProvider — rendered with `renderToStaticMarkup` because the
// renderer suite has no DOM — and watches `fetch`. Under Fizz the reducer's
// own dispatch is a no-op after the render returns, which is why the bot is
// seeded onto `initialState` (restored in `finally`) rather than dispatched
// in: `stateRef.current` is the object `useReducer` was initialised with.
describe("answerCard routing", () => {
  const seatedIntakeBot = {
    ...bare("echo", "Echo"),
    messages: [
      {
        id: "q",
        role: "bot",
        kind: "options",
        at: 1,
        card: {
          title: "Set this up?",
          subtitle: "Day Trader",
          options: [...intakeChips("confirm-profile")],
          intake: { step: "confirm", outcome: "profile", asked: 2 } satisfies IntakeCardData,
        },
      },
    ],
  } as unknown as Bot;

  const plainQuizBot = {
    ...bare("echo", "Echo"),
    messages: [
      {
        id: "q",
        role: "bot",
        kind: "options",
        at: 1,
        card: { title: "What for?", subtitle: "", options: ["Work & projects", "Personal"] },
      },
    ],
  } as unknown as Bot;

  /** Render the provider, seed `bot` as the reducer's initial state, press
   *  `answer` on message `q`, and return every URL fetch was asked for. */
  async function urlsFetchedFor(bot: Bot, answer: string): Promise<string[]> {
    const urls: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      urls.push(typeof input === "string" ? input : String(input));
      return Promise.resolve(
        new Response("{}", { status: 200, headers: { "content-type": "application/json" } }),
      );
    }) as typeof fetch;
    initialState.bots.push(bot);
    try {
      let dispatch: ((action: never) => void) | null = null;
      const Probe = () => {
        dispatch = useStore().dispatch as unknown as (action: never) => void;
        return null;
      };
      renderToStaticMarkup(createElement(StoreProvider, null, createElement(Probe)));
      expect(dispatch).toBeTypeOf("function");
      dispatch!({ type: "answerCard", botId: bot.id, messageId: "q", answer } as never);
      // `api()` awaits the desktop-surface probe (itself a fetch and a
      // `.json()`) before it sends anything, so the POST this test is
      // looking for lands several macrotasks later. Drained the same number
      // of times for both cases, so neither is given a different budget.
      for (let tick = 0; tick < 20; tick += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      initialState.bots.length = 0;
      globalThis.fetch = realFetch;
    }
    return urls;
  }

  // The control that makes the test above meaningful: the harness CAN see the
  // chat route, so a green intake case is a guard working and not a rig that
  // never observes anything.
  it("posts an ordinary quiz answer to the chat route", async () => {
    const urls = await urlsFetchedFor(plainQuizBot, "Work & projects");
    expect(urls).toContain("/api/bots/echo/messages");
  });

  it("never posts an intake chip's label to the chat route", async () => {
    const urls = await urlsFetchedFor(seatedIntakeBot, intakeChips("confirm-profile")[0]);
    expect(urls).not.toContain("/api/bots/echo/messages");
    // and it does not settle the card behind the intake's back either
    expect(urls).not.toContain("/api/bots/echo/cards/q");
  });
});


// FOLLOW4 (CLAC3 verifier). refreshInstances used to swallow its own failure,
// so a caller that had just saved something — an account change in
// ClaudeAccountsSettings, an Enable in EnginesSettings — could never say that
// the engine list it shows may be stale: their "could not refresh" paths were
// dead. The store now rejects when GET /api/instances fails; callers with
// nothing to tell the user catch it themselves.
describe("refreshInstances", () => {
  async function refreshWith(instances: (url: string) => Response) {
    const realFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : String(input);
      return Promise.resolve(url.includes("/api/instances") ? instances(url) : new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
    }) as typeof fetch;
    try {
      let refresh: (() => Promise<void>) | null = null;
      const Probe = () => { refresh = useStore().refreshInstances; return null; };
      renderToStaticMarkup(createElement(StoreProvider, null, createElement(Probe)));
      expect(refresh).toBeTypeOf("function");
      return await refresh!();
    } finally { globalThis.fetch = realFetch; }
  }

  it("resolves when the engine list answers", async () => {
    await expect(refreshWith(() => new Response(JSON.stringify({ instances: [] }), { status: 200, headers: { "content-type": "application/json" } }))).resolves.toBeUndefined();
  });

  it("rejects with the server's reason when the engine list does not answer", async () => {
    await expect(refreshWith(() => new Response(JSON.stringify({ error: "Engine probe failed" }), { status: 503, headers: { "content-type": "application/json" } }))).rejects.toThrow("Engine probe failed");
  });
});

describe("a bot added from an import response", () => {
  it("starts with an empty transcript when the response carries no messages", () => {
    // Package and starter imports answer with the bot record alone; the
    // sidebar reads the last visible message of every row as soon as it lands.
    const imported = {
      id: "imported-1",
      threadId: "t-imported",
      name: "Planner",
      title: "",
      description: "",
      notifications: false,
      color: "green",
      unread: false,
      modelSelection: { instanceId: "acp", model: "fake" },
    } as unknown as Bot;
    const next = reducer(initialState, { type: "botAdded", ...httpNow, bot: imported });
    const added = next.bots.find((bot) => bot.id === "imported-1")!;
    expect(added.messages).toEqual([]);
    expect(visibleMessages(added).at(-1)).toBeUndefined();
  });
});

describe("botAdded: a create or duplicate response reconciled with the stream (BOTADDED-DESIGN)", () => {
  const model = { instanceId: "acp", model: "fake" };
  const task = { threadId: "t-new", title: "New task", createdAt: 1, modelSelection: model, autoApprove: false, alwaysAllow: [], unread: false };
  const taskB = { ...task, threadId: "t-B", title: "Task B", createdAt: 2 };
  const record = { id: "new-1", threadId: "t-new", title: "", description: "", notifications: true, color: "green", unread: false, busy: false, modelSelection: model };
  // createBot's rows: the greeting (a root), then the intake question chained onto it.
  const m1 = { id: "m1", parentId: null, role: "bot", kind: "text", text: "Hi, I'm Vega.", at: 1, turnId: "seed" } as unknown as Message;
  const m2 = { id: "m2", parentId: "m1", role: "bot", kind: "options", card: { title: "What do you actually want me for?", options: [], intake: { step: "open", asked: 1 } }, at: 2, turnId: "seed" } as unknown as Message;
  // The stream: createBot's own frame (full, no transcript, no head), then a rename's frame (a task delta).
  const created = { ...record, name: "Vega", tasks: [task], tasksSeq: 1, tasksEpoch: "e1" } as unknown as Bot;
  const renamed = { ...record, name: "Tango", computer: "off", tasksSeq: 2, tasksEpoch: "e1", tasksDelta: { upsert: [], count: 1, base: 1 } } as unknown as Bot;
  // POST /api/bots: the record as createBot left it, its transcript and head. Rseq carries the create frame's number (§3); Rlegacy is a 1.0.1 server.
  const R = { ...record, name: "Vega", tasks: [task], messages: [m1, m2], activeLeafId: "m2" } as unknown as Bot;
  const Rseq = { ...R, tasksSeq: 1, tasksEpoch: "e1" } as unknown as Bot;
  const Rlegacy = R;
  const add = (state: AppState, message: Message, threadId = "t-new") => reducer(state, { type: "messageAdded", threadId, message } as Action);
  const frame = (state: AppState, bot: Bot) => reducer(state, { type: "botPatched", source: "stream", bot });
  const response = (state: AppState, bot: Bot) => reducer(state, { type: "botAdded", ...httpNow, bot });
  const held = (state: AppState) => state.bots.find((bot) => bot.id === "new-1");
  const ids = (messages: Message[] | undefined) => (messages ?? []).map((message) => message.id);

  it("T1 (Astra H1): create frame, greeting, response, then the question's frame: the question is the head and on screen", () => {
    let state = add(frame(initialState, created), m1);
    state = response(state, Rseq);
    state = add(state, m2);
    const bot = held(state)!;
    expect(ids(bot.messages)).toEqual(["m1", "m2"]);
    expect(bot.activeLeafId).toBe("m2");
    expect(ids(visibleMessages(bot))).toEqual(["m1", "m2"]);
    expect(state.bots.filter((item) => item.id === "new-1")).toHaveLength(1);
    // withSidebarLines runs on botAdded: the row's line is the head's
    expect(bot.sidebarLine?.messageId).toBe("m2");
  });

  it("T1b: the question's frame never comes; the response's head is a descendant of the held one, so it wins", () => {
    const state = response(add(frame(initialState, created), m1), Rlegacy);
    const bot = held(state)!;
    expect(bot.activeLeafId).toBe("m2");
    expect(ids(visibleMessages(bot))).toEqual(["m1", "m2"]);
  });

  it("T2 (Tango): a rename the stream delivered before the response keeps its name, with either response shape", () => {
    for (const body of [Rlegacy, Rseq]) {
      let state = add(add(frame(initialState, created), m1), m2);
      state = frame(state, renamed);
      expect(held(state)?.name).toBe("Tango");
      state = response(state, body);
      const bot = held(state)!;
      expect(bot).toMatchObject({ name: "Tango", computer: "off", tasksSeq: 2, tasksEpoch: "e1", activeLeafId: "m2" });
      expect(ids(bot.messages)).toEqual(["m1", "m2"]);
      expect(state.selectedId).toBe("new-1");
      expect(state.activeView).toBe("chat");
    }
  });

  it("T3: response first, then the create frame and both rows: nothing doubles and the head stays", () => {
    let state = response(initialState, Rlegacy);
    state = add(add(frame(state, created), m1), m2);
    const bot = held(state)!;
    expect(ids(bot.messages)).toEqual(["m1", "m2"]);
    expect(bot.activeLeafId).toBe("m2");
    expect(state.bots.filter((item) => item.id === "new-1")).toHaveLength(1);
  });

  it("T3b: a rename frame after the response still lands", () => {
    const state = frame(response(initialState, Rlegacy), renamed);
    expect(held(state)?.name).toBe("Tango");
  });

  // Duplicate Bot: POST /api/bots then PATCH with the copied profile; the effect answers with the two merged.
  const dupR = { ...Rseq, name: "Vega copy", computer: "off", tasksSeq: 2, tasksEpoch: "e1" } as unknown as Bot;
  const patchFrame = { ...record, name: "Vega copy", computer: "off", tasksSeq: 2, tasksEpoch: "e1", tasksDelta: { upsert: [], count: 1, base: 1 } } as unknown as Bot;

  it("T4 (Astra M): the duplicate's copied profile wins over the create frame, in either order", () => {
    // create frame, then the response (its PATCH frame still in flight)
    let state = response(frame(initialState, created), dupR);
    expect(held(state)).toMatchObject({ name: "Vega copy", computer: "off", tasksSeq: 2 });
    // create frame, PATCH frame, then the response: equal numbers, the held frame is that very change
    state = response(frame(frame(initialState, created), patchFrame), dupR);
    expect(held(state)).toMatchObject({ name: "Vega copy", computer: "off", tasksSeq: 2 });
  });

  it("T4b: a response with no number (an older server) keeps the held record; the PATCH's own frame repairs it", () => {
    const legacyDup = { ...Rlegacy, name: "Vega copy" } as unknown as Bot;
    let state = response(frame(initialState, created), legacyDup);
    expect(held(state)?.name).toBe("Vega");
    state = frame(state, patchFrame);
    expect(held(state)?.name).toBe("Vega copy");
  });

  it("T4c: a newer response's values are never erased by held explicit undefineds or stale held values", () => {
    const holding = { ...created, browser: false, description: undefined, hasMore: undefined } as unknown as Bot;
    const newer = { ...Rseq, browser: true, description: "Copied description", tasksSeq: 2 } as unknown as Bot;
    const bot = held(response(frame(initialState, holding), newer))!;
    expect(bot.browser).toBe(true);
    expect(bot.description).toBe("Copied description");
    expect(bot.tasksSeq).toBe(2);
  });

  it("T5 (Astra H3): switched to an empty task before the response: nothing of the old task's transcript is imported", () => {
    let state = add(add(frame(initialState, created), m1), m2);
    state = reducer(state, { type: "taskSwitched", source: "local", bot: { ...record, name: "Vega", threadId: "t-B", tasks: [task, taskB], messages: [], activeLeafId: null } as unknown as Bot });
    state = response(state, Rlegacy);
    const bot = held(state)!;
    expect(bot.threadId).toBe("t-B");
    expect(bot.messages).toEqual([]);
    expect(bot.activeLeafId ?? null).toBeNull();
    expect(visibleMessages(bot)).toEqual([]);
  });

  it("T6 (Astra, deletion fence; V3 r6 §2.7): a deleted bot never comes back from a late response or a late HTTP patch", () => {
    let state = response(frame(initialState, created), Rlegacy);
    state = reducer({ ...state, selectedId: "other" }, { type: "deleteBot", source: "local", attempt: "a1", botId: "new-1" });
    // pending: nothing for the id is admitted
    state = reducer(state, { type: "botAdded", ...httpNow, bot: Rlegacy });
    expect(held(state)).toBeUndefined();
    expect(state.selectedId).not.toBe("new-1");
    // the DELETE's own answer settles it with the deletion's number; a later answer at or below it stays out
    state = reducer(state, { type: "deletionSettled", source: "http", botId: "new-1", attempt: "a1", outcome: "deleted", tasksSeq: 2, tasksEpoch: "e1" });
    expect(state.pendingDeletes?.["new-1"]).toBeUndefined();
    state = frame(state, { ...created, name: "Late HTTP patch", tasksSeq: 2 } as unknown as Bot);
    expect(held(state)).toBeUndefined();

    // a stream deletion frame: the same fence, numbered by the frame
    let other = frame(initialState, created);
    other = reducer(other, { type: "botDeleted", source: "stream", botId: "new-1", hidden: false, tasksSeq: 1, tasksEpoch: "e1" });
    other = frame(other, { ...created, name: "Late HTTP patch" } as unknown as Bot);
    expect(held(other)).toBeUndefined();
    expect(other.selectedId).not.toBe("new-1");
  });

  it("T6b: a bot only archived on another device (a scoped stream's hide) comes back when it is restored (numbered past the hide)", () => {
    let state = frame(initialState, created);
    state = reducer(state, { type: "botDeleted", source: "stream", botId: "new-1", hidden: true, tasksSeq: 1, tasksEpoch: "e1" });
    expect(held(state)).toBeUndefined();
    state = frame(state, { ...created, tasksSeq: 3 } as unknown as Bot);
    expect(held(state)).toBeDefined();
  });

  it("T7 (Astra H1, duplicate frame): a held row chained onto the head advances it; a held sibling does not move it", () => {
    let state = frame(initialState, { ...created, messages: [m1, m2], activeLeafId: "m1" } as unknown as Bot);
    state = add(state, m2);
    expect(held(state)?.activeLeafId).toBe("m2");
    expect(ids(held(state)?.messages)).toEqual(["m1", "m2"]);

    const c1 = { id: "c1", parentId: "m1", role: "bot", kind: "text", text: "first answer", at: 3 } as unknown as Message;
    const c2 = { id: "c2", parentId: "m1", role: "bot", kind: "text", text: "retried answer", at: 4 } as unknown as Message;
    let forked = frame(initialState, { ...created, messages: [m1, c1, c2], activeLeafId: "c2" } as unknown as Bot);
    forked = add(forked, c1);
    expect(held(forked)?.activeLeafId).toBe("c2");
    expect(ids(held(forked)?.messages)).toEqual(["m1", "c1", "c2"]);
  });

  it("T8: a held head on another branch (a fork) is kept over the response's head", () => {
    const m1x = { id: "m1x", parentId: null, role: "user", kind: "text", text: "edited first line", at: 5 } as unknown as Message;
    let state = frame(initialState, { ...created, messages: [m1, m1x], activeLeafId: "m1x" } as unknown as Bot);
    state = response(state, Rlegacy);
    const bot = held(state)!;
    expect(bot.activeLeafId).toBe("m1x");
    expect(ids(bot.messages)).toEqual(["m1", "m2", "m1x"]);
    expect(ids(visibleMessages(bot))).toEqual(["m1x"]);
  });

  it("T9: an unloaded conversation keeps its page machinery; the record still merges and the bot is selected", () => {
    const line = { messageId: "m2", at: 2, role: "bot", kind: "options", text: "What do you actually want me for?" };
    let state = frame(initialState, { ...created, messagesUnloaded: true, sidebarLine: line, activeLeafId: "m2" } as unknown as Bot);
    state = response(state, { ...dupR } as unknown as Bot);
    const bot = held(state)!;
    expect(bot.messages).toEqual([]);
    expect(bot.messagesUnloaded).toBe(true);
    expect(bot.sidebarLine).toEqual(line);
    expect(bot.name).toBe("Vega copy");
    expect(state.selectedId).toBe("new-1");
  });

  it("T10: a response that brings an options row not held moves cardsRev", () => {
    const before = add(frame(initialState, created), m1);
    const rev = held(before)?.cardsRev ?? 0;
    expect(held(response(before, Rlegacy))?.cardsRev).toBe(rev + 1);
    // a held options row is not new
    const both = add(before, m2);
    expect(held(response(both, Rlegacy))?.cardsRev ?? 0).toBe(held(both)?.cardsRev ?? 0);
  });

  it("T11: the same response twice gives the same bot and head (I6)", () => {
    const once = response(add(frame(initialState, created), m1), Rseq);
    const twice = response(once, Rseq);
    expect(held(twice)).toEqual(held(once));
    expect(twice.bots.filter((item) => item.id === "new-1")).toHaveLength(1);
  });

  it("keeps the response's transcript and head when the stream sent only the bot frame", () => {
    const bot = held(response(frame(initialState, created), Rlegacy))!;
    expect(ids(bot.messages)).toEqual(["m1", "m2"]);
    expect(bot.activeLeafId).toBe("m2");
  });
});

describe("signed out", () => {
  it("is off until the door says otherwise, and going offline is part of it", () => {
    expect(initialState.signedOut).toBe(false);
    const next = reducer({ ...initialState, connected: true }, { type: "signedOut" });
    expect(next.signedOut).toBe(true);
    expect(next.connected).toBe(false);
  });

  it("a 401 from any API call asks the door, never signs out on its own", () => {
    const source = readFileSync(fileURLToPath(new URL("./store.tsx", import.meta.url)), "utf8");
    expect(source).toContain("if (res.status === 401) void checkSession();");
    // The panel retry loop gives up on a signed-out browser instead of
    // spending the battery on a 401 every 30 seconds.
    expect(source).toMatch(/if \(isPermanentlyRefused\(error\)\) \{[\s\S]*?\}\s*if \(sessionSignedOut\(\)\) return;/);
    expect(source).toContain('stillSignedIn: async () => (await checkSession()) !== "signed-out"');
  });

  it("a failed conversation Delete shows a plain sentence, never the server's text", () => {
    const source = readFileSync(fileURLToPath(new URL("./store.tsx", import.meta.url)), "utf8");
    for (const kind of ["deleteTask", "deleteGroupTask"]) {
      // The side-effect case follows the reducer case of the same name.
      const at = source.lastIndexOf(`case "${kind}":`);
      expect(at, kind).toBeGreaterThan(0);
      const block = source.slice(at);
      const body = block.slice(0, block.indexOf("break;"));
      expect(body, kind).toMatch(/method: "DELETE"[\s\S]*\.then\([\s\S]*forgetDeletedDrafts\(/);
      expect(body, kind).toContain("showError(new Error(deletionErrorSentence(e)))");
      expect(body, kind).not.toMatch(/\.catch\(showError\)/);
    }
  });
});

describe("api() and the desktop proof", () => {
  it("refuses redirects even when the caller passes redirect: follow", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      seen.push({ url: String(url), init });
      return new Response("{}", { status: 200 });
    }));
    try {
      const { api } = await import("./store");
      await api("/api/redirect-probe", { redirect: "follow" });
      const call = seen.find((entry) => entry.url === "/api/redirect-probe");
      expect(call?.init?.redirect).toBe("error");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
// 183: launch never waits on /api/setup, and before setup is finished the question is throttled, not asked per selection.
it("reads the saved conversation without waiting on the setup question, and throttles the write-side question", () => {
  const source = readFileSync(fileURLToPath(new URL("./store.tsx", import.meta.url)), "utf8");
  expect(source).not.toContain("setupAsk.then");
  expect(source).not.toContain("const setupAsk =");
  expect(source).toContain("const workspace = workspaceKey(homeMeta(document).homeId)");
  expect(source).toContain("readLastConversation(browserStorage(), workspace)");
  expect(source).toContain("SETUP_ASK_GAP_MS");
  // N1 (1.0.6): the store only peeks. The full read seats a Chief of Staff and says the next setup card, so a background
  // question must never make it (a bot settings surface with no setup screen made its bot Chief that way).
  expect(source.match(/api\("\/api\/setup[^"]*"\)/g)).toEqual(['api("/api/setup?peek=1")']);
});

// N2 (1.0.6): an effort picked on a chat that follows its bot is a thread pin the server confirmed; the header shows it from
// the answer's own row, with or without a live frame.
describe("a saved thread setting lands on the held row", () => {
  const follower = {
    id: "fb", threadId: "fb-t1", name: "Follower", title: "", description: "", notifications: true, color: "green", unread: false,
    modelSelection: { instanceId: "verification", model: "m1" }, messages: [],
    tasks: [
      { threadId: "fb-t1", title: "First thread", createdAt: 1, followsBotModel: true, autoApprove: false, alwaysAllow: [], unread: false },
      { threadId: "fb-t2", title: "Second thread", createdAt: 2, followsBotModel: false, modelSelection: { instanceId: "second", model: "m2" }, autoApprove: true, alwaysAllow: [], unread: false },
    ],
  } as unknown as Bot;
  const held = (state: AppState) => viewedTaskBot(state.bots.find((bot) => bot.id === "fb")!);

  it("shows the effort picked on a chat that follows its bot", () => {
    const state = reducer({ ...initialState, bots: [follower] }, {
      type: "threadSettingsSaved", botId: "fb", threadId: "fb-t1", keys: ["modelSelection"], sentSeq: undefined,
      task: { threadId: "fb-t1", title: "First thread", createdAt: 1, modelSelection: { instanceId: "verification", model: "m1", effort: "high" }, followsBotModel: false },
    });
    expect(held(state).modelSelection).toEqual({ instanceId: "verification", model: "m1", effort: "high" });
    expect(state.bots[0].tasks!.find((task) => task.threadId === "fb-t1")!.followsBotModel).toBe(false);
    // the other chat and the bot's own model are untouched
    expect(state.bots[0].modelSelection).toEqual({ instanceId: "verification", model: "m1" });
    expect(state.bots[0].tasks!.find((task) => task.threadId === "fb-t2")!.modelSelection).toEqual({ instanceId: "second", model: "m2" });
  });

  it("takes only the fields the save decided, and clears a pin the answer no longer has", () => {
    const state = reducer({ ...initialState, bots: [{ ...follower, threadId: "fb-t2" } as Bot] }, {
      type: "threadSettingsSaved", botId: "fb", threadId: "fb-t2", keys: ["modelSelection"], sentSeq: undefined,
      task: { threadId: "fb-t2", title: "Renamed elsewhere", createdAt: 2, followsBotModel: true, autoApprove: false },
    });
    const row = state.bots[0].tasks!.find((task) => task.threadId === "fb-t2")!;
    expect(row.modelSelection).toBeUndefined();
    expect(row.followsBotModel).toBe(true);
    expect(row.title).toBe("Second thread");
    expect(row.autoApprove).toBe(true);
    expect(held(state).modelSelection).toEqual({ instanceId: "verification", model: "m1" });
  });

  it("a reply that a frame overtook is not laid: the frame's row stands (another window's later save is never undone)", () => {
    const numbered = { ...follower, tasksSeq: 7 } as Bot;
    const saved = (sentSeq: number) => reducer({ ...initialState, bots: [numbered] }, {
      type: "threadSettingsSaved", botId: "fb", threadId: "fb-t1", keys: ["modelSelection"], sentSeq,
      task: { threadId: "fb-t1", title: "First thread", createdAt: 1, modelSelection: { instanceId: "verification", model: "m1", effort: "high" }, followsBotModel: false },
    });
    expect(held(saved(6)).modelSelection).toEqual({ instanceId: "verification", model: "m1" });
    expect(held(saved(7)).modelSelection).toEqual({ instanceId: "verification", model: "m1", effort: "high" });
  });

  it("ignores an answer for another thread", () => {
    const start = { ...initialState, bots: [follower] };
    const state = reducer(start, {
      type: "threadSettingsSaved", botId: "fb", threadId: "fb-t1", keys: ["modelSelection"], sentSeq: undefined,
      task: { threadId: "fb-t2", title: "Second thread", createdAt: 2, modelSelection: { instanceId: "x", model: "y" } },
    });
    expect(state.bots[0]).toBe(follower);
  });
});

describe("LOG-CPU-LINEAGE: a stream frame and the open chat's read mark", () => {
  const row = (threadId: string, unread: boolean) => ({ threadId, unread }) as NonNullable<Bot["tasks"]>[number];
  it("fail-before: a delta about another chat of the open bot never reads the open chat (1.0.11 posted once per frame, and each post made a frame)", () => {
    expect(frameShowsViewedUnread({ threadId: "open", unread: true, tasksDelta: { upsert: [row("other", true)], count: 2, base: 1 } }, "open")).toBe(false);
    expect(frameShowsViewedUnread({ threadId: "open", unread: true, tasksDelta: { upsert: [], count: 2, base: 1 } }, "open")).toBe(false);
  });
  it("the open chat's own row decides, in either frame", () => {
    expect(frameShowsViewedUnread({ threadId: "open", unread: true, tasksDelta: { upsert: [row("open", true)], count: 2, base: 1 } }, "open")).toBe(true);
    expect(frameShowsViewedUnread({ threadId: "open", unread: true, tasks: [row("open", false), row("other", true)] }, "open")).toBe(false);
    expect(frameShowsViewedUnread({ threadId: "open", unread: true, tasks: [row("open", true), row("other", false)] }, "open")).toBe(true);
  });
  it("a frame with no task rows at all still answers from the bot, as an older server sends it", () => {
    expect(frameShowsViewedUnread({ threadId: "open", unread: true }, "open")).toBe(true);
    expect(frameShowsViewedUnread({ threadId: "other", unread: true }, "open")).toBe(false);
  });
});

it('L8 scoped Remove settles the captured pinned thread after another task was opened', () => {
  const state = { ...initialState, bots: [{ id: 'b', threadId: 'new' } as Bot], pendingQueued: { old: [{ queueId: 'q', text: 'question' }], new: [{ queueId: 'other', text: 'other question' }] } };
  const next = reducer(state, { type: 'cancelQueued', botId: 'b', queueId: 'q', target: { contract: 1, actionId: 'press', threadId: 'old', sendId: 's', attemptId: 'a', receiptRevision: 1, bindingEpoch: 0 } });
  expect(next.pendingQueued.old).toBeUndefined(); expect(next.pendingQueued.new).toEqual(state.pendingQueued.new);
});
it('L8 dismissed action response keeps the old chip gone without affecting another send', () => {
  const state = { ...initialState, pendingQueued: { t: [{ queueId: 'other', sendId: 'other', text: 'other question' }] } };
  expect(reducer(state, { type: 'sendDismissed', threadId: 't', sendId: 'old' }).pendingQueued.t).toEqual(state.pendingQueued.t);
});
