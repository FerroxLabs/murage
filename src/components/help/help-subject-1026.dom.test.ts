// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// H133: the Help box, its asked question and its late receipt belong to the signed-in subject, not to the email.
// Paired devices receive an empty email (server/sse-visibility.ts scopedConfig), so two accounts on one device
// share email "" and differ only by subject. Real StoreProvider + real HelpAsk; reload = fresh modules.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../../testing/dom-harness";
import type { Action, Bot } from "../../state/store";

const ASKED = "Private question from account A";
const DRAFTED = "Unsent words from account A";
const flush = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
let chief: Bot;
let subjectA: string;
let subjectB: string;
let subject: string | undefined;
let email: string;
let posts: string[];
let answer: ((result: Response) => void) | undefined;
let answerAgain: ((result: Response) => void) | undefined;
let firstAnswer: ((sendId: string) => Response) | undefined;
let againBody: { replacementSendId?: string; actionId?: string } | undefined;
let dispatch: (action: Action) => void;
let state: { pendingQueued: Record<string, Array<{ text: string }>> };
let view: ReturnType<typeof mount> | undefined;
let tree: (open: boolean, settings?: boolean) => ReturnType<typeof h>;
let restore: () => void;
let latest: { onopen?: () => void; onmessage?: (event: { data: string; lastEventId: string }) => void } | undefined;
let serial = 0;
let offline = false;
let actions: Array<{ replacementSendId?: string; actionId?: string }>;
let actionsOffline = false;
// H211 (b2): the Forget stamp the fixture server answers on GET /api/forget-stamp (one fixed value; null = no answer)
const FORGET_STAMP = "fixture-forget-stamp-1";
let forgetStamp: string | null;
/** The query of every /messages POST (an automatic repeat carries autoRetry=<stamp>). */
let queries: string[];

class Stream {
  onopen?: () => void;
  onmessage?: (event: { data: string; lastEventId: string }) => void;
  constructor() { latest = this; }
  close() {}
}

beforeAll(() => {
  restore = installDOMHarness();
  window.matchMedia ??= ((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} })) as typeof window.matchMedia;
});
afterAll(() => restore());

beforeEach(() => {
  localStorage.clear();
  serial += 1;
  chief = { id: `chief-${serial}`, name: "Dana", chiefOfStaff: true, chiefScope: "workspace", threadId: `pinned-${serial}`, messages: [], busy: false } as unknown as Bot;
  subjectA = crypto.randomUUID();
  subjectB = crypto.randomUUID();
  subject = subjectA;
  email = "";
  posts = [];
  answer = undefined;
  answerAgain = undefined;
  againBody = undefined;
  firstAnswer = undefined;
  offline = false;
  actions = [];
  actionsOffline = false;
  forgetStamp = FORGET_STAMP;
  queries = [];
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T12:00:00Z"));
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    // an automatic repeat carries ?autoRetry=<stamp> (store.tsx api()); match the route on the path alone
    const route = path.split("?")[0]!;
    if (route.endsWith("/api/forget-stamp")) return Response.json({ stamp: forgetStamp });
    if (path.endsWith("/api/config")) return Response.json({ surface: "remote", composio: {}, turnStateContract: 1, sendActionContract: 1, profile: { name: "Fixture", email, subject } });
    if (path.includes("/api/bots?view=sidebar")) return Response.json({ bots: [chief], groups: [] });
    if (route.endsWith("/messages") && init?.method === "POST") {
      queries.push(path.split("?")[1] ?? "");
      posts.push(String(JSON.parse(String(init.body)).text));
      if (offline) throw new TypeError("Failed to fetch");
      if (firstAnswer) return firstAnswer(String(JSON.parse(String(init.body)).sendId));
      return new Promise<Response>(resolve => { answer = resolve; });
    }
    if (route.endsWith("/send-actions") && init?.method === "POST") {
      againBody = JSON.parse(String(init.body));
      actions.push(againBody!);
      if (actionsOffline) throw new TypeError("Failed to fetch");
      return new Promise<Response>(resolve => { answerAgain = resolve; });
    }
    if (path.includes("/turn-state")) return new Promise<Response>(() => {});
    return Response.json({});
  });
});
afterEach(() => {
  view?.unmount();
  view = undefined;
  cleanup();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A page load: fresh store and Help modules (so the Help lifetime is new too), signed in as `as`. */
async function boot(as: string | undefined) {
  view?.unmount();
  vi.clearAllTimers();
  subject = as;
  vi.resetModules();
  const [{ StoreProvider, useStore }, { default: HelpAsk }, { RemoteSignOutCard }, { nativeHello }] = await Promise.all([
    import("../../state/store"), import("./HelpAsk"), import("../RemoteSignOut"), import("../../lib/native-shell")]);
  vi.stubGlobal("murageNative", { hello: async () => ({ version: 1, methods: ["signOut"] }), signOut: async () => undefined });
  await nativeHello();
  function Probe({ open, settings }: { open: boolean; settings?: boolean }) {
    ({ state, dispatch } = useStore() as unknown as { state: typeof state; dispatch: typeof dispatch });
    if (settings) return h(RemoteSignOutCard);
    return open ? h(HelpAsk, { screenTitle: "Settings", onOpenChat: () => {} }) : null;
  }
  tree = (open, settings) => h(StoreProvider, null, h(Probe, { open, settings }));
  view = mount(tree(true));
  await flush();
  await act(async () => {
    latest?.onopen?.();
    latest?.onmessage?.({ data: JSON.stringify({ kind: "hello", resumed: false, cursor: "seq:1" }), lastEventId: "seq:1" });
  });
  await flush(50);
}
/** The paired device's account changes in place: same device, same Chief bot and thread, email still empty. */
async function switchTo(as: string) {
  subject = as;
  await act(async () => dispatch({ type: "configStatus", config: { surface: "remote", turnStateContract: 1, sendActionContract: 1, profile: { name: "Fixture", email, subject: as } } } as unknown as Action));
  await flush();
}
/** Help closes and opens again on the same page (the store and the Help chunk stay loaded). */
async function reopen() {
  view!.rerender(tree(false));
  await flush();
  view!.rerender(tree(true));
  await flush();
}
function type(text: string) {
  const input = document.querySelector("textarea")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function ask(text: string) {
  type(text);
  await act(async () => { document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  await flush();
}
const box = () => document.querySelector("textarea")?.value ?? null;
/** The kept question is on screen (its status line and words), not merely typed into the box. */
const asked = (text: string) => !!document.querySelector("[data-help-status]") && (document.body.textContent ?? "").includes(text);
/** The words show anywhere: as a kept question, as page text, or in the box. */
const shows = (text: string) => (document.body.textContent ?? "").includes(text) || (box() ?? "").includes(text);
const late = () => act(async () => { answer?.(Response.json({ ok: true, threadId: chief.threadId, queued: true, queueId: "late-help-queue" })); });

it("H133-HELP-SUBJECT: a paired account never sees the previous account's asked Help question or its late receipt, after reload too", async () => {
  await boot(subjectA);
  await ask(ASKED);
  const askedByA = asked(ASKED);
  await switchTo(subjectB);
  const afterSwitch = shows(ASKED);
  await late();
  await flush();
  await reopen();
  const afterLateReceipt = shows(ASKED);
  const queued = (state.pendingQueued[chief.threadId] ?? []).map(row => row.text).filter(text => text.includes(ASKED));
  await boot(subjectB);
  const afterReload = shows(ASKED);
  expect({ posts, askedByA, afterSwitch, afterLateReceipt, queued, afterReload })
    .toEqual({ posts: [expect.stringContaining(ASKED)], askedByA: true, afterSwitch: false, afterLateReceipt: false, queued: [], afterReload: false });
});

it("H133-HELP-SUBJECT owner control: the account that asked still sees its own question after the late receipt and after reload", async () => {
  await boot(subjectA);
  await ask(ASKED);
  await late();
  await flush();
  const afterReceipt = asked(ASKED);
  await boot(subjectA);
  expect({ afterReceipt, afterReload: asked(ASKED) }).toEqual({ afterReceipt: true, afterReload: true });
});

it("H133-HELP-SUBJECT: an unsent Help draft stays with its paired account through a switch and reload, and comes back to its owner", async () => {
  await boot(subjectA);
  type(DRAFTED);
  const typed = box();
  await switchTo(subjectB);
  const afterSwitch = box();
  await boot(subjectB);
  const afterReload = box();
  await boot(subjectA);
  expect({ typed, afterSwitch, afterReload, ownerReload: box() }).toEqual({ typed: DRAFTED, afterSwitch: "", afterReload: "", ownerReload: DRAFTED });
});

it("H133-HELP-SUBJECT: an asked question survives the switch for its owner (reload back as A shows it again)", async () => {
  await boot(subjectA);
  await ask(ASKED);
  await switchTo(subjectB);
  await late();
  await flush();
  await boot(subjectA);
  expect(asked(ASKED)).toBe(true);
});

it("H133-HELP-SUBJECT: with no subject and an empty email, an unowned Help draft or question under the empty key is withheld", async () => {
  localStorage.setItem("murage.help.draft:", DRAFTED);
  localStorage.setItem("murage.help.record:", JSON.stringify({ sendId: "unowned", botId: chief.id, threadId: chief.threadId, question: ASKED, text: ASKED, phase: "accepted", gen: 1 }));
  await boot(undefined);
  await reopen();
  expect({ draft: box(), question: shows(ASKED) }).toEqual({ draft: "", question: false });
});

it("H133-HELP-SUBJECT: Help's own Send again answering late, after the paired account changed, never shows A's question to B", async () => {
  const envelope = (sendId: string, state: string) => ({ contract: 1, botId: chief.id, threadId: chief.threadId, sendId, attemptId: `attempt-${sendId}`,
    receiptRevision: 2, bindingEpoch: 1, queueId: null, turnId: null, messageId: null, state, delivery: "not_submitted", terminalOutcome: null,
    reason: null, stopGen: null, restoreGen: null, retryAfterMs: null, actions: { remove: false, stop: false, resend: true, openChat: true } });
  firstAnswer = sendId => Response.json({ ok: true, threadId: chief.threadId, receipt: envelope(sendId, "failed") });
  await boot(subjectA);
  await ask(ASKED);
  const again = [...document.querySelectorAll("button")].find(b => b.textContent === "Send again");
  await act(async () => { again?.click(); });
  await flush();
  const pressed = Boolean(again) && Boolean(answerAgain);
  await switchTo(subjectB);
  await act(async () => { const replacement = String(againBody?.replacementSendId);
    answerAgain?.(Response.json({ actionId: againBody?.actionId, replacementSendId: replacement, replacementAttemptId: "attempt-2", receipt: envelope(replacement, "queued") })); });
  await flush();
  await reopen();
  expect({ pressed, shown: shows(ASKED) }).toEqual({ pressed: true, shown: false });
});

it("H133-HELP-SUBJECT: signing out in Settings with Help closed deletes that account's Help draft and question; re-pairing shows neither", async () => {
  await boot(subjectA);
  await ask(ASKED);
  const kept = [localStorage.getItem(`murage.help.draft:${subjectA}`), Boolean(localStorage.getItem(`murage.help.record:${subjectA}`))];
  view!.rerender(tree(false, true));
  await flush();
  const press = async (label: string) => {
    await act(async () => { [...document.querySelectorAll("button")].find(b => b.textContent === label)?.click(); });
    await flush();
  };
  await press("Sign out this device");
  await press("Sign out");
  await boot(subjectA);
  expect({ kept, box: box(), question: shows(ASKED) }).toEqual({ kept: [ASKED, true], box: "", question: false });
});

it("H133-HELP-SUBJECT: a Help answer arriving after a Settings sign-out (Help closed) never writes the question back", async () => {
  await boot(subjectA);
  await ask(ASKED);
  view!.rerender(tree(false, true));
  await flush();
  const press = async (label: string) => {
    await act(async () => { [...document.querySelectorAll("button")].find(b => b.textContent === label)?.click(); });
    await flush();
  };
  await press("Sign out this device");
  await press("Sign out");
  const pending = Boolean(answer);
  await late();
  await flush();
  const stored = localStorage.getItem(`murage.help.record:${subjectA}`);
  await boot(subjectA);
  expect({ pending, stored, question: shows(ASKED) }).toEqual({ pending: true, stored: null, question: false });
});

const OTHER = "Unsent question from account B";
/** The persisted outbox rows (send-delivery's storage) holding these words. */
const outboxed = (text: string) => JSON.parse(localStorage.getItem("murage-send-outbox-1026") ?? "[]")
  .filter((entry: { text?: string }) => String(entry.text).includes(text)).length;
const sent = (text: string) => posts.filter(post => post.includes(text)).length;
async function signOutInSettings() {
  view!.rerender(tree(false, true));
  await flush();
  for (const label of ["Sign out this device", "Sign out"]) {
    await act(async () => { [...document.querySelectorAll("button")].find(b => b.textContent === label)?.click(); });
    await flush();
  }
}

it("H133-ASK-SIGNOUT: an unsent Help Ask is deleted by a Settings sign-out and never replays after same-subject re-pair and reload", async () => {
  offline = true;
  await boot(subjectA);
  await ask(ASKED);
  const held = { tried: sent(ASKED), stored: outboxed(ASKED) };
  await signOutInSettings();
  offline = false;
  await flush(120_000);
  const afterSignOut = { stored: outboxed(ASKED), sent: sent(ASKED) };
  await boot(subjectA);
  await flush(120_000);
  expect({ held, afterSignOut, afterRepair: { stored: outboxed(ASKED), sent: sent(ASKED), shown: shows(ASKED) } })
    .toEqual({ held: { tried: 1, stored: 1 }, afterSignOut: { stored: 0, sent: 1 }, afterRepair: { stored: 0, sent: 1, shown: false } });
});

it("H133-ASK-SIGNOUT other owner: B's unsent Help Ask on the same device survives A's sign-out and is still delivered to B", async () => {
  offline = true;
  await boot(subjectB);
  await ask(OTHER);
  await boot(subjectA);
  await ask(ASKED);
  await signOutInSettings();
  const afterSignOut = { mine: outboxed(ASKED), other: outboxed(OTHER) };
  offline = false;
  await boot(subjectB);
  await flush(120_000);
  expect({ afterSignOut, mineSent: sent(ASKED), otherSent: sent(OTHER) > 1 })
    .toEqual({ afterSignOut: { mine: 0, other: 1 }, mineSent: 1, otherSent: true });
});

it("H133-ASK-SIGNOUT ordinary control: without a sign-out the unsent Help Ask stays and is delivered after reload", async () => {
  offline = true;
  await boot(subjectA);
  await ask(ASKED);
  offline = false;
  await boot(subjectA);
  await flush(120_000);
  expect({ stored: outboxed(ASKED) <= 1, sent: sent(ASKED) > 1 }).toEqual({ stored: true, sent: true });
});

// H211 (b2) C3 controls (MAIN r82): the reload's automatic delivery of an unsent Help Ask goes only on the stamp held at its press
it.each([
  { name: "matching stamp: delivered by itself, carrying it", atPress: FORGET_STAMP, answer: FORGET_STAMP, repeated: true },
  { name: "missing stamp (none learned before the press): not delivered by itself", atPress: null, answer: FORGET_STAMP, repeated: false },
  { name: "missing stamp (the read has no answer): not delivered by itself", atPress: FORGET_STAMP, answer: null, repeated: false },
  { name: "changed stamp (a Forget happened): not delivered by itself", atPress: FORGET_STAMP, answer: "fixture-forget-stamp-2", repeated: false },
])("H211 Help Ask after reload, $name", async ({ atPress, answer, repeated }) => {
  offline = true;
  forgetStamp = atPress;
  await boot(subjectA);
  await ask(ASKED);
  const pressed = sent(ASKED);
  offline = false;
  forgetStamp = answer;
  await boot(subjectA);
  await flush(120_000);
  const repeats = queries.slice(pressed);
  expect({ pressed, repeated: sent(ASKED) > pressed, carried: repeats.length > 0 && repeats.every(query => query === `autoRetry=${FORGET_STAMP}`) })
    .toEqual({ pressed: 1, repeated, carried: repeated });
});

const LEGACY = "Older unsent resend from an earlier version";
/** Pending Send again rows (sendAction) in the persisted outbox, by their words. */
const againRows = (text: string, key = "murage-send-outbox-1026") => JSON.parse(localStorage.getItem(key) ?? "[]")
  .filter((entry: { text?: string; sendAction?: unknown }) => entry.sendAction && String(entry.text).includes(text));
const actionPosts = (replacementSendId?: string) => actions.filter(body => body.replacementSendId === replacementSendId).length;
const failedEnvelope = (sendId: string) => ({ contract: 1, botId: chief.id, threadId: chief.threadId, sendId, attemptId: `attempt-${sendId}`,
  receiptRevision: 2, bindingEpoch: 1, queueId: null, turnId: null, messageId: null, state: "failed", delivery: "not_submitted", terminalOutcome: null,
  reason: null, stopGen: null, restoreGen: null, retryAfterMs: null, actions: { remove: false, stop: false, resend: true, openChat: true } });
/** Real Help Ask answered "failed", then Help's own Send again pressed while send-actions cannot be reached: a pending resend. */
async function pendingAgain(text: string) {
  firstAnswer = sendId => Response.json({ ok: true, threadId: chief.threadId, receipt: failedEnvelope(sendId) });
  actionsOffline = true;
  await ask(text);
  const again = [...document.querySelectorAll("button")].find(b => b.textContent === "Send again");
  await act(async () => { again?.click(); });
  await flush();
  const [row] = againRows(text);
  return { pressed: Boolean(again), stored: againRows(text).length, id: row?.sendAction?.replacementSendId as string | undefined };
}
/** A pending Send again row in the given outbox key (the older key is an earlier version's), pressed after the fixture's stamp was learned. */
const legacyAgain = (id: string, account?: string) => ({ sendId: id, kind: "bot", botId: chief.id, threadId: chief.threadId, text: LEGACY,
  sendAction: { threadId: chief.threadId, sendId: `${id}-first`, actionId: `${id}-action`, kind: "resend", replacementSendId: id },
  ...(account ? { account } : {}), at: Date.now(), attempts: 0,
  // H211 (b2) C2: pressed on a page that had learned the fixture's Forget stamp
  forgetStamp: FORGET_STAMP });

it("H133-AGAIN-SIGNOUT: a pending Help Send again is deleted by a Settings sign-out and never replays after same-subject re-pair and reload", async () => {
  await boot(subjectA);
  const held = await pendingAgain(ASKED);
  const tried = actionPosts(held.id);
  await signOutInSettings();
  actionsOffline = false;
  await flush(120_000);
  const afterSignOut = { stored: againRows(ASKED).length, sent: actionPosts(held.id) - tried };
  await boot(subjectA);
  await flush(120_000);
  expect({ held: { pressed: held.pressed, stored: held.stored, tried: tried > 0 }, afterSignOut,
    afterRepair: { stored: againRows(ASKED).length, sent: actionPosts(held.id) - tried, shown: shows(ASKED) } })
    .toEqual({ held: { pressed: true, stored: 1, tried: true }, afterSignOut: { stored: 0, sent: 0 }, afterRepair: { stored: 0, sent: 0, shown: false } });
});

it("H133-AGAIN-SIGNOUT other owner: B's pending Help Send again survives A's sign-out and is still sent for B", async () => {
  await boot(subjectB);
  const other = await pendingAgain(OTHER);
  await boot(subjectA);
  const mine = await pendingAgain(ASKED);
  await signOutInSettings();
  const afterSignOut = { mine: againRows(ASKED).length, other: againRows(OTHER).length };
  const [mineTried, otherTried] = [actionPosts(mine.id), actionPosts(other.id)];
  actionsOffline = false;
  await boot(subjectB);
  await flush(120_000);
  expect({ held: [mine.stored, other.stored], afterSignOut, mineSent: actionPosts(mine.id) - mineTried, otherSent: actionPosts(other.id) > otherTried })
    .toEqual({ held: [1, 1], afterSignOut: { mine: 0, other: 1 }, mineSent: 0, otherSent: true });
});

it("H133-AGAIN-SIGNOUT earlier version: A's signed pending Send again in the older outbox is deleted and never sent; unsigned rows stay", async () => {
  email = "owner-a@fixture.invalid";
  localStorage.setItem("murage-send-outbox", JSON.stringify([legacyAgain("old-signed", email), legacyAgain("old-unsigned")]));
  localStorage.setItem("murage-send-outbox-1026", JSON.stringify([legacyAgain("new-unsigned")]));
  actionsOffline = true;
  await boot(subjectA);
  await flush(5_000);
  const tried = actionPosts("old-signed");
  await signOutInSettings();
  actionsOffline = false;
  await boot(subjectA);
  await flush(120_000);
  expect({ tried: tried > 0, signed: againRows(LEGACY, "murage-send-outbox").map((row: { sendId: string }) => row.sendId), sent: actionPosts("old-signed") - tried,
    unsigned: [...againRows(LEGACY, "murage-send-outbox"), ...againRows(LEGACY)].filter((row: { account?: string }) => !row.account).length })
    .toEqual({ tried: true, signed: ["old-unsigned"], sent: 0, unsigned: 2 });
});

it("H133-AGAIN-SIGNOUT ordinary control: without a sign-out the pending Help Send again stays and is sent after reload", async () => {
  await boot(subjectA);
  const held = await pendingAgain(ASKED);
  const tried = actionPosts(held.id);
  actionsOffline = false;
  await boot(subjectA);
  await flush(120_000);
  expect({ stored: held.stored, sent: actionPosts(held.id) > tried }).toEqual({ stored: 1, sent: true });
});
