// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The offer to trust an email address, drawn in a direct chat and in a room. The card is made by the server's own producer
// (server/email/cards.ts through the decision queue), stored, and read back through the transcript's one exit (wireThread).
import { mkdirSync } from "node:fs";
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { serviceQueueFixture } from "../../server/testing/service-queue-fixture";
import { createMemoryEmailSecrets } from "../../server/testing/email-store-fixture";
import { FakeFlux } from "../../server/testing/fake-flux-email";
import { removeTempDirSync } from "../../server/testing/cleanup";
import { settleTestHandles } from "../../server/test-handle-registry";
import { cancelRequests } from "../../server/decision/index";
import { closeDatabase, database } from "../../server/database";
import { DATA_DIR } from "../../server/config";
import { Store } from "../../server/store";
import { wireThread } from "../../server/transcript-page";
import { FluxEmailClient } from "../../server/email/flux-email-client";
import { emailCredentialProvider } from "../../server/email/email-secrets";
import { EmailStore } from "../../server/email/email-store";
import { EmailSendService } from "../../server/email/send-service";
import { EmailCards, trustRequestId } from "../../server/email/cards";
import { EMAIL_TRUST_COPY } from "../../shared/email-copy";
import { normalizeAudienceWire, type Message } from "@/state/store";
import { MessagesList } from "./ChatView";
import { Transcript } from "./GroupView";
import { EmailSendCard } from "./EmailSendCard";
import { InboxRequestAnswer, quickAnswerOf } from "./InboxRequest";
import { pendingApprovals } from "./PendingApproval";

const fixture = vi.hoisted(() => ({ state: {} as any, dispatch: vi.fn(), api: vi.fn(async (_path: string, _init?: RequestInit) => ({})) }));
vi.mock("@/state/store", async original => ({ ...(await original<typeof import("@/state/store")>()),
  useStore: () => fixture, useStoreActions: () => ({ dispatch: fixture.dispatch }),
  useStoreSelector: () => fixture.state, useStoreSnapshot: () => () => fixture.state,
  api: fixture.api,
}));
vi.mock("@/lib/use-surface", async original => ({ ...(await original<any>()), useDesktopSurface: () => true }));
vi.mock("@/lib/bot-email", () => ({ useEmailStatus: () => ({ kind: "off" }) }));
vi.mock("@/lib/learning-counts", async original => ({ ...(await original<any>()), useLearningBadge: () => 0 }));
vi.mock("./SettingsPanel", () => ({ SettingsPanel: () => null }));

const NOW = 1_800_000_000_000, ADDRESS = "jane@acme.test", THREAD = "t1";
const bot: any = { id: "b1", name: "Juniper", threadId: THREAD, modelSelection: { instanceId: "fixture", model: "fixture" } };
let restore: () => void;
let transcript: Store;
let cards: EmailCards;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => { restore(); closeDatabase(); });
beforeEach(async () => {
  fixture.api.mockClear();
  fixture.state = { config: { features: {} }, showToolCalls: false, instances: [], bots: [], focusMessage: null };
  closeDatabase(); await settleTestHandles(DATA_DIR); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true });
  const client = new FluxEmailClient({ fetch: new FakeFlux().fetch, apiBase: "https://api.flux.test", appBase: "https://app.flux.test", credentials: emailCredentialProvider(createMemoryEmailSecrets(), () => null), timeoutMs: 100 });
  const store = new EmailStore(database());
  transcript = new Store(() => ({ instanceId: "fixture", model: "fixture" }));
  const producer = serviceQueueFixture(transcript, { cancelAtEnd: true });
  const send = new EmailSendService({ authorityFor: producer.authorityFor, store, client, installId: "inst", now: () => NOW });
  producer.queue(send.approvalQueue());
  cards = new EmailCards({ store, send, now: () => NOW, addTrusted: async () => ({ ok: true }), host: {
    botName: () => bot.name, threadExists: () => true,
    card: (threadId, requestId) => { const row = transcript.cardForRequest(threadId, requestId); return row ? { messageId: row.id, emailTrustOffer: row.card?.emailTrustOffer } : null; },
    appendCard: () => { throw new Error("the decision queue presents the card"); },
    patchCard: (threadId, messageId, display) => { transcript.patchMessagePoint(threadId, messageId, { emailDisplay: display }); },
    outcome: () => undefined, activity: () => undefined, notify: () => undefined,
  } });
  for (let day = 3; day > 0; day--) store.noteOwnerSent("b1", ADDRESS, NOW - day * 86_400_000);
  store.recordTrustOffer("b1", ADDRESS, THREAD, "fixture", NOW);
  expect(await cards.syncTrustOffers("b1")).toBe(1);
});
afterEach(async () => { cleanup(); await settle(); document.body.replaceChildren(); });

const requestId = trustRequestId("b1", ADDRESS, NOW);
/** The stored row as the page reads it, through the server's exit and the renderer's own wire edge. */
function wired(ownerOnly: boolean): Message {
  const stored = transcript.cardForRequest(THREAD, requestId)!;
  expect(stored.card).toMatchObject({ emailSend: { sendId: requestId }, emailTrustOffer: { address: ADDRESS } });
  const page = wireThread(transcript, THREAD, { messages: [stored] }, { ownerOnly });
  const [row] = normalizeAudienceWire(JSON.parse(JSON.stringify(page))).messages as Message[];
  expect(row.card!.requestHandle).toBe(`p.${stored.id}`);
  return row;
}
async function draw(room: boolean, message: Message) {
  const common: any = { messages: [message], transcript: [message], onReply: vi.fn(), scrollRef: { current: null }, followRef: { current: false }, follow: false };
  mount(room ? h(Transcript, { ...common, group: { id: "room", threadId: THREAD }, members: [bot] }) : h(MessagesList, { ...common, bot, editingId: null, editDrafts: {}, canRetryLast: false }));
  await vi.waitFor(async () => { await settle(); expect(document.querySelector('[data-testid^="email-"]')).not.toBeNull(); });
  expect([...document.querySelectorAll('[data-testid^="email-"]')].map(card => card.getAttribute("data-testid"))).toEqual(["email-trust-card"]);
  return document.querySelector<HTMLElement>('[data-testid="email-trust-card"]');
}
const labels = (card: HTMLElement | null) => [...(card?.querySelectorAll("button") ?? [])].map(button => button.textContent);

const VIEWS = [["direct chat", false], ["room", true]] as const;
for (const [view, room] of VIEWS) for (const ownerOnly of [true, false]) {
  it.each([[EMAIL_TRUST_COPY.add(ADDRESS), "allow"], [EMAIL_TRUST_COPY.notNow, "deny"]])(`${view}, ${ownerOnly ? "owner's own read" : "shared read"}: the offer opens and %s posts its displayed action once`, async (label, action) => {
    const message = wired(ownerOnly);
    const card = await draw(room, message);
    expect(card?.textContent).toContain(EMAIL_TRUST_COPY.title(bot.name, ADDRESS));
    expect(labels(card)).toEqual([EMAIL_TRUST_COPY.add(ADDRESS), EMAIL_TRUST_COPY.notNow]);
    let answered!: () => void;
    fixture.api.mockImplementationOnce(() => new Promise(resolve => { answered = () => resolve({}); }));
    const button = [...card!.querySelectorAll("button")].find(item => item.textContent === label)!;
    await act(async () => button.click());
    await act(async () => button.click());
    const posts = fixture.api.mock.calls.filter(([path]) => path === `/api/threads/${THREAD}/respond`);
    expect(posts.map(([, init]) => JSON.parse(init!.body as string))).toEqual([{ requestHandle: message.card!.requestHandle, action }]);
    await act(async () => answered());
    expect(card!.querySelector('[role="alert"]')).toBeNull();
  });
}

for (const [view, room] of VIEWS) it.each([["add", EMAIL_TRUST_COPY.added(ADDRESS)], ["not_now", EMAIL_TRUST_COPY.declined(ADDRESS)]] as const)(`${view}: an offer already answered with %s opens and says so`, async (action, line) => {
  expect((await cards.resolveTrust(THREAD, requestId, action)).body.ok).toBe(true);
  const card = await draw(room, wired(true));
  expect(card?.textContent).toContain(line);
  expect(labels(card)).toEqual([]);
});

for (const [view, room] of VIEWS) it(`${view}: an offer a Stop closed opens without buttons`, async () => {
  await cancelRequests({ kind: "thread", threadId: THREAD }, "cancelled");
  const message = wired(true);
  expect(message.card).toMatchObject({ orphaned: true, emailTrustOffer: { phase: "open" } });
  const card = await draw(room, message);
  expect(card?.textContent).toContain(EMAIL_TRUST_COPY.title(bot.name, ADDRESS));
  expect(labels(card)).toEqual([]);
});

it("the email card draws the title and no buttons for a card without links or actions", () => {
  const app = mount(h(EmailSendCard, { threadId: THREAD, message: wired(true), onManage: () => undefined }));
  expect(app.container.textContent).toContain(EMAIL_TRUST_COPY.title(bot.name, ADDRESS));
  expect(app.container.querySelectorAll("button")).toHaveLength(0);
});

it("the opened Needs you card draws the offer and answers it by the same displayed action", async () => {
  const message = wired(true);
  const app = mount(h(InboxRequestAnswer, { threadId: THREAD, card: message.card!, botName: bot.name, details: true, onSettled: () => undefined }));
  const deny = [...app.container.querySelectorAll("button")].find(button => button.textContent?.includes("Deny"))!;
  await act(async () => deny.click());
  await settle();
  expect(fixture.api.mock.calls.map(([, init]) => JSON.parse(init!.body as string))).toEqual([{ requestHandle: message.card!.requestHandle, action: "deny" }]);
});

it("the offer is never a one-press row in Needs you nor a composer approval", () => {
  const message = wired(true);
  expect(quickAnswerOf(message.card, { computerOnly: false, reviewFirst: false })).toBeNull();
  expect(pendingApprovals([message])).toEqual([]);
});
