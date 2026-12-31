// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// F33 (MAIN RULINGS, Sean reference 11-27): the REAL Composer mounted in jsdom. A fresh install's one Automatic notice is an inline
// card directly above the message box, not a modal: one short paragraph, a Learn more link and one Got it button. Learn more only
// opens the help; Got it stores the answer and closes only once it is stored. The level chip under the box reads Full access or Ask
// first and one click switches it; going up shows the confirm card only for a first acknowledgement or a bot on this computer. Expected copy is literal (not imported from the notice).
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { initialState, type Bot } from "../state/store";
import { setLocale, t } from "@/lib/i18n";
import { loadLocalePack, localeChoices } from "@/locales";
import { Composer } from "./Composer";

const fixture = vi.hoisted(() => ({
  state: {} as Record<string, unknown>,
  dispatch: vi.fn(),
  api: vi.fn(async (_path: string, _init?: unknown): Promise<unknown> => ({ automaticNotice: { pending: false } })),
  desktop: true as boolean | undefined,
}));
vi.mock("../state/store", async (original) => ({
  ...(await original<typeof import("../state/store")>()),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch, refreshAfterKey: vi.fn() }),
  api: fixture.api,
}));
vi.mock("@/state/store", async (original) => ({
  ...(await original<typeof import("@/state/store")>()),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch, refreshAfterKey: vi.fn() }),
  api: fixture.api,
}));
vi.mock("@/lib/use-surface", async (original) => ({ ...(await original<typeof import("@/lib/use-surface")>()), useDesktopSurface: () => fixture.desktop }));
vi.mock("./DesktopCapabilities", async (original) => ({
  ...(await original<typeof import("./DesktopCapabilities")>()),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { platform: "darwin" } } }),
}));
vi.mock("./PendingApprovalQueue", () => ({ PendingApprovalQueue: () => null }));
vi.mock("./PushToTalk", () => ({ PushToTalk: () => null, browserPushToTalkFacts: () => ({}) }));

const LEAD = "Full access is now the default.";
const BODY = "Murage normally asks before a wipe it recognizes, such as deleting your home folder, a system folder or a whole disk, but it can miss some. Your bot can delete an ordinary folder without asking. Murage also checks payments, messages and posts. Switch to Ask first any time.";
const HELP_FIRST_LINE = "Full access lets a bot read, write and run things in its own folders and on your computer without stopping to ask you.";
const SETUP_CARD = { step: "hello", variant: "welcome", key: "hello:welcome" };
const ANSWERED = { type: "automaticNoticeAnswered" };
const FULL = { autoApprove: true, fullAccess: true, fullAccessAcknowledgedAt: 1 };
const ASK = { autoApprove: false, fullAccess: false };

let seq = 0;
let current: Bot;
let compact: { placeholder: string; sendLabel: string } | undefined;
const bot = (patch: Record<string, unknown>) => ({ id: `ab${seq}`, name: "Fixture", threadId: "th1", busy: false, messages: [], modelSelection: { instanceId: "inst1" }, ...patch }) as unknown as Bot;
const tree = () => h(Composer, { key: current.threadId, bot: current, compact });
let app: ReturnType<typeof mount>;
let restore: () => void;
const rerender = () => act(() => app.rerender(tree()));
const answeredMark = (action: { type: string }) => {
  if (action.type === "automaticNoticeAnswered") fixture.state = { ...fixture.state, config: { automaticNotice: { pending: false } } };
};
const notice = () => document.querySelector<HTMLElement>("[data-composer] [data-automatic-notice]");
const noticeButton = (label: string) => [...(notice()?.querySelectorAll("button") ?? [])].find((b) => b.textContent === label);
const learnMore = () => [...(notice()?.querySelectorAll("a") ?? [])].find((a) => a.textContent === "Learn more");
const posts = () => fixture.api.mock.calls.filter(([path]) => path === "/api/automatic-notice").length;
const levelUpdates = () => fixture.dispatch.mock.calls.map(([a]) => a as { type: string; patch?: Record<string, unknown> }).filter((a) => a.type === "updateTask");
const chip = () => document.querySelector<HTMLButtonElement>('[data-composer] [data-coach="level-chip"]');
const start = (level: Record<string, unknown>, config: unknown = { automaticNotice: { pending: true } }) => {
  current = bot(level);
  fixture.state = { ...initialState, instances: [], bots: [current], config };
  app = mount(tree());
};

beforeAll(() => {
  restore = installDOMHarness();
  window.matchMedia ??= ((query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
});
afterAll(() => restore());
beforeEach(() => {
  seq += 1;
  compact = undefined;
  fixture.desktop = true;
  fixture.api.mockReset();
  fixture.api.mockImplementation(async () => ({ automaticNotice: { pending: false } }));
  fixture.dispatch.mockReset();
  fixture.dispatch.mockImplementation(answeredMark);
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve({ ok: true, json: async () => ({}) })));
  try { localStorage.clear(); } catch { /* none */ }
});
afterEach(async () => {
  cleanup();
  await settle();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it("shows the notice inline directly above the message box, one paragraph, a Learn more link and one Got it button", () => {
  start(FULL);
  const card = notice();
  expect(card, "the notice shows inside the composer, above the message box").not.toBeNull();
  const box = document.querySelector("[data-composer] textarea")!;
  expect(card!.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING, "the notice comes before the message box").toBeTruthy();
  expect(card!.closest('[role="dialog"], [aria-modal="true"]'), "the notice is not a modal").toBeNull();
  expect(card!.querySelectorAll("p")[0]!.textContent).toBe(`${LEAD} ${BODY} Learn more`);
  expect([...card!.querySelectorAll("button")].map((b) => b.textContent), "one button: Got it").toEqual(["Got it"]);
  expect([...card!.querySelectorAll("a")].map((a) => a.textContent), "Learn more is a link").toEqual(["Learn more"]);
});

it("waits, still unanswered, while the newest message is a card of the first start, and shows once the person has written", () => {
  const setupCard = { id: "m1", role: "bot", kind: "text", text: "", card: { setup: SETUP_CARD } };
  start({ ...FULL, messages: [setupCard] });
  expect(notice(), "nothing lies over the card's buttons").toBeNull();
  expect(posts(), "waiting is not an answer").toBe(0);
  current = { ...current, messages: [setupCard, { id: "m2", role: "user", kind: "text", text: "hello" }] } as unknown as Bot;
  fixture.state = { ...fixture.state, bots: [current] };
  rerender();
  expect(notice(), "it was only waiting").not.toBeNull();
});
it("shows while the newest message is a card of the first start that is already settled", () => {
  start({ ...FULL, messages: [{ id: "m1", role: "bot", kind: "text", text: "", card: { setup: { ...SETUP_CARD, settled: true } } }] });
  expect(notice(), "a finished card has no buttons to keep free").not.toBeNull();
});

it("Learn more only opens the help; Got it stores the answer once and closes", async () => {
  start(FULL);
  expect(notice(), "the notice shows inside the composer").not.toBeNull();
  await act(async () => { learnMore()!.click(); });
  expect(posts(), "Learn more does not answer the notice").toBe(0);
  expect(notice()!.querySelector("[data-automatic-help]")?.textContent).toContain(HELP_FIRST_LINE);
  await act(async () => { noticeButton("Got it")!.click(); });
  expect(posts()).toBe(1);
  expect(fixture.api).toHaveBeenCalledWith("/api/automatic-notice", expect.objectContaining({ method: "POST", body: JSON.stringify({ acknowledged: true }) }));
  expect(fixture.dispatch).toHaveBeenCalledWith(ANSWERED);
  rerender();
  expect(notice(), "answered: the notice is gone").toBeNull();
});

it("a Got it whose save fails keeps the notice open and unanswered", async () => {
  start(FULL);
  expect(notice(), "the notice shows inside the composer").not.toBeNull();
  fixture.api.mockRejectedValueOnce(new Error("offline"));
  await act(async () => { noticeButton("Got it")!.click(); });
  expect(posts()).toBe(1);
  expect(fixture.dispatch, "nothing stored, so the store is not told it was answered").not.toHaveBeenCalledWith(ANSWERED);
  rerender();
  expect(notice(), "a failed save keeps the notice open").not.toBeNull();
});

it("never shows once answered, on an upgraded install, before the config loads, away from the desktop, or in Today's small box", () => {
  for (const config of [{ automaticNotice: { pending: false } }, {}, null]) {
    start(FULL, config);
    expect(notice()).toBeNull();
    cleanup();
  }
  for (const desktop of [false, undefined]) {
    fixture.desktop = desktop;
    start(FULL);
    expect(notice()).toBeNull();
    cleanup();
  }
  fixture.desktop = true;
  compact = { placeholder: "Tell", sendLabel: "Send" };
  start(FULL);
  expect(notice()).toBeNull();
});

it("the chip under the box reads Full access, and one click switches the conversation to Ask first", async () => {
  start(FULL, {});
  expect(chip()?.textContent, "the chip names the level Full access").toBe("Full access");
  await act(async () => { chip()!.click(); });
  expect(levelUpdates().map((a) => a.patch), "one click switches to Ask first").toEqual([{ autoApprove: false, fullAccess: false }]);
});

const confirmCard = async () => {
  // the confirm card is a lazy chunk: give it a moment to load
  for (let i = 0; i < 100 && !document.querySelector('[data-level-confirm="full"]'); i += 1) await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  return document.querySelector('[data-level-confirm="full"]');
};

it("the chip reads Ask first, and one click switches a bot that already acknowledged Full access back to Automatic", async () => {
  start({ ...ASK, fullAccessAcknowledgedAt: 1, computer: "cloud" }, {});
  expect(chip()?.textContent, "the chip names the level Ask first").toBe("Ask first");
  await act(async () => { chip()!.click(); });
  expect(levelUpdates().map((a) => a.patch), "one click switches to Automatic, no card").toEqual([{ fullAccess: true }]);
});

it("an acknowledged bot that drives this computer still gets the confirm card on the way up (guard)", async () => {
  start({ ...ASK, fullAccessAcknowledgedAt: 1, computer: "local" }, {});
  await act(async () => { chip()!.click(); });
  expect(await confirmCard(), "the this-computer warning is never skipped").not.toBeNull();
  expect(levelUpdates()).toEqual([]);
});

it("a bot that never acknowledged Full access gets the confirm card from the Ask first chip (guard)", async () => {
  start(ASK, {});
  expect(chip()?.textContent, "the chip names the level Ask first").toBe("Ask first");
  await act(async () => { chip()!.click(); });
  expect(await confirmCard(), "the first Full access acknowledgement is the confirm card").not.toBeNull();
  expect(levelUpdates(), "going up to Automatic is never saved without it").toEqual([]);
});

it("DAYFIX11 the Automatic chip also names Full access when it holds", () => {
  start(FULL, {});
  expect(chip()!.parentElement!.textContent).toContain("Full access");
  expect(chip()!.getAttribute("aria-label")).toContain("Full access");
  expect(levelUpdates()).toEqual([]);
});

it("explains recognized wipes and ordinary folders in Automatic help", async () => {
  start(FULL);
  await act(async () => { learnMore()!.click(); });
  const help = notice()!.querySelector("[data-automatic-help]")!;
  expect([...help.querySelectorAll("li")].map(item => item.textContent)).toEqual([
    "At every level, Murage normally asks before a wipe it recognizes, such as deleting your home folder, a system folder or a whole disk, but it can miss some. Full access and No limits can delete an ordinary folder without asking.",
    "Murage refuses payments it recognizes after reading outside content or when someone else asks. In Full access, it asks about other payments it recognizes.",
    "Full access normally asks before messaging someone new or someone other than you. An email you request can go to a new address without asking.",
    "Full access normally asks before posting where others can see it.",
  ]);
  expect(help.textContent).not.toContain("always ask");
});

it("No limits opens its own menu without changing the level", async () => {
  start({ ...FULL, noLimits: true, noLimitsAcknowledgedAt: 1 });
  expect(chip()!.textContent).toContain("No limits");
  await act(async () => { chip()!.click(); });
  await vi.waitFor(() => expect(document.querySelector('[data-level-option="ask"]')).not.toBeNull());
  expect(levelUpdates()).toEqual([]);
  await act(async () => { learnMore()!.click(); });
  expect(notice()!.textContent).toContain("At Auto or No limits, click the level itself");
});

it.each(localeChoices)("following the $code Ask first instructions never raises access", async ({ code }) => {
  await setLocale(code);
  try {
    start({ ...ASK, fullAccessAcknowledgedAt: 1, computer: "cloud" });
    await act(async () => { notice()!.querySelector("a")!.click(); });
    const instruction = notice()!.querySelectorAll("[data-automatic-help] p")[2]!.textContent!;
    expect(instruction).toContain(t("slik.levelNoLimits"));
    expect(instruction).toContain(t("slik.levelAuto"));
    // Follow the control named in the instruction, even when the level has changed since the notice appeared.
    const arrow = /click the arrow|auf den Pfeil|pulsa la flecha|clique sur la flèche|तीर पर क्लिक|矢印をクリック|clique na seta|点击[^，。]*箭头/iu.test(instruction);
    const target = arrow ? chip()!.parentElement!.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]') : chip();
    await act(async () => { target!.click(); });
    expect(levelUpdates(), instruction).toEqual([]);
    expect(instruction).toMatch(/Ask first|Erst fragen|Preguntar primero|Demander d’abord|पहले पूछें|先に確認|Perguntar antes|先询问/u);
    const ask = '[data-level-option="ask"]';
    await vi.waitFor(() => expect(document.querySelector(ask)).not.toBeNull());
    await act(async () => { document.querySelector<HTMLButtonElement>(ask)!.click(); });
    expect(levelUpdates().map(a => a.patch)).toEqual([ASK]);
  } finally { await act(async () => { await setLocale("en"); }); }
});

it("localizes the Automatic warning and each help item in every shipped language", async () => {
  start(FULL);
  await act(async () => { learnMore()!.click(); });
  const lines = () => [...notice()!.querySelectorAll("p,li")].map(node => node.textContent);
  const english = lines();
  try {
    for (const { code } of localeChoices.slice(1)) {
      await act(async () => { await setLocale(code); });
      rerender();
      const catalog = await loadLocalePack(code);
      const pack = Object.values(catalog);
      for (const example of [...notice()!.querySelectorAll("li")].slice(-2)) {
        expect(example.textContent, code).toMatch(/normalerweise|normalmente|généralement|通常|आम तौर पर/iu);
      }
      expect(notice()!.querySelector("strong")!.textContent, code).toContain(catalog["slik.levelFull"]);
      // Ask first has an arrow. Auto and No limits open the menu directly.
      expect(catalog["automaticNotice.choose"], code).not.toContain(catalog["slik.levelFull"]);
      expect(catalog["channelReply.messagesOffAutomatic"], code).toContain(catalog["slik.levelFull"]);
      expect(pack, code).toContain(notice()!.querySelector("strong")!.textContent);
      for (const line of lines().slice(1)) expect(pack, code).toContain(line);
      expect(lines(), code).toHaveLength(english.length);
      lines().forEach((line, i) => {
        expect(line, code).toBeTruthy();
        expect(line, code).not.toEqual(english[i]);
      });
    }
  } finally { await act(async () => { await setLocale("en"); }); }
});

it.each(["full", "unlimited"] as const)("09 %s menu pick shows the warning list before any write, Keep cancels and Use saves once", async (mode) => {
  start({ ...ASK, computer: "off" }, {});
  const click = async (selector: string) => {
    await vi.waitFor(() => expect(document.querySelector(selector)).not.toBeNull());
    await act(async () => { document.querySelector<HTMLButtonElement>(selector)!.click(); });
  };
  const pick = async () => {
    await click('[aria-label="Every approval level"]');
    await click(`[data-level-option="${mode}"]`);
    await vi.waitFor(() => expect(document.querySelector(`[data-level-confirm="${mode}"]`)).not.toBeNull());
    expect(levelUpdates()).toEqual([]);
  };
  await pick();
  const card = document.querySelector("[data-level-confirm]")!;
  expect(card.querySelectorAll("li").length).toBeGreaterThanOrEqual(mode === "full" ? 1 : 9);
  expect(card.querySelector("h3")!.textContent).not.toContain("No limits");
  expect(card.querySelector("[data-layer-keep]")!.textContent).toBe("Keep Ask first");
  await click("[data-layer-keep]");
  expect(document.querySelector("[data-level-confirm]")).toBeNull();
  expect(levelUpdates()).toEqual([]);
  await pick();
  await vi.waitFor(() => expect(document.querySelector('[data-level-confirm] button[data-kind="primary"]:enabled')).not.toBeNull());
  await click('[data-level-confirm] button[data-kind="primary"]');
  expect(levelUpdates()).toMatchObject([{ botId: current.id, threadId: current.threadId,
    patch: mode === "full" ? { fullAccess: true, acknowledgeFullAccess: true } : { noLimits: true, acknowledgeNoLimits: true } }]);
});

it("09 shows Full access once on the split chip and names the switch", () => {
  start(FULL, {});
  expect(chip()!.textContent).toBe("Full access");
  expect(chip()!.getAttribute("aria-label")).toBe("Full access. Switch to Ask first");
  expect(chip()!.parentElement!.textContent).toBe("Full access");
});
