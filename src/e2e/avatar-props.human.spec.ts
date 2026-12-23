// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H63 avatar props, W1 the way the owner does it (design 6.11): open the bot's
// profile from the chat header, pick Glasses in the avatar editor, and the
// mascot wears them in the sidebar row, the chat header and the team faces of a
// channel Pip is in, from the server's record (still there after a reload);
// None takes them off again. Runs the real
// app against a verification server with its own data dir (never ~/.murage).
// Run: MURAGE_E2E_DATA_DIR=<scratch dir> npx playwright test -c src/e2e/avatar-props.config.ts
import { test, expect, type Page } from "./page-error-guard";
import { createServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "./scoped-tailwind";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { expectChatHeader, openBotProfile } from "./chat-controls";
import { openSidebar } from "./fixtures.ts";

interface Fixture { info: { url: string; dataDir: string }; close(): Promise<void> }
type Launcher = (environment: NodeJS.ProcessEnv, signal?: AbortSignal, options?: { instrumentationSource?: string }) => Promise<Fixture>;
let fixture: Fixture, vite: ViteDevServer, origin: string, owner: Record<string, string>;

const bot = (id: string, name: string) => ({
  id, threadId: `${id}-thread`, name, title: "", description: "", color: "green", notifications: false, unread: false, createdAt: 1,
  modelSelection: { instanceId: "verification", model: "sonnet" }, resumeCursors: {},
  tasks: [{ threadId: `${id}-thread`, title: "Work", createdAt: 1, resumeCursors: {} }],
  composio: false, computer: "off", browser: false,
});
const bots = [bot("pip", "Pip"), bot("wren", "Wren")];
const groups = [{ id: "garden", threadId: "garden-thread", name: "Garden", memberIds: ["pip", "wren"], defaultResponder: { kind: "member", botId: "pip" },
  bulletin: "", unread: false, createdAt: 1, tasks: [{ threadId: "garden-thread", title: "Room", createdAt: 1 }], setupCompletedAt: 1, setupSkippedAt: null }];

test.beforeAll(async () => {
  const { launchVerificationServer } = await import(new URL("../../scripts/control-murage.ts", import.meta.url).href) as { launchVerificationServer: Launcher };
  fixture = await launchVerificationServer(process.env, undefined, {
    instrumentationSource: `import {writeFileSync} from 'node:fs';import {join} from 'node:path';writeFileSync(join(process.env.MURAGE_DATA_DIR,'bots.json'),${JSON.stringify(JSON.stringify(bots))});writeFileSync(join(process.env.MURAGE_DATA_DIR,'groups.json'),${JSON.stringify(JSON.stringify(groups))});`,
  });
  try {
    const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
    owner = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    const root = fileURLToPath(new URL("../../", import.meta.url));
    vite = await createServer({ configFile: false, root, envFile: false, cacheDir: join(fixture.info.dataDir, "avatar-props-vite-cache"), resolve: { alias: { "@": join(root, "src") } },
      server: { host: "127.0.0.1", watch: null, hmr: false, proxy: { "/api": { target: fixture.info.url, ws: true } } }, plugins: [react(), tailwindcss()] });
    await vite.listen(0);
    const address = vite.httpServer!.address();
    if (!address || typeof address === "string") throw Error("Avatar props fixture did not bind");
    origin = `http://127.0.0.1:${address.port}`;
  } catch (error) { await vite?.close(); await fixture.close(); throw error; }
});
test.afterAll(async () => { try { await vite?.close(); } finally { await fixture?.close(); } });

const storedProp = async (id: string) =>
  ((await (await fetch(fixture.info.url + "/api/bots?messages=0", { headers: owner })).json()) as { bots: Array<{ id: string; mascotProp?: string | null }> })
    .bots.find((candidate) => candidate.id === id)?.mascotProp ?? null;

async function openPip(page: Page) {
  await page.setViewportSize({ width: 1440, height: 900 });
  // The What's new page would open over everything on a fresh install.
  await page.route("**/api/whats-new?*", (route) => route.fulfill({ json: { show: false } }));
  await page.addInitScript(() => {
    localStorage.setItem("murage-email-gate", "skipped");
    localStorage.setItem("murage-flux-invite-dismissed", "1");
    localStorage.setItem("help.seen.chat.level-chip", "1");
  });
  await page.goto(origin);
  const sidebar = await openSidebar(page);
  await sidebar.locator('[data-sidebar-bot-row="pip"]').click();
  await expectChatHeader(page, "Pip");
}

// The prop layer EmberAvatar draws (g[data-mascot-prop]) inside each surface's own avatar.
const sidebarProp = (page: Page) => page.locator('[data-sidebar-bot-row="pip"] [data-mascot-prop]');
const headerProp = (page: Page) => page.locator("[data-chat-header] [data-mascot-prop]");
// The team faces of the Garden channel: the member row in its header, and the faces an empty channel shows.
const teamFaces = (page: Page) => page.getByRole("button", { name: /^Manage members: 2 bots/ });
const emptyRoomProps = (page: Page) => page.getByRole("log", { name: "Channel Garden", exact: true }).locator("[data-mascot-prop]");
async function openGarden(page: Page) {
  const sidebar = await openSidebar(page);
  await sidebar.locator('button[title="Garden"]').click();
  await expect(page.getByRole("log", { name: "Channel Garden", exact: true })).toBeVisible();
  await expect(teamFaces(page).locator('span[title="Pip"]')).toBeVisible();
}

async function pickInEditor(page: Page, button: string) {
  await openBotProfile(page, "Pip");
  const dialog = page.getByRole("dialog", { name: "Bot settings: Pip", exact: true });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("navigation", { name: "Bot settings sections" }).getByRole("button", { name: "Identity & instructions", exact: true }).click();
  const props = dialog.getByRole("group", { name: "Mascot prop", exact: true });
  await expect(props).toBeVisible();
  await props.getByRole("button", { name: button, exact: true }).click();
  await expect(props.getByRole("button", { name: button, exact: true })).toHaveAttribute("aria-pressed", "true");
  await dialog.getByRole("button", { name: "Close bot settings", exact: true }).click();
  await expect(dialog).toHaveCount(0);
}

test("W1 pick Glasses in the avatar editor: saved on the bot, worn in the sidebar, the chat header and the team faces, None takes it off", async ({ page }, testInfo) => {
  await openPip(page);
  await expect(page.locator("[data-mascot-prop]")).toHaveCount(0);

  await pickInEditor(page, "Wear the Glasses");
  await expect.poll(() => storedProp("pip")).toBe("glasses");
  await expect(sidebarProp(page)).toHaveAttribute("data-mascot-prop", "glasses");
  await expect(headerProp(page)).toHaveAttribute("data-mascot-prop", "glasses");
  // Only Pip wears it.
  await expect(page.locator('[data-sidebar-bot-row="wren"] [data-mascot-prop]')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("avatar-props-glasses-1440.png") });

  // From the server's record, not the page's memory.
  await page.reload();
  await openSidebar(page);
  await page.locator('[data-sidebar-bot-row="pip"]').click();
  await expectChatHeader(page, "Pip");
  await expect(sidebarProp(page)).toHaveAttribute("data-mascot-prop", "glasses");
  await expect(headerProp(page)).toHaveAttribute("data-mascot-prop", "glasses");
  // The team faces of a channel Pip is in.
  await openGarden(page);
  await expect(teamFaces(page).locator('span[title="Pip"] [data-mascot-prop]')).toHaveAttribute("data-mascot-prop", "glasses");
  await expect(emptyRoomProps(page)).toHaveAttribute("data-mascot-prop", "glasses");
  await expect(teamFaces(page).locator('span[title="Wren"] [data-mascot-prop]')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("avatar-props-team-faces-1440.png") });
  await (await openSidebar(page)).locator('[data-sidebar-bot-row="pip"]').click();
  await expectChatHeader(page, "Pip");

  await pickInEditor(page, "No prop");
  await expect.poll(() => storedProp("pip")).toBeNull();
  await expect(sidebarProp(page)).toHaveCount(0);
  await expect(headerProp(page)).toHaveCount(0);
  await page.reload();
  await openSidebar(page);
  await page.locator('[data-sidebar-bot-row="pip"]').click();
  await expectChatHeader(page, "Pip");
  await expect(sidebarProp(page)).toHaveCount(0);
  await expect(headerProp(page)).toHaveCount(0);
  await openGarden(page);
  await expect(teamFaces(page).locator("[data-mascot-prop]")).toHaveCount(0);
  await expect(emptyRoomProps(page)).toHaveCount(0);
});
