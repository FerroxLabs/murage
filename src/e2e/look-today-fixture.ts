// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The real app over a real verification server, with Today's reads answered from made-up days: `quiet` (nothing to do),
// `normal`, `busy` (12 approvals, 8 bots at work), `fresh` (no routine yet) and `problem` (the engine is signed out).
import { expect, type Page } from "./page-error-guard";
import { createServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "./scoped-tailwind";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export type Day = "streams" | "parallel" | "quiet" | "normal" | "busy" | "fresh" | "problem";
export interface TodayOptions { day: Day; width: number; height?: number; theme?: "light" | "dark"; view?: "calm" | "detailed"; language?: string; sidebar?: "open" | "closed" }

let fixture: { info: { url: string; dataDir: string }; close(): Promise<void> }, vite: ViteDevServer, origin: string;

export async function bringToday(): Promise<void> {
  const { launchVerificationServer } = await import(new URL("../../scripts/control-murage.ts", import.meta.url).href);
  fixture = await launchVerificationServer(process.env);
  try {
    const root = fileURLToPath(new URL("../../", import.meta.url));
    vite = await createServer({ configFile: false, root, envFile: false, cacheDir: join(fixture.info.dataDir, "look-today-vite-cache"), resolve: { alias: { "@": join(root, "src") } }, plugins: [react(), tailwindcss()], server: { host: "127.0.0.1", watch: null, hmr: false, proxy: { "/api": { target: fixture.info.url } } } });
    await vite.listen(0);
    const address = vite.httpServer!.address();
    if (!address || typeof address === "string") throw Error("No fixture port");
    origin = `http://127.0.0.1:${address.port}`;
    const secret = (await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string }).secret;
    const home = await (await fetch(fixture.info.url + "/api/bots", { headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": secret } })).json() as { bots: Array<{ id: string; threadId: string }> };
    chief = home.bots[0]!;
  } catch (error) { await vite?.close(); await fixture.close(); throw error; }
}
export async function leaveToday(): Promise<void> { try { await vite?.close(); } finally { await fixture?.close(); } }

const NAMES = ["Ember", "Moss", "Juniper", "Atlas", "Wren", "Pike", "Quill", "Reed", "Lark", "Onyx", "Flint", "Hazel"];
const COLORS = ["orange", "teal", "violet", "blue", "rose", "amber", "green", "indigo"];
const ASKS = ["Send 14 follow-up emails", "Pay the hosting invoice, $48.00", "Post the launch note to the blog", "Delete 3 draft files in Reports", "Move the supplier call to Monday at 11:00 and tell the four people invited", "Share the budget with the accountant",
  "Publish the price list", "Archive 212 old messages", "Reply to the landlord", "Buy the train tickets, $120.00", "Close two finished projects", "Invite the new designer"];
const JOBS = ["Drafting the weekly report", "Inbox sweep", "Checking 40 invoices", "Researching three suppliers", "Sorting the photo library", "Reading the contract", "Preparing the board slides", "Comparing insurance offers"];

export interface TodayData { bots: number; working: number; approvals: number; routines: Array<{ id: string; name: string; bot: number; next: number | null; every?: number }>; runs: Array<Record<string, unknown>> }

/** One day's data round `now`. `set` changes it later: the next read of the page gets the new day. */
export function dataFor(day: Day, now: number): TodayData {
  const at = (hour: number, minute = 0, days = 0) => { const d = new Date(now); d.setHours(hour, minute, 0, 0); d.setDate(d.getDate() + days); return d.getTime(); };
  const routine = (id: string, name: string, bot: number, next: number | null) => ({ id, name, bot, next });
  const run = (id: string, name: string, bot: number, finished: number, over: Record<string, unknown> = {}) => ({
    id: `run-${id}-${finished}`, routineId: id, routineName: name, target: "bot", botId: `bot-${bot}`, runOn: "ember", manual: false, status: "completed", createdAt: finished - 180_000,
    scheduledFor: finished - 180_000, startedAt: finished - 170_000, finishedAt: finished, executionThreadId: `thread-${bot}`, cost: 0.08 + bot * 0.05, ...over,
  });
  // a finished check whose record proves it (a tick), beside runs that only ran
  const proven = { watch: { watchId: "w", ownerBotId: "bot-0", source: {}, outcome: "unchanged" } };
  const week = [1, 2, 3, 4, 5, 6].map((days) => run("brief", "Morning brief", 0, at(6, 30, -days), { cost: 0.2 + days * 0.04, output: "Two invoices due and one review to answer." }));
  const nightly = [routine("brief", "Morning brief", 0, at(6, 30, 1)), routine("evening", "End of day: note, journal and mood", 0, at(23, 30))];
  if (day === "streams") return { bots: 40, working: 39, approvals: 0, routines: nightly, runs: [] };
  if (day === "parallel") return {
    bots: 9, working: 3, approvals: 2, routines: [routine("review", "Review", 6, at(8, 0, 1))],
    runs: [run("review", "Review", 6, now, { status: "running", finishedAt: null, executionThreadId: "draft" })],
  };
  if (day === "fresh") return { bots: 3, working: 0, approvals: 0, routines: [], runs: [] };
  if (day === "quiet") return { bots: 4, working: 0, approvals: 0, routines: [nightly[0]!], runs: week };
  if (day === "normal" || day === "problem") return {
    bots: 12, working: 0, approvals: 0,
    routines: [...nightly, routine("review", "Review sweep", 1, at(8, 0, 1)), routine("world", "World watch", 3, at(7, 30, 1)), routine("desk", "Desk refresh", 0, at(7, 0, 1))],
    runs: [...week,
      run("review", "Review sweep", 1, at(8), { status: "failed", error: "The review site did not answer." }),
      run("world", "World watch", 3, at(7, 30), { status: "failed", error: "GET https://news.example.com/feed failed: 429 Too Many Requests" }),
      run("desk", "Desk refresh", 0, at(7), { output: "Desk refreshed, nothing needs you today. The brief is right where you left it.", ...proven }),
      run("brief", "Morning brief", 0, at(6, 30), { output: "Three things for today: the supplier call at 11, two invoices due, one review to answer." })],
  };
  return {
    bots: 12, working: 8, approvals: 12,
    routines: [...nightly, routine("sweep", "Inbox sweep", 1, at(14)), routine("supplier", "Supplier check", 8, at(15, 30)), routine("numbers", "Daily numbers", 5, at(17)), routine("tidy", "Calendar tidy", 4, at(18)), routine("news", "Evening news", 3, at(19)), routine("photos", "Photo backup", 6, at(20)), routine("world", "World watch", 3, at(7, 30, 1))],
    runs: [...week,
      run("world", "World watch", 3, at(7, 30), { status: "failed", error: "GET https://news.example.com/feed failed: 429 Too Many Requests", cost: null }),
      run("brief", "Morning brief", 0, at(6, 30), { output: "Three things for today: the supplier call at 11, two invoices due, one review to answer." }),
      run("desk", "Desk refresh", 0, at(7), { output: "Desk refreshed, nothing needs you today.", ...proven }),
      run("tidy", "Calendar tidy", 4, at(9, 15), { output: "Moved one meeting, declined two invitations you had marked." }),
      run("numbers", "Daily numbers", 5, at(10), { output: "Sales are up 4% on last week." }),
      run("photos", "Photo backup", 6, at(11), { output: "312 new photos copied.", ...proven }),
      run("news", "Evening news", 3, at(11, 30), { status: "cancelled", output: "" })],
  };
}

export interface TodayPage { data: TodayData; now: number; /** the page reads everything again */ refresh(): Promise<void> }

/** The first bot is the server's own Chief, so what the server sends about it changes nothing here. */
let chief = { id: "", threadId: "" };
const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body).replaceAll('"bot-0"', JSON.stringify(chief.id)).replaceAll('"thread-0"', JSON.stringify(chief.threadId)) });

export async function openToday(page: Page, options: TodayOptions): Promise<TodayPage> {
  const { day, width, height = 1000, theme = "dark", view = "calm", language = "en", sidebar = "open" } = options;
  const noon = new Date(); noon.setHours(13, 5, 0, 0);
  const now = noon.getTime();
  const it: TodayPage = { data: dataFor(day, now), now, refresh: async () => { await page.evaluate(() => { window.dispatchEvent(new Event("focus")); }); } };
  const engine = day === "problem" ? { id: "claude", label: "Claude", state: "signed-out", line: "" } : { id: "fuigo", label: "Fuigo", state: "ready", line: "" };
  await page.clock.setSystemTime(now);
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: theme });
  await page.setViewportSize({ width, height });
  let writer: Record<string, unknown>;
  if (day === "parallel") {
    await page.route("**/api/bots/bot-6/tasks/*?messages=*", route => {
      const threadId = new URL(route.request().url()).pathname.split("/").at(-1);
      return route.fulfill(json({ bot: { ...writer, threadId, messages: [{ id: "result", role: "bot", kind: "text", text: "Opened " + threadId, at: now }] } }));
    });
  }
  await page.route("**/api/bots?view=sidebar*", async (route) => {
    const real = await (await route.fetch()).json() as { bots: Array<Record<string, unknown>> };
    const { bots, working } = it.data;
    const template = real.bots[0]!;
    await route.fulfill(json({ ...real, groups: [], bots: Array.from({ length: bots }, (_, i) => {
      const busy = i >= bots - working;
      const bot = { ...template, id: `bot-${i}`, name: NAMES[i % NAMES.length], threadId: `thread-${i}`, color: COLORS[i % COLORS.length], chiefOfStaff: i === 0, chiefScope: i === 0 ? "workspace" : undefined, hidden: false, unread: 0,
        modelSelection: { instanceId: engine.id, model: "m" }, busy, activity: busy ? "working" : "idle", turnStartedAt: busy ? now - (i + 1) * 60_000 : null,
        tasks: [{ threadId: `thread-${i}`, title: busy ? JOBS[(i - (bots - working)) % JOBS.length] : "Notes", busy, activity: busy ? "working" : "idle", turnStartedAt: busy ? now - (i + 1) * 60_000 : null, lastActivityAt: now - 60_000, unread: 0, createdAt: now - 86_400_000 }] };
      if (day !== "parallel") return bot;
      const task = bot.tasks[0]!;
      if (i === 2) return { ...bot, activity: "dead" };
      if (i === 3) return { ...bot, activity: "no-signal", busy: true };
      if (i === 4) return { ...bot, activity: "waiting-on-you", busy: true };
      if (i === 5) return { ...bot, activity: "working", busy: false, tasks: [{ ...task, activity: "working", busy: false }] };
      if (i === 6) {
        writer = { ...bot, tasks: [{ ...task, busy: false, activity: "idle" }, { ...task, title: "Draft", threadId: "draft" }, { ...task, title: "Sources", threadId: "sources" }] };
        return writer;
      }
      if (i === 7) return { ...bot, activity: "waiting-on-you", tasks: [task, { ...task, threadId: "question", activity: "waiting-on-you" }] };
      return { ...bot, hidden: i === 8 };
    }) }));
  });
  await page.route("**/api/config", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const real = await (await route.fetch()).json() as Record<string, unknown>;
    await route.fulfill(json({ ...real, language, profile: { subject: "sub-alex", name: "Alex", email: "alex@example.com" }, flux: { ...(real.flux as object), configured: true, keyState: "ok" }, spend: { monthlyLimitUsd: null, keyFingerprint: "fp", headsUpLeft: null } }));
  });
  await page.route("**/api/spend", (route) => route.fulfill(json({ fingerprint: "fp", total: { state: "ok", spentUsd: day === "fresh" ? 0 : 311.9, asOf: new Date(now - 600_000).toISOString(), resetsAt: new Date(new Date(now).getFullYear() + 1, 0, 1).toISOString() } })));
  await page.route("**/api/routines", (route) => route.request().method() === "GET" ? route.fulfill(json({
    routines: it.data.routines.map((r) => ({ id: r.id, name: r.name, prompt: "", botId: `bot-${r.bot}`, enabled: true, schedule: { type: "daily", time: "08:00" }, target: "bot", runOn: "ember", durationMinutes: 5, nextRunAt: r.next })), runs: it.data.runs })) : route.continue());
  await page.route(/\/api\/inbox\?/, (route) => {
    const n = it.data.approvals;
    const items = Array.from({ length: n }, (_, i) => ({ id: `ask-${i}`, version: "1", kind: "request", segment: "approval", status: "pending", decision: true, toRead: false, title: "Approval needed", summary: ASKS[i % ASKS.length], sourceLabel: "Outreach",
      botId: `bot-${(i + 3) % it.data.bots}`, at: now - (n - i) * 240_000, read: false, snoozedUntil: null, duplicates: 0, toolKind: "app", link: { threadId: `thread-${(i + 3) % it.data.bots}`, messageId: `ask-${i}` } }));
    return route.fulfill(json({ items, total: n, page: 1, pageSize: 25, unread: 0, decisions: n, approvals: n, questions: 0, connections: 0, toRead: 0, restore: [] }));
  });
  await page.route(/\/api\/threads\/thread-\d+\/messages/, (route) => route.fulfill(json({ messages: [], tasks: [] })));
  await page.route(/\/api\/threads\/[^/]+\/messages\?.*around=ask-/, (route) => {
    const i = Number(/ask-(\d+)/.exec(route.request().url())![1]);
    return route.fulfill(json({ messages: [{ id: `ask-${i}`, role: "bot", kind: "options", at: now, card: { requestId: `req-${i}`, title: "Approval needed", subtitle: ASKS[i % ASKS.length], wants: ASKS[i % ASKS.length], options: ["Allow", "Deny"], tool: "send", lowRisk: true } }] }));
  });
  await page.route("**/api/threads/*/respond", (route) => route.fulfill(json({ ok: true })));
  await page.route("**/api/owner-prefs/today-view", (route) => route.fulfill(json({ view, canSave: true })));
  await page.route("**/api/engine-health", (route) => route.fulfill(json({ engines: [engine], primary: engine, defaultId: engine.id, flux: day === "problem" ? "none" : "ok" })));
  await page.route(/\/api\/connectors\/connected/, (route) => route.fulfill(json({ configured: true, known: true, services: Object.fromEntries(Array.from({ length: day === "fresh" ? 0 : 22 }, (_, i) => [`app-${i}`, { connected: true }])) })));
  await page.route("**/api/connectors/needs-reconnect", (route) => route.fulfill(json({ apps: [] })));
  await page.route("**/api/team-map?phase=busy", (route) => route.fulfill(json({ collaborations: [], queued: [], running: [] })));
  // a home whose setup is long done
  await page.route(/\/api\/setup(\?|$)/, async (route) => {
    const real = await (await route.fetch()).json() as Record<string, unknown>;
    await route.fulfill(json({ ...real, chiefBotId: "bot-0", firstRun: false, conversationLive: false, next: null, blocked: [], complete: true }));
  });
  await page.addInitScript(([lang]) => {
    Object.defineProperty(navigator, "onLine", { get: () => true });
    localStorage.setItem("murage-email-gate", "skipped"); localStorage.setItem("help.seen.chat.level-chip", "1"); localStorage.setItem("murage-flux-invite-dismissed", "1");
    localStorage.setItem("murage-ui-language", lang!);
  }, [language]);
  await page.goto(origin);
  const rail = page.locator('[data-door="today"]').first();
  await expect(rail).toBeAttached({ timeout: 60_000 });
  if (!(await page.locator("[data-view=today]").isVisible())) {
    if (width < 768) await page.locator("[data-view=today], main").first().getByRole("button", { name: /^(Open bot list|Bot-Liste)/ }).click();
    await rail.click();
  }
  if (sidebar === "closed") await page.getByRole("button", { name: /^(Collapse sidebar|Seitenleiste)/ }).first().click();
  await expect(page.locator("[data-today-view]")).toBeVisible({ timeout: 30_000 });
  await expect(page.locator(`[data-today-view="${view}"]`)).toBeVisible();
  await expect(page.locator("#today-team")).toBeVisible();
  if (it.data.approvals) await expect(page.locator("[data-needs-quick]").first()).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(400);
  return it;
}
