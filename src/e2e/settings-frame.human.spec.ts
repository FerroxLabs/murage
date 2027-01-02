// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Settings as a page in the main area (settings-page-2 DESIGN.md section 4): the way back, R1 to R21, and Esc, E1 to E6, on
// the real App, store and settings pages. Only the server is a stand-in. Exercise both explicit switch states and the default.
import { test, expect, type Page, type Request } from "./page-error-guard";
import { chooseFromHeaderMenu, phoneLayout } from "./chat-controls";
import { selectChief } from "./fixtures";
import { build } from "vite";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QRCodeSVG } from "qrcode.react";
import { createServer, type Server } from "node:http";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import type { ServerResponse } from "node:http";
import tailwindcss from "./scoped-tailwind";
import { safeWipeSync } from "../../server/testing/safe-wipe.mjs";
import { DatabaseSync } from "node:sqlite";
import { chatChunkPreload } from "../../scripts/chat-chunk-preload";
import { pdfOf } from "./pdf-fixtures";
import { initializeArtifacts, listArtifacts, previewArtifact } from "../../server/artifacts.ts";
import { ProjectTurnLeases } from "../../server/project-turn-leases.ts";
import { workspaceFilesRoute, type WorkspaceFilesDeps } from "../../server/workspace-files.ts";
import { WORKSPACE_FILES_ROUTE_PREFIX } from "../../shared/workspace-files.ts";
import { sendDelegated } from "../../server/route-delegation.ts";
import { TERMS_VERSION } from "../../shared/terms";
import { windowChromeOptions } from "../../electron/window-chrome.mjs";

const shots = process.env.SHOTS_DIR ?? "";
let server: Server | undefined, origin = "", cache = "";
let streams = new Set<ServerResponse>(), reads: string[] = [], posts: string[] = [], surface = "desktop", seq = 10, asked = false, talks = false;
let files = "", db: DatabaseSync | undefined, uploads = 0, finishUpload: () => void = () => undefined;

const message = (id: string, role: "user" | "bot", text: string, extra: object = {}) => ({ id, role, kind: "text", text, at: 1_700_000_000_000 + Number(id.replace(/\D/g, "")) * 1000, ...extra });
/** A row that follows the last one on screen. */
const tail = () => asked ? "q1" : "s40";
const longChat = Array.from({ length: 40 }, (_, i) => message(`s${i + 1}`, i % 2 ? "bot" : "user", `Line ${i + 1}. ${"A sentence that takes some room in the chat. ".repeat(3)}`, { parentId: i ? `s${i}` : null }));
const question = { id: "q1", role: "bot", kind: "options", parentId: "s40", at: 1_700_000_100_000, card: { requestId: "r1", requestHandle: "q.plan1", kind: "question", title: "Question", subtitle: "Which launch plan?", options: ["Soft launch", "Big launch"], questions: [
  { id: "plan", question: "Which launch plan?", header: "Plan", multiSelect: true, allowOther: true, options: [{ label: "Soft launch" }, { label: "Big launch" }] },
] } };
const bot = (id: string, name: string, color: string, extra: object = {}) => ({
  id, name, color, threadId: `t-${id}`, title: "", description: "", createdAt: 1, messages: [], skills: [], unread: false, notifications: false, resumeCursors: {}, tasksEpoch: "E", tasksSeq: 1, recordSeq: 1,
  modelSelection: { instanceId: "fixture", model: "fixture" }, tasks: [{ threadId: `t-${id}`, title: id === "sable" ? "Launch day plan" : `${name}'s chat`, createdAt: 1, resumeCursors: {} }], ...extra,
});
const TWO_TALKS = [{ threadId: "t-sable", title: "Launch day plan", createdAt: 1, resumeCursors: {} }, { threadId: "t-old", title: "Last week", createdAt: 1, resumeCursors: {} }];
const BOTS = () => [
  bot("sable", "Sable", "orange", { chiefOfStaff: true, chiefScope: "workspace", computer: "vm", ...(talks ? { tasks: TWO_TALKS } : {}), messages: [...longChat, ...(asked ? [question] : [])], activeLeafId: asked ? "q1" : "s40" }), bot("moss", "Moss", "pink", { unread: true, tasks: [{ threadId: "t-moss", title: "Notes", createdAt: 1, resumeCursors: {}, unread: true }] }), bot("bear", "Bear", "blue"),
  ...["Wren", "Jett", "Koa"].map((name) => bot(name.toLowerCase(), name, "purple", { section: "Sales" })), bot("lumen", "Lumen", "yellow", { section: "Operations" }),
];
const VM = { mode: "per-bot", max_instances: 2, container: "running", network: "loopback", security: "hardened", persistence: "durable", desktopReady: true, ready: true, viewer_url: "http://127.0.0.1:6080/vnc.html" };
const ROOM = { id: "office", threadId: "t-office", name: "Alex's office", memberIds: ["sable", "moss"], defaultResponder: { kind: "mentions" }, bulletin: "", unread: false, createdAt: 1, messages: [], recordEpoch: "E", recordSeq: 1 };
const TYPES: Record<string, string> = { ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".json": "application/json" };
const send = (frame: object) => { for (const stream of streams) stream.write(`data: ${JSON.stringify(frame)}\n\n`); };

test.beforeAll(async () => {
  test.setTimeout(240_000); // the app is built once for the whole file
  const root = fileURLToPath(new URL("../../", import.meta.url));
  cache = mkdtempSync(join(tmpdir(), "murage-settings-frame-"));
  if (shots) mkdirSync(shots, { recursive: true });
  // MURAGE_FRAME_APP keeps the built app for a second run of the same source; unset, every run builds its own.
  const out = process.env.MURAGE_FRAME_APP || join(cache, "app");
  process.env.NODE_ENV = "development"; // the app asks its own computer for the desktop proof only in a development build
  if (!existsSync(join(out, "done"))) await build({
    define: { __MURAGE_COMMIT__: JSON.stringify("a".repeat(40)) },
    mode: "development", base: "./", configFile: false, envFile: false, root, publicDir: join(root, "public"), logLevel: "error", resolve: { alias: { "@": join(root, "src") } },
    build: { outDir: out, emptyOutDir: true, minify: false, cssCodeSplit: false, reportCompressedSize: false, rollupOptions: { input: "/__frame.js", output: { entryFileNames: "entry.js", assetFileNames: (asset) => asset.names.some((name) => name.endsWith(".css")) ? "entry.css" : "assets/[name]-[hash][extname]" } } },
    plugins: [{
      name: "settings-frame-entry", enforce: "pre",
      resolveId(id) { if (id === "/__frame.js") return "\0frame"; },
      load(id) {
        if (id !== "\0frame") return;
        return `import React from 'react'; import { createRoot } from 'react-dom/client'; import App from '/src/App.tsx'; import * as call from '/src/lib/call.ts'; import * as dictation from '/src/lib/dictation-session.ts'; import '/src/styles.css';
          import { RootErrorBoundary } from '/src/components/RootErrorBoundary.tsx';
          import { browserChunkReloadDeps, installChunkReload } from '/src/lib/chunk-reload.ts';
          installChunkReload(browserChunkReloadDeps());
          window.__call = call; window.__dictation = dictation; createRoot(document.getElementById('root')).render(React.createElement(RootErrorBoundary, null, React.createElement(App)));`;
      },
      transform(source, id) {
        // Reads the store the App runs on; nothing of it is replaced.
        if (id.split("?")[0] !== join(root, "src/App.tsx")) return;
        return source.replace("  const { reconnectIncidentId } = state;", "  const { reconnectIncidentId } = state;\n  (window as unknown as { __app: unknown }).__app = { state, dispatch };")
          .replace("  const leaveHealth = useCallback(", "  Object.assign((window as unknown as { __app: object }).__app, { browser: openBrowserWorkspace, computer: openLocalVmWorkspace, cloud: (on: boolean) => setCloudHomeView(on) });\n  const leaveHealth = useCallback(");
      },
    }, react(), tailwindcss(), chatChunkPreload()],
  });
  writeFileSync(join(out, "done"), "");
  files = join(cache, "files"); mkdirSync(files); mkdirSync(join(cache, "data"));
  db = new DatabaseSync(join(cache, "messages.db")); initializeArtifacts(db);
  const turns = new ProjectTurnLeases();
  const deps: WorkspaceFilesDeps = {
    dataDir: join(cache, "data"), database: () => db!, projectFolders: turns.folders, projectTurns: turns, stoppedTurnCloseMs: () => 5_000,
    store: { bots: [{ id: "sable", name: "Sable", threadId: "t-sable", resumeCursors: {}, tasks: [{ threadId: "t-sable", title: "Launch day plan", cwd: files, resumeCursors: {} }] }], groups: [] } as never,
    artifactScopes: () => [{ botId: "sable", botName: "Sable", threadId: "t-sable", workspaceRoot: files }],
  };
  server = createServer(async (req, res) => {
      const path = new URL(req.url ?? "/", "http://fixture").pathname;
      if (path === "/__frame") { res.setHeader("content-type", "text/html"); res.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/entry.css"><div id="root"></div><script type="module" src="/entry.js"></script>'); return; }
      if (path === "/session") { res.setHeader("content-type", "application/json"); res.end("{}"); return; }
      if (!path.startsWith("/api/")) {
        const file = join(out, normalize(path));
        if (!existsSync(file) || path === "/") { res.statusCode = 404; res.end(); return; }
        res.setHeader("content-type", TYPES[extname(file)] ?? "application/octet-stream"); res.end(readFileSync(file)); return;
      }
      const json = (body: unknown) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(body)); };
      if (req.method === "POST" || req.method === "PUT") posts.push(path);
      if (req.method === "POST" && path === "/api/groups") return json({ group: { ...ROOM, id: "launch", threadId: "t-launch", name: "Launch", recordSeq: ++seq } });
      if (req.method === "POST" && path === "/api/bots") return json({ bot: { ...bot("fern", "Fern", "green"), recordSeq: ++seq, tasksSeq: seq } });
      if (req.method === "POST" && path === "/api/bots/sable/tasks/t-old") return json({ bot: { ...bot("sable", "Sable", "orange", { chiefOfStaff: true, chiefScope: "workspace", threadId: "t-old", tasks: TWO_TALKS }), recordSeq: ++seq, tasksSeq: seq } });
      if (/^\/api\/(bots|groups)\/[^/]+\/read$/.test(path)) { reads.push(path); return json({ ok: true }); }
      if (path === "/api/events") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(`data: ${JSON.stringify({ kind: "hello", resumed: false })}\n\n`);
        streams.add(res); res.on("close", () => streams.delete(res)); return;
      }
      if (path === "/api/bots") return json({ bots: BOTS(), groups: [ROOM], computerControl: {}, tasksEpoch: "E", removed: [], removedGroups: [], roomClock: 1 });
      if (path.includes("/messages")) return json({ messages: [], hasMore: false });
      if (path === "/api/desktop-secret") { if (surface !== "desktop") { res.statusCode = 404; return json({ error: "remote" }); } return json({ secret: "fixture-proof" }); }
      if (path === "/api/config") return json({ surface, computer: surface === "desktop", features: {}, rooms: { turnTimeoutMinutes: 5 }, profile: { name: "Alex", email: "alex@example.com", subject: "owner" }, engines: [], webSearch: { provider: "off" }, composio: { configured: false }, box: { configured: false }, vps: { configured: false, sshAlias: "" }, houseRules: "" });
      if (path === "/api/health") return json({ app: "murage" });
      if (path === "/api/desktop/resource-ticket") return json({ ticket: "fixture" });
      if (path === "/api/files") { req.resume(); uploads++; await new Promise<void>((done) => { finishUpload = done; }); return json({ path: "/fixture/uploads/plan.zip", name: "plan.zip", bytes: 2 }); }
      if (path === "/api/skills/query") return json({ rid: "", rows: [], yours: [], total: 0, facets: [], next: null });
      if (path === "/api/local-models") return json({ servers: [], looked: [], checkedAt: 1_700_000_000_000 });
      if (/^\/api\/bots\/[^/]+\/access$/.test(path)) return json({ enabled: false, accounts: [], catalog: [], pending: [],
        policy: { revision: 0, roleBinding: "fixture", mode: "restricted", allowWrites: false, grants: [], requests: [], denials: [] } });
      if (path === "/api/folder-trust") return json({ gated: false, sources: [], record: null });
      if (path === "/api/bots/sable/permissions/refresh") return json({ eligible: [], skipped: [], targetLevel: "full", botLevel: "ask", routines: [], rosterId: "r", botRev: 1 });
      if (path === "/api/bots/sable/local-computer") return json(VM);
      if (path === "/api/bots/sable/shapes") return json({ botId: "sable", botName: "Sable", team: { section: "", label: "Your team" }, lastTurn: null, rows: [{ id: "house-rules", group: "rules", label: "House rules", what: "Your own rules", text: "Be short.", switchable: true, locked: false, on: true, editor: "houseRules" }] });
      if (path === WORKSPACE_FILES_ROUTE_PREFIX || path.startsWith(`${WORKSPACE_FILES_ROUTE_PREFIX}/`)) {
        let body = ""; for await (const chunk of req) body += String(chunk);
        const url = new URL(req.url!, "http://fixture");
        sendDelegated(res, req.method ?? "GET", await workspaceFilesRoute({ method: req.method ?? "GET", path, url, headers: req.headers, desktop: true, readBody: async () => (body ? JSON.parse(body) as unknown : undefined) }, deps));
        return;
      }
      if (path === "/api/terms") return json({ accepted: true, version: TERMS_VERSION });
      if (path === "/api/instances") return json({ instances: [{ instanceId: "fixture", driverKind: "claude", displayName: "Claude", enabled: true, snapshot: { state: "available" }, models: { default: "fixture", options: [{ value: "fixture", slug: "fixture", id: "fixture", label: "Fixture", name: "Fixture" }] } }] });
      if (path === "/api/routines") return json({ routines: [], runs: [] });
      if (path === "/api/webhooks") return json({ webhooks: [], attempts: [] });
      if (path === "/api/house-rules") return json({ text: "", enabled: true, isDefault: false });
      if (path === "/api/inbox") return json({ items: [], total: 0, page: 1, pageSize: 25, unread: 0, decisions: 0, approvals: 0, questions: 0, connections: 0, toRead: 0, restore: [] });
      if (path === "/api/about-me") return json({ text: "", saved: false, chars: 0, maxChars: 4000, suggestion: "" });
      if (path === "/api/owner/timezone") return json({ timeZone: "UTC", chosen: false, computerTimeZone: "UTC" });
      return json({ bots: [], groups: [], items: [], skills: [], devices: [], profiles: [], entries: [], notices: [], active: [], counts: {}, connections: [], memories: [], teams: [] });
  });
  await new Promise<void>((ready) => server!.listen(0, "127.0.0.1", ready));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture has no TCP address");
  origin = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => { for (const stream of streams) stream.end(); server?.closeAllConnections(); await new Promise<void>((done) => server ? server.close(() => done()) : done()); db?.close(); if (cache) safeWipeSync(cache); });
test.beforeEach(() => { reads = []; posts = []; surface = "desktop"; asked = false; talks = false; streams = new Set(); });

type Probe = { state: Record<string, unknown> & { bots: { id: string; unread?: boolean; threadId: string }[] }; dispatch: (action: object) => void };
const act = (page: Page, action: object) => page.evaluate((value) => (window as unknown as { __app: Probe }).__app.dispatch(value), action);
const at = (page: Page) => page.evaluate(() => { const { state } = (window as unknown as { __app: Probe }).__app; return [state.activeView, state.selectedId, state.bots.find((each) => each.id === state.selectedId)?.threadId ?? null]; });
const unread = (page: Page, id: string) => page.evaluate((value) => Boolean((window as unknown as { __app: Probe }).__app.state.bots.find((each) => each.id === value)?.unread), id);
const frame = (page: Page) => page.locator("[data-settings-frame]");
const back = (page: Page) => page.locator("[data-settings-back]");
const chat = (page: Page) => page.getByRole("log");
const chatFind = (page: Page) => page.getByLabel("Find in this conversation");
const box = (page: Page) => page.getByRole("textbox", { name: "Message Sable" });

async function open(page: Page, { on = true, view = { type: "select", id: "sable" } as object | null, skin = "dark", mode = "advanced" } = {}) {
  await page.addInitScript(([frameOn, theme, preference]) => {
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => true }); // the container has no network; the app's own door answers
    localStorage.setItem("murage.settings.frame", frameOn ? "on" : "off");
    localStorage.setItem("murage.settings.mode", preference);
    localStorage.setItem("murage.skin", theme as string); localStorage.setItem("skin", theme as string);
  }, [on, skin, mode] as const);
  await page.goto(`${origin}/__frame`);
  await page.waitForFunction(() => ((window as unknown as { __app?: Probe }).__app?.state.bots.length ?? 0) > 0, null, { timeout: 45_000 });
  await expect.poll(() => streams.size).toBeGreaterThan(0);
  if (view) await act(page, view);
}
const settings = async (page: Page) => { await act(page, { type: "toggleAppSettings", open: true, section: "general" }); await expect(frame(page).getByRole("heading", { level: 1 })).toHaveText("General"); };
const gear = (page: Page) => page.getByRole("button", { name: "App settings", exact: true });
// The sidebar stays open alongside Settings at the desktop size used by settings-frame.config.ts.
const desktopSize = { width: 1440, height: 900 };
test("Mac Back clears the window controls and keeps the House rules draft", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 900 });
  await page.addInitScript(() => {
    Object.assign(window, { muragebox: {
      platform: "darwin",
      getCapabilities: async () => ({ host: { platform: "darwin" }, windowChrome: "mac-inset", localComputer: {}, screenPreview: {}, dictation: {} }),
    } });
  });
  await open(page);
  const { keep } = await typed(page);
  const target = await back(page).boundingBox();
  const traffic = windowChromeOptions("darwin").trafficLightPosition!;
  // Electron positions the three native buttons over the renderer. Their reserved strip is 68px wide and 44px tall.
  expect(target && (target.x >= traffic.x + 52 || target.y >= traffic.y + 28)).toBe(true);
  await back(page).click();
  await keep();
});

for (const density of ["comfortable", "icons"]) test(`Mac window chrome follows fullscreen with sidebar ${density}`, async ({ page }) => {
  await page.addInitScript(layout => {
    localStorage.setItem("murage.sidebarDensity", layout);
    const capabilities = { host: { platform: "darwin" }, windowChrome: "mac-inset", localComputer: {}, screenPreview: {}, dictation: {} };
    Object.assign(window, { muragebox: {
      platform: "darwin",
      getCapabilities: async () => capabilities,
      onWindowChromeChanged: (receive: (value: string) => void) => {
        const change = (event: Event) => receive((event as CustomEvent<boolean>).detail ? "native" : "mac-inset");
        window.addEventListener("fixture-fullscreen", change);
        return () => window.removeEventListener("fixture-fullscreen", change);
      },
    } });
  }, density);
  await open(page);
  await settings(page);
  const fullscreen = (enabled: boolean) => page.evaluate(value => window.dispatchEvent(new CustomEvent("fixture-fullscreen", { detail: value })), enabled);
  for (const width of [720, 900, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const normal = (await back(page).boundingBox())!;
    await fullscreen(true);
    await expect.poll(async () => normal.x - (await back(page).boundingBox())!.x).toBeGreaterThan(50);
    if (shots && width === 900 && density === "comfortable") await page.screenshot({ path: join(shots, "mac-900-fullscreen.png") });
    await fullscreen(false);
    await expect.poll(async () => (await back(page).boundingBox())!.x).toBe(normal.x);
    expect(normal.x).toBeGreaterThanOrEqual(68);
    if (shots && width === 900 && density === "comfortable") await page.screenshot({ path: join(shots, "mac-900-windowed.png") });
  }
});

for (const platform of ["win32", "linux"]) test(`${platform} keeps native window spacing`, async ({ page }) => {
  await page.addInitScript(os => {
    Object.assign(window, { muragebox: {
      platform: os,
      getCapabilities: async () => ({ host: { platform: os }, windowChrome: "native", localComputer: {}, screenPreview: {}, dictation: {} }),
    } });
  }, platform);
  await open(page);
  await settings(page);
  for (const width of [720, 900, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect((await back(page).boundingBox())!.x).toBeLessThan(20);
  }
});

test("native close uses Back's draft confirmation and resumes only on Leave", async ({ page }) => {
  await page.addInitScript(() => {
    let ask: ((close: () => void) => void) | undefined;
    window.addEventListener("fixture-close", () => {
      const close = () => document.body.setAttribute("data-fixture-window-closed", "");
      if (ask) ask(close); else close();
    });
    Object.assign(window, { muragebox: {
      onWindowCloseRequested: (receive: typeof ask) => { ask = receive; return () => { ask = undefined; }; },
    } });
  });
  await open(page);
  const { ask, keep } = await typed(page);
  const close = () => page.evaluate(() => window.dispatchEvent(new Event("fixture-close")));
  await close();
  await expect(page.locator("body")).not.toHaveAttribute("data-fixture-window-closed");
  await expect(ask).toBeVisible();
  if (shots) await page.screenshot({ path: join(shots, "native-close-draft.png") });
  await keep();
  await close();
  await ask.getByRole("button", { name: "Leave without saving" }).click();
  await expect(page.locator("body")).toHaveAttribute("data-fixture-window-closed", "");
  // The fixture acknowledges native close while keeping the renderer alive.
  await expect(frame(page)).toBeVisible();
});

async function nativeClose(page: Page, keepSettings = true) {
  await page.addInitScript(keepSettings => {
    let ask: ((confirm: () => void, keepSettings: boolean) => void) | undefined;
    window.addEventListener("fixture-native-close", () => {
      ask?.(() => document.body.setAttribute("data-fixture-native-closed", ""), keepSettings);
    });
    Object.assign(window, { muragebox: {
      onWindowCloseRequested: (receive: typeof ask) => { ask = receive; return () => { ask = undefined; }; },
    } });
  }, keepSettings);
  return async () => {
    await page.evaluate(() => window.dispatchEvent(new Event("fixture-native-close")));
    await expect(page.locator("body")).toHaveAttribute("data-fixture-native-closed", "");
  };
}

test("hiding to the tray keeps unsaved Memory exclusions", async ({ page }) => {
  const hide = await nativeClose(page);
  await memoryFixture(page);
  await open(page);
  await act(page, { type: "toggleAppSettings", open: true, section: "memory" });
  const exclude = frame(page).getByRole("region", { name: "Excluded conversations and processing" });
  const choice = exclude.getByRole("checkbox", { name: /Last week/ });
  await choice.check();
  await expect(choice).toBeChecked();
  await hide();
  await expect(choice).toBeChecked();
});

for (const keepRunning of [true, false]) test(`native close with Keep running ${keepRunning ? "on" : "off"} leaves the covered reply unread until Back`, async ({ page }) => {
  const close = await nativeClose(page, keepRunning);
  await open(page);
  await settings(page);
  send({ kind: "bot", bot: { ...bot("sable", "Sable", "orange", { chiefOfStaff: true, chiefScope: "workspace" }), recordSeq: ++seq, tasksSeq: seq, unread: true, tasks: [{ threadId: "t-sable", title: "Launch day plan", createdAt: 1, resumeCursors: {}, unread: true }] } });
  await expect.poll(() => unread(page, "sable")).toBe(true);
  expect(reads).toEqual([]);
  await close();
  expect([await unread(page, "sable"), reads]).toEqual([true, []]);
  await back(page).click();
  await expect.poll(() => unread(page, "sable")).toBe(false);
  expect(reads).toEqual(["/api/bots/sable/read"]);
});

test("Personalise and Advanced are usable beside a 400px sidebar", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 900 });
  await page.addInitScript(() => {
    localStorage.setItem("murage.sidebarDensity", "comfortable");
    localStorage.setItem("murage.sidebarWidth", "400");
    localStorage.setItem("murage.sidebarAutoRail", "off");
  });
  await open(page);
  await act(page, { type: "toggleSettings", open: true, botId: "moss", intent: { section: "overview" } });
  await expect(page.getByRole("complementary", { name: "Bots and navigation" })).toHaveCSS("width", "400px");
  const personalise = frame(page).locator(".bot-settings-hero button").last();
  const advanced = frame(page).locator("#advanced-mode-heading");
  await expect.soft(personalise).toHaveAccessibleName("Personalise", { timeout: 500 });
  await expect.soft(personalise.locator("svg")).toBeVisible({ timeout: 500 });
  await expect.soft(advanced).toBeInViewport({ timeout: 500 });
  await expect(advanced).toHaveAccessibleName("Advanced settings", { timeout: 500 });
  if (shots) await page.screenshot({ path: join(shots, "sidebar-400-at-900.png") });
  await advanced.press("Space");
  await expect(advanced).not.toBeChecked();
  await personalise.press("Enter");
  await expect(frame(page).locator('section[data-settings-section="identity"]:not([hidden])')).toBeVisible();
});

test("Personalise clears the header search and stays on Identity", async ({ page }) => {
  await open(page);
  await act(page, { type: "toggleSettings", open: true, botId: "moss", intent: { section: "overview" } });
  const search = frame(page).getByRole("searchbox", { name: "Search settings", exact: true });
  await search.fill("memory");
  await expect(frame(page).locator('section[data-settings-section="memory"]:not([hidden])')).toBeVisible();
  await frame(page).getByRole("button", { name: "Personalise", exact: true }).click();
  await expect.soft(search).toHaveValue("", { timeout: 500 });
  await expect.soft(frame(page).locator('section[data-settings-section="identity"]:not([hidden])')).toBeVisible({ timeout: 500 });
});

test("Overview page links clear the header search and keep their destination", async ({ page }) => {
  await open(page);
  for (const [label, section] of [["Edit the instructions", "identity"], ["Usage", "usage"]]) {
    await act(page, { type: "toggleSettings", open: true, botId: "moss", intent: { section: "overview" } });
    const search = frame(page).getByRole("searchbox", { name: "Search settings", exact: true });
    await search.fill("overview");
    await frame(page).locator("[data-settings-bot-body]").getByRole("button", { name: label, exact: true }).click();
    await expect.soft(search).toHaveValue("", { timeout: 500 });
    await expect.soft(frame(page).locator(`section[data-settings-section="${section}"]:not([hidden])`)).toBeVisible({ timeout: 500 });
  }
});

test("Overview page links in the window without a frame clear its search and keep their destination", async ({ page }) => {
  await open(page, { on: false });
  const pane = page.locator('[data-bot-settings-pane="moss"]');
  for (const [label, section] of [["Edit the instructions", "identity"], ["Usage", "usage"]]) {
    await act(page, { type: "toggleSettings", open: true, botId: "moss", intent: { section: "overview" } });
    const search = pane.getByRole("searchbox", { name: "Search settings", exact: true });
    await search.fill("overview");
    await pane.locator('section[data-settings-section="overview"]').getByRole("button", { name: label, exact: true }).click();
    await expect.soft(search).toHaveValue("", { timeout: 500 });
    await expect.soft(pane.locator(`section[data-settings-section="${section}"]:not([hidden])`)).toBeVisible({ timeout: 500 });
  }
  await expect(frame(page)).toHaveCount(0);
});

test("The bot header chips make room for the phone keyboard", async ({ page }) => {
  await open(page, { on: false });
  await page.setViewportSize({ width: 390, height: 800 });
  await act(page, { type: "toggleSettings", open: true, botId: "moss", intent: { section: "overview" } });
  const chips = page.locator("[data-bot-header-chips]");
  await expect(chips).toBeVisible();
  await page.evaluate(() => document.documentElement.setAttribute("data-keyboard", "open"));
  await expect(chips).toBeHidden();
  await page.evaluate(() => document.documentElement.removeAttribute("data-keyboard"));
  await expect(chips).toBeVisible();
});

test("the server log action remains clickable while Settings covers the workspace", async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, { muragebox: {
      onServerLifecycle: (receive: (value: object) => void) => {
        const fail = () => receive({ state: "failed", since: 1, attempt: 2, logPath: "server.log" });
        window.addEventListener("fixture-server-failed", fail);
        return () => window.removeEventListener("fixture-server-failed", fail);
      },
      openServerLog: async () => document.body.setAttribute("data-fixture-log-opened", ""),
    } });
  });
  await open(page);
  await settings(page);
  await page.evaluate(() => window.dispatchEvent(new Event("fixture-server-failed")));
  const log = page.getByRole("button", { name: "Open log", exact: true });
  await expect(log).toBeVisible();
  const bounds = await log.boundingBox();
  expect(bounds && await log.evaluate((button, point) => button.contains(document.elementFromPoint(point.x + point.width / 2, point.y + point.height / 2)), bounds)).toBe(true);
  await log.click();
  await expect(page.locator("body")).toHaveAttribute("data-fixture-log-opened", "");
  await expect(frame(page)).toBeVisible();
});

for (const skin of ["light", "dark"]) test(`all three Settings searches use the page and a visible border (${skin})`, async ({ page }) => {
  await open(page, { skin });
  await page.evaluate(value => document.documentElement.dataset.skin = value, skin);
  await act(page, { type: "toggleAppSettings", open: true, section: "bots" });
  const check = async (label: string) => {
    const search = frame(page).getByRole("searchbox", { name: label, exact: true });
    await expect(search).toBeVisible();
    const colours = await search.evaluate(input => {
      const field = getComputedStyle(input.parentElement!);
      const background = getComputedStyle(input.closest("[data-settings-frame]")!).backgroundColor;
      return { fill: field.backgroundColor, border: field.borderTopColor, width: field.borderTopWidth, background };
    });
    expect.soft(colours.fill, label).toBe(colours.background);
    expect.soft(colours.border, label).not.toBe(colours.background);
    expect.soft(colours.border, label).not.toBe("rgba(0, 0, 0, 0)");
    expect.soft(colours.width, label).toBe("1px");
  };
  await check("Search settings");
  await check("Find a bot or a team");
  await act(page, { type: "toggleSettings", open: true, botId: "moss", intent: { section: "overview" } });
  await check("Search settings");
  await check("Search Moss' settings");
});

for (const skin of ["light", "dark"]) test(`shared header: Personalise and empty Apps and Folder use bordered controls (${skin})`, async ({ page }) => {
  await open(page, { skin });
  await page.evaluate(value => document.documentElement.dataset.skin = value, skin);
  await act(page, { type: "toggleSettings", open: true, botId: "moss", intent: { section: "overview" } });
  const personalise = frame(page).getByRole("button", { name: "Personalise", exact: true });
  const chips = frame(page).getByRole("group", { name: "Jump to" });
  const apps = chips.getByRole("button", { name: /^Apps/ });
  const folder = chips.getByRole("button", { name: /^Folder/ });
  await expect(personalise).toBeVisible();
  const colours = await personalise.evaluate(button => {
    const swatch = button.appendChild(document.createElement("span"));
    swatch.style.backgroundColor = "var(--color-card)";
    swatch.style.borderColor = "var(--lk-line)";
    const card = getComputedStyle(swatch).backgroundColor;
    const edge = getComputedStyle(swatch).borderTopColor;
    swatch.remove();
    const style = getComputedStyle(button);
    return { fill: style.backgroundColor, card, border: style.borderTopColor, edge, width: style.borderTopWidth };
  });
  expect.soft(colours.fill).toBe(colours.card);
  expect.soft(colours.border).toBe(colours.edge);
  expect.soft(colours.width).toBe("1px");
  // No app account was read in this fixture, so the Apps chip claims no count.
  for (const [chip, name] of [[apps, "Apps"], [folder, "Folder None"]] as const) {
    await expect.soft(chip).toHaveAccessibleName(name, { timeout: 500 });
    await expect.soft(chip).toHaveCSS("border-top-width", "1px", { timeout: 500 });
    await expect.soft(chip).toHaveCSS("border-top-left-radius", "999px", { timeout: 500 });
    await expect.soft(chip).toHaveCSS("text-decoration-line", "none", { timeout: 500 });
  }
});

test("bot file display stays in one control with all choices and opens the default", async ({ page }) => {
  await open(page);
  let saved: string;
  await page.route(/\/api\/bots\/moss$/, route => {
    if (route.request().method() !== "PATCH") return route.fallback();
    saved = route.request().postDataJSON().fileDisplay;
    return route.fulfill({ json: { bot: { ...BOTS().find(value => value.id === "moss"), fileDisplay: saved, recordSeq: ++seq } } });
  });
  await act(page, { type: "toggleSettings", open: true, botId: "moss", intent: { section: "overview" } });
  const about = frame(page).getByRole("region", { name: "About Moss", exact: true });
  const choices = about.getByRole("radiogroup", { name: "Files Moss makes open" });
  const follow = choices.getByRole("radio", { name: "Same as all bots" });
  await expect(follow).toBeChecked();
  expect(await choices.getByRole("radio").allTextContents()).toEqual(["Same as all bots", "Card: file details", "Summary: the first few lines", "Full: show the file"]);
  await follow.focus();
  await page.keyboard.press("ArrowRight");
  await expect.poll(() => saved).toBe("card");
  for (const [value, label] of [["summary", "Summary: the first few lines"], ["full", "Full: show the file"], ["follow", "Same as all bots"]]) {
    const option = choices.getByRole("radio", { name: label, exact: true });
    await option.click();
    await expect.poll(() => saved).toBe(value);
    await expect(option).toBeChecked();
  }
  await about.getByRole("button", { name: "Open the default" }).click();
  await expect(frame(page).getByRole("heading", { name: "Rules for every bot" })).toBeVisible();
  await expect(frame(page).locator("#file-display-heading")).toBeInViewport();
});

test("the Overview remote control row opens Messaging apps with the bot's history and pause controls", async ({ page }) => {
  const pauses: unknown[] = [];
  const reads: (string | null)[] = [];
  await page.route("**/api/remote-control**", async route => {
    if (route.request().method() === "POST") {
      pauses.push(route.request().postDataJSON());
      await route.fulfill({ json: { ok: true } });
      return;
    }
    const botId = new URL(route.request().url()).searchParams.get("botId");
    reads.push(botId);
    await route.fulfill({ json: {
      paused: { telegram: pauses.length > 0 }, paired: { telegram: true },
      actions: [{ runId: "read-inbox", channel: "telegram", botId, botName: "Moss", what: botId === "moss" ? "Read the inbox" : "Another bot's work", status: "completed", at: 1, actions: [] }],
    } });
  });
  await open(page);
  await act(page, { type: "toggleSettings", open: true, botId: "moss", intent: { section: "overview" } });
  const about = frame(page).getByRole("region", { name: "About Moss", exact: true });
  await expect(about.getByRole("button", { name: "Remote control notice", exact: true })).toBeVisible();
  await about.getByRole("button", { name: "Remote control notice", exact: true }).click();
  await expect(frame(page).getByRole("heading", { name: "Messaging apps", exact: true })).toBeVisible();
  await expect(frame(page).getByRole("button", { name: "Pause remote control", exact: true })).toBeFocused();
  await frame(page).getByRole("button", { name: "Show all 1" }).click();
  const action = frame(page).locator('[data-remote-action="read-inbox"]');
  await expect(action).toBeVisible();
  expect(await action.innerText()).toContain("Read the inbox");
  await expect(frame(page).getByText("Another bot's work", { exact: false })).toHaveCount(0);
  await frame(page).getByRole("button", { name: "Pause Telegram", exact: true }).click();
  await expect.poll(() => pauses).toEqual([{ channel: "telegram", paused: true }]);
  await expect(frame(page).getByRole("button", { name: "Resume Telegram", exact: true })).toBeVisible();
  await expect(frame(page).getByRole("button", { name: "Resume remote control", exact: true })).toBeVisible();
  expect(reads.every(id => id === "moss")).toBe(true);
});

async function choosePage(page: Page, section: string) {
  const select = frame(page).locator("[data-settings-page-select]");
  if (await select.isVisible()) await select.selectOption(section);
  else await frame(page).locator(`[data-settings-section="${section}"]`).click();
}


test("R1 R2 the way back names and returns to each place", async ({ page }) => {
  await open(page);
  for (const [action, label, name] of [
    [{ type: "select", id: "sable" }, "Back to chat", "Back to chat · Launch day plan · Sable"],
    [{ type: "showToday" }, "Back to Today", "Back to Today"],
    [{ type: "showNeedsYou" }, "Back to Needs you", "Back to Needs you"],
    [{ type: "showRoutines" }, "Back to Routines", "Back to Routines"],
    [{ type: "showHealth" }, "Back to Health", "Back to Health"],
    [{ type: "select", id: "office" }, "Back to the room", "Back to Alex's office, room"],
  ] as const) {
    await act(page, action);
    const before = await at(page);
    await settings(page);
    await expect(back(page)).toHaveAccessibleName(name);
    await expect(back(page)).toContainText(label);
    await back(page).click();
    await expect(frame(page)).toHaveCount(0);
    expect(await at(page)).toEqual(before);
  }
});

test("R3 R4 another bot's settings neither select its chat nor read anything; the covered chat is read once on return", async ({ page }) => {
  await open(page);
  await expect(box(page)).toBeVisible();
  reads = [];
  await act(page, { type: "toggleSettings", open: true, botId: "moss" });
  await expect(frame(page)).toHaveAccessibleName("Moss' settings");
  await expect(frame(page).getByRole("heading", { level: 1 })).toHaveText("What Moss can reach");
  expect(await at(page)).toEqual(["chat", "sable", "t-sable"]);
  send({ kind: "bot", bot: { ...bot("sable", "Sable", "orange", { chiefOfStaff: true, chiefScope: "workspace" }), recordSeq: ++seq, tasksSeq: seq, unread: true, tasks: [{ threadId: "t-sable", title: "Launch day plan", createdAt: 1, resumeCursors: {}, unread: true }] } });
  await expect.poll(() => unread(page, "sable")).toBe(true);
  expect(await page.evaluate(() => ((window as unknown as { __app: Probe }).__app.state.bots.find((each) => each.id === "sable") as unknown as { tasks: { unread?: boolean }[] }).tasks[0]!.unread)).toBe(true);
  expect([await unread(page, "moss"), reads]).toEqual([true, []]);
  await back(page).click();
  await expect.poll(() => unread(page, "sable")).toBe(false);
  expect([reads, await unread(page, "moss")]).toEqual([["/api/bots/sable/read"], true]);
});

test("R5 R7 R8 the message, an open question's answers and the chat itself stay, laid out and out of reach", async ({ page }) => {
  asked = true;
  await open(page);
  await page.getByText("Soft launch", { exact: true }).click();
  const picked = page.locator("[data-settings-main]").getByRole("checkbox", { name: /Soft launch/ });
  await expect(picked).toBeChecked();
  await box(page).fill("Move the second paragraph up and");
  await box(page).evaluate((el: HTMLTextAreaElement) => { el.setSelectionRange(5, 5); (window as unknown as { kept: Element }).kept = el; });
  const before = await page.locator("[data-settings-main]").innerText();
  posts = [];
  await settings(page);
  const under = page.locator("[data-settings-covered]");
  expect(await under.evaluate((el) => ({ inert: (el as HTMLElement).inert, height: el.querySelector("[role=log]")!.getBoundingClientRect().height > 100, focusable: (() => { const field = el.querySelector("textarea")!; field.focus(); return document.activeElement === field; })() }))).toEqual({ inert: true, height: true, focusable: false });
  await page.keyboard.press("Escape");
  await expect(frame(page)).toHaveCount(0);
  await expect(picked).toBeChecked();
  expect(posts.filter((path) => /cards|answer|messages|skip/.test(path))).toEqual([]);
  await expect(box(page)).toHaveValue("Move the second paragraph up and");
  expect(await box(page).evaluate((el: HTMLTextAreaElement) => [el === (window as unknown as { kept: Element }).kept, el.selectionStart])).toEqual([true, 5]);
  expect(await page.locator("[data-settings-main]").innerText()).toBe(before);
});

test("R9 the place in the chat is kept while messages arrive and arrows are pressed in settings", async ({ page }) => {
  await open(page);
  await expect(chat(page)).toBeVisible();
  const scroller = page.locator("[data-testid=chat-column] .overflow-y-auto").first();
  await scroller.hover();
  await page.mouse.wheel(0, -900);
  await page.waitForTimeout(300);
  const top = () => page.evaluate(() => { const list = document.querySelector("[role=log]")!; const edge = document.querySelector("[data-testid=chat-column]")!.getBoundingClientRect().top + 60; const row = [...list.querySelectorAll("*")].find((el) => el.children.length === 0 && /^Line \d+\./.test(el.textContent ?? "") && el.getBoundingClientRect().bottom > edge); return [row?.textContent?.slice(0, 8), Math.round(row?.getBoundingClientRect().top ?? 0)]; });
  const before = await top();
  expect(before[0]).toMatch(/^Line \d+/);
  await settings(page);
  for (const [i, id] of ["n101", "n102", "n103"].entries()) send({ kind: "message", threadId: "t-sable", message: message(id, "bot", `New ${id}`, { parentId: i ? `n${100 + i}` : tail() }), recordSeq: ++seq });
  await expect(page.locator("[data-settings-covered]").getByText("New n103")).toHaveCount(1);
  await page.keyboard.press("ArrowUp");
  await page.waitForTimeout(300);
  await back(page).click();
  expect(await top()).toEqual(before);
});

test("R5 R6 an attachment and an upload under way go on", async ({ page }) => {
  uploads = 0;
  await open(page);
  await page.locator("[data-composer-pill] input[type=file]").first().setInputFiles({ name: "plan.zip", mimeType: "application/zip", buffer: Buffer.from("PK") });
  await expect.poll(() => uploads).toBe(1);
  await settings(page);
  finishUpload();
  await back(page).click();
  await expect(page.locator("[data-settings-main]").getByText("plan.zip").first()).toBeVisible();
  expect(uploads).toBe(1);
});

test("R11 the open browser workspace stays as it is", async ({ page }) => {
  await open(page);
  await page.evaluate(() => (window as unknown as { __app: { browser: (id: string) => void } }).__app.browser("sable"));
  const heading = page.getByRole("heading", { name: "Sable's browser" });
  await expect(heading).toBeVisible();
  await heading.evaluate((el) => { (window as unknown as { kept: Element }).kept = el; });
  await settings(page);
  await expect(page.locator("[data-settings-covered]").locator("h1", { hasText: "Sable's browser" })).toHaveCount(1);
  await back(page).click();
  await expect(heading).toBeVisible();
  expect(await heading.evaluate((el) => el === (window as unknown as { kept: Element }).kept)).toBe(true);
});

test("R12 a computer's own window over the page is hidden while settings cover it, and comes back where it was, not reloaded", async ({ page }) => {
  await page.addInitScript(() => {
    const calls: { opened: number; closed: number; last: { visible: boolean; bounds: object } | null } = { opened: 0, closed: 0, last: null };
    (window as unknown as { __native: object }).__native = calls;
    const state = (contextId: string, open: boolean) => ({ contextId, open, status: open ? "ready" : "closed", interactive: false });
    (window as unknown as { muragebox: object }).muragebox = { desktopWorkspace: {
      open: async ({ contextId }: { contextId: string }) => { calls.opened++; return state(contextId, true); },
      close: async (contextId: string) => { if (calls.opened) calls.closed++; return state(contextId, false); },
      layout: async (items: { visible: boolean; bounds: object }[]) => { calls.last = items[0]!; return items.map(() => state("x", true)); },
      setInteractive: async (contextId: string) => state(contextId, true), onState: () => () => undefined,
    } };
  });
  await open(page);
  await page.evaluate(() => (window as unknown as { __app: { computer: (id: string) => void } }).__app.computer("sable"));
  const native = () => page.evaluate(() => (window as unknown as { __native: { opened: number; closed: number; last: { visible: boolean; bounds: object } | null } }).__native);
  await expect.poll(async () => (await native()).last?.visible).toBe(true);
  await page.waitForTimeout(500);
  const before = await native();
  await settings(page);
  await expect.poll(async () => (await native()).last?.visible).toBe(false);
  await back(page).click();
  await expect.poll(async () => (await native()).last?.visible).toBe(true);
  expect(await native()).toEqual(before);
});

test("R13 the file beside the chat keeps its tab and its unsaved words", async ({ page }) => {
  writeFileSync(join(files, "report.md"), "# Weekly report\n");
  await open(page);
  await act(page, { type: "workspacePane", action: { type: "open", scope: { botId: "sable", threadId: "t-sable" }, relativePath: "report.md", mode: "edit" } });
  await page.getByRole("button", { name: "Markdown text", exact: true }).click();
  const text = page.getByRole("textbox", { name: "Markdown text" });
  await text.fill("# Weekly report\n\nNot saved yet");
  const document = page.getByTestId("workspace-document");
  await expect(document).toHaveAttribute("data-dirty", "true");
  const tabId = await document.getAttribute("data-tab-id");
  expect(tabId).toBeTruthy();
  await settings(page);
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await back(page).click();
  await expect(text).toHaveValue("# Weekly report\n\nNot saved yet");
  await expect(document).toHaveAttribute("data-tab-id", tabId!);
  await expect(document).toHaveAttribute("data-dirty", "true");
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await page.getByTestId("workspace-pane-list").click();
  await expect(page.getByTestId("workspace-tab")).toHaveCount(1);
  await expect(page.getByTestId("workspace-tab")).toHaveAttribute("data-tab-id", tabId!);
  await expect(page.getByTestId("workspace-tab")).toHaveAttribute("data-dirty", "true");
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
});

test("R14 a call goes on under settings, with its bar and hang up in the page", async ({ page }) => {
  await page.route("**/api/calls/sessions**", (route) => route.fulfill({ json: route.request().url().endsWith("/ticket") ? { ticket: "ticket" } : { callId: "call-1" } }));
  await page.routeWebSocket(/\/api\/calls\/sessions\/[^/]+\/live/, (ws) => ws.onMessage((raw) => { const said = JSON.parse(String(raw)) as { type?: string; seq?: number }; if (said.type === "call.alive") ws.send(JSON.stringify({ type: "call.live", seq: said.seq })); }));
  await open(page);
  await page.evaluate(() => (window as unknown as { __call: { startCall: (id: string) => void } }).__call.startCall("sable"));
  const onCall = () => page.evaluate(() => (window as unknown as { __call: { currentCall: () => string | null } }).__call.currentCall());
  expect(await onCall()).toBe("sable");
  await expect(page.getByTestId("call-bar")).toHaveCount(0);
  await settings(page);
  const bar = frame(page).getByTestId("call-bar");
  await expect(bar).toBeVisible();
  await expect(bar.getByRole("button", { name: /Hang up|End call/i })).toBeVisible();
  await back(page).click();
  await expect(page.getByTestId("call-bar")).toHaveCount(0);
  expect(await onCall()).toBe("sable");
  await settings(page);
  await bar.getByRole("button", { name: /Hang up|End call/i }).click();
  await expect.poll(onCall).toBeNull();
  await expect(frame(page)).toBeVisible();
});

test("R20 each window goes back to its own place, and settings show over the Cloud view", async ({ page, context }) => {
  await open(page);
  const other = await context.newPage();
  await open(other, { view: { type: "showToday" } });
  await settings(page); await settings(other);
  await back(page).click(); await back(other).click();
  expect([(await at(page)).slice(0, 2), (await at(other))[0]]).toEqual([["chat", "sable"], "today"]);
  await other.close();
  await page.evaluate(() => (window as unknown as { __app: { cloud: (on: boolean) => void } }).__app.cloud(true));
  await page.keyboard.press("Control+,");
  await expect(frame(page).getByRole("heading", { level: 1 })).toBeVisible();
  await choosePage(page, "companion");
  await expect(frame(page).getByRole("heading", { level: 1 })).toHaveText("Your phone");
});

test("R15 R20 choosing Murage Cloud asks first, and Keep editing leaves the strip as it was; alerts know the chat is covered", async ({ page }) => {
  await page.setViewportSize(desktopSize);
  await page.addInitScript(() => {
    const told: unknown[] = [];
    Object.assign(window, { __told: told, muragebox: {
      cloudHome: { state: async () => ({ enabled: true, cpSignedIn: false, paired: [] }), connectStatus: async () => ({ open: true, pending: false, paired: false }), listHomes: async () => [] },
      attention: { hello: async () => ({ ok: true, ledgerMax: 0, retired: [] }), offer: async () => ({ ok: true }), present: async () => ({ ok: true, kept: true }), gone: async () => ({ ok: true }), freed: () => undefined, onShow: () => () => undefined, visible: async (now: { threadId: string | null }) => { told.push(now.threadId); } },
    } });
  });
  await open(page);
  const told = () => page.evaluate(() => (window as unknown as { __told: unknown[] }).__told.at(-1));
  await expect.poll(told).toBe("t-sable");
  await act(page, { type: "toggleAppSettings", open: true, section: "rules" });
  await expect.poll(told).toBeNull(); await frame(page).getByRole("button", { name: "Edit rules", exact: true }).click();
  await frame(page).locator("textarea, [contenteditable=true]").first().click();
  await page.keyboard.type("Be short.");
  const strip = page.getByRole("button", { name: "Murage Cloud", exact: true }), view = page.locator("[data-cloud-home-view]");
  await strip.click();
  const ask = page.getByRole("alertdialog", { name: "Leave without saving?" });
  await expect(ask).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(ask).toHaveCount(0);
  await expect(strip).toHaveAttribute("aria-pressed", "false");
  await strip.click();
  await ask.getByRole("button", { name: "Leave without saving" }).click();
  await expect(frame(page)).toHaveCount(0);
  await expect(view).toBeVisible();
  // Settings opened over the Cloud view: the same press goes back to it.
  await settings(page);
  await strip.click();
  await expect(frame(page)).toHaveCount(0);
  await expect(view).toBeVisible();
  await page.getByRole("button", { name: "This computer", exact: true }).click();
  await expect.poll(told).toBe("t-sable");
});

test("The Murage Cloud switch stays live over App Settings, clear of the Mac window buttons, and the covered chat keeps its size", async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, { muragebox: {
      platform: "darwin",
      getCapabilities: async () => ({ host: { platform: "darwin" }, windowChrome: "mac-inset", localComputer: {}, screenPreview: {}, dictation: {} }),
      cloudHome: { state: async () => ({ enabled: true, cpSignedIn: false, paired: [] }), connectStatus: async () => ({ open: true, pending: false, paired: false }), listHomes: async () => [] },
    } });
  });
  const strip = page.getByRole("button", { name: "Murage Cloud", exact: true });
  const traffic = windowChromeOptions("darwin").trafficLightPosition!;
  await open(page);
  for (const width of [1440, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    // Beside a slim sidebar the switch is a menu button; over Settings it is the whole switch.
    await expect(page.locator("[data-home-slot]").getByRole("button").first()).toBeVisible();
    const height = await chat(page).evaluate(node => node.clientHeight);
    await settings(page);
    await strip.click({ trial: true });
    const target = (await page.getByRole("button", { name: "This computer", exact: true }).boundingBox())!;
    expect(target.x >= traffic.x + 52 || target.y >= traffic.y + 28).toBe(true);
    expect(await chat(page).evaluate(node => node.clientHeight)).toBe(height);
    if (shots) await page.screenshot({ path: join(shots, `cloud-switch-over-settings-${width}.png`) });
    await back(page).click();
    await expect(frame(page)).toHaveCount(0);
    await expect(page.locator("[data-home-slot]").getByRole("button").first()).toBeVisible();
  }
});

test("R15 words on an app page and a draft on a bot's page: one way out, one question, nothing lost unasked", async ({ page }) => {
  await open(page);
  await act(page, { type: "toggleAppSettings", open: true, section: "rules" }); await frame(page).getByRole("button", { name: "Edit rules", exact: true }).click();
  const rules = frame(page).locator("textarea, [contenteditable=true]").first();
  await rules.click();
  await page.keyboard.type("Be short.");
  await act(page, { type: "toggleSettings", open: true, botId: "sable", intent: { section: "identity" } });
  await frame(page).getByRole("textbox", { name: "OpenAI image API key" }).fill("typed");
  let asks = 0;
  page.on("dialog", (dialog) => { asks++; void dialog.accept(); });
  await back(page).click();
  await expect(frame(page)).toHaveCount(0);
  expect([asks, await page.getByRole("alertdialog").count()]).toEqual([1, 0]);
  await act(page, { type: "toggleAppSettings", open: true, section: "rules" });
  await expect(rules).toContainText("Be short.");
});

test("R17 the place under settings does not take its own keys", async ({ page }) => {
  await open(page, { view: { type: "showRoutines" } });
  const plan = page.getByRole("dialog");
  await settings(page);
  await expect(frame(page).getByRole("heading", { level: 1 })).toBeFocused();
  await page.keyboard.press("c");
  await page.waitForTimeout(300);
  await expect(plan).toHaveCount(0);
  await back(page).click();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("c");
  await expect(plan).toHaveCount(1); // the same key does work in front
});

test("R17 the chat list under settings does not open on its key", async ({ page }) => {
  await open(page);
  const list = page.getByLabel("Search chats", { exact: true });
  await settings(page);
  await page.keyboard.press("Control+j");
  await page.waitForTimeout(300);
  await expect(list).toHaveCount(0);
  await back(page).click();
  await expect(frame(page)).toHaveCount(0);
  await page.keyboard.press("Control+j");
  await expect(list).toHaveCount(1); // the same key does work in front
});

test("E4 Esc after a jump goes back to the bot page it came from, then leaves", async ({ page }) => {
  await open(page);
  await act(page, { type: "toggleSettings", open: true, botId: "sable", intent: { section: "shapes" } });
  await frame(page).getByRole("button", { name: /^Edit/ }).first().click();
  await expect(frame(page).getByRole("tab", { name: "Murage" })).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Escape");
  await expect(frame(page)).toHaveAccessibleName("Sable's settings");
  await expect(frame(page).getByRole("heading", { name: "What shapes Sable" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(frame(page)).toHaveCount(0);
  // Chosen from the page itself it is no jump: one press leaves.
  await act(page, { type: "toggleSettings", open: true, botId: "sable" });
  await frame(page).getByRole("tab", { name: "Murage" }).click();
  await page.keyboard.press("Escape");
  await expect(frame(page)).toHaveCount(0);
});

test("R8 while the page is still loading it covers the chat and does not squeeze it", async ({ page }) => {
  let go: () => void = () => undefined;
  const held = new Promise<void>((done) => { go = done; });
  await page.route("**/assets/SettingsModal-*.js", async (route) => { await held; await route.continue(); });
  await open(page);
  const width = () => chat(page).evaluate((el) => el.getBoundingClientRect().width);
  const before = await width();
  await act(page, { type: "toggleAppSettings", open: true, section: "general" });
  await page.keyboard.press("Control+f");
  await page.waitForTimeout(400);
  expect(await page.locator(".fixed[data-lazy-overlay], input[aria-label='Find in this conversation']").count()).toBe(0);
  expect([await frame(page).count(), await width()]).toEqual([0, before]);
  await expect(page.locator("[data-coach-mark]")).toHaveCount(0); // a hint already up goes at its own next look, twice a second
  go();
  await expect(frame(page)).toBeVisible();
  expect(await width()).toBe(before);
});

test("R10 a running answer goes on under settings", async ({ page }) => {
  await open(page);
  await settings(page);
  send({ kind: "runtime", event: { type: "turn.started", threadId: "t-sable" } });
  send({ kind: "message", threadId: "t-sable", message: message("n201", "bot", "The answer that came meanwhile", { parentId: tail() }), recordSeq: ++seq });
  send({ kind: "runtime", event: { type: "turn.completed", threadId: "t-sable" } });
  await expect(page.locator("[data-settings-covered]").getByRole("log").getByText("The answer that came meanwhile").first()).toBeAttached();
  await back(page).click();
  await expect(chat(page).getByText("The answer that came meanwhile").first()).toBeVisible();
});

test("R15 E1 E5 typed words ask once on every way out, and Keep editing changes nothing", async ({ page }) => {
  await open(page);
  await act(page, { type: "toggleAppSettings", open: true, section: "rules" }); await frame(page).getByRole("button", { name: "Edit rules", exact: true }).click();
  const rules = frame(page).locator("textarea, [contenteditable=true]").first();
  await rules.click();
  await page.keyboard.type("Be short.");
  const ask = page.getByRole("alertdialog", { name: "Leave without saving?" });
  const ways: Record<string, () => Promise<unknown>> = {
    Back: () => back(page).click(), Esc: () => page.keyboard.press("Escape"), "Cmd+,": () => page.keyboard.press("Control+,"), "Cmd+1": () => page.keyboard.press("Control+1"),
    "a sidebar bot": () => act(page, { type: "select", id: "moss" }), "a place": () => act(page, { type: "showToday" }), "a link": () => page.evaluate(() => { location.hash = "#open=t-moss"; }),
  };
  for (const [way, go] of Object.entries(ways)) {
    await go();
    await expect(ask, way).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(ask, way).toHaveCount(0);
    await expect(frame(page), way).toBeVisible();
    await expect(rules, way).toContainText("Be short.");
    expect(await at(page), way).toEqual(["chat", "sable", "t-sable"]);
  }
  await back(page).click();
  await ask.getByRole("button", { name: "Leave without saving" }).click();
  await expect(frame(page)).toHaveCount(0);
});

test("R16 a link to a message closes settings and shows the chat", async ({ page }) => {
  await open(page);
  await settings(page);
  await page.evaluate(() => { location.hash = "#open=t-moss"; });
  await expect(frame(page)).toHaveCount(0);
  expect((await at(page)).slice(0, 2)).toEqual(["chat", "moss"]);
});

test("R17 R18 R19 E2 E3 E6 the keys belong to settings, and the keyboard returns to what opened them", async ({ page }) => {
  await page.setViewportSize(desktopSize);
  await open(page);
  await gear(page).click();
  const title = frame(page).getByRole("heading", { level: 1 });
  await expect(title).toBeFocused();
  await expect(chatFind(page)).toHaveCount(0);
  await page.evaluate(() => {
    // The next key can come before the next drawn frame: it has to land in the search already.
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }));
    (window as unknown as { landed: string | null }).landed = document.activeElement?.getAttribute("type") ?? null;
  });
  expect(await page.evaluate(() => (window as unknown as { landed: string | null }).landed)).toBe("search");
  const search = frame(page).getByRole("searchbox", { name: "Search settings" });
  await expect(search).toBeFocused();
  await page.keyboard.type("phone");
  await expect(title).toHaveText("Results for “phone”");
  await page.keyboard.press("Escape");
  await expect(search).toHaveValue("");
  const cell = frame(page).locator("[data-settings-bot-cell]");
  await cell.click();
  const chooser = page.getByRole("dialog", { name: "Choose a bot" });
  await expect(chooser).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(chooser).toHaveCount(0);
  await expect(cell).toBeFocused();
  await expect(frame(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(frame(page)).toHaveCount(0);
  await expect(gear(page)).toBeFocused();
  await expect(chatFind(page)).toHaveCount(0);
  await page.keyboard.press("Control+,");
  await expect(frame(page)).toBeVisible();
  await page.keyboard.press("Control+,");
  await expect(frame(page)).toHaveCount(0);
  // Out of settings the same keys are the chat's again.
  await page.keyboard.press("Control+f");
  await expect(chatFind(page)).toBeVisible();
});

test("R19 when the opener is gone the message box takes the keyboard", async ({ page }) => {
  await open(page);
  await expect(box(page)).toBeVisible();
  await page.evaluate(() => { const gone = document.createElement("button"); gone.id = "gone"; document.body.append(gone); gone.focus(); });
  await settings(page);
  await page.evaluate(() => document.getElementById("gone")!.remove());
  await back(page).click();
  await expect(box(page)).toBeFocused();
});

test("R21 a link lands on its row in the page, and Back returns to where the click was", async ({ page }) => {
  await open(page, { view: { type: "showToday" } });
  await act(page, { type: "toggleAppSettings", open: true, section: "general", anchor: "advanced-mode-heading" });
  await expect(frame(page).locator("#advanced-mode-heading")).toBeInViewport();
  await expect(frame(page).getByRole("switch", { name: "Advanced settings", exact: true })).toBeFocused();
  await back(page).click();
  expect((await at(page))[0]).toBe("today");
});

test("whose settings: the chooser opens another bot's and Murage's settings come back", async ({ page }) => {
  await open(page);
  await settings(page);
  await frame(page).locator("[data-settings-bot-cell]").click();
  await page.keyboard.type("moss");
  await page.keyboard.press("Enter");
  await expect(frame(page)).toHaveAccessibleName("Moss' settings");
  await expect(frame(page).getByRole("heading", { level: 1 })).toHaveText("Overview"); // the chooser opens a bot at its Overview
  await expect(frame(page).getByRole("tab", { name: "Moss" })).toHaveAttribute("aria-selected", "true");
  await frame(page).getByRole("tab", { name: "Murage" }).click();
  await expect(frame(page).getByRole("heading", { level: 1 })).toHaveText("General");
  await expect(frame(page).getByRole("tab", { name: "Sable" })).toBeVisible();
});

test("who gets the page: not without the switch, and never on a phone or in a browser session, at any width", async ({ page }) => {
  await open(page, { on: false });
  await act(page, { type: "toggleAppSettings", open: true, section: "general" });
  await expect(page.getByRole("dialog", { name: "Settings", exact: true })).toBeVisible();
  await expect(frame(page)).toHaveCount(0);
  surface = "remote";
  await open(page, { on: true });
  await act(page, { type: "toggleAppSettings", open: true, section: "general" });
  for (const width of [768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.getByRole("dialog", { name: "Settings", exact: true })).toBeVisible();
    await expect(frame(page)).toHaveCount(0);
  }
});

/** Words typed on a page of Murage's settings and not saved, and the question they bring. */
async function typed(page: Page) {
  await act(page, { type: "toggleAppSettings", open: true, section: "rules" }); await frame(page).getByRole("button", { name: "Edit rules", exact: true }).click();
  const rules = frame(page).locator("textarea, [contenteditable=true]").first();
  await rules.click();
  await page.keyboard.type("Be short.");
  const ask = page.getByRole("alertdialog", { name: "Leave without saving?" });
  return { rules, ask, keep: async () => { await expect(ask).toHaveCount(1); await ask.getByRole("button", { name: "Keep editing" }).click(); await expect(ask).toHaveCount(0); await expect(rules).toContainText("Be short."); }, leave: async () => { await expect(ask).toHaveCount(1); await ask.getByRole("button", { name: "Leave without saving" }).click(); await expect(frame(page)).toHaveCount(0); } };
}
/** What the menu bar, the pill and the dock send into the window. */
const tray = async (page: Page) => {
  await page.addInitScript(() => { const box = ((window as unknown as { muragebox?: Record<string, unknown> }).muragebox ??= {}); Object.assign(box, { speechStop: async () => undefined, onSpeechTranscript: () => () => undefined, onSpeechEnd: () => () => undefined }); box.tray = { onOpen: (go: unknown) => { (window as unknown as { __tray: unknown }).__tray = go; return () => undefined; } }; });
  return (target: object) => page.evaluate((value) => (window as unknown as { __tray: (target: object) => void }).__tray(value), target);
};
const calls = async (page: Page) => {
  await page.route("**/api/calls/sessions**", (route) => route.fulfill({ json: route.request().url().endsWith("/ticket") ? { ticket: "ticket" } : { callId: "call-1" } }));
  await page.routeWebSocket(/\/api\/calls\/sessions\/[^/]+\/live/, (ws) => ws.onMessage((raw) => { const said = JSON.parse(String(raw)) as { type?: string; seq?: number }; if (said.type === "call.alive") ws.send(JSON.stringify({ type: "call.live", seq: said.seq })); }));
  return { start: (id: string) => page.evaluate((value) => (window as unknown as { __call: { startCall: (id: string) => void } }).__call.startCall(value), id), now: () => page.evaluate(() => (window as unknown as { __call: { currentCall: () => string | null } }).__call.currentCall()), claim: (id: string) => page.evaluate((value) => (window as unknown as { __call: { takeCallRequest: (id: string) => boolean } }).__call.takeCallRequest(value), id) };
};

for (const section of ["identity", "memory"]) test(`N2 New channel asks before it is made: Keep editing makes nothing and keeps the form; Leave makes it and shows it (${section})`, async ({ page }) => {
  await page.setViewportSize(desktopSize);
  if (section === "memory") await page.route("**/api/bots/sable/memory", route => route.fulfill({ json: { text: "Notes", revision: "1", topics: [] } }));
  await open(page);
  await act(page, { type: "toggleSettings", open: true, botId: "sable", intent: { section } });
  if (section === "memory") await frame(page).locator("#bot-setting-notebook button[aria-expanded]").click();
  const draft = section === "memory" ? frame(page).locator("#bot-setting-notebook textarea") : frame(page).getByRole("textbox", { name: "OpenAI image API key" });
  await draft.fill("typed");
  let answer = false, asks = 0;
  page.on("dialog", (dialog) => { asks++; void (answer ? dialog.accept() : dialog.dismiss()); });
  await page.locator("[aria-controls=sidebar-create-options]").click();
  await page.locator("[data-create-menu]").getByText(/New (channel|group)/i).first().click();
  const form = page.getByRole("dialog", { name: "New Channel" });
  await form.getByLabel("Channel name").fill("Launch");
  await form.getByText("Moss", { exact: true }).click();
  posts = [];
  await form.getByRole("button", { name: /^Create/ }).click();
  await page.waitForTimeout(300);
  expect([asks, posts.includes("/api/groups"), await frame(page).count()]).toEqual([1, false, 1]);
  await expect(draft).toHaveValue("typed");
  await expect(form.getByLabel("Channel name")).toHaveValue("Launch");
  answer = true;
  await form.getByRole("button", { name: /^Create/ }).click();
  await expect(frame(page)).toHaveCount(0);
  await expect.poll(async () => (await at(page)).slice(0, 2)).toEqual(["chat", "launch"]);
  expect([asks, posts.filter((path) => path === "/api/groups").length]).toEqual([2, 1]);
});

test("N2 Cmd+N asks before the bot is made, and the new bot is in front, not under settings", async ({ page }) => {
  await open(page);
  const words = await typed(page);
  posts = [];
  await page.keyboard.press("Control+n");
  await words.keep();
  expect([posts.includes("/api/bots"), await at(page)]).toEqual([false, ["chat", "sable", "t-sable"]]);
  await expect(frame(page)).toBeVisible();
  await page.keyboard.press("Control+n");
  await words.leave();
  await expect.poll(async () => (await at(page)).slice(0, 2)).toEqual(["chat", "fern"]);
  // Nothing typed: no question, and settings are left all the same.
  await settings(page);
  await page.keyboard.press("Control+n");
  await expect(frame(page)).toHaveCount(0);
});

test("N3 a tray approval for another conversation of the same bot asks first; Keep editing leaves the chat, its half-filled card and the server alone", async ({ page }) => {
  asked = true; talks = true;
  const press = await tray(page);
  await open(page);
  await page.getByText("Soft launch", { exact: true }).click();
  const picked = page.locator("[data-settings-main]").getByRole("checkbox", { name: /Soft launch/, includeHidden: true });
  await expect(picked).toBeChecked();
  const words = await typed(page);
  posts = [];
  await press({ kind: "approval", botId: "sable", threadId: "t-old", messageId: "m9" });
  await page.waitForTimeout(400);
  expect([await at(page), posts]).toEqual([["chat", "sable", "t-sable"], []]);
  await words.keep();
  await page.waitForTimeout(300);
  expect([await at(page), posts]).toEqual([["chat", "sable", "t-sable"], []]);
  await expect(picked).toBeChecked();
  await press({ kind: "approval", botId: "sable", threadId: "t-old", messageId: "m9" });
  await words.leave();
  await expect.poll(() => at(page)).toEqual(["chat", "sable", "t-old"]);
  expect(posts.filter((path) => path === "/api/bots/sable/tasks/t-old")).toHaveLength(1);
});

test("N3 a call asked for from the pill: Keep editing drops it for good and leaves the running call; Leave hands it to the bot", async ({ page }) => {
  const press = await tray(page), call = await calls(page);
  await open(page);
  await call.start("sable");
  const words = await typed(page);
  await press({ kind: "compose", botId: "moss", voice: "call" });
  await words.keep();
  expect([await call.now(), await call.claim("moss"), await at(page)]).toEqual(["sable", false, ["chat", "sable", "t-sable"]]);
  // Visiting that bot later starts nothing by itself.
  await back(page).click();
  await words.leave();
  await act(page, { type: "select", id: "moss" });
  await page.waitForTimeout(600);
  expect(await call.now()).toBe("sable");
  await act(page, { type: "select", id: "sable" });
  await typed(page);
  await press({ kind: "compose", botId: "moss", voice: "call" });
  await words.leave();
  expect((await at(page)).slice(0, 2)).toEqual(["chat", "moss"]);
});

test("N4 a file or folder dropped on settings never reaches the chat under them", async ({ page }) => {
  await page.addInitScript(() => { const box = ((window as unknown as { muragebox?: Record<string, unknown> }).muragebox ??= {}); box.getPathForFile = (file: File) => `/fixture/${file.name}`; });
  await open(page);
  const drop = () => page.evaluate(() => {
    const data = new DataTransfer(); data.items.add(new File(["x"], "notes.txt", { type: "text/plain" }));
    const target = document.querySelector("[data-settings-frame]") ?? document.querySelector("[role=log]")!;
    for (const type of ["dragenter", "dragover"]) target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data }));
    const over = document.body.innerText.includes("Drop");
    const event = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: data });
    target.dispatchEvent(event);
    return { over, used: event.defaultPrevented };
  });
  const chip = page.locator("[data-settings-main]").getByText("notes.txt");
  await settings(page);
  expect((await drop()).used).toBe(true); // else the window would go to the file
  await page.waitForTimeout(500);
  await expect(chip).toHaveCount(0);
  await back(page).click();
  await expect(chip).toHaveCount(0);
  await drop();
  await expect(chip.first()).toBeVisible(); // in front it is taken as before
});

test("N5 the dictation Stop is in reach while settings cover the message box", async ({ page }) => {
  await page.addInitScript(() => { const box = ((window as unknown as { muragebox?: Record<string, unknown> }).muragebox ??= {}); box.speechStart = async () => undefined; box.speechStop = async () => undefined; });
  await open(page);
  await page.evaluate(() => (window as unknown as { __dictation: { dictationPress: (owner: string, base: string) => void; registerDictationSink: (owner: string, sink: object) => () => void } }).__dictation.registerDictationSink("fixture", { read: () => "", write: () => undefined }));
  await page.evaluate(() => (window as unknown as { __dictation: { dictationPress: (owner: string, base: string) => void } }).__dictation.dictationPress("fixture", ""));
  const stop = page.locator("[data-dictation-control]");
  await expect(stop).toHaveCount(0); // the message box has its own
  await settings(page);
  await expect(stop.getByRole("button", { name: "Stop dictation" })).toBeVisible();
  await back(page).click();
  await expect(stop).toHaveCount(0);
});

test("N5 Esc closes an open sidebar menu and leaves settings, their words and the question alone", async ({ page }) => {
  await page.setViewportSize(desktopSize);
  await open(page);
  // App Settings cover the sidebar; it stands open beside a bot's settings.
  await act(page, { type: "toggleSettings", open: true, botId: "sable", intent: { section: "identity" } });
  const words = frame(page).getByRole("textbox", { name: "OpenAI image API key" });
  await words.fill("typed");
  let asks = 0;
  page.on("dialog", (dialog) => { asks++; void dialog.dismiss(); });
  await page.locator('[data-sidebar-bot-row="moss"]').click({ button: "right" });
  const menu = page.locator("[data-bot-menu]").getByRole("menu", { name: "Actions for Moss", exact: true });
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  expect(asks).toBe(0);
  await expect(words).toHaveValue("typed");
  await page.keyboard.press("Escape");
  await expect.poll(() => asks).toBe(1);
  await expect(words).toHaveValue("typed");
});

for (const [width, on] of [[390, true], [1440, true], [390, false]] as const) test(`Full access focuses the confirmation with Keep first at ${width}px (${on ? "page" : "window"})`, async ({ page }) => {
  await page.setViewportSize({ width, height: 720 });
  await open(page, { on });
  await act(page, { type: "toggleSettings", open: true, botId: "sable", intent: { section: "permissions" } });
  const pick = page.getByRole("radio", { name: "Full access", exact: true });
  await pick.click();
  const confirm = page.locator("[data-level-confirm]");
  await expect(confirm).toBeVisible();
  if (shots) await page.screenshot({ path: join(shots, `level-${width}-${on}.png`) });
  await expect.soft(confirm.locator("h3")).toBeInViewport({ ratio: 1 });
  await expect.soft(confirm.locator("[data-layer-keep]")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect.soft(confirm).toBeFocused();
  await page.keyboard.press("Tab");
  await expect.soft(confirm.locator("[data-layer-keep]")).toBeInViewport({ ratio: 1 });
  await expect(confirm.locator("[data-layer-keep]")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(confirm).toHaveCount(0);
  await expect(pick).toHaveAttribute("aria-checked", "false");
});

async function fullAccessSettings(page: Page, width = 1440) {
  await page.setViewportSize({ width, height: 720 });
  await open(page);
  const saves: unknown[] = [];
  await page.route("**/api/bots/sable", async route => {
    if (route.request().method() !== "PATCH") return route.continue();
    const change = route.request().postDataJSON();
    saves.push(change);
    await route.fulfill({ json: { bot: { ...BOTS()[0], ...change, recordSeq: ++seq }, permissionRev: 2 } });
  });
  await act(page, { type: "toggleSettings", open: true, botId: "sable", intent: { section: "permissions" } });
  const pick = page.getByRole("radio", { name: "Full access", exact: true });
  const card = page.locator("[data-level-confirm]");
  const unchanged = async () => {
    await expect(pick).toBeEnabled();
    expect(saves).toEqual([]);
    await expect(pick).toHaveAttribute("aria-checked", "false");
    await expect(card).toBeVisible();
  };
  const granted = async () => {
    await expect(pick).toHaveAttribute("aria-checked", "true");
    await expect(card).toHaveCount(0);
    expect(saves).toEqual([expect.objectContaining({ fullAccess: true, acknowledgeFullAccess: true })]);
  };
  return { pick, card, unchanged, granted };
}

// Below 800 px the levels stand two by two, and only there does one of the card's buttons share a column with Full access.
// (On a 390 px phone the card's buttons come up below the screen, so none can be under the pointer.)
test("Full access double-click cannot grant via Only new conversations", async ({ page }) => {
  const { pick, card, unchanged, granted } = await fullAccessSettings(page, 700);
  const grant = card.getByRole("button", { name: "Only new conversations", exact: true });
  const place = (y: number) => pick.evaluate((row, y) => {
    const rect = row.getBoundingClientRect();
    row.closest("[data-settings-scroll]")!.scrollTop += rect.top + rect.height / 2 - y;
  }, y);
  // Open the card once to learn where its button comes up, and keep the level.
  await place(600);
  await pick.click();
  await expect(grant).toBeInViewport();
  const [row, shown] = [(await pick.boundingBox())!, (await grant.boundingBox())!];
  await card.locator("[data-layer-keep]").click();
  await expect(card).toHaveCount(0);
  const x = (Math.max(row.x, shown.x) + Math.min(row.x + row.width, shown.x + shown.width)) / 2, y = shown.y + shown.height / 2;
  await place(y);
  const underPointer = (element: Element, [x, y]: number[]) => element.contains(document.elementFromPoint(x, y));
  expect(await pick.evaluate(underPointer, [x, y])).toBe(true);
  await page.mouse.click(x, y);
  await expect(grant).toBeInViewport();
  expect(await grant.evaluate(underPointer, [x, y])).toBe(true);
  // Let the preview land between the two releases of one double-click.
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });
  await unchanged();
  await expect(card.locator("[data-layer-keep]")).toBeFocused();
  await grant.click();
  await granted();
});

test("Full access double-click cannot grant via Use Full access: it never comes up under the level", async ({ page }) => {
  const { pick, card } = await fullAccessSettings(page);
  await pick.click();
  const grant = card.getByRole("button", { name: "Use Full access", exact: true });
  for (const width of [1440, 1100, 900, 801, 799, 700, 390]) {
    await page.setViewportSize({ width, height: 720 });
    await expect(grant).toBeVisible();
    const [row, shown] = [(await pick.boundingBox())!, (await grant.boundingBox())!];
    expect(row.x + row.width <= shown.x || shown.x + shown.width <= row.x, `${width}px`).toBe(true);
  }
});

test("the second press of a double-click on Full access grants nothing on Use Full access, a later press does", async ({ page }) => {
  const { pick, card, unchanged, granted } = await fullAccessSettings(page);
  const row = (await pick.boundingBox())!;
  await page.mouse.click(row.x + row.width / 2, row.y + row.height / 2);
  const grant = card.getByRole("button", { name: "Use Full access", exact: true });
  await expect(grant).toBeInViewport();
  const box = (await grant.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });
  await unchanged();
  await expect(card.locator("[data-layer-keep]")).toBeFocused();
  await grant.click();
  await granted();
});

test("Full access ignores a press begun before the confirmation settled", async ({ page }) => {
  const { pick, card, unchanged, granted } = await fullAccessSettings(page);
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 1000);
  await pick.click();
  const grant = card.getByRole("button", { name: "Only new conversations" });
  await expect(grant).toBeInViewport();
  const box = (await grant.boundingBox())!;
  await page.mouse.move(box.x + 10, box.y + 10);
  await page.mouse.down();
  await page.clock.runFor(50);
  await page.mouse.up();
  await unchanged();
  await grant.click();
  await granted();
});

test("Full access ignores a held Enter until a new key press", async ({ page }) => {
  const { pick, card, unchanged, granted } = await fullAccessSettings(page);
  await pick.focus();
  await page.keyboard.down("Enter");
  const grant = card.getByRole("button", { name: "Use Full access", exact: true });
  await grant.focus();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await unchanged();
  await page.keyboard.press("Enter");
  await granted();
});

test("N5 Esc on the level confirmation cancels only that confirmation", async ({ page }) => {
  await open(page);
  await act(page, { type: "toggleSettings", open: true, botId: "sable", intent: { section: "permissions" } });
  await frame(page).getByRole("radio", { name: "Full access", exact: true }).click();
  const confirm = frame(page).locator("[data-level-confirm]");
  await expect(confirm).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(confirm).toHaveCount(0);
  await expect(frame(page)).toHaveAccessibleName("Sable's settings");
  await expect(frame(page).getByRole("heading", { level: 1 })).toHaveText("What Sable may do");
  await page.keyboard.press("Escape");
  await expect(frame(page)).toHaveCount(0);
});

test("N5 a History row opens that conversation in front, not under settings", async ({ page }) => {
  talks = true;
  await open(page, { view: { type: "select", id: "moss" } });
  await act(page, { type: "toggleSettings", open: true, botId: "sable", intent: { section: "history" } });
  await frame(page).getByRole("button", { name: /Last week/ }).click();
  await expect(frame(page)).toHaveCount(0);
  await expect.poll(() => at(page)).toEqual(["chat", "sable", "t-old"]);
});

test("N6 Back from settings over the Cloud view does not mark the covered chat read; the chat in front again does, once", async ({ page }) => {
  await open(page);
  const cloud = (on: boolean) => page.evaluate((value) => (window as unknown as { __app: { cloud: (on: boolean) => void } }).__app.cloud(value), on);
  await cloud(true);
  await settings(page);
  send({ kind: "bot", bot: { ...bot("sable", "Sable", "orange", { chiefOfStaff: true, chiefScope: "workspace" }), recordSeq: ++seq, tasksSeq: seq, unread: true, tasks: [{ threadId: "t-sable", title: "Launch day plan", createdAt: 1, resumeCursors: {}, unread: true }] } });
  await expect.poll(() => unread(page, "sable")).toBe(true);
  reads = [];
  await back(page).click();
  await expect(frame(page)).toHaveCount(0);
  await page.waitForTimeout(300);
  expect([await unread(page, "sable"), reads]).toEqual([true, []]);
  await cloud(false);
  await expect.poll(() => unread(page, "sable")).toBe(false);
  expect(reads).toEqual(["/api/bots/sable/read"]);
});

test("the switch off: the window, its links, New bot, a drop and History do what they did", async ({ page }) => {
  talks = true;
  const press = await tray(page);
  await open(page, { on: false });
  const box1 = page.getByRole("dialog", { name: "Settings", exact: true });
  await act(page, { type: "toggleAppSettings", open: true, section: "general" });
  await expect(box1).toBeVisible();
  await press({ kind: "compose", botId: "moss" });
  await expect.poll(async () => (await at(page))[1]).toBe("moss");
  await expect(box1).toBeVisible(); // it floats: a pick behind it leaves it open
  await act(page, { type: "newBot" });
  await expect.poll(async () => (await at(page))[1]).toBe("fern");
  await expect(box1).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(box1).toHaveCount(0);
  await press({ kind: "approval", botId: "sable", threadId: "t-old", messageId: "m9" });
  await expect.poll(() => at(page)).toEqual(["chat", "sable", "t-old"]);
  await expect(page.locator("[data-dictation-control], [data-settings-covered]")).toHaveCount(0);
});

test("the app starts when site storage is denied", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => true });
    Object.defineProperty(window, "localStorage", { configurable: true, get() { throw new DOMException("denied", "SecurityError"); } });
  });
  await page.goto(`${origin}/__frame`);
  await page.waitForFunction(() => ((window as unknown as { __app?: Probe }).__app?.state.bots.length ?? 0) > 0, null, { timeout: 30_000 });
  await act(page, { type: "select", id: "sable" });
  await expect(box(page)).toBeVisible();
});

const testedModel = "srv_fixture01::local-model";
async function expectModelSearch(page: Page) {
  const search = page.locator("[data-model-picker-content]").getByRole("searchbox");
  await expect(search).toHaveValue("local-model");
  // A phone sheet takes focus on Close. Its first Tab reaches the prefilled search.
  if (await page.locator("[data-phone-sheet]").isVisible()) {
    await expect(page.locator("[data-phone-sheet-close]")).toBeFocused();
    await page.keyboard.press("Tab");
  }
  await expect(search).toBeFocused();
}

async function localServer(page: Page) {
  const model = { id: testedModel, model: "local-model", engines: ["claude"], test: { outcome: "tools-work", checks: [], surfaces: { messages: true }, testedAt: 1, durationMs: 1 } };
  const server = { id: "srv_fixture01", name: "Local", kind: "llamacpp", label: "Local", status: "running", checkedAt: 1, models: [model] };
  await page.route("**/api/local-models", route => route.fulfill({ json: { servers: [server], looked: [] } }));
}

for (const from of ["chat", "today", "browser", "computer"] as const) test(`Use with a bot from ${from} opens the chat picker after leaving Settings`, async ({ page }) => {
  await localServer(page);
  await open(page);
  if (from === "browser" || from === "computer") {
    await page.evaluate(key => (window as unknown as { __app: Record<string, (id: string) => void> }).__app[key]!("sable"), from);
    await expect(box(page)).toHaveCount(0);
  } else {
    if (from === "today") await act(page, { type: "showToday" });
    await act(page, { type: "toggleSettings", open: true, botId: "moss" });
    await frame(page).getByRole("tab", { name: "Murage" }).click();
  }
  await act(page, { type: "toggleAppSettings", open: true, section: "models", anchor: "local-models-heading" });
  const use = frame(page).getByRole("button", { name: "Use with a bot" });
  const picker = page.locator("[data-model-picker-content]");
  if (from === "today") {
    await frame(page).getByRole("button", { name: "Add a server" }).click();
    const draft = frame(page).getByLabel("Server address", { exact: true });
    await draft.fill("localhost:9000");
    await use.click();
    const ask = page.getByRole("alertdialog", { name: "Leave without saving?" });
    await expect(ask).toBeVisible();
    await ask.getByRole("button", { name: "Keep editing" }).click();
    await expect(draft).toHaveValue("localhost:9000");
    await expect(picker).toHaveCount(0);
    expect((await at(page))[0]).toBe("today");
    await use.click();
    await ask.getByRole("button", { name: "Leave without saving" }).click();
  } else await use.click();
  await expect(frame(page)).toHaveCount(0);
  const target = from === "today" ? "moss" : "sable";
  expect(await at(page)).toEqual(["chat", target, `t-${target}`]);
  await expectModelSearch(page);
});

async function recorder(page: Page) {
  await page.addInitScript(() => {
    Object.assign(window, { muragebox: {
      platform: "darwin",
      getCapabilities: async () => ({ host: { platform: "darwin" }, windowChrome: "mac-inset", localComputer: {}, screenPreview: {}, dictation: {} }),
      beginScreenPreviewIntent: () => true,
      skillRecorder: {
        permissions: async () => ({ supported: true }), start: async () => {}, stop: async () => {},
        onEvent: (receive: (event: object) => void) => {
          const step = () => receive({ type: "app", atMs: 1, app: "Agenda" });
          window.addEventListener("fixture-step", step);
          return () => window.removeEventListener("fixture-step", step);
        },
        onEnd: () => () => {},
      },
    } });
    Object.assign(navigator.mediaDevices, {
      getDisplayMedia: async () => {
        const canvas = document.createElement("canvas");
        const stream = canvas.captureStream();
        canvas.getContext("2d")!.fillRect(0, 0, 10, 10);
        return stream;
      },
      getUserMedia: async () => new AudioContext().createMediaStreamDestination().stream,
    });
  });
  await page.route("**/api/config", async route => {
    const config = await (await route.fetch()).json();
    await route.fulfill({ json: { ...config, tts: { routes: { transcribe: "fixture" } } } });
  });
  await page.route("**/api/voice/transcribe", route => route.fulfill({ json: { text: "Recorded instructions" } }));
  await open(page);
  await expect.poll(() => page.evaluate(() => Boolean((window as unknown as { __app: Probe }).__app.state.config))).toBe(true);
  await act(page, { type: "showSkillRecorder", via: "entry" });
  await page.getByRole("button", { name: "Start recording" }).click();
  await expect(page.getByRole("button", { name: "Stop and review" })).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event("fixture-step")));
}

for (const work of ["recording", "review", "channel", "folder", "working folder", "routine"] as const) test(`Use with a bot asks before discarding an unsaved ${work}`, async ({ page }) => {
  await localServer(page);
  if (work === "channel" || work === "folder" || work === "working folder") {
    if (work !== "working folder") await page.route(/\/api\/bots(\?.*)?$/, route => route.fulfill({ json: {
      bots: BOTS(), groups: [{ ...ROOM, setupCompletedAt: null, setupSkippedAt: null }], tasksEpoch: "E", removed: [], removedGroups: [],
    } }));
    await open(page);
    await act(page, { type: "select", id: "office" });
    if (work === "working folder") {
      await page.getByRole("button", { name: "Working folder", exact: true }).click();
      await page.getByPlaceholder("Each bot's own folder, or an absolute path").fill("Prepare the agenda");
    } else await page.getByLabel(work === "channel" ? /Channel instructions/ : /Working folder/).fill("Prepare the agenda");
  } else if (work === "routine") {
    await open(page, { view: { type: "showRoutines" } });
    await page.locator("main header").getByRole("button", { name: "New routine", exact: true }).click();
    await page.locator("[data-new-routine-sheet] textarea").fill("Prepare the agenda");
  } else {
    await recorder(page);
    if (work === "review") {
      await page.getByRole("button", { name: "Stop and review" }).click();
      await page.locator("#skill-name").fill("Prepare the agenda");
    }
  }
  const before = await at(page);
  if (work !== "routine") {
    await page.keyboard.press("Control+,");
    await expect(frame(page)).toBeVisible();
  }
  await act(page, { type: "toggleAppSettings", open: true, section: "models", anchor: "local-models-heading" });
  const use = frame(page).getByRole("button", { name: "Use with a bot" });
  const picker = page.locator("[data-model-picker-content]");
  const ask = page.getByRole("alertdialog", { name: "Leave without saving?" });
  await use.click();
  expect(await at(page)).toEqual(before);
  await expect(ask).toBeVisible();
  await ask.getByRole("button", { name: "Keep editing" }).click();
  await expect(use).toBeVisible();
  await expect(picker).toHaveCount(0);
  expect(await at(page)).toEqual(before);
  const draft = page.locator({
    recording: "main video", review: "#skill-name", channel: "[aria-labelledby=room-setup-title] textarea",
    folder: "[aria-labelledby=room-setup-title] input", "working folder": "input[placeholder$='an absolute path']",
    routine: "[data-new-routine-sheet] textarea",
  }[work]);
  if (work === "recording") await expect(draft).toHaveJSProperty("paused", false);
  else await expect(draft).toHaveValue("Prepare the agenda");
  if (work === "review") {
    await back(page).click();
    await expect(frame(page)).toHaveCount(0);
    await expect(page.getByText("Agenda", { exact: true })).toBeVisible();
    await expect(draft).toHaveValue("Prepare the agenda");
    await act(page, { type: "toggleAppSettings", open: true, section: "models", anchor: "local-models-heading" });
  }
  await use.click();
  await ask.getByRole("button", { name: "Leave without saving" }).click();
  await expect(frame(page)).toHaveCount(0);
  await expect(draft).toHaveCount(0);
  expect(await at(page)).toEqual(["chat", "sable", "t-sable"]);
  await expectModelSearch(page);
});

test("Use with a bot protects a server draft in the floating window", async ({ page }) => {
  await localServer(page);
  await open(page, { on: false });
  await act(page, { type: "toggleAppSettings", open: true, section: "models", anchor: "local-models-heading" });
  const dialog = page.getByRole("dialog", { name: "Settings", exact: true });
  await dialog.getByRole("button", { name: "Add a server" }).click();
  const draft = dialog.getByLabel("Server address", { exact: true });
  await draft.fill("localhost:9000");
  const use = dialog.getByRole("button", { name: "Use with a bot" });
  const picker = page.locator("[data-model-picker-content]");
  const questions: string[] = [];
  page.on("dialog", question => {
    questions.push(question.message());
    void (questions.length === 1 ? question.dismiss() : question.accept());
  });
  await use.click();
  expect(questions).toEqual(["Discard unsaved changes and close settings?"]);
  await expect(draft).toHaveValue("localhost:9000");
  await expect(picker).toHaveCount(0);
  await use.click();
  await expect(dialog).toHaveCount(0);
  await expectModelSearch(page);
});

test("a page that cannot be shown does not take the next one with it", async ({ page }) => {
  await page.route("**/api/local-models", (route) => route.fulfill({ json: {} }));
  await open(page);
  await act(page, { type: "toggleAppSettings", open: true, section: "localModels" });
  await frame(page).getByRole("button", { name: "Local model servers", exact: true }).click();
  const failed = frame(page).getByRole("region", { name: "This didn't open", exact: true });
  await expect(failed.getByRole("heading", { name: "This didn't open", exact: true })).toBeVisible();
  await expect(failed.getByRole("button", { name: "Try again", exact: true })).toBeVisible();
  await choosePage(page, "about");
  await expect(frame(page).getByRole("heading", { level: 1 })).toHaveText("About and updates");
  await expect(failed).toHaveCount(0);
});

test("narrow: the list becomes the page button and nothing is cut off", async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 900 });
  await open(page);
  await settings(page);
  await expect(frame(page).getByRole("navigation", { name: "Murage settings" })).toBeHidden();
  await frame(page).locator("[data-settings-page-select]").selectOption("companion");
  await expect(frame(page).getByRole("heading", { level: 1 })).toHaveText("Your phone");
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
});

for (const skin of ["dark", "light"]) for (const width of [1440, 720]) test(`pictures ${skin} ${width}`, async ({ page }) => {
  test.skip(!shots, "pictures only when SHOTS_DIR is set");
  page.on("console", (line) => { if (line.type() === "error") console.log("CONSOLE", line.text().slice(0, 600)); });
  await page.setViewportSize({ width, height: 900 });
  await open(page, { skin });
  await page.evaluate((value) => document.documentElement.setAttribute("data-skin", value), skin);
  const shot = async (name: string) => { if (name !== "return") { await expect(frame(page)).toBeVisible(); await expect(frame(page).getByText("…", { exact: true })).toHaveCount(0); } await page.waitForTimeout(500); await page.screenshot({ path: join(shots, `${name}-${skin}-${width}.png`) }); };
  await box(page).fill("Looks good. Move the second paragraph up and");
  for (const section of ["overview", "companion", "models", "about"]) { await act(page, { type: "toggleAppSettings", open: true, section }); await shot(section); }
  if (width === 1440) { await page.keyboard.press("Control+f"); await page.keyboard.type("phone"); await shot("search"); await page.keyboard.press("Escape"); }
  await act(page, { type: "toggleSettings", open: true, botId: "sable", intent: { section: "permissions" } });
  await shot("bot");
  await frame(page).locator("[data-settings-bot-cell]").click();
  await shot("chooser");
  await page.keyboard.press("Escape");
  await back(page).click();
  await shot("return");
});

test("N4 a folder cannot become a work root through Settings over a writable project", async ({ page }) => {
  const writes: unknown[] = [];
  await page.addInitScript(() => {
    const box = ((window as unknown as { muragebox?: Record<string, unknown> }).muragebox ??= {});
    box.getPathForFile = (file: File) => `/fixture/${file.name}`;
  });
  await page.route("**/api/bots*", route => route.fulfill({ json: {
    bots: BOTS(), groups: [{ ...ROOM, channelProject: { goal: "Launch", status: "active", startedAt: 1, updatedAt: 1 } }],
    computerControl: {}, tasksEpoch: "E", removed: [], removedGroups: [], roomClock: 1,
  } }));
  await page.route("**/api/groups/office/project", route => route.fulfill({ json: { settings: { revision: 3, workProfile: "auto-in-roots" } } }));
  await page.route("**/api/groups/office/project/work-roots", route => {
    writes.push(route.request().postDataJSON());
    return route.fulfill({ json: {} });
  });
  await open(page, { view: { type: "select", id: "office" } });
  await expect(page.locator("[data-composer-pill] textarea").first()).toBeVisible();
  const drop = (name: string) => page.evaluate(folder => {
    const file = new File([], folder);
    const item = { kind: "file", getAsFile: () => file, webkitGetAsEntry: () => ({ isDirectory: true, name: folder }) };
    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: { types: ["Files"], items: [item], files: [file] } });
    const target = document.querySelector("[data-settings-frame]") ?? document.querySelector("[data-composer-pill]")!;
    return !target.dispatchEvent(event);
  }, name);
  await settings(page);
  expect(await drop("covered")).toBe(true);
  await back(page).click();
  await expect(frame(page)).toHaveCount(0);
  expect(await drop("visible")).toBe(true);
  await expect.poll(() => writes.length).toBeGreaterThan(0);
  expect(writes).toEqual([{ expectedRevision: 3, roots: [{ path: "/fixture/visible" }] }]);
});

test("Keep editing cancels Share transcript before it requests or attaches the transcript", async ({ page }) => {
  await page.addInitScript(() => { (window as unknown as { muragebox: object }).muragebox = { phoneKey: {} }; });
  await page.route("**/api/phone-calls/status", route => route.fulfill({ json: { supported: true, hasCalls: true, keyPresent: false, active: null, olderScheduled: [] } }));
  await page.route("**/api/phone-calls", route => route.fulfill({ json: { calls: [{ id: "recent", status: "ended", transcript: "Meeting notes" }] } }));
  let shares = 0;
  await page.route("**/api/phone-calls/recent/share", route => {
    shares++;
    return route.fulfill({ json: { attachment: { text: "Meeting notes" } } });
  });
  await open(page);
  const words = await typed(page);
  await act(page, { type: "toggleAppSettings", open: true, section: "calls", anchor: "phone-calls-heading" });
  const share = frame(page).getByRole("button", { name: "Share transcript with bot" });
  await share.click();
  await words.ask.getByRole("button", { name: "Keep editing" }).click();
  expect(shares).toBe(0);
  await share.click();
  await words.leave();
  await expect.poll(() => shares).toBe(1);
});

test("Keep editing cancels Open first task before it writes a draft", async ({ page }) => {
  await page.route("**/api/starter-profiles", route => {
    const { action } = route.request().postDataJSON();
    if (action === "catalog") return route.fulfill({ json: { profiles: [{ id: "starter-personal-home", name: "Home helper", outcomes: [], agents: [], routines: [], members: 1 }] } });
    if (action === "preview") return route.fulfill({ json: { summary: { agents: 1, routines: 0 }, missingDependencies: [], scan: { findings: [] } } });
    return route.fulfill({ json: { bots: [bot("fern", "Fern", "green", { recordSeq: ++seq, tasksSeq: seq })] } });
  });
  await open(page);
  const words = await typed(page);
  await act(page, { type: "toggleAppSettings", open: true, section: "botDefaults", anchor: "starter-profiles-heading" });
  for (const name of ["Home helper", "Review profile", "Import starter profile"]) await frame(page).getByRole("button", { name }).click();
  const first = frame(page).getByRole("button", { name: "Open first task" });
  const draft = () => page.evaluate(() => localStorage.getItem("murage-dr2:owner:bot:fern:t-fern"));
  const before = await draft();
  await first.click();
  await words.ask.getByRole("button", { name: "Keep editing" }).click();
  expect(await draft()).toEqual(before);
  await first.click();
  await words.leave();
  await expect.poll(draft).toContain("household tasks");
});

test("fresh desktop opens Settings as a page", async ({ page }) => {
  await page.goto(origin + "/__frame");
  await page.waitForFunction(() => ((window as unknown as { __app?: Probe }).__app?.state.bots.length ?? 0) > 0);
  await act(page, { type: "toggleAppSettings", open: true, section: "general" });
  await expect(page.locator("[data-settings-page=general]")).toBeVisible();
  expect(await frame(page).count()).toBe(1);
});

test("fresh desktop opens the redesigned Overview", async ({ page }) => {
  await page.goto(origin + "/__frame");
  await page.waitForFunction(() => ((window as unknown as { __app?: Probe }).__app?.state.bots.length ?? 0) > 0);
  await act(page, { type: "toggleAppSettings", open: true, section: "overview" });
  await expect(page.locator("[data-settings-page=overview]")).toBeVisible();
  await expect(page.locator("[data-settings-home]")).toHaveCount(1);
});

test("a pasted Flux row opens its account with focus in the empty key field", async ({ page }) => {
  await page.route("**/api/flux-connection", route => route.fulfill({ json: { configured: false, revision: 1, choices: [] } }));
  await open(page);
  await act(page, { type: "toggleAppSettings", open: true, section: "models", anchor: "paste-any-keys" });
  const settings = frame(page);
  const paste = settings.getByLabel("Paste keys to look through", { exact: true });
  await paste.fill("FLUX_API_KEY=" + "sample".repeat(6));
  await settings.getByRole("button", { name: "Look for keys", exact: true }).click();
  await settings.getByRole("button", { name: "Open Flux Router", exact: true }).click();
  const field = settings.getByLabel("Flux Router key", { exact: true });
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("");
  await choosePage(page, "providers");
  await expect(paste).toHaveValue("");
});

async function memoryFixture(page: Page) {
  talks = true;
  let record = { id: "plan", version: 3, scopeId: "scope", scopeKind: "bot", kind: "fact", text: "Meet on Tuesday", assertion: "owner-statement", state: "active", ownerPinned: false, validFrom: 1, validTo: null };
  await page.route("**/api/memory/status", route => route.fulfill({ json: {
    mode: "active", model: { state: "ready", bundled: true }, semantic: { state: "ready", done: 1, total: 1 }, records: { active: 1, candidate: 0, archived: 0, superseded: 0, deleted: 0 }, scopes: [{ id: "scope", kind: "bot", ownerKey: "sable", label: "Sable" }],
    backlog: { pending: 0, deferred: 0, failed: 0, leased: 0 }, deletion: { pending: 0 }, extractors: [], configuration: { extractorInstanceId: null, excludedThreadIds: [] },
  } }));
  await page.route("**/api/memory/action", route => {
    const body = route.request().postDataJSON();
    const json = (answer: object) => route.fulfill({ json: answer });
    switch (body.action) {
      case "notes-list": return route.fulfill({ status: 400, json: { error: "INVALID_MEMORY_ARGUMENTS" } });
      case "list": return json({ records: body.kinds ? [] : [record], scopeIds: ["scope"] });
      case "inspect": return json({ record, lineage: [], evidence: [], earlier: [], correction: null });
      case "correct": record = { ...record, version: record.version + 1, text: body.text }; return json({ record });
      case "learning-history": return json({ events: ["t-old", "t-office", "gone"].map(threadId => ({
        id: threadId, kind: "activated", created_at: 1, record, source: { threadId, messageId: "m9", botName: "Sable" },
      })), nextCursor: null });
      default: return json({ bindings: [], notes: [], waiting: [], items: [], links: [], records: [], subjects: [], total: 0 });
    }
  });
}

for (const way of ["Chat list", "New chat"] as const) test(`Memory correction survives ${way} for the same bot`, async ({ page }) => {
  await memoryFixture(page);
  await page.route("**/api/bots/sable/tasks", route => route.fulfill({ json: { bot: {
    ...BOTS()[0], threadId: "fresh", messages: [], tasks: [{ ...TWO_TALKS[0], threadId: "fresh", title: "Fresh chat" }, ...TWO_TALKS], recordSeq: ++seq, tasksSeq: seq,
  } } }));
  await open(page);
  await chooseFromHeaderMenu(page, "Memory");
  const pane = page.getByTestId("memory-pane");
  await page.setViewportSize(desktopSize);
  await expect(pane).toHaveAttribute("data-place", "beside");
  await pane.getByTestId("memory-filter").click();
  await pane.getByRole("menuitemradio", { name: "Only this chat" }).click();
  await pane.locator("[data-memory-row]").click();
  await pane.getByRole("button", { name: "Change", exact: true }).click();
  const draft = pane.locator("textarea");
  await draft.fill("Meet on Friday");
  const thread = way === "Chat list" ? "t-old" : "fresh";
  const lists: string[] = [];
  page.on("request", request => {
    if (request.url().endsWith("/api/memory/action") && request.postDataJSON().action === "list") lists.push(request.postDataJSON().threadId);
  });
  if (way === "Chat list") {
    await page.getByRole("button", { name: "Chat list", exact: true }).click();
    await page.getByText("Last week", { exact: true }).click();
  } else await page.getByRole("button", { name: "New chat with Sable" }).click();
  await expect.poll(() => at(page)).toEqual(["chat", "sable", thread]);
  expect(await draft.evaluateAll(fields => fields.map(field => (field as HTMLTextAreaElement).value))).toEqual(["Meet on Friday"]);
  await expect.poll(() => lists).toContain(thread);
  const saved = page.waitForRequest(request => request.url().endsWith("/api/memory/action") && request.postDataJSON().action === "correct");
  await pane.getByRole("button", { name: "Save", exact: true }).click();
  expect((await saved).postDataJSON()).toEqual({ action: "correct", id: "plan", version: 3, text: "Meet on Friday" });
  await expect(pane.getByTestId("memory-record-text")).toHaveText("Meet on Friday");
});

test("Memory phone cover takes chat controls out of reach until Close", async ({ page }) => {
  await memoryFixture(page);
  await open(page);
  await chooseFromHeaderMenu(page, "Memory");
  const pane = page.getByTestId("memory-pane");
  await expect(pane.locator("[data-memory-row]")).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(pane).toHaveAttribute("data-place", "phone");
  const chat = page.getByTestId("chat-column");
  await expect(chat).toHaveJSProperty("inert", true);
  await expect(chat).toHaveAttribute("aria-hidden", "true");
  await pane.getByRole("button", { name: "Close", exact: true }).click();
  await expect(chat).not.toHaveAttribute("inert");
  await expect(chat.getByRole("button", { name: "Chat list" })).toBeVisible();
});

async function settingsCorrection(page: Page, on: boolean) {
  await memoryFixture(page);
  await open(page, { on });
  await act(page, { type: "toggleAppSettings", open: true, section: "memory", anchor: "memory-browser-heading" });
  await page.locator("[data-memory-inspect]").click();
  const field = page.locator('#memory-browser-heading textarea[rows="4"]');
  await field.fill("Meet on Friday");
  return field;
}

for (const thread of ["t-old", "t-office"]) test(`Memory history opens ${thread} without losing a correction`, async ({ page }) => {
  const field = await settingsCorrection(page, true);
  await frame(page).locator("#memory-learned-heading").getByRole("button", { name: "See all", exact: true }).click();
  await frame(page).locator('a[href="#open=gone&msg=m9"]').click();
  await expect(frame(page).getByText("This conversation is no longer available.")).toBeVisible();
  await expect(field).toHaveValue("Meet on Friday");
  const link = frame(page).locator(`a[href="#open=${thread}&msg=m9"]`);
  await link.click();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  await expect(frame(page)).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __app: Probe }).__app.state.focusMessage)).toMatchObject({ threadId: thread, messageId: "m9" });
  if (thread === "t-office") expect((await at(page))[1]).toBe("office");
  else {
    await expect.poll(() => at(page)).toEqual(["chat", "sable", "t-old"]);
    expect(posts.filter(path => path === "/api/bots/sable/tasks/t-old")).toHaveLength(1);
  }
  await reopenSettingsCorrection(page);
});

async function reopenSettingsCorrection(page: Page) {
  await act(page, { type: "toggleAppSettings", open: true, section: "memory", anchor: "memory-browser-heading" });
  await page.locator("[data-memory-inspect]").click();
  await expect(page.locator('#memory-browser-heading textarea[rows="4"]')).toHaveValue("Meet on Friday");
}

test("Memory window keeps a correction through Advanced mode without asking", async ({ page }) => {
  await page.setViewportSize(desktopSize);
  await settingsCorrection(page, false);
  let asks = 0;
  page.on("dialog", dialog => { ++asks; return dialog.dismiss(); });
  const mode = page.getByRole("switch", { name: "Advanced settings", exact: true });
  const before = await mode.getAttribute("aria-checked");
  await mode.click();
  expect(asks).toBe(0);
  await expect(mode).toHaveAttribute("aria-checked", before === "true" ? "false" : "true");
  await reopenSettingsCorrection(page);
});

test("Memory launcher load failure offers the standard retry", async ({ page }) => {
  // A desktop preload can request this chunk before the bot is selected.
  const fail = Promise.withResolvers<void>();
  await page.route("**/MemoryLauncher-*.js", async route => { await fail.promise; await route.abort(); });
  await open(page);
  // The first missing chunk reloads the app once. A second failure must offer a retry.
  const reloaded = page.waitForEvent("load");
  await chooseFromHeaderMenu(page, "Memory");
  fail.resolve();
  await reloaded;
  expect(await page.evaluate(() => sessionStorage.getItem("murage-chunk-reload-at"))).not.toBeNull();
  await expect(box(page)).toBeVisible();
  await chooseFromHeaderMenu(page, "Memory");
  const alert = page.locator("[data-chat-header]").getByRole("alert");
  await expect(alert).toBeVisible();
  expect(await alert.getByRole("button").innerText()).toBe("Try again");
  await expect(alert.getByRole("heading", { name: "This didn't open", exact: true })).toBeVisible();
  await expect(alert.getByRole("button", { name: "Try again" })).toBeEnabled();
});

for (const way of ["other bot", "Files", "Close"] as const) test(`Memory draft survives ${way} without a question until discarded`, async ({ page }) => {
  const pane = await panelCorrection(page);
  if (way !== "Close") {
    await page.setViewportSize(desktopSize);
    await expect(pane).toHaveAttribute("data-place", "beside");
  }
  const field = pane.locator("textarea");
  let asks = 0;
  page.on("dialog", dialog => { ++asks; return dialog.dismiss(); });
  if (way === "Files") {
    await page.locator("[data-chat-header]").getByRole("button", { name: /^Open files:/ }).click();
    await expect(page.getByTestId("workspace-pane")).toBeVisible();
    await expect(pane).toBeHidden();
    expect(await field.count()).toBe(1);
    await chooseFromHeaderMenu(page, "Memory");
  } else {
    if (way === "other bot") {
      await page.locator('[data-sidebar-select="moss"]').click();
      await expect.poll(async () => (await at(page))[1]).toBe("moss");
      await expect(field).toHaveCount(0);
      await page.locator('[data-sidebar-bot-row="sable"]').getByText("Sable", { exact: true }).click();
      await expect.poll(async () => (await at(page))[1]).toBe("sable");
    } else {
      await pane.getByRole("button", { name: "Close", exact: true }).click();
      await expect(pane).toHaveCount(0);
      await chooseFromHeaderMenu(page, "Memory");
    }
    await pane.locator("[data-memory-row]").click();
  }
  await expect(field).toHaveValue("Keep the outline");
  await pane.getByRole("button", { name: "Cancel", exact: true }).click();
  await pane.getByRole("button", { name: "Close", exact: true }).click();
  await expect(pane).toHaveCount(0);
  await chooseFromHeaderMenu(page, "Memory");
  await pane.locator("[data-memory-row]").click();
  await pane.getByRole("button", { name: "Change", exact: true }).click();
  await expect(field).toHaveValue("Meet on Tuesday");
  expect(asks).toBe(0);
});

async function panelCorrection(page: Page) {
  await memoryFixture(page);
  await open(page);
  await chooseFromHeaderMenu(page, "Memory");
  const pane = page.getByTestId("memory-pane");
  await pane.locator("[data-memory-row]").click();
  await pane.getByRole("button", { name: "Change", exact: true }).click();
  await pane.locator("textarea").fill("Keep the outline");
  return pane;
}

for (const way of ["Add a skill", "New chat"]) test(`Memory correction allows ${way} for the other same-name bot`, async ({ page }) => {
  const [first, second, ...rest] = BOTS();
  const other = { ...second, name: "Sable", messages: [message("m1", "user", "A different chat")], activeLeafId: "m1" };
  const bots = [first, other, ...rest];
  await page.route(/\/api\/bots(\?.*)?$/, route => route.fulfill({ json: { bots, groups: [], tasksEpoch: "E", removed: [], removedGroups: [] } }));
  const pane = await panelCorrection(page);
  await page.setViewportSize(desktopSize);
  await expect(pane).toHaveAttribute("data-place", "beside");
  let asked = 0;
  page.on("dialog", dialog => { ++asked; return dialog.dismiss(); });
  const row = page.locator('[data-sidebar-bot-row="moss"]');
  if (way === "Add a skill") {
    const skill = { ref: "outline", name: "Outline maker", kind: "collection", description: "Make an outline", verdict: "clean", source: "File", usedBy: [] };
    await page.route(/\/api\/skills(\?.*)?$/, route => route.fulfill({ json: { yours: [skill], library: [], categories: [], libraryReady: true, pagination: { offset: 0, limit: 60, total: 0 } } }));
    await page.route("**/api/skills/outline", route => route.fulfill({ json: { ...skill, text: "Write an outline.", files: [], skipped: [], scan: { verdict: "clean", findings: [] },
      bots: bots.map(bot => ({ botId: bot.id, botName: bot.name, canUseSkills: true, enabled: false })) } }));
    await page.route("**/api/skills/outline/bots/*", route => route.fulfill({ json: { skill } }));
    await row.hover();
    await row.locator("..").getByRole("button", { name: "More actions for Sable" }).click();
    await page.getByText("Add a skill", { exact: true }).click();
    await page.getByRole("button", { name: /^Outline maker/ }).click();
    const grant = page.waitForRequest(request => request.method() === "PUT" && request.url().includes("/api/skills/outline/bots/"));
    await page.getByRole("button", { name: "Add", exact: true }).click();
    const request = await grant;
    expect([new URL(request.url()).pathname, request.postDataJSON()]).toEqual(["/api/skills/outline/bots/moss", { on: true }]);
    await back(page).click();
  } else {
    let created = 0;
    await page.route("**/api/bots/moss/tasks", route => {
      if (route.request().method() === "POST") ++created;
      return route.fulfill({ json: { bot: { ...other, threadId: "fresh", messages: [], tasks: [{ ...other.tasks[0], threadId: "fresh" }, ...other.tasks], recordSeq: ++seq, tasksSeq: seq } } });
    });
    await page.locator('[aria-controls="sidebar-create-options"]').click();
    await page.getByText("New chat", { exact: true }).click();
    await page.locator("#new-chat-moss").click();
    await expect.poll(() => created).toBe(1);
    await expect.poll(() => at(page)).toEqual(["chat", "moss", "fresh"]);
  }
  expect(asked).toBe(0);
  await expect(pane.locator("[data-memory-row]")).toBeVisible();
  await pane.locator("[data-memory-row]").click();
  await expect(pane.getByTestId("memory-record-text")).toHaveText("Meet on Tuesday");
  await selectChief(page, "sable");
  await expect.poll(async () => (await at(page))[1]).toBe("sable");
  await pane.locator("[data-memory-row]").click();
  await expect(pane.locator("textarea")).toHaveValue("Keep the outline");
  await pane.getByRole("button", { name: "Save", exact: true }).click();
  await expect(pane.getByTestId("memory-record-text")).toHaveText("Keep the outline");
  expect(asked).toBe(0);
});

for (const section of ["Memory", "Files"]) test(`Narrow ${section} stays behind Settings`, async ({ page }) => {
  await memoryFixture(page);
  await open(page);
  if (section === "Memory") await chooseFromHeaderMenu(page, "Memory");
  else if (await phoneLayout(page)) await chooseFromHeaderMenu(page, "Open files");
  else await page.locator("[data-chat-header]").getByRole("button", { name: /^Open files:/ }).click();
  const pane = page.getByTestId(section === "Memory" ? "memory-pane" : "workspace-pane");
  await expect(pane).toBeVisible();
  await page.setViewportSize({ width: 900, height: 800 });
  await expect(pane).toHaveCSS("position", "absolute");
  await page.keyboard.press("Control+,");
  await expect(frame(page)).toBeVisible();
  expect(await pane.evaluate(node => {
    const { left, top, width, height } = node.getBoundingClientRect();
    // Hit testing skips inert surfaces even when they paint over the controls.
    const covered = node.closest<HTMLElement>("[data-settings-covered]")!;
    covered.inert = false;
    try { return !!document.elementFromPoint(left + width / 2, top + height / 2)?.closest("[data-settings-frame]"); }
    finally { covered.inert = true; }
  })).toBe(true);
  await back(page).click();
  await expect(frame(page)).toHaveCount(0);
  await expect(pane).toBeVisible();
});

for (const newer of [false, true]) test(`Leaving Memory during Save clears only the submitted draft, newer edit ${newer}`, async ({ page }) => {
  const pane = await panelCorrection(page);
  let release!: () => void;
  const saving = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/memory/action", async route => {
    if (route.request().postDataJSON().action === "correct") await saving;
    await route.fallback();
  });
  const result = page.waitForResponse(response => response.url().endsWith("/api/memory/action") && response.request().postDataJSON()?.action === "correct");
  await pane.getByRole("button", { name: "Save", exact: true }).click();
  await expect(pane.locator("textarea")).toHaveJSProperty("readOnly", true);
  await pane.getByRole("button", { name: "Close", exact: true }).click();
  await expect(pane).toHaveCount(0);
  const reopen = async () => {
    await chooseFromHeaderMenu(page, "Memory");
    await pane.locator("[data-memory-row]").click();
  };
  if (newer) {
    await reopen();
    await expect(pane.locator("textarea")).toHaveValue("Keep the outline");
    await pane.locator("textarea").fill("Keep the updated outline");
  }
  release();
  await (await result).finished();
  if (newer) {
    await pane.getByRole("button", { name: "Close", exact: true }).click();
    await expect(pane).toHaveCount(0);
  }
  await reopen();
  if (newer) await expect(pane.locator("textarea")).toHaveValue("Keep the updated outline");
  else await expect(pane.getByTestId("memory-record-text")).toHaveText("Keep the outline");
});

test("Settings correction refreshes covered Memory and keeps its unsaved text", async ({ page }) => {
  const pane = await panelCorrection(page);
  await page.keyboard.press("Control+,");
  await expect(frame(page)).toBeVisible();
  await choosePage(page, "memory");
  await frame(page).getByRole("button", { name: "Open memory", exact: true }).click();
  await frame(page).locator("[data-memory-inspect]").click();
  await frame(page).getByLabel("Correction text").fill("Meet on Friday");
  await frame(page).getByRole("button", { name: "Save correction", exact: true }).click();
  const records = frame(page).getByRole("list", { name: "Memory records", exact: true });
  await expect(records.getByText("Meet on Friday", { exact: true })).toBeVisible();
  await back(page).click();
  await expect(pane.locator("[data-memory-row]")).toContainText("Meet on Friday");
  await pane.locator("[data-memory-row]").click();
  await expect(pane.locator("textarea")).toHaveValue("Keep the outline");
});

test("O12 V45 V46 CD5 bot settings cover the current chat, guard edits and return focus", async ({ page }) => {
  await open(page);
  await box(page).fill("Keep this draft");
  await act(page, { type: "toggleSettings", open: true, botId: "moss", intent: { section: "identity" } });
  const dialog = page.getByRole("region", { name: "Moss' settings" });
  await expect(dialog).not.toHaveAttribute("aria-modal", "true");
  await expect(page.locator("[data-settings-covered]")).toHaveAttribute("inert", "");
  await expect(dialog.locator("[data-settings-bot-cell]")).toBeVisible();
  expect(await at(page)).toEqual(["chat", "sable", "t-sable"]);
  const field = dialog.getByRole("textbox", { name: "OpenAI image API key" });
  await field.fill("typed");
  page.once("dialog", prompt => prompt.dismiss());
  await page.keyboard.press("Escape");
  await expect(field).toHaveValue("typed");
  page.once("dialog", prompt => prompt.accept());
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(box(page)).toBeFocused();
  await expect(box(page)).toHaveValue("Keep this draft");
  await settings(page);
  if (await phoneLayout(page)) {
    const selector = frame(page).locator("[data-settings-page-select]");
    await expect(selector).toBeVisible();
    await expect(selector).toHaveValue("general");
    await page.setViewportSize(desktopSize);
  }
  await expect(frame(page).getByRole("navigation", { name: "Murage settings" })).toBeVisible();
});

test("O8 V48 V68 the narrow selector is unobstructed on General and Backups", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  await settings(page);
  const selector = frame(page).locator("[data-settings-page-select]");
  for (const section of ["general", "backups"]) {
    await selector.selectOption(section);
    await expect(frame(page).locator(`[data-settings-page="${section}"]`)).toBeVisible();
    expect(await selector.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return rect.top >= document.querySelector("[data-settings-bot-cell]")!.getBoundingClientRect().bottom &&
        document.elementFromPoint(rect.left + 12, rect.top + rect.height / 2) === el;
    })).toBe(true);
  }
  await act(page, { type: "toggleSettings", open: true, botId: "moss", intent: { section: "identity" } });
  const section = frame(page).getByRole("navigation", { name: "Moss' settings" }).getByRole("combobox");
  await expect(section).toBeVisible();
  expect(await section.evaluate(el => el.getBoundingClientRect().top >= document.querySelector("[data-settings-frame] header")!.getBoundingClientRect().bottom)).toBe(true);
});

test("O21 the Grok account opens both payment methods", async ({ page }) => {
  await page.route("**/api/instances", route => route.fulfill({ json: { instances:
    [["grokAgent", "Grok", "subscription"], ["grok", "Grok (API)", "metered"]].map(([driverKind, displayName, billing]) => ({
      instanceId: driverKind, driverKind, displayName, enabled: true, snapshot: { state: "available", authenticated: true, billing },
      models: { default: "fixture", options: [{ id: "fixture", label: "Fixture" }] },
    })),
  } }));
  await open(page);
  await act(page, { type: "toggleAppSettings", open: true, section: "subscriptions" });
  const grok = frame(page).locator("[data-account]").filter({ hasText: "Grok" });
  await expect(grok).toBeVisible();
  await grok.getByText("Grok", { exact: true }).click();
  const inside = grok.locator("[data-account-controls]");
  await expect(inside).toContainText("your subscription");
  await expect(inside).toContainText("your key");
});

for (const part of ["LearnedChip", "InspectLink"]) for (const failure of ["missing", "reset"]) {
  test(`2C3 ${failure} ${part} leaves an unsent message edit alone`, async ({ page }) => {
    await open(page);
    const phone = await phoneLayout(page);
    const sheet = page.getByRole("dialog", { name: "Message actions" });
    const bubble = chat(page).getByText(/^Line 39\./);
    const editMessage = (phone ? sheet : chat(page)).getByRole("button", { name: "Edit message" }).last();
    if (phone) await bubble.tap();
    await editMessage.click();
    const edit = chat(page).locator("textarea");
    await edit.fill("Unsent correction");
    const original = await edit.elementHandle();
    const chip = page.locator("[data-learned-focus=chip]");
    const inspect = page.getByRole("button", { name: "Inspect memory" });
    const entry = { eventId: "tea", replyMessageId: "s40", template: 1, recordId: "drink", recordVersion: 3, text: "Tea at noon." };
    // A live event now triggers a read of the stored reply details.
    await page.route(/\/api\/bots\/sable\/lessons\?threadId=t-sable$/, route => route.fulfill({ json: { chips: [{
      ...entry, kind: "remembered", group: "remembered", state: "active", undoneAt: null,
      actions: { edit: true, undo: false, forget: true, notQuite: false, notExample: false, restorable: false },
    }] } }));
    const remember = () => send({ kind: "learning.remembered", botId: "sable", threadId: "t-sable", ...entry });
    const asset = new RegExp(`/assets/${part}-[^/]+\\.js`);
    const reset = failure === "reset";
    await page.route("**/build-commit.json", route => route.fulfill({ json: { commit: "b".repeat(40) } }));
    await page.route(asset, route => reset
      ? route.request().resourceType() === "script" ? route.abort("connectionreset") : route.continue()
      : part === "LearnedChip" ? route.fulfill({ status: 404 }) : route.fulfill({ contentType: "text/html", body: "<html></html>" }));
    const script = (request: Request) => asset.test(request.url()) && request.resourceType() === "script";
    const failed = Promise.race([
      page.waitForEvent("requestfailed", script),
      page.waitForEvent("requestfinished", script),
      page.waitForRequest(request => request.isNavigationRequest() && request.frame() === page.mainFrame()),
    ]);
    remember();
    if (reset && part === "InspectLink") await page.evaluate(() => {
      Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
      window.dispatchEvent(new Event("offline"));
    });
    if (part === "InspectLink") await chip.click();
    expect((await failed).isNavigationRequest(), "a decoration must never reload the chat").toBe(false);
    await page.waitForTimeout(500); // Observe the settled decoration after React’s deferred Suspense reveal.
    await expect(chat(page).getByRole("status", { name: "Loading" })).toBeHidden();
    expect(await page.evaluate(() => sessionStorage.getItem("murage-chunk-reload-at"))).toBeNull();
    await expect(edit).toHaveValue("Unsent correction");
    expect(await original!.evaluate(el => el.isConnected)).toBe(true);
    expect(await chat(page).getByRole("alert").isVisible()).toBe(false);
    await expect(part === "LearnedChip" ? chip : inspect).toBeHidden();
    if (part === "InspectLink") await expect(chat(page).getByText("Tea at noon.", { exact: true })).toBeVisible();
    await edit.press("End");
    await edit.press("!");
    await expect(edit).toHaveValue("Unsent correction!");
    expect(await original!.evaluate(el => el.isConnected)).toBe(true);

    await page.unroute(asset);
    await open(page);
    if (phone) await bubble.tap();
    await expect(editMessage).toBeVisible();
    if (phone) await page.keyboard.press("Escape");
    remember();
    await chip.click();
    await expect(inspect).toBeVisible();
  });
}

test("O21 repair focuses the chosen Grok payment method", async ({ page }) => {
  await page.route("**/api/instances", route => route.fulfill({ json: { instances:
    [["grokAgent", "Grok"], ["grok", "Grok (API)"]].map(([driverKind, displayName]) => ({
      instanceId: driverKind, driverKind, displayName, enabled: true,
      snapshot: { state: "unavailable", setupAction: "repair", reason: `Repair steps for ${displayName}` },
      models: { default: "fixture", options: [{ id: "fixture", label: "Fixture" }] },
    })),
  } }));
  await open(page);
  await act(page, { type: "toggleAppSettings", open: true, section: "subscriptions" });
  const grok = frame(page).locator("[data-account]").filter({ hasText: "Grok" });
  await grok.getByText("Grok", { exact: true }).click();
  const method = grok.locator("section").filter({ hasText: "Grok (API)" });
  await method.getByRole("button", { name: /repair/i }).first().click();
  await expect(method.getByText("Repair steps for Grok (API)", { exact: true })).toBeFocused();
});

for (const via of ["direct", "preview"]) test(`CB3 restoring a PDF via ${via} replaces the displayed working copy`, async ({ page }) => {
  const scope = { botId: "sable", threadId: "t-sable" }, relativePath = `bill-${via}.pdf`;
  const path = join(files, relativePath), older = pdfOf(["Saved bill"]);
  writeFileSync(path, older);
  const list = await page.request.get(origin + "/api/workspace-files/list", { params: scope });
  const { revision } = (await list.json()).entries.find((entry: { name: string }) => entry.name === relativePath);
  const saved = await page.request.post(origin + "/api/workspace-files/save-version", { data: { scope, relativePath, revision } });
  expect(saved.status()).toBe(201);
  writeFileSync(path, pdfOf(["Working bill"]));
  const storage = join(cache, "data", "artifact-files");
  const access = { owner: true, scopes: [{ ...scope, botName: "Sable", workspaceRoot: files }] };
  await page.route("**/api/artifacts?*", route => route.fulfill({ json: listArtifacts(db!, storage, { ...scope, path: relativePath }, access) }));
  await page.route("**/api/artifacts/*/preview", route => route.fulfill({ json: previewArtifact(db!, storage, new URL(route.request().url()).pathname.split("/")[3]!, access) }));
  await open(page);
  await act(page, { type: "workspacePane", action: { type: "open", scope, relativePath, mode: "preview" } });
  const pdf = page.getByTestId("workspace-pdf-preview");
  await expect(pdf).toContainText("Working bill");
  await page.getByRole("button", { name: /Older versions/ }).click();
  const versions = page.getByTestId("workspace-older-versions");
  const preview = page.getByRole("region", { name: "File preview" });
  if (via === "preview") await versions.getByRole("button", { name: /Open the version/ }).click();
  await (via === "preview" ? preview : versions).getByRole("button", { name: "Restore", exact: true }).click();
  await expect.poll(() => readFileSync(path).equals(older)).toBe(true);
  if (via === "preview") {
    await expect(preview.getByRole("status")).toContainText("restored");
    await page.getByTestId("workspace-pane-list").filter({ visible: true }).click();
  }
  await expect(pdf).toBeVisible();
  await expect(pdf).toContainText("Saved bill");
});

test("sending below the setup brief returns to the end and bot replies respect scrollback", async ({ page }, testInfo) => {
  await open(page);
  const pane = page.getByTestId("chat-scroll");
  await expect(box(page)).toBeVisible();
  const post = (line: object) => send({ kind: "message", threadId: "t-sable", message: line, recordSeq: ++seq });
  post(message("n101", "bot", "An example morning brief", { parentId: tail(), kind: "options",
    card: { title: "Setup", options: [], setup: { step: "flux", variant: "key", key: "flux:key", settled: true } } }));
  const read = async () => {
    await pane.hover();
    await page.mouse.wheel(0, -900);
    await expect(page.getByRole("button", { name: /Jump to latest/ })).toBeVisible();
  };
  await expect(pane.locator('[data-row="n101"]')).toBeAttached();
  await read();
  await page.route("**/api/bots/sable/messages", async route => {
    const { text, sendId } = route.request().postDataJSON();
    const line = message("n102", "user", text, { sendId, origin: "desktop", parentId: "n101" });
    post(line);
    await route.fulfill({ status: 202, json: { message: line } });
  });
  await box(page).fill("Please start");
  if (testInfo.project.name === "mobile") await page.getByRole("button", { name: "Send message", exact: true }).tap();
  else await box(page).press("Enter");
  await expect(box(page)).toHaveValue("");
  await expect.poll(() => pane.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(4);
  await expect(pane.locator('[data-row="n102"]')).toBeInViewport();
  await read();
  const top = await pane.evaluate(el => el.scrollTop);
  post(message("n103", "bot", "Here is the report", { parentId: "n102" }));
  await expect(pane.getByText("Here is the report", { exact: true })).toBeAttached();
  expect(await pane.evaluate(el => el.scrollTop)).toBe(top);
});

test("the header checks a missing local model's server after startup", async ({ page }) => {
  await page.route("**/api/bots?*", async route => {
    const data = await (await route.fetch()).json();
    data.bots[0].modelSelection = { instanceId: "fixture", model: testedModel };
    await route.fulfill({ json: data });
  });
  let probes = 0;
  let finish!: () => void;
  const ready = new Promise<void>(resolve => { finish = resolve; });
  await page.route("**/api/local-models/servers/srv_fixture01", async route => {
    probes++;
    await ready;
    await route.fulfill({ json: { status: "running", label: "Local report server" } });
  });
  await open(page);
  const chip = page.getByRole("button", { name: /Thread model:/ });
  await expect(chip).toHaveAccessibleName("Thread model: local-model · Checking…");
  await expect(chip.getByText("local-model · Checking…", { exact: true })).toBeVisible();
  finish();
  await expect(chip).toHaveAccessibleName("Thread model: local-model · Local report server");
  await expect(chip.getByText("local-model · Local report server", { exact: true })).toBeVisible();
  expect(probes).toBe(1);
});

test("the level hint names the Full access button it points to", async ({ page }) => {
  await page.route("**/api/bots?*", async route => {
    const data = await (await route.fetch()).json();
    Object.assign(data.bots[0], { autoApprove: true, fullAccess: true });
    Object.assign(data.bots[0].tasks[0], { autoApprove: true, fullAccess: true });
    await route.fulfill({ json: data });
  });
  await open(page);
  const chip = page.locator('[data-coach="level-chip"]');
  await expect(chip).toHaveText("Full access");
  const hint = page.locator("[data-coach-mark]");
  await expect(hint).toBeVisible();
  await expect(hint).toContainText("Full access");
  await expect(hint).not.toContainText("Auto");
});

for (const language of ["en", "de", "es", "fr", "hi", "ja", "pt-BR", "zh"]) test(`the Web, images and built-in tools label fits in two lines in ${language}`, async ({ page }) => {
  await page.route("**/api/config", async route => {
    const config = await (await route.fetch()).json();
    await route.fulfill({ json: { ...config, language } });
  });
  await open(page);
  await expect(page.locator("html")).toHaveAttribute("lang", language);
  await act(page, { type: "toggleAppSettings", open: true, section: "general" });
  const label = frame(page).locator('[data-settings-section="tools"] span');
  for (const width of [1440, 1000]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(label).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    expect(await label.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight &&
      el.clientHeight <= 2 * parseFloat(getComputedStyle(el).lineHeight) + 1 && el.clientHeight <= el.parentElement!.clientHeight), String(width)).toBe(true);
  }
});

test("Open in a room shows the saved file contents", async ({ page }) => {
  const id = "0f1e2d3c-4b5a-4968-8776-655443322110";
  const artifact = { id, name: "notes.txt", filename: "notes.txt", relativePath: "notes.txt", kind: "text", bytes: 11,
    botId: "sable", threadId: ROOM.threadId, sourceState: "current", savedState: "available" };
  const row = message("file1", "bot", "Saved file: notes.txt", { actorKind: "murage", artifactIds: [id] });
  await page.route(/\/api\/bots(\?.*)?$/, route => route.fulfill({ json: {
    bots: BOTS(), groups: [{ ...ROOM, messages: [row] }], tasksEpoch: "E", removed: [], removedGroups: [],
  } }));
  await page.route(`**/api/artifacts/${id}`, route => route.fulfill({ json: { artifact } }));
  await page.route(`**/api/artifacts/${id}/preview`, route => route.fulfill({ json: { artifact, mode: "text", content: "Three pears" } }));
  await open(page, { view: { type: "select", id: ROOM.id } });
  await page.locator(`[data-artifact-id="${id}"]`).getByRole("button", { name: "Open", exact: true }).click();
  await expect(page.getByRole("region", { name: "File preview" })).toContainText("Three pears");
});

test("R5 Chrome can be added later, connects only on press, and reports the live extension", async ({ page }) => {
  let connected = false;
  const calls: unknown[] = [];
  await page.route("**/api/browser-extension/setup", route => {
    if (route.request().method() === "POST") {
      calls.push(route.request().postDataJSON());
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({ json: { connected, extensionBuild: "release", storeUrl: "https://chromewebstore.google.com/detail/fixture" } });
  });
  const button = (name: string) => frame(page).getByRole("button", { name, exact: true });
  const enter = async () => {
    await act(page, { type: "toggleAppSettings", open: true, section: "browser" });
    await expect(frame(page).getByRole("heading", { name: "Browser", exact: true, level: 1 })).toBeVisible();
  };
  await open(page);
  await act(page, { type: "toggleAppSettings", open: true, section: "browser", anchor: "browser-extension-heading" });
  const extension = frame(page).locator("#browser-extension-heading");
  await expect(extension).toBeFocused();
  const offer = extension.getByRole("region", { name: "Murage for Chrome", exact: true });
  await expect(offer.getByRole("button", { name: "Add Murage for Chrome", exact: true })).toBeVisible();
  await expect(offer.getByText("The built-in browser works without it.")).toBeVisible();
  await offer.getByRole("button", { name: "Add Murage for Chrome", exact: true }).click();
  await expect(button("I’ve added it")).toHaveCount(1);
  await expect(offer.getByRole("button", { name: "I’ve added it", exact: true })).toBeVisible();
  await button("Not now").click();
  await expect(offer).toHaveCount(0);
  await page.reload();
  await page.waitForFunction(() => ((window as unknown as { __app?: Probe }).__app?.state.bots.length ?? 0) > 0);
  await enter();
  await expect(offer).toHaveCount(0);
  await button("Add Murage for Chrome").click();
  expect(calls).toEqual([{ action: "open-store" }, { action: "open-store" }]);
  await expect(button("Connect my browser")).toHaveCount(0);
  await button("I’ve added it").click();
  await expect(button("Connect my browser")).toBeVisible();
  await frame(page).getByLabel("Browser to connect").selectOption("edge");
  await button("Connect my browser").click();
  expect(calls).toEqual([{ action: "open-store" }, { action: "open-store" }, { action: "connect", browser: "edge" }]);
  await expect(frame(page).getByText("Open Murage for Chrome from your browser’s toolbar.", { exact: true })).toBeVisible();
  connected = true;
  await expect(frame(page).getByText("The browser extension is connected.", { exact: true })).toBeVisible();
  await expect(button("Connect my browser")).toHaveCount(0);
});

test("R5 Chrome recognizes a previously connected browser after an upgrade", async ({ page }) => {
  const bots = BOTS().map(entry => entry.id === "moss" ? { ...entry, browserExtensionProfileId: "fixture-profile" } : entry);
  await page.route(/\/api\/bots(\?.*)?$/, route => route.fulfill({ json: { bots, groups: [ROOM], tasksEpoch: "E", removed: [], removedGroups: [] } }));
  await page.route("**/api/browser-extension/setup", route => route.fulfill({ json: { connected: false, extensionBuild: "release", storeUrl: "https://chromewebstore.google.com/detail/fixture" } }));
  await open(page);
  await act(page, { type: "toggleAppSettings", open: true, section: "browser" });
  await expect(frame(page).getByRole("button", { name: "Connect my browser" })).toBeVisible();
  await expect(frame(page).getByRole("button", { name: "Add Murage for Chrome" })).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => localStorage.getItem("murage.settings.chrome"))).toBe("added");
});

async function r5DeviceBridge(page: Page) {
  await page.addInitScript(() => {
    const device = { id: "shared-device", name: "Robin’s device", createdAt: Date.now() - 3_600_000, lastSeenAt: Date.now() - 60_000, cloudDesktopAccess: true };
    let state = {
      enabled: true, keepAwake: false, devices: [device],
      browser: { scheme: "https", host: "fixture.tailnet.ts.net", port: 443 },
      tailnetName: "fixture.tailnet.ts.net",
      endpoints: [{ kind: "tailnet", url: "http://fixture.tailnet.ts.net:4050", priority: 1 }],
      port: 4050,
      remoteAccess: { on: true, desired: true, url: "https://fixture.tailnet.ts.net", available: true, reason: null, problem: null },
      pairing: null as null | { code: string; token: string; expiresAt: number },
    };
    (window as unknown as { muragebox: object }).muragebox = {
      browser: {},
      companion: {
        state: async () => state,
        remoteAccess: async (on: boolean) => { state = { ...state, remoteAccess: { ...state.remoteAccess, on } }; return state; },
        refreshTailscale: async () => state,
        pairing: async (open: boolean) => {
          state = { ...state, pairing: open ? { code: "482715", token: `murage_pair_${"T".repeat(43)}`, expiresAt: Date.now() + 60_000 } : null };
          return state;
        },
        revoke: async (id: string) => { state = { ...state, devices: state.devices.filter(each => each.id !== id) }; return state; },
        onState: () => () => {},
      },
    };
  });
}

test("R5 both device pages show the same removal and laptop opens the browser code", async ({ page }) => {
  await r5DeviceBridge(page);
  await open(page);
  await settings(page);
  await choosePage(page, "companion");
  const scope = frame(page);
  const stores = [
    ["Murage in the App Store", "https://apps.apple.com/us/app/murage/id6819307142"],
    ["Murage on Google Play", "https://play.google.com/store/apps/details?id=com.murage.mobile"],
  ];
  for (const [label, address] of stores) {
    const store = scope.getByRole("link", { name: label, exact: true });
    await expect(store).toHaveAttribute("href", address);
    const markup = renderToStaticMarkup(createElement(QRCodeSVG, { value: address, size: 80, level: "M", marginSize: 4 }));
    const modules = await page.evaluate(svg => new DOMParser().parseFromString(svg, "image/svg+xml").querySelector("path:last-child")?.getAttribute("d"), markup);
    expect(modules).toBeTruthy();
    await expect(store.locator("..").locator("svg path").last()).toHaveAttribute("d", modules!);
  }
  await expect(scope.getByRole("switch", { name: "Can view and control a bot's computer: Robin’s device" })).toBeChecked();
  await choosePage(page, "remote");
  await expect(scope.getByRole("link", { name: stores[0]![0] })).toHaveCount(0);
  await scope.getByRole("button", { name: "Show the code", exact: true }).click();
  await expect(scope.getByText("482715", { exact: true })).toBeVisible();
  // The address stands in the step to follow and in the box that shows the code.
  await expect(scope.locator("[data-copy-value=address]")).toHaveText(["https://fixture.tailnet.ts.net", "https://fixture.tailnet.ts.net"]);
  await scope.getByRole("button", { name: "Done", exact: true }).click();
  const remove = scope.getByRole("button", { name: "Remove Robin’s device", exact: true });
  await remove.click();
  const confirm = scope.getByRole("alertdialog", { name: /Robin/ });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: /Remove/ }).click();
  await expect(remove).toHaveCount(0);
  await choosePage(page, "companion");
  await expect(remove).toHaveCount(0);
});

test("R5 old row links move to their owning page and preserve separate browser and computer controls", async ({ page }) => {
  await page.route("**/api/local-computer", route => route.fulfill({ json: VM }));

  await open(page);
  await act(page, { type: "toggleAppSettings", open: true, section: "computer", anchor: "browser-settings-heading" });
  await expect(frame(page).locator("#browser-settings-heading")).toBeVisible();
  await expect(frame(page).getByRole("heading", { level: 1 })).toHaveText("Browser");
  await expect(frame(page).locator("#computer-settings-heading")).toHaveCount(0);
  await choosePage(page, "computer");
  await expect(frame(page).locator("#default-computer-heading")).toBeVisible();
  await expect(frame(page).locator("#browser-settings-heading")).toHaveCount(0);
  await act(page, { type: "toggleAppSettings", open: true, section: "about", anchor: "health-heading" });
  await expect(frame(page).locator("#health-heading")).toBeVisible();
  await expect(frame(page).getByRole("heading", { level: 1 })).toHaveText("Health and repair");
  await act(page, { type: "toggleAppSettings", open: true, section: "channels" });
  await expect(frame(page).locator("#telegram-settings-title:focus-within")).toBeVisible();
});

for (const skin of ["dark", "light"]) for (const width of [1440, 1024, 720]) test(`R5 ${skin} device settings fit at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await r5DeviceBridge(page);
  await page.route("**/api/browser-extension/setup", route => route.fulfill({ json: { connected: false, extensionBuild: "release", storeUrl: "https://chromewebstore.google.com/detail/fixture" } }));
  await open(page, { skin, mode: "simple" });
  await page.evaluate(value => document.documentElement.dataset.skin = value, skin);
  await settings(page);
  for (const [section, anchor] of [["browser", "browser-settings-heading"], ["computer", "default-computer-heading"], ["companion", "companion-heading"], ["remote", "remote-pairing-heading"]]) {
    await choosePage(page, section!);
    await expect(frame(page).locator(`#${anchor}`)).toBeVisible();
    if (section === "browser") await expect(frame(page).getByRole("button", { name: "Not now", exact: true })).toBeVisible();
    const excess = await frame(page).evaluate(node => Math.max(node.scrollWidth - node.clientWidth, ...Array.from(node.querySelectorAll<HTMLElement>("[data-settings-page-body], [data-settings-scroll], nav")).map(each => each.scrollWidth - each.clientWidth)));
    expect(excess, section).toBeLessThanOrEqual(1);
    const lowContrast = await frame(page).evaluate(node => {
      const context = document.createElement("canvas").getContext("2d")!;
      context.canvas.width = context.canvas.height = 1;
      const color = (css: string) => {
        context.clearRect(0, 0, 1, 1);
        context.fillStyle = css;
        context.fillRect(0, 0, 1, 1);
        return Array.from(context.getImageData(0, 0, 1, 1).data);
      };
      const blend = (front: number[], back: number[]) => front.slice(0, 3).map((value, index) => (value * front[3]! + back[index]! * (255 - front[3]!)) / 255).concat(255);
      const light = (rgb: number[]) => rgb.slice(0, 3).reduce((sum, channel, index) => {
        const v = channel / 255;
        return sum + (v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4) * [.2126, .7152, .0722][index]!;
      }, 0);
      const background = (element: Element): number[] => {
        const bg = color(getComputedStyle(element).backgroundColor);
        return bg[3] === 255 || !element.parentElement ? bg : blend(bg, background(element.parentElement));
      };
      return Array.from(node.querySelectorAll<HTMLElement>("[data-settings-page-body] h1, [data-settings-page-body] h2, [data-settings-page-body] p, [data-settings-page-body] button, [data-settings-page-body] label"))
        .filter(element => element.checkVisibility() && !element.matches(":disabled") && element.textContent?.trim() && !element.children.length)
        .map(element => {
          const bg = background(element), a = light(bg), b = light(blend(color(getComputedStyle(element).color), bg));
          return { text: element.textContent!.trim().slice(0, 50), ratio: (Math.max(a, b) + .05) / (Math.min(a, b) + .05) };
        }).filter(result => result.ratio < 4.5);
    });
    expect(lowContrast, section).toEqual([]);
    if (shots && width !== 1024) await page.screenshot({ path: join(shots, `real-${section}-${skin}-${width}.png`) });
  }
});


test("R5 search can open Slack setup without losing a Discord draft", async ({ page }) => {
  await page.addInitScript(() => { (window as unknown as { muragebox: object }).muragebox = { browser: {}, setCredential: async () => ({}) }; });
  await page.route(/\/api\/(discord|slack)\/status$/, route => route.fulfill({ json: { state: "idle", configured: false, appConfigured: false, botConfigured: false, paired: false, enabled: false, requiresRevoke: false, busy: false, pending: 0, uncertain: 0, rejected: 0, needsReview: 0, error: null, nextRetryAt: null } }));
  await open(page, { mode: "simple" });
  await settings(page);
  await choosePage(page, "messaging");
  const scope = frame(page);
  await scope.getByRole("button", { name: "Set up Discord", exact: true }).click();
  const field = scope.locator('input[name="discord-bot-token"]');
  await field.fill("unsaved fixture");
  await expect(field).toHaveValue("unsaved fixture");
  const search = scope.getByRole("searchbox", { name: "Search settings" });
  await search.fill("Private Slack app setup");
  const result = scope.locator('[data-settings-result="channels.slack-setup"]');
  await expect(result).toBeVisible();
  await result.click();
  await expect(scope.locator("#slack-app-setup-heading")).toBeVisible();
  await expect(field).toHaveValue("unsaved fixture");
});


test("R5 Computer Stop waits for the receipt and reports an unconfirmed stop", async ({ page }) => {
  let requests = 0;
  await page.route("**/api/local-computer/interrupt", route => {
    requests += 1;
    return route.fulfill({ json: requests === 1 ? { ok: false, stopped: [], failed: [{ botId: "sable", threadId: "t-sable" }] } : { ok: true, stopped: requests === 2 ? [{ botId: "sable", threadId: "t-sable" }] : [] } });
  });
  await open(page, { mode: "simple" });
  await settings(page);
  await choosePage(page, "computer");
  const row = frame(page).locator("#computer-stop-heading");
  const stop = row.getByRole("button", { name: "Stop now", exact: true });
  await stop.focus();
  await expect(stop).toBeFocused();
  expect(requests).toBe(0);
  await stop.press("Enter");
  await expect(row.getByRole("alert")).toContainText("couldn’t confirm");
  await expect(row.getByRole("status")).toHaveCount(0);
  await stop.press("Enter");
  await expect(row.getByRole("status")).toContainText("Stopped tasks");
  await stop.press("Enter");
  await expect(row.getByRole("status")).toContainText("No tasks were using");
  expect(requests).toBe(3);
});

for (const skin of ["dark", "light"]) test(`R5 German device settings fit at 720px in ${skin}`, async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 900 });
  await r5DeviceBridge(page);
  await page.route("**/api/config", async route => {
    const config = await (await route.fetch()).json();
    await route.fulfill({ json: { ...config, language: "de" } });
  });
  await page.route("**/api/browser-extension/setup", route => route.fulfill({ json: { connected: false, extensionBuild: "release", storeUrl: "https://chromewebstore.google.com/detail/fixture" } }));
  await open(page, { skin, mode: "simple" });
  await expect(page.locator("html")).toHaveAttribute("lang", "de");
  await page.evaluate(value => document.documentElement.dataset.skin = value, skin);
  await act(page, { type: "toggleAppSettings", open: true, section: "general" });
  await expect(frame(page).getByRole("heading", { level: 1 })).toHaveText("Allgemein");
  for (const [section, title, firstRow] of [
    ["browser", "Browser", "Nicht jetzt"],
    ["computer", "Computer", "Ein neuer Bot arbeitet auf"],
    ["companion", "Dein Handy", "Dieser Computer ist für dein Handy bereit"],
    ["remote", "Deine anderen Computer", "Öffne die Adresse auf dem Laptop im Browser"],
  ] as const) {
    await choosePage(page, section);
    await expect(frame(page).getByRole("heading", { level: 1 })).toHaveText(title);
    await expect(frame(page).getByText(firstRow, { exact: true })).toBeVisible();
    if (section === "browser") {
      await frame(page).getByRole("button", { name: "7 Bots", exact: true }).click();
      await expect(frame(page).getByRole("switch", { name: /Darf deinen Browser verwenden/ }).first()).toBeVisible();
    }
    const excess = await frame(page).evaluate(node => Math.max(node.scrollWidth - node.clientWidth, ...Array.from(node.querySelectorAll<HTMLElement>("[data-settings-page-body], [data-settings-scroll], nav")).map(each => each.scrollWidth - each.clientWidth)));
    expect(excess, section).toBeLessThanOrEqual(1);
    if (shots) await page.screenshot({ path: join(shots, `real-${section}-de-${skin}-720.png`) });
  }
});

test("R5 opens the first live controls on Flux Router and Rules", async ({ page }) => {
  await open(page, { mode: "advanced" });
  await settings(page);
  await choosePage(page, "models");
  await expect(frame(page).getByRole("heading", { level: 1 })).toHaveText("Flux Router");
  await expect(frame(page).locator("#flux-router-heading")).toBeVisible();
  await choosePage(page, "rules");
  await expect(frame(page).getByRole("heading", { level: 1 })).toHaveText("Rules for every bot");
  const rules = frame(page).locator("#house-rules-heading");
  await rules.getByRole("button", { name: "Edit rules", exact: true }).click();
  await expect(rules.getByRole("textbox")).toBeVisible();
});

async function openSkillsFixture(page: Page) {
  const skill = (name: string, verdict: "clean" | "review" | "blocked" = "clean") => ({
    ref: `collection:${name}`, name, kind: "collection", description: "Plan the day", source: "Imported",
    verdict, usedBy: [], text: "Write a short plan.", files: ["SKILL.md"], skipped: [],
    scan: { verdict, findings: [], contentHash: "fixture" },
  });
  const original = skill("day-plan");
  const other = { ...skill("weekly-plan"), ref: "library:weekly-plan", kind: "library", source: "Library", category: "Writing" };
  const copy = skill("day-plan-copy");
  const installed = new Set<string>();
  const network = { detail: "up" as "up" | "down", hold: null as Promise<void> | null, bulk: "answers" as "answers" | "lost" | "unknown", saves: [] as unknown[] };
  const skills = [original, skill("needs-review", "review"), skill("blocked-skill", "blocked")];
  const op = { opId: "fixture-operation", on: true, skills: [original.ref],
    pairs: [{ skill: original.ref, botId: "sable", botName: "Sable", state: "on" }] };
  await page.route("**/api/skills**", async route => {
    const url = new URL(route.request().url());
    const path = decodeURIComponent(url.pathname);
    const json = (body: unknown) => route.fulfill({ json: body });
    if (path === "/api/skills") return json({ builtins: [], yours: skills, library: [] });
    if (path === "/api/skills/taught") return json({ skills: [{ id: "recording", name: "Recorded skill" }] });
    if (path === "/api/skills/query") {
      const q = url.searchParams.get("q") ?? "";
      const show = url.searchParams.get("show");
      const yours = skills.filter(row => row.name.includes(q) && (show !== "onBots" || installed.has(row.ref)));
      const rows = show !== "mine" && show !== "onBots" && other.name.includes(q) ? [other] : [];
      return json({ rid: url.searchParams.get("rid"), rows, yours, total: rows.length, facets: [], next: null });
    }
    if (path === `/api/skills/${original.ref}/duplicate`) {
      skills.push(copy);
      return json({ skill: copy });
    }
    if (path === "/api/skills/bulk") {
      installed.add(original.ref);
      if (network.bulk === "lost") return route.fulfill({ status: 502, json: { error: "The answer was lost." } });
      return json({ op: network.bulk === "unknown" ? { ...op, pairs: [{ ...op.pairs[0], state: "unknown" }] } : op });
    }
    if (path === "/api/skills/collection/day-plan" && route.request().method() === "PUT") {
      const saved = route.request().postDataJSON();
      network.saves.push(saved);
      original.text = saved.body;
      return json({ skill: original, needsLook: [], failed: [] });
    }
    if (path === "/api/skills/bulk/fixture-operation/undo") {
      installed.delete(original.ref);
      return json({ op: { ...op, opId: "fixture-undo", undoOf: op.opId, on: false, pairs: [{ ...op.pairs[0], state: "off" }] } });
    }
    const row = [other, ...skills].find(row => path === `/api/skills/${row.ref}` || path === `/api/skills/${row.ref}/bots/sable`);
    if (!row) return route.fulfill({ status: 404, json: { error: "Unknown fixture path" } });
    if (route.request().method() === "GET") await network.hold;
    if (network.detail === "down" && route.request().method() === "GET") return route.fulfill({ status: 503, json: { error: "This skill couldn't be read." } });
    if (route.request().method() === "PUT") {
      if (route.request().postDataJSON().on) installed.add(row.ref);
      else installed.delete(row.ref);
    }
    return json({ ...row, bots: [{ botId: "sable", botName: "Sable", canUseSkills: true, enabled: installed.has(row.ref) }] });
  });
  await open(page);
  await settings(page);
  await choosePage(page, "skills");
  await frame(page).getByRole("button", { name: /^All \d/ }).click();
  await expect(frame(page).getByRole("button", { name: "Bots with day-plan", exact: true })).toBeVisible();
  return { installed, original, copy, network };
}

for (const exit of ["another skill", "Settings search", "import", "editor close", "Settings page", "Settings close", "narrow then close"] as const) {
  test(`Skills repair: keeps the rich draft on cancel from ${exit}`, async ({ page }) => {
    await openSkillsFixture(page);
    const body = frame(page);
    await body.getByRole("button", { name: "Bots with day-plan", exact: true }).click();
    await body.getByRole("button", { name: "Edit", exact: true }).click();
    const draft = body.getByRole("textbox", { name: "Instructions" });
    await draft.press("End");
    await page.keyboard.type(" Keep the draft.");
    await expect(draft).toContainText("Keep the draft.");

    if (exit === "narrow then close") {
      await page.setViewportSize({ width: 1100, height: 900 });
      await expect(body.getByRole("button", { name: "Bots with weekly-plan", exact: true })).toBeHidden();
      await expect(draft).toContainText("Keep the draft.");
      await expect(page.getByRole("alertdialog")).toHaveCount(0);
    }
    const leave = async () => {
      if (exit === "another skill") await body.getByRole("button", { name: "Bots with weekly-plan", exact: true }).click();
      else if (exit === "Settings search") {
        await body.getByRole("searchbox", { name: "Search settings" }).fill("weekly-plan");
        await body.getByRole("button", { name: "weekly-plan Skills Open", exact: true }).click();
      } else if (exit === "import") {
        await body.getByRole("button", { name: "Add a skill" }).click();
        await page.getByRole("menuitem", { name: "Import a file" }).click();
      } else if (exit === "Settings page") await choosePage(page, "general");
      else if (exit === "Settings close") await back(page).click();
      else await body.getByRole("button", { name: "Back to the skill" }).click();
    };
    const dialog = page.getByRole("alertdialog", { name: "Leave without saving?" });
    await leave();
    await expect(dialog, exit).toBeVisible();
    await dialog.getByRole("button", { name: "Keep editing" }).click();
    await expect(draft).toContainText("Keep the draft.");
    await leave();
    await dialog.getByRole("button", { name: "Leave without saving" }).click();
    await expect(draft).toHaveCount(0);
    if (exit === "another skill" || exit === "Settings search") await expect(body.getByRole("heading", { name: "weekly-plan" })).toBeVisible();
    else if (exit === "import") await expect(body.getByText("Drop a skill's file, folder or zip here")).toBeVisible();
    else if (exit === "Settings page") await expect(body.getByRole("heading", { name: "General" })).toBeVisible();
    else if (exit === "Settings close") await expect(body).toHaveCount(0);
    else await expect(body.getByRole("heading", { name: "day-plan" })).toBeVisible();
  });
}

test("Skills repair: reopening the original after Duplicate assigns only the original", async ({ page }) => {
  const { installed, original, copy } = await openSkillsFixture(page);
  const body = frame(page);
  const originalBots = body.getByRole("button", { name: "Bots with day-plan", exact: true });
  await originalBots.click();
  await body.getByRole("button", { name: "Duplicate" }).click();
  await expect(body.getByRole("heading", { name: copy.name })).toBeVisible();
  await originalBots.click();
  await body.getByRole("group", { name: "Use with" }).getByRole("switch", { name: /with Sable/ }).click();
  await expect.poll(() => [...installed]).toEqual([original.ref]);
  await expect(body.getByRole("switch", { name: "Stop using day-plan with Sable" })).toBeChecked();
  await body.getByRole("button", { name: "Bots with day-plan-copy" }).click();
  await expect(body.getByRole("switch", { name: "Use day-plan-copy with Sable" })).not.toBeChecked();
});

for (const operation of ["bulk assignment", "Undo"] as const) {
  test(`Skills repair: the open reader follows ${operation}`, async ({ page }) => {
    await openSkillsFixture(page);
    const body = frame(page);
    await body.getByRole("checkbox", { name: "Select day-plan", exact: true }).check();
    await body.getByRole("checkbox", { name: "Sable" }).check();
    const assign = body.getByRole("button", { name: "Apply to 1 bot" });
    const undo = body.getByRole("button", { name: "Undo", exact: true });
    const undoing = operation === "Undo";
    if (undoing) {
      await assign.click();
      await expect(undo).toBeVisible();
    }
    await body.getByRole("button", { name: "Bots with day-plan", exact: true }).click();
    const membership = body.getByRole("group", { name: "Use with" }).getByRole("switch", { name: /with Sable/ });
    await expect(membership).toBeChecked({ checked: undoing });
    await (undoing ? undo : assign).click();
    await expect(membership).toBeChecked({ checked: !undoing });
  });
}

/** Edits day-plan with the list beside it, day-plan and Sable already ticked in the list. */
async function draftBesideList(page: Page) {
  const fixture = await openSkillsFixture(page);
  const body = frame(page);
  await body.getByRole("checkbox", { name: "Select day-plan", exact: true }).check();
  await body.getByRole("checkbox", { name: "Sable" }).check();
  await body.getByRole("button", { name: "Bots with day-plan", exact: true }).click();
  await body.getByRole("button", { name: "Edit", exact: true }).click();
  const draft = body.getByRole("textbox", { name: "Instructions" });
  await draft.press("End");
  await page.keyboard.type(" Keep the draft.");
  await expect(draft).toHaveText("Write a short plan. Keep the draft.");
  const stale = body.getByText("Couldn't refresh this skill. What you see here may be out of date.");
  // The quiet line, or the full error page that belongs to a skill that never loaded.
  const refreshFailed = stale.or(body.getByText("This skill couldn't be read."));
  return { ...fixture, body, draft, stale, refreshFailed, assign: body.getByRole("button", { name: "Apply to 1 bot" }) };
}

for (const operation of ["Apply", "retry after a lost answer", "retry of an unknown choice", "Undo"] as const) {
  test(`Skills repair: a failed refresh after ${operation} keeps the draft and Save keeps the new membership`, async ({ page }) => {
    const { body, draft, assign, stale, refreshFailed, network, installed, original } = await draftBesideList(page);
    const undoing = operation === "Undo";
    if (operation !== "Apply") {
      network.bulk = operation === "retry after a lost answer" ? "lost" : operation === "Undo" ? "answers" : "unknown";
      await assign.click();
      await expect(body.getByRole("button", { name: undoing ? "Undo" : "Try again", exact: true })).toBeVisible();
      network.bulk = "answers";
    }
    await expect(draft).toHaveText("Write a short plan. Keep the draft.");
    const before = await draft.innerHTML();
    network.detail = "down";
    const failed = page.waitForResponse(response => response.status() === 503);
    await (operation === "Apply" ? assign : body.getByRole("button", { name: undoing ? "Undo" : "Try again", exact: true })).click();
    await failed;
    await expect(refreshFailed).toBeVisible();
    await expect(draft).toHaveCount(1);
    expect(await draft.innerHTML()).toBe(before);
    await expect(stale).toBeVisible();
    await expect(body.getByRole("button", { name: "Back to the skill" })).toBeVisible();

    network.detail = "up";
    await body.getByRole("button", { name: "Save", exact: true }).click();
    await expect(draft).toHaveCount(0);
    await expect(stale).toHaveCount(0);
    expect(network.saves).toEqual([{ displayName: "day-plan", description: "Plan the day", body: "Write a short plan. Keep the draft." }]);
    expect([...installed]).toEqual(undoing ? [] : [original.ref]);
    await expect(body.getByRole("group", { name: "Use with" }).getByRole("switch", { name: /with Sable/ })).toBeChecked({ checked: !undoing });
  });
}

test("Skills repair: Try again takes the new membership in and leaves the draft alone", async ({ page }) => {
  const { body, draft, assign, stale, refreshFailed, network, original } = await draftBesideList(page);
  network.detail = "down";
  await assign.click();
  await expect(refreshFailed).toBeVisible();
  await expect(draft).toHaveText("Write a short plan. Keep the draft.");
  network.detail = "up";
  original.text = "Another window changed this.";
  await body.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(stale).toHaveCount(0);
  await expect(draft).toHaveText("Write a short plan. Keep the draft.");
  await body.getByRole("button", { name: "Back to the skill" }).click();
  await page.getByRole("alertdialog", { name: "Leave without saving?" }).getByRole("button", { name: "Leave without saving" }).click();
  await expect(body.getByRole("switch", { name: "Stop using day-plan with Sable" })).toBeChecked();
});

// The text just saved is the next edit's starting text, whenever and however the read after the save ends.
test("Skills repair: after a save whose refresh failed, Edit starts from the saved instructions", async ({ page }) => {
  const { body, draft, stale, network } = await draftBesideList(page);
  network.detail = "down";
  await body.getByRole("button", { name: "Save", exact: true }).click();
  await expect(stale).toBeVisible();
  await body.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(draft).toHaveText("Write a short plan. Keep the draft.");
  network.detail = "up";
  await body.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(stale).toHaveCount(0);
  await expect(draft).toHaveText("Write a short plan. Keep the draft.");
});

for (const answer of ["succeeds", "fails"] as const) {
  test(`Skills repair: Edit reopened before the read after a save ${answer} keeps both changes`, async ({ page }) => {
    const { body, draft, stale, network, original } = await draftBesideList(page);
    await body.getByRole("button", { name: "Back to the skill" }).click();
    await page.getByRole("alertdialog", { name: "Leave without saving?" }).getByRole("button", { name: "Leave without saving" }).click();
    original.text = "First paragraph.\n\nSecond paragraph.";
    await body.getByRole("button", { name: "Bots with weekly-plan", exact: true }).click();
    await body.getByRole("button", { name: "Bots with day-plan", exact: true }).click();
    await body.getByRole("button", { name: "Edit", exact: true }).click();
    await draft.getByText("First paragraph.").click();
    await page.keyboard.press("End");
    await page.keyboard.type(" One.");
    await expect(draft).toContainText("First paragraph. One.");

    let release = () => {};
    network.hold = new Promise(resolve => { release = resolve; });
    if (answer === "fails") network.detail = "down";
    const reread = page.waitForResponse(response => decodeURIComponent(response.url()).endsWith("/api/skills/collection:day-plan") && response.request().method() === "GET");
    await body.getByRole("button", { name: "Save", exact: true }).click();
    await body.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(draft).toBeVisible();
    network.hold = null;
    release();
    await reread;
    await expect(stale).toHaveCount(answer === "fails" ? 1 : 0);
    await draft.getByText("Second paragraph.").click();
    await page.keyboard.press("End");
    await page.keyboard.type(" Two.");
    await body.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(() => network.saves.length).toBe(2);
    expect((network.saves[1] as { body: string }).body.trim()).toBe("First paragraph. One.\n\nSecond paragraph. Two.");
  });
}

test("Skills repair: offers your skills that need review", async ({ page }) => {
  await openSkillsFixture(page);
  const body = frame(page);
  await expect(body.getByText("1 of your skills needs review.")).toBeVisible();
  await body.getByRole("button", { name: "Review", exact: true }).click();
  await expect(body.getByRole("button", { name: "Bots with needs-review" })).toBeVisible();
  await expect(body.getByRole("button", { name: "Bots with blocked-skill" })).toHaveCount(0);
});

test("Skills repair: counts actual recordings", async ({ page }) => {
  await openSkillsFixture(page);
  const body = frame(page);
  const taught = body.getByRole("button", { name: "Taught by you 1" });
  await expect(taught).toBeVisible();
  await taught.click();
  await expect(body.getByText("Recorded skill", { exact: true })).toBeVisible();
});

test("MCP repair: counts only confirmed working servers and shows known attention", async ({ page }) => {
  const local = { kind: "stdio", command: "fixture-command", args: [], envKeys: [], enabled: true };
  await page.route("**/api/mcp/servers", route => route.fulfill({ json: { servers: [
    { ...local, name: "checked-tool" }, { ...local, name: "unchecked-tool", status: "ready" },
    { ...local, name: "missing-key", status: "needs-key", enabled: false },
    { ...local, name: "off-tool", enabled: false },
  ] } }));
  await page.route("**/api/mcp/servers/checked-tool/test", route => route.fulfill({ json: { ok: true, tools: [], resources: [] } }));
  await open(page);
  await settings(page);
  await choosePage(page, "mcp");
  const tools = frame(page).locator("[data-mcp-embedded]");
  await expect(tools.getByText("missing-key", { exact: true }).first()).toBeVisible();
  await tools.getByRole("button", { name: "Actions for checked-tool" }).click();
  await tools.getByRole("menuitem", { name: "Check again", exact: true }).click();
  await expect(tools).toContainText("1 working · 1 needs attention · 1 off · 1 not checked");
});
