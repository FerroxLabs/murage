import { test, expect, type Page } from "./page-error-guard";
import { createServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "./scoped-tailwind";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Artifact } from "../../shared/artifacts.ts";
import { openSidebar, SEND_KEY } from "./fixtures.ts";
import { enableAgentsMailbox, heldAgents } from "./held-agents.ts";
// The driver keeps a turn's tokens out of the mcp config and hands them over
// in a per-turn credential file; this puts them back into the agents server's
// env, as the proxy resolves them for this turn.
import { withTurnSecrets } from "../../server/testing/fixture-dump.ts";
import { fixtureOwnerShellSource } from "../../server/testing/owner-shell-fixture.ts";

interface VerificationServer {
  info: { url: string; pid: number; dataDir: string; logPath: string };
  fixtureDumpPath: string;
  restart(): Promise<void>;
  close(): Promise<void>;
}

let fixture: VerificationServer, vite: ViteDevServer, origin: string, headers: Record<string, string> = {};
let botId: string, first: string, second: string, modelId: string, modelLabel: string;
const html = "<!doctype html><h1>Joined report</h1><p>JOINED_REPORT_BYTES_0150</p>";
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
async function api(path: string, method = "GET", body?: unknown, status = 200) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  expect(response.status, `${method} ${path}`).toBe(status);
  return await response.json() as any;
}
async function proof() {
  const value = await api("/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": value.secret };
}
const state = async () => (await api("/api/bots?messages=0")).bots.find((bot: any) => bot.id === botId);
test.beforeAll(async () => {
  const { launchVerificationServer } = await import(new URL("../../scripts/control-murage.ts", import.meta.url).href);
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: enableAgentsMailbox(fixtureOwnerShellSource) });
  try {
    await proof();
    const models = (await api("/api/instances")).instances.find((item: any) => item.instanceId === "verification").models.options;
    modelId = models[0].id; modelLabel = models[0].label;
    botId = (await api("/api/bots", "POST", { name: "Joined proof bot", modelSelection: { instanceId: "verification", model: modelId } }, 201)).bot.id;
    await api(`/api/bots/${botId}`, "PATCH", { computer: "off", browser: false, composio: false });
    first = (await api(`/api/bots/${botId}/tasks`, "POST", { title: "Report A" }, 201)).task.threadId;
    second = (await api(`/api/bots/${botId}/tasks`, "POST", { title: "Sibling B" }, 201)).task.threadId;
    for (const id of [first, second]) expect((await api(`/api/threads/${id}/messages?limit=10`)).messages).toEqual([]);
    const root = fileURLToPath(new URL("../../", import.meta.url));
    vite = await createServer({ configFile: false, root, envFile: false, cacheDir: join(fixture.info.dataDir, "joined-vite"), resolve: { alias: { "@": join(root, "src") } }, plugins: [react(), tailwindcss()], server: { host: "127.0.0.1", port: 0, watch: null, hmr: false, proxy: { "/api": { target: fixture.info.url } } } });
    await vite.listen(); const address = vite.httpServer!.address(); if (!address || typeof address === "string") throw Error("No joined UI port"); origin = `http://127.0.0.1:${address.port}`;
  } catch (error) { await vite?.close(); await fixture.close(); throw error; }
});
test.afterAll(async () => { try { await vite?.close(); } finally { await fixture?.close(); } });
async function choose(page: Page, title: string, id: string) {
  await page.getByRole("button", { name: "Chat list", exact: true }).click();
  await page.getByRole("button", { name: new RegExp(`^${title}`) }).click();
  await expect.poll(async () => (await state()).threadId).toBe(id);
}
test("selected report survives Inbox historical navigation, download and same-profile restart", async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.addInitScript(() => { localStorage.setItem("murage-email-gate", "skipped"); localStorage.setItem("murage-flux-invite-dismissed", "1"); localStorage.setItem("murage-skin", "light"); localStorage.setItem("help.seen.chat.level-chip", "1"); });
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  // The row's name is its own hit target (sidebar hit areas), so a person
  // clicks the name, which selects the row. Was:
  //   await (await openSidebar(page)).getByRole("button", { name: /^Joined proof bot/ }).first().click();
  await (await openSidebar(page)).getByText("Joined proof bot", { exact: true }).first().click();
  await choose(page, "Report A", first);
  await expect(page.getByRole("button", { name: /^Thread model:/ })).toHaveAttribute("aria-label", `Thread model: ${modelLabel} · Verification fixture plan`); // the model, and who pays for it
  // 1.0.4 SL-K K1: a chat with no pick of its own follows its bot's model.
  { const bot = await state(); expect(bot.tasks.find((task: any) => task.threadId === first).modelSelection).toBeUndefined(); expect(bot.modelSelection).toMatchObject({ instanceId: "verification", model: modelId }); }
  const sent = page.waitForResponse(response => response.url().endsWith(`/api/bots/${botId}/messages`) && response.request().method() === "POST");
  const composer = page.getByRole("textbox", { name: "Message Joined proof bot", exact: true });
  await composer.fill("__fixture_hold_authority__ joined report"); await composer.press(SEND_KEY);
  const response = await sent; expect(response.status()).toBe(202); expect(response.request().postDataJSON().threadId).toBe(first);
  let pid = 0, mountedBotId: string | undefined;
  await expect.poll(() => {
    try {
      const turn = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")));
      const env = turn.mcpConfig.mcpServers.agents.env;
      pid = turn.pid;
      mountedBotId = env.MURAGE_BOT_ID;
      return Boolean(env.MURAGE_COMMS_TOKEN);
    } catch { return false; }
  }, { timeout: 15000 }).toBe(true);
  expect(mountedBotId).toBe(botId);
  const current = await state(), task = current.tasks.find((task: any) => task.threadId === first);
  const workspace = realpathSync(resolve(task.cwd ?? current.cwd ?? join(fixture.info.dataDir, "workspaces", botId)));
  const within = relative(realpathSync(fixture.info.dataDir), workspace);
  expect(within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)).toBe(false);
  mkdirSync(join(workspace, "reports"), { recursive: true }); writeFileSync(join(workspace, "reports/joined.html"), html);
  const saved = await heldAgents(fixture.info.dataDir, pid, 15000)("register_artifact", { relative_path: "reports/joined.html", name: "Joined report" });
  expect(saved.isError).not.toBe(true);
  const artifact = JSON.parse(saved.content[0].text).artifact as Artifact;
  expect(artifact).toMatchObject({ botId, threadId: first, sha256: hash(html) });
  await api(`/api/bots/${botId}/interrupt`, "POST", { threadId: first });
  await expect.poll(async () => Boolean((await state()).tasks.find((task: any) => task.threadId === first).busy)).toBe(false);
  const messages = (await api(`/api/threads/${first}/messages?limit=100`)).messages;
  const sourceMessages = messages.filter((message: any) => message.artifactIds?.includes(artifact.id)); expect(sourceMessages).toHaveLength(1);
  const messageId = sourceMessages[0].id;
  const sibling = (await state()).tasks.find((task: any) => task.threadId === second).modelSelection;
  const logs = [fixture.info.logPath], pids = [fixture.info.pid];
  for (const phase of ["before", "after"]) {
    if (phase === "after") {
      await fixture.restart();
      logs.push(fixture.info.logPath);
      pids.push(fixture.info.pid);
      expect(pids[1]).not.toBe(pids[0]);
      await proof();
      await page.reload({ waitUntil: "domcontentloaded" });
      // The restored chat can briefly render while setup is still holding the Today landing.
      await expect(page.getByRole("radiogroup", { name: "How much Today shows" })).toBeVisible();
      const row = (await openSidebar(page)).locator(`[data-sidebar-select="${botId}"]`);
      await row.press("Enter");
      await expect(row).toHaveAttribute("aria-pressed", "true");
    }
    await choose(page, "Sibling B", second);
    const results = await api("/api/inbox?view=results");
    expect(results.items.filter((item: any) => item.link.artifactId === artifact.id)).toHaveLength(1);
    const sidebar = await openSidebar(page); await sidebar.locator("[data-sidebar-needs-you]").click();
    await page.getByRole("button", { name: "Results", exact: true }).click(); await page.getByRole("button", { name: "Open file", exact: true }).click();
    const dialog = page.getByTestId("workspace-pane").and(page.getByRole("region", { name: "Files", exact: true })); await expect(dialog).toBeVisible();
    // Opened from the Inbox, the saved copy is shown in the pane's preview
    // first (40d9027d); closing the preview shows its card in the list.
    const preview = dialog.getByRole("region", { name: "File preview", exact: true });
    const download = page.waitForEvent("download"); await preview.getByRole("button", { name: "Download saved copy", exact: true }).click();
    expect(hash(readFileSync((await (await download).path())!))).toBe(artifact.sha256);
    await preview.getByRole("button", { name: "Close preview", exact: true }).click();
    const card = dialog.locator(`[data-artifact-id="${artifact.id}"]`); await expect(card).toHaveCount(1);
    await card.getByRole("button", { name: "Source conversation", exact: true }).click();
    await expect.poll(async () => (await state()).threadId).toBe(first);
    await expect(page.locator(`[data-mid="${messageId}"]`)).toBeVisible();
    // Once in the conversation; the workspace pane stays open beside it on a
    // desktop and lists the same saved copy, which is not a second one.
    await expect(page.locator(`[data-artifact-id="${artifact.id}"]:not([data-testid="workspace-pane"] *)`)).toHaveCount(1);
    expect((await state()).tasks.find((task: any) => task.threadId === second).modelSelection).toEqual(sibling);
    expect((await api(`/api/threads/${second}/messages?limit=10`)).messages).toEqual([]);
    expect((await api(`/api/artifacts/${artifact.id}`)).artifact).toMatchObject({ threadId: first, sha256: artifact.sha256, sourceConversationAvailable: true });
    await page.screenshot({ path: info.outputPath(`${phase}-source-report.png`), fullPage: true });
  }
  const receiptPath = info.outputPath("joined-receipt.json");
  writeFileSync(receiptPath, JSON.stringify({ source: "51ec7ecdd6181b45115fde076c974297edf2d232", node: process.version, botId, first, second, messageId, artifactId: artifact.id, sha256: artifact.sha256, pids, logs }, null, 2));
  await info.attach("joined-receipt", { path: receiptPath, contentType: "application/json" });
});
