// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import type { Locator, Page, TestInfo } from "@playwright/test";
import { createServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { expect, test as browserTest } from "./page-error-guard";
import { openProjectMain, openSidebar } from "./fixtures";
import tailwindcss from "./scoped-tailwind";

let fixture: VerificationServer | undefined;
let web: ViteDevServer | undefined;
let origin: string | undefined;
const test = browserTest.extend<{ app: Page; work: string }>({
  app: async ({ page, baseURL }, use) => {
    await page.addInitScript(() => {
      localStorage.setItem("murage-email-gate", "skipped");
      localStorage.setItem("help.seen.chat.level-chip", "1");
    });
    const target = baseURL ?? origin;
    if (!target) throw new Error("No project fixture URL");
    await page.goto(target);
    await use(page);
  },
  work: async ({}, use) => {
    const work = mkdtempSync(join(tmpdir(), "project-drop-"));
    try { await use(work); }
    finally { rmSync(work, { recursive: true, force: true }); }
  },
});
test.beforeAll(async ({ baseURL }) => {
  if (baseURL) return;
  fixture = await launchVerificationServer(process.env, undefined, { separateHome: true, instrumentationSource: `
    const { Store } = await import(${JSON.stringify(new URL("../../server/store.ts", import.meta.url).href)});
    const { readFileSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const configPath = join(process.env.MURAGE_DATA_DIR, "config.json");
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    config.profile = { ...config.profile, name: "Fixture owner" };
    writeFileSync(configPath, JSON.stringify(config));
    const store = new Store(() => ({ instanceId: "verification", model: "sonnet" }));
    const bot = store.createBot({ name: "Finch fixture" }, { seedMessages: false });
    store.patchBot(bot.id, { computer: "off", browser: false, composio: false });
  ` });
  const root = fileURLToPath(new URL("../../", import.meta.url));
  web = await createServer({
    root, configFile: false, envFile: false, cacheDir: join(fixture.info.dataDir, "vite-cache"),
    resolve: { alias: { "@": join(root, "src") } }, plugins: [react(), tailwindcss()],
    server: { host: "127.0.0.1", port: 0, watch: null, hmr: false, proxy: { "/api": { target: fixture.info.url } } },
  });
  await web.listen(0);
  const address = web.httpServer?.address();
  if (!address || typeof address === "string") throw new Error("No project fixture UI port");
  origin = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  try { await web?.close(); }
  finally { await fixture?.close(); }
});

const exact = { exact: true };
const button = (where: Page | Locator, name: string) => where.getByRole("button", { name, ...exact });
const filesArea = (page: Page) => page.locator('[data-drop="files"]');
const sourcesArea = (page: Page) => page.locator('[data-drop="sources"]');
const source = (sources: Locator, name: string) => sources.locator("[data-source]").filter({ hasText: name });

async function usePicker(page: Page, folder: string) {
  mkdirSync(folder, { recursive: true });
  await page.evaluate(path => {
    Object.defineProperty(window, "muragebox", {
      value: { ...window.muragebox, pickFolder: async () => path },
      configurable: true,
    });
  }, folder);
}

async function openContext(page: Page, name: string) {
  await expect(page.getByRole("heading", { name, ...exact })).toBeVisible();
  await page.getByRole("tab", { name: "Context", ...exact }).click();
}

async function createProject(page: Page, name: string, folder?: string) {
  if (folder) await usePicker(page, folder);
  const sidebar = await openSidebar(page);
  await button(sidebar, "New or share").click();
  await sidebar.getByRole("menuitem", { name: /^New project/i }).click();
  const dialog = page.getByRole("dialog", { name: "New project", ...exact });
  await dialog.getByLabel("What's it for?").fill(name);
  if (folder) await dialog.getByRole("button", { name: /Add folder/ }).click();
  await button(dialog, "Create project").click();
  await openContext(page, name);
}

const dropText = "Project fixture text.";
async function drop(files: Locator, directory: boolean, filename = "notes.txt") {
  await files.evaluate((target, { text, directory, filename }) => {
    const file = new File([text], filename, { type: "text/plain" });
    if (!directory) {
      const transfer = new DataTransfer();
      transfer.items.add(file);
      target.dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }));
      return;
    }
    // A native directory drag supplies this FileSystemDirectoryEntry at the browser boundary.
    const entry = {
      name: "Fieldwork", isDirectory: true,
      createReader() {
        let first = true;
        return { readEntries: (done: (entries: unknown[]) => void) => {
          const batch = first ? [{ name: file.name, isFile: true, file: (read: (value: File) => void) => read(file) }] : [];
          first = false;
          done(batch);
        } };
      },
    };
    const transfer = { types: ["Files"], items: [{ kind: "file", getAsFile: () => file, webkitGetAsEntry: () => entry }] };
    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: transfer });
    target.dispatchEvent(event);
  }, { text: dropText, directory, filename });
}

async function showDropped(page: Page, info: TestInfo, work: string, directory: boolean, reload: boolean) {
  const name = `Drop ${directory ? "folder" : "file"} ${reload ? "reload" : "live"}`;
  const folder = join(work, "project");
  await createProject(page, name, folder);
  const files = filesArea(page);
  await expect(files.getByText("Drop files or folders here to add them to the project folder", exact)).toBeVisible();
  await drop(files, directory);
  await expect(files.getByRole("status")).toContainText("Copied 1 file");
  expect(readFileSync(join(folder, ...(directory ? ["Fieldwork"] : []), "notes.txt"), "utf8")).toBe(dropText);
  if (reload) {
    await page.reload();
    await openProjectMain(page, name);
    await openContext(page, name);
  }
  if (directory) {
    await expect(button(files, "Fieldwork")).toBeVisible();
    await button(files, "Fieldwork").click();
  }
  await expect(button(files, "notes.txt")).toBeVisible();
  await button(files, "notes.txt").click();
  await expect(files.getByText(dropText, exact)).toBeVisible();
  if (directory && !reload) {
    await drop(files, true, "follow-up.txt");
    await expect(button(files, "follow-up.txt")).toBeVisible();
  }
  await page.screenshot({ path: info.outputPath("walk.png"), animations: "disabled" });
}

test("a dropped file is visible at once", ({ app, work }, info) => showDropped(app, info, work, false, false));
test("a dropped folder and its file are visible at once", ({ app, work }, info) => showDropped(app, info, work, true, false));
test("a dropped file is visible after reload", ({ app, work }, info) => showDropped(app, info, work, false, true));
test("a dropped folder and its file are visible after reload", ({ app, work }, info) => showDropped(app, info, work, true, true));

test("Files upload uses the same folder and immediately shows the file", async ({ app, work }) => {
  const folder = join(work, "project");
  await createProject(app, "Files upload", folder);
  const files = filesArea(app);
  const uploadButton = button(files, "Copy into project");
  await expect(uploadButton).toBeVisible();
  const choosing = app.waitForEvent("filechooser");
  await uploadButton.click();
  await (await choosing).setFiles({ name: "upload.txt", mimeType: "text/plain", buffer: Buffer.from("Fixture upload.") });
  await expect(files.getByRole("status")).toContainText("Copied 1 file");
  expect(readFileSync(join(folder, "upload.txt"), "utf8")).toBe("Fixture upload.");
  await expect(button(files, "upload.txt")).toBeVisible();
});

test("a same-name drop adds a numbered copy and preserves the original", async ({ app, work }) => {
  const folder = join(work, "project");
  mkdirSync(folder);
  writeFileSync(join(folder, "notes.txt"), "Original fixture.");
  await createProject(app, "Files name collision", folder);
  const files = filesArea(app);
  await drop(files, false);
  await expect(files.getByRole("status").or(files.getByRole("alert"))).toBeVisible();
  const copy = join(folder, "notes (2).txt");
  expect([readFileSync(join(folder, "notes.txt"), "utf8"), existsSync(copy) ? readFileSync(copy, "utf8") : null])
    .toEqual(["Original fixture.", dropText]);
  await expect(button(files, "notes (2).txt")).toBeVisible();
});

async function upload(page: Page, sources: Locator) {
  const choosing = page.waitForEvent("filechooser");
  await sources.getByRole("menuitem", { name: /Copy into project/ }).click();
  await (await choosing).setFiles({ name: "reference.txt", mimeType: "text/plain", buffer: Buffer.from("Added reference.") });
  await expect(sources.getByRole("status")).toContainText("Copied 1 file");
}

test("Sources upload shows a reference for the saved file", async ({ app, work }) => {
  const folder = join(work, "project");
  await createProject(app, "Source upload", folder);
  const sources = sourcesArea(app);
  await sources.getByRole("button", { name: /Add$/ }).click();
  await upload(app, sources);
  expect(readFileSync(join(folder, "reference.txt"), "utf8")).toBe("Added reference.");
  await expect(source(sources, "reference.txt")).toBeVisible();
  await expect(button(filesArea(app), "reference.txt")).toBeVisible();
});

test("a default project accepts folder, app, link and upload sources", async ({ app, work }, info) => {
  // The account inventory is a fixture. The app writes every reference through the project server.
  await app.route("**/api/connectors/connected", route => route.fulfill({ json: {
    services: { notion: { connected: true } }, backendReady: true, confirmed: true,
    apps: { notion: { label: "Notion" } },
  } }));
  const name = "Default project sources";
  await usePicker(app, join(work, "Reference folder"));
  await createProject(app, name);
  const sources = sourcesArea(app);
  await expect(sources.getByText("Saves here", exact)).toBeVisible();
  const add = sources.getByRole("button", { name: /Add$/ });
  const menu = sources.getByRole("menu");
  await add.click();
  await menu.getByRole("menuitem", { name: /Use original folder/ }).click();
  await expect(source(sources, "Reference folder")).toBeVisible();
  await add.click();
  await menu.getByRole("menuitem", { name: /connected app/ }).click();
  await menu.getByRole("group", { name: "From a connected app" }).getByRole("menuitem", { name: /^Notion/ }).click();
  await expect(source(sources, "Notion")).toBeVisible();
  await add.click();
  await menu.getByRole("menuitem", { name: /A link/ }).click();
  await sources.getByLabel("Link address").fill("https://example.test/fixture");
  await button(sources, "Add link").click();
  await expect(source(sources, "https://example.test/fixture")).toBeVisible();
  await expect(sources.getByText("Saves here", exact)).toBeVisible();
  await add.click();
  await upload(app, sources);
  await expect(source(sources, "reference.txt")).toBeVisible();
  await app.reload();
  await openProjectMain(app, name);
  await openContext(app, name);
  for (const label of ["Reference folder", "Notion", "https://example.test/fixture", "reference.txt"]) {
    await expect(source(sources, label)).toBeVisible();
  }
  await app.screenshot({ path: info.outputPath("walk.png"), animations: "disabled" });
});

test("double-click opens the exact dropped project file in its app", async ({ app, work, baseURL }, info) => {
  const server = fixture?.info.url ?? baseURL!;
  const folder = join(work, "project");
  const created = app.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/projects");
  await createProject(app, "Open a project file", folder);
  const { group: { id } } = await (await created).json();
  const { secret } = await (await fetch(`${server}/api/desktop-secret`)).json();
  const opened: string[] = [];
  const frame = { url: app.url(), detached: false };
  const contents = { isDestroyed: () => false, mainFrame: frame };
  const workspaceActions = await import("../../electron/workspace-file-actions.mjs");
  const handle = workspaceActions.createWorkspaceFileActionHandler({
    window: () => ({ isDestroyed: () => false, webContents: contents }),
    origin: () => new URL(frame.url).origin,
    authorize: input => workspaceActions.fetchWorkspaceNativeFile(server, secret, input),
    confirmBrowserOpen: async () => false,
    openPath: async file => { opened.push(file); return ""; },
    revealPath: () => { throw new Error("Expected open in app"); },
  });
  type OpenFixtureInApp = NonNullable<NonNullable<Window["muragebox"]>["workspaceFileAction"]>;
  await app.exposeFunction("openFixtureInApp", (...args: Parameters<OpenFixtureInApp>) => handle({ sender: contents, senderFrame: frame }, ...args));
  await app.evaluate(() => {
    Object.defineProperty(window, "muragebox", {
      value: { ...window.muragebox, workspaceFileAction: Reflect.get(window, "openFixtureInApp") },
      configurable: true,
    });
  });
  const files = filesArea(app);
  await drop(files, true);
  await expect(files.getByRole("status")).toContainText("Copied 1 file");
  await button(files, "Fieldwork").click();
  const note = button(files, "notes.txt");
  await note.click();
  await expect(files.getByText(dropText, exact)).toBeVisible();
  expect(opened).toEqual([]);
  await note.dblclick();
  const absolute = realpathSync.native(join(folder, "Fieldwork", "notes.txt"));
  await expect.poll(() => opened).toEqual([absolute]);
  const unproved = await fetch(`${server}/api/groups/${id}/project/files?view=native&path=Fieldwork%2Fnotes.txt`);
  expect(unproved.ok).toBe(false);
  await button(files, "Open Fieldwork/notes.txt in its app").click();
  await expect.poll(() => opened).toEqual([absolute, absolute]);
  await app.screenshot({ path: info.outputPath("walk.png"), animations: "disabled" });
});
