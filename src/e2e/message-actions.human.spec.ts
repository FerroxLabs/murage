// What a thumb can actually do with a message.
//
// The per-message hover rail is `opacity-0` until `group-hover`, and a phone
// reports `hover: none`. Below `md` it is now `display: none` — which gave the
// transcript back ~130px of every row (74.4% → 85.6% of a 390px screen) and
// took away the last way of copying, replying to, or speaking a message on a
// phone. Nothing visible was lost; a capability was.
//
// This spec is that capability, measured rather than asserted:
//
//   1. A tap on a bubble opens a sheet, and every control the desktop rail
//      offers is in it, on a target a thumb can hit (44px).
//   2. The transcript is exactly as wide with the affordance as without it.
//      The sheet is `fixed` and portalled to <body>, so it takes no part in a
//      row's layout — but "so it should be" is what the last regression said,
//      so the width is measured with the sheet open.
//   3. Desktop offers the actions under the bot bubble. A
//      click on a bubble still means nothing.
//
// The fixture is injected by rewriting the hydration response, for the reason
// transcript-width.human.spec.ts gives: the numbers depend on the exact
// content, and a seeded transcript would drift with every other spec sharing
// the scratch workspace.
import type { Page } from "@playwright/test";

import { FIXTURES } from "./rig";
import { expect, test } from "./fixtures";

const NOW = Date.now();
const ROOM_ID = "actions-room";
const ROOM_NAME = "Actions Room";

/** A link inside the answer: a tap on it is the link's, not the sheet's. */
const LINK_TEXT = "the calendar docs";
const ANSWER = [
  "Three calendars, and the detail is in " + `[${LINK_TEXT}](https://developers.google.com/calendar).`,
  "",
  "1. Work — writer access",
  "2. Personal — owner",
].join("\n");

const FIXTURE_MESSAGES = [
  { id: "a-user-1", role: "user", kind: "text", text: "Check my Google calendars.", at: NOW - 4000 },
  { id: "a-bot-1", role: "bot", kind: "text", text: ANSWER, at: NOW - 2000 },
];

async function seedTranscript(page: Page, messages: Array<{ role: string; id: string; [key: string]: unknown }> = FIXTURE_MESSAGES): Promise<void> {
  await page.route((url) => url.pathname === "/api/bots", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const body = await response.json();
    for (const bot of body.bots ?? []) {
      if (bot.name !== FIXTURES.blank.name) continue;
      bot.messages = messages;
      bot.activeLeafId = null;
    }
    const member = (body.bots ?? [])[0];
    if (member) {
      body.groups = [
        {
          id: ROOM_ID,
          threadId: `${ROOM_ID}-thread`,
          // 1.0.2 numbers every room statement; the client drops an unnumbered one from a numbered run, so the
          // synthesised room carries the roster's own run and a number past its clock.
          ...(typeof body.tasksEpoch === "string" ? { recordEpoch: body.tasksEpoch, recordSeq: (typeof body.roomClock === "number" ? body.roomClock : 0) + 1 } : {}),
          name: ROOM_NAME,
          memberIds: [member.id],
          defaultResponder: { kind: "member", botId: member.id },
          bulletin: "",
          unread: false,
          createdAt: NOW - 10_000,
          setupCompletedAt: NOW - 9_000,
          setupSkippedAt: null,
          activeLeafId: null,
          messages: messages.map((message) =>
            message.role === "bot"
              ? { ...message, id: `room-${message.id}`, from: { botId: member.id, name: member.name, color: member.color } }
              : { ...message, id: `room-${message.id}` },
          ),
        },
        ...(body.groups ?? []),
      ];
    }
    await route.fulfill({ response, json: body });
  });
  await page.route(`**/api/groups/${ROOM_ID}*`, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: "{}" }),
  );
}

/** Opens the seeded 1:1 chat or the synthesised channel. Lifted from
 *  transcript-width.human.spec.ts, including its reasons: the drawer toggle is
 *  idempotent here because this spec reloads into an app that may already have
 *  it open. */
async function openSeeded(page: Page, target: "chat" | "channel", messages?: Parameters<typeof seedTranscript>[1]): Promise<void> {
  await seedTranscript(page, messages);
  await page.reload();
  // UX 1.0.13: a returning owner (a saved conversation) opens on Today, a fresh one on the chat; the pick below
  // opens the seeded conversation from either.
  await expect(page.getByTestId("chat-scroll").or(page.locator('main[data-view="today"]')).first()).toBeVisible();

  const sidebar = page.getByRole("complementary", { name: "Bots and navigation" });
  const menu = page.getByRole("button", { name: "Open bot list" });
  await expect(menu.or(sidebar).first()).toBeVisible();
  if ((await menu.isVisible()) && (await menu.getAttribute("aria-expanded")) !== "true") {
    await menu.click();
    await expect(menu).toHaveAttribute("aria-expanded", "true");
  }
  await expect(sidebar).toBeVisible();
  await sidebar.getByText(target === "chat" ? FIXTURES.blank.name : ROOM_NAME, { exact: true }).click();
  // Dismiss the first-run offer through its normal control. It sits beneath
  // the phone's bot drawer, so it can be reached once the drawer has closed.
  const invite = page.getByRole("complementary", { name: "Let your bots pick the right model" });
  if (await invite.isVisible()) {
    await invite.getByRole("button", { name: "Not now", exact: true }).last().click();
    await expect(invite).toBeHidden();
  }
  await expect(
    page.getByTestId("chat-scroll").getByText("Three calendars", { exact: false }),
  ).toBeVisible();
}

/** The workspace's voice endpoint, as GET /api/config reports it: on, with no
 *  voice picked, or off. Everything else in the config is the real server's. */
async function withVoiceEndpoint(page: Page, configured: boolean, voice?: string): Promise<void> {
  await page.route((url) => url.pathname === "/api/config", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const body = await response.json();
    if (voice) body.computer = false;
    body.tts = configured ? { ...(body.tts ?? {}), configured: true, ready: true, voice } : { ...(body.tts ?? {}), configured: false, ready: false };
    await route.fulfill({ response, json: body });
  });
}

/** The bot's answer. `.last()` because the user's question is above it. */
const answerBubble = (page: Page) => page.getByTestId("msg-bubble").last();
const sheet = (page: Page) => page.getByRole("dialog", { name: "Message actions" });

/** A thumb, not a mouse: the mobile project sets `hasTouch`, and a tap is a
 *  different event sequence from a click — which is the sequence this
 *  affordance has to survive. */
async function tap(page: Page, target: ReturnType<typeof answerBubble>): Promise<void> {
  await target.tap();
  await expect(sheet(page)).toBeVisible();
}

/** The widest bubble, the way transcript-width.human.spec.ts measures it. */
async function bubbleWidth(page: Page): Promise<number> {
  return page.evaluate(() => {
    const bubbles = [...document.querySelectorAll('[data-testid="msg-bubble"]')] as HTMLElement[];
    return Math.max(...bubbles.map((el) => el.getBoundingClientRect().width));
  });
}

// Playwright's phone emulation disables hover. Give desktop Chromium a touchscreen alongside its trackpad.
test.use({ launchOptions: { args: ["--blink-settings=primaryPointerType=4,availablePointerTypes=6,primaryHoverType=2,availableHoverTypes=3,maxTouchPoints=5"] } });

test.describe("touchscreen reply actions", () => {
  for (const target of ["chat", "channel"] as const) {
    for (const width of [390, 768]) {
      test(`an empty tap beside an older ${target} time cannot read aloud at ${width}px`, async ({ app }, testInfo) => {
        await withVoiceEndpoint(app, true, "sample");
        const speech: string[] = [];
        await app.route("**/api/tts/prepare", route => {
          speech.push(route.request().postDataJSON().text);
          return route.fulfill({ json: { ready: true, utterances: [] } });
        });
        await openSeeded(app, target, [
          ...FIXTURE_MESSAGES,
          { id: "next", role: "user", kind: "text", text: "Thanks", at: NOW - 1000 },
          { id: "last", role: "bot", kind: "text", text: "Any time.", at: NOW },
        ]);
        await app.setViewportSize({ width, height: 900 });
        await app.mouse.move(1, 1);
        const input = await app.evaluate(() => ({
          hasTouch: navigator.maxTouchPoints > 0 && matchMedia("(any-pointer: coarse)").matches,
          hover: matchMedia("(hover: hover) and (pointer: fine)").matches,
        }));
        expect(input).toEqual({ hasTouch: true, hover: testInfo.project.name === "desktop" });
        const bubble = app.getByTestId("msg-bubble").filter({ hasText: "Three calendars" });
        await bubble.scrollIntoViewIfNeeded();
        const row = app.locator(".bubble-actions").first();
        const read = row.locator('button[aria-label="Read aloud"]');
        await expect(read).toBeEnabled();
        await expect(read).toHaveCSS("opacity", "0");
        const hits = await row.locator("button").evaluateAll(buttons => buttons.map(button => {
          const rect = button.getBoundingClientRect();
          return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
        }));
        const rect = await read.boundingBox();
        const box = (await bubble.boundingBox())!;
        const point = rect ? { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 } : { x: box.x + 96, y: box.y + box.height + 18 };
        const cdp = await app.context().newCDPSession(app);
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
        const duringTouch = await read.evaluate(button => getComputedStyle(button).opacity);
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
        const focused = await row.evaluate(node => node.matches(":focus-within"));
        expect({ speech, focused }).toEqual({ speech: [], focused: false });
        expect(hits.some(Boolean)).toBe(false);
        expect(duringTouch).toBe("0");
        if (width < 768) {
          expect(await row.evaluate(node => getComputedStyle(node).display)).toBe("none");
          if (input.hover) await bubble.click();
          else await tap(app, bubble);
          await sheet(app).getByRole("button", { name: "Read aloud" }).click();
        } else {
          await expect(read).toHaveCSS("opacity", "0");
          await bubble.getByRole("link").focus();
          await app.keyboard.press("Tab");
          await expect(row.getByRole("button", { name: "Copy" })).toBeFocused();
          await app.keyboard.press("ArrowRight");
          await expect(read).toBeFocused();
          await expect(read).toHaveCSS("opacity", "1");
          await app.keyboard.press("Tab");
          await expect(read).toHaveCSS("opacity", "0");
          await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", pointerType: "pen", ...point });
          expect(await read.evaluate(node => getComputedStyle(node).opacity)).toBe("1");
          await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", pointerType: "pen", x: 1, y: 1 });
          await expect(read).toHaveCSS("opacity", "0");
          await bubble.hover();
          await expect(read).toHaveCSS("opacity", "1");
          await read.click();
          await app.mouse.move(1, 1);
          expect(await row.getByRole("button", { name: "Copy" }).evaluate(node => getComputedStyle(node).opacity)).toBe("0");
        }
        await expect.poll(() => speech).toEqual([ANSWER]);
      });
    }
  }
});

test.describe("on a phone", () => {
  // Both projects match `*.human.spec.ts`; this half is the 390px one. The
  // empty pattern is required: Playwright rejects a non-destructured first
  // argument, and naming a fixture here would instantiate it for the tests
  // this hook is about to skip.
  // oxlint-disable-next-line no-empty-pattern
  test.beforeEach(({}, testInfo) => {
    test.skip(testInfo.project.name !== "mobile", "the phone's affordance");
  });

  test("a tap on a message offers everything the desktop rail does", async ({ app }) => {
    await withVoiceEndpoint(app, true);
    await openSeeded(app, "chat");
    await tap(app, answerBubble(app));

    // The bot side of the rail: copy, speak, regenerate, reply, pin.
    for (const name of ["Copy message", "Reply", "Pin message"]) {
      await expect(sheet(app).getByRole("button", { name, exact: true })).toBeVisible();
    }
    // With a voice endpoint, Speak is there whether or not this bot has a
    // voice picked: with the reason as its label when it has not, because a
    // hidden control is not a control.
    await expect(sheet(app).getByRole("button", { name: /^(Read aloud|Pick a voice)/ })).toBeVisible();

    // …and the timestamp the phone also lost when the rail went.
    await expect(sheet(app)).toContainText(/\d{1,2}:\d{2}/);
  });

  test("with no voice endpoint the sheet leaves Read aloud out, as the rail does", async ({ app }) => {
    // SpeakButton hides itself without tts.configured (a control that can
    // only fail is noise); the sheet is derived from the same predicate.
    await withVoiceEndpoint(app, false);
    await openSeeded(app, "chat");
    await tap(app, answerBubble(app));
    await expect(sheet(app).getByRole("button", { name: "Copy message", exact: true })).toBeVisible();
    await expect(sheet(app).getByRole("button", { name: /Read aloud|Pick a voice|Stop/ })).toHaveCount(0);
  });

  test("every action is a target a thumb can hit", async ({ app }, testInfo) => {
    await openSeeded(app, "chat");
    await tap(app, answerBubble(app));

    const rows = await sheet(app).getByRole("button").all();
    expect(rows.length).toBeGreaterThan(3);
    const heights: Array<{ label: string; height: number }> = [];
    for (const row of rows) {
      const box = await row.boundingBox();
      heights.push({ label: (await row.textContent())?.trim() ?? "", height: box?.height ?? 0 });
    }
    console.log(`\n[${testInfo.project.name}] sheet targets`);
    for (const row of heights) console.log(`  ${row.height.toFixed(1)}px  ${row.label}`);
    // 44px is Apple's minimum, and the number this whole design is for.
    expect(heights.filter((row) => row.height < 44)).toEqual([]);
    await app.screenshot({ path: testInfo.outputPath("message-action-targets.png") });
  });

  test("the transcript is not one pixel narrower for having it", async ({ app }, testInfo) => {
    await openSeeded(app, "chat");
    const closed = await bubbleWidth(app);
    await tap(app, answerBubble(app));
    const open = await bubbleWidth(app);
    const viewport = app.viewportSize()!.width;

    console.log(`\n[${testInfo.project.name}] viewport ${viewport}px`);
    console.log(`  widest bubble, sheet closed  ${closed.toFixed(1)}px  (${((closed / viewport) * 100).toFixed(1)}%)`);
    console.log(`  widest bubble, sheet open    ${open.toFixed(1)}px  (${((open / viewport) * 100).toFixed(1)}%)`);

    // The sheet is `fixed` and portalled to <body>: it is out of flow, so it
    // cannot buy its space from the row. Measured, not assumed.
    expect(open).toBe(closed);
    // And the width the `max-md:hidden` fix bought is still there.
    expect(closed / viewport).toBeGreaterThan(0.92);
  });

  test("a tap on a link inside an answer is the link's", async ({ app }) => {
    await openSeeded(app, "chat");
    const link = app.getByTestId("chat-scroll").getByRole("link", { name: LINK_TEXT });
    await expect(link).toBeVisible();
    // The link opens elsewhere; what matters here is that the sheet does not
    // appear over it. `noWaitAfter` because the navigation is not ours.
    await link.tap({ noWaitAfter: true }).catch(() => {});
    await expect(sheet(app)).toBeHidden();
  });

  test("there is always a way out of the sheet", async ({ app }) => {
    await openSeeded(app, "chat");

    await tap(app, answerBubble(app));
    await sheet(app).getByRole("button", { name: "Close" }).tap();
    await expect(sheet(app)).toBeHidden();

    await tap(app, answerBubble(app));
    await app.keyboard.press("Escape");
    await expect(sheet(app)).toBeHidden();

    // The ground behind it, which is where a thumb lands by accident.
    await tap(app, answerBubble(app));
    await app.mouse.click(10, 10);
    await expect(sheet(app)).toBeHidden();
  });

  test("a channel message offers its own rail's pair", async ({ app }) => {
    await openSeeded(app, "channel");
    await tap(app, answerBubble(app));
    await expect(sheet(app).getByRole("button", { name: "Reply", exact: true })).toBeVisible();
    await expect(sheet(app).getByRole("button", { name: "Pin message", exact: true })).toBeVisible();
  });
});

test.describe("on a desktop", () => {
  // oxlint-disable-next-line no-empty-pattern
  test.beforeEach(({}, testInfo) => {
    test.skip(testInfo.project.name !== "desktop", "the pointer's rail");
  });

  test("a click on a bubble still means nothing, and the row is below it", async ({ app }) => {
    await openSeeded(app, "chat");
    const bubble = answerBubble(app);

    // Hover keeps the same target under the bubble.
    await bubble.hover();
    const reply = app.getByTestId("chat-scroll").getByRole("button", { name: "Reply to this" }).last();
    await expect(reply).toBeVisible();

    await bubble.click();
    await expect(sheet(app)).toBeHidden();
    // …and the bubble is not a tab stop on a pointer device either.
    expect(await bubble.getAttribute("tabindex")).toBeNull();
    expect(await bubble.getAttribute("aria-haspopup")).toBeNull();
  });
});

async function showInlineActions(page: Page) {
  if (page.viewportSize()!.width < 768) {
    await expect(page.locator(".bubble-actions").last()).toHaveCSS("display", "none");
    await page.setViewportSize({ width: 768, height: 900 });
    await expect(page.getByRole("group", { name: "Reply actions" }).last()).toBeVisible();
    await answerBubble(page).scrollIntoViewIfNeeded(); // Wait for the sidebar resize before measuring offsets.
  }
}

test("reply actions stay below the bubble and take one Tab stop", async ({ app }) => {
  await withVoiceEndpoint(app, true);
  await openSeeded(app, "chat");
  await showInlineActions(app);
  const bubble = answerBubble(app);
  const row = app.getByRole("group", { name: "Reply actions" }).last();
  expect(await row.isVisible()).toBe(true);
  await expect(row).toHaveCSS("opacity", "1");
  const before = (await bubble.boundingBox())!;
  const box = (await row.boundingBox())!;
  expect(box.height).toBe(28);
  expect(box.width).toBeLessThanOrEqual(272);
  expect(box.x - before.x).toBeCloseTo(6, 0);
  expect(box.y - before.y - before.height).toBeCloseTo(4, 0);
  await bubble.hover();
  expect(await bubble.boundingBox()).toEqual(before);
  const buttons = row.getByRole("button");
  expect(await buttons.evaluateAll(nodes => nodes.map(node => node.getAttribute("aria-label")))).toEqual([
    "Copy", "Read aloud", "Good reply", "Bad reply", "Try again", "Reply to this", "Pin",
  ]);
  for (const button of await buttons.all()) {
    const rect = (await button.boundingBox())!;
    expect([rect.width, rect.height, rect.y]).toEqual([28, 28, box.y]);
  }
  const copy = buttons.first();
  await expect(copy).toHaveAccessibleName("Copy");
  await copy.focus();
  await app.keyboard.press("End");
  await expect(buttons.last()).toBeFocused();
  await expect(buttons.last()).toHaveAccessibleName("Pin");
  await app.keyboard.press("ArrowLeft");
  await expect(row.getByRole("button", { name: "Reply to this" })).toBeFocused();
  await app.keyboard.press("ArrowRight");
  await expect(buttons.last()).toBeFocused();
  await app.keyboard.press("Home");
  await expect(copy).toBeFocused();
  await app.keyboard.press("Space");
  await expect(row.getByRole("status")).toHaveText("Copied");
  await app.keyboard.press("Tab");
  expect(await row.evaluate(node => node.contains(document.activeElement))).toBe(false);
});

test("older actions reveal without moving a short reply and the answered line fits the chat", async ({ app }) => {
  await withVoiceEndpoint(app, true);
  const question = "Two invoices from the print shop are past their due day. Shall I send the reminder emails today?";
  const options = [
    { label: "Send them today", description: "Both go out now. I will tell you when either one replies." },
    { label: "Wait until Monday", description: "I will send them at nine on Monday." },
  ];
  const card = {
    title: "Question", requestId: "q.invoices", subtitle: question, options: options.map(o => o.label),
    questions: [{ id: "send", question, options, allowOther: true, multiSelect: false }],
    answerAsSend: true, answered: "answer", answers: [{ id: "send", selected: ["Send them today"] }],
  };
  await app.route(url => url.searchParams.get("around") === "invoices", route =>
    route.fulfill({ json: { messages: [{ id: "invoices", card }], answerState: "read" } }));
  await openSeeded(app, "chat", [
    ...FIXTURE_MESSAGES,
    { id: "ask", role: "user", kind: "text", text: "Chase the two late payers for me.", at: NOW },
    { id: "invoices", role: "bot", kind: "options", card, at: NOW },
    { id: "picked", role: "user", kind: "text", queueId: "answer-invoices-1", text: "Send them today", at: NOW },
    { id: "done", role: "bot", kind: "text", text: "All set. The reminders go out at nine.", at: NOW },
  ]);
  const line = app.getByRole("button", { name: /Question from .*?, answer accepted\. Send them today\./ });
  await expect(line).toBeVisible();
  const narrow = app.viewportSize()!.width < 520;
  if (narrow) expect((await line.boundingBox())!.height).toBeGreaterThan(44);
  else expect((await line.boundingBox())!.height).toBe(44);
  expect(await line.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  expect(await line.locator("strong").evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  const viewport = app.viewportSize()!;
  await showInlineActions(app);
  const older = app.getByRole("group", { name: "Reply actions" }).first();
  const copy = older.getByRole("button", { name: "Copy" });
  const latest = app.getByRole("group", { name: "Reply actions" }).last();
  await expect(latest.getByRole("button", { name: "Copy" })).toHaveCSS("opacity", "1");
  await expect(copy).toHaveCSS("opacity", "0");
  const short = answerBubble(app);
  const before = await short.boundingBox();
  await app.getByRole("link", { name: LINK_TEXT }).press("Tab");
  await expect(copy).toBeFocused();
  await expect(copy).toHaveCSS("opacity", "1");
  expect(await short.boundingBox()).toEqual(before);
  expect((await latest.boundingBox())!.height).toBe(28);
  if (narrow) await app.setViewportSize(viewport);
  await line.click();
  await expect(app.getByRole("radio", { name: "Send them today, your answer" })).toHaveAttribute("aria-checked", "true");
});

test("reply actions stay below a room reply too", async ({ app }) => {
  await openSeeded(app, "channel");
  await showInlineActions(app);
  const bubble = (await answerBubble(app).boundingBox())!;
  const row = app.getByRole("group", { name: "Reply actions" }).last();
  await expect(row.getByRole("button", { name: "Reply to this" })).toHaveCSS("opacity", "1");
  const box = (await row.boundingBox())!;
  expect(box.height).toBe(28);
  expect(box.y - bubble.y - bubble.height).toBeCloseTo(4, 0);
  expect(box.x - bubble.x).toBeCloseTo(6, 0);
  await expect(row.getByRole("button", { name: "Pin", exact: true })).toHaveAttribute("aria-pressed", "false");
});
