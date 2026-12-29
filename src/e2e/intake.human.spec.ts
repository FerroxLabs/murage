// The intake, done by a browser the way a person does it.
//
// Everything else about this feature is provable from source and from pure
// functions. Three things are not, and all three are the reason this file
// exists:
//
//   1. HOW TALL THE CARD IS. Sean typed "hi" into a new bot and got a 1,379px
//      card on a 937px viewport, with the question and the close button pushed
//      off the top and no scrollbar anywhere. No unit test can see that.
//   2. WHAT IS TICKED WHEN IT ARRIVES. Eight pre-selected strangers, one press
//      from being installed.
//   3. THAT THE CARD LEAVES WHEN IT SHOULD, AND COMES BACK WHEN IT SHOULD —
//      the second without a reload.
import { desktopHeaders, FIXTURES, HARNESS_URL } from "./rig";
import { expect, openSidebar, test } from "./fixtures";
import { expectChatHeader, openBotProfile, openSettingsSection } from "./chat-controls";
import type { Page } from "@playwright/test";

const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${HARNESS_URL}${path}`, {
    method,
    headers: { ...(await desktopHeaders()), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
};

const QUESTION = "What do you mostly want help with?";

// The + menu's New Team opens the chooser (2274a095: "New Bot from Template"
// and the library door are gone); a template's summary is on its row and its
// description on the preview.
test("team descriptions explain the customer outcome in cards and previews", async ({ app }, testInfo) => {
  await expectChatHeader(app);
  await openSidebar(app);
  await app.getByRole("button", { name: "New or share", exact: true }).click();
  await app.getByRole("menuitem", { name: "New team", exact: true }).click();
  const chooser = app.getByRole("dialog", { name: "New team", exact: true });
  await expect(chooser).toBeVisible();
  await chooser.getByLabel("What should the team do?").fill("cold outbound outreach to prospective customers");
  const description = "For businesses starting direct outreach to prospective customers. Define your audience and offer, then prepare personalized messages and follow-ups for your review.";
  const row = chooser.getByRole("button").filter({ hasText: "Cold Outbound" }).first();
  await expect(row).toBeVisible();
  await app.screenshot({ path: testInfo.outputPath("team-description-card.png") });
  await row.click();
  await expect(chooser.getByRole("heading", { name: "Cold Outbound", exact: true })).toBeVisible();
  await expect(chooser.getByText(description, { exact: true })).toBeVisible();
  expect(await app.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await app.screenshot({ path: testInfo.outputPath("team-description-preview.png") });
  await chooser.getByRole("button", { name: "Close", exact: true }).click();
});

test("plus menu separates blank bots from specialist templates", async ({ app }, testInfo) => {
  await expectChatHeader(app);
  const before = (await api("GET", "/api/bots")).bots.length;
  await openSidebar(app);
  const trigger = app.getByRole("button", { name: "New or share", exact: true });
  await trigger.click();
  await expect(app.getByRole("menuitem", { name: "New bot", exact: true })).toBeVisible();
  await app.screenshot({ path: testInfo.outputPath("bot-creation-options.png") });
  await app.getByRole("menuitem", { name: "New bot", exact: true }).press("Escape");
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  // New Bot opens the chooser: templates first, and nothing is made yet.
  await trigger.click();
  await app.getByRole("menuitem", { name: "New bot", exact: true }).click();
  const chooser = app.getByRole("dialog", { name: "New bot", exact: true });
  await expect(chooser).toBeVisible();
  await expect(chooser.getByText("Or start from a ready-made bot")).toBeVisible();
  expect((await api("GET", "/api/bots")).bots.length).toBe(before);
  await app.screenshot({ path: testInfo.outputPath("specialist-templates.png") });
  // Start blank is the quiet way to a blank bot.
  await chooser.getByRole("button", { name: "Start blank", exact: true }).click();
  await expect.poll(async () => (await api("GET", "/api/bots")).bots.length).toBe(before + 1);
});

test("New Team files the chosen bots under a new heading with its instructions", async ({ app }, testInfo) => {
  await expectChatHeader(app);
  const first = (await api("POST", "/api/bots", { name: "Team Scout" })).bot;
  const second = (await api("POST", "/api/bots", { name: "Team Writer" })).bot;
  const team = `Research ${testInfo.project.name}`;
  try {
    await openSidebar(app);
    const trigger = app.getByRole("button", { name: "New or share", exact: true });
    await trigger.click();
    await expect(app.getByRole("menuitem", { name: "New team", exact: true })).toBeVisible();
    // The whole menu is on screen, on a phone as on a desktop.
    const menuBox = (await app.locator("#sidebar-create-options").boundingBox())!;
    expect(menuBox.x).toBeGreaterThanOrEqual(0);
    expect(menuBox.x + menuBox.width).toBeLessThanOrEqual(app.viewportSize()!.width);
    // New chat leads; the template library sits between the things you create and Export.
    const menu = app.getByRole("menu", { name: "New or share" });
    for (const name of ["New chat", "New bot", "New team", "New channel", "New project", "Browse the Library", "Export bots"]) {
      await expect(menu.getByRole("menuitem", { name, exact: true })).toBeFocused();
      await app.keyboard.press("ArrowDown");
    }
    for (const skin of ["light", "dark"] as const) {
      await app.evaluate((value) => { document.documentElement.dataset.skin = value; }, skin);
      await app.screenshot({ path: testInfo.outputPath(`plus-menu-${skin}.png`) });
    }
    // New Team opens the chooser; "Pick from my bots" is the team dialog.
    await app.getByRole("menuitem", { name: "New team", exact: true }).click();
    await app.getByRole("button", { name: "Pick from my bots", exact: true }).click();
    const dialog = app.getByRole("dialog", { name: "New team", exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("status")).toHaveText("Give the team a name.");
    await dialog.getByRole("textbox", { name: "Team name", exact: true }).fill(team);
    await dialog.getByRole("checkbox", { name: /^Team Scout/ }).click();
    await dialog.getByRole("checkbox", { name: /^Team Writer/ }).click();
    await dialog.getByRole("textbox", { name: "Team instructions", exact: true }).fill("Work only from the brief.");
    for (const skin of ["light", "dark"] as const) {
      await app.evaluate((value) => { document.documentElement.dataset.skin = value; }, skin);
      await app.screenshot({ path: testInfo.outputPath(`new-team-dialog-${skin}.png`) });
    }
    expect(await app.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await dialog.getByRole("button", { name: "Create Team · 2 bots", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect.poll(async () => {
      const bots = (await api("GET", "/api/bots")).bots as { id: string; section?: string }[];
      return [first.id, second.id].map((id) => bots.find((bot) => bot.id === id)?.section);
    }).toEqual([team, team]);
    expect((await api("GET", `/api/section-context?section=${encodeURIComponent(team)}`)).text).toBe("Work only from the brief.");
    const sidebar = await openSidebar(app);
    await expect(sidebar.locator(`[data-section="${team}"]`)).toBeVisible();

    // The same name again, in any case, is the existing team.
    await trigger.click();
    await app.getByRole("menuitem", { name: "New team", exact: true }).click();
    await app.getByRole("button", { name: "Pick from my bots", exact: true }).click();
    await dialog.getByRole("textbox", { name: "Team name", exact: true }).fill(team.toUpperCase());
    await expect(dialog.getByRole("status")).toHaveText(`There is already a team called ${team}. To add bots to it, use Move to team… on each bot.`);
    await expect(dialog.getByRole("button", { name: "Create Team", exact: true })).toBeDisabled();
    await app.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  } finally {
    await app.evaluate(() => { delete document.documentElement.dataset.skin; });
    await api("DELETE", `/api/bots/${first.id}`).catch(() => {});
    await api("DELETE", `/api/bots/${second.id}`).catch(() => {});
  }
});

const openBot = async (page: Page, name: string) => {
  // Wait for hydration to establish a selected conversation before opening
  // the drawer; its normal selection effect closes the drawer on hydration.
  await expectChatHeader(page);
  const sidebar = await openSidebar(page);
  await sidebar.getByText(name, { exact: true }).click();
  await expectChatHeader(page, name);
  const menu = page.getByRole("button", { name: "Open bot list" });
  if (await menu.isVisible()) await expect(menu).toHaveAttribute("aria-expanded", "false");
};

const card = (page: Page) => page.getByTestId("bot-intake-card");

async function openBotOverview(page: Page, name: string) {
  await openBotProfile(page, name);
  await openSettingsSection(page, "Overview");
}

/** Setup is deliberately opened from the profile, never inserted as a second
 * input in the chat composer. These tests exercise that approved entry point. */
const openSetup = async (page: Page, name: string) => {
  await openBot(page, name);
  await openBotOverview(page, name);
  await page.getByRole("button", { name: "Set up", exact: true }).click();
  await expect(card(page)).toBeVisible();
};

/** Type an answer and wait for the suggestion to settle. */
const ask = async (page: Page, answer: string) => {
  const input = page.getByRole("textbox", { name: QUESTION });
  await input.fill(answer);
  // The intake card's own button. Since 6670125239 every open bot Settings pane ends with
  // "Can't find it? Ask {Chief}.", whose name also contains "find it" (substring match).
  await card(page).getByRole("button", { name: "Find it", exact: true }).click();
  await expect(page.getByRole("button", { name: "Looking…" })).toHaveCount(0, { timeout: 15_000 });
};

/** THE C2 ASSERTION, in the only place it can honestly be made. */
const fitsTheViewport = async (page: Page, surface: "desktop" | "remote" = "desktop") => {
  await card(page).scrollIntoViewIfNeeded();
  const viewport = page.viewportSize()!;
  const box = await card(page).boundingBox();
  expect(box, "the card is not on screen at all").not.toBeNull();
  expect(box!.height, `card ${box!.height}px on a ${viewport.height}px viewport`).toBeLessThan(viewport.height);
  expect(box!.y, "the top of the card is above the top of the screen").toBeGreaterThanOrEqual(0);
  expect(box!.y + box!.height).toBeLessThanOrEqual(viewport.height + 1);
  // The question and the way out are both still reachable, whatever came back.
  await expect(card(page).getByText(QUESTION)).toBeVisible();
  await expect(page.getByRole("button", { name: "Hide this question" })).toBeVisible();
  // The desktop frame returns to chat even at phone width. A remote phone still closes a window.
  const name = FIXTURES.blank.name;
  const settings = page.getByRole("dialog", { name: surface === "remote" ? `Bot settings: ${name}` : `${name}'s settings`, exact: true });
  const exit = settings.getByRole("button", { name: surface === "remote" ? "Close bot settings" : `Back to New task, chat with ${name}`, exact: true });
  await expect(exit).toBeInViewport();
  // The footer can clip the card even when it fits inside the screen.
  const view = await settings.locator("[data-settings-scroll]").boundingBox();
  expect(box!.y, "the top of the card is above the page's own view").toBeGreaterThanOrEqual(view!.y - 1);
  expect(box!.y + box!.height, "the bottom of the card is below the page's own view").toBeLessThanOrEqual(view!.y + view!.height + 1);
  return exit;
};

test.describe("a brand new bot's deliberate profile setup", () => {
  test.beforeEach(async ({ app }) => {
    await openSetup(app, FIXTURES.blank.name);
  });

  test('"hi" is answered with nothing, honestly, inside the viewport', async ({ app }, testInfo) => {
    await ask(app, "hi");
    await fitsTheViewport(app);
    // THE HEADLINE BUG: eight pre-ticked skills. Now: none, of either kind.
    await expect(card(app).locator('input[type="checkbox"]')).toHaveCount(0);
    await expect(card(app).getByText(/Nothing in the library clearly matches/)).toBeVisible();
    // One action, and it is not a dead end.
    await expect(card(app).getByRole("button", { name: "Browse the library" })).toBeVisible();
    await fitsTheViewport(app);
    await app.screenshot({ path: testInfo.outputPath("intake-profile-fit.png") });
  });

  test("filler and a typo get the same honest answer", async ({ app }) => {
    for (const answer of ["help me with stuff and things", "tradng"]) {
      await ask(app, answer);
      await fitsTheViewport(app);
      await expect(card(app).locator('input[type="checkbox"]:checked'), answer).toHaveCount(0);
      await expect(card(app).getByText(/Nothing in the library clearly matches/), answer).toBeVisible();
    }
  });

  test("a real answer names a profile, keeps the name, and still fits", async ({ app }) => {
    await ask(app, "runway");
    await fitsTheViewport(app);
    await expect(card(app).getByText("Numbers").first()).toBeVisible();
    // H5: the rename is opt-in, never the default.
    const keep = card(app).getByRole("checkbox", { name: /^Keep the name / });
    await expect(keep).toBeChecked();
    await expect(card(app).getByText(/Keeps the name .* and switches on/)).toBeVisible();
  });

  test("a short screen leaves room to scroll to a whole result action", async ({ app }) => {
    await app.setViewportSize({ width: 375, height: 667 });
    await ask(app, "help me build a pitch deck");
    const retry = card(app).getByRole("button", { name: "Ask something else", exact: true });
    await retry.scrollIntoViewIfNeeded();
    await expect(retry).toBeInViewport({ ratio: 1 });
    await retry.click();
    await expect(retry).toHaveCount(0);
  });

  test("a pitch deck also fits, and so does a long list of loose skills", async ({ app }) => {
    for (const answer of ["I want help building a pitch deck", "chasing invoices"]) {
      await ask(app, answer);
      await fitsTheViewport(app);
      const boxes = card(app).locator('input[type="checkbox"]');
      // At most three loose skills, and NOT ONE OF THEM TICKED. (The profile
      // path renders one checkbox — the keep-the-name one — which is checked
      // by design; `.filter` below counts only the skill list's own.)
      const list = card(app).locator('label:has(input[type="checkbox"]) >> text=/.+/');
      expect(await boxes.count()).toBeLessThanOrEqual(4);
      void list;
      const skillBoxes = card(app).locator('div.divide-y input[type="checkbox"]');
      expect(await skillBoxes.count()).toBeLessThanOrEqual(3);
      await expect(card(app).locator('div.divide-y input[type="checkbox"]:checked')).toHaveCount(0);
      // The button counts what is ticked, so with nothing ticked it is dead.
      const add = card(app).getByRole("button", { name: /^Add \d+ skills? to /});
      if (await add.count()) await expect(add).toBeDisabled();
    }
  });
});

test.describe("a bot a person has already configured", () => {
  test("is not asked anything in its composer — no card, and no chip", async ({ app }) => {
    // Sable, in miniature: a title, a description, and no library skills.
    await openBot(app, FIXTURES.titledNoSkills.name);
    await expect(card(app)).toHaveCount(0);
    // And specifically not the collapsed chip that used to stand in for it.
    await expect(app.getByRole("button", { name: `Set ${FIXTURES.titledNoSkills.name} up` })).toHaveCount(0);
    // The composer's own input is the intake's; the transcript's seeded
    // greeting says the same words and is not this feature.
    await expect(app.getByRole("textbox", { name: QUESTION })).toHaveCount(0);
  });

  test("a fully-skilled bot is not asked either", async ({ app }) => {
    await openBot(app, FIXTURES.configured.name);
    await expect(card(app)).toHaveCount(0);
    await expect(app.getByRole("textbox", { name: QUESTION })).toHaveCount(0);
  });
});

test.describe("setup is somewhere you go and ask for it", () => {
  test("reselecting the current bot closes the mobile drawer while row actions remain usable", async ({ app }, testInfo) => {
    test.skip(testInfo.project.name !== "mobile", "the mobile drawer does not cover the desktop");
    await openBot(app, FIXTURES.blank.name);
    let sidebar = await openSidebar(app);
    const menu = app.getByRole("button", { name: "Open bot list" });
    await sidebar.getByText(FIXTURES.blank.name, { exact: true }).click();
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    sidebar = await openSidebar(app);
    await sidebar.getByRole("button", { name: `Rename ${FIXTURES.blank.name}`, exact: true }).press("Enter");
    await expect(sidebar.getByRole("textbox", { name: "Rename", exact: true })).toBeVisible();
    await expect(menu).toHaveAttribute("aria-expanded", "true");
    await sidebar.getByRole("textbox", { name: "Rename", exact: true }).press("Enter");
    await sidebar.getByRole("button", { name: `More actions for ${FIXTURES.blank.name}`, exact: true }).click();
    await expect(menu).toHaveAttribute("aria-expanded", "true");
    // Escape closes one thing at a time: the menu first, then the list.
    const actions = app.getByRole("menu").filter({ visible: true });
    await expect(actions).toHaveCount(1);
    await app.keyboard.press("Escape");
    await expect(actions).toHaveCount(0);
    await expect(menu).toHaveAttribute("aria-expanded", "true");
    await app.keyboard.press("Escape");
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await openBotOverview(app, FIXTURES.blank.name);
    await expect(app.getByRole("button", { name: "Set up", exact: true })).toBeVisible();
  });

  test("profile setup stays inside a shrinking visual viewport", async ({ app }) => {
    await openSetup(app, FIXTURES.blank.name);
    await ask(app, "help me build a pitch deck");
    await app.evaluate(() => {
      Object.defineProperty(window.visualViewport, "height", { configurable: true, get: () => 500 });
      window.visualViewport!.dispatchEvent(new Event("resize"));
    });
    await expect.poll(() => app.locator("#root").evaluate((element) => element.getBoundingClientRect().height)).toBe(500);
    await expect(card(app).getByRole("textbox", { name: QUESTION })).toBeInViewport({ ratio: 1 });
    const exit = await fitsTheViewport(app);
    const box = await card(app).boundingBox();
    expect(box!.y + box!.height).toBeLessThanOrEqual(500 + 1);
    const close = await exit.boundingBox();
    expect(close!.y + close!.height, "Back is under the keyboard").toBeLessThanOrEqual(500 + 1);
    const retry = card(app).getByRole("button", { name: "Ask something else", exact: true });
    await retry.scrollIntoViewIfNeeded();
    await expect(retry).toBeInViewport({ ratio: 1 });
    expect(await app.locator("#root").evaluate((element) => element.scrollTop)).toBe(0);
  });
  test("waits for the skill inventory before offering fresh setup", async ({ app }) => {
    const created = await api("POST", "/api/bots", { name: "E2E Loading Setup" });
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    await app.route(`**/api/bots/${created.bot.id}/skills`, async (route) => {
      await waiting;
      await route.fulfill({ json: { skills: [] } });
    });
    try {
      await openBot(app, "E2E Loading Setup");
      await openBotOverview(app, "E2E Loading Setup");
      await expect(app.getByRole("button", { name: "Checking setup…", exact: true })).toBeDisabled();
      await expect(app.getByText("E2E Loading Setup is already set up", { exact: true })).toHaveCount(0);
      release();
      await app.getByRole("button", { name: "Set up", exact: true }).click();
      await expect(card(app)).toBeVisible();
    } finally {
      release();
      await api("DELETE", `/api/bots/${created.bot.id}`).catch(() => {});
    }
  });

  test("an unavailable skill inventory offers a real retry without claiming the bot is configured", async ({ app }) => {
    const created = await api("POST", "/api/bots", { name: "E2E Retry Setup" });
    let fail = true;
    await app.route(`**/api/bots/${created.bot.id}/skills`, (route) => route.fulfill(
      fail ? { status: 503, json: { error: "Fixture inventory unavailable" } } : { json: { skills: [] } },
    ));
    try {
      await openBot(app, "E2E Retry Setup");
      await openBotOverview(app, "E2E Retry Setup");
      await expect(app.getByRole("button", { name: "Retry skill check" })).toBeVisible();
      await expect(app.getByText("E2E Retry Setup is already set up", { exact: true })).toHaveCount(0);
      fail = false;
      await app.getByRole("button", { name: "Retry skill check" }).click();
      await app.getByRole("button", { name: "Set up", exact: true }).click();
      await expect(card(app)).toBeVisible();
    } finally {
      await api("DELETE", `/api/bots/${created.bot.id}`).catch(() => {});
    }
  });
  test("the profile offers it on every bot, and warns before it touches one", async ({ app }) => {
    // The composer entry is gone for a configured bot, so THIS is the way in.
    // If it were not here, removing the chip would have rebuilt the one-way
    // door the whole feature exists to remove.
    await openBot(app, FIXTURES.titledNoSkills.name);
    await openBotOverview(app, FIXTURES.titledNoSkills.name);
    await expect(app.getByText("What is this bot for?")).toBeVisible();
    await app.getByRole("button", { name: "Set up", exact: true }).click();
    // It has a title and a description, so it must say so before anything.
    await expect(app.getByText(`${FIXTURES.titledNoSkills.name} is already set up`)).toBeVisible();
    await expect(app.getByText(/its title/)).toBeVisible();
    await expect(app.getByText(/Existing skills are not removed/)).toBeVisible();
    // Cancel changes nothing.
    await app.getByRole("button", { name: "Cancel" }).click();
    await expect(app.getByText("What is this bot for?")).toBeVisible();
    await expect(app.getByRole("textbox", { name: QUESTION })).toHaveCount(0);
    // Continue reaches the question, with the same keep-the-name default.
    await app.getByRole("button", { name: "Set up", exact: true }).click();
    await app.getByRole("button", { name: "Continue anyway" }).click();
    await expect(app.getByRole("textbox", { name: QUESTION })).toBeVisible();
  });

  test("profile setup stays available after the last skill is removed, WITHOUT A RELOAD", async ({ app }) => {
    // A separate blank bot with one skill makes the before/after inventory
    // visible without changing the configured profile fixtures.
    const created = await api("POST", "/api/bots", { name: "E2E Intake Returns" });
    const botId: string = created.bot.id;
    try {
      const added = await api("POST", `/api/bots/${botId}/skills/library`, { ids: ["car-buying-guide"] });
      expect(added.installed.length).toBe(1);
      await openBot(app, "E2E Intake Returns");
      // One skill: nothing to ask.
      await expect(card(app)).toHaveCount(0);

      // Removed through the UI on purpose. That is the moment that has to
      // invalidate the renderer's cached count (M1); doing it over HTTP would
      // leave the cache untouched and prove nothing.
      await openBotOverview(app, "E2E Intake Returns");
      await app.getByRole("button", { name: "Set up", exact: true }).click();
      await expect(app.getByText(/1 skill it already has/)).toBeVisible();
      await app.getByRole("button", { name: "Cancel", exact: true }).click();
      // Skills live in their own Bot settings section since the profile became
      // a sectioned dialog; the old side panel showed them under Set up.
      await openSettingsSection(app, "Skills");
      const remove = app.getByRole("button", { name: "Take off car-buying-guide", exact: true });
      await expect(remove).toBeVisible({ timeout: 15_000 });
      await remove.click();
      await expect(remove).toHaveCount(0, { timeout: 15_000 });

      // The profile entry reflects the new count without leaving the page.
      await openSettingsSection(app, "Overview");
      await app.getByRole("button", { name: "Set up", exact: true }).click();
      await expect(card(app)).toBeVisible();
      await expect(app.getByText("E2E Intake Returns is already set up", { exact: true })).toHaveCount(0);
      await expect(app.getByRole("textbox", { name: QUESTION })).toBeVisible();
    } finally {
      await api("DELETE", `/api/bots/${botId}`).catch(() => {});
    }
  });
});

test.describe("the phone", () => {
  test('says "Add this on your desktop" instead of firing a request that 404s', async ({ app }, testInfo) => {
    // The desktop project runs the same file; there the copy would be wrong,
    // and asserting it would be asserting a bug.
    test.skip(testInfo.project.name !== "mobile", "the phone's copy, on the phone project");

    // A NARROW WINDOW IS NOT A PHONE, and the card is right not to guess from
    // the viewport. `src/lib/surface.ts` asks the harness which door this
    // renderer came through, and on this rig the answer is honestly "desktop"
    // — the browser is on loopback. So the door's answer is what gets faked
    // here, which is exactly the seam under test.
    await app.route("**/api/config", async (route) => {
      const response = await route.fetch();
      const body = await response.json().catch(() => ({}));
      await route.fulfill({ json: { ...body, surface: "remote" } });
    });
    await app.reload();

    const deniedWrites: string[] = [];
    app.on("request", (request) => {
      if (request.method() !== "GET" && /\/api\/bots\/[^/]+\/(assistant-profile|skills)/.test(request.url())) deniedWrites.push(request.url());
    });

    await openSetup(app, FIXTURES.blank.name);
    await ask(app, "help me build a pitch deck");
    await fitsTheViewport(app, "remote");
    await expect(card(app).getByText("Add this on your desktop")).toBeVisible();
    await expect(card(app).getByRole("button", { name: /^Set up .* as / })).toHaveCount(0);
    expect(deniedWrites).toEqual([]);
  });
});

test("New Bot does not offer a withdrawn template", async ({ app }) => {
  await expectChatHeader(app);
  await openSidebar(app);
  await app.getByRole("button", { name: "New or share", exact: true }).click();
  const catalogReturned = app.waitForResponse(response =>
    new URL(response.url()).pathname === "/api/team-library/catalog",
  );
  await app.getByRole("menuitem", { name: "New bot", exact: true }).click();
  expect((await catalogReturned).status()).toBe(200);
  const chooser = app.getByRole("dialog", { name: "New bot", exact: true });
  const search = chooser.getByLabel("What should it do?");
  const find = async (query: string) => {
    await search.fill("");
    await expect(chooser.getByText("Or start from a ready-made bot", { exact: true })).toBeVisible();
    const searchReturned = app.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === "/api/library/search" && url.searchParams.get("q") === query;
    });
    await search.fill(query);
    expect((await searchReturned).status()).toBe(200);
    await expect(chooser.getByRole("heading", { name: "Ready-made bots that do this", exact: true })).toBeVisible();
    await expect(chooser.getByText("Looking…", { exact: true })).toBeHidden();
  };
  await expect(chooser.getByText("Loading templates…", { exact: true })).toBeHidden();
  await find("channels");
  expect(await chooser.getByText("Channels", { exact: true }).count()).toBe(1);
  const retiredName = "smart-trader".replace("-", " ");
  await find(retiredName);
  await expect(chooser.getByRole("alert")).toHaveCount(0);
  expect(await chooser.getByRole("button", { name: retiredName }).count()).toBe(0);
  await expect(chooser.getByRole("button", { name: "Start blank", exact: true })).toBeVisible();
});
