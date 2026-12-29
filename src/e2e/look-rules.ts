// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ONE LOOK: the checks every look-<screen>.human.spec.ts shares. Each names what broke, so a red row reads by itself.
//
//   for (const width of LOOK_WIDTHS) test(`Health at ${width}`, async ({ page }) => {
//     await page.setViewportSize({ width, height: 900 });
//     await checkLook(page, page.getByRole("main", { name: "Health" }));
//   });
import { expect, type Locator, type Page } from "@playwright/test";

/** Phone, small window, laptop, wide screen. */
export const LOOK_WIDTHS = [390, 900, 1440, 2200] as const;
/** The narrowest phone, and both sides of every step of the page (page-area.css): for a part that must hold at the edges. */
export const LOOK_EDGES = [320, 360, 519, 520, 719, 720, 1319, 1320] as const;
const TARGET = 44;

/** Nothing is wider than its place: not the document, and no box in the page but a strip that scrolls inside itself. */
export async function noSidewaysScroll(page: Page, root: Locator): Promise<void> {
  const found = await root.evaluate((el) => {
    const out: string[] = [];
    const doc = document.documentElement;
    if (doc.scrollWidth > doc.clientWidth) out.push(`document ${doc.scrollWidth} > ${doc.clientWidth}`);
    const edge = el.getBoundingClientRect();
    for (const node of [el, ...el.querySelectorAll<HTMLElement>("*")]) {
      const box = node.getBoundingClientRect();
      if (!box.width || !box.height || node.closest(".sr-only, .lk-btn-size, svg")) continue;
      if (node.parentElement?.closest(".lk-chips")) continue;
      if (box.right > edge.right + 1 || box.left < edge.left - 1) out.push(`${node.tagName.toLowerCase()}.${node.className} "${(node.textContent ?? "").trim().slice(0, 40)}" ${Math.round(box.left)}..${Math.round(box.right)} outside ${Math.round(edge.left)}..${Math.round(edge.right)}`);
    }
    return out;
  });
  expect(found, `no sideways scroll at ${page.viewportSize()?.width}px`).toEqual([]);
}

/** No word is cut by a button, a card or a menu round it. An ellipsis is a choice, so words under one are left out. */
export async function noCutWords(root: Locator): Promise<void> {
  const found = await root.evaluate((el) => {
    const out: string[] = [];
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = walk.nextNode(); node; node = walk.nextNode()) {
      const parent = node.parentElement!;
      if (!node.textContent!.trim() || parent.closest(".sr-only, .lk-btn-size, .lk-chips, select, svg")) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const text = range.getBoundingClientRect();
      if (!text.width) continue;
      for (let box: Element | null = parent; box; box = box === el ? null : box.parentElement) {
        const style = getComputedStyle(box);
        if (style.textOverflow === "ellipsis") break;
        const clips = style.overflowX !== "visible";
        if (!clips && !box.matches("button, .lk-badge, .lk-pick")) continue;
        const edge = box.getBoundingClientRect();
        const scrolls = style.overflowY === "auto" || style.overflowY === "scroll";
        if (text.left < edge.left - 1 || text.right > edge.right + 1 || (!scrolls && (text.top < edge.top - 1 || text.bottom > edge.bottom + 1))) { out.push(`"${node.textContent!.trim().slice(0, 40)}" by ${box.tagName.toLowerCase()}.${box.className}`); break; }
        if (scrolls) break;
      }
    }
    return out;
  });
  expect(found, "no word is cut").toEqual([]);
}

/** At most one primary button: the one obvious next step. */
export async function onePrimary(root: Locator): Promise<void> {
  const names = await root.locator('.lk-btn[data-kind="primary"]:visible').allInnerTexts();
  expect(names.length, `one primary button at most, found: ${names.join(", ")}`).toBeLessThanOrEqual(1);
}

/** Every action is drawn as a button, never as underlined words. */
export async function noUnderlinedActions(root: Locator): Promise<void> {
  const found = await root.evaluate((el) => [...el.querySelectorAll<HTMLElement>("button, a, [role=button]")]
    .filter((node) => node.getClientRects().length && [node, ...node.querySelectorAll("*")].some((part) => getComputedStyle(part).textDecorationLine.includes("underline")))
    .map((node) => (node.textContent ?? "").trim().slice(0, 40)));
  expect(found, "no underlined action").toEqual([]);
}

/** #46: the answers of one request lie clearly apart, so a press that lands a little off hits nothing. Where a phone
 *  has no room for both on one line (`oneLine` false) the same space lies between the two lines. */
export const ANSWERS_APART = 16;
export async function answersApart(group: Locator, oneLine = true): Promise<void> {
  const boxes = await Promise.all((await group.getByRole("button").all()).map((one) => one.boundingBox()));
  expect(boxes.length, "a yes and a no").toBeGreaterThanOrEqual(2);
  for (let at = 1; at < boxes.length; at++) {
    const a = boxes[at - 1]!, b = boxes[at]!, beside = b.x - a.x - a.width, below = b.y - a.y - a.height;
    expect(Math.max(beside, below), "clear space between two answers").toBeGreaterThanOrEqual(ANSWERS_APART);
    if (oneLine) expect(b.y, "both answers on one line").toBe(a.y);
  }
}

/** Every control answers a finger over 44 by 44 px. Measured by asking the page what lies there, so a control that is
 * drawn smaller and only widens its hit area passes, and one covered by a neighbour does not. */
export async function touchTargets(root: Locator): Promise<void> {
  // A control that is switched off takes no press, so there is nothing for a finger to miss.
  const controls = root.locator(":is(button, input, select, textarea):enabled:visible, a[href]:visible, summary:visible");
  const small: string[] = [];
  for (const control of await controls.all()) {
    await control.scrollIntoViewIfNeeded();
    const bad = await control.evaluate((el, size) => {
      const host = el.matches("input, select, textarea") ? el.closest("label, .lk-field") ?? el : el;
      host.scrollIntoView({ block: "nearest" }); // the whole target, not only the tick inside it
      const row = el.matches(".lk-row-hit") ? el.closest(".lk-row, .lk-side")! : host;
      const box = row.getBoundingClientRect();
      // A row's own buttons lie over it on purpose, so a row is measured by its box.
      if (row !== host) return box.height + 0.5 >= size && box.width >= size ? null : `${Math.round(box.width)}x${Math.round(box.height)}`;
      const x = box.left + box.width / 2, y = box.top + box.height / 2, reach = size / 2 - 1;
      const points: [string, number, number][] = [["left", x - reach, y], ["right", x + reach, y], ["top", x, y - reach], ["bottom", x, y + reach]];
      const missed = points.filter(([, px, py]) => { const hit = document.elementFromPoint(px, py); return !hit || !(host === hit || host.contains(hit)); });
      return missed.length ? `${Math.round(box.width)}x${Math.round(box.height)}, a finger misses it at the ${missed.map(([side]) => side).join(", ")}` : null;
    }, TARGET);
    if (bad) small.push(`${(await control.getAttribute("aria-label")) || (await control.innerText().catch(() => "")).trim().slice(0, 40) || "unnamed control"}: ${bad}`);
  }
  expect(small, `every target is ${TARGET} px on touch`).toEqual([]);
}

/** Every control has a name a screen reader can say. */
export async function everyControlNamed(root: Locator): Promise<void> {
  const unnamed: string[] = [];
  for (const control of await root.locator("button:visible, a[href]:visible, input:visible, select:visible, textarea:visible").all()) {
    // A name with a colon is quoted as a whole: - 'button "More: Sable"'
    if (!/^- '?\w+ ["/]/.test((await control.ariaSnapshot()).split("\n")[0]!.trim())) unnamed.push(await control.evaluate((el) => el.outerHTML.slice(0, 120)));
  }
  expect(unnamed, "every control has a spoken name").toEqual([]);
}

/** All of it. Touch size is asked on a page as narrow as a phone, and wherever the pointer is a finger. */
export async function checkLook(page: Page, root: Locator): Promise<void> {
  await expect(root).toBeVisible();
  await noSidewaysScroll(page, root);
  await onePrimary(root);
  await noUnderlinedActions(root);
  await everyControlNamed(root);
  const touch = await page.evaluate(() => matchMedia("(pointer: coarse)").matches);
  if (touch || ((await root.boundingBox())?.width ?? Infinity) < 520) await touchTargets(root);
}
