// UX L5B: the routine sheet's controls (static markup over a fixed store), and
// the sentence sheet's helpers: who gets the routine, its name, and that the
// phone handoff only fills the chat draft (it never sends).
import { setLocale } from "@/lib/i18n";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Routine, RoutineRun } from "@/lib/routines";

const at = (day: number, hour: number) => new Date(2026, 10, 5 + day, hour).getTime();
const max = { id: "max", name: "Max", threadId: "t-max", autoApprove: true, fullAccess: false, role: "chief",
  modelSelection: { instanceId: "primary", model: "profile-model" },
  tasks: [{ threadId: "t-max", modelSelection: { instanceId: "other", model: "chat-model" } }] };
const nova = { id: "nova", name: "Nova", threadId: "t-nova", autoApprove: false, fullAccess: false };
const theRoutine: Routine = {
  id: "r1", name: "Morning brief", prompt: "Send me a brief", target: "bot", botId: "max", runOn: "ember", enabled: true,
  schedule: { type: "daily", time: "08:00", weekdays: [1, 2, 3, 4, 5] }, durationMinutes: 30, nextRunAt: null, createdAt: 0, updatedAt: 0,
};
const runs: RoutineRun[] = [
  { id: "run-a", routineId: "r1", routineName: "Morning brief", target: "bot", botId: "max", runOn: "ember", scheduledFor: at(-1, 8), status: "failed", manual: false, createdAt: 0 },
];

const roster = [max, nova];
vi.mock("@/state/store", () => ({
  useStoreIfAny: () => null,
  api: vi.fn(),
  useStore: () => ({ state: { bots: roster, groups: [], hydrated: true, instances: [], config: {}, routines: [theRoutine], routineRuns: runs }, dispatch: vi.fn() }),
}));
vi.mock("@/components/Avatar", () => ({ BotAvatar: () => null }));
vi.mock("@/lib/bot-role", () => ({ botRole: (bot: { role?: string }) => bot.role ?? "member" }));

const { RoutineSheet, RoutineList } = await import("./RoutineSheet");
const { NewRoutineSheet, routeSentenceToChat, sentenceRoutineBot, sentenceRoutineName } = await import("./NewRoutineSheet");

function sheet(canEdit: boolean): string {
  return renderToStaticMarkup(createElement(RoutineSheet, { routine: theRoutine, canEdit, onClose: () => {}, onEdit: () => {}, onOpenRun: () => {} }));
}

describe("RoutineSheet", () => {
  it.each(["sentence", "editor", "details"])("shows the bot model before running from %s", async surface => {
    const { EventEditor } = await import("./RoutineEditor");
    const seed = { kind: "routine" as const, at: at(0, 8), botIds: ["max"], durationMinutes: 30 };
    const props = { seed, bots: roster as never[], onClose: vi.fn(), onSavedCall: vi.fn() };
    const html = surface === "details" ? sheet(true) : renderToStaticMarkup(
      surface === "sentence" ? createElement(NewRoutineSheet, { onClose: vi.fn(), onChange: vi.fn(), onAskInChat: vi.fn() })
      : createElement(EventEditor, props));
    expect(html.split("<details")[0]).toContain("profile-model");
    expect(html).not.toContain("chat-model");
  });


  it("A9 warns that a saved Cloud routine cannot run", () => {
    const html = renderToStaticMarkup(createElement(RoutineSheet, { routine: { ...theRoutine, runOn: "cloud" }, canEdit: true, onClose: () => {}, onEdit: () => {}, onOpenRun: () => {} }));
    expect(html).toContain("Routines can’t run on the Cloud VM.");
  });
  it("shows Who, When, Level, Reports to and Last runs, with Run now as the primary on the right", () => {
    const html = sheet(true);
    for (const word of ["Who", "When", "Level", "Reports to", "Last runs", "Follows Max&#x27;s level (Auto)", "Max&#x27;s chat", "Needs a look"]) expect(html).toContain(word);
    const order = ["Delete", "Edit", "Pause", "Run now"].map((word) => html.lastIndexOf(`>${word}<`));
    expect(order.every((index) => index > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("run marks are buttons that name their run", () => {
    const html = sheet(true);
    expect(html).toMatch(/<button[^>]*data-routine-run-mark="run-a"[^>]*aria-label="Open the run from [^"]+"/);
  });

  it("away from the desktop app: Run now only, and it says where to change it", () => {
    const html = sheet(false);
    expect(html).toContain("Run now");
    expect(html).not.toContain(">Delete<");
    expect(html).not.toContain(">Pause<");
    expect(html).toContain("in the desktop app");
  });

  it("L5B-SHEET-DETAILS: away from the desktop app the sheet still shows the instructions, files, run limit and health", () => {
    const detailed: Routine = {
      ...theRoutine,
      prompt: "Read the inbox and send me three lines.",
      attachments: [{ id: "a1", kind: "file", name: "brief.pdf", path: "/home/owner/brief.pdf", size: 10 }],
      timeoutMinutes: 30,
      failureStreak: 1,
    };
    for (const canEdit of [false, true]) {
      const html = renderToStaticMarkup(createElement(RoutineSheet, { routine: detailed, canEdit, onClose: () => {}, onEdit: () => {}, onOpenRun: () => {} }));
      for (const word of ["What Max does", "Read the inbox and send me three lines.", "Files", "brief.pdf", "Time limit", "Stops if still running after 30 min", "The last run failed."]) expect(html).toContain(word);
      // The file's path never reaches the page.
      expect(html).not.toContain("/home/owner/brief.pdf");
    }
  });

  it.each(["bot", "room-goal"] as const)("explains a missing %s assignment and keeps repair and deletion available", target => {
    const routine = { ...theRoutine, enabled: false, target, botId: "gone", groupId: "missing" };
    const html = renderToStaticMarkup(createElement(RoutineSheet, { routine, canEdit: true, onClose: vi.fn(), onEdit: vi.fn(), onOpenRun: vi.fn() }));
    expect(html).toContain(target === "bot" ? "Its bot was deleted." : "Its channel was deleted.");
    expect(html).not.toContain("Turn on");
    expect(html).not.toContain("Run now");
    expect(html).toContain(">Edit<");
    expect(html).toContain(">Delete<");
  });

  it("a connected-app routine has no Run now, Edit or Change: the server refuses them (Astra r1 Medium 8)", () => {
    const appRoutine: Routine = { ...theRoutine, schedule: { type: "app_event", triggerId: "x" } };
    const html = renderToStaticMarkup(createElement(RoutineSheet, { routine: appRoutine, canEdit: true, onClose: () => {}, onEdit: () => {}, onOpenRun: () => {} }));
    expect(html).not.toContain(">Run now<");
    expect(html).not.toContain(">Edit<");
    expect(html).not.toContain(">Change<");
    expect(html).toContain(">Pause<");
  });

  it.each(["list", "details"])("shows a stopped one-time routine as Stopped in the %s", surface => {
    const routine = { ...theRoutine, id: "once", enabled: false, schedule: { type: "once" as const, at: at(-1, 8) } };
    const earlier = { ...runs[0]!, id: "first", routineId: routine.id, status: "completed" as const };
    runs.push(earlier, { ...earlier, id: "retry", manual: true, scheduledFor: at(0, 9), status: "cancelled" });
    try {
      const html = renderToStaticMarkup(surface === "list"
        ? createElement(RoutineList, { routines: [routine], botFilter: "all", filter: "", onOpen: vi.fn(), onOpenRoom: vi.fn(), canEdit: true })
        : createElement(RoutineSheet, { routine, canEdit: true, onClose: vi.fn(), onEdit: vi.fn(), onOpenRun: vi.fn() }));
      if (surface === "list") expect(html).toContain('aria-label="Stopped"');
      expect(html.split("</header>")[0]).toContain(">Stopped<");
      expect(html).not.toContain("Ran once");
      expect(html).not.toContain("Paused");
    } finally { runs.splice(-2); }
  });

  it("groups a completed one-time routine under Ran once and keeps real pauses separate", () => {
    const finished = { ...theRoutine, id: "finished", enabled: false, schedule: { type: "once" as const, at: at(-1, 8) } };
    runs.push({ ...runs[0]!, id: "last", routineId: finished.id, status: "completed" });
    try {
      const html = renderToStaticMarkup(createElement(RoutineList, {
        routines: [finished, { ...finished, id: "later", name: "Later" }], botFilter: "all", filter: "",
        onOpen: vi.fn(), onOpenRoom: vi.fn(), canEdit: true,
      }));
      const section = (name: string) => html.split(`<section aria-label="${name}">`)[1]?.split("</section>")[0] ?? "";
      expect(section("Ran once")).toContain("Morning brief");
      expect(section("Paused")).toContain("Later");
      expect(section("Paused")).not.toContain("Morning brief");
    } finally { runs.pop(); }
  });

  it("the All routines list opens each routine from a button row", () => {
    const html = renderToStaticMarkup(createElement(RoutineList, { routines: [theRoutine], botFilter: "all", filter: "", onOpen: vi.fn(), onOpenRoom: vi.fn(), canEdit: true }));
    expect(html).toMatch(/<button[^>]*>Morning brief<\/button>/);
    expect(html).toContain("Max");
    expect(html).toContain("8:00");
  });
});

describe("New routine from a sentence", () => {
  it("asks the Chief to set it up as the primary; no time is read from the words, so there is no Start", () => {
    const html = renderToStaticMarkup(createElement(NewRoutineSheet, { onClose: () => {}, onChange: () => {}, onAskInChat: () => {} }));
    expect(html).toContain("Ask Max to set it up");
    expect(html).toContain(">Pick a time yourself<");
    expect(html).not.toMatch(/>Start /);
    expect(html).not.toContain("data-sentence-when");
    expect(html.indexOf(">Pick a time yourself<")).toBeLessThan(html.indexOf("Ask Max to set it up"));
  });
  it("goes to the chat the owner came from, else the Chief, else the first bot", () => {
    const list = [nova, max] as never[];
    expect(sentenceRoutineBot(list, "nova")?.id).toBe("nova");
    expect(sentenceRoutineBot(list)?.id).toBe("max");
    expect(sentenceRoutineBot([nova] as never[])?.id).toBe("nova");
    expect(sentenceRoutineBot([])).toBeUndefined();
  });

  it("names the routine from the task, cut at a word", () => {
    expect(sentenceRoutineName("Send me a brief")).toBe("Send me a brief");
    const long = sentenceRoutineName("Read every unread email from the last day and write me a short summary of what matters most");
    expect(long.length).toBeLessThanOrEqual(60);
    expect(long.endsWith(" ")).toBe(false);
  });

  it("Continue in chat puts the sentence in the bot's chat draft and focuses it; typed words stay; nothing sends", () => {
    const drafts = new Map<string, string>();
    const focus = vi.fn();
    const io = { readDraft: (id: string) => drafts.get(id) ?? "", setDraft: (id: string, text: string) => void drafts.set(id, text), focus };
    routeSentenceToChat(max, "every weekday at 8, send me a brief", io);
    expect(drafts.get("bot:max:t-max")).toBe("every weekday at 8, send me a brief");
    expect(focus).toHaveBeenCalledWith("max");
    drafts.set("bot:nova:t-nova", "hello");
    routeSentenceToChat(nova, "tomorrow at 9 call the bank", io);
    expect(drafts.get("bot:nova:t-nova")).toBe("hello\n\ntomorrow at 9 call the bank");
    routeSentenceToChat(nova, "tomorrow at 9 call the bank", io);
    expect(drafts.get("bot:nova:t-nova")).toBe("hello\n\ntomorrow at 9 call the bank");
  });
});

describe("New routine editor", () => {
  it("shows title, instructions, bot and time together without expanding More options", async () => {
    const { EventEditor } = await import("./RoutineEditor");
    const html = renderToStaticMarkup(createElement(EventEditor, {
      seed: { kind: "routine", at: at(0, 8), botIds: ["max"], durationMinutes: 30, name: "Morning brief", description: "Send me a brief" },
      bots: [max] as never[], onClose: vi.fn(), onSavedCall: vi.fn(),
    }));
    const basic = html.split("<details")[0];
    for (const word of ["Morning brief", "Send me a brief", "Max", "Start time"]) expect(basic).toContain(word);
  });
});

it.each([
  ["en", "Add a bot first, then give it a routine."],
  ["de", "Füge zuerst einen Bot hinzu und gib ihm dann eine Routine."],
  ["es", "Primero añade un bot y luego asígnale una rutina."],
  ["fr", "Ajoute d’abord un bot, puis donne-lui une routine."],
  ["hi", "पहले एक बॉट जोड़ें, फिर उसे एक रूटीन दें।"],
  ["ja", "まずボットを追加してから、ルーティンを任せましょう。"],
  ["pt-BR", "Adicione um bot primeiro e depois atribua uma rotina a ele."],
  ["zh", "请先添加一个机器人，再给它安排例行任务。"],
])("New routine with no visible bot tells the owner how to add one in %s", async (locale, words) => {
  const saved = roster.splice(0);
  try {
    await setLocale(locale);
    const html = renderToStaticMarkup(createElement(NewRoutineSheet, { onClose: () => {}, onChange: () => {}, onAskInChat: () => {} }));
    expect(html).toContain(words);
  } finally {
    roster.push(...saved);
    await setLocale("en");
  }
});
