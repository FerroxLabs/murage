// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The model picker, version 5 (1.0.28), in a real browser: one size in every state, inside a small window too, both skins, the
// phone's sheet, the keys, and no motion where the person asked for none. What it says and sends is
// ModelPicker.accounts.dom.test.ts. Own page, own Vite, no harness: look-picker-fixture.tsx.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createServer, type ViteDevServer } from "vite";
import { safeWipeSync } from "../../server/testing/safe-wipe.mjs";
import { everyControlNamed, noSidewaysScroll, noUnderlinedActions, onePrimary, touchTargets } from "./look-rules";
import { expect, test, type Page } from "./page-error-guard";
import tailwindcss from "./scoped-tailwind";

const root = fileURLToPath(new URL("../../", import.meta.url));
let server: ViteDevServer, origin: string, cache: string;

test.beforeAll(async () => {
  cache = mkdtempSync(join(tmpdir(), "murage-look-picker-"));
  const store = join(root, "src/e2e/look-picker-store.tsx");
  server = await createServer({
    configFile: false, root, cacheDir: cache, envFile: false, resolve: { alias: { "@": join(root, "src") } },
    server: { host: "127.0.0.1", watch: null, hmr: false },
    // The packages behind the app's text blocks are named too: found late, they made the page load a second copy of React.
    optimizeDeps: { noDiscovery: true, include: ["react", "react-dom", "react-dom/client", "react/jsx-runtime", "react/jsx-dev-runtime", "lucide-react", "zod", "clsx", "tailwind-merge", "react-markdown", "remark-gfm", "dompurify", "katex", "shiki/core", "shiki/engine/javascript",
      ...["bash", "css", "diff", "go", "html", "javascript", "json", "jsx", "markdown", "python", "rust", "shellscript", "sql", "tsx", "typescript", "yaml"].map((lang) => `shiki/langs/${lang}.mjs`), "shiki/themes/github-dark-default.mjs", "shiki/themes/github-light-default.mjs"] },
    plugins: [react(), tailwindcss(), {
      name: "look-picker-page", enforce: "pre",
      resolveId: (id) => id === "@/state/store" || /\/src\/state\/store(?:\.tsx?)?$/.test(id) ? store : undefined,
      configureServer(vite) { vite.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith("/__picker")) return next();
        res.setHeader("content-type", "text/html");
        void vite.transformIndexHtml("/__picker", '<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Picker</title><body><div id="root"></div><script type="module" src="/src/e2e/look-picker-fixture.tsx"></script></body></html>').then((html) => res.end(html), next);
      }); },
    }],
  });
  await server.listen(0);
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("No fixture port");
  origin = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => { await server?.close(); if (cache) safeWipeSync(cache); });

const menu = (page: Page) => page.getByRole("dialog", { name: new URL(page.url()).searchParams.get("shape") === "settings" ? "Sable runs on" : "Only this chat", exact: true });
const account = (page: Page, id: string) => page.locator(`[data-account="${id}"]`);
const actions = (page: Page) => page.evaluate(() => (window as unknown as { actions: unknown[] }).actions);
async function open(page: Page, search = "", size: [number, number] = [1440, 900]) {
  await page.setViewportSize({ width: size[0], height: size[1] });
  await page.goto(`${origin}/__picker?${search}`);
  await (search.includes("shape=phone") ? page.getByRole("button", { name: "Sable" }) : page.locator('[aria-haspopup="dialog"]')).click({ timeout: 30_000 });
  await expect(menu(page)).toBeVisible({ timeout: 30_000 });
  await expect(menu(page).locator("[data-account]").first()).toBeVisible();
}
/** The shared look rules. The approved pictures underline "Sign in" and "Not working" in the accounts column: a state inside a row
 *  that is itself the button. Nothing else here may be underlined. */
async function checkLook(page: Page): Promise<void> {
  const root = menu(page);
  await noSidewaysScroll(page, root); await onePrimary(root); await everyControlNamed(root);
  for (const part of await root.locator(".mp-right, .mp-foot, .mp-block").all()) await noUnderlinedActions(part);
}
/** Every state the pictures show, by the page's address and the presses that lead there. */
const STATES: [string, string, (page: Page) => Promise<unknown>][] = [
  ["main", "bot=flux", async () => {}],
  ["credit", "bot=flux&credit=1", async (page) => { await expect(account(page, "flux").locator("[data-flux-credit-left]")).toBeVisible(); }],
  ["claude", "", async () => {}],
  ["look", "bot=flux", (page) => account(page, "engine:claude").click()],
  ["own", "", async page => {
    await page.locator('[data-section="keys"] > button').click();
    await account(page, "connection:key-1").locator("button").click();
  }],
  ["used", "used=1", async () => {}],
  ["busy", "busy=1", async () => {}],
  ["runs", "bot=flux", (page) => account(page, "engine:codex").click()],
  ["noflux", "accounts=noflux", (page) => account(page, "engine:fuigo").click()],
  ["signin", "", async page => { await page.locator("[data-more-engines]").click(); await account(page, "engine:grok").click(); }],
  ["broken", "", (page) => account(page, "engine:kimi").click()],
  ["local", "bot=local", async () => {}],
  ["server", "bot=server", async (page) => {
    // a server on this computer nobody recognised: named, and never said to run here or to cost nothing
    await expect(page.locator("[data-account-about]")).toHaveText("You reach these models through 127.0.0.1:8080. Murage can't tell where they run or who pays.");
    await expect(page.locator('[data-account="through:127.0.0.1:8080"]')).toContainText("Through 127.0.0.1:8080");
    // its name has room beside "In use", also where every account has one line
    expect(await page.locator('[data-account="through:127.0.0.1:8080"] .mp-section b').first().evaluate((node) => node.clientWidth)).toBeGreaterThan(60);
  }],
  ["server-find", "bot=server", (page) => page.getByRole("searchbox").fill("house")],
  ["gone", "bot=gone", async () => {}],
  ["one", "accounts=one", async () => {}],
  ["12", "accounts=12", async () => {}],
  ["add", "", (page) => page.locator("[data-add-account]").click()],
  ["find", "", (page) => page.getByRole("searchbox").fill("opus 5.5")],
];
for (const [name, search, go] of STATES) for (const skin of ["dark", "light"]) {
  test(`${name}, ${skin}: one size, both columns keep the rules, nothing is cut`, async ({ page }, info) => {
    await open(page, `${search}&skin=${skin}`);
    await go(page);
    await page.waitForTimeout(200);
    await page.screenshot({ path: info.outputPath(`m4-${name}-${skin}.png`) });
    if (name === "used") await expect(menu(page).locator(".mp-status .mp-used")).toHaveCSS("color", await menu(page).locator("[data-used] b").evaluate(el => getComputedStyle(el).color));
    const box = (await menu(page).boundingBox())!;
    expect([Math.round(box.width), Math.round(box.height)]).toEqual([760, 600]);
    await checkLook(page);
    // a small window keeps all of it inside, 8 px from every edge
    await page.setViewportSize({ width: 1000, height: 600 });
    await expect.poll(async () => { const small = (await menu(page).boundingBox())!; return small.x >= 8 && small.y >= 0 && small.x + small.width <= 992 && small.y + small.height <= 592; }).toBe(true);
    await page.screenshot({ path: info.outputPath(`m4-${name}-${skin}-1000x600.png`) });
    await checkLook(page);
  });
}

for (const size of [[390, 844], [320, 568]] as [number, number][]) for (const [name, search, go] of STATES.filter(([state]) => state !== "runs")) {
  test(`phone ${size[0]}, ${name}: the sheet, every target for a finger`, async ({ page }, info) => {
    const accountInUse = search.includes("bot=flux") ? "flux" : "engine:claude";
    await open(page, `${search}&shape=phone`, size);
    // the account in use is already open, and pressing it would close it
    if (!(name === "claude" && accountInUse === "engine:claude")) await go(page);
    await page.waitForTimeout(300);
    await page.screenshot({ path: info.outputPath(`m4-phone-${size[0]}-${name}.png`) });
    const box = (await menu(page).boundingBox())!;
    // a search takes the whole height, for the keyboard; every other state is 85dvh
    expect(Math.round(box.height)).toBe(name.endsWith("find") ? size[1] - 8 : Math.round(size[1] * 0.85));
    await checkLook(page);
    await touchTargets(menu(page));
    expect(await actions(page)).toEqual([]);
  });
}
for (const size of [[390, 844], [1280, 800]] as [number, number][]) test(`an Ollama model nobody has seen run here, ${size[0]}: its row says only what it is reached through`, async ({ page }, info) => {
  await open(page, `bot=ollama${size[0] < 600 ? "&shape=phone" : ""}`, size);
  const row = account(page, "through:Ollama").locator(".mp-section");
  await expect(row).toBeVisible();
  await expect(row).toContainText("Through Ollama");
  expect(await row.innerText()).not.toMatch(/computer|here|pay/i);
  // the ones that did run here keep their own account
  await expect(account(page, "local")).toBeVisible();
  await page.waitForTimeout(300);
  await page.screenshot({ path: info.outputPath(`ollama-${size[0]}.png`) });
  await checkLook(page);
});
test("the selected server is named without clipping", async ({ page }) => {
  for (const [view, name] of [["ollama","Ollama"], ["server","127.0.0.1:8080"]] as const) {
    await open(page, "bot=" + view, [1280,800]);
    await page.evaluate(() => document.fonts.ready);
    const section = account(page, "through:" + name);
    const title = section.locator(".mp-section");
    await expect(title).toHaveAccessibleName("Through " + name);
    await expect(title).toHaveAttribute("aria-expanded", "true");
    await expect(section.locator('[aria-checked="true"]')).toBeVisible();
    for (const part of [title, title.locator("b"), section.locator(".mp-words").first()]) {
      expect(await part.evaluate(node => node.scrollWidth - node.clientWidth)).toBe(0);
    }
  }
});
test("phone: pin and change the engine without leaving the sheet", async ({ page }, info) => {
  await open(page, "bot=flux&shape=phone", [390, 844]);
  await page.locator("[data-exact-model]").click();
  await expect(account(page,"flux").getByRole("radio", {name:/Claude Opus 5.5/})).toBeVisible();
  await page.screenshot({ path: info.outputPath("m5-phone-390-exact.png") });
  await touchTargets(menu(page));
  await account(page,"engine:claude").click();
  expect(await actions(page)).toEqual([]);
  await page.locator('[data-flux-lean="auto"]').click();
  expect((await actions(page)).at(-1)).toMatchObject({ type: "setModel", selection: { instanceId: "claude", model: "flux-auto" } });
});
test("a bot's settings: the same accounts in one column", async ({ page }, info) => {
  await open(page, "shape=column", [900, 900]);
  await page.screenshot({ path: info.outputPath("m4-column.png") });
  await checkLook(page);
});

test("a bot's settings: every account says who pays whole, and no empty band stands under the lists", async ({ page }) => {
  // the effort of a bot has its own card in its settings: the picker has nothing to say at its foot
  await open(page, "shape=settings");
  expect(await page.locator(".mp-acct .mp-status, .mp-acct .mp-status > span").evaluateAll((nodes) => nodes.filter((node) => node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).overflowX !== "visible").map((node) => node.textContent))).toEqual([]);
  await expect(page.locator(".mp-foot")).toBeHidden();
});
test("a bot's settings with room: the same two columns as in the chat, whole inside the window, however small it is", async ({ page }, info) => {
  for (const [width, height] of [[1440, 900], [900, 600], [800, 480]] as [number, number][]) {
    await open(page, "shape=settings&accounts=12", [width, height]);
    await page.waitForTimeout(150);
    await page.screenshot({ path: info.outputPath(`m4-settings-${width}x${height}.png`) });
    const [left, right, box] = [await menu(page).locator(".mp-left").boundingBox(), await menu(page).locator(".mp-right").boundingBox(), await menu(page).boundingBox()];
    expect(right!.x).toBeGreaterThanOrEqual(left!.x + left!.width - 1);
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.y + box!.height).toBeLessThanOrEqual(height);
    await checkLook(page);
  }
});
/** What a person sees of a node: its own opacity times every parent's. */
const seen = (page: Page, css: string) => page.locator(css).evaluateAll((nodes) => nodes.map((node) => { let all = 1; for (let at: Element | null = node; at; at = at.parentElement) all *= Number(getComputedStyle(at).opacity); return Math.round(all * 100) / 100; }));
for (const [name, search, size] of [["chat", "busy=1", [1440, 900]], ["chat on Flux", "busy=1&bot=flux", [1440, 900]], ["phone", "busy=1&bot=flux&shape=phone", [390, 844]], ["small phone", "busy=1&bot=flux&shape=phone", [320, 568]]] as [string, string, [number, number]][]) {
  test(`locked, ${name}: every choice is dimmed, the reason is not, on a line of its own, and the levels do not run together`, async ({ page }, info) => {
    await open(page, search, size);
    await page.waitForTimeout(300);
    await page.screenshot({ path: info.outputPath("m4-locked.png") });
    const rows = await seen(page, "[data-model-choice]");
    expect(rows.length).toBeGreaterThan(2);
    expect(new Set(rows)).toEqual(new Set([0.45]));
    expect(new Set(await seen(page, ".mp-effort [role=radio]"))).toEqual(new Set([0.45]));
    const why = page.locator("[data-thread-model-busy]"), note = (await why.boundingBox())!, strip = (await page.locator(".mp-effort").boundingBox())!;
    await expect(why).toBeInViewport({ ratio: 1 });
    expect(await seen(page, "[data-thread-model-busy]")).toEqual([1]);
    expect(note.y + note.height <= strip.y || strip.y + strip.height <= note.y).toBe(true);
    const levels = await page.locator(".mp-effort [role=radio]").evaluateAll((nodes) => nodes.map((node) => { const range = document.createRange(); range.selectNodeContents(node); const text = range.getBoundingClientRect(), box = node.getBoundingClientRect(); return { left: text.left - box.left, right: box.right - text.right }; }));
    expect(levels.length).toBe(3);
    for (const level of levels) { expect(level.left).toBeGreaterThanOrEqual(3); expect(level.right).toBeGreaterThanOrEqual(3); }
  });
}
test("twelve accounts: the one in use is said whole, and the list ends on a whole row or a fade", async ({ page }) => {
  await open(page, "accounts=12");
  const cut = await page.locator('[data-account]:has([data-in-use]) :is(.mp-name > span, .mp-status, .mp-status > span)').evaluateAll((nodes) => nodes.filter((node) => node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).overflowX !== "visible").map((node) => node.textContent));
  expect(cut).toEqual([]);
  await expect(page.locator('[data-account]:has([data-in-use]) .mp-status')).toHaveText("In use");
  const end = await page.locator(".mp-accts").evaluate((list) => { const box = list.getBoundingClientRect(), whole = [...list.querySelectorAll(".mp-acct")].every((row) => { const at = row.getBoundingClientRect(); return at.bottom <= box.bottom + 1 || at.top >= box.bottom - 1; }), fade = getComputedStyle(list, "::after"); return { whole, fade: fade.content !== "none" && fade.backgroundImage.includes("gradient") }; });
  expect(end.whole || end.fade).toBe(true);
  await page.locator("[data-more-engines]").click();
  const rail = page.locator(".mp-accts");
  const thumb = () => rail.evaluate(list => getComputedStyle(list, "::-webkit-scrollbar-thumb").backgroundColor);
  const idle = "rgba(0, 0, 0, 0)";
  await expect.poll(thumb).toBe(idle);
  const fine = await page.evaluate(() => matchMedia("(hover: hover) and (pointer: fine)").matches);
  const before = await rail.evaluate(list => list.scrollTop);
  await rail.evaluate(list => { list.scrollTop = list.scrollTop ? 0 : 80; });
  await expect.poll(() => rail.evaluate(list => list.scrollTop)).not.toBe(before);
  await expect(rail).toHaveAttribute("data-scrolling", "");
  // Only a fine pointer gets the custom thumb. Touch keeps the browser scrollbar.
  if (fine) await expect.poll(thumb).not.toBe(idle);
  else await expect(rail).toHaveCSS("overflow-y", "auto");
  await expect(rail).not.toHaveAttribute("data-scrolling", "");
  await expect.poll(thumb).toBe(idle);
});
for (const size of [[390, 844], [320, 568]] as [number, number][]) test(`phone ${size[0]}: Flux as drawn, with its price marks, tier descriptions and payer, and the full two by two grid in view`, async ({ page }) => {
  await open(page, "bot=flux&shape=phone", size);
  await page.waitForTimeout(300);
  for (const [index, tier] of ["fast", "standard", "reasoning"].entries()) {
    const cell = page.locator(`[data-flux-lean="${tier}"]`);
    await expect(cell.locator("[data-cost]")).toBeVisible();
    await expect(cell.locator("[data-cost]")).toHaveAttribute("data-cost", String(index + 1));
    await expect(cell).toContainText(["Quick answers","Everyday work","Hard problems"][index]!);
  }
  await expect(account(page, "flux").locator(".mp-section")).toContainText("Flux credit");
  await expect(account(page, "flux").locator(".mp-section")).toBeInViewport({ ratio: 1 });
  // not merely inside the window: not under the foot either
  const foot = (await page.locator(".mp-foot").boundingBox())!, next = (await account(page,"flux").locator(".mp-trough").boundingBox())!;
  expect(next.y + next.height).toBeLessThanOrEqual(foot.y + 1);
});
test("What runs it does not cover the choice", async ({ page }) => {
  await open(page, "bot=flux");
  await account(page, "engine:fuigo").click();
  const card = (await page.locator(".mp-heading").boundingBox())!;
  for (const row of await page.locator(".mp-right [data-model-choice]").all()) { if (!await row.isVisible()) continue; const box = (await row.boundingBox())!; expect(box.y >= card.y + card.height - 1 || box.y + box.height <= card.y + 1).toBe(true); }
  await expect(page.locator('[data-model-choice][aria-checked="true"]')).toBeInViewport({ ratio: 1 });
});

for (const shape of ["desktop", "phone"]) test(`${shape}: keyboard announces the ChatGPT plan and saves the focused sign-in`, async ({ page }, info) => {
  await open(page, `bot=codex&accounts=plans&shape=${shape}`, shape === "phone" ? [390, 844] : [1440, 900]);
  const heading = page.getByRole("button", { name: /With your ChatGPT plan · Murage sign-in/ });
  await heading.press("Enter");
  await page.keyboard.press("ArrowUp");
  const focused = page.locator('[role="radio"]:focus');
  const previous = await focused.ariaSnapshot();
  await heading.press("ArrowDown");
  const current = await focused.ariaSnapshot();
  await page.screenshot({ path: info.outputPath(`plans-${shape}.png`) });
  expect(await actions(page)).toEqual([]);
  await page.keyboard.press(shape === "phone" ? "Space" : "Enter");
  expect({ previous, current, saved: await actions(page) }).toEqual({
    previous: expect.stringMatching(/GPT-6\.1 Sol Mini.*With your ChatGPT plan · Codex sign-in/),
    current: expect.stringMatching(/GPT-6\.1 Sol.*With your ChatGPT plan · Murage sign-in/),
    saved: [expect.objectContaining({ type: "setModel", selection: { instanceId: "codex", model: "gpt-6.1-sol", connectionId: "work" } })],
  });
});

for (const shape of ["desktop", "phone"]) test(`${shape}: keyboard follows the named key and announces the payer on every Flux choice`, async ({ page }, info) => {
  await open(page, `accounts=keys&shape=${shape}`, shape === "phone" ? [390, 844] : [1440, 900]);
  await page.locator("[data-exact-model]").press("Enter");
  const flux = await account(page, "flux").getByRole("radio").all();
  await page.getByRole("button", { name: /With your own key/ }).press("Enter");
  await page.getByRole("button", { name: /Your Anthropic key/ }).press("Enter");
  const heading = page.getByRole("button", { name: /Your key “Studio”/ });
  await heading.press("Enter");
  await page.keyboard.press("ArrowDown");
  const focused = page.locator('[role="radio"]:focus');
  const current = await focused.ariaSnapshot();
  await page.screenshot({ path: info.outputPath(`keys-${shape}.png`) });
  expect(await actions(page)).toEqual([]);
  const names = await Promise.all(flux.map(row => row.ariaSnapshot()));
  await focused.click();
  expect({ current, saved: await actions(page) }).toEqual({
    current: expect.stringMatching(/Opus 5\.5.*Your key “Studio” · Anthropic bills you/),
    saved: [expect.objectContaining({ type: "setModel", selection: { instanceId: "claude", model: "claude-opus-5-5", connectionId: "key-2" } })],
  });
  expect(names).toEqual(expect.arrayContaining([expect.stringMatching(/Auto/), expect.stringMatching(/Opus/)]));
  for (const name of names) expect(name).toMatch(/With Flux Router.*Flux credit/);
});

test("the keys: focus on the model in use, across the columns, typing searches without losing a letter, Escape clears then closes", async ({ page }) => {
  await open(page);
  await expect(page.locator('[data-model-choice][aria-checked="true"]')).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(account(page, "engine:claude")).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(account(page, "engine:codex")).toBeFocused();
  await expect(page.locator("[data-just-looking]")).toContainText("Just looking. Sable still uses Claude, Opus 5.5 with your Claude plan until you pick a model here.");
  await page.keyboard.press("ArrowRight");
  await page.keyboard.type("sonnet");
  await expect(page.getByRole("searchbox")).toHaveValue("sonnet");
  await expect(page.getByRole("searchbox")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("searchbox")).toHaveValue("");
  await expect(page.getByRole("searchbox")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);
  await expect(page.locator('[aria-haspopup="dialog"]')).toBeFocused();
  expect(await actions(page)).toEqual([]);
});

test("a person who asked for less motion gets none", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await open(page);
  expect(await menu(page).evaluate((el) => [el, ...el.querySelectorAll("*")].flatMap((node) => { const style = getComputedStyle(node); return [style.animationName, style.transitionDuration]; }).filter((value) => value !== "none" && !/^(0s|1e-0\d+s|0\.0*1s)(, (0s|1e-0\d+s))*$/.test(value)))).toEqual([]);
});
for (const size of [[390, 844], [320, 568]] as [number, number][]) test(`locked, phone ${size[0]}: the reason stays in view above the results while the search has the focus`, async ({ page }, info) => {
  await open(page, "busy=1&bot=flux&shape=phone", size);
  const why = page.getByText("Sable is working. Stop it or wait for the answer, then change the model or effort.").filter({ visible: true });
  await expect(why).toHaveCount(1);
  const search = menu(page).getByRole("searchbox");
  await search.click();
  for (const words of ["", "claude"]) {
    await search.fill(words);
    await expect(search).toBeFocused();
    await expect(why).toHaveCount(1);
    await expect(why).toBeInViewport({ ratio: 1 });
    // the phone's keyboard covers the lower half: the reason stands above the list, under the search
    const [line, field, list] = [(await why.boundingBox())!, (await search.boundingBox())!, (await menu(page).locator(".mp-scroll").boundingBox())!];
    expect(line.y).toBeGreaterThanOrEqual(field.y + field.height - 1);
    expect(line.y + line.height).toBeLessThanOrEqual(list.y + 1);
  }
  await page.screenshot({ path: info.outputPath("locked-search.png") });
  await checkLook(page);
});

test("search visibly discloses Flux credit before a paid pick", async ({ page }) => {
  await open(page);
  await page.getByRole("searchbox").fill("opus");
  const payer = page.locator('[data-model-key*="flux-"] [data-row-pays]');
  await expect(payer.first()).toBeVisible();
  for (const line of await payer.all()) {
    await line.scrollIntoViewIfNeeded();
    await expect(line).toBeInViewport();
    expect(await line.innerText()).toContain("Flux credit");
  }
});
