import { describe, expect, it } from "vitest";
import type { InboxItem } from "../shared/inbox.ts";
import { FOLDER_TRUST_PROCESS_NAME } from "../shared/folder-trust.ts";
import type { BotRecord, Message } from "./store.ts";
import { TRAY_ITEM_LIMIT, trayQuickAnswer, traySummary } from "./tray-summary.ts";

const card = (extra: Partial<NonNullable<Message["card"]>> = {}) =>
  ({ title: "Approval needed", subtitle: "Read the weekly report draft", options: ["Allow", "Deny"], requestId: "r1", tool: "Read", allowKey: "Read", ...extra }) as NonNullable<Message["card"]>;

describe("trayQuickAnswer", () => {
  it("offers Allow and Deny only for an ordinary tool approval", () => {
    expect(trayQuickAnswer(card())).toBe(true);
  });
  it("keeps stop-line cards on the full card", () => {
    expect(trayQuickAnswer(card({ taskAllowKey: "stop:pay:stripe.com" }))).toBe(false);
    expect(trayQuickAnswer(card(), { stopHit: true })).toBe(false);
  });
  it("keeps keys, secrets and destructive commands on the full card", () => {
    expect(trayQuickAnswer(card({ tool: "Bash", subtitle: "cat ~/.ssh/id_ed25519" }))).toBe(false);
    expect(trayQuickAnswer(card({ tool: "Bash", subtitle: "cat .env" }))).toBe(false);
    expect(trayQuickAnswer(card({ tool: "Bash", subtitle: "git reset --hard" }))).toBe(false);
  });
  it("judges the one-line summary, not the JSON subtitle (a newline hides rm -rf)", () => {
    for (const command of ["echo hi\nrm -rf ~/work", "ls\ngit push --force origin main"]) {
      expect(trayQuickAnswer(card({ tool: "Bash", subtitle: JSON.stringify({ command }), summary: command }))).toBe(false);
    }
    expect(trayQuickAnswer(card({ tool: "Bash", subtitle: '{"command":"ls"}', summary: "ls" }))).toBe(true);
  });
  it("never offers a one-tap answer on a card whose tool input was cut", () => {
    expect(trayQuickAnswer(card({ toolInputTruncated: true }))).toBe(false);
    expect(trayQuickAnswer(card({ toolInputTruncated: true, summary: "ls" }))).toBe(false);
  });
  it("keeps questions, proposals, local-computer control, long or settled cards on the full card", () => {
    expect(trayQuickAnswer(card({ tool: undefined, questions: [{ question: "Which?", options: [] }] as never }))).toBe(false);
    expect(trayQuickAnswer(card({ approvalScope: "local-computer" }))).toBe(false);
    expect(trayQuickAnswer(card({ skillRequest: {} as never }))).toBe(false);
    expect(trayQuickAnswer(card({ routineRequest: {} as never }))).toBe(false);
    expect(trayQuickAnswer(card({ subtitle: "x".repeat(400) }))).toBe(false);
    expect(trayQuickAnswer(card({ answered: "allow" }))).toBe(false);
    expect(trayQuickAnswer(undefined)).toBe(false);
  });
});

describe("traySummary", () => {
  const bots = [
    { id: "b-zed", name: "Zed", threadId: "t-zed", busy: true, activity: "working", tasks: [{ threadId: "t-zed", title: "Inbox sweep", busy: true, activity: "working", turnStartedAt: 1000 }] },
    { id: "b-chief", name: "Sable", threadId: "t-chief" },
    { id: "b-amy", name: "amy", threadId: "t-amy", busy: true, activity: "waiting-on-you" },
    { id: "b-gone", name: "Gone", threadId: "t-gone", hidden: true },
  ] as unknown as BotRecord[];
  const item = (n: number): InboxItem => ({ id: `i${n}`, version: "v", kind: "request", segment: "approval", status: "pending", decision: true, toRead: false,
    title: "Approval", summary: "fallback", sourceLabel: "Zed · Inbox sweep", botId: "b-zed", at: n, read: false, snoozedUntil: null, duplicates: 0,
    link: { threadId: "t-zed", messageId: `m${n}` } });
  const messages: Record<string, Message[]> = {
    "t-zed": [
      { id: "m1", role: "bot", kind: "options", at: 1, card: card() },
      { id: "m2", role: "bot", kind: "options", at: 2, card: card({ requestId: "r2", taskAllowKey: "stop:message:x" }) },
      { id: "a1", role: "bot", kind: "activity", at: 2000, tool: { name: "Read", spoken: "reading a file" } },
      { id: "a2", role: "bot", kind: "activity", at: 2100, tool: { name: FOLDER_TRUST_PROCESS_NAME, spoken: "using a tool" } },
    ] as Message[],
  };
  const summary = traySummary({ page: { decisions: 7, items: [1, 2, 3, 4, 5].map(item) }, bots, chiefId: "b-chief",
    messagesFor: id => messages[id] ?? [], stopHit: () => false });

  it("counts the Inbox umbrella and lists at most the limit", () => {
    expect(summary.needsYou).toBe(7);
    expect(summary.items).toHaveLength(TRAY_ITEM_LIMIT);
    expect(summary.items[0]).toMatchObject({ botName: "Zed", summary: "Read the weekly report draft", requestId: "r1", quick: true, threadId: "t-zed", messageId: "m1" });
    expect(summary.items[1]).toMatchObject({ quick: false, requestId: "r2" });
  });
  // The sidebar's "Needs you" adds engines nobody is signed in to (they have
  // no Inbox row, so the renderer folds them in). The 0.1.59 customer pass
  // saw the tray say 1 while the sidebar said 4. Same number, both places.
  it("counts signed-out engines the way the sidebar badge does", () => {
    const withEngines = traySummary({ page: { decisions: 1, items: [item(1)] }, bots, chiefId: "b-chief",
      messagesFor: id => messages[id] ?? [], stopHit: () => false, signedOutEngines: 3 });
    expect(withEngines.needsYou).toBe(4);
    expect(withEngines.items).toHaveLength(1);
  });
  it("counts only due items and sign-ins on the tray like the sidebar", () => {
    const snoozed = traySummary({ page: { decisions: 1, items: [item(1)], snoozedOwed: 2 }, bots, chiefId: "b-chief",
      messagesFor: id => messages[id] ?? [], stopHit: () => false, signedOutEngines: 1 });
    expect(snoozed.needsYou).toBe(2);
  });
  it("lists working bots with what they are doing, never ones waiting on the owner", () => {
    expect(summary.working).toEqual([{ botId: "b-zed", botName: "Zed", threadId: "t-zed", doing: "reading a file", startedAt: 1000 }]);
  });
  it("puts the Chief first, then the others alphabetically, without hidden bots", () => {
    expect(summary.bots.map(bot => bot.name)).toEqual(["Sable", "amy", "Zed"]);
    expect(summary.bots[0]!.chief).toBe(true);
    expect(summary.moreBots).toBe(false);
  });

  describe("outside answers (NOTIFY-EVERYWHERE-1019 S1)", () => {
    const open = (extra: Partial<Parameters<typeof traySummary>[0]> = {}) => traySummary({ page: { decisions: 2, items: [1, 2].map(item) }, bots, chiefId: "b-chief",
      messagesFor: id => messages[id] ?? [], stopHit: () => false, digest: (t, r) => `${t}:${r}`, ...extra });
    it("carries the full display, a per-surface outsideOk map and the digest", () => {
      const first = open().items[0]!;
      expect(first.display).toEqual({ botName: "Zed", title: "Approval needed", willRun: "Read the weekly report draft" });
      expect(first.digest).toBe("t-zed:r1");
      expect(first.outsideOk).toMatchObject({ pill: true, "banner-mac": false, menu: false });
      expect(open().items[1]!.outsideOk.pill).toBe(false);
    });
    it("with previews off carries no card text, no Allow once and every entry false", () => {
      const closed = open({ previewContent: false });
      for (const entry of closed.items) {
        expect(entry).toMatchObject({ botName: "Murage", summary: "Your attention is needed.", quick: false });
        expect(entry.display).toBeUndefined(); expect(entry.digest).toBeUndefined();
        expect(Object.values(entry.outsideOk).some(Boolean)).toBe(false);
      }
      expect(JSON.stringify(closed)).not.toMatch(/weekly report|Zed|Approval needed|reading a file|Sable|"name":"amy"/);
      expect(closed.bots.every(bot => bot.name === "Murage")).toBe(true);
      expect(closed.working.every(w => w.botName === "Murage" && w.doing === "Working")).toBe(true);
    });
    it("the attention read can list up to the limit it asks for", () => {
      expect(traySummary({ page: { decisions: 9, items: Array.from({ length: 9 }, (_, n) => item(n)) }, bots, messagesFor: id => messages[id] ?? [], stopHit: () => false, itemLimit: 50 }).items).toHaveLength(9);
    });
  });
});

// MAIN-RULING r195 (5): the pill's finished-job line names the bot and the job; the tray read supplies them for one thread.
describe("r195 (5) the finished job's bot and title", () => {
  const page = { decisions: 0, items: [], snoozedOwed: 0 } as never;
  const bots = [
    { id: "ada", name: "Ada", threadId: "ada-main", tasks: [{ threadId: "ada-t1", title: "Weekly report" }, { threadId: "ada-t2", title: "New task" }] },
    { id: "gone", name: "Gone", threadId: "gone-main", hidden: true },
  ] as unknown as BotRecord[];
  const read = (finishedThread: string, previewContent = true) => traySummary({ page, bots, stopHit: () => false, finishedThread, previewContent }).finished;
  it("names the bot and its task's title, a bot's own chat with no title, and nothing with previews off or for a hidden bot", () => {
    expect(read("ada-t1")).toEqual({ threadId: "ada-t1", botId: "ada", botName: "Ada", title: "Weekly report" });
    expect(read("ada-main")).toEqual({ threadId: "ada-main", botId: "ada", botName: "Ada", title: "" });
    expect(read("ada-t2")?.title).toBe("");
    expect(read("ada-t1", false)).toBeUndefined();
    expect(read("gone-main")).toBeUndefined();
    expect(read("nobody")).toBeUndefined();
    expect(traySummary({ page, bots, stopHit: () => false }).finished).toBeUndefined();
  });
});
