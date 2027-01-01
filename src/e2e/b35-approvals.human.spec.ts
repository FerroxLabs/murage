import { test, expect, type Page } from "./page-error-guard";
import { createServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "./scoped-tailwind";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { openSidebar } from "./fixtures.ts";

// Runtime URL import keeps the Node-only control tool out of app compilation.
interface VerificationServer { info: { url: string; dataDir: string }; close(): Promise<void> }
type LaunchVerificationServer = (environment: NodeJS.ProcessEnv, signal?: AbortSignal, options?: { instrumentationSource?: string }) => Promise<VerificationServer>;
const question = "Which format should the report use?";
async function openNeedsRow(page: Page, id: string) {
  // Pointing at a placeholder holds it still, even after its question arrives.
  await expect(page.locator(`[id="needs-row-line-${id}"]`)).toHaveText(question);
  const button = page.locator(`[data-needs-open="${id}"]`);
  await expect(button).toBeVisible();
  if ((await button.getAttribute("aria-expanded")) !== "true") await button.click();
}
test.describe.configure({ mode: "serial" });

let fixture: VerificationServer, vite: ViteDevServer, origin: string, headers: Record<string, string>;
const botId = "inbox-proof-bot", oldThread = "inbox-old-task", currentThread = "inbox-current-task", messageId = "inbox-report-message";
async function api(path: string, method = "GET", body?: unknown) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  const value = await response.json(); expect(response.ok, `${method} ${path}: ${response.status}`).toBe(true); return value as any;
}
test.beforeAll(async () => {
  const { launchVerificationServer } = await import(new URL("../../scripts/control-murage.ts", import.meta.url).href) as
    { launchVerificationServer: LaunchVerificationServer };
  // Seed the fixture BEFORE Store opens: it is a restart-shaped database,
  // not an out-of-band write into a cached live transcript.
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    import {writeFileSync} from 'node:fs';import {join} from 'node:path';import {DatabaseSync} from 'node:sqlite';
    const directory=process.env.MURAGE_DATA_DIR;
    const at=Date.now();
    const tasks=[{threadId:'${currentThread}',title:'Current task',createdAt:at,resumeCursors:{}},{threadId:'${oldThread}',title:'Previous report',createdAt:at-1000,resumeCursors:{}}];
    writeFileSync(join(directory,'bots.json'),JSON.stringify([{id:'${botId}',threadId:'${currentThread}',name:'Inbox proof bot',title:'Research',description:'Fixture only',color:'green',notifications:false,unread:false,createdAt:at,modelSelection:{instanceId:'verification',model:'sonnet'},resumeCursors:{},tasks,composio:false,browser:false,computer:'off'}]));
    const db=new DatabaseSync(join(directory,'messages.db'));
    db.exec('CREATE TABLE messages(thread_id TEXT NOT NULL,id TEXT NOT NULL,at INTEGER NOT NULL,role TEXT NOT NULL,kind TEXT NOT NULL,text TEXT,json TEXT NOT NULL,PRIMARY KEY(thread_id,id));CREATE TABLE thread_state(thread_id TEXT PRIMARY KEY,active_leaf_id TEXT)');
    const message={id:'${messageId}',role:'bot',kind:'routine.run',at:at-500,text:'Inbox exact historical report',routineRun:{runId:'inbox-proof-run',routineId:'inbox-proof-routine',routineName:'Inbox historical report',status:'completed',summary:'INBOX_EXACT_HISTORICAL_RESULT'}};
    db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?,?)').run('${oldThread}',message.id,message.at,message.role,message.kind,message.text,JSON.stringify(message));
    db.prepare('INSERT INTO thread_state VALUES(?,?)').run('${oldThread}',message.id);db.close();
  ` });
  try {
    const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    const root = fileURLToPath(new URL("../../", import.meta.url));
    vite = await createServer({ configFile: false, root, envFile: false, cacheDir: join(fixture.info.dataDir, "inbox-vite-cache"), resolve: { alias: { "@": join(root, "src") } }, plugins: [react(), tailwindcss()],
      server: { host: "127.0.0.1", watch: null, hmr: false, proxy: { "/api": { target: fixture.info.url } } } });
    await vite.listen(0); const address = vite.httpServer!.address(); if (!address || typeof address === "string") throw Error("Integrated Inbox fixture did not bind"); origin = `http://127.0.0.1:${address.port}`;
  } catch (error) { await vite?.close(); await fixture.close(); throw error; }
});
test.afterAll(async () => { try { await vite?.close(); } finally { await fixture?.close(); } });


test("B35 canonical offscreen approval survives reload and outage, opens exact task, reconciles resolution", async ({ page }, testInfo) => {
  test.setTimeout(90000);
  // A question the bot asks is a QUESTION in the Inbox, not an approval of a
  // drafted act (bad39136 split the owed list three ways).
  await api(`/api/bots/${botId}/messages`, "POST", { threadId: oldThread, text: "Ask me first. __fixture_ask_user_question__" });
  await expect.poll(async () => (await api("/api/inbox?view=questions")).total, { timeout: 25000 }).toBe(1);
  const pending = (await api("/api/inbox?view=questions")).items[0];
  expect(pending.link.threadId).toBe(oldThread);
  expect(pending.sourceLabel).toContain("Previous report");
  await api("/api/inbox/state", "POST", { id: pending.id, version: pending.version, read: true, snoozedUntil: Date.now()+60000 });
  // "Not now" is honoured in the Inbox and in "Needs you" (the sidebar's
  // count is the decisions view, Sidebar.tsx) alike (snooze
  // applies to decisions too, server/inbox.ts), but it never makes the
  // question look answered: it is still pending, one checkbox away.
  expect((await api("/api/inbox?view=questions")).total).toBe(0);
  expect((await api("/api/inbox?view=decisions")).total).toBe(0);
  const snoozed = (await api("/api/inbox?view=questions&includeSnoozed=true")).items[0];
  expect(snoozed).toMatchObject({ id: pending.id, status: "pending" });
  await api("/api/inbox/state", "POST", { id: snoozed.id, version: snoozed.version, snoozedUntil: null });
  expect((await api("/api/inbox?view=decisions")).total).toBe(1);
  await page.addInitScript(() => { localStorage.setItem("murage-email-gate", "skipped"); localStorage.setItem("murage-flux-invite-dismissed", "1"); localStorage.setItem("help.seen.chat.level-chip", "1"); });
  await page.goto(origin);
  for (const width of [390,820,1440]) {
    await page.setViewportSize({ width, height: 900 });
    const sidebar = await openSidebar(page);
    // One row, one click — not a menu entry folded under "Tools".
    const needsYou = sidebar.locator("[data-sidebar-needs-you]");
    await expect(needsYou).toContainText("1");
    await expect(sidebar.getByRole("menuitem", { name: /Pending approvals/ })).toHaveCount(0);
    await needsYou.focus(); await page.keyboard.press("Enter");
    await openNeedsRow(page, pending.id);
    await expect(page.getByRole("radiogroup", { name: question, exact: true })).toBeVisible();
    if (width === 390) {
      const sheet = page.getByRole("dialog", { name: question, exact: true });
      await expect(sheet.getByRole("heading", { name: question, exact: true })).toBeVisible();
    } else {
      await expect(page.locator("[data-needs-row]").getByText(question, { exact: true }).first()).toBeVisible();
    }
    await expect(page.getByRole("button", { name: "Needs you (1)", exact: true })).toHaveAttribute("aria-pressed", "true");
    // ONE LOOK (1.0.27): the chosen list is the raised chip; orange is kept for the one primary button.
    await expect(page.getByRole("button", { name: "Needs you (1)", exact: true })).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(page.getByRole("button", { name: "Decisions (1)", exact: true })).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    // The breakdown tabs sit beside the umbrella (8e8a3afa, bad39136); the
    // question is counted under "Decisions", and the Inbox opens on "Needs you".
    await expect(page.getByRole("button", { name: /^Approvals( \(\d+\))?$/ })).toHaveAttribute("aria-pressed", "false");
    await expect(page.getByRole("button", { name: "Decisions (1)", exact: true })).toHaveAttribute("aria-pressed", "false");
    // An owed list has no "Show snoozed" (e5eee06e): snoozed decisions return
    // on their own when the snooze ends.
    await expect(page.getByRole("checkbox", { name: "Show snoozed items" })).toHaveCount(0);
    if (process.env.MURAGE_B35_AXE_SOURCE) {
      await page.addScriptTag({ path: process.env.MURAGE_B35_AXE_SOURCE });
      const audit = await page.evaluate(async () => (window as any).axe.run(document.querySelector('main')));
      await testInfo.attach(`axe-${width}.json`, { body: JSON.stringify(audit), contentType: "application/json" });
      expect(audit.violations.filter((issue: any) => ["critical", "serious"].includes(issue.impact))).toEqual([]);
    }
    await page.screenshot({ path: testInfo.outputPath(`b35-${width}.png`), fullPage: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    // UX 1.0.13: Needs you is a page, not a dialog, so there is nothing to close before the reload.
  }
  await page.reload();
  let sidebar = await openSidebar(page);
  const needsYouRow = sidebar.locator("[data-sidebar-needs-you]");
  await expect(needsYouRow).toContainText("1");
  // Check the reloaded Inbox before the outage so the fixture measures its data refresh after the page has loaded.
  await needsYouRow.click();
  await expect(page.locator(`[data-needs-open="${pending.id}"]`)).toBeVisible();
  await sidebar.getByRole("button", { name: "Today", exact: true }).click();
  // The row re-reads on a change notice, on focus or reconnect, and on a
  // slow (60 s) safety-net timer (1f6b8996e). Coming back to the window is
  // the read a person causes, so the outage is observed through that.
  const foreground = () => page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.route("**/api/inbox?**", route => route.abort());
  await foreground();
  await expect(needsYouRow).toHaveAttribute("aria-label", /may be out of date/, { timeout: 12000 });
  await expect(sidebar.locator("[data-needs-you-count]")).toContainText("1");
  await page.unroute("**/api/inbox?**");
  await foreground();
  await expect(needsYouRow).not.toHaveAttribute("aria-label", /out of date/, { timeout: 12000 });
  await needsYouRow.click();
  await openNeedsRow(page, pending.id);
  await page.getByRole("button", { name: "Open request", exact: true }).click();
  await expect(page.locator(`[data-mid="${pending.link.messageId}"]`)).toBeVisible();
  expect((await api("/api/inbox?view=questions")).total).toBe(1);

  // Answer it from the Inbox itself, through the conversation's own respond
  // route — no walk to the thread, and no second answering path.
  sidebar = await openSidebar(page);
  await sidebar.locator("[data-sidebar-needs-you]").click();
  await openNeedsRow(page, pending.id);
  const inboxCard = page.locator("[data-needs-row]").filter({ has: page.getByRole("radiogroup", { name: question, exact: true }) });
  await expect(inboxCard).toHaveCount(1);
  await expect(inboxCard.getByText("Which sections should it include?")).toBeVisible();
  await inboxCard.getByRole("radio", { name: /Summary/ }).click();
  await inboxCard.getByRole("checkbox", { name: /Intro/ }).click();
  const answered = page.waitForResponse(response => response.request().method() === "POST"
    && new URL(response.url()).pathname === `/api/threads/${oldThread}/respond`);
  await inboxCard.getByRole("button", { name: "Send answer" }).click();
  const outcome = await answered;
  expect(outcome.ok()).toBe(true);
  expect(await outcome.json()).toMatchObject({ outcome: "answered" });
  await expect.poll(async () => (await api("/api/inbox?view=questions")).total, { timeout: 20000 }).toBe(0);
  const threadPath = `/api/threads/${oldThread}/messages`;
  const thread = await api(threadPath);
  const card = thread.messages.find((message: any) => message.id === pending.link.messageId)?.card;
  expect(card).toMatchObject({ answered: "answer" });
  // H103/H125: the display transcript keeps raw native answers off the wire.
  expect(card?.answers).toEqual([
    { questionHandle: "q.0", optionHandles: ["o.0.0"] },
    { questionHandle: "q.1", optionHandles: ["o.1.0"] },
  ]);
  await expect.poll(async () => {
    const { messages } = await api(threadPath);
    return messages.find((message: any) => message.role === "bot" && message.text?.startsWith("AskUserQuestion result:"))?.text;
  }).toContain('"Which format should the report use?"="Summary", "Which sections should it include?"="Intro"');
  sidebar = await openSidebar(page);
  await expect(sidebar.locator("[data-needs-you-count]")).toHaveText("0", { timeout: 12000 });
});

test("a stopped reply opens its chat with Retry and never asks for approval", async ({ page }, info) => {
  const bot = (await api("/api/bots", "POST", { name: "Draft writer", modelSelection: { instanceId: "verification", model: "sonnet" } })).bot;
  await api(`/api/bots/${bot.id}/messages`, "POST", { text: "__fixture_fail_turn__" });
  await expect.poll(async () => (await api(`/api/threads/${bot.threadId}/messages`)).messages.some((m: any) => m.tool?.ok === false)).toBe(true);
  await page.addInitScript(() => { localStorage.setItem("murage-email-gate", "skipped"); localStorage.setItem("murage-flux-invite-dismissed", "1"); });
  await page.goto(origin);
  await (await openSidebar(page)).locator("[data-sidebar-needs-you]").click();
  const needs = page.getByRole("main", { name: "Needs you" });
  await expect(needs.getByRole("button", { name: /^Needs you/ }).first()).toBeVisible();
  for (const width of [1440, 390]) for (const skin of ["light", "dark"]) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(value => { document.documentElement.dataset.skin = value; }, skin);
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: info.outputPath(`needs-${width}-${skin}.png`), animations: "disabled" });
  }
  expect(await needs.getByText(/Draft writer/).count()).toBe(1);
  await expect(needs.getByRole("button", { name: /^Approve all/ })).toHaveCount(0);
  await needs.getByRole("button", { name: "Open chat", exact: true }).click();
  await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
});
