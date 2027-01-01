// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { useDesktopSurface } from "@/lib/use-surface";
import type { ProjectRead } from "@/lib/project-client";
import { MurageMessageRow } from "./MurageMessageRow";
import { loopNoticeName } from "../../shared/loop-notice.ts";
import type { Group, Bot, Message } from "@/state/store";
vi.mock("@/state/store", () => ({ useStore: () => ({ state: { config: { features: {} }, groups: [], bots: [] }, dispatch: vi.fn() }), api: vi.fn() }));
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: vi.fn(() => true) }));

const group = { id: "g", threadId: "room", memberIds: ["a"], channelProject: { goal: "Design" } } as Group;
const members = [{ id: "a", name: "Ember" }] as Bot[];

it("renders a repeat notice in a project chat as the readable line, not its stored key", () => {
  const message = { id: "loop", role: "bot", kind: "activity", tool: { name: loopNoticeName("repeat", 5, "Gmail: list drafts"), ok: false }, at: 1 } as Message;
  const html = renderToStaticMarkup(createElement(MurageMessageRow, { message, group, members }));
  expect(html).not.toContain("loop-notice:");
  expect(html).toContain("Same action repeated 5×: Gmail: list drafts");
});

it("renders the nudge notice readably and keeps other Murage lines as they were", () => {
  const nudged = { id: "n", role: "bot", kind: "activity", tool: { name: loopNoticeName("nudged"), ok: true }, at: 1 } as Message;
  expect(renderToStaticMarkup(createElement(MurageMessageRow, { message: nudged, group, members }))).toContain("Sent the bot a follow-up after 5 identical failures");
  const failed = { id: "e", role: "bot", kind: "activity", tool: { name: "error: Ember stopped", ok: false }, at: 1 } as Message;
  const html = renderToStaticMarkup(createElement(MurageMessageRow, { message: failed, group, members }));
  expect(html).toContain("Ember stopped");
  expect(html).not.toContain("error:");
});

const failure = { id: "step", role: "bot", kind: "activity", from: { botId: "a" }, tool: { name: "Bash", ok: false, summary: "print report", errorDetails: "No report" }, at: 1 } as Message;
const row = (message: Message) => renderToStaticMarkup(createElement(MurageMessageRow, { message, group, members })).replaceAll("&#x27;", "'");
it("PC-tool names the bot and the failed command even with an unrelated room request", () => {
  expect(row({ ...failure, requestId: "room" })).toContain("Ember couldn't run a command.");
  expect(row({ ...failure, from: undefined })).toContain("A step failed: run a command.");
});
const updated = "This project now uses the new layout. Your old board is listed under Threads";
const oneFolder = updated + " and your files are in one folder.";
it.each([
  [updated + ", your files are in one folder, and the bots now work in the project folder without asking.", "switched", "Ask me first"],
  [oneFolder, "switched", "Always ask"],
  [oneFolder + " Bots can work in this folder and your 2 other folders without asking once you turn it on.", "turn-on", "Work without asking"],
  ["Unknown update", "turn-on", null],
] as const)("PC-legacy distinguishes %s", (text, ask, action) => {
  const legacy = { id: "project-update-g", role: "bot", kind: "text", text, at: 1, murage: { kind: "status", ask } } as Message;
  const folders = ["project", "first", "second"].map(path => ({ path, identity: path }));
  const project = { lifecycle: "open", settings: { workProfile: "ask" }, folderTrusted: true, folderWorks: true, workFolders: folders } as ProjectRead;
  if (ask === "turn-on") expect(row(legacy)).not.toContain("Work without asking");
  const html = ask === "turn-on" ? renderToStaticMarkup(createElement(MurageMessageRow, { message: legacy, group, members, project })) : row(legacy);
  expect(html).toContain("This project has a new layout");
  if (action) expect(html).toContain(action);
  else expect(html).not.toContain("<button");
  expect(html).not.toContain("Your files are in one folder.");
});

const notice = (mark: Message["murage"], project: Partial<ProjectRead>, text = oneFolder) =>
  renderToStaticMarkup(createElement(MurageMessageRow, {
    group, members, project: project as ProjectRead, message: { id: "update", role: "bot", kind: "text", text, at: 1, murage: mark },
  }));
const live = { id: "b", period: "week", periodStart: 10, maxWorkMinutes: 240, workMs: 96 * 60000, active: true, revision: 3, state: "ok" } as const;
it.each([false, true])("R2-warning reads the current time percentage after a raise (old token warning %s)", tokenBound => {
  const html = notice({ kind: "status", crossing: "warned", budgetId: "b", periodStart: 10, budgetRevision: 2, usedPercent: 80, tokenBound },
    { budgets: [live], settings: { runState: "running" } as ProjectRead["settings"] });
  expect(html).toContain("This project has used 40% of its time limit.");
  expect(html).toContain("240 min a week, 96 used.");
  expect(html).not.toContain("80%");
});
it.each([true, false])("R2-compact uses a single layout status when no layout answer is needed (desktop %s)", desktop => {
  vi.mocked(useDesktopSurface).mockReturnValueOnce(desktop);
  const html = notice({ kind: "budget", state: "open", budgetId: "b" }, { budgets: [live], settings: { runState: "running" } as ProjectRead["settings"] });
  expect(html).toContain("New layout.");
  expect(html).not.toContain("This project has a new layout");
  expect(html).toContain("This project has a time limit");
  if (!desktop) expect(html).toContain("Answer this on your computer.");
});
const reminder = { id: "note", role: "bot", kind: "activity", tool: { name: "Design: 1 thing needs your OK", ok: true }, murage: { kind: "status" }, at: 1 } as Message;
const approval = { id: "card", from: { botId: "a" }, card: { requestId: "decision" } } as Message;
it.each(["unlinked", "other thread", "answered", "different card", "linked"])("R2-reminder %s", variant => {
  const linked = variant === "unlinked" ? reminder : { ...reminder, replyToId: variant === "different card" ? "missing" : approval.id };
  const messages = [{ ...approval, id: "other", from: { name: "Other" }, card: { requestId: "other" } },
    { ...approval, card: { requestId: "decision", ...(variant === "answered" ? { answered: "OK" } : {}) } }, linked] as Message[];
  const html = renderToStaticMarkup(createElement(MurageMessageRow, { members, message: linked, group: { ...group, name: "Design", messages: variant === "other thread" ? messages.slice(0, 1) : messages } }));
  if (variant === "linked") expect(html).toContain("Ember is waiting for your OK");
  else expect(html).toBe("");
});

it.each([false, true])("R3-phone omits folder claims without desktop facts (answered %s)", answered => {
  const mark: Message["murage"] = { kind: "status", ask: "switched", otherFolders: 0, folderWorks: true, answered: answered ? "ok" : undefined };
  const settings: ProjectRead["settings"] = {
    groupId: group.id, mode: "ongoing", leadBotId: null, parts: {}, runState: "running", closedAt: null, endedAt: null, revision: 1,
    workProfile: "auto-in-roots", effectiveProfiles: { a: "auto-in-roots" },
  };
  vi.mocked(useDesktopSurface).mockReturnValue(false);
  try {
    const phone = notice(mark, { settings });
    expect(phone).toContain("If your project still has a board, open Project settings → Advanced → Board on your computer.");
    expect(phone).not.toMatch(/ask|trust/i);
    const known = notice(mark, { settings, folderTrusted: false, folderWorks: false });
    expect(known).toContain("Bots still ask before each change here.");
    vi.mocked(useDesktopSurface).mockReturnValue(true);
    expect(notice(mark, { settings, folderTrusted: false, folderWorks: false })).toContain("Bots still ask before each change here.");
  } finally { vi.mocked(useDesktopSurface).mockReturnValue(true); }
});

it("a single waiting goal or stopped card gets its ten-minute reminder in Main", async () => {
  const { launchVerificationServer } = await import("../../scripts/control-murage.ts");
  const { join } = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const source = (name: string) => JSON.stringify(pathToFileURL(join(process.cwd(), "server", name + ".ts")).href);
  const fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const { Store } = await import(${source("store")});
    const { database } = await import(${source("database")});
    const { createProjectRows } = await import(${source("project-new")});
    const { materializeProjectCreation } = await import(${source("project-migration")});
    const { createProjectGoal, startProjectGoal, applyGoalPlanAccepted } = await import(${source("project-goals")});
    const { createProjectCard } = await import(${source("project-cards")});
    const store = new Store(() => ({ instanceId: "verification", model: "sonnet" }));
    const lead = store.createBot({ name: "Lead" }, { seedMessages: false });
    for (const id of ["Plan", "Card"]) {
      createProjectRows(database(), { clientId: id, purpose: id, name: id, mode: "ongoing", members: [lead.id], leadBotId: lead.id }, [lead], Date.now());
      materializeProjectCreation(store, id);
    }
    const goal = createProjectGoal(database(), { groupId: "Plan", title: "Plan", planFirst: true, now: Date.now() }).goal;
    startProjectGoal(database(), { goalId: goal.id, now: Date.now(), tz: "UTC" });
    applyGoalPlanAccepted(database(), { goalId: goal.id, now: Date.now() });
    const card = createProjectCard(database(), { groupId: "Card", title: "Order", actor: { kind: "owner" }, memberIds: [lead.id], now: Date.now() }).card;
    database().prepare("UPDATE project_work_items SET state='waiting', waiting_on=? WHERE id=?").run(JSON.stringify({ kind: "restart" }), card.id);
    // Let the test drive the real half-minute ticks after startup.
    const fs = await import("node:fs");
    const file = process.env.MURAGE_DATA_DIR + "/advance";
    const ticks = [], interval = globalThis.setInterval;
    globalThis.setInterval = (tick, ms, ...args) => {
      if (ms === 30000) ticks.push(() => tick(...args));
      return interval(tick, ms, ...args);
    };
    const timer = interval(async () => {
      if (!fs.existsSync(file)) return;
      clearInterval(timer);
      const { bootSettled } = await import(${source("after-listen")});
      await bootSettled();
      const now = Date.now;
      try {
        for (const elapsed of [0, 600000]) {
          Date.now = () => now() + elapsed;
          for (const tick of ticks) await tick();
        }
      } finally { Date.now = now; }
      fs.writeFileSync(file + "-done", "");
    }, 50);
  ` });
  try {
    const get = async (path: string) => (await fetch(fixture.info.url + path, { headers })).json() as Promise<any>;
    const headers: Record<string, string> = { "x-murage-surface": "desktop" };
    headers["x-murage-surface-secret"] = (await get("/api/desktop-secret")).secret;
    const pending = (await get("/api/inbox?view=decisions")).projects;
    expect(pending).toEqual(expect.arrayContaining([
      expect.objectContaining({ groupId: "Plan", goals: [expect.objectContaining({ state: "awaiting_plan_ok" })] }),
      expect.objectContaining({ groupId: "Card", deadWaitCards: [expect.objectContaining({ waitingKind: "restart" })] }),
    ]));
    const { existsSync, writeFileSync } = await import("node:fs");
    const advance = join(fixture.info.dataDir, "advance");
    writeFileSync(advance, "");
    await expect.poll(() => existsSync(advance + "-done"), { timeout: 5000 }).toBe(true);
    const rooms = (await get("/api/bots")).groups as { id: string; threadId: string }[];
    const lines = await Promise.all(["Plan", "Card"].map(async name => {
      const room = rooms.find(group => group.id === name)!;
      const { messages } = await get(`/api/threads/${room.threadId}/messages?limit=100`);
      const notices = (messages as Message[]).filter(line => line.actorKind === "murage");
      expect(notices.map(row).join("")).toContain(name + ": 1 thing needs your OK");
      return notices.map(line => line.tool?.name);
    }));
    expect(lines).toEqual([expect.arrayContaining(["Plan: 1 thing needs your OK"]), expect.arrayContaining(["Card: 1 thing needs your OK"])]);
  } finally { await fixture.close(); }
}, 60000);
