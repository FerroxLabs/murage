// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ONE LOOK, Today (1.0.27). The owner's words: "okay and approved, as long as it's masonry and it feels like it flows and
// it's useful". Measured on the real app with made-up days (look-today-fixture.ts): nothing to do, a normal day, and
// 12 approvals with 8 bots at work.
//   MASONRY  the gap between two cards of a column is always the same, no card is taller than its content, and the
//            columns end as evenly as the cards allow, at 900, 1440 and 2200 px, with the sidebar open and closed;
//   FLOWS    one reading order at every width, the Tab key follows it, and nothing moves under the pointer;
//   LOOK     the shared rules (look-rules.ts) at every width, and in German at 320 px too.
// TODAY_SHOTS_DIR=<dir> also takes the pictures (TODAY_SHOTS: comma-separated parts of names).
import { test, expect, type Page } from "./page-error-guard";
import { LOOK_WIDTHS, noSidewaysScroll, noUnderlinedActions, onePrimary, touchTargets } from "./look-rules";
import { bringToday, leaveToday, openToday, type Day } from "./look-today-fixture";
import { columnCount, evenest, unevenness, WORTH_A_MOVE } from "../components/today/board";

// every test sets its own window; the phone project of the full human run would only repeat them
test.beforeEach(({}, info) => { test.skip(info.project.name === "mobile"); });
test.beforeAll(bringToday);
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: "wait" }); });
test.afterAll(leaveToday);

const shots = process.env.TODAY_SHOTS_DIR;
const ORDER = ["needs", "working", "day", "done", "cost", "team"];
const DAYS: Day[] = ["quiet", "normal", "busy"];
const main = (page: Page) => page.locator("[data-view=today]");

interface Box { id: string; column: number; top: number; bottom: number; natural: number; cards: number }
/** Every card of the board: its column, its box, and the height its own content asks for. */
const boxes = (page: Page): Promise<Box[]> => page.locator("[data-today-view]").evaluate((board) => {
  const columns = [...board.querySelectorAll(".lk-cols > .lk-stack")].filter((column) => column.getBoundingClientRect().height > 0);
  return columns.flatMap((column, at) => [...column.querySelectorAll<HTMLElement>(":scope > [data-today-block]")].map((block) => {
    const box = block.getBoundingClientRect();
    const cards = [...block.querySelectorAll<HTMLElement>(".lk-card")];
    const natural = cards.reduce((sum, card) => {
      const was = card.style.height; card.style.height = "max-content"; const height = card.getBoundingClientRect().height; card.style.height = was; return sum + height;
    }, 0);
    return { id: block.dataset.todayBlock!, column: at, top: box.top, bottom: box.bottom, natural, cards: cards.length };
  }));
});

/** No text is cut by its card, and no button is wider than its place. */
async function nothingCut(page: Page) {
  const cut = await main(page).evaluate((el) => [...el.querySelectorAll<HTMLElement>(".lk-card")].flatMap((card) => {
    const edge = card.getBoundingClientRect();
    return [...card.querySelectorAll<HTMLElement>("*")].filter((node) => {
      const box = node.getBoundingClientRect();
      if (!box.width || node.closest(".sr-only, .lk-btn-size, svg")) return false;
      // A fixed tip floats over the cards and is positioned against the viewport.
      if (node.matches('[role="tooltip"]') && getComputedStyle(node).position === "fixed") {
        return box.left < 0 || box.right > innerWidth || node.scrollWidth > node.clientWidth + 1;
      }
      return box.right > edge.right + 0.5 || box.left < edge.left - 0.5 || (node.matches(".lk-btn, .t-bot, .lk-badge, [data-needs-quick]") && node.scrollWidth > node.clientWidth + 1);
    }).map((node) => `${node.className} "${(node.textContent ?? "").trim().slice(0, 40)}"`);
  }));
  expect(cut, "nothing is cut inside a card").toEqual([]);
}

// Today shows approvals inline. Put the pop-ups aside on All chats and return to the same requests.
async function putAside(page: Page, approvals: number) {
  const sent: string[] = [];
  page.on("request", request => { if (request.url().endsWith("/respond")) sent.push(request.url()); });
  const stack = page.locator("[data-answer-card]");
  const menu = page.getByRole("button", { name: /^(Open bot list|Bot-Liste)/ });
  await expect(stack).toBeHidden();
  await menu.click();
  await page.locator('[data-door="chats"]').first().click();
  for (let i = 0; i < approvals; i++) await stack.getByRole("button", { name: /^(Answer later|Später antworten)$/ }).click();
  await expect(stack).toHaveCount(0);
  await menu.click();
  await page.locator('[data-door="today"]').first().click();
  await expect(main(page).locator("[data-needs-quick]").first()).toBeVisible();
  await expect(stack).toBeHidden();
  expect(sent).toEqual([]);
}

/** The shared rules of look-rules.ts one by one. Its own name check reads every name that holds ": " as no name ("End of
 *  day: note, journal and mood"), so the names are asked of the browser here. */
async function look(page: Page, approvals: number) {
  const root = main(page);
  await expect(root).toBeVisible();
  await expect(root).not.toContainText(/quiet checks?|checked quietly/i);
  await noSidewaysScroll(page, root);
  await onePrimary(root);
  await noUnderlinedActions(root);
  for (const control of await root.locator("button:visible, a[href]:visible, input:visible, select:visible, textarea:visible").all()) await expect(control, "every control has a spoken name").toHaveAccessibleName(/\S/);
  if (((await root.boundingBox())?.width ?? Infinity) < 520) {
    if (approvals) await putAside(page, approvals);
    await touchTargets(root);
  }
}

test.describe("the look", () => {
  for (const day of DAYS) for (const width of LOOK_WIDTHS) test(`${day} at ${width}px`, async ({ page }) => {
    const today = await openToday(page, { day, width });
    await look(page, today.data.approvals);
    await nothingCut(page);
  });
  for (const day of ["normal", "busy"] as const) for (const width of [320, ...LOOK_WIDTHS]) test(`German, ${day}, Detailed at ${width}px`, async ({ page }) => {
    const today = await openToday(page, { day, width, view: "detailed", language: "de" });
    await look(page, today.data.approvals);
    await nothingCut(page);
  });
});

test.describe("masonry", () => {
  for (const day of DAYS) for (const width of [900, 1440, 2200]) for (const view of ["calm", "detailed"] as const) test(`${day}, ${view} at ${width}px: same gaps, no card taller than its content, even ends`, async ({ page }) => {
    await openToday(page, { day, width, view });
    for (const sidebar of ["open", "closed"]) {
      if (sidebar === "closed") {
        const fold = page.getByRole("button", { name: /^(Collapse|Expand) sidebar$/ }).first();
        if (!(await fold.isVisible())) break;
        await fold.click();
        await page.waitForTimeout(400);
      }
      const all = await boxes(page);
      // the cost and the team belong to no moment of the day: they close whichever column has the room
      const read = all.map((box) => box.id), daily = (id: string) => id !== "cost" && id !== "team";
      expect(read.filter(daily), "one reading order, column by column").toEqual(ORDER.filter((id) => daily(id) && read.includes(id)));
      const gap = await page.locator("[data-today-view] .lk-stack").first().evaluate((el) => Number.parseFloat(getComputedStyle(el).rowGap));
      for (const [i, box] of all.entries()) {
        expect(Math.abs(box.bottom - box.top - box.natural), `${box.id} is as tall as its content (${sidebar})`).toBeLessThanOrEqual(1);
        const next = all[i + 1];
        if (next && next.column === box.column) expect(Math.abs(next.top - box.bottom - gap), `the gap under ${box.id} (${sidebar})`).toBeLessThanOrEqual(1);
        else if (next) expect(Math.abs(next.top - all[0]!.top), `${next.id} starts its column at the top (${sidebar})`).toBeLessThanOrEqual(1);
      }
      const columns = new Set(all.map((box) => box.column)).size;
      const room = await page.locator("[data-today-view]").evaluate((el) => el.closest(".lk-page")!.clientWidth);
      expect(columns, `the page uses the ${room} px it has (${sidebar})`).toBe(columnCount(room, all.length, all[0]!.id === "needs" || all[0]!.id === "working"));
      const heights = all.map((box) => box.bottom - box.top), now = Array.from({ length: columns }, (_, at) => all.flatMap((box, i) => (box.column === at ? [i] : [])));
      expect(unevenness(heights, now, gap) - unevenness(heights, evenest(read, heights, columns, gap), gap), `the columns end as evenly as the cards allow (${sidebar})`).toBeLessThanOrEqual(WORTH_A_MOVE * 2);
    }
  });
});

test.describe("it flows", () => {
  for (const width of [390, 1440]) test(`the Tab key goes down the cards in the order they are read (${width}px)`, async ({ page }) => {
    await openToday(page, { day: "busy", width });
    await page.locator("[data-today-view] button").first().focus();
    const seen: string[] = [];
    for (let i = 0; i < 80; i++) {
      const at = await page.evaluate(() => document.activeElement?.closest<HTMLElement>("[data-today-block]")?.dataset.todayBlock ?? null);
      if (at === null) break;
      if (seen.at(-1) !== at) seen.push(at);
      await page.keyboard.press("Tab");
    }
    expect(seen.filter((id) => id !== "team")).toEqual(["needs", "working", "day", "done"]);
    expect(seen).toHaveLength(5);
    if (width === 390) expect(seen.at(-1)).toBe("team");
  });

  test("new data does not move the card under the pointer; it is drawn when the pointer leaves", async ({ page }) => {
    const today = await openToday(page, { day: "busy", width: 1440 });
    const row = page.locator("[data-today-block=working] .lk-row").nth(2);
    await row.hover();
    const before = (await row.boundingBox())!.y, order = (await boxes(page)).map((box) => `${box.column}${box.id}`);
    today.data = { ...today.data, approvals: 1, runs: [] };
    const read = page.waitForResponse(/\/api\/inbox\?.*pageSize=25/);
    await today.refresh();
    await read;
    await page.waitForTimeout(500);
    expect((await row.boundingBox())!.y).toBeCloseTo(before, 0);
    expect((await boxes(page)).map((box) => `${box.column}${box.id}`)).toEqual(order);
    await expect(page.locator("[data-today-row]")).toHaveCount(3);
    await page.locator("#today-greeting").hover();
    await expect(page.locator("[data-today-row]")).toHaveCount(2);
  });
});

test("forty bots with concurrent streams lose live counts through a reconnect until replay finishes", async ({ page }) => {
  // Drive the wire boundary so open, replay and caught-up can be observed separately.
  await page.addInitScript(() => {
    let opens = 0;
    class Stream {
      onopen?: () => void;
      onerror?: () => void;
      onmessage?: (event: MessageEvent) => void;
      send(frame: unknown) { this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(frame) })); }
      close() { window.removeEventListener("fixture-stream", this.receive); }
      receive = (event: Event) => {
        const frame = (event as CustomEvent).detail;
        if (frame === "drop") this.onerror?.();
        else this.send(frame);
      };
      constructor() {
        window.addEventListener("fixture-stream", this.receive);
        queueMicrotask(() => {
          this.onopen?.();
          this.send({ kind: "hello", resumed: ++opens > 1, connectionId: "desktop", cursor: "test:1" });
          if (opens === 1) this.send({ kind: "caught-up", connectionId: "desktop" });
          document.documentElement.dataset.stream = String(opens);
        });
      }
    }
    Object.defineProperty(window, "EventSource", { value: Stream });
  });
  await openToday(page, { day: "streams", width: 1440 });
  const lead = page.locator("[data-today=lead]");
  const chief = page.locator(".sb-chief .sb-line");
  await expect(page.locator("[data-working-now] .lk-row")).toHaveCount(39);
  await page.evaluate(async () => {
    for (let round = 0; round < 4; round++) {
      for (let i = 1; i < 40; i++) window.dispatchEvent(new CustomEvent("fixture-stream", { detail: {
        kind: "runtime", event: { type: "content.delta", streamKind: "text", threadId: "thread-" + i, delta: "word " },
      } }));
      await new Promise(requestAnimationFrame);
    }
  });
  await page.locator("[data-working-now] .lk-row").first().hover();
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("fixture-stream", { detail: "drop" })));
  await expect(page.locator("html")).toHaveAttribute("data-stream", "2");
  await expect.soft(page.locator("[data-working-now]")).toHaveCount(0);
  expect.soft(await lead.allTextContents()).toEqual([]);
  await expect(chief).not.toContainText("working");
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("fixture-stream", { detail: { kind: "caught-up", connectionId: "desktop" } })));
  await expect(lead).toHaveText("39 bots working.");
  await expect(chief).toHaveText("39 bots working");
});

test("working bots count once with hidden work, a question and a routine sharing a chat", async ({ page }) => {
  await openToday(page, { day: "parallel", width: 1440 });
  const lead = page.locator("[data-today=lead]");
  const chief = page.locator(".sb-chief .sb-line button").first();
  await expect(lead).toHaveText("3 bots working · 2 need you.");
  await expect(chief).toHaveText("3 bots working · 2 need you");
  await expect(main(page).locator("[data-working-now] .lk-row")).toHaveCount(4);
  await expect(page.locator("#today-working").locator("..")).toContainText("4");
  await page.locator("[data-today-row]").first().getByRole("button", { name: "Approve", exact: true }).click();
  await expect(lead).toHaveText("3 bots working · 1 needs you.");
});

test("working conversations both open the requested chat", async ({ page }) => {
  await openToday(page, { day: "parallel", width: 1440 });
  for (const title of ["Draft", "Sources"]) {
    const row = page.locator("[data-working-now] .lk-row").filter({ hasText: title });
    await row.getByRole("button", { name: /Watch/ }).click();
    await expect(page.getByText("Opened " + title.toLowerCase(), { exact: true })).toBeVisible();
    await page.locator('[data-door="today"]').first().click();
  }
});

test("an unconfirmed Stop names the original turn once and leaves its work visible", async ({ page }) => {
  const calls: unknown[] = [];
  await page.route("**/api/bots/bot-8/interrupt", route => {
    calls.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true, unconfirmed: true } });
  });
  const { now } = await openToday(page, { day: "parallel", width: 1440 });
  await page.getByRole("button", { name: "Stop Lark", exact: true }).click();
  await expect(page.getByText("The engine did not confirm the stop.")).toBeVisible();
  expect(calls).toEqual([{ threadId: "thread-8", turnStartedAt: now - 9 * 60_000, queueIds: [] }]);
  await expect(page.getByText("Stopped.", { exact: true })).toHaveCount(0);
  await expect(page.locator("[data-working-now]")).toContainText("Lark");
});

test.describe("useful", () => {
  test("Approve and Stop answer at once, and Details holds the raw words of a failure", async ({ page }) => {
    await openToday(page, { day: "busy", width: 1440 });
    const first = page.locator("[data-today-row]").first();
    await first.getByRole("button", { name: "Approve", exact: true }).click();
    await expect(first).toContainText("Answered");
    // on to the next card: the answered row lets go only once the pointer has left the board
    const stop = page.getByRole("button", { name: "Stop Hazel" });
    await stop.click();
    await expect(stop).toContainText("Stopping…");
    await expect(page.getByText("Asked Hazel to stop. What it did so far is in its chat.")).toBeVisible();
  });

  test("a failure says it plainly, with the next run; the raw words are one press away", async ({ page }) => {
    await openToday(page, { day: "normal", width: 390, height: 844 });
    const row = page.locator("[data-today-row]").filter({ hasText: "World watch did not finish" });
    await expect(row).toContainText("The service it needs is busy · Next");
    const raw = row.getByText("429 Too Many Requests");
    await expect(raw).toBeHidden();
    await row.getByText("Details", { exact: true }).click();
    await expect(raw).toBeVisible();
  });

  for (const width of [390, 1440]) test(`a message that waits stands above the Tell box's text field, not beside it (${width}px)`, async ({ page }) => {
    await openToday(page, { day: "quiet", width });
    const pill = page.locator(".t-tell [data-composer-pill]"), field = pill.locator("textarea");
    const free = (await field.boundingBox())!.width;
    // the stack exactly as Composer and ComposerQueuedMessages draw it, in its real place: the strip right above the box
    await page.locator(".t-tell [data-composer-above]").evaluate((el) => { el.insertAdjacentHTML("beforeend", '<div data-composer-queue class="flow-root bg-raised pt-1.5 rounded-t-3xl px-2"><div data-queued-stack class="mb-2 flex w-full flex-col gap-1.5 px-1"><div class="self-end px-4 py-2.5">Book the room for Monday at eleven</div></div></div>'); });
    const stack = (await page.locator(".t-tell [data-queued-stack]").boundingBox())!, box = (await field.boundingBox())!, send = (await pill.locator("[data-tell-send]").boundingBox())!;
    expect(stack.y + stack.height, "above the text field").toBeLessThanOrEqual(box.y + 0.5);
    expect(Math.abs(box.width - free), "the text field keeps its width").toBeLessThanOrEqual(1);
    expect(send.y, "the button stays beside the text field").toBeLessThan(box.y + box.height);
  });

  test("a quiet day has no empty card: what is due next, the last result and the team", async ({ page }) => {
    await openToday(page, { day: "quiet", width: 1440 });
    expect((await boxes(page)).map((box) => box.id)).toEqual(["day", "done", "team"]);
    await expect(page.locator("#today-day")).toBeVisible();
    await expect(page.getByText(/Nothing else is scheduled today\. Next: Morning brief/)).toBeVisible();
    await expect(page.locator("#today-done")).toHaveText("Last result");
  });

  test("no routine yet: Try it puts the example in the Tell box, to be read before it is sent", async ({ page }) => {
    await openToday(page, { day: "fresh", width: 1440 });
    await page.getByRole("button", { name: "Try it" }).click();
    await expect(page.locator("[data-today=tell] textarea")).toHaveValue("Every weekday at 8, send me a brief of overnight email.");
  });

  test("a signed-out engine is the page's one accent button, and its chip is gone", async ({ page }) => {
    await openToday(page, { day: "problem", width: 1440 });
    const primary = main(page).locator('.lk-btn[data-kind="primary"]');
    await expect(primary).toHaveText("Sign in");
    await expect(main(page).getByText("Claude is signed out")).toHaveCount(1);
  });
});

if (shots) {
  const only = (process.env.TODAY_SHOTS ?? "").split(",").filter(Boolean);
  for (const day of ["quiet", "fresh", "normal", "busy", "problem"] as Day[]) for (const view of ["calm", "detailed"] as const) for (const theme of ["dark", "light"] as const) for (const width of LOOK_WIDTHS) {
    const name = `today-${day}-${view}-${theme}-${width}`;
    if (only.length && !only.some((part) => name.match(part))) continue;
    test(`picture ${name}`, async ({ page }) => {
      const height = width === 390 ? 844 : 1000;
      await openToday(page, { day, view, theme, width, height });
      await page.screenshot({ path: `${shots}/${name}.png` });
      const inner = await main(page).locator("[data-box-body]").evaluate((el) => el.scrollHeight + el.getBoundingClientRect().top);
      if (inner <= height) return;
      await page.setViewportSize({ width, height: Math.ceil(inner) + 4 });
      await page.waitForTimeout(150);
      await page.screenshot({ path: `${shots}/${name}-full.png` });
    });
  }
}

for (const width of [390, 1440]) for (const theme of ["light", "dark"] as const) {
  test(`results tip stays inside the card at ${width}px ${theme}`, async ({ page }, info) => {
    const today = await openToday(page, { day: "busy", width, theme });
    if (width === 390) await putAside(page, today.data.approvals);
    const button = main(page).getByRole("button", { name: "Open all results", exact: true });
    await button.hover();
    const tip = page.getByRole("tooltip", { name: "Open all results" });
    await expect(tip).toBeVisible();
    await page.screenshot({ path: info.outputPath(`tip-${width}-${theme}.png`), animations: "disabled" });
    const card = await button.evaluate(node => node.closest(".lk-card")!.getBoundingClientRect().toJSON());
    const rect = (await tip.boundingBox())!;
    expect(rect.x).toBeGreaterThanOrEqual(Math.max(0, card.left));
    expect(rect.x + rect.width).toBeLessThanOrEqual(Math.min(width, card.right));
  });
}
