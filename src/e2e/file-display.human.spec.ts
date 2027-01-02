import assert from "node:assert/strict";
import { test, expect, type Page } from "./page-error-guard";
import { createServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "./scoped-tailwind";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { execFileSync } from "node:child_process";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { openSidebar } from "./fixtures";
import type { Artifact } from "../../shared/artifacts.ts";

const reportLines = Array.from({ length: 500 }, (_, i) => `# Filing ${i + 1} ${"detail ".repeat(4).trimEnd()}`);
const report = reportLines.join("\n");
const shortLines = ["# Title", "**bold**", "- item"];
function imageBytes() {
  const chunk = (kind: string, bytes: Buffer) => {
    const part = Buffer.concat([Buffer.from(kind), bytes]);
    const size = Buffer.alloc(4), crc = Buffer.alloc(4);
    size.writeUInt32BE(bytes.length); crc.writeUInt32BE(crc32(part));
    return Buffer.concat([size, part, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(500, 0); header.writeUInt32BE(400, 4); header[8] = 8; header[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.alloc(400 * (1 + 3 * 500)))), chunk("IEND", Buffer.alloc(0))]);
}
const png = imageBytes();
const wav = Buffer.alloc(16044);
wav.write("RIFF", 0); wav.writeUInt32LE(16036, 4); wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28);
wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(16000, 40);

type Thread = { id: string; threadId: string; name: string };
let fixture: VerificationServer, vite: ViteDevServer, origin: string;
let desktop: Record<string, string> = {};
let first: Thread, second: Thread, history: Thread, live: Thread, routineHost: Thread, batchBots: Thread[], room: Thread;
let examples: Thread, discussion: Thread;
let guide: Artifact, plain: Artifact, fence: Artifact, opening: Artifact;
const guideLines = ["# Title", "## 0. Read this first", "Build a **generator**", "- ![Chart](chart.png) [Listen](/clip.wav)", "- " + "x".repeat(150)];
const reply = Array.from({ length: 85 }, (_, i) => `Step ${i + 1}. Review the figures for this section before moving on to the next part of the report.`).join("\n\n") + " Want me to review the plan?";
let long: Artifact, short: Artifact, html: Artifact, huge: Artifact, otherMaker: Artifact;
let changed: Artifact, missing: Artifact, image: Artifact, retry: Artifact, routineReport: Artifact, batch: Artifact[];

async function call(path: string, method = "GET", body?: unknown) {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...desktop, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15_000) })
    .catch((cause: unknown) => { throw new Error(`${method} ${path}: ${String(cause)}`, { cause }); });
  expect(response.ok, `${method} ${path}: ${response.status}`).toBe(true);
  return response.json();
}
async function identify() {
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await call("/api/desktop-secret")).secret };
}
async function all(level: string) {
  return call("/api/config", "PATCH", { features: { fileDisplay: level } });
}
async function choose(bot: Thread, level: string) {
  return call(`/api/bots/${bot.id}`, "PATCH", { fileDisplay: level });
}
async function makeBot(name: string): Promise<Thread> {
  return (await call("/api/bots", "POST", { name, computer: "off", modelSelection: { instanceId: "verification", model: "sonnet" } })).bot;
}
function working(bot: Thread, name: string) {
  return join(fixture.info.dataDir, "workspaces", bot.id, "threads", bot.threadId, name);
}
async function save(bot: Thread, relativePath: string, bytes: Buffer | string): Promise<Artifact> {
  mkdirSync(working(bot, "."), { recursive: true });
  writeFileSync(working(bot, relativePath), bytes);
  return (await call("/api/artifacts/register", "POST", { botId: bot.id, threadId: bot.threadId, relativePath })).artifact;
}

// Seed numbered history through the normal transcript writer while the owned server is stopped.
function seedMessages() {
  const rows = new Map<string, { files: Artifact[]; routine?: string }[]>([
    [first.threadId, [{ files: [long, short, html, huge, image, retry, changed, missing] }]],
    [routineHost.threadId, [{ files: [routineReport, otherMaker], routine: "Chat file routine" }]],
    [second.threadId, [{ files: [otherMaker] }]],
    [history.threadId, Array.from({ length: 50 }, () => ({ files: batch }))],
    [room.threadId, [{ files: [routineReport, otherMaker], routine: "Room file routine" }]],
  ]);
  const transcripts: [string, object[]][] = [...rows].map(([threadId, messages]) => [threadId, messages.flatMap(({ files, routine }, index) => {
    const at = Date.now() - 2 * (messages.length - index);
    return [
      { at: at - 1, role: "user", kind: "text", text: `Bring me report ${index + 1}` },
      { at, role: "bot", kind: routine ? "routine.run" : "text", text: routine ?? `Saved files ${index + 1}`,
        artifactIds: files.map(file => file.id),
        ...(routine ? { routineRun: { runId: randomUUID(), routineName: routine, status: "completed", summary: "Files saved" } } : {}) },
    ];
  })]);
  const review = [
    { role: "user", kind: "text", origin: "desktop", text: "Review the report" },
    { role: "bot", kind: "text", turnTerminal: true, text: reply, from: { botId: examples.id, name: examples.name } },
  ];
  transcripts.push([examples.threadId, [
    { role: "bot", kind: "text", text: "Saved files", artifactIds: [guide.id, plain.id, fence.id, opening.id] }, ...review,
  ]], [discussion.threadId, review]);
  execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
    import { Store } from './server/store.ts';
    import { closeDatabase } from './server/database.ts';
    const store = new Store();
    for (const [thread, messages] of JSON.parse(process.argv[1])) for (const message of messages) store.appendMessage(thread, message);
    closeDatabase();
  `, JSON.stringify(transcripts)], { cwd: root, env: { ...process.env, MURAGE_DATA_DIR: fixture.info.dataDir }, timeout: 40_000 });
}

const root = fileURLToPath(new URL("../../", import.meta.url));
let cache: string;
test.beforeAll(async () => {
  const memory = new URL("../../server/memory/repository.ts", import.meta.url).href;
  fixture = await launchVerificationServer(process.env, undefined, {
    instrumentationSource: `const { setMemoryMode } = await import(${JSON.stringify(memory)}); setMemoryMode("off");`,
  });
  await identify();
  examples = await makeBot("Guides");
  guide = await save(examples, "guide.md", guideLines.join("\n"));
  plain = await save(examples, "guide.txt", guideLines.join("\n"));
  fence = await save(examples, "diagram.md", ["```mermaid", "graph TD", "A --> B", "B --> C", "C --> D", "```"].join("\n"));
  opening = await save(examples, "example.md", "```" + "a".repeat(150));
  discussion = (await call("/api/groups", "POST", { name: "Report room", memberIds: [examples.id] })).group;
  discussion.threadId ??= discussion.id;
  first = await makeBot("Filing fixture");
  second = await makeBot("Review fixture");
  history = await makeBot("History fixture");
  live = await makeBot("Live fixture");
  routineHost = await makeBot("Routine fixture");
  batchBots = [await makeBot("Twenty files fixture"), await makeBot("Ten files fixture")];
  room = (await call("/api/groups", "POST", { name: "File room", memberIds: [first.id, second.id] })).group;
  room.threadId ??= room.id;
  long = await save(first, "filing.md", report);
  short = await save(first, "small.md", shortLines.join("\n"));
  html = await save(first, "page.html", "<!doctype html><h1>Saved page</h1>");
  huge = await save(first, "oversize.md", "Beyond preview\n" + "x".repeat(2_100_000));
  otherMaker = await save(second, "review.md", report);
  changed = await save(first, "changed.md", "# Saved before change");
  missing = await save(first, "missing.md", "# Saved copy removed");
  writeFileSync(working(first, changed.relativePath), "Edited working file");
  unlinkSync((await call(`/api/artifacts/${missing.id}/native`)).path);
  image = await save(first, "figure.png", png);
  retry = await save(first, "retry.md", report.slice(0, 5_000));
  routineReport = await save(first, "routine.md", report);
  const files: [string, Buffer | string][] = [["report.md", report], ["code.json", '{"value":42}'],
    ["sample.html", "<!doctype html><h1>Sample</h1>"], ["figure.png", png], ["audio.wav", wav],
    ...Array.from({ length: 15 }, (_, i): [string, string] => [`note-${i}.md`, `# Note ${i}\n${report}`])];
  writeFileSync(join(fixture.info.dataDir, "workspaces", "display-source.png"), png);
  writeFileSync(join(fixture.info.dataDir, "workspaces", "display-source.wav"), wav);
  batch = [];
  for (const [name, content] of files) batch.push(await save(history, name, content));
  await fixture.stop();
  seedMessages();
  await fixture.restart();
  await identify();
  cache = mkdtempSync(join(tmpdir(), "file-display-vite-"));
  vite = await createServer({ configFile: false, envFile: false, root, cacheDir: cache, logLevel: "silent",
    resolve: { alias: { "@": join(root, "src") } }, plugins: [react(), tailwindcss(), {
      name: "file-display-history-fixture",
      resolveId(id) { return id === "/__file-display-history.js" ? "\0file-display-history" : undefined; },
      load(id) {
        if (id !== "\0file-display-history") return;
        return `import React, { useState } from 'react';
          import { createRoot } from 'react-dom/client';
          import { StoreProvider, useStore, api } from '/src/state/store.tsx';
          import { ChatView } from '/src/components/ChatView.tsx';
          import '/src/styles.css';
          function History() {
            const { state } = useStore();
            const bot = state.bots.find(item => item.id === ${JSON.stringify(history.id)});
            const [page, setPage] = useState(null);
            return React.createElement(React.Fragment, null,
              React.createElement('button', { disabled: !bot || !state.config,
                onClick: () => page ? setPage(null) : void api('/api/threads/' + bot.threadId + '/messages?limit=120').then(setPage)
              }, page ? 'Close fixture history' : 'Open fixture history'),
              bot && page && React.createElement('div', { 'data-fixture-replies': page.messages.filter(message => message.artifactIds?.length === 20).length, style: { height: '90vh', position: 'relative' } },
                React.createElement(ChatView, { bot: { ...bot, ...page, activeLeafId: null, messagesUnloaded: false } })));
          }
          createRoot(document.getElementById('root')).render(React.createElement(StoreProvider, null, React.createElement(History)));`;
      },
      configureServer(server) {
        server.middlewares.use((request, response, next) => {
          if (request.url !== "/__file-display-history") return next();
          response.setHeader("content-type", "text/html");
          response.end('<div id="root"></div><script type="module" src="/__file-display-history.js"></script>');
        });
      },
    }], server: { host: "127.0.0.1", watch: null, hmr: false, proxy: { "/api": { target: fixture.info.url } } } });
  await vite.listen(0);
  const address = vite.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("Fixture app did not bind");
  origin = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => {
  try { await vite?.close(); } finally { await fixture?.close(); }
  if (cache) rmSync(cache, { force: true, recursive: true });
});

async function boot(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem("murage-email-gate", "skipped");
    localStorage.setItem("murage-flux-invite-dismissed", "1");
    localStorage.setItem("help.seen.chat.level-chip", "1");
  });
  await page.goto(origin);
}
async function open(page: Page, target: Thread) {
  await (await openSidebar(page)).getByText(target.name, { exact: true }).first().click();
}
async function openBotDefaults(page: Page, enableAdvanced = false) {
  const sidebar = await openSidebar(page);
  await sidebar.getByRole("button", { name: "App settings", exact: true }).click();
  const settings = page.getByRole("region", { name: "Settings", exact: true });
  await expect(settings).toBeVisible();
  if (enableAdvanced) {
    const advanced = settings.getByRole("switch", { name: "Advanced settings", exact: true });
    if (await advanced.getAttribute("aria-checked") === "false") await advanced.click();
  }
  const pages = settings.getByRole("combobox", { name: "Settings page", exact: true });
  if (await pages.isVisible()) await pages.selectOption("rules");
  else await settings.locator('button[data-settings-section="rules"]').click();
  return settings;
}
const fileDisplaySelect = (settings: ReturnType<Page["getByRole"]>) =>
  settings.getByRole("combobox", { name: "How files appear in chat", exact: true });
const card = (page: Page, artifact: Artifact) => page.locator(`[data-artifact-id="${artifact.id}"]`);
const direct = (page: Page, artifact: Artifact) => card(page, artifact).first();
const summary = (card: ReturnType<typeof direct>) => card.locator('[data-artifact-inline="summary"]');
const markdown = (card: ReturnType<typeof direct>) => card.locator('[data-artifact-inline="markdown"]');
const escapedPreview = (artifact: Artifact) => `/api/artifacts/${artifact.id}/preview`;
const paint = (page: Page) => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

async function watchConfigFrames(page: Page) {
  await page.addInitScript(() => {
    const NativeEvents = window.EventSource;
    window.EventSource = class extends NativeEvents {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        this.addEventListener("message", event => {
          if (JSON.parse(event.data).kind === "config") document.documentElement.dataset.configFrame = "received";
        });
      }
    };
  });
}

function requests(page: Page) {
  const head: string[] = [], full: string[] = [], media: string[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname.endsWith("/preview") && url.pathname.startsWith("/api/artifacts/")) (url.searchParams.has("head") ? head : full).push(url.pathname);
    if (url.pathname === "/api/media/resolve") media.push(request.postDataJSON().ref.artifactId);
  });
  return { head, full, media };
}

async function settled(page: Page, file: Artifact) {
  const row = direct(page, file);
  await expect(row).toBeVisible();
  await expect(row.locator('[data-artifact-inline="loading"]')).toHaveCount(0);
  return row;
}

// Every setting request uses the real production API. The base can accept a
// write without applying it, so each RED is at the resulting display or read.
test("W1: a live file reply starts with five rendered headings and a head fetch", async ({ page }) => {
  const seen = requests(page);
  await boot(page); await open(page, live);
  await call(`/api/bots/${live.id}/messages`, "POST", { threadId: live.threadId, text: "Create HTML, MD and TXT files named b11-file-display" });
  const row = page.locator("[data-artifact-id]").filter({ has: page.getByText("b11-file-display.md", { exact: true }) });
  await expect(row).toBeVisible();
  await expect(row.locator('[data-artifact-inline="loading"]')).toHaveCount(0);
  assert.deepEqual(await row.locator("[data-artifact-inline]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-artifact-inline"))), ["summary"]);
  assert.deepEqual(await summary(row).locator("h1").allTextContents(), reportLines.slice(0, 5).map(line => line.slice(2)));
  const path = `/api/artifacts/${await row.getAttribute("data-artifact-id")}/preview`;
  expect(seen.full).not.toContain(path);
  expect(seen.head.filter(url => url === path)).toHaveLength(1);
});

for (const [count, suffix] of [[20, "batch"], [10, "ten"]] as const) test(`W2-${count}: a live Card reply makes no preview calls, frames or players`, async ({ page }) => {
  await all("card");
  const seen = requests(page), stem = `b11-file-display-${suffix}`;
  const bot = batchBots[count === 20 ? 0 : 1]!;
  await boot(page); await open(page, bot);
  await call(`/api/bots/${bot.id}/messages`, "POST", { threadId: bot.threadId, text: `Create HTML, MD and TXT files named ${stem}` });
  const row = page.locator("[data-mid]").filter({ has: page.getByText(`${stem}.png`, { exact: true }) });
  await expect(row.locator("[data-artifact-id]")).toHaveCount(count);
  await expect(row.locator('[data-artifact-inline="loading"]')).toHaveCount(0);
  assert.equal(seen.full.length, 0);
  assert.equal(seen.head.length, 0);
  await expect(row.locator("iframe, audio, video")).toHaveCount(0);
  const thumb = row.locator("[data-artifact-id]").filter({ has: page.getByText(`${stem}.png`, { exact: true }) });
  expect([...new Set(seen.media)]).toEqual([await thumb.getAttribute("data-artifact-id")]);
  await expect(row.getByRole("button", { name: "Open", exact: true })).toHaveCount(count);
  await expect(row.getByRole("button", { name: "Download", exact: true, includeHidden: true })).toHaveCount(count);
});

test("W4: the maker overrides all bots and Follow reinstates Full", async ({ page }) => {
  await all("full"); await choose(first, "card");
  await page.addInitScript(botId => {
    const NativeEvents = window.EventSource;
    window.EventSource = class extends NativeEvents {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        this.addEventListener("message", event => {
          const frame = JSON.parse(event.data);
          if (frame.kind === "hello") document.documentElement.dataset.connected = "yes";
          if (frame.kind === "bot" && frame.bot?.id === botId) document.documentElement.dataset.botDisplay = frame.bot.fileDisplay ?? "follow";
        });
      }
    };
  }, first.id);
  await boot(page); await open(page, first);
  const row = await settled(page, long);
  assert.equal(await markdown(row).count(), 0);
  await expect(page.locator("html")).toHaveAttribute("data-connected", "yes");
  await page.evaluate(() => { delete document.documentElement.dataset.botDisplay; });
  const cleared = await choose(first, "follow");
  expect(cleared.bot).not.toHaveProperty("fileDisplay");
  await expect(page.locator("html")).toHaveAttribute("data-bot-display", "follow");
  await paint(page); await settled(page, long);
  assert.equal(await markdown(row).count(), 1);
  await expect(markdown(row)).toContainText("Filing 1");
});

test("W6: no preview body or requests before the config answer", async ({ page }) => {
  await all("full");
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(url => url.pathname === "/api/config", async route => {
    if (route.request().headers()["x-murage-cards"] === "beside") await held;
    await route.continue();
  });
  const seen = requests(page);
  try {
    await boot(page); await open(page, first);
    const row = await settled(page, long);
    assert.equal(await markdown(row).count(), 0);
    await expect(direct(page, image)).toBeVisible();
    assert.deepEqual([seen.full, seen.head, seen.media], [[], [], []]);
  } finally { release(); }
  await expect(markdown(direct(page, long))).toContainText("Filing 1");
  await expect.poll(() => seen.media.includes(image.id)).toBe(true);
});
test("W7: a failed head never draws a whole preview", async ({ page }) => {
  await all("summary");
  await page.route(url => url.pathname === escapedPreview(long) && url.searchParams.has("head"), route => route.fulfill({ status: 500, json: {} }));
  await boot(page); await open(page, first);
  const row = await settled(page, long);
  assert.equal(await markdown(row).count(), 0);
  assert.match(await row.textContent() ?? "", /The preview could not be shown here/);
  await expect(row.getByRole("button", { name: "Open", exact: true })).toBeEnabled();
});

for (const surface of ["Chat", "Room"] as const) test(`W9-${surface}: a routine card uses the two makers’ choices`, async ({ page }) => {
  const seen = requests(page); await all("full"); await choose(first, "card"); await choose(second, "summary");
  try {
    await boot(page); await open(page, surface === "Chat" ? routineHost : room);
    const routine = page.getByRole("region", { name: new RegExp(`${surface} file routine`) });
    await expect(routine.locator("[data-artifact-id]")).toHaveCount(2);
    await expect(routine.locator('[data-artifact-inline="loading"]')).toHaveCount(0);
    assert.equal(await routine.locator('[data-artifact-inline="markdown"]').count(), 0);
    await assertRoutineSummary(routine, seen.head);
  } finally { await choose(first, "follow"); await choose(second, "follow"); }
});

test("W10: Card and Summary use a 96 px thumbnail and the existing viewer", async ({ page }) => {
  await all("card");
  await boot(page); await open(page, first);
  const row = await settled(page, image);
  const thumb = row.getByRole("button", { name: /Enlarge image/ });
  await thumb.scrollIntoViewIfNeeded();
  const pixels = () => thumb.locator("img").evaluate((node: HTMLImageElement) => node.naturalHeight);
  const height = () => thumb.locator("img").evaluate(node => node.getBoundingClientRect().height);
  await expect.poll(pixels).toBe(400);
  assert.equal(await height(), 96);
  await thumb.click();
  await expect(page.getByTestId("image-lightbox")).toBeVisible();
  await page.keyboard.press("Escape");
  await all("summary");
  await page.reload(); await open(page, first);
  await thumb.scrollIntoViewIfNeeded();
  await expect.poll(pixels).toBe(400);
  assert.equal(await height(), 96);
  await expect(row.getByRole("button", { name: "Open", exact: true })).toBeVisible();
  await row.locator("summary").click();
  await expect(row.getByRole("button", { name: "Download", exact: true })).toBeVisible();
});

test("W11: lowering Full to Card discards a late full answer", async ({ page }) => {
  await all("full");
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let answerFetched!: () => void;
  const fetched = new Promise<void>(resolve => { answerFetched = resolve; });
  await watchConfigFrames(page);
  let delivery: Promise<void> | undefined;
  await page.route(url => url.pathname === escapedPreview(long), async route => {
    const response = await route.fetch();
    answerFetched();
    delivery = held.then(async () => { await route.fulfill({ response }).catch(() => undefined); });
    await delivery;
  });
  await boot(page); await open(page, first);
  try {
    await fetched;
    await page.evaluate(() => { delete document.documentElement.dataset.configFrame; });
    await all("card");
    await expect(page.locator("html")).toHaveAttribute("data-config-frame", "received");
  } finally { release(); }
  await delivery;
  await paint(page);
  const row = await settled(page, long);
  assert.equal(await markdown(row).count(), 0);
  await expect(row.locator("iframe")).toHaveCount(0);
});

async function pictures(page: Page, name: string) {
  if (!process.env.SHOTS_DIR) return;
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await paint(page);
    await page.screenshot({ path: join(process.env.SHOTS_DIR, `${name}-${colorScheme}.png`) });
  }
}

test("Markdown head renders clipped lines and inert media while txt stays literal", async ({ page }) => {
  await all("summary");
  const loads: string[] = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (/chart\.png|clip\.wav|^\/api\/media\//.test(path)) loads.push(path);
  });
  await boot(page); await open(page, examples);
  const scroll = page.getByTestId("chat-scroll");
  await expect(scroll.getByText(/^Step 85\./)).toBeInViewport();
  await scroll.hover();
  await page.mouse.wheel(0, -10000);
  const md = summary(await settled(page, guide));
  const txt = summary(await settled(page, plain));
  const diagram = summary(await settled(page, fence));
  const cut = summary(await settled(page, opening));
  await direct(page, guide).evaluate(el => el.scrollIntoView({ block: "start" }));
  await pictures(page, `summary-${page.viewportSize()!.width}`);
  assert.deepEqual(await md.locator("h1, h2").allTextContents(), ["Title", "0. Read this first"]);
  await expect(md.locator("strong")).toHaveText("generator");
  await expect(md.locator("li")).toHaveText(["Chart Listen", "x".repeat(118)]);
  await expect(diagram).toContainText("C --> D");
  await expect(cut).toHaveText("```" + "a".repeat(117));
  await expect(page.locator('[data-artifact-inline="summary"] :is(img, audio, video, iframe, svg)')).toHaveCount(0);
  assert.deepEqual(loads, []);
  assert.deepEqual(await txt.locator(":scope > div").allTextContents(), guideLines.map(line => line.slice(0, 120)));
  expect(await md.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  expect(await md.evaluate(el => el.clientHeight)).toBeLessThanOrEqual(await txt.evaluate(el => el.clientHeight) + 10);
});

test("Suggested next stays clear of a long reply in scrollback and at the end", async ({ page }) => {
  await boot(page);
  const scroll = page.getByTestId("chat-scroll");
  const chips = page.locator("[data-suggested-next]");
  const jump = page.getByRole("button", { name: "Jump to latest messages" });
  const last = scroll.getByText(/^Step 85\./);
  for (const [target, width, height] of [[examples, 2000, 1125], [examples, 1180, 780], [discussion, 1180, 780]] as const) {
    await page.setViewportSize({ width, height });
    await open(page, target);
    await expect(scroll.getByRole("log")).toHaveAccessibleName(new RegExp(target.name));
    await expect(chips.getByRole("button").first()).toBeVisible();
    await expect(last).toBeInViewport({ ratio: 1 });
    await scroll.hover();
    await page.mouse.wheel(0, -600);
    await expect(jump).toBeVisible();
    await pictures(page, `scroll-${target.name}-${width}`);
    const top = () => chips.evaluate(el => el.getBoundingClientRect().top);
    expect.soft(await scroll.evaluate(el => el.getBoundingClientRect().bottom), `scrollback at ${width}`).toBeLessThanOrEqual(await top());
    await jump.click();
    await expect(jump).toBeHidden();
    await expect(last).toBeInViewport({ ratio: 1 });
    await pictures(page, `latest-${target.name}-${width}`);
    expect(await last.evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(await top());
    await expect(chips).toBeInViewport({ ratio: 1 });
  }
});

test("W12: short Summary renders Markdown and has no expansion", async ({ page }) => {
  await all("summary");
  await boot(page); await open(page, first);
  const row = await settled(page, short);
  assert.equal(await markdown(row).count(), 0);
  assert.deepEqual(await summary(row).locator("h1, strong, li").allTextContents(), ["Title", "bold", "item"]);
  await expect(row.getByRole("button", { name: "Show more", exact: true })).toHaveCount(0);
});

test("W14: fifty sets of twenty history slots never fetch a preview at Card", async ({ page }) => {
  await all("card");
  // Use one complete page from the real transcript route so this row can
  // count 50 replies without depending on the sidebar's paging window.
  await page.goto(`${origin}/__file-display-history`);
  const openHistory = page.getByRole("button", { name: "Open fixture history", exact: true });
  await openHistory.click();
  await expect(page.getByTestId("chat-scroll").locator("[data-artifact-id]").first()).toBeVisible();
  await page.getByRole("button", { name: "Close fixture history", exact: true }).click();
  const seen = requests(page);
  await openHistory.click();
  const scroll = page.getByTestId("chat-scroll");
  await expect(page.locator("[data-fixture-replies]")).toHaveAttribute("data-fixture-replies", "50");
  const rows = scroll.locator("[data-mid]").filter({ has: page.getByText(/^Saved files \d+$/, { exact: true }) });
  const visited = new Set<string>();
  for (let step = 0; step < 250 && visited.size < 50; step++) {
    await expect(rows.first()).toBeAttached();
    const mounted = () => rows.evaluateAll(nodes => nodes.map(node => ({
      id: node.getAttribute("data-mid")!, cards: node.querySelectorAll("[data-artifact-id]").length,
    })));
    await expect.poll(async () => (await mounted()).every(row => row.cards === 20)).toBe(true);
    await paint(page);
    assert.equal(seen.full.length, 0);
    assert.equal(seen.head.length, 0);
    for (const row of await mounted()) if (row.cards === 20) visited.add(row.id);
    if (await scroll.evaluate(node => node.scrollTop === 0)) break;
    await scroll.hover({ position: { x: 16, y: 300 } });
    await page.mouse.wheel(0, -300);
    await paint(page);
  }
  assert.equal(visited.size, 50);
});

test("W15: Card survives a server restart and app boot", async ({ page }) => {
  await all("card");
  await boot(page); await open(page, first);
  await expect(direct(page, long)).toBeVisible();
  await fixture.restart(); await identify();
  const seen = requests(page);
  await page.reload(); await open(page, first);
  await settled(page, long);
  assert.equal(seen.full.length, 0);
  assert.equal(seen.head.length, 0);
});

test("W16: switching to Full and back leaves the Card thread empty", async ({ page }) => {
  await all("card"); await choose(second, "full");
  try {
    await boot(page); await open(page, first); await settled(page, long);
    await open(page, second); await expect(markdown(direct(page, otherMaker))).toContainText("Filing 1");
    await open(page, first);
    await expect(page.getByRole("log", { name: `Conversation with ${first.name}` })).toBeVisible();
    const row = await settled(page, long);
    assert.equal(await markdown(row).count(), 0);
    await expect(summary(row)).toHaveCount(0);
    await expect(card(page, otherMaker)).toHaveCount(0);
  } finally { await choose(second, "follow"); }
});

test("W17: a served artifact whose maker is missing from the roster follows all bots", async ({ page }) => {
  await all("card"); await choose(second, "full");
  await page.route(url => url.pathname === "/api/bots", async route => {
    const response = await route.fetch(); const body = await response.json();
    if (Array.isArray(body.bots)) body.bots = body.bots.filter((bot: Thread) => bot.id !== second.id);
    await route.fulfill({ response, json: body });
  });
  try {
    await boot(page); await open(page, routineHost);
    const row = await settled(page, otherMaker);
    assert.equal(await markdown(row).count(), 0);
    assert.equal(await summary(row).count(), 0);
    await assertUnknownMakerSummary(row);
  } finally { await choose(second, "follow"); }
});
test("W18: HTML mounts only after Show preview at Summary", async ({ page }) => {
  await all("card");
  await boot(page); await open(page, first);
  const row = await settled(page, html);
  await paint(page);
  assert.equal(await row.locator("iframe").count(), 0);
  await all("summary");
  await expect(row.getByRole("button", { name: "Show preview", exact: true })).toBeVisible();
  await expect(row.locator("iframe")).toHaveCount(0);
  await row.getByRole("button", { name: "Show preview", exact: true }).click();
  await paint(page); await settled(page, html);
  assert.equal(await row.locator("iframe").count(), 1);
  await row.getByRole("button", { name: "Show less", exact: true }).click();
  await expect(row.locator("iframe")).toHaveCount(0);
});

test("W19: Show more retries Full after a failed request", async ({ page }) => {
  await all("summary");
  const seen = requests(page);
  await page.route(url => url.pathname === escapedPreview(retry) && !url.searchParams.has("head"), async route => {
    // Let the base's automatic mount succeed. Only the first actual click fails.
    if (!clicked) return route.continue();
    await route.fulfill({ status: 500, json: {} });
  });
  let clicked = false;
  await boot(page); await open(page, first);
  const row = await settled(page, retry);
  const before = seen.full.filter(path => path === escapedPreview(retry)).length;
  const more = row.getByRole("button", { name: "Show more", exact: true });
  clicked = true;
  await more.click();
  await paint(page);
  assert.equal(seen.full.filter(path => path === escapedPreview(retry)).length - before, 1);
  await expect(row).toContainText("The preview could not be shown here.");
  await expect(summary(row).locator("h1")).toHaveCount(5);
  clicked = false;
  await more.click();
  await paint(page);
  assert.equal(seen.full.filter(path => path === escapedPreview(retry)).length - before, 2);
  await settled(page, retry);
  assert.equal(await markdown(row).count(), 1);
  await expect(markdown(row)).toContainText("Filing 1");
});

test("W19b: a 2.1 MB file displays no lines and never falls back to a full request", async ({ page }) => {
  await all("summary");
  const seen = requests(page);
  await boot(page); await open(page, first);
  const row = await settled(page, huge);
  await expect(row.locator('[data-artifact-inline="summary"], [data-artifact-inline="markdown"]')).toHaveCount(0);
  if (seen.head.includes(escapedPreview(huge))) assert.equal(seen.full.includes(escapedPreview(huge)), false);
  if ((await call("/api/config")).features.fileDisplay === "summary") assert.equal(seen.head.includes(escapedPreview(huge)), true);
});
test("W20: Open and Download use the right version and disable when unavailable", async ({ page }) => {
  await all("card");
  await boot(page); await open(page, first);
  const current = await settled(page, short);
  await current.locator('[data-pane-action="open-here"]').click();
  await expect(page.getByTestId("workspace-document")).toHaveAttribute("aria-label", short.relativePath);
  const backToChat = page.getByRole("button", { name: "Back to chat", exact: true });
  if (await backToChat.isVisible()) await backToChat.click();
  const changedRow = await settled(page, changed);
  const savedPreview = page.waitForRequest(request => new URL(request.url()).pathname === escapedPreview(changed));
  await changedRow.getByRole("button", { name: "Open", exact: true }).click();
  await savedPreview;
  if (await backToChat.isVisible()) await backToChat.click();
  else await page.keyboard.press("Escape");
  for (const file of [short, changed]) {
    const row = direct(page, file);
    await row.locator("summary").click();
    const action = row.getByRole("button", { name: "Download", exact: true });
    assert.equal(await action.count(), 1);
    const download = page.waitForRequest(request => new URL(request.url()).pathname === `/api/artifacts/${file.id}/download`);
    await action.click();
    await download;
    await row.locator("summary").click();
  }
  const unavailable = await settled(page, missing);
  await expect(unavailable).toContainText("Saved copy is unavailable.");
  await expect(unavailable.getByRole("button", { name: "Open", exact: true })).toBeDisabled();
  await unavailable.locator("summary").click();
  await expect(unavailable.getByRole("button", { name: "Download", exact: true })).toBeDisabled();
});

test("W21: changing all bots from Full to Summary persists across restart", async ({ page }) => {
  await all("full");
  await watchConfigFrames(page);
  await boot(page); await open(page, first);
  await expect(markdown(direct(page, long))).toContainText("Filing 1");
  await page.evaluate(() => { delete document.documentElement.dataset.configFrame; });
  const settings = await chooseSummaryInSettings(page);
  await settings.getByRole("button", { name: /^Back to chat · .+ · Filing fixture$/ }).click();
  await paint(page);
  const changed = await settled(page, long);
  assert.equal(await summary(changed).locator("h1").count(), 5);
  await fixture.restart(); await identify();
  await boot(page); await open(page, first);
  await expect(summary(direct(page, long)).locator("h1")).toHaveCount(5);
  expect(JSON.parse(readFileSync(join(fixture.info.dataDir, "config.json"), "utf8")).features.fileDisplay).toBe("summary");
});

for (const writer of ["file display", "tool calls"] as const) {
  test(`W22: a late ${writer} save cannot reopen a Full preview after Card`, async ({ page }) => {
    await all(writer === "file display" ? "card" : "full");
    const seen = requests(page);
    await boot(page); await open(page, first);
    await settled(page, long);
    const settings = await openBotDefaults(page, writer === "tool calls");
    const fileChoice = fileDisplaySelect(settings);
    const toolCalls = settings.getByRole("switch", { name: "Show tool calls in the conversation", exact: true });
    await expect(fileChoice).toHaveValue(writer === "file display" ? "card" : "full");
    const wasChecked = writer === "tool calls" ? await toolCalls.isChecked() : false;
    const sent = Promise.withResolvers<string>();
    const release = Promise.withResolvers<void>();
    await page.route("**/api/config", async route => {
      if (route.request().method() !== "PATCH") return route.continue();
      const response = await route.fetch();
      sent.resolve((await response.json()).features.fileDisplay);
      await release.promise;
      await route.fulfill({ response });
    });
    let before: number;
    try {
      if (writer === "file display") await fileChoice.selectOption("full");
      else await toolCalls.click();
      expect(await sent.promise).toBe("full");
      await expect(fileChoice).toHaveValue("full");
      if (writer === "tool calls") await expect(toolCalls).toBeChecked({ checked: !wasChecked });
      await all("card");
      await expect(fileChoice).toHaveValue("card");
      before = seen.full.filter(path => path === escapedPreview(long)).length;
    } finally { release.resolve(); }
    await expect(writer === "file display" ? fileChoice : toolCalls).toBeEnabled();
    if (writer === "tool calls") await expect(toolCalls).toBeChecked({ checked: !wasChecked });
    const stillCard = await fileChoice.inputValue() === "card";
    await page.keyboard.press("Escape");
    const row = await settled(page, long);
    await paint(page);
    assert.deepEqual({
      card: stillCard,
      fullRequests: seen.full.filter(path => path === escapedPreview(long)).length - before,
      body: await markdown(row).count(),
    }, { card: true, fullRequests: 0, body: 0 });
  });
}

test("W23: a saved Card choice applies while the event stream is unavailable", async ({ page }) => {
  await all("full");
  let blockedFrames = 0;
  await page.route(url => url.pathname === "/api/events", async route => {
    blockedFrames++;
    await route.abort();
  });
  await boot(page); await open(page, first);
  await expect(markdown(direct(page, long))).toContainText("Filing 1");
  expect(blockedFrames).toBeGreaterThan(0);
  const settings = await openBotDefaults(page);
  const cardChoice = fileDisplaySelect(settings);
  await cardChoice.selectOption("card");
  await expect(cardChoice).toBeEnabled();
  expect((await call("/api/config")).features.fileDisplay).toBe("card");
  const stillCard = await cardChoice.inputValue() === "card";
  await page.keyboard.press("Escape");
  const row = await settled(page, long);
  assert.deepEqual({ card: stillCard, body: await markdown(row).count() }, { card: true, body: 0 });
});

// Both orders of a recovery read overlapping a Card save, with the read answered first: the read starts first, or the
// save starts first and the server holds it (PATCH waits for the writer gate while GET answers at once).
for (const order of ["read starts first", "save starts first"] as const) {
  test(`W24: a saved Card choice survives an overlapping recovery read answered first (${order})`, async ({ page }) => {
    await all("full");
    const gone = (await call("/api/groups", "POST", { name: `Recovery room ${order}`, memberIds: [first.id, second.id] })).group as Thread;
    await page.route(url => url.pathname === "/api/events", route => route.abort());
    await boot(page); await open(page, first);
    await expect(markdown(direct(page, long))).toContainText("Filing 1");
    await open(page, gone);
    await call(`/api/groups/${gone.id}`, "DELETE");
    // After a server restart the deletion ledger is empty and this DELETE answers 404 (server/index.ts roomDeletionAnswer).
    // A restart also rotates the desktop secret of the mounted page, so only that answer is supplied here.
    await page.route(url => url.pathname === `/api/groups/${gone.id}`, route => route.request().method() === "DELETE"
      ? route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "no such room" }) })
      : route.continue());
    const read = Promise.withResolvers<string>(), saveSent = Promise.withResolvers<void>(), saved = Promise.withResolvers<string>();
    const releaseRead = Promise.withResolvers<void>(), releaseSave = Promise.withResolvers<void>();
    await page.route("**/api/config", async route => {
      const method = route.request().method();
      if (method === "GET") {
        const response = await route.fetch();
        read.resolve((await response.json()).features.fileDisplay);
        if (order === "read starts first") await releaseRead.promise;
        return route.fulfill({ response });
      }
      if (method !== "PATCH") return route.continue();
      saveSent.resolve();
      if (order === "save starts first") await releaseSave.promise;
      const response = await route.fetch();
      saved.resolve((await response.json()).features.fileDisplay);
      if (order === "read starts first") await releaseSave.promise;
      await route.fulfill({ response });
    });
    const finished = (method: string) => page.waitForEvent("requestfinished", { timeout: 30_000, predicate: request =>
      request.method() === method && new URL(request.url()).pathname === "/api/config" });
    const chooseCard = async () => {
      const settings = await openBotDefaults(page);
      await fileDisplaySelect(settings).selectOption("card");
    };
    // The server already removed the room, so its 404 makes the app read everything again.
    const recover = async () => {
      await page.getByRole("button", { name: `More actions for ${gone.name}`, exact: true }).and(page.getByTitle("More actions", { exact: true })).click();
      await page.getByRole("menuitem", { name: "Delete channel", exact: true }).click();
      await page.getByPlaceholder(gone.name, { exact: true }).fill(gone.name);
      await page.getByRole("button", { name: "Delete channel", exact: true }).click();
      expect(await read.promise).toBe("full");
    };
    try {
      if (order === "read starts first") {
        await recover();
        await chooseCard();
        expect(await saved.promise).toBe("card");
        const answered = finished("GET");
        releaseRead.resolve();
        await answered; await paint(page);
      } else {
        await chooseCard();
        await saveSent.promise;
        await page.keyboard.press("Escape");
        const answered = finished("GET");
        await recover();
        await answered; await paint(page);
      }
      const answered = finished("PATCH");
      releaseSave.resolve();
      await answered; await paint(page);
      if (order === "save starts first") expect(await saved.promise).toBe("card");
    } finally { releaseRead.resolve(); releaseSave.resolve(); }
    if (order === "save starts first") {
      await openBotDefaults(page);
    }
    const cardChoice = fileDisplaySelect(page.getByRole("region", { name: "Settings", exact: true }));
    await expect(cardChoice).toBeEnabled();
    expect((await call("/api/config")).features.fileDisplay).toBe("card");
    const stillCard = await cardChoice.inputValue() === "card";
    await page.keyboard.press("Escape");
    await open(page, first);
    const row = await settled(page, long);
    assert.deepEqual({ card: stillCard, body: await markdown(row).count() }, { card: true, body: 0 });
  });
}

test("D4: both Settings controls write the displayed choices", async ({ page }, testInfo) => {
  await all("summary"); await choose(first, "follow");
  await boot(page); await open(page, first);
  const settings = await openBotDefaults(page);
  const sharedChoice = fileDisplaySelect(settings);
  await expect(sharedChoice).toHaveAccessibleDescription("Shows up to 5 lines of text. If there’s more, choose “Show more”.");
  await sharedChoice.selectOption("card");
  await expect(sharedChoice).toHaveAccessibleDescription("One row: name, type, size, Open.");
  await expect.poll(async () => (await call("/api/config")).features.fileDisplay).toBe("card");
  await page.keyboard.press("Escape");
  const profile = page.getByRole("button", { name: `Open ${first.name}'s profile`, exact: true }).first();
  if (await profile.isVisible()) await profile.click();
  else {
    await page.getByRole("button", { name: "More actions", exact: true }).click();
    await page.getByRole("menuitem", { name: /^Bot settings/ }).click();
  }
  const botSettings = page.getByRole("region", { name: `${first.name}'s settings`, exact: true });
  await expect(botSettings.getByRole("tab", { name: first.name, selected: true })).toBeVisible();
  await page.keyboard.press("Control+f");
  const mobile = testInfo.project.name === "mobile";
  const searchName = mobile ? "Search settings" : `Search ${first.name}'s settings`;
  const botSearch = botSettings.getByRole("searchbox", { name: searchName, exact: true });
  await expect(botSearch).toBeVisible();
  await expect(botSearch).toHaveAccessibleName(searchName);
  await botSearch.fill("files bots make");
  const nav = botSettings.getByRole("navigation", { name: `${first.name}'s settings`, exact: true });
  if (mobile) await nav.getByRole("combobox", { name: "Section", exact: true }).selectOption({ label: "Overview" });
  else await nav.getByRole("button", { name: "Overview", exact: true }).click();
  const ownChoice = botSettings.getByRole("radiogroup", { name: `Files ${first.name} makes open`, exact: true });
  await expect(ownChoice.getByRole("radio", { name: "Same as all bots", exact: true })).toBeChecked();
  await ownChoice.getByRole("radio", { name: "Full: show the file", exact: true }).click();
  await expect.poll(async () => (await call(`/api/bots/${first.id}`)).bot.fileDisplay).toBe("full");
  await ownChoice.getByRole("radio", { name: "Same as all bots", exact: true }).click();
  await expect.poll(async () => (await call(`/api/bots/${first.id}`)).bot.fileDisplay).toBeUndefined();
});
test("W13: desktop archive and restore preserve the all-bots choice and the per-bot override", async ({ page }) => {
  const { writeInstallationArchive } = await import("../../server/installation-archive.ts");
  const { restoreInstallation } = await import("../../server/installation-restore.ts");
  const data = fixture.info.dataDir;
  const scratch = mkdtempSync(join(tmpdir(), "file-display-restore-"));
  const configPath = join(data, "config.json"), rosterPath = join(data, "bots.json");
  await fixture.stop();
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  const roster = JSON.parse(readFileSync(rosterPath, "utf8"));
  // Model an installation that already stored these two choices. The backup
  // and restore, rather than the older PATCH parser, are the paths under test.
  config.features = { ...config.features, fileDisplay: "card" };
  for (const bot of roster) {
    if (bot.id === second.id) bot.fileDisplay = "summary";
    if (bot.id === first.id) delete bot.fileDisplay;
  }
  writeFileSync(configPath, JSON.stringify(config));
  writeFileSync(rosterPath, JSON.stringify(roster));
  try {
    const archive = join(scratch, "files.zip"), restored = join(scratch, "installed");
    const { sha256 } = await writeInstallationArchive(data, archive);
    await restoreInstallation(restored, archive, sha256, { requireNew: true });
    // Keep the registered file fixtures while booting the installed preferences.
    for (const name of ["config.json", "bots.json"]) writeFileSync(join(data, name), readFileSync(join(restored, name)));
    await fixture.restart(); await identify();
    await boot(page); await open(page, first);
    const row = await settled(page, long);
    assert.equal(await row.locator('[data-artifact-inline="markdown"], [data-artifact-inline="summary"]').count(), 0);
    await open(page, second);
    await expect(summary(direct(page, otherMaker)).locator("h1")).toHaveCount(5);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});

async function assertRoutineSummary(routine: ReturnType<Page["getByRole"]>, head: string[]) {
  await expect(routine.locator(`[data-artifact-id="${otherMaker.id}"] [data-artifact-inline="summary"] h1`)).toHaveCount(5);
  assert.equal(await routine.locator(`[data-artifact-id="${routineReport.id}"] [data-artifact-inline="summary"]`).count(), 0);
  assert.equal(head.includes(escapedPreview(routineReport)), false);
}

async function assertUnknownMakerSummary(row: ReturnType<Page["getByRole"]>) {
  await all("summary");
  await expect(summary(row).locator("h1")).toHaveCount(5);
}

async function chooseSummaryInSettings(page: Page) {
  const settings = await openBotDefaults(page);
  await expect(settings.locator("#house-rules-heading")).toBeAttached();
  const choice = fileDisplaySelect(settings);
  await expect(choice).toHaveValue("full");
  await choice.selectOption("summary");
  await expect(page.locator("html")).toHaveAttribute("data-config-frame", "received");
  await expect(choice).toHaveValue("summary");
  return settings;
}
