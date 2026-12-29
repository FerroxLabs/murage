// The PDF preview of Files, in a real browser (FILESUI-1029 F10).
//
// The real pane over the real workspace routes and a temporary folder. What it proves: pages are drawn and can be read, pdf.js is asked for
// only once a PDF is opened and only from the app's own address, nothing in a file runs or opens by itself, a web link waits for a click,
// and a broken, locked or very large file says so and leaves Open in app. A file of 2,000 pages draws only a few of them.
import { test, expect, type Page } from "./page-error-guard";
import { createServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "./scoped-tailwind";
import { mkdirSync, mkdtempSync, realpathSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { initializeArtifacts } from "../../server/artifacts.ts";
import { ProjectTurnLeases } from "../../server/project-turn-leases.ts";
import { sendDelegated } from "../../server/route-delegation.ts";
import { workspaceFilesRoute, type WorkspaceFilesDeps } from "../../server/workspace-files.ts";
import { WORKSPACE_FILES_ROUTE_PREFIX } from "../../shared/workspace-files.ts";
import { safeWipeSync } from "../../server/testing/safe-wipe.mjs";
import { brokenPdf, busyPdf, pdfOf, scanPdf } from "../testing/pdf-fixtures.ts";

const WEB = "https://example.com/invoice", TRAP = "https://trap.example.com";
const proof = "pdf-preview-fixture-proof", scope = { botId: "research", threadId: "task" };
let root: string, origin: string, server: ViteDevServer, db: DatabaseSync, asked: string[] = [];

test.beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "murage-pdf-preview-")));
  const dataDir = join(root, "data"), workspace = join(root, "workspace"), put = (name: string, data: Buffer) => writeFileSync(join(workspace, name), data);
  mkdirSync(workspace); mkdirSync(dataDir);
  put("invoice.pdf", pdfOf(["Invoice 2041", "Second sheet"]));
  put("busy.pdf", busyPdf(WEB, TRAP));
  put("scan.pdf", scanPdf());
  put("broken.pdf", brokenPdf());
  put("locked.pdf", pdfOf(["For your eyes only"], { password: "open sesame" }));
  put("long.pdf", pdfOf(Array.from({ length: 2_000 }, (_, index) => `Sheet ${index + 1}`)));
  put("huge.pdf", pdfOf(["Too large"])); truncateSync(join(workspace, "huge.pdf"), 100 * 1024 * 1024 + 1);
  db = new DatabaseSync(join(root, "messages.db")); initializeArtifacts(db);
  const turns = new ProjectTurnLeases();
  const deps: WorkspaceFilesDeps = {
    dataDir, database: () => db,
    store: { bots: [{ id: "research", name: "Research bot", threadId: "task", resumeCursors: {}, tasks: [{ threadId: "task", title: "Invoices", cwd: workspace, resumeCursors: {} }] }], groups: [] } as never,
    artifactScopes: () => [{ botId: "research", botName: "Research bot", threadId: "task", workspaceRoot: workspace }],
    projectFolders: turns.folders, projectTurns: turns, stoppedTurnCloseMs: () => 5_000,
  };
  const repo = fileURLToPath(new URL("../../", import.meta.url));
  server = await createServer({
    configFile: false, root: repo, envFile: false, cacheDir: join(root, "vite-cache"), resolve: { alias: { "@": join(repo, "src") } },
    server: { host: "127.0.0.1", watch: null, hmr: false, fs: { strict: false } }, optimizeDeps: { include: ["pdfjs-dist/legacy/build/pdf.mjs"] },
    plugins: [react(), tailwindcss(), {
      name: "pdf-preview-fixture", enforce: "pre",
      resolveId(id) { if (id === "/__pane.js") return "\0pane-fixture"; },
      load(id) {
        if (id !== "\0pane-fixture") return;
        return `import React, {useReducer} from 'react';import {createRoot} from 'react-dom/client';
import {WorkspacePaneSurface} from '/src/components/WorkspacePane.tsx';
import {initialWorkspacePaneState, workspacePaneReducer} from '/src/lib/workspace-pane.ts';
import '/src/styles.css';
function Harness(){const [pane,dispatch]=useReducer(workspacePaneReducer,{...initialWorkspacePaneState,open:true,compactView:'workspace'});
return React.createElement('div',{style:{display:'flex',height:'100vh',position:'relative'}},React.createElement('div',{style:{flex:1,minWidth:0}},'Chat column'),
React.createElement(WorkspacePaneSurface,{scope:${JSON.stringify(scope)},pane,dispatch,labelForScope:()=>'Research bot',drafts:null,probeMs:60000,nativeAction:async()=>{}}));}
createRoot(document.getElementById('root')).render(React.createElement(Harness));`;
      },
      configureServer(vite) {
        vite.middlewares.use(async (req, res, next) => {
          const url = new URL(req.url ?? "/", "http://fixture");
          asked.push(url.pathname);
          if (url.pathname === "/__pane") { res.setHeader("content-type", "text/html"); res.end('<meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script type="module" src="/__pane.js"></script>'); return; }
          if (url.pathname === "/api/desktop-secret") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ secret: proof })); return; }
          if (!url.pathname.startsWith(`${WORKSPACE_FILES_ROUTE_PREFIX}/`)) return next();
          const desktop = req.headers["x-murage-surface"] === "desktop" && req.headers["x-murage-surface-secret"] === proof;
          sendDelegated(res, req.method ?? "GET", await workspaceFilesRoute({ method: req.method ?? "GET", path: url.pathname, url, headers: req.headers, desktop, readBody: async () => undefined }, deps));
        });
      },
    }],
  });
  await server.listen(Number(process.env.MURAGE_E2E_UI_PORT) || 0);
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("PDF preview fixture did not bind");
  origin = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => { await server?.close(); db?.close(); if (root) safeWipeSync(root); });

const preview = (page: Page) => page.getByTestId("workspace-pdf-preview");
const sheet = (page: Page, number: number, pages: number) => page.getByRole("group", { name: `Page ${number} of ${pages}`, exact: true });
const drawn = (page: Page) => preview(page).locator("section[data-drawn]");
const pill = (page: Page) => preview(page).locator(".fl-pdf-at");
/** Everything the page asks for outside its own address, and every window or question it opens. */
async function open(page: Page, name: string) {
  const outside: string[] = [];
  page.on("request", request => { if (!/^(blob|data):/.test(request.url()) && new URL(request.url()).origin !== origin) outside.push(request.url()); });
  page.on("dialog", dialog => { outside.push("dialog"); void dialog.dismiss(); });
  page.on("popup", popup => { outside.push("popup"); void popup.close(); });
  page.on("download", () => { outside.push("download"); });
  await page.context().route(url => url.origin !== origin && /^https?:$/.test(url.protocol), route => route.abort());
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${origin}/__pane`);
  await expect(page.getByRole("button", { name: `Open ${name}`, exact: true })).toBeVisible();
  asked = [];
  await page.getByRole("button", { name: `Open ${name}`, exact: true }).click();
  return outside;
}
/** The darkest value on a drawn page: 255 is an empty sheet. */
const darkest = (page: Page, number: number, pages: number) => sheet(page, number, pages).locator("canvas").evaluate(canvas => {
  const { width, height } = canvas as HTMLCanvasElement, copy = Object.assign(document.createElement("canvas"), { width, height }).getContext("2d")!;
  copy.drawImage(canvas as HTMLCanvasElement, 0, 0);
  return copy.getImageData(0, 0, width, height).data.reduce((low, value, index) => (index % 4 === 3 ? low : Math.min(low, value)), 255);
});

test("shows the pages, says which one is in view, and its words can be read and copied", async ({ page }) => {
  const outside = await open(page, "invoice.pdf");
  await expect(drawn(page)).toHaveCount(2);
  expect(await darkest(page, 1, 2)).toBeLessThan(60);
  await expect(sheet(page, 1, 2)).toContainText("Invoice 2041");
  await expect(pill(page)).toHaveText("Page 1 of 2");
  await preview(page).evaluate(node => { const view = node.closest(".fl-view")!; view.scrollTop = view.scrollHeight; });
  await expect(pill(page)).toHaveText("Page 2 of 2");
  expect(await darkest(page, 2, 2)).toBeLessThan(60);
  expect(outside).toEqual([]);
});

test("Japanese text and a scanned picture come out, with parts from the app's own address", async ({ page }) => {
  const outside = await open(page, "scan.pdf");
  await expect(drawn(page)).toHaveCount(1);
  await expect(sheet(page, 1, 1)).toContainText("請求書");
  // The middle of the picture: 160 points from the left and 392 from the top of a 612 by 792 page.
  expect(await sheet(page, 1, 1).locator("canvas").evaluate(canvas => {
    const { width, height } = canvas as HTMLCanvasElement, copy = Object.assign(document.createElement("canvas"), { width, height }).getContext("2d")!;
    copy.drawImage(canvas as HTMLCanvasElement, 0, 0);
    return copy.getImageData(Math.round(width * 160 / 612), Math.round(height * 392 / 792), 1, 1).data[0]!;
  })).toBeLessThan(40);
  expect(outside).toEqual([]);
});

test("the reader is asked for only when a PDF is opened", async ({ page }) => {
  const seen: string[] = [];
  page.on("request", request => seen.push(request.url()));
  await open(page, "invoice.pdf");
  await expect(drawn(page)).toHaveCount(2);
  const press = seen.findIndex(url => url.includes("/workspace-files/download"));
  const reader = seen.flatMap((url, index) => (/pdfjs-dist|PdfView/.test(url) ? [index] : []));
  expect(reader.length).toBeGreaterThan(2);
  // The panel itself is on screen before any part of the reader is.
  expect(Math.min(...reader)).toBeGreaterThan(seen.findIndex(url => url.includes("/workspace-files/root")));
  expect(press).toBeGreaterThan(0);
});

test("nothing in a file runs or opens by itself; a web link waits for a click", async ({ page }) => {
  const outside = await open(page, "busy.pdf");
  await expect(drawn(page)).toHaveCount(1);
  await expect(preview(page)).toContainText("Invoice 2041");
  await page.waitForTimeout(500);
  expect(outside).toEqual([]);
  expect(await page.evaluate(() => (globalThis as { ranFromPdf?: number }).ranFromPdf)).toBeUndefined();
  await expect(preview(page).locator("input, button, form, iframe, object, embed")).toHaveCount(0);
  await expect(preview(page).getByRole("link")).toHaveCount(1);
  const link = preview(page).getByRole("link", { name: WEB });
  await expect(link).toHaveAttribute("rel", "noreferrer");
  await link.click();
  await expect.poll(() => outside.includes("popup")).toBe(true);
  expect(outside.filter(entry => entry.startsWith(TRAP))).toEqual([]);
});

for (const [name, words] of [["broken.pdf", "Murage can't show this PDF here"], ["locked.pdf", "Murage can't show this PDF here"], ["huge.pdf", "This file is larger than the preview limit."]] as const) {
  test(`${name} says so, with Open in app`, async ({ page }) => {
    const outside = await open(page, name);
    const view = page.getByRole("region", { name: `Preview of ${name}` });
    await expect(view).toContainText(words);
    await expect(view.getByRole("button", { name: "Open in app" })).toBeVisible();
    await expect(preview(page)).toHaveCount(0);
    // A file over the limit is not even read.
    expect(asked.some(path => path.endsWith("/download"))).toBe(name !== "huge.pdf");
    expect(outside).toEqual([]);
  });
}

test("2,000 pages: a few are drawn, the last one is a scroll away, and leaving ends the reader", async ({ page }) => {
  await open(page, "long.pdf");
  await expect(pill(page)).toHaveText("Page 1 of 2,000");
  await expect.poll(() => drawn(page).count()).toBeGreaterThan(0);
  expect(await drawn(page).count()).toBeLessThanOrEqual(6);
  await preview(page).evaluate(node => { const view = node.closest(".fl-view")!; view.scrollTop = view.scrollHeight; });
  await expect(pill(page)).toHaveText("Page 2,000 of 2,000");
  await expect(preview(page).locator("section").last()).toContainText("Sheet 2000");
  await expect.poll(() => drawn(page).count()).toBeLessThanOrEqual(6);
  expect(page.workers().length).toBeGreaterThan(0);
  await page.getByTestId("workspace-pane-list").click();
  await expect(preview(page)).toHaveCount(0);
  await expect.poll(() => page.workers().length).toBe(0);
});
