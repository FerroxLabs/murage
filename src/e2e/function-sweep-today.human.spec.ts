// FUNCTION-SWEEP-1018, Today: every control in Today's Needs you block is clicked once and must show a visible result.
// The row's own button, Approve and Don't allow beside it, a failed answer, "and N more" and "Show less", the count
// against the rail badge after a change elsewhere, and the quiet "Nothing needs you". The real Needs block in Calm over
// the real Inbox projection. (The rest of Today, the Tell box, Working now Stop and Watch, the team and month cards,
// opens other pages through the store; those are traced in HANDOFF-FUNCTION-SWEEP-1018.md.)
import { test, expect, type Locator, type Page } from "./page-error-guard";
import { startSweepFixture, seedMorning, type SweepFixture } from "./function-sweep-fixture";

// One worker (the config), not serial mode: a failing control must not skip the controls after it.
let fx: SweepFixture;
test.beforeAll(async () => { fx = await startSweepFixture(); });
test.afterAll(async () => { await fx?.close(); });
test.beforeEach(() => { fx.reset(); seedMorning(fx); });

const rows = (page: Page) => page.locator("[data-today-row]");
const row = (page: Page, text: string) => rows(page).filter({ hasText: text });
const badge = (page: Page) => page.locator("[data-sweep-badge]");
const rowIds = (page: Page) => rows(page).evaluateAll(list => list.map(item => (item as HTMLElement).dataset.todayRow));
/** a finger on the phone project, a mouse on the desktop one */
const press = (button: Locator, hasTouch: boolean) => hasTouch ? button.tap() : button.click();
const answers = () => fx.calls.filter(call => call.path.endsWith("/respond")).map(call => `${call.body.requestId} ${call.body.behavior}`);
/** The answered row stays, says so in words and has nothing left to press. */
async function expectAnswered(answered: Locator) {
  await expect(answered).toHaveCount(1);
  await expect(answered).toContainText("Answered");
  await expect(answered.getByRole("button")).toHaveCount(0);
}

test("Calm shows three rows; 'and 3 more' shows them all and 'Show less' puts them back", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto(fx.origin + "/__today");
  await expect(badge(page)).toHaveText("6");
  await expect(rows(page)).toHaveCount(3);
  await page.screenshot({ path: testInfo.outputPath("sweep-today-calm.png"), fullPage: true });
  await page.getByRole("button", { name: "and 3 more" }).click();
  await expect(rows(page)).toHaveCount(6);
  await page.getByRole("button", { name: "Show less" }).click();
  await expect(rows(page)).toHaveCount(3);
});

test("a row's own button opens it", async ({ page }) => {
  await page.goto(fx.origin + "/__today");
  await rows(page).first().locator("button[data-line]").click();
  await expect.poll(() => page.evaluate(() => window.opened)).toBeTruthy();
});

test("Approve and Deny answer the row in one click; it stays as Answered, the count follows and the next request moves in below", async ({ page, hasTouch }) => {
  await page.goto(fx.origin + "/__today");
  const push = row(page, "git push origin main");
  const deploy = row(page, "fly deploy --app launch-site");
  const fetched = row(page, "curl https://example.com/report.csv");
  await expect(deploy.getByRole("button", { name: "Deny", exact: true })).toBeVisible();
  await expect(fetched.getByRole("button", { name: "Approve", exact: true })).toBeVisible();
  const order = await rowIds(page);
  const before = (await deploy.boundingBox())!;

  await press(push.getByRole("button", { name: "Approve", exact: true }), hasTouch);
  await expectAnswered(push);
  // nothing moved under the finger: the answered row keeps its place and height
  expect((await rowIds(page)).slice(0, 3)).toEqual(order);
  expect((await deploy.boundingBox())!.y).toBeCloseTo(before.y, 0);
  expect(answers()).toEqual(["req-push allow"]);
  // the row that was behind "and 3 more" is on the page now, and the line counts only what is not
  await expect(rows(page)).toHaveCount(4);
  await expect(row(page, "rm -rf ~/Documents/old-drafts").locator("button[data-today-line]")).toBeVisible();
  await expect(page.getByRole("button", { name: "and 2 more" })).toBeVisible();
  await page.evaluate(() => window.emitInboxChanged!());
  await expect(badge(page)).toHaveText("5");

  await press(deploy.getByRole("button", { name: "Deny", exact: true }), hasTouch);
  await expectAnswered(deploy);
  await expect(page.getByRole("button", { name: "and 1 more" })).toBeVisible();
  await page.evaluate(() => window.emitInboxChanged!());
  await expect(badge(page)).toHaveText("4");

  // the third answer empties the first screen of three: every request left is on the page, no extra click
  await press(fetched.getByRole("button", { name: "Approve", exact: true }), hasTouch);
  await expectAnswered(fetched);
  await expect(rows(page)).toHaveCount(6);
  expect((await rowIds(page)).slice(0, 3)).toEqual(order);
  await expect(page.locator("button[data-today-line]")).toHaveCount(3);
  await expect(page.getByRole("button", { name: /^and \d+ more$/ })).toHaveCount(0);
  const last = row(page, "Which list should get the email?"), lastAt = (await last.boundingBox())!.y;
  await press(row(page, "Post the launch thread now?").getByRole("button", { name: "Not yet", exact: true }), hasTouch);
  await expectAnswered(row(page, "Post the launch thread now?"));
  expect((await last.boundingBox())!.y).toBeCloseTo(lastAt, 0);
  await page.evaluate(() => window.emitInboxChanged!());
  await expect(badge(page)).toHaveText("2");
  // a fresh read of the list changes nothing on the page, and each press sent exactly one answer
  await expect(rows(page)).toHaveCount(6);
  expect(answers()).toEqual(["req-push allow", "req-deploy deny", "req-fetch allow", "req-ask answer"]);
});

test("a double press on Approve sends one answer and never reaches the next row", async ({ page, hasTouch }) => {
  await page.goto(fx.origin + "/__today");
  const push = row(page, "git push origin main");
  const approve = push.getByRole("button", { name: "Approve", exact: true });
  await expect(row(page, "fly deploy --app launch-site").getByRole("button", { name: "Approve", exact: true })).toBeVisible();
  await expect(approve).toBeVisible();
  const at = (await approve.boundingBox())!, x = at.x + at.width / 2, y = at.y + at.height / 2;
  for (let press = 0; press < 3; press++) { if (hasTouch) await page.touchscreen.tap(x, y); else await page.mouse.click(x, y); }
  await expectAnswered(push);
  // and again, where the button was, once the answer has landed
  if (hasTouch) await page.touchscreen.tap(x, y); else await page.mouse.click(x, y);
  await expectAnswered(push);
  await page.evaluate(() => window.emitInboxChanged!());
  await expect(badge(page)).toHaveText("5");
  expect(answers()).toEqual(["req-push allow"]);
  await expect(row(page, "fly deploy --app launch-site").getByRole("button", { name: "Approve", exact: true })).toBeVisible();
});

// 442 is the list's width on Today in a 1280 px window: there "Sending…" wraps the row's text onto more lines
for (const width of [390, 442, 560]) test(`the next row stays put while an answer goes out and after it (${width}px)`, async ({ page, hasTouch }) => {
  await page.setViewportSize({ width, height: 1000 });
  for (const [answer, words, below] of [["Approve", "git push origin main", "fly deploy --app launch-site"], ["Deny", "fly deploy --app launch-site", "curl https://example.com/report.csv"]] as const) {
    fx.reset(); seedMorning(fx);
    await page.goto(fx.origin + "/__today");
    await expect(rows(page).getByRole("button", { name: "Approve", exact: true })).toHaveCount(3);
    const pressed = row(page, words), next = row(page, below);
    const before = (await next.boundingBox())!.y;
    let send = () => {};
    const out = new Promise<void>(done => { send = done; });
    await page.route("**/respond", async route => { await out; await route.continue(); }, { times: 1 });
    await press(pressed.getByRole("button", { name: answer, exact: true }), hasTouch);
    await expect(pressed).toContainText("Sending…");
    expect((await next.boundingBox())!.y, `${answer} going out`).toBeCloseTo(before, 0);
    send();
    await expectAnswered(pressed);
    expect((await next.boundingBox())!.y, `${answer} answered`).toBeCloseTo(before, 0);
  }
});

test("an answered row leaves when the pointer leaves the list or the next tap lands outside it", async ({ page, hasTouch }) => {
  await page.goto(fx.origin + "/__today");
  const push = row(page, "git push origin main");
  await press(push.getByRole("button", { name: "Approve", exact: true }), hasTouch);
  await expectAnswered(push);
  await page.evaluate(() => window.emitInboxChanged!());
  await expect(badge(page)).toHaveText("5");
  await expectAnswered(push);
  if (hasTouch) await badge(page).tap(); else await badge(page).hover();
  await expect(push).toHaveCount(0);
  await expect(rows(page)).toHaveCount(3);
  await expect(page.locator("[data-needs-resolved]")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "and 2 more" })).toBeVisible();
});

test("an answered row is gone after a reload", async ({ page, hasTouch }) => {
  await page.goto(fx.origin + "/__today");
  const push = row(page, "git push origin main");
  await press(push.getByRole("button", { name: "Deny", exact: true }), hasTouch);
  await expectAnswered(push);
  await page.reload();
  await expect(rows(page)).toHaveCount(3);
  await expect(push).toHaveCount(0);
  await expect(page.locator("[data-needs-resolved]")).toHaveCount(0);
  await expect(badge(page)).toHaveText("5");
  expect(answers()).toEqual(["req-push deny"]);
});

test("a failed answer keeps the row and says why on it", async ({ page }) => {
  fx.failing.set("req-push", "This request was already answered on your phone.");
  await page.goto(fx.origin + "/__today");
  const push = row(page, "git push origin main");
  await push.getByRole("button", { name: "Approve", exact: true }).click();
  await expect(push.getByRole("alert")).toContainText("This request was already answered on your phone.");
  await expect(push).toHaveCount(1);
  // the buttons work again: the next press is sent and lands
  fx.failing.clear();
  await push.getByRole("button", { name: "Approve", exact: true }).click();
  await expectAnswered(push);
  expect(answers()).toEqual(["req-push allow", "req-push allow"]);
});

const LONG = "git push origin main and then tell every one of the forty launch partners by name that the new site is ready for them to look at before the weekend";
const heading = (page: Page) => page.getByRole("heading", { name: "Needs you" });
/** the row whose Approve or Deny lies under this point, if any */
const answerAt = (page: Page, at: { x: number; y: number }) => page.evaluate(({ x, y }) =>
  document.elementFromPoint(x, y)?.closest("button[data-needs-quick]")?.closest<HTMLElement>("[data-today-row]")?.dataset.todayRow ?? null, at);
const middle = async (target: Locator) => { const box = (await target.boundingBox())!; return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; };
const topOf = async (target: Locator) => (await target.boundingBox())!.y;
/** Holds the next request to this address until the returned call. */
async function holdNext(page: Page, address: string | RegExp) {
  let release = () => {};
  const released = new Promise<void>(done => { release = done; });
  await page.route(address, async route => { await released; await route.continue(); }, { times: 1 });
  return release;
}
async function openLongMorning(page: Page, width: number) {
  await page.setViewportSize({ width, height: 1000 });
  fx.card("sable-task", "push", Date.now() - 60 * 60_000, { requestId: "req-push", title: "Approval needed", subtitle: LONG, options: ["Allow", "Deny"], tool: "Bash", lowRisk: true });
  await page.goto(fx.origin + "/__today");
  await expect(rows(page).getByRole("button", { name: "Approve", exact: true })).toHaveCount(3);
  return { push: row(page, "forty launch partners"), deploy: row(page, "fly deploy --app launch-site"), fetched: row(page, "curl https://example.com/report.csv") };
}

for (const width of [390, 442]) {
  test(`a slow answer: leaving the list and coming back keeps every other request in place (${width}px)`, async ({ page, hasTouch }) => {
    const { push, deploy, fetched } = await openLongMorning(page, width);
    const send = await holdNext(page, "**/respond"), pressedAt = await topOf(deploy);
    await press(push.getByRole("button", { name: "Approve", exact: true }), hasTouch);
    await expect(push).toContainText("Sending…");
    if (hasTouch) await badge(page).tap(); else await badge(page).hover();
    expect(await topOf(deploy)).toBeCloseTo(pressedAt, 0);
    const approve = fetched.getByRole("button", { name: "Approve", exact: true });
    if (hasTouch) await heading(page).tap(); else await approve.hover();
    const at = await middle(approve), deployAt = await topOf(deploy);
    send();
    await expectAnswered(push);
    expect(await topOf(deploy)).toBeCloseTo(deployAt, 0);
    expect(await answerAt(page, at)).toBe(await fetched.getAttribute("data-today-row"));
    expect(answers()).toEqual(["req-push allow"]);
  });

  test(`a refused answer moves no other request under the pointer, says why on its row and can be pressed again (${width}px)`, async ({ page, hasTouch }) => {
    const { push, deploy, fetched } = await openLongMorning(page, width);
    fx.failing.set("req-push", "This request could not be answered just now. Check that the computer is awake, then press the button again.");
    const send = await holdNext(page, "**/respond");
    const approve = push.getByRole("button", { name: "Approve", exact: true });
    await press(approve, hasTouch);
    await expect(push).toContainText("Sending…");
    if (!hasTouch) {
      const other = fetched.getByRole("button", { name: "Approve", exact: true });
      await other.hover();
      const at = await middle(other), deployAt = await topOf(deploy);
      send();
      await expect(push.getByRole("alert")).toHaveCount(1);
      expect(await topOf(deploy)).toBeCloseTo(deployAt, 0);
      expect(await answerAt(page, at)).toBe(await fetched.getAttribute("data-today-row"));
      // the pointer goes back to the refused row: it opens to show all of the reason
      await push.locator("button[data-today-line]").hover();
    } else {
      // a finger resting on another request; lifted without a tap, the refused row opens
      const finger = await page.context().newCDPSession(page), deployAt = await topOf(deploy);
      const at = await middle(fetched.getByRole("button", { name: "Approve", exact: true }));
      await finger.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at] });
      send();
      await expect(push.getByRole("alert")).toHaveCount(1);
      expect(await topOf(deploy)).toBeCloseTo(deployAt, 0);
      expect(await answerAt(page, at)).toBe(await fetched.getAttribute("data-today-row"));
      await finger.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
    }
    const reason = push.getByRole("alert");
    await expect(reason).toContainText("press the button again");
    await expect.poll(async () => { const why = (await reason.boundingBox())!, own = (await push.boundingBox())!; return why.y + why.height <= own.y + own.height + 1; }).toBe(true);
    // and it stays open as the pointer goes on to the next row: nothing closes up behind it
    if (!hasTouch) {
      const deployAt = await topOf(deploy);
      await deploy.locator("button[data-today-line]").hover();
      expect(await topOf(deploy)).toBeCloseTo(deployAt, 0);
    }
    fx.failing.clear();
    await press(approve, hasTouch);
    await expectAnswered(push);
    expect(answers()).toEqual(["req-push allow", "req-push allow"]);
  });
}

test("a request read late never pushes another one's Approve under the pointer", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 1000 });
  const read = await holdNext(page, /messages\?.*around=push/);
  await page.goto(fx.origin + "/__today");
  const fetched = row(page, "curl https://example.com/report.csv"), deploy = row(page, "fly deploy --app launch-site");
  const approve = fetched.getByRole("button", { name: "Approve", exact: true });
  await expect(deploy.getByRole("button", { name: "Approve", exact: true })).toBeVisible();
  await approve.hover();
  const deployAt = await topOf(deploy);
  read();
  const push = row(page, "git push origin main");
  await expect(push.getByRole("button", { name: "Approve", exact: true })).toHaveCount(1);
  expect(await topOf(deploy)).toBeCloseTo(deployAt, 0);
  await push.locator("button[data-today-line]").hover();
  await push.getByRole("button", { name: "Approve", exact: true }).click();
  await expectAnswered(push);
});

test("a new request that sorts before the rows on the page is shown below them, and nothing moves", async ({ page, hasTouch }) => {
  await page.setViewportSize({ width: 442, height: 1400 });
  await page.goto(fx.origin + "/__today");
  // one kind of input: a mouse left below the list holds the rows above it at their height until it moves
  await press(page.getByRole("button", { name: "and 3 more" }), hasTouch);
  await expect(rows(page)).toHaveCount(6);
  const push = row(page, "git push origin main"), fetched = row(page, "curl https://example.com/report.csv");
  await press(push.getByRole("button", { name: "Approve", exact: true }), hasTouch);
  await expectAnswered(push);
  const order = await rowIds(page), fetchedAt = await topOf(fetched);
  fx.card("orion-task", "early", Date.now() - 90 * 60_000, { requestId: "req-early", title: "Approval needed", subtitle: "npm publish", options: ["Allow", "Deny"], tool: "Bash", lowRisk: true });
  await page.evaluate(() => window.emitInboxChanged!());
  await expect(row(page, "npm publish").getByRole("button", { name: "Approve", exact: true })).toBeVisible();
  expect((await rowIds(page)).slice(0, 6)).toEqual(order);
  expect(await topOf(fetched)).toBeCloseTo(fetchedAt, 0);
});

test("with a mouse left below the list, a finger's tap on Approve answers that request (TODAYROWHEIGHT)", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 442, height: 1400 }, hasTouch: true }), page = await context.newPage();
  await page.goto(fx.origin + "/__today");
  // the mouse opens the rest and stays where that button was; from here on a finger is used
  await page.getByRole("button", { name: "and 3 more" }).click();
  await expect(rows(page)).toHaveCount(6);
  const push = row(page, "git push origin main");
  await push.getByRole("button", { name: "Approve", exact: true }).tap();
  await expectAnswered(push);
  expect(answers()).toEqual(["req-push allow"]);
  await context.close();
});

test("the next request never comes in under a pointer that waits on 'and 3 more'", async ({ page }) => {
  await page.goto(fx.origin + "/__today");
  const push = row(page, "git push origin main");
  const send = await holdNext(page, "**/respond");
  await push.getByRole("button", { name: "Approve", exact: true }).click();
  const more = page.getByRole("button", { name: /^and \d+ more$/ });
  await more.hover();
  const moreAt = await topOf(more);
  send();
  await expectAnswered(push);
  expect(await topOf(more)).toBeCloseTo(moreAt, 0);
  // back among the rows it comes in below them
  await row(page, "fly deploy --app launch-site").hover();
  await expect(rows(page)).toHaveCount(4);
});

test("an answer given by a click alone, as a screen reader gives it, keeps the row and is announced", async ({ page }) => {
  await page.goto(fx.origin + "/__today");
  const push = row(page, "git push origin main"), deploy = row(page, "fly deploy --app launch-site");
  const said = page.locator("section[aria-labelledby=today-needs] > [role=status]");
  for (const [target, words] of [[deploy, "fly deploy"], [push, "git push"]] as const) {
    await target.getByRole("button", { name: "Approve", exact: true }).evaluate(button => (button as HTMLElement).click());
    await expectAnswered(target);
    await expect(said).toContainText(words);
    await expect(said).toContainText("Answered");
  }
});

test("an answer from another window leaves Today with the badge", async ({ page }) => {
  await page.goto(fx.origin + "/__today");
  await expect(row(page, "git push origin main")).toHaveCount(1);
  fx.answer("req-push");
  await page.evaluate(() => window.emitInboxChanged!());
  await expect(badge(page)).toHaveText("5");
  await expect(row(page, "git push origin main")).toHaveCount(0);
});

test("a row answered in another window while the list is in use stays as No longer waiting, with nothing to press", async ({ page, hasTouch }) => {
  await page.goto(fx.origin + "/__today");
  const deploy = row(page, "fly deploy --app launch-site");
  await press(row(page, "git push origin main").getByRole("button", { name: "Approve", exact: true }), hasTouch);
  await expectAnswered(row(page, "git push origin main"));
  fx.answer("req-deploy");
  await page.evaluate(() => window.emitInboxChanged!());
  await expect(badge(page)).toHaveText("4");
  await expect(deploy).toContainText("No longer waiting");
  await expect(deploy.getByRole("button")).toHaveCount(0);
  expect(answers()).toEqual(["req-push allow"]);
});

test("nothing owed reads 'Nothing needs you' and the badge reads 0", async ({ page }) => {
  fx.reset();
  await page.goto(fx.origin + "/__today");
  await expect(page.getByRole("heading", { name: "Nothing needs you" })).toBeVisible();
  await expect(badge(page)).toHaveText("0");
});
