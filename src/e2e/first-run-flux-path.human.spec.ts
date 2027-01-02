// MAIN RULING 1115-CIINH-FRF: drive the current cards and preserve every customer outcome.
// Each case owns a fresh verification child. Only the desktop credential bridge and
// the external catalogue proof are local doubles; setup answers come from real buttons.
import type { Page } from "@playwright/test";

import { clippedText } from "./clipped-text";
import { chiefHasSpoken, notNowBeside } from "./first-run-chief";
import { dismissFirstRunWelcome, expect, test } from "./fixtures";
import { launchVerificationServer } from "../../scripts/control-murage";
import { createServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { evidenceRoot } from "./evidence";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
let harnessUrl: string;
let harnessHeaders: Record<string, string>;
const jobRow = (app: Page, job: string) => app.locator("label").filter({ has: app.getByRole("checkbox", { name: new RegExp(job, "i") }) });

/** The five ways to start, by the label a person reads. */
const BRIEF = "Brief me every morning";
const DAY = "Organise my day";
const NOTES = "Make sense of these notes";
const RESEARCH = "Look into something for me";
const BUSINESS = "Help me run my business";

// Constructed dummy input, never a provider credential.
const FAKE_FLUX_KEY = ["sk", "flux", "fixture-only-not-a-secret"].join("-");

// ── the words the screens are made of, quoted from FIRST_RUN_COPY ──────

/** Saving a key does not switch the verification chat's selected engine. */
const CHAT_STATUS = "This chat uses Verification fixture · Claude Sonnet 5.5.";
const CHAT_MODEL_LABEL = "Thread model: Claude Sonnet 5.5 · Verification fixture";

/** The heading that exists ONLY on the connect screen, so "is this job asking
 *  for a connection" can be answered without scoping past the jobs card that is
 *  still sitting above it in the transcript. Never the lead above the rows:
 *  section 1.7 gives that line to every job, whatever it needs. */
const CONNECT_HEADING_TAIL = /and then I can do it\./;
const CONNECT_SKIP = "Skip that and let me type it in instead";
const ELSEWHERE = "Something else";
const AGAIN = "Take something else off my plate";

/**
 * The reason written on each connect row, and the ONLY safe way to ask
 * whether a row is on screen.
 *
 * "Gmail" and "Flux Router" are the row's bold, and they are also words this
 * app says in a model picker, a settings pane and the Chief's own earlier
 * cards — a page-wide `getByText("Flux Router", { exact: true })` found two
 * of them on a connect screen that was asking for neither. A reason sentence
 * is written for one row of one screen and appears nowhere else, so it
 * answers the question that was actually being asked.
 */
const FLUX_REASON = "your apps run through it, and it picks the right model for this job";
const GMAIL_REASON = "so I can see what came in overnight and who is waiting.";
const CALENDAR_REASON = "so I know what is already fixed in your day.";

/** The row that carries one of those reasons, so the bold beside it can be
 *  read without leaving the connect screen. */
const connectRow = (app: Page, reason: string) => app.locator("li", { hasText: reason });

const BRIEF_TAG = "2 to connect";
const DAY_TAG = "needs your calendar";
const BUSINESS_TAG = "asks for the apps it needs as it goes";
const NO_KEY_TAG = "needs Flux Router";

/**
 * THE TAGS THIS MACHINE MUST SHOW ONCE FLUX IS CONNECTED.
 *
 * Written out as literals rather than computed from `first-run-jobs.ts`,
 * because a test that asks the rule what the rule says proves only that the
 * rule is deterministic. These are what a person reads, and they are right for
 * a machine with a key and no Google account attached — which the test asserts
 * against the server's own view before it trusts them.
 */
const CONNECTED_TAGS: ReadonlyArray<readonly [string, string | null]> = [
  // Calendar and Gmail, neither connected, and Flux no longer in the list.
  // The count matches the connect screen this row opens.
  [BRIEF, BRIEF_TAG],
  [DAY, DAY_TAG],
  // Nothing is missing, and a row with nothing missing has no tag at all.
  [NOTES, null],
  [RESEARCH, null],
  // Nothing is missing yet, and it says the apps come up as it goes.
  [BUSINESS, BUSINESS_TAG],
];

// ── the rig ────────────────────────────────────────────────────────────

async function harness(method: string, path: string, body?: unknown): Promise<any> {
  const response = await fetch(`${harnessUrl}${path}`, {
    method,
    headers: { ...harnessHeaders, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path} → ${response.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

const setupView = () => harness("GET", "/api/setup");
const stepOf = (view: any, id: string) => view.steps.find((entry: { id: string }) => entry.id === id);

/** Controls a person can actually operate right now. */
function liveControls(app: Page) {
  return app.locator(
    "button:not([disabled]):visible, a[href]:visible, input:not([disabled]):visible, textarea:not([disabled]):visible",
  );
}

/** The four customer rules, applied to whatever is on screen. */
async function screenIsUsable(app: Page, where: string): Promise<void> {
  const live = await liveControls(app).count();
  expect(live, `${where}: no enabled control — this is a dead end`).toBeGreaterThan(0);

  const readable = ((await app.locator("main, [role=main], body").first().innerText()) ?? "").trim();
  expect(readable.length, `${where}: under twenty readable characters on screen`).toBeGreaterThan(20);

  const clipped = await clippedText(app);
  expect(clipped, `${where}: text runs past the right edge — ${JSON.stringify(clipped)}`).toEqual([]);
}

// ── Flux, connected and disconnected, through the product's own route ──

const fluxStatus = () => harness("GET", "/api/flux-connection");

/** Connect through the actual key card. The fake desktop bridge persists to this child only. */
async function connectFlux(app: Page): Promise<void> {
  const field = app.getByLabel("Your Flux Router key", { exact: true });
  await field.fill("fixture invalid input");
  await app.getByRole("button", { name: "Connect Flux Router", exact: true }).click();
  await expect(app.getByText("That does not look like a Flux Router key. Check it and paste it again.", { exact: true })).toBeVisible();
  await expect(field).toBeEditable();
  await field.fill(FAKE_FLUX_KEY);
  await app.getByRole("button", { name: "Connect Flux Router", exact: true }).click();
  await expect.poll(async () => (await fluxStatus()).configured).toBe(true);
}

/** Walk every current card without posting setup answers from the fixture. */
async function reachTheJobs(app: Page, flux: "connected" | "none"): Promise<void> {
  await app.getByRole("textbox", { name: "Your name", exact: true }).fill("Fixture Owner");
  await app.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(app.getByRole("button", { name: "Next", exact: true })).toHaveCount(0);
  const move = app.getByRole("button", { name: "Move my bots", exact: true });
  await expect(app.getByLabel("Your Flux Router key", { exact: true })).toBeVisible();
  if (await move.isVisible()) await move.locator("..").getByRole("button", { name: "Not now", exact: true }).click();
  if (flux === "connected") await connectFlux(app);
  else {
    const model = app.getByRole("button", { name: CHAT_MODEL_LABEL, exact: true });
    const modelWithPlan = app.getByRole("button", { name: `${CHAT_MODEL_LABEL} plan`, exact: true });
    await expect(model.or(modelWithPlan)).toBeVisible();
    await expect(app.getByText("using this now", { exact: true })).toBeVisible();
    await notNowBeside(app, "Connect Flux Router").click();
  }
  // The browser has no native notification chooser; that card settles itself.
  // The earlier Flux card can still have its own Not now. Decline only the team.
  const hire = app.getByRole("button", { name: "Hire all 3 great fits", exact: true });
  const latest = app.getByRole("button", { name: "Jump to latest messages" });
  await expect(async () => {
    if (await latest.isVisible()) await latest.click();
    expect(await hire.isVisible()).toBe(true);
  }).toPass({ timeout: 10_000 });
  await hire.locator("..").getByRole("button", { name: "Not now", exact: true }).click();
  await expect(app.getByRole("checkbox", { name: new RegExp(BRIEF, "i") })).toBeEnabled();
}

/**
 * The server really is in the world these expectations were written for.
 *
 * Without this the tag literals below would be a guess. With it they are a
 * statement about a machine whose state has been read: a key is routing, and
 * neither Google account is attached.
 */
async function expectConnectedWorld(): Promise<any> {
  const view = await setupView();
  expect(view.fluxReady, "the saved key must leave the server reporting Flux as ready").toBe(true);
  expect(
    view.connectedJobApps,
    "this rig has no connector broker, so the two job apps must read as attached-to-nothing rather than unknown",
  ).toEqual([]);
  expect(stepOf(view, "flux").done, "a usable key settles the flux step without anybody skipping it").toBe(true);
  return view;
}

/** The tag on one job row, read as the person reads it: the second of the
 *  row's two spans. A row with one span has no tag. */
async function tagOf(app: Page, job: string): Promise<string> {
  const row = jobRow(app, job);
  const spans = row.locator(":scope > span");
  await expect(spans, `${job}: the row must carry a live tag, not arrive untagged`).toHaveCount(2);
  return (await spans.last().innerText()).trim();
}

/** A row with nothing missing has no tag (section 1.6). The card also draws
 *  untagged rows before the view lands, and those are disabled, so the row
 *  has to be pressable first or "no tag" would only mean "not loaded yet". */
async function expectNoTag(app: Page, job: string): Promise<void> {
  const row = jobRow(app, job);
  await expect(row.getByRole("checkbox"), `${job}: the row must arrive live`).toBeEnabled();
  await expect(row.locator(":scope > span"), `${job}: nothing is missing, so the row has no tag`).toHaveCount(1);
}

/**
 * EVERY ROW SAYS WHAT THAT JOB IS STILL WAITING ON.
 *
 * Extracted so the negative control can hand it the SKIP world and watch it
 * scream. A checker that only ever runs against the state it was written for
 * has never been shown to be reading anything.
 */
async function assertConnectedWorldTags(app: Page): Promise<void> {
  for (const [job, expected] of CONNECTED_TAGS) {
    if (expected === null) await expectNoTag(app, job);
    else expect(await tagOf(app, job), `${job}: the tag must say what this job still needs, with Flux connected`).toBe(expected);
  }
}

/**
 * THIS SCREEN IS NOT ASKING FOR A CONNECTION.
 *
 * The heading and the reason on each row are unique to `FirstRunConnectView`,
 * so this is indifferent to the jobs card still sitting above it in the
 * transcript with "needs your calendar" written on one of its rows.
 */
async function assertNoConnectAsk(app: Page, where: string): Promise<void> {
  await expect(
    app.getByText(CONNECT_HEADING_TAIL),
    `${where}: a job with nothing missing must not open the connect screen`,
  ).toHaveCount(0);
  for (const reason of [FLUX_REASON, GMAIL_REASON, CALENDAR_REASON]) {
    await expect(connectRow(app, reason), `${where}: a job with nothing missing must not list a connection`).toHaveCount(0);
  }
}

/** Choose exactly one current checkbox, then start it with the real commit button. */
async function choose(app: Page, job: string): Promise<void> {
  for (const [title] of CONNECTED_TAGS) {
    await jobRow(app, title).getByRole("checkbox").setChecked(title === job);
  }
  await app.getByRole("button", { name: "Set up these 1", exact: true }).click();
  await expect.poll(async () => stepOf(await setupView(), "chat").done, { message: `${job}: choosing it must reach the server` }).toBe(true);
}

/** Hand a check the thing it exists to catch, and prove it screams. */
async function screams(what: () => Promise<unknown>, why: string): Promise<void> {
  let threw = false;
  try {
    await what();
  } catch {
    threw = true;
  }
  expect(threw, why).toBe(true);
}

// The isolated launcher owns the server and removes its temporary data on teardown.
test.use({
  app: async ({ page }, use) => {
    // Both setup and the window's connection check must see the same external catalogue.
    const fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.hostname !== "api.fluxrouter.ai") return originalFetch(input, init);
        const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
        if (headers.get("authorization") !== "Bearer " + ${JSON.stringify(FAKE_FLUX_KEY)}) return new Response(null, { status: 401 });
        if (url.pathname === "/key/info") return Response.json({ info: { blocked: false } });
        if (url.pathname === "/v1/models") return Response.json({ data: [{ id: "flux-auto" }] });
        return new Response(null, { status: 404 });
      };` });
    let vite: ViteDevServer | undefined;
    try {
      harnessUrl = fixture.info.url;
      const secret = await fetch(`${harnessUrl}/api/desktop-secret`, { headers: { "x-murage-surface": "desktop" } }).then(r => r.json());
      harnessHeaders = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret.secret };
      vite = await createServer({ configFile: false, root: ROOT, envFile: false,
        cacheDir: join(evidenceRoot("first-run-flux"), "vite-cache"),
        resolve: { alias: { "@": join(ROOT, "src") } }, plugins: [react(), tailwindcss()],
        server: { host: "127.0.0.1", port: 0, watch: null, hmr: false, proxy: { "/api": { target: harnessUrl } } },
      });
      await vite.listen();
      const address = vite.httpServer!.address();
      if (!address || typeof address === "string") throw new Error("fixture UI did not bind");
      await page.exposeFunction("fixtureMutateFluxConnection", (body: unknown) => harness("POST", "/api/flux-connection/mutate", body));
      await page.addInitScript(() => {
        // The catalogue is reachable even in an offline test container.
        Object.defineProperty(navigator, "onLine", { get: () => true });
        localStorage.setItem("murage-email-gate", "skipped");
        localStorage.setItem("help.seen.chat.level-chip", "1");
        (window as any).muragebox = {
          mutateFluxConnection: (body: unknown) => (window as any).fixtureMutateFluxConnection(body),
          openExternal: async () => undefined,
        };
      });
      // Resume a pre-shortStart checklist so every legacy connection and hiring assertion remains live.
      expect((await setupView()).shortStart).toBeFalsy();
      await page.goto(`http://127.0.0.1:${address.port}`);
      // Every child is fresh: await the real welcome, including a late first setup read.
      await dismissFirstRunWelcome(page);
      await use(page);
    } finally {
      try { await vite?.close(); } finally { await fixture.close(); }
    }
  },
});

test.describe("the first run with Flux Router connected", () => {
  test("the Chief names this chat after connecting Flux, and every row is tagged for what that job still needs", async ({ app }) => {
    await app.route("**/api/flux-connection/test", async route => {
      if (route.request().method() !== "POST") return route.fallback();
      await route.fulfill({ json: await harness("POST", "/api/flux-connection/test") });
    });
    await chiefHasSpoken(app);
    await reachTheJobs(app, "connected");
    const view = await expectConnectedWorld();
    // The machine these expectations ran against, in the log, because the
    // brief's tag is only the right answer on a machine with no Google account
    // attached and `nothingCanAnswer` is what decides three of the five rows
    // on the other road.
    console.info(
      `WORLD: fluxReady=${view.fluxReady} nothingToThinkWith=${view.nothingToThinkWith}`
      + ` nothingCanAnswer=${view.nothingCanAnswer} connectedJobApps=${JSON.stringify(view.connectedJobApps)}`
      + ` steps=${view.steps.map((s: any) => `${s.id}:${s.done ? "done" : s.skipped ? "skipped" : "open"}`).join(" ")}`,
    );
    await app.reload();

    await expect(app.getByRole("button", { name: CHAT_MODEL_LABEL, exact: true }), "a saved key must not replace the chat selection").toBeVisible();
    await expect(app.getByText(CHAT_STATUS, { exact: true }), "the jobs card must name the same chat selection").toBeVisible();
    await assertConnectedWorldTags(app);
    await screenIsUsable(app, "Flux connected · the Chief's question");
  });

  // ── the two jobs that reach for a Google account ─────────────────────

  test(`"${BRIEF}" names both accounts it needs, and lets a customer back out`, async ({ app }) => {
    await chiefHasSpoken(app);
    await reachTheJobs(app, "connected");
    await expectConnectedWorld();
    await app.reload();

    expect(await tagOf(app, BRIEF), "the brief still wants mail and calendar once Flux is connected").toBe(BRIEF_TAG);
    await choose(app, BRIEF);

    // TWO, AND THE HEADING COUNTS THEM. Flux is NOT among them: a key is
    // saved, so the row that would have asked for one is gone, which is the
    // whole difference this file exists to cover.
    await expect(app.getByText("2 things, and then I can do it."), "the heading must count what is really left").toBeVisible();
    await expect(
      connectRow(app, GMAIL_REASON).getByText("Gmail", { exact: true }),
      "the row must name Gmail, and say why it wants the mailbox",
    ).toBeVisible();
    await expect(
      connectRow(app, CALENDAR_REASON).getByText("Google Calendar", { exact: true }),
      "and name Google Calendar, and say why it wants the calendar",
    ).toBeVisible();
    await expect(
      connectRow(app, FLUX_REASON),
      "Flux is connected, so it must not be asked for again",
    ).toHaveCount(0);
    await screenIsUsable(app, `${BRIEF}: the connect screen`);

    // ACT ON IT, OR BACK OUT. Both have to be here: the sign-in itself opens
    // a browser window this surface may not be able to open, and a screen
    // whose only offer is one it cannot make is the dead end this file's
    // first rule is about.
    await expect(app.getByRole("button", { name: CONNECT_SKIP }), "there must be a way to type it in instead").toBeEnabled();
    await app.getByRole("button", { name: ELSEWHERE }).click();
    await expect
      .poll(async () => stepOf(await setupView(), "chat").done, { message: "Something else must reopen the question" })
      .toBe(false);
    await expect(jobRow(app, BRIEF).getByRole("checkbox"), "and the rows must come back alive").toBeEnabled();
    await screenIsUsable(app, `${BRIEF}: back at the Chief's question`);
  });

  test(`"${DAY}" asks for the calendar alone, and not for the mailbox`, async ({ app }) => {
    await chiefHasSpoken(app);
    await reachTheJobs(app, "connected");
    await expectConnectedWorld();
    await app.reload();

    // THE MISSING THING IS NAMED ON THE ROW. That is the difference between a
    // row a person can decide about and a row they have to press to find out.
    expect(await tagOf(app, DAY), "the one missing thing is named on the row").toBe(DAY_TAG);
    await choose(app, DAY);

    await expect(app.getByText("One thing, and then I can do it."), "one thing, said as one thing").toBeVisible();
    await expect(connectRow(app, CALENDAR_REASON).getByText("Google Calendar", { exact: true })).toBeVisible();
    await expect(
      connectRow(app, GMAIL_REASON),
      "organising a day never reaches for the mailbox, so it must not ask for it",
    ).toHaveCount(0);
    await expect(connectRow(app, FLUX_REASON), "and Flux is already connected").toHaveCount(0);
    await screenIsUsable(app, `${DAY}: the connect screen`);

    await expect(app.getByRole("button", { name: CONNECT_SKIP })).toBeEnabled();
    await app.getByRole("button", { name: ELSEWHERE }).click();
    await expect.poll(async () => stepOf(await setupView(), "chat").done).toBe(false);
    await expect(jobRow(app, DAY).getByRole("checkbox")).toBeEnabled();
    await screenIsUsable(app, `${DAY}: back at the Chief's question`);
  });

  // ── the three whose needs are already met ────────────────────────────

  // The heading is said TWICE on these screens — once as the visible line and
  // once as the box's own `sr-only` label — so it is the LEAD that says which
  // screen this is, and the box is found by the name that labels it. That
  // also settles which textbox: the chat composer is on the page too, and a
  // bare `getByRole("textbox")` is two elements on every one of these screens.
  for (const [job, heading, lead] of [
    [NOTES, "Paste the notes.", "Anything at all. Meeting scrawl, a wall of messages, half a plan."],
    [RESEARCH, "What should I look into?", "One line is enough. I will tell you what I find and what I could not confirm."],
  ] as const) {
    test(`"${job}" opens its own box and asks for nothing it already has`, async ({ app }) => {
      await chiefHasSpoken(app);
      await reachTheJobs(app, "connected");
      await expectConnectedWorld();
      await app.reload();

      await expectNoTag(app, job);
      await choose(app, job);

      await expect(app.getByText(lead), `${job}: it must land on its own box`).toBeVisible();
      await assertNoConnectAsk(app, job);
      await expect(app.getByRole("textbox", { name: heading }), `${job}: the box must be typeable`).toBeEditable();
      await screenIsUsable(app, `${job}: the box`);

      await app.getByRole("button", { name: ELSEWHERE }).click();
      await expect.poll(async () => stepOf(await setupView(), "chat").done).toBe(false);
      await expect(jobRow(app, job).getByRole("checkbox")).toBeEnabled();
      await screenIsUsable(app, `${job}: back at the Chief's question`);
    });
  }

  test(`"${BUSINESS}" goes straight to the work, and the wait ends somewhere a person can act`, async ({ app }) => {
    await chiefHasSpoken(app);
    await reachTheJobs(app, "connected");
    await expectConnectedWorld();
    await app.reload();

    expect(await tagOf(app, BUSINESS), "the one job with no box says the apps come up as it goes").toBe(BUSINESS_TAG);
    await choose(app, BUSINESS);

    // THE ONE SCREEN IN THIS FLOW WITH NOTHING TO PRESS, AND IT IS ALLOWED
    // TO BE — for as long as it takes the crew to install, and no longer.
    // What is asserted is that the wait ENDS: `FirstRunWorkingView` has no
    // control in it at all, so a working stage that never resolved would be
    // the dead end rule 1 is about, dressed as progress.
    await expect(
      app.getByRole("button", { name: AGAIN }),
      "the counted lines must give way to a screen a person can leave",
    ).toBeVisible({ timeout: 45_000 });
    await assertNoConnectAsk(app, BUSINESS);
    await screenIsUsable(app, `${BUSINESS}: the screen the work lands on`);

    await app.getByRole("button", { name: AGAIN }).click();
    await expect.poll(async () => stepOf(await setupView(), "chat").done).toBe(false);
    await expect(jobRow(app, BUSINESS).getByRole("checkbox")).toBeEnabled();
    await screenIsUsable(app, `${BUSINESS}: back at the Chief's question`);
  });
});

// ── NEGATIVE CONTROLS ──────────────────────────────────────────────────
//
// A CHECK THAT CANNOT FAIL IS WORSE THAN NO CHECK. Every checker above is
// handed the exact thing it exists to catch, and has to scream. Three of the
// four failed to scream the first time they were written, which is the only
// reason this block is trusted at all.

test.describe("the checks in this file can fail", () => {
  test("the tag reader can tell the connected world from the skip world", async ({ app }) => {
    await chiefHasSpoken(app);
    await reachTheJobs(app, "none");
    const view = await setupView();
    expect(view.fluxReady, "the control needs Flux genuinely off").toBe(false);
    await app.reload();

    // THE SCREAM. Every literal in CONNECTED_TAGS is wrong on this machine,
    // so a reader that was quietly returning something constant — or reading
    // the wrong span, or the copy rather than the state — passes here and is
    // exposed by it.
    await screams(
      () => assertConnectedWorldTags(app),
      "the connected-world tags were accepted on a machine with no key: the tag reader is not reading state",
    );

    // And the skip world's own answers, on the two rows whose tag differs
    // between the worlds whatever engines this computer happens to have.
    // `brief` and `day` both mark Flux `required`, so they carry it in their
    // missing list here and cannot carry it once a key is saved.
    expect(await tagOf(app, BRIEF), "with no key, the brief is waiting on Flux Router").toBe(NO_KEY_TAG);
    expect(await tagOf(app, DAY), "and so is the day").toBe(NO_KEY_TAG);

    // THE OTHER SCREAM. Every connected-world test asserts that the Flux
    // connect row is NOT there, and a locator that can never match anything
    // makes all of them free. Here it has to match: same locator, same page,
    // a machine with no key.
    await choose(app, BRIEF);
    const flux = connectRow(app, FLUX_REASON);
    await expect(flux, "with no key, the brief's connect screen must ask for Flux Router").toHaveCount(1);
    await expect(flux.getByRole("img", { name: "Flux Router", exact: true }), "and name it").toBeVisible();

    // Preserve the original reconnect outcome through this job's actual key screen.
    await flux.getByRole("button", { name: "Connect", exact: true }).click();
    await app.getByRole("button", { name: "Connect by hand", exact: true }).click();
    await app.getByLabel("Your Flux Router key", { exact: true }).fill(FAKE_FLUX_KEY);
    await app.getByRole("button", { name: "Connect", exact: true }).click();
    await expect.poll(async () => (await setupView()).fluxReady).toBe(true);
    await expectConnectedWorld();
    await expect(connectRow(app, FLUX_REASON)).toHaveCount(0);
  });

  test("the connect-screen check catches a screen that IS asking for a connection", async ({ app }) => {
    await chiefHasSpoken(app);
    await reachTheJobs(app, "connected");
    await expectConnectedWorld();
    await app.reload();

    await choose(app, BRIEF);
    await expect(app.getByText("2 things, and then I can do it.")).toBeVisible();
    await screams(
      () => assertNoConnectAsk(app, BRIEF),
      "the connect screen was reported as not asking for a connection — the sentences it keys on have moved",
    );
  });

  test("the clipping check still sees clipped prose once it contains markup", async ({ app }) => {
    await chiefHasSpoken(app);
    // THE LESSON IN THE BAIT. Clipping is TEXT whose own painted line box
    // crosses the right edge, not a wide container, so the bait starts near
    // that edge and runs past it — and it carries a <strong>, because the
    // version of this check that skipped nodes with children was blind to
    // every sentence in the product.
    await app.evaluate((sentence) => {
      const paragraph = document.createElement("p");
      paragraph.style.cssText = `position:fixed;top:40px;left:${document.documentElement.clientWidth - 60}px;white-space:nowrap;z-index:99999`;
      paragraph.append(
        document.createTextNode(sentence),
        Object.assign(document.createElement("strong"), { textContent: " and it carries markup." }),
      );
      document.body.appendChild(paragraph);
    }, "This sentence begins near the right edge and runs past it, which is what clipping actually is.");
    const found = await clippedText(app);
    expect(found.length, "this file's copy of the clipping check cannot see clipped prose with markup in it").toBeGreaterThan(0);
    expect(
      found.map((entry) => entry.text).join(" | "),
      "the bait is what was caught, not something else that happened to be on the page",
    ).toContain("This sentence begins near the right edge");
  });

  // THE OTHER HALF OF THAT SKIP. The rule added above must be NARROW: it has
  // to drop the screen-reader label and keep the sentence, on the same page,
  // in the same call. A rule that dropped both would turn this whole file
  // green by going blind, which is the failure it was written against.
  test("the visually hidden skip drops a screen-reader label and keeps real prose", async ({ app }) => {
    await chiefHasSpoken(app);
    await app.evaluate((sentence) => {
      const left = document.documentElement.clientWidth - 60;
      // Tailwind's own sr-only declaration, written out so this control does
      // not depend on the utility surviving a build.
      const hidden = document.createElement("span");
      hidden.textContent = "a screen reader label that nobody can see";
      hidden.style.cssText = `position:fixed;top:80px;left:${left}px;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;z-index:99999`;
      const visible = document.createElement("p");
      visible.textContent = sentence;
      visible.style.cssText = `position:fixed;top:120px;left:${left}px;white-space:nowrap;z-index:99999`;
      document.body.append(hidden, visible);
    }, "This sentence begins near the right edge and runs past it, which is what clipping actually is.");
    const found = (await clippedText(app)).map((entry) => entry.text).join(" | ");
    expect(found, "the visible sentence must still be caught").toContain("This sentence begins near the right edge");
    expect(found, "a one-pixel screen-reader label is not text a customer can read past the edge").not.toContain("screen reader label");
  });

  test("the dead-end check catches a screen with nothing left to press", async ({ app }) => {
    await chiefHasSpoken(app);
    await screenIsUsable(app, "the live page, before anything is taken away");
    // The live page keeps rendering (setup polling, the Chief's checklist), so a
    // one-shot takeaway races fresh controls. Keep taking them away on every change.
    await app.evaluate(() => {
      const takeAway = () => {
        for (const element of Array.from(document.querySelectorAll("button, input, textarea, select"))) {
          if (!(element as HTMLButtonElement).disabled) (element as HTMLButtonElement).disabled = true;
        }
        for (const element of Array.from(document.querySelectorAll("a[href]"))) element.removeAttribute("href");
      };
      takeAway();
      new MutationObserver(takeAway).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["disabled", "href"] });
    });
    await screams(
      () => screenIsUsable(app, "a page with every control disabled"),
      "a screen with no operable control passed the dead-end rule",
    );
  });
});
