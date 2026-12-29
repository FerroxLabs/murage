import { test, expect } from "./page-error-guard";
import { createServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "./scoped-tailwind";
import { enableAgentsMailbox, heldAgents } from "./held-agents.ts";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openSidebar } from "./fixtures.ts";
import type { Artifact } from "../../shared/artifacts.ts";
import { openSidebarPlace, sidebarPlace } from "./sidebar-nav";
import { withTurnSecrets } from "../../server/testing/fixture-dump.ts";

interface Fixture { info: { url: string; dataDir: string; logPath: string }; fixtureDumpPath: string; restart(): Promise<void>; close(): Promise<void> }
type Launcher = (environment: NodeJS.ProcessEnv, signal?: AbortSignal, options?: { instrumentationSource?: string }) => Promise<Fixture>;
let fixture: Fixture, vite: ViteDevServer, origin: string, headers: Record<string, string>;
let bot: { id: string; threadId: string }, artifact: Artifact, workspace: string;
const html = "<!doctype html><style>body{font:18px system-ui;padding:24px;color:#173047}</style><h1>Registered task report</h1><p>FILES_INTEGRATED_RESULT: three verified findings.</p>";
test.describe.configure({ mode: "serial" });
async function request(path: string, method = "GET", body?: unknown) {
  return fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
}
async function api(path: string, method = "GET", body?: unknown) {
  const response = await request(path, method, body); expect(response.ok, `${method} ${path}: ${response.status}`).toBe(true); return await response.json() as any;
}
async function ownerProof() { const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string }; headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret }; }
test.beforeAll(async () => {
  const { launchVerificationServer } = await import(new URL("../../scripts/control-murage.ts", import.meta.url).href) as { launchVerificationServer: Launcher };
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: enableAgentsMailbox() });
  try {
    await ownerProof();
    await api("/api/config", "PATCH", { features: { fileDisplay: "full" } });
    await api("/api/bots", "POST", { name: "Unrelated Files fixture bot" });
    bot = (await api("/api/bots", "POST", { name: "Files proof bot", modelSelection: { instanceId: "verification", model: "sonnet" } })).bot;
    await api(`/api/bots/${bot.id}/messages`, "POST", { text: "__fixture_hold_authority__" });
    let pid = 0, botId: string | undefined;
    await expect.poll(() => {
      try {
        const turn = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")));
        const env = turn.mcpConfig.mcpServers.agents.env;
        pid = turn.pid;
        botId = env.MURAGE_BOT_ID;
        return Boolean(env.MURAGE_COMMS_TOKEN);
      } catch { return false; }
    }, { timeout: 15_000 }).toBe(true);
    expect(botId).toBe(bot.id);
    const call = heldAgents(fixture.info.dataDir, pid, 15_000);
    // Ask the server which folder this conversation actually resolved to
    // rather than assuming one: a task can own a folder of its own, and a
    // wrong guess here fails as "not found inside this task's workspace".
    workspace = (await api(`/api/artifacts/workspace?botId=${bot.id}&threadId=${bot.threadId}`)).path as string;
    mkdirSync(join(workspace, "reports"), { recursive: true });
    writeFileSync(join(workspace, "reports", "task.html"), html);
    const register = () => call("register_artifact", { relative_path: "reports/task.html", name: "Registered task report" });
    const saved = await register();
    expect(saved.isError, JSON.stringify(saved)).not.toBe(true);
    artifact = JSON.parse(saved.content[0].text).artifact;
    expect(artifact.sha256).toBe(createHash("sha256").update(html).digest("hex"));
    const repeated = await register();
    expect(JSON.parse(repeated.content[0].text).artifact.id).toBe(artifact.id);
    await api(`/api/bots/${bot.id}/interrupt`, "POST");
    await expect.poll(async () => Boolean((await api("/api/bots?messages=0")).bots.find((item: { id: string }) => item.id === bot.id).busy)).toBe(false);
    const state = (await api("/api/bots")).bots.find((item: { id: string }) => item.id === bot.id);
    expect(state.messages.filter((message: { artifactIds?: string[] }) => message.artifactIds?.includes(artifact.id))).toHaveLength(1);
    const inbox = await api("/api/inbox?view=results");
    expect(inbox.items.filter((item: { link: { artifactId?: string } }) => item.link.artifactId === artifact.id)).toHaveLength(1);
    expect((await fetch(`${fixture.info.url}/api/artifacts/${artifact.id}/download`)).status).toBe(404);
    expect((await fetch(`${fixture.info.url}/api/artifacts/${artifact.id}/native`)).status).toBe(404);
    const root = fileURLToPath(new URL("../../", import.meta.url));
    vite = await createServer({ configFile: false, root, envFile: false, cacheDir: join(fixture.info.dataDir, "files-vite-cache"), resolve: { alias: { "@": join(root, "src") } }, plugins: [react(), tailwindcss()], server: { host: "127.0.0.1", watch: null, hmr: false, proxy: { "/api": { target: fixture.info.url } } } });
    await vite.listen(0); const address = vite.httpServer!.address(); if (!address || typeof address === "string") throw Error("Files integration fixture did not bind"); origin = `http://127.0.0.1:${address.port}`;
  } catch (error) { await vite?.close(); await fixture.close(); throw error; }
});
test.afterAll(async () => { try { await vite?.close(); } finally { await fixture?.close(); } });

test("registered MCP task output appears once in Chat, Inbox and Files with a byte-exact download", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => { localStorage.setItem("murage-email-gate", "skipped"); localStorage.setItem("murage-flux-invite-dismissed", "1"); localStorage.setItem("murage-skin", "light"); localStorage.setItem("help.seen.chat.level-chip", "1"); });
  await page.goto(origin);
  // The row's name is its own hit target (sidebar hit areas), so a person
  // clicks the name, which selects the row. Was:
  //   await sidebar.getByRole("button", { name: /^Files proof bot/ }).first().click();
  const sidebar = await openSidebar(page); await sidebar.getByText("Files proof bot", { exact: true }).first().click();
  const card = page.locator(`[data-artifact-id="${artifact.id}"]`); await expect(card).toHaveCount(1); await expect(card).toBeVisible();
  // INLINE1: the report is rendered inside the chat card itself, in the same
  // protected frame Files uses; the card offers no Preview that leaves the chat.
  await expect(card.frameLocator('iframe[title="Preview Registered task report"]').getByText("FILES_INTEGRATED_RESULT: three verified findings.", { exact: true })).toBeVisible();
  await expect(card.getByRole("button", { name: "Preview", exact: true })).toHaveCount(0);
  // With a bot open, the bar's Files button opens the workspace pane beside the
  // chat (40d9027d) and its saved copies are one click further, in the same pane.
  await page.locator("[data-chat-header-tools]").getByRole("button", { name: /^Open (files|this (bot|task)'s files)/ }).click();
  const dialog = page.getByRole("region", { name: "Files", exact: true }).and(page.getByTestId("workspace-pane"));
  await expect(dialog).toHaveCount(1); await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "All bots’ saved files", exact: true }).click();
  // The Files section's own preview is unchanged.
  await dialog.locator(`[data-artifact-id="${artifact.id}"]`).getByRole("button", { name: "Preview", exact: true }).click();
  await expect(dialog.frameLocator('iframe[title="Preview Registered task report"]').getByText("FILES_INTEGRATED_RESULT: three verified findings.", { exact: true })).toBeVisible();
  // R3-T2: the same report is reachable a second way — as the live workspace
  // file it still is, through the real server's own workspace resolver, and
  // labelled so it can never be mistaken for the saved copy beside it.
  const workspaceHalf = dialog.locator('[data-testid="files-workspace"]');
  await expect(dialog.locator('[data-testid="files-effective-root"]')).toContainText("Browsing Files proof bot");
  await workspaceHalf.getByRole("button", { name: "Open folder reports", exact: true }).click();
  const workspaceRow = workspaceHalf.locator('[data-workspace-path="reports/task.html"]');
  await expect(workspaceRow).toContainText("Workspace file ·");
  await expect(workspaceRow).not.toContainText("Saved copy");
  await page.screenshot({ path: testInfo.outputPath("files-focused-desktop-light.png"), fullPage: true });
  const download = page.waitForEvent("download"); await page.getByRole("button", { name: "Download saved copy", exact: true }).click();
  expect(createHash("sha256").update(readFileSync((await (await download).path())!)).digest("hex")).toBe(artifact.sha256);
  await dialog.getByTestId("workspace-pane-close").click();
  await expect(sidebarPlace(sidebar, "files")).toBeVisible();
  await sidebar.locator("[data-sidebar-needs-you]").click();
  // The tabs appear before history. Wait for both so a duplicate action cannot escape the strict click.
  await expect(page.getByRole("heading", { name: "Look back", exact: true })).toBeVisible();
  const results = page.getByRole("button", { name: "Results", exact: true });
  await expect(results).toBeVisible();
  await expect(page.getByRole("button", { name: /^Saved file.*Files proof bot/ })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("files-inbox-desktop-light.png") });
  await results.click();
  await expect(results).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Open file", exact: true }).click();
  await expect(dialog.frameLocator('iframe[title="Preview Registered task report"]').getByRole("heading", { name: "Registered task report", exact: true })).toBeVisible();
});

test("saved copy survives a real fixture restart and task deletion; narrow Files remains scoped", async ({ page }, testInfo) => {
  const inbox = await api("/api/inbox?view=results"), item = inbox.items.find((item: { link: { artifactId?: string } }) => item.link.artifactId === artifact.id);
  await api("/api/inbox/state", "POST", { id: item.id, version: item.version, read: true });
  writeFileSync(join(workspace, "reports", "task.html"), "changed original after saved report");
  await fixture.restart();
  await expect.poll(async () => { try { return (await fetch(fixture.info.url + "/api/health", { signal: AbortSignal.timeout(1000) })).status; } catch { return 0; } }, { timeout: 20_000 }).toBe(200);
  await ownerProof();
  expect((await api(`/api/artifacts/${artifact.id}`)).artifact.sourceState).toBe("changed");
  const bytes = Buffer.from(await (await request(`/api/artifacts/${artifact.id}/download`)).arrayBuffer()); expect(createHash("sha256").update(bytes).digest("hex")).toBe(artifact.sha256);
  expect((await api("/api/inbox?view=results")).items.find((entry: { id: string }) => entry.id === item.id).read).toBe(true);
  await page.setViewportSize({ width: 390, height: 900 });
  await page.addInitScript(() => { localStorage.setItem("murage-email-gate", "skipped"); localStorage.setItem("murage-flux-invite-dismissed", "1"); localStorage.setItem("murage-skin", "dark"); localStorage.setItem("help.seen.chat.level-chip", "1"); });
  await page.goto(origin); const sidebar = await openSidebar(page); await openSidebarPlace(sidebar, "files");
  // Files opens in the workspace pane beside a selected bot, and as its own
  // dialog when nothing is selected (Sidebar.tsx murage:open-files), as here
  // on a fresh narrow load. Either is the same scoped Files surface.
  const dialog = page.getByRole("region", { name: "Files", exact: true }).and(page.getByTestId("workspace-pane")).or(page.getByRole("dialog", { name: "Files", exact: true }));
  await expect(dialog).toHaveCount(1); await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Preview", exact: true }).click();
  await expect(dialog.frameLocator('iframe[title="Preview Registered task report"]').getByRole("heading", { name: "Registered task report", exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Open in app", exact: true })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("files-focused-narrow-dark.png"), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  // Deleting the conversation takes its saved files with it (c3bdbfc1: delete
  // means gone, and the delete dialog counts them first); it no longer leaves
  // a saved copy behind with no source.
  expect((await api(`/api/deletion-preview?botId=${bot.id}&threadId=${artifact.threadId}`)).savedFiles).toBe(1);
  await api(`/api/bots/${bot.id}/tasks`, "POST", { title: "New task after report" }); await api(`/api/bots/${bot.id}/tasks/${artifact.threadId}`, "DELETE");
  expect((await request(`/api/artifacts/${artifact.id}`)).status).toBe(404);
  await api(`/api/bots/${bot.id}`, "DELETE");
});
