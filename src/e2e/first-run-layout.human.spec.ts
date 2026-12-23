// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// THE FIRST RUN HAS AIR, AND THE DEMO STAYS ON SCREEN.
//
// Seen on a signed build: the example brief, the line under it and the Flux card were butted together with no gap, and
// the moment the Flux card arrived the chat jumped to its last line, so the brief the step is built around had scrolled
// out of view before anybody saw it. This walks the first run the way it arrives, one card at a time through the
// product's own routes, and at every step checks what a person sees:
//
//   1. AIR. No two of the Chief's blocks touch: every gap is at least the transcript's own row gap (12px).
//   2. THE NEWEST CARD ARRIVES TOP FIRST. The top of the card that just came in is on screen.
//   3. THE DEMO STAYS VISIBLE. Once the Flux card has mounted, the example brief's top is in the upper half of the pane.
//
// The layout checks are soft: a run walks every step and reports every failure (with its screenshot), not just the first.
//
// One harness is one first run (nothing resets a checklist), so a run walks one window size: FRL_VIEWPORT=1288x810 for
// the reported Mac window, 1440x900 by default. SHOTS=<dir> keeps a screenshot of every step.
import { join } from "node:path";

import type { Page } from "@playwright/test";

import { FIRST_RUN_COPY } from "../lib/first-run-copy";
import { chiefHasSpoken } from "./first-run-chief";
import { expect, test } from "./fixtures";
import { HARNESS_URL, desktopHeaders } from "./rig";

const [WIDTH, HEIGHT] = (process.env.FRL_VIEWPORT ?? "1440x900").split("x").map(Number) as [number, number];
const SHOTS = process.env.SHOTS ?? "";
const LABEL = process.env.SHOT_LABEL ?? "run";
/** VirtualTranscript's `pb-3`, the gap between two ordinary chat messages (half a pixel of rounding allowed). */
const ROW_GAP = 11.5;
const BRIEF_FRAME = FIRST_RUN_COPY.flux["sample-brief"].frameTitle;

async function harness(method: string, path: string, body?: unknown): Promise<any> {
  const response = await fetch(`${HARNESS_URL}${path}`, {
    method,
    headers: { ...(await desktopHeaders()), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} → ${response.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

const stepOf = (view: any, id: string) => view.steps.find((entry: { id: string }) => entry.id === id);

async function shot(app: Page, step: string): Promise<void> {
  if (SHOTS) await app.screenshot({ path: join(SHOTS, `${LABEL}-${WIDTH}x${HEIGHT}-${step}.png`) });
}

/** Wait until the transcript stops moving (cards measure in, frames load), then let two more frames pass. */
async function settled(app: Page): Promise<void> {
  const read = () => app.getByTestId("chat-scroll").evaluate((el) => `${el.scrollTop}|${el.scrollHeight}`);
  let last = "";
  await expect.poll(async () => {
    const now = await read();
    const same = now === last;
    last = now;
    return same;
  }, { intervals: [300], timeout: 15_000 }).toBe(true);
}

/** The Chief's blocks (bubbles and the brief's frame) in reading order, and the gap above each one. */
async function gaps(app: Page): Promise<{ gap: number; above: string; below: string }[]> {
  return app.getByTestId("chat-scroll").evaluate((scroller) => {
    const all = Array.from(scroller.querySelectorAll<HTMLElement>("[data-row] .rounded-2xl.bg-card, [data-row] figure"));
    const blocks = all.filter((el) => el.getBoundingClientRect().height > 0 && !all.some((other) => other !== el && other.contains(el)));
    const boxes = blocks
      .map((el) => ({ top: el.getBoundingClientRect().top, bottom: el.getBoundingClientRect().bottom, what: (el.textContent ?? "").trim().slice(0, 40) }))
      .sort((a, b) => a.top - b.top);
    return boxes.slice(1).map((box, i) => ({ gap: Math.round((box.top - boxes[i]!.bottom) * 10) / 10, above: boxes[i]!.what, below: box.what }));
  });
}

async function hasAir(app: Page, where: string, least = 0): Promise<void> {
  const found = await gaps(app);
  expect.soft(found.length, `${where}: fewer blocks on screen than this step draws`).toBeGreaterThanOrEqual(least);
  const touching = found.filter((entry) => entry.gap < ROW_GAP);
  expect.soft(touching, `${where}: blocks closer than a chat message gap`).toEqual([]);
}

/** Where an element's top sits in the transcript pane: 0 is the pane's top edge, 1 its bottom edge. */
async function topInPane(app: Page, selector: string): Promise<number> {
  return app.getByTestId("chat-scroll").evaluate((scroller, css) => {
    const target = Array.from(scroller.querySelectorAll(css)).at(-1);
    if (!target) return Number.NaN;
    const pane = scroller.getBoundingClientRect();
    return (target.getBoundingClientRect().top - pane.top) / scroller.clientHeight;
  }, selector);
}

async function newestCardTopFirst(app: Page, where: string): Promise<void> {
  const at = await topInPane(app, "[data-row]");
  expect.soft(at, `${where}: the newest card's top must be on screen (0..1 of the pane)`).toBeGreaterThanOrEqual(0);
  expect.soft(at, `${where}: the newest card's top must be on screen (0..1 of the pane)`).toBeLessThan(1);
}

// A card that arrived with the pane not following (step 4's boxes were ticked lower down, so the pane was left short
// of the end) landed wherever the end happened to be: under the pane on the reported Mac (1.156 at step 5), behind the
// composer and its notice on Linux with "Jump to latest" showing. A new card is the step the owner is on: all of it is
// in view above the composer, or (taller than that) it arrives top first.
async function newestCardInView(app: Page, where: string): Promise<void> {
  const box = await app.getByTestId("chat-scroll").evaluate((scroller) => {
    const pane = scroller.getBoundingClientRect(), row = Array.from(scroller.querySelectorAll("[data-row]")).at(-1)!.getBoundingClientRect();
    const seen = Math.min(pane.bottom, document.querySelector("[data-composer]")?.getBoundingClientRect().top ?? pane.bottom);
    return { top: (row.top - pane.top) / scroller.clientHeight, hidden: (row.bottom - seen) / scroller.clientHeight };
  });
  const hidden = box.top >= 0 && box.top <= 0.1 ? 0 : Math.round(box.hidden * 1000) / 1000;
  expect.soft(hidden, `${where}: the newest card must be in view above the composer, whole or top first (share of the pane hidden; top ${box.top.toFixed(3)})`).toBeLessThanOrEqual(0.002);
}

test.use({
  app: async ({ page }, use) => {
    page.on("pageerror", (error) => console.error(`PAGE ERROR: ${error.message}`));
    await page.setViewportSize({ width: WIDTH, height: HEIGHT });
    await page.addInitScript(() => {
      try {
        window.localStorage.setItem("murage-email-gate", "skipped");
        window.localStorage.setItem("help.seen.chat.level-chip", "1");
      } catch {
        /* storage blocked — the gate just renders */
      }
    });
    await page.goto("/");
    await use(page);
  },
});

test(`every first-run step has air, arrives top first, and keeps the brief in view at ${WIDTH}x${HEIGHT}`, async ({ app }) => {
  test.setTimeout(180_000);
  const scroller = app.getByTestId("chat-scroll");

  // H05 negative control: run this spec with --repeat-each=2. Both walks share one harness, so the second must fail here.
  const start = await harness("GET", "/api/setup");
  expect(start.steps.filter((entry: { done: boolean }) => entry.done).map((entry: { id: string }) => entry.id), "the data folder must be new: no setup step done yet").toEqual([]);

  // 1 · you
  await chiefHasSpoken(app);
  await settled(app);
  await hasAir(app, "1 you");
  await shot(app, "1-you");

  // 2 · what is here
  await harness("POST", "/api/setup/answer", { step: "hello", answer: "E2E Owner, e2e@example.invalid" });
  await expect(scroller.getByRole("separator", { name: "Looking around" }).or(scroller.getByLabel("Your Flux Router key"))).not.toHaveCount(0, { timeout: 20_000 });
  await settled(app);
  await newestCardTopFirst(app, "2 what is here");
  await hasAir(app, "2 what is here", 1);
  await shot(app, "2-what-is-here");

  // 3 · Flux Router: the example brief, its line, then the Flux card. Every frame from the Flux card's mount on is sampled:
  // once the brief has landed in the upper half of the pane, nothing that measures in after it (the Flux card, the frame)
  // may move it out of there.
  await scroller.evaluate((el, frame) => {
    const samples: { flux: boolean; top: number | null }[] = [];
    (window as any).frlBriefTops = samples;
    const tick = () => {
      const figure = Array.from(el.querySelectorAll("figure")).find((f) => f.querySelector(`iframe[title="${frame}"]`));
      const flux = el.querySelector('[aria-label="Your Flux Router key"]') !== null || Array.from(el.querySelectorAll("label")).some((l) => l.textContent?.includes("Your Flux Router key"));
      samples.push({ flux, top: figure ? (figure.getBoundingClientRect().top - el.getBoundingClientRect().top) / el.clientHeight : null });
      if (samples.length < 2_000) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }, BRIEF_FRAME);
  if (!stepOf(await harness("GET", "/api/setup"), "detect")?.done) await harness("POST", "/api/setup/skip", { step: "detect" });
  await expect(scroller.getByLabel("Your Flux Router key")).toBeAttached({ timeout: 20_000 });
  await settled(app);
  const frames: { flux: boolean; top: number | null }[] = await app.evaluate(() => (window as any).frlBriefTops.splice(0));
  const afterFlux = frames.filter((frame) => frame.flux && frame.top !== null).map((frame) => frame.top!);
  const landed = afterFlux.findIndex((top) => top >= 0 && top < 0.5);
  expect.soft(landed, "3 Flux: the brief must land in the upper half of the pane while the Flux card is mounted").toBeGreaterThanOrEqual(0);
  const pushed = landed < 0 ? [] : afterFlux.slice(landed).filter((top) => top < 0 || top >= 0.5);
  expect.soft(pushed, "3 Flux: once landed, the brief must never be moved out of the upper half (frames after the Flux card mounted)").toEqual([]);
  const brief = await topInPane(app, `figure:has(iframe[title="${BRIEF_FRAME}"])`);
  expect.soft(brief, "3 Flux: the example brief's top must be on screen once the Flux card has mounted").toBeGreaterThanOrEqual(0);
  expect.soft(brief, "3 Flux: the example brief's top must sit in the upper half of the pane").toBeLessThan(0.5);
  await newestCardTopFirst(app, "3 Flux");
  await hasAir(app, "3 Flux", 3);
  await shot(app, "3-flux");

  // The reader moving the pane themselves (keys, a scrollbar, focus: no wheel) lets go of the held card. The brief then
  // grows (Show the whole thing) and the pane must stay where the reader put it: not pulled back up to the card's top,
  // not pushed on to the end.
  const moved = await scroller.evaluate((el) => {
    el.scrollTop += 300;
    return el.scrollTop;
  });
  await settled(app);
  await scroller.evaluate((el, label) => {
    Array.from(el.querySelectorAll("button")).find((button) => button.textContent === label)?.click();
  }, FIRST_RUN_COPY.flux["sample-brief"].showAll);
  await expect(scroller.getByRole("button", { name: FIRST_RUN_COPY.flux["sample-brief"].showLess, exact: true })).toBeAttached();
  await settled(app);
  const after = await scroller.evaluate((el) => el.scrollTop);
  expect.soft(after, "3 Flux: after the reader scrolled down, a growing card must not pull the pane back up").toBeGreaterThanOrEqual(moved - 1);
  expect.soft(after, "3 Flux: after the reader scrolled down, a growing card must not push the pane on to the end").toBeLessThanOrEqual(moved + 1);

  // A person answers the Flux card at its buttons, which are the end of the conversation: back there, following again.
  await scroller.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
    el.dispatchEvent(new Event("scroll"));
  });

  // 4 · your first job: the notification chooser and the hire card are answered, then the jobs.
  await harness("POST", "/api/setup/skip", { step: "flux" });
  const { bots } = await harness("GET", "/api/bots");
  if (bots.some((bot: any) => bot.messages?.some((message: any) => message.card?.setup?.key === "detect:move-grok"))) {
    await harness("POST", "/api/setup/card", { key: "detect:move-grok", action: "settle" });
  }
  for (const key of ["flux:notify", "chat:hire"]) await harness("POST", "/api/setup/card", { key, action: "settle" });
  const notes = app.getByRole("checkbox", { name: /Make sense of these notes/i });
  await expect(notes).toBeAttached({ timeout: 20_000 });
  await settled(app);
  await newestCardTopFirst(app, "4 jobs");
  await hasAir(app, "4 jobs", 1);
  await shot(app, "4-jobs");

  for (const box of await app.getByRole("checkbox").all()) await box.setChecked(false);
  await notes.setChecked(true);
  await app.getByRole("button", { name: "Set up these 1", exact: true }).click();
  await expect.poll(async () => stepOf(await harness("GET", "/api/setup"), "chat").done, { timeout: 20_000 }).toBe(true);
  await settled(app);
  await newestCardTopFirst(app, "4 do it");
  await hasAir(app, "4 do it", 1);
  await shot(app, "4b-do-it");

  // 5 · done
  await harness("POST", "/api/setup/skip", { step: "flow" });
  await expect.poll(async () => {
    const { bots: now } = await harness("GET", "/api/bots");
    return now.some((bot: any) => bot.messages?.some((message: any) => message.card?.setup?.key === "flow:next"));
  }, { timeout: 20_000 }).toBe(true);
  await settled(app);
  await newestCardTopFirst(app, "5 done");
  await newestCardInView(app, "5 done");
  await hasAir(app, "5 done", 1);
  await shot(app, "5-done");
});
