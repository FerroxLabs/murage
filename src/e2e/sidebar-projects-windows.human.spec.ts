// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.29, files dropped on a project in the sidebar, nothing mocked: a booted server, two windows of the whole app open on it,
// Run after building the renderer (vite build). Uses a phone paired with a code through the companion's own door. Real folders, made-up projects only.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { preview, type PreviewServer } from "vite";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { safeWipeSync } from "../../server/testing/safe-wipe.mjs";
import { openSidebar } from "./fixtures";
import { expect, test, type Page } from "./page-error-guard";

const DOOR = "c".repeat(64), root = fileURLToPath(new URL("../../", import.meta.url));
let fixture: VerificationServer, computer: PreviewServer, phone: PreviewServer, door: Server, cookie = "", work = "", headers: Record<string, string>;
const at = (vite: PreviewServer) => `http://127.0.0.1:${(vite.httpServer!.address() as AddressInfo).port}`;
const serve = (target: string) => preview({ configFile: false, root, envFile: false,
  preview: { host: "127.0.0.1", port: 0, proxy: { "/api": { target }, "/session": { target } } } });
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
};

test.beforeAll(async () => {
  test.setTimeout(180_000);
  work = realpathSync.native(mkdtempSync(join(tmpdir(), "sidebar-windows-")));
  fixture = await launchVerificationServer(process.env, undefined, { env: { MURAGE_COMPANION_TOKEN: DOOR } });
  const { secret } = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
  await api("PUT", "/api/config", { profile: { name: "Fixture owner" } });
  const model = (await api("GET", "/api/instances")).body.instances.find((row: any) => row.instanceId === "verification").models.options[0].id;
  const bot = (await api("POST", "/api/bots", { name: "Wren", modelSelection: { instanceId: "verification", model } })).body.bot.id as string;
  await api("PATCH", `/api/bots/${bot}`, { section: "Studio" });
  for (const name of ["One", "Two", "Three"]) {
    mkdirSync(join(work, name));
    const made = await api("POST", "/api/projects", { clientId: `windows-${name}`, purpose: name, mode: "bots", members: [bot], leadBotId: null, folder: join(work, name) });
    expect(made.status).toBe(200);
    ids[name] = made.body.group.id;
  }
  await api("POST", "/api/sidebar-sections", { projects: ["One", "Two", "Three"].map((name) => ids[name]) });
  // The registry's own data stays inside this fixture: set before its module is read.
  process.env.MURAGE_COMPANION_DIR = join(fixture.info.dataDir, "companion");
  const { DeviceRegistry } = await import("../../companion/src/devices.ts");
  const { createBrowserHandler } = await import("../../companion/src/browser.ts");
  const registry = new DeviceRegistry(), paired = registry.redeem(registry.openPairing().code, "A phone");
  if ("error" in paired) throw new Error(paired.error);
  cookie = registry.openSession(paired.device.id, "Playwright")!.value;
  door = createHttpServer(createBrowserHandler({ harnessPort: Number(new URL(fixture.info.url).port), companionToken: DOOR, devices: registry, identity: () => ({ scheme: "http", hosts: new Set(["127.0.0.1"]) }) }));
  await new Promise<void>((done) => door.listen(0, "127.0.0.1", done));
  computer = await serve(fixture.info.url);
  phone = await serve(`http://127.0.0.1:${(door.address() as AddressInfo).port}`);
});
test.afterAll(async () => {
  await computer?.close(); await phone?.close();
  if (door) { door.closeAllConnections(); await new Promise<void>((done) => door.close(() => done())); }
  await fixture?.close();
  if (work) safeWipeSync(work);
});

const ids: Record<string, string> = {};
const row = (page: Page, name: string) => page.locator(`[data-sidebar-project="${ids[name]}"] [data-sb-kind="project"]`);
const inside = (name: string) => readdirSync(join(work, name)).sort();
const waiting = () => { const dir = join(fixture.info.dataDir, "tmp", "project-drops"); return existsSync(dir) ? readdirSync(dir).length : 0; };
const open = async (page: Page, origin: string) => {
  await page.addInitScript(() => { localStorage.setItem("murage-email-gate", "skipped"); localStorage.setItem("help.seen.chat.level-chip", "1"); localStorage.setItem("murage-flux-invite-dismissed", "1"); });
  await page.goto(origin);
  await expect(page.getByRole("dialog", { name: "Welcome to Murage" }).or(row(page, "One")).first()).toBeAttached();
  const welcome = page.getByRole("dialog", { name: "Welcome to Murage" });
  if (await welcome.isVisible()) await welcome.getByRole("button", { name: "Get started", exact: true }).click();
  await openSidebar(page);
  await expect(row(page, "One")).toBeVisible({ timeout: 60_000 });
};
/** Files let go at a point of the window. `on` is the row the browser last named; the point is what the pointer is over. */
const letGo = async (page: Page, names: string[], on: string, over = on) => {
  // Wait for the drawer to finish sliding before measuring the drop point.
  const target = row(page, over);
  await target.hover({ trial: true });
  const box = (await target.boundingBox())!;
  await page.evaluate(([names, on, x, y]) => {
    const el = document.querySelector(`[data-sidebar-project="${on}"] [data-sb-kind]`)!, dataTransfer = new DataTransfer();
    for (const name of names) dataTransfer.items.add(new File([name], name, { type: "text/plain" }));
    const from = el.getBoundingClientRect();
    el.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer, clientX: from.x + 40, clientY: from.y + 8 }));
    el.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer, clientX: x, clientY: y }));
  }, [names, ids[on]!, box.x + 40, box.y + box.height / 2] as const);
};
const bar = (page: Page) => page.locator(".sb-bar");

test("two windows: copies arrive while the bar shows and Undo removes them", async ({ page, context }) => {
  const second = await context.newPage();
  await open(page, at(computer)); await open(second, at(computer));
  await letGo(page, ["a.txt", "b.txt"], "One");
  await expect(bar(page)).toHaveText("Copied 2 filesUndo");
  expect([inside("One"), waiting()]).toEqual([["a.txt", "b.txt"], 0]);
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(bar(page)).toHaveText("2 files removed.");
  expect([inside("One"), waiting()]).toEqual([[], 0]);
  // The other window drops on the same project; its files are in the folder before the bar goes.
  await letGo(second, ["c.txt"], "One");
  await expect(bar(second)).toHaveText("Copied 1 fileUndo");
  await expect(bar(second)).toHaveCount(0, { timeout: 15_000 });
  await expect.poll(() => inside("One")).toEqual(["c.txt"]);
  expect(readFileSync(join(work, "One", "c.txt"), "utf8")).toBe("c.txt");
});

test("the drop goes to the row under the pointer when it is let go, not to the one it was last held over", async ({ page }) => {
  await open(page, at(computer));
  await letGo(page, ["moved.txt"], "Two", "Three");
  await expect(bar(page)).toHaveText("Copied 1 fileUndo");
  await expect(bar(page)).toHaveCount(0, { timeout: 15_000 });
  await expect.poll(() => [inside("Two"), inside("Three")]).toEqual([[], ["moved.txt"]]);
});

test("a window closed with its bar still shown: the files are placed; the other window hears of an unavailable folder at once", async ({ page, context }) => {
  await open(page, at(computer));
  await letGo(page, ["left.txt"], "Two");
  await expect(bar(page)).toHaveText("Copied 1 fileUndo");
  const next = await context.newPage();
  await page.close({ runBeforeUnload: false });
  await expect.poll(() => inside("Two"), { timeout: 15_000 }).toEqual(["left.txt"]);
  await open(next, at(computer));
  renameSync(join(work, "Two"), join(work, "Two moved"));
  await letGo(next, ["lost.txt"], "Two");
  await expect(bar(next)).toHaveText(/^lost\.txt: The project folder is missing\. Pick it again\./, { timeout: 60_000 });
  await next.getByRole("button", { name: "Close", exact: true }).last().click();
  await expect(bar(next)).toHaveCount(0);
  renameSync(join(work, "Two moved"), join(work, "Two"));
  expect(inside("Two")).toEqual(["left.txt"]);
});

test.describe("a phone", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
  test("a phone paired with a code: nothing in the list can be dragged, and its menu offers no files the computer would refuse", async ({ page, context }, info) => {
    await context.addCookies([{ name: "murage_session", value: cookie, url: at(phone) }]);
    await open(page, at(phone));
    expect(await page.evaluate(async () => (await fetch("/api/desktop-secret")).status)).not.toBe(200);
    await expect(page.locator('[data-sidebar-section-id="section:Studio"]')).toBeVisible();
    await expect(page.locator('.sb-list [draggable="true"], .sb-list .sb-grip')).toHaveCount(0);
    await page.getByRole("button", { name: "More actions for One" }).tap();
    const sheet = page.locator("[data-phone-sheet]");
    await expect(sheet.getByRole("menuitem", { name: "Move down" })).toBeVisible();
    await expect(sheet.getByRole("menuitem", { name: /^Add / })).toHaveCount(0);
    const refused = await page.evaluate(async (id) => (await fetch(`/api/groups/${id}/project/files?path=p.txt&drop=new&left=0`, { method: "PUT", body: "p" })).status, ids.One!);
    expect(refused).toBeGreaterThanOrEqual(400);
    await page.screenshot({ path: info.outputPath("phone-paired.png") });
  });
});
