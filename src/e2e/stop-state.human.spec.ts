// STOP1 real-renderer check: pressing Stop on a running Claude turn shows the
// normal stopped state. Before the fix the chat kept a red "This request hit a
// problem — claude exited null before result" card with Retry. The server is
// the isolated verification fixture (claudeAgent driver + fake Claude CLI);
// the renderer is the real app served by Vite against it.
//
// STOP2: a turn the HOST stops (the bot's computer switched off, its model
// connection changed) says why, as a neutral stopped row a 1:1 thread shows
// with Settings → Tool calls off — before, the notice was a plain activity
// chip that setting hides, so the turn just ended with no reason on screen.
import { test, expect, type Page, type TestInfo } from "./page-error-guard";
import { createServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "./scoped-tailwind";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { openSidebarPlace } from "./sidebar-nav";
import { openSidebar, SEND_KEY } from "./fixtures.ts";

const BOT = "STOP1 chat fixture";
const TASK = "STOP1 stop thread";
const HOST_TASK = "STOP2 host stop thread";
const ROOM = "STOP1 room fixture";
let fixture: VerificationServer, vite: ViteDevServer, origin: string, headers: Record<string, string> = {};
let botId: string, botThreadId: string, hostThreadId: string, roomId: string, roomThreadId: string;

const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const result = await response.json();
  expect(response.ok, `${method} ${path}: ${response.status} ${JSON.stringify(result)}`).toBe(true);
  return result as any;
};
const errorActivities = async (threadId: string) =>
  ((await api("GET", `/api/threads/${threadId}/messages?limit=100`)).messages as any[])
    .filter((m) => m.kind === "activity" && String(m.tool?.name ?? "").startsWith("error:"));
const engineHolds = async (text: string) => {
  await expect.poll(() => existsSync(fixture.fixtureDumpPath) && readFileSync(fixture.fixtureDumpPath, "utf8").includes(text), { timeout: 15_000 }).toBe(true);
};
const evidencePath = (info: TestInfo, name: string) => {
  const dir = process.env.STOP1_EVIDENCE_DIR;
  if (!dir) return info.outputPath(`${name}-${info.project.name}.png`);
  mkdirSync(dir, { recursive: true });
  return join(dir, `${name}-${info.project.name}.png`);
};
const createBot = async (name: string) => {
  const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model: (await api("GET", "/api/instances")).instances.find((e: any) => e.instanceId === "verification").models.options[0].id } })).bot;
  // The host-stop fixture uses Ask. The new-bot default follows board :31718.
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, autoApprove: false });
  return bot;
};

test.beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const { join } = await import("node:path"), fs = await import("node:fs");
    const dir = process.env.MURAGE_DATA_DIR, file = join(dir, "config.json");
    const config = JSON.parse(fs.readFileSync(file, "utf8"));
    config.instances.muse = { driver: "museCode", config: { cli: ${JSON.stringify(fileURLToPath(new URL("../../server/testing/fake-muse-cli.ts", import.meta.url)))} },
      environment: { META_API_KEY: "fixture", FAKE_MUSE_LOG: join(dir, "muse.log"), FAKE_MUSE_TURN: "hang", FAKE_MUSE_GRANT: "sessionMcp" } };
    fs.writeFileSync(file, JSON.stringify(config));
  ` });
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  const bot = await createBot(BOT);
  botId = bot.id;
  // A new bot's first thread is its greeting/intake conversation, which
  // answers the composer itself. Provider turns begin in a separate task
  // (the same setup threads.human.spec.ts uses).
  botThreadId = (await api("POST", `/api/bots/${botId}/tasks`, { title: TASK })).task.threadId;
  hostThreadId = (await api("POST", `/api/bots/${botId}/tasks`, { title: HOST_TASK })).task.threadId;
  const member = await createBot("STOP1 room member");
  const room = (await api("POST", "/api/groups", { name: ROOM, memberIds: [bot.id, member.id], setup: { bulletin: "Synthetic stop fixture", defaultResponder: { kind: "member", botId: bot.id } } })).group;
  roomId = room.id; roomThreadId = room.threadId;
  const root = fileURLToPath(new URL("../../", import.meta.url));
  vite = await createServer({ configFile: false, root, envFile: false, cacheDir: join(fixture.info.dataDir, "vite-cache"), resolve: { alias: { "@": join(root, "src") } }, plugins: [react(), tailwindcss()], server: { host: "127.0.0.1", port: 0, watch: null, hmr: false, proxy: { "/api": { target: fixture.info.url } } } });
  await vite.listen(0);
  const address = vite.httpServer!.address();
  if (!address || typeof address === "string") throw Error("No fixture UI port");
  origin = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => { try { await vite?.close(); } finally { await fixture?.close(); } });

async function open(page: Page, name: string) {
  await page.addInitScript(() => { localStorage.setItem("murage-email-gate", "skipped"); localStorage.setItem("help.seen.chat.level-chip", "1"); });
  await page.goto(origin);
  const sidebar = await openSidebar(page);
  await sidebar.getByText(name, { exact: true }).click();
  const invitation = page.getByRole("complementary", { name: "Let your bots pick the right model", exact: true });
  if (await invitation.count()) await invitation.getByRole("button", { name: "Not now", exact: true }).last().click();
}
/** The bot list while Routines is open. A phone's Routines page has Back and the tabs at the bottom but no bot list button: a person
 * goes through the Chats tab, whose page has one. A wide window keeps the list beside Routines. */
async function openSidebarFromRoutines(page: Page) {
  await expect(page.getByRole("heading", { name: "Routines", level: 1 })).toBeVisible();
  if (page.viewportSize()!.width < 768) {
    await page.locator('[data-phone-tab="chats"]').click();
    await expect(page.getByRole("main", { name: /^All chats/ })).toBeVisible();
  }
  return openSidebar(page);
}
/** Pick a task thread and wait until the renderer has switched to it. The
 * composer is keyed on the bot's current thread, so text typed before the
 * switch lands is discarded with the old composer and Enter sends nothing;
 * the picker's label reads the same thread id, so once it shows the title
 * the composer on screen is the new thread's. */
async function selectThread(page: Page, title: string) {
  const picker = page.getByRole("button", { name: "Chat list", exact: true });
  await picker.click();
  await page.getByRole("button", { name: new RegExp(`^${title}`) }).click();
  await expect(picker).toContainText(title);
}
async function expectNormalStoppedState(page: Page, composer: string, threadId: string) {
  await expect(page.getByRole("button", { name: "Stop this turn", exact: true })).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: composer, exact: true })).toBeEnabled();
  await expect(page.getByText("This request hit a problem")).toHaveCount(0);
  await expect(page.getByText(/exited .* before result/)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
  expect(await errorActivities(threadId)).toEqual([]);
}

test("Stop on a running Claude chat turn shows the normal stopped state, not an error card", async ({ page }, info) => {
  await open(page, BOT);
  await selectThread(page, TASK);
  const composer = `Message ${BOT}`;
  const text = "__fixture_hold_authority__ STOP1 chat request";
  rmSync(fixture.fixtureDumpPath, { force: true });
  const sent = page.waitForResponse((r) => r.url().endsWith(`/api/bots/${botId}/messages`) && r.request().method() === "POST");
  await page.getByRole("textbox", { name: composer, exact: true }).fill(text);
  await page.getByRole("textbox", { name: composer, exact: true }).press(SEND_KEY);
  const response = await sent;
  expect(response.status()).toBe(202);
  expect(response.request().postDataJSON().threadId).toBe(botThreadId);
  await engineHolds(text);
  // A running chat shows one Stop, in the message box.
  await expect(page.getByRole("button", { name: "Stop this turn", exact: true })).toHaveCount(1);
  const stop = page.getByTitle("Stop", { exact: true });
  await expect(stop).toHaveAccessibleName("Stop this turn");
  await page.screenshot({ path: evidencePath(info, "chat-running") });
  const interrupted = page.waitForResponse((r) => r.url().endsWith(`/api/bots/${botId}/interrupt`));
  await stop.click();
  expect((await interrupted).status()).toBe(200);
  const busy = async () => (await api("GET", "/api/bots?messages=0")).bots.find((b: any) => b.id === botId).tasks.find((t: any) => t.threadId === botThreadId).busy;
  await expect.poll(busy, { timeout: 10_000 }).toBe(false);
  // the user's own message stays in the conversation (it also appears in a
  // second place, e.g. the thread preview, so take the first match)
  await expect(page.getByText(text, { exact: true }).first()).toBeVisible();
  await expectNormalStoppedState(page, composer, botThreadId);
  await page.screenshot({ path: evidencePath(info, "chat-stopped") });
});

test("Stop on a running Claude room turn leaves the room idle with no error chip", async ({ page }, info) => {
  await open(page, ROOM);
  const composer = `Message ${ROOM}`;
  const text = "__fixture_hold_authority__ STOP1 room request";
  rmSync(fixture.fixtureDumpPath, { force: true });
  await page.getByRole("textbox", { name: composer, exact: true }).fill(text);
  await page.getByRole("textbox", { name: composer, exact: true }).press(SEND_KEY);
  await engineHolds(text);
  const stop = page.getByRole("button", { name: "Stop this turn", exact: true });
  await expect(stop).toBeVisible();
  const interrupted = page.waitForResponse((r) => r.url().endsWith(`/api/groups/${roomId}/interrupt`));
  await stop.click();
  expect((await interrupted).status()).toBe(200);
  const busyBot = async () => (await api("GET", "/api/bots?messages=0")).groups.find((g: any) => g.id === roomId).busyBotId ?? null;
  await expect.poll(busyBot, { timeout: 10_000 }).toBe(null);
  await expectNormalStoppedState(page, composer, roomThreadId);
  await page.screenshot({ path: evidencePath(info, "room-stopped") });
});

test("a host stop shows why the turn ended in a 1:1 thread with Tool calls off", async ({ page }, info) => {
  // Tool calls stays at its default (off): the row must not depend on it.
  expect((await api("GET", "/api/config")).features?.showToolCalls).not.toBe(true);
  await open(page, BOT);
  await selectThread(page, HOST_TASK);
  const composer = `Message ${BOT}`;
  const text = "__fixture_hold_authority__ STOP2 host stop request";
  rmSync(fixture.fixtureDumpPath, { force: true });
  const sent = page.waitForResponse((r) => r.url().endsWith(`/api/bots/${botId}/messages`) && r.request().method() === "POST");
  await page.getByRole("textbox", { name: composer, exact: true }).fill(text);
  await page.getByRole("textbox", { name: composer, exact: true }).press(SEND_KEY);
  const response = await sent;
  expect(response.status()).toBe(202);
  expect(response.request().postDataJSON().threadId).toBe(hostThreadId);
  await engineHolds(text);
  await expect(page.getByRole("button", { name: "Stop this turn", exact: true })).toBeVisible();
  // The host stop: the person points the bot at this computer and switches
  // it off again while the turn runs. Nobody presses Stop.
  await api("PATCH", `/api/bots/${botId}`, { computer: "local" });
  await api("PATCH", `/api/bots/${botId}`, { computer: "off" });
  const busy = async () => (await api("GET", "/api/bots?messages=0")).bots.find((b: any) => b.id === botId).tasks.find((t: any) => t.threadId === hostThreadId).busy;
  await expect.poll(busy, { timeout: 10_000 }).toBe(false);
  const reason = page.getByTestId("stopped-row");
  await expect(reason).toBeVisible();
  await expect(reason).toHaveText("Stopped: this computer was switched off for the bot");
  await expect(reason).toHaveRole("status");
  // the neutral family, not the error card, and no tool chips
  await expect(reason).toHaveClass(/text-ink-secondary/);
  await expect(reason).not.toHaveClass(/text-danger/);
  await expect(page.getByTestId("tool-chip")).toHaveCount(0);
  await expect(page.getByText(text, { exact: true }).first()).toBeVisible();
  await expectNormalStoppedState(page, composer, hostThreadId);
  await page.screenshot({ path: evidencePath(info, "chat-host-stopped") });
  // the bot list's one-line preview reads the same, not the raw notice name
  const sidebar = await openSidebar(page);
  await expect(sidebar.getByText("Stopped: this computer was switched off for the bot", { exact: true })).toBeVisible();
});

test("the Chief's sidebar Stop reaches the running routine from another chat before words", async ({ page }) => {
  await api("GET", "/api/setup");
  const chief = (await api("GET", "/api/bots?messages=0")).bots.find((b: any) => b.chiefOfStaff && b.chiefScope === "workspace");
  const botId = chief.id;
  const modelSelection = (await api("GET", "/api/instances")).instances.find((e: any) => e.instanceId === "verification");
  await api("PATCH", `/api/bots/${botId}`, { computer: "off", browser: false, composio: false,
    modelSelection: { instanceId: "verification", model: modelSelection.models.options[0].id } });
  const { task } = await api("POST", `/api/bots/${botId}/tasks`, { title: "Other chat" });
  const { routine } = await api("POST", "/api/routines", { botId, name: "Report", prompt: "__fixture_hold_authority__ Prepare the report",
    schedule: { type: "once", at: Date.now() - 1000 }, permissionMode: "auto", runNow: true });
  const run = async () => (await api("GET", "/api/routines")).runs.find((r: any) => r.routineId === routine.id);
  await expect.poll(async () => (await run())?.threadId).toBeTruthy();
  const { threadId } = await run();
  await open(page, chief.name);
  await selectThread(page, "Other chat");
  expect(threadId).not.toBe(task.threadId);
  await openSidebarPlace(await openSidebar(page), "routines");
  await openSidebarFromRoutines(page);
  const stop = page.getByRole("button", { name: `Stop ${chief.name}`, exact: true });
  await expect(stop).toBeVisible();
  await page.route(`**/api/bots/${botId}/interrupt`, route => route.fulfill({ status: 409, json: { error: "The engine did not confirm the stop." } }), { times: 1 });
  await stop.click();
  await expect.soft(page.getByText("The engine did not confirm the stop.")).toBeVisible();
  const interrupted = page.waitForResponse(r => r.url().endsWith(`/api/bots/${botId}/interrupt`));
  await stop.click();
  const response = await interrupted;
  expect(response.request().postDataJSON().threadId).toBe(threadId);
  expect(response.request().postDataJSON().queueIds).toEqual([]);
  expect(response.request().postDataJSON().turnStartedAt).toBeGreaterThan(0);
  expect(response.status()).toBe(200);
  await expect.poll(async () => (await run()).status).toBe("cancelled");
  await expect(stop).toHaveCount(0);
});

test("a stale Stop tells the owner that this turn already ended", async ({ page }) => {
  await open(page, BOT);
  await selectThread(page, TASK);
  await api("POST", `/api/bots/${botId}/messages`, { threadId: botThreadId, text: "__fixture_hold_authority__ First reply" });
  const stop = page.getByRole("button", { name: "Stop this turn", exact: true });
  await expect(stop).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(stop).toBeVisible();
  await page.route(`**/api/bots/${botId}/interrupt`, route => route.continue({ postData: JSON.stringify({ ...route.request().postDataJSON(), turnStartedAt: 1 }) }));
  try {
    await stop.click();
    await expect(page.getByText("That turn already ended.")).toBeVisible();
  } finally { await api("POST", `/api/bots/${botId}/interrupt`, { threadId: botThreadId }); }
});

test("room Stop gives immediate progress and then the result", async ({ page }) => {
  await open(page, ROOM);
  await api("POST", `/api/groups/${roomId}/messages`, { threadId: roomThreadId, text: "__fixture_hold_authority__ Room progress" });
  await engineHolds("Room progress");
  const stop = page.getByRole("button", { name: "Stop this turn", exact: true });
  await expect(stop).toBeVisible();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route(`**/api/groups/${roomId}/interrupt`, async route => { await pending; await route.continue(); });
  const result = page.locator("[data-stop-result]");
  try {
    await stop.click();
    await expect.soft(result).toHaveText("Stopping…");
  } finally { release(); }
  await expect(result).toHaveText("Stopped.");
});

test("the sidebar stops the Chief's room from Routines and leaves the idle chat alone", async ({ page }) => {
  await api("GET", "/api/setup");
  const chief = (await api("GET", "/api/bots?messages=0")).bots.find((b: any) => b.chiefOfStaff && b.chiefScope === "workspace");
  const model = (await api("GET", "/api/instances")).instances.find((e: any) => e.instanceId === "verification").models.options[0].id;
  await api("PATCH", `/api/bots/${chief.id}`, { settingsScope: "defaults", computer: "off", browser: false, composio: false, modelSelection: { instanceId: "verification", model } });
  const { group } = await api("POST", "/api/groups", { name: "Team report", memberIds: [chief.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: chief.id } } });
  await open(page, chief.name);
  await openSidebarPlace(await openSidebar(page), "routines");
  await api("POST", `/api/groups/${group.id}/messages`, { text: "__fixture_hold_authority__ Wait for the room" });
  await engineHolds("Wait for the room");
  await openSidebarFromRoutines(page);
  const stop = page.getByRole("button", { name: `Stop ${chief.name}`, exact: true });
  await expect(stop).toBeVisible();
  const response = page.waitForResponse(r => r.url().endsWith("/interrupt"));
  await stop.click();
  const answer = await response;
  expect(answer.url()).toContain(`/api/groups/${group.id}/interrupt`);
  expect(answer.request().postDataJSON()).toMatchObject({ threadId: group.threadId, turnStartedAt: expect.any(Number) });
  expect(answer.status()).toBe(200);
  await expect(stop).toHaveCount(0);
});

test("Muse acknowledgement leaves Stopping visible until the host ends", async ({ page }) => {
  const { bot } = await api("POST", "/api/bots", { name: "Music", modelSelection: { instanceId: "muse", model: "muse-spark-1.3" } });
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
  await open(page, bot.name);
  const log = join(fixture.info.dataDir, "muse.log");
  const saw = (method: string) => existsSync(log) && readFileSync(log, "utf8").includes(`"method":"${method}"`);
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Wait for the next note" });
  await expect.poll(() => saw("turn/start")).toBe(true);
  const response = page.waitForResponse(r => r.url().endsWith(`/api/bots/${bot.id}/interrupt`));
  await page.getByRole("button", { name: "Stop this turn", exact: true }).click();
  await expect.poll(() => saw("turn/interrupt")).toBe(true);
  const status = page.locator("[data-stop-result]");
  // Sample inside Muse's five-second grace period, after its immediate acknowledgement.
  expect(await Promise.race([response.then(() => "answered"), new Promise(resolve => setTimeout(() => resolve("pending"), 1000))])).toBe("pending");
  await expect(status).toHaveText("Stopping…");
  expect((await response).status()).toBe(200);
  await expect(status).toHaveText("Stopped.");
});

test("an unconfirmed direct interrupt reaches the owner", async ({ page }) => {
  await open(page, BOT);
  await selectThread(page, TASK);
  await api("POST", `/api/bots/${botId}/messages`, { threadId: botThreadId, text: "__fixture_hold_authority__ Unconfirmed answer" });
  await engineHolds("Unconfirmed answer");
  await page.route(`**/api/bots/${botId}/interrupt`, route => route.fulfill({ json: { ok: true, unconfirmed: true } }));
  try {
    const response = page.waitForResponse(r => r.url().endsWith(`/api/bots/${botId}/interrupt`));
    await page.getByRole("button", { name: "Stop this turn", exact: true }).click();
    await response;
    const result = page.locator("[data-stop-result]");
    await expect(result).not.toHaveText("Stopping…");
    expect(await result.textContent()).toBe("The engine did not confirm the stop.");
  } finally { await api("POST", `/api/bots/${botId}/interrupt`, { threadId: botThreadId }); }
});
