// SPDX-License-Identifier: AGPL-3.0-or-later
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { runInNewContext } from "node:vm";
import { test, expect, type Page } from "./page-error-guard";
import { checkLook, LOOK_WIDTHS, noCutWords } from "./look-rules";

const shell = new URL("../../electron/", import.meta.url);
const load = (name: string) => import(new URL(name, shell).href);
const { cloudOfflinePage } = await load("cloud-home-window.mjs");
const { newerDataPage } = await load("newer-data-window.mjs");
const { callbackPage } = await load("oauth/loopback.mjs");
const { openServerPrompt, createServerConnections } = await load("server-connection.mjs");
const { createInstallationRecoveryController } = await load("installation-recovery-controller.mjs");
const main = fs.readFileSync(new URL("main.mjs", shell), "utf8");
const { windowStyles, mark: windowMark } = fs.existsSync(new URL("look.mjs", shell)) ? await load("look.mjs") : {};
const viewer = runInNewContext(`(${main.slice(main.indexOf("function desktopViewerErrorPage("), main.indexOf("function openDesktopViewer("))})`,
  { windowStyles, windowMark });
const data = (html: string) => "data:text/html;charset=utf-8," + encodeURIComponent(html);
const skins = ["light", "dark"] as const;
type Skin = typeof skins[number];
const bg = { light: "rgb(247, 247, 247)", dark: "rgb(10, 10, 10)" };
const orange = { light: "rgb(184, 72, 31)", dark: "rgb(255, 107, 53)" };
const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const snap = async (page: Page, name: string) => {
  await page.screenshot({ path: test.info().outputPath(name + ".png"), fullPage: true });
};
async function layout(page: Page) {
  const body = page.locator("body");
  await checkLook(page, body);
  await noCutWords(body);
}

// Only the native window is replaced. Run the same prompt and address parser as the menu.
function prompt(page: Page) {
  let closed = false, url = "";
  const errors: Error[] = [];
  class Window extends EventEmitter {
    webContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler() {}, executeJavaScript: (code: string) => page.evaluate(code),
    });
    async loadURL(value: string) { url = value; }
    isDestroyed() { return closed; }
    close() { closed = true; }
  }
  const session = { fromPartition: () => ({ setPermissionCheckHandler() {}, setPermissionRequestHandler() {} }) };
  const win = openServerPrompt({ BrowserWindow: Window, session, connections: createServerConnections({ BrowserWindow: Window, session }), onError: (e: Error) => errors.push(e) });
  return { url, errors, closed: () => closed, emit: (name: string, value: unknown) => win.webContents.emit(name, { preventDefault() {} }, value) };
}

for (const skin of skins) {
  test(`connect keeps Cancel, Connect and Escape and shows the address error in place, ${skin}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: skin });
    const win = prompt(page);
    await page.setViewportSize({ width: 520, height: 360 });
    await page.goto(win.url);
    const address = page.getByRole("textbox", { name: "Server address" });
    await expect(address).toBeFocused();
    await expect(button(page, "Cancel")).toBeVisible();
    const connect = button(page, "Connect");
    await expect(connect).toBeVisible();
    await snap(page, "connect");
    await address.fill("murage.example");
    const target = await connect.evaluate((el: HTMLButtonElement) => {
      const form = el.form!;
      const dest = new URL(form.action);
      new FormData(form, el).forEach((value, key) => dest.searchParams.set(key, String(value)));
      return dest.href;
    });
    win.emit("will-navigate", target);
    await expect.soft(page.getByRole("alert")).toHaveText("Enter a complete HTTPS server address.");
    await snap(page, "invalid");
    expect.soft(win.errors).toHaveLength(0);
    expect.soft(await page.locator("body").evaluate(el => getComputedStyle(el).backgroundColor)).toBe(bg[skin]);
    await expect(address).toHaveValue("murage.example");
    expect(win.closed()).toBe(false);
    for (const width of LOOK_WIDTHS) {
      await page.setViewportSize({ width, height: 360 });
      await layout(page);
    }
    await address.fill("https://server.example");
    await expect(page.getByRole("alert")).toBeHidden();
    expect(await address.getAttribute("aria-invalid")).toBeNull();
    win.emit("before-input-event", { type: "keyDown", key: "Escape" });
    expect(win.closed()).toBe(true);
    const cancel = prompt(page);
    cancel.emit("will-navigate", await button(page, "Cancel").evaluate((el: HTMLButtonElement) => el.form!.action + "?cancel=1"));
    expect(cancel.closed()).toBe(true);
    expect(await connect.evaluate((el: HTMLButtonElement) => el.formNoValidate || el.form!.noValidate)).toBe(true);
    expect(await connect.evaluate(el => getComputedStyle(el).backgroundColor)).toBe(orange[skin]);
  });

  const home = "11111111-1111-4111-8111-111111111111";
  const url = "https://viewer.example/?one=1&two=2";
  for (const [name, content, action] of [
    ["offline", cloudOfflinePage(home), "Try again"],
    ["viewer", viewer("The viewer did not respond.", url), "Open in browser"],
    ["signin", data(callbackPage(true)), ""],
    ["signin-error", data(callbackPage(false)), ""],
    ["newer", data(newerDataPage({ language: "en", version: "1.0.29", dark: skin === "dark" })), "Download Murage"],
    ["newer-de", data(newerDataPage({ language: "de", version: "1.0.29", dark: skin === "dark" })), "Murage herunterladen"],
  ] as const) test(`${name} follows the window theme and keeps its way out, ${skin}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: skin });
    const newer = name.startsWith("newer");
    await page.goto(content);
    for (const width of [newer ? 520 : 640, ...LOOK_WIDTHS]) {
      await page.setViewportSize({ width, height: newer ? 320 : name === "offline" ? 420 : 360 });
      if (width <= 640) await snap(page, name + width);
      expect.soft(await page.locator("body").evaluate(el => getComputedStyle(el).backgroundColor)).toBe(bg[skin]);
      await layout(page);
    }
    const heading = page.getByRole("heading");
    expect(await heading.evaluate(el => getComputedStyle(el).fontSize)).toBe("22px");
    if (!action) {
      await expect(heading).toHaveText(name === "signin" ? "You're signed in" : "Sign-in did not finish");
      await expect(page.locator("script, a, button")).toHaveCount(0);
      return;
    }
    const primary = page.getByRole(newer ? "button" : "link", { name: action });
    expect(await primary.evaluate(el => getComputedStyle(el).backgroundColor)).toBe(orange[skin]);
    if (newer) {
      await primary.click();
      await expect(page).toHaveTitle("murage-newer-data:download:1");
      await button(page, name === "newer" ? "Quit" : "Beenden").click();
      await expect(page).toHaveTitle("murage-newer-data:quit:2");
    } else {
      await expect(primary).toHaveAttribute("href", name === "viewer" ? url : `murage-home://${home}/`);
      if (name === "offline") await expect(page.getByText("Trying again in 30 s")).toBeVisible();
    }
  });
}

const choose = "Choose backup to restore";
const review = "Review restored installation";
const actions = [choose, "Make a backup now", "Make a recovery copy", "Choose backup", "Choose .zip file",
  review, "Save an older-style .zip recovery file", "Undo a restore", "Open diagnostics folder"];

// Use the actual preload argument mapping and controller. Stand in only for native picks, confirmations and disk work.
async function recovery(page: Page, skin: Skin, backupMode: boolean, foreign = false) {
  const confirmations: string[] = [];
  const picks: string[] = [];
  let wrong = false;
  let release: (() => void) | undefined;
  let wait: Promise<void> | undefined;
  const controller = createInstallationRecoveryController({
    isTrustedSender: () => true, isAvailable: () => !foreign, encryptedAvailable: () => !foreign,
    canRestoreSeparate: () => true, canCaptureSeparate: () => !foreign,
    canSetAsideForeign: () => foreign, setAsideForeign: () => confirmations.push("takeover"),
    chooseEncryptedBackup: async () => {
      picks.push("file");
      if (wait) await wait;
      return { name: "murage-backup.age", path: "/backup.age" };
    },
    chooseRecoveryIdentity: () => { picks.push("key"); return { recipient: "fixture" }; }, chooseEncryptedDestination: () => "/backup.age",
    chooseBackup: () => ({ name: "older.zip", path: "/older.zip" }),
    planSeparate: () => ({ dataDirectory: "/new" }),
    confirm: (_: unknown, action: string) => { confirmations.push(action); return false; },
    runCaptureSeparate: async (confirm: (preview: object) => Promise<boolean>) => { await confirm({}); return { status: "cancelled" }; },
    run: (operation: string) => {
      if (wrong) throw Object.assign(new Error(), { code: "AGE_PROCESS_FAILED" });
      return { operation, ok: true, snapshotId: "snapshot", sha256: "a".repeat(64), activationAvailable: operation === "review", reviewHash: "b".repeat(64), files: 1204, notice: "Review this copy first." };
    },
  });
  const context = { skin, backupMode, dataDirectory: "/data/Murage", startupFailure: backupMode || foreign ? null : "unnamed",
    ownership: foreign ? { claimKind: "primary" } : null,
    reason: foreign ? "Murage's data folder says it was last used on a computer with a different name. That does not mean anything is damaged, and reinstalling Murage won't change it." :
      backupMode ? "You are in Backup mode. Your bots, schedules and messaging apps are paused while you are here. Restore a backup or make one, or choose Return to workspace." :
      "Murage couldn't finish starting (code STARTUP_FAILED). Your data is kept as it is. Choose Retry startup. If it stops the same way, the details are in /logs/server.log." };
  let api: any;
  runInNewContext(fs.readFileSync(new URL("recovery/preload.cjs", shell), "utf8"), { require: () => ({
    contextBridge: { exposeInMainWorld: (_: string, value: unknown) => { api = value; } },
    ipcRenderer: { invoke: async (_: string, input: unknown) => ({ ...await controller.handle({}, input), context }) },
  }) });
  await page.exposeFunction("act", api.action);
  await page.addInitScript(() => { (window as any).murageRecovery = { action: (window as any).act }; });
  await page.goto(new URL("recovery/index.html", shell).href);
  await expect(button(page, foreign ? "Choose backup" : choose)).toBeEnabled();
  return { confirmations, picks, hold: () => { wait = new Promise<void>(resolve => { release = resolve; }); }, resume: () => release?.(), wrongKey: () => { wrong = true; } };
}

for (const [pick, restore, action] of [
  ["Choose backup", "Restore into a new folder", "restore-separate"],
  ["Choose .zip file", "Restore", "restore"],
  [choose, "Restore this backup", "restore-encrypted-new"],
]) test(`checked copy leads to ${action} by Tab and Enter`, async ({ page }) => {
  const foreign = action === "restore-separate";
  await page.setViewportSize({ width: 760, height: 690 });
  const host = await recovery(page, "light", !foreign, foreign);
  await button(page, pick).click();
  await expect(page.getByRole("heading", { name: "Backup checked." })).toBeFocused();
  if (foreign) {
    const takeover = button(page, "This is my computer, continue");
    await expect(takeover).toBeEnabled();
    const above = await takeover.evaluate(el => {
      const label = el.previousElementSibling;
      return label?.getClientRects().length && label.getBoundingClientRect().bottom <= el.getBoundingClientRect().top
        ? label.textContent : "";
    });
    expect.soft(above).toContain("/data/Murage");
    await snap(page, "checked-foreign");
  }
  const highlighted = await page.locator("button:enabled:visible").evaluateAll((buttons, color) =>
    buttons.filter(el => getComputedStyle(el).backgroundColor === color).map(el => el.textContent), orange.light);
  expect.soft(highlighted).toEqual([restore]);
  await page.keyboard.press("Tab");
  expect(await page.evaluate(() => document.activeElement?.textContent)).toBe(restore);
  await page.keyboard.press("Enter");
  await expect.poll(() => host.confirmations).toEqual([action]);
});

test("backup exclusions and key warning are visible before choosing", async ({ page }) => {
  await recovery(page, "dark", true);
  const row = page.locator("#encrypted-backup");
  expect.soft(await row.innerText()).toContain("the local VM, or folders outside Murage");
  expect(await row.innerText()).toContain("Without the recovery key a backup can't be opened.");
});

for (const skin of skins) for (const backupMode of [false, true]) {
  const mode = backupMode ? "Backup mode" : "Murage couldn't start";
  test(`recovery puts one next step first and keeps every way back, ${mode}, ${skin}`, async ({ page }) => {
    await recovery(page, skin, backupMode);
    for (const name of [...actions, backupMode ? "Return to workspace" : "Retry startup"]) await expect(button(page, name)).toBeEnabled();
    for (const width of [760, ...LOOK_WIDTHS]) {
      await page.setViewportSize({ width, height: 690 });
      if (width <= 900) await snap(page, "ways-" + width);
    }
    const colored = await page.locator("button:enabled:visible").evaluateAll((els, color) =>
      els.filter(el => getComputedStyle(el).backgroundColor === color).map(el => el.textContent), orange[skin]);
    expect(colored).toEqual([backupMode ? choose : "Retry startup"]);
    await expect(page.getByRole("heading", { name: "Ways back" })).toBeVisible();
    await page.getByLabel("About backups").click();
    await expect(page.getByText(/Without the recovery key/)).toBeVisible();
    await page.getByLabel("About backups").click();
    for (const width of LOOK_WIDTHS) {
      await page.setViewportSize({ width, height: 690 });
      await layout(page);
    }
  });
}

for (const skin of skins) test(`recovery separates selection, review and wrong key from ordinary choices, ${skin}`, async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 690 });
  const host = await recovery(page, skin, true);
  const check = async (name: string, title: string) => {
    for (const width of [760, 390]) {
      await page.setViewportSize({ width, height: 690 });
      await snap(page, name + width);
    }
    expect.soft(await page.locator("h1").textContent()).toBe(title);
    expect.soft(await page.evaluate(() => document.activeElement?.tagName)).toBe("H1");
    await layout(page);
  };
  host.hold();
  await button(page, choose).click();
  await expect(button(page, choose)).toBeDisabled();
  await snap(page, "busy");
  expect.soft(await page.locator("h1").textContent()).toBe("Working on it.");
  host.resume();
  await expect(button(page, "Restore this backup")).toBeEnabled();
  await check("selected", "Backup checked.");
  expect.soft(await page.locator("#legacy-recovery #preview").count()).toBe(0);
  await page.getByText("Backup details for support").click();
  await expect(page.getByText("snapshot", { exact: true })).toBeVisible();
  await button(page, "Restore this backup").click();
  await button(page, "Choose .zip file").click();
  await button(page, "Restore").click();
  await button(page, "Choose backup").click();
  await button(page, "Restore into a new folder").click();
  await button(page, review).click();
  await expect(button(page, "Approve and open")).toBeEnabled();
  await expect(page.getByText(/Review this copy first/)).toBeVisible();
  await check("review", "Restored, and paused until you review it.");
  await button(page, "Approve and open").click();
  await button(page, "Undo a restore").click();
  await button(page, "Make a backup now").click();
  await button(page, "Make a recovery copy").click();
  await expect(button(page, choose)).toBeEnabled();
  expect(host.confirmations).toEqual(["restore-encrypted-new", "restore", "restore-separate", "activate", "rollback", "backup-encrypted", "capture-separate"]);
  host.wrongKey();
  await button(page, choose).click();
  await expect(page.getByRole("alert")).toContainText("damaged");
  await check("key", "That key did not open this backup.");
  await expect(button(page, "Restore this backup")).toBeHidden();
  await button(page, choose).click();
  await expect(button(page, choose)).toBeEnabled();
  expect(host.picks).toEqual(["file", "key", "key", "file", "key", "file", "key"]);
});

test("recovery keeps the German ownership warning with its host-only action", async ({ page }) => {
  const { updateRecoveryWords } = await load("update-recovery-copy.mjs");
  const words = updateRecoveryWords("de");
  await page.setViewportSize({ width: 390, height: 690 });
  await page.addInitScript(messages => {
    (window as any).murageRecovery = { action: async () => ({
      setAsideAvailable: true, available: false, allowedActions: ["set-aside-foreign", "diagnostics", "retry"],
      context: { skin: "light", ownership: { claimKind: "primary" }, updateMessages: messages, dataDirectory: "/data/" + "a".repeat(150) },
    }) };
  }, words);
  await page.goto(new URL("recovery/index.html", shell).href);
  await expect(button(page, words["set-aside-foreign"])).toBeEnabled();
  await expect(page.getByText(words["set-aside-foreign-note"], { exact: true })).toBeVisible();
  await snap(page, "ownership-de");
  await layout(page);
});

for (const updatePause of [false, true]) test(`recovery keeps permitted controls only, update pause ${updatePause}`, async ({ page }) => {
    const allowedActions = ["state", "diagnostics", ...(updatePause ? [] : ["retry"])];
    await page.addInitScript(state => {
      (window as any).murageRecovery = { action: async () => state };
    }, { context: { oneTimeStep: !updatePause, updatePause }, allowedActions, encryptedAvailable: true, available: false });
    await page.goto(new URL("recovery/index.html", shell).href);
    await expect(button(page, "Open diagnostics folder")).toBeEnabled();
    await expect(button(page, "Choose backup to restore")).toBeHidden();
    if (updatePause) await expect(button(page, "Return to workspace")).toBeHidden();
    else await expect(button(page, "Open Murage again")).toBeEnabled();
});

test("startup keeps What's new, Minimize and Quit Murage in their own stages", async ({ page }) => {
  const { splashPage } = await load("startup-splash.mjs");
  const { upgradeView, UPGRADE_TEXT } = await load("upgrade-screen.mjs");
  await page.setViewportSize({ width: 480, height: 270 });
  await page.goto(splashPage({ mode: "update", language: "en", version: "1.0.28", reducedMotion: true }));
  await expect(button(page, "What's new")).toBeVisible();
  await page.setViewportSize({ width: 480, height: 470 });
  const state = upgradeView(UPGRADE_TEXT.en, "en", { phaseId: "migrating", percent: 41, etaMinutes: 3 });
  await page.evaluate(view => (window as any).__set(view), { ...state, kind: "upgrade" });
  await expect(button(page, "Minimize")).toBeVisible();
  await expect(button(page, "Quit Murage")).toBeVisible();
});
