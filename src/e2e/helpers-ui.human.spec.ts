// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Rendered proof of the helpers (sub agents) display. The fake Claude CLI plays
// its scripted background run (__fixture_background__ with
// FAKE_CLAUDE_BG_STAGGER_DIR): the real frames for three helpers that finish at
// different times, on the real server, through the real UI. Checked at phone
// and desktop width, in a bot chat and in a room: the quiet live line, the
// expanded rows, the turn's folded steps line, the same summary after a
// reload (stored with the turn), no horizontal scroll, a visible focus ring.
//
// Headless only. Own data folder, own port; MURAGE_E2E_SHOTS names where the
// pictures go.
import { test, expect, type Page } from "./page-error-guard";
import { createServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "./scoped-tailwind";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { openSidebar, SEND_KEY } from "./fixtures.ts";
import { laneDataDir } from "./lane-data-dir.ts";

interface VerificationServer { info: { url: string; dataDir: string }; close(): Promise<void> }
type LaunchVerificationServer = (environment: NodeJS.ProcessEnv, signal?: AbortSignal, options?: {
  instrumentationSource?: string; env?: Record<string, string>;
}) => Promise<VerificationServer>;

let fixture: VerificationServer, vite: ViteDevServer, origin: string, gateDir: string;
const SHOTS = process.env.MURAGE_E2E_SHOTS ?? "";
const WIDTHS = [390, 1440] as const;
const doorToken = randomBytes(32).toString("hex");

test.beforeAll(async () => {
  const { launchVerificationServer } = await import(new URL("../../scripts/control-murage.ts", import.meta.url).href) as
    { launchVerificationServer: LaunchVerificationServer };
  gateDir = join(laneDataDir("helpers-ui gates"), "helpers-gates");
  mkdirSync(gateDir, { recursive: true });
  const names = [...WIDTHS.flatMap((w) => [`Scout ${w}`, `Roomie ${w}`]), "Stop Scout", "Private Scout"];
  fixture = await launchVerificationServer(process.env, undefined, {
    env: { FAKE_CLAUDE_BG_STAGGER_DIR: gateDir, MURAGE_COMPANION_TOKEN: doorToken },
    instrumentationSource: `
      const {Store}=await import(${JSON.stringify(new URL("../../server/store.ts", import.meta.url).href)});
      const store=new Store(()=>({instanceId:'verification',model:'sonnet'}));
      for(const name of ${JSON.stringify(names)}){
        const bot=store.createBot({name},{seedMessages:false});
        if(name.startsWith('Roomie')) store.createGroup('Room '+name.split(' ')[1],[bot.id],false,undefined,{completed:true});
      }
    ` });
  const root = fileURLToPath(new URL("../../", import.meta.url));
  vite = await createServer({ configFile: false, root, envFile: false, cacheDir: join(fixture.info.dataDir, "helpers-ui-vite-cache"),
    resolve: { alias: { "@": join(root, "src") } }, plugins: [react(), tailwindcss()],
    server: { host: "127.0.0.1", watch: null, hmr: false, proxy: { "/api": { target: fixture.info.url } } } });
  await vite.listen(0);
  const address = vite.httpServer!.address();
  if (!address || typeof address === "string") throw Error("helpers-ui fixture did not bind");
  origin = `http://127.0.0.1:${address.port}`;
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
});
test.afterAll(async () => { try { await vite?.close(); } finally { await fixture?.close(); } });

const shot = async (page: Page, name: string) => { if (SHOTS) await page.screenshot({ path: join(SHOTS, `${name}.png`) }); };
const noSideScroll = async (page: Page, where: string) => {
  const { scroll, inner } = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
  expect(scroll, `${where}: no horizontal scroll`).toBeLessThanOrEqual(inner);
};
const release = (n: number) => writeFileSync(join(gateDir, `finish-${n}`), "");

async function open(page: Page, width: number, entry: string) {
  await page.setViewportSize({ width, height: width < 600 ? 844 : 900 });
  await page.route("**/api/whats-new?*", (route) => route.fulfill({ json: { show: false } }));
  await page.addInitScript(() => { localStorage.setItem("murage-email-gate", "skipped"); localStorage.setItem("murage-flux-invite-dismissed", "1"); localStorage.setItem("murage-setup-seen", "1"); localStorage.setItem("help.seen.chat.level-chip", "1"); });
  await page.goto(origin);
  await openEntry(page, entry);
}

/** Open a chat or room from the rail and wait until it is there, the way a person waits to see it (the room view loads on first open, 1.0.17). */
async function openEntry(page: Page, entry: string) {
  const sidebar = await openSidebar(page);
  await sidebar.getByText(entry, { exact: true }).first().click();
  if (entry.startsWith("Room ")) await expect(page.getByRole("main").getByRole("button", { name: `More actions for ${entry}`, exact: true })).toBeVisible();
}

/** Tab until the control has focus, then say whether a ring is drawn on it. */
/** The turn's own line in the chat, once it is done: what it did, and that it opens (StepsLine). "Worked for" until 1.0.27. */
const HELPED = /: Asked helpers 3 times\b.*\. (Show|Hide) steps\.$/;

async function focusRing(page: Page, name: RegExp | string) {
  const control = page.getByRole("button", { name }).first();
  await control.focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab"); // keyboard focus, so :focus-visible applies
  await expect(control).toBeFocused();
  const ring = await control.evaluate((el) => { const s = getComputedStyle(el); return { shadow: s.boxShadow, outline: s.outlineStyle }; });
  expect(ring.shadow !== "none" || ring.outline !== "none", `focus ring on ${String(name)}: ${JSON.stringify(ring)}`).toBe(true);
}

for (const width of WIDTHS) {
  for (const kind of ["bot", "room"] as const) {
    test(`${kind}: three helpers finishing at different times, ${width}px`, async ({ page }) => {
      const entry = kind === "bot" ? `Scout ${width}` : `Room ${width}`;
      const tag = `${kind}-${width}`;
      await open(page, width, entry);
      const composer = page.getByRole("textbox").last();
      await composer.fill("go __fixture_background__");
      await page.keyboard.press(SEND_KEY);

      // live: one quiet line, closed
      const line = page.getByTestId("helpers-line");
      await expect(line).toContainText("3 helpers working");
      await expect(line.getByRole("button")).toHaveAttribute("aria-expanded", "false");
      await noSideScroll(page, "live line");
      await shot(page, `${tag}-1-live-line`);

      // expanded: a row per helper with its own label and tool count
      await focusRing(page, /helpers working/);
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("helper-row")).toHaveCount(3);
      await expect(page.getByTestId("helper-rows")).toContainText("Check the billing logs");
      await noSideScroll(page, "expanded rows");
      await shot(page, `${tag}-2-expanded-rows-3-working`);

      // finish one at a time
      release(1);
      await expect(line).toContainText("2 helpers working");
      if (kind === "room" && width === 1440) {
        await page.reload();
        await openEntry(page, entry);
        await expect(line).toContainText("2 helpers working");
        await line.getByRole("button").click();
        await expect(page.getByTestId("helper-row")).toHaveCount(3);
        await expect(page.getByTestId("helper-row").and(page.locator('[data-status="done"]'))).toHaveCount(1);
        const scopedRoster = await page.request.get(`${fixture.info.url}/api/bots?view=sidebar`, { headers: { "x-murage-door-token": doorToken } });
        expect(scopedRoster.ok()).toBe(true);
        const room = (await scopedRoster.json()).groups.find((group: { name: string }) => group.name === entry);
        expect(room?.tasks.length).toBeGreaterThan(0);
        expect(room.tasks.some((task: { subtasks?: unknown }) => task.subtasks !== undefined)).toBe(false);
      }
      await page.waitForTimeout(1200);
      release(2);
      await expect(line).toContainText("1 helper working");
      await page.waitForTimeout(1200);
      await shot(page, `${tag}-3-expanded-rows-mixed`);
      release(3);

      // settled: folds into the turn's steps line
      const worked = page.getByRole("button", { name: HELPED }).first();
      await expect(worked).toBeVisible();
      await expect(page.getByTestId("helpers-line")).toHaveCount(0);
      await noSideScroll(page, "folded");
      await shot(page, `${tag}-4-folded-steps-line`);
      await focusRing(page, HELPED);
      await shot(page, `${tag}-5-folded-focus-ring`);
      await page.keyboard.press("Enter");
      await expect(page.getByTestId("helper-row")).toHaveCount(3);
      await expect(page.getByTestId("helper-rows")).toContainText("Compare the pricing pages");
      await noSideScroll(page, "settled rows");
      await shot(page, `${tag}-6-settled-expanded`);

      // reload: the same summary comes back from the server, with no live state
      await page.reload();
      await openEntry(page, entry);
      const again = page.getByRole("button", { name: HELPED }).first();
      await expect(again).toBeVisible();
      await again.click();
      await expect(page.getByTestId("helper-row")).toHaveCount(3);
      await expect(page.getByTestId("helper-rows")).toContainText("Check the billing logs");
      await expect(page.getByTestId("helper-rows")).toContainText("6 tools");
      await noSideScroll(page, "after reload");
      await shot(page, `${tag}-7-after-reload`);
    });
  }
}

test("owner Stop preserves the stopped status of all three running helpers", async ({ page }) => {
  await open(page, 1440, "Stop Scout");
  await page.getByRole("textbox").last().fill("go __fixture_background__");
  await page.keyboard.press(SEND_KEY);
  await page.getByTestId("helpers-line").getByRole("button").click();
  await expect(page.getByTestId("helper-rows")).toContainText("Compare the pricing pages");
  await page.getByRole("button", { name: "Stop this turn", exact: true }).click();
  const worked = page.getByRole("button", { name: HELPED }).first();
  await worked.click();
  await expect(page.getByTestId("helper-row")).toHaveCount(3);
  await expect(page.getByTestId("helper-row").and(page.locator('[data-status="stopped"]'))).toHaveCount(3);

  await page.reload();
  await openEntry(page, "Stop Scout");
  await page.getByRole("button", { name: HELPED }).first().click();
  await expect(page.getByTestId("helper-row")).toHaveCount(3);
  await expect(page.getByTestId("helper-row").and(page.locator('[data-status="stopped"]'))).toHaveCount(3);
});

import { openSse } from "../../server/testing/sse";

test("script access keeps every owner helper label private", async ({ page }) => {
  const desktop = await page.request.get(`${fixture.info.url}/api/desktop-secret`);
  expect(desktop.ok()).toBe(true);
  const headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await desktop.json()).secret };
  const path = `${fixture.info.url}/api/bots?view=sidebar`;
  const roster = async (proof: Record<string, string>, url = path) => {
    const response = await page.request.get(url, { headers: proof });
    expect(response.ok()).toBe(true);
    return (await response.json()).bots.find((bot: { name: string }) => bot.name === "Private Scout");
  };
  const bot = await roster(headers);
  const made = await page.request.post(`${fixture.info.url}/api/mcp-grants`, { headers, data: { botId: bot.id } });
  expect(made.status()).toBe(201);
  const grant = { authorization: `Bearer ${(await made.json()).token}` };
  const live = (snapshot: { tasks: { threadId: string; subtasks?: { label: string }[] }[] }) =>
    snapshot.tasks.find(task => task.threadId === bot.threadId)?.subtasks;
  const events = `${fixture.info.url}/api/events`;
  const scopedHeaders = { "x-murage-door-token": doorToken };
  const scopedStream = await openSse(events, scopedHeaders);
  const hello = await scopedStream.until(frame => frame.kind === "hello");
  const isLiveHelper = (frame: any) => frame.kind === "runtime" && frame.event.type === "turn.subtask" && frame.event.threadId === bot.threadId;
  const sent = await page.request.post(`${fixture.info.url}/api/bots/${bot.id}/messages`, {
    headers, data: { threadId: bot.threadId, text: "go __fixture_background__" },
  });
  expect(sent.ok()).toBe(true);
  try {
    await expect.poll(async () => live(await roster(headers))?.length ?? 0).toBeGreaterThan(0);
    for (const url of [path, `${fixture.info.url}/api/bots?messages=0`, `${fixture.info.url}/api/bots`]) {
      const scoped = await roster(grant, url);
      expect(scoped.id).toBe(bot.id);
      expect.soft(live(scoped)).toBeUndefined();
    }
    [1, 2, 3].forEach(release);
    const transcript = `${fixture.info.url}/api/threads/${bot.threadId}/messages?limit=20`;
    const saved = async (proof: Record<string, string>) => {
      const response = await page.request.get(transcript, { headers: proof });
      expect(response.ok()).toBe(true);
      return (await response.json()).messages.find((row: { turnTerminal?: boolean }) => row.turnTerminal);
    };
    await expect.poll(async () => Boolean(await saved(headers))).toBe(true);
    const marker = "Private Scout checked";
    const renamed = await page.request.patch(`${fixture.info.url}/api/bots/${bot.id}`, { headers, data: { name: marker } });
    expect(renamed.ok()).toBe(true);
    const checked = (frame: any) => frame.kind === "bot" && frame.bot?.id === bot.id && frame.bot.name === marker;
    await scopedStream.until(checked);
    expect.soft(scopedStream.frames.some(isLiveHelper)).toBe(false);
    const replay = await openSse(events, { ...scopedHeaders, "last-event-id": hello.cursor });
    try {
      expect((await replay.until(frame => frame.kind === "hello")).resumed).toBe(true);
      await replay.until(checked);
      expect.soft(replay.frames.some(isLiveHelper)).toBe(false);
    } finally { replay.close(); }
    expect.soft((await saved(grant))?.turnHelpers).toBeUndefined();
    expect((await saved(headers))?.turnHelpers?.map((row: { label: string }) => row.label)).toEqual([
      "Check the billing logs", "Read the onboarding docs", "Compare the pricing pages",
    ]);
  } finally { scopedStream.close(); [1, 2, 3].forEach(release); }
});
