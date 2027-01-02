// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SE01 + SE02 (1.0.26), through the 1:1 transcript (ChatView MessagesList) with Tool calls OFF, rows shaped as the server
// writes them. SE01: a reply Murage could not start (server/index.ts turnFailureDiagnostic, no "error:" prefix) shows its reason and
// Retry, never nothing. SE02: Murage's own failures (queued start, resume after a teammate, unconfirmed stops, incident) read as one
// plain Murage sentence with Retry only: no Models button, no "pick another model", the raw line only under Technical details.
import { createElement as h } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { MessagesList } from "./ChatView";
import { SIGN_IN_CHANGED_LINE, SIGN_IN_KEY_LINE } from "../../shared/signin-resume-copy";
import { murageStartFailureLine } from "../../shared/murage-start-failure";
import { backupNotStartedLine, backupRefusalLine } from "../../server/limit-backup-gate";
import { PROVIDER_STOP_UNCONFIRMED_LINE } from "../../server/direct-late-close";
const fixture = vi.hoisted(() => ({ state: { config: { features: { showToolCalls: false } }, showToolCalls: false, instances: [{ instanceId: "fixture", driverKind: "claudeAgent", displayName: "Fixture engine" }], bots: [], focusMessage: null } as any, dispatch: vi.fn() }));
vi.mock("@/state/store", async original => ({ ...(await original<typeof import("@/state/store")>()),
  useStore: () => fixture, useStoreActions: () => ({ dispatch: fixture.dispatch }),
  useStoreSelector: () => fixture.state, useStoreSnapshot: () => () => fixture.state,
  api: vi.fn(async () => ({})),
}));
vi.mock("@/lib/use-surface", async original => ({ ...(await original<any>()), useDesktopSurface: () => true }));
vi.mock("@/lib/bot-email", () => ({ useEmailStatus: () => ({ kind: "off" }) }));
vi.mock("@/lib/learning-counts", async original => ({ ...(await original<any>()), useLearningBadge: () => 0 }));
vi.mock("./SettingsPanel", () => ({ SettingsPanel: () => null }));
const bot: any = { id: "bot", name: "Nova", threadId: "thread", modelSelection: { instanceId: "fixture", model: "fixture" } };

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(async () => { cleanup(); await settle(); document.body.replaceChildren(); });

function renderRow(name: string, after?: string) {
  return renderActivity({ actorKind: "murage", tool: { name, ok: false, errorDetails: "fixture-code" } }, after);
}

function renderActivity(row: { actorKind?: string; tool: { name: string; ok: boolean; errorDetails?: string; setup?: boolean; authRequired?: boolean; accountRef?: string } }, after?: string, last: object[] = []) {
  const messages = [{ id: "row", role: "bot", kind: "activity", at: 2, ...row },
    ...(after ? [{ id: "after", role: "bot", kind: "activity", actorKind: "murage", at: 3, tool: { name: after, ok: true } }] : []),
    ...last,
  ];
  const onRegenerate = vi.fn();
  const app = mount(h(MessagesList, { bot: { ...bot, messages, ...(row.tool.accountRef && { shared: false, accountThreadId: bot.threadId }) }, messages, transcript: messages, editingId: null, editDrafts: {}, lastBotTextId: undefined, canRetryLast: true, engine: undefined,
    onStartEdit: vi.fn(), onCancelEdit: vi.fn(), onSubmitEdit: vi.fn(), onDraftEdit: vi.fn(), onRegenerate, onReply: vi.fn(),
    scrollRef: { current: null }, followRef: { current: false }, follow: false } as any));
  return { app, onRegenerate };
}
const visibleCard = () => {
  const card = document.querySelector('[data-mid="row"] [role="alert"]');
  const clone = card?.cloneNode(true) as HTMLElement | undefined;
  clone?.querySelector("details")?.remove();
  return { card, visible: clone?.textContent ?? "", buttons: [...(card?.querySelectorAll("button") ?? [])].map(b => b.textContent?.trim()) };
};

it.each([
  ["provider_stop_unconfirmed", "the engine had not confirmed that its previous reply stopped"],
  ["memory_not_ready", "this conversation's memory was not ready in time"],
  ["instance_not_attached", "its AI engine was reloaded while your message was being prepared"],
])("SE01 a reply Murage could not start (%s) shows its reason and Retry with Tool calls off", async (code, reason) => {
  const { app, onRegenerate } = renderRow(murageStartFailureLine(code));
  await settle();
  const { card, visible, buttons } = visibleCard();
  expect(card, document.body.innerHTML).not.toBeNull();
  expect(visible).toContain(`Murage couldn't start this reply because ${reason}.`);
  expect(buttons).toEqual(["Retry"]);
  (card!.querySelector("button") as HTMLButtonElement).click();
  expect(onRegenerate).toHaveBeenCalledTimes(1);
  app.unmount();
});

it.each([
  ["error: queued message could not start: This bot starts when the reply finishes or after your review.", "Murage couldn't start your queued message. Select Retry to send your message again.", "This bot starts when"],
  ["error: could not resume after the teammate replied: thread_busy_internal", "Murage couldn't continue this reply after the teammate answered. Select Retry to send your message again.", "thread_busy_internal"],
  ["error: provider termination is unconfirmed after access changed: restart Murage before continuing", "Murage couldn't confirm that the engine stopped after this bot's access changed. Quit Murage and open it again before you continue.", "provider termination"],
  ["error: provider stop is unconfirmed; restart Murage if it stays stuck", "The engine has not confirmed that its last reply stopped. This conversation carries on by itself once it does. If it stays stuck, quit Murage and open it again.", "provider stop is unconfirmed"],
  ["error: this incident could not reach Chief Fixture: chief_unavailable", "Murage couldn't pass this incident to Chief Fixture. Select Retry to send your message again.", "chief_unavailable"],
])("SE02 Murage's own failure %s: one plain sentence, Retry only, raw line only in Technical details", async (name, sentence, raw) => {
  renderRow(name);
  await settle();
  const { card, visible, buttons } = visibleCard();
  expect(card, document.body.innerHTML).not.toBeNull();
  expect(visible).toContain(sentence);
  expect(buttons).toEqual(["Retry"]);
  expect(visible).not.toContain("Models");
  expect(visible).not.toContain("pick another model");
  expect(visible).not.toContain(raw);
  expect(card!.querySelector("details")?.textContent).toContain(raw);
});


it("SR11c keeps Retry and shows the approved stuck-chat sentence", async () => {
  const { app, onRegenerate } = renderRow(PROVIDER_STOP_UNCONFIRMED_LINE);
  await settle();
  const { card, visible, buttons } = visibleCard();
  expect(buttons).toEqual(["Retry"]);
  expect(visible).toContain("The engine did not confirm it stopped, so this chat stays busy until it does. You can continue in a new chat. If anything else has to wait for this chat, restart Murage.");
  expect(visible).not.toContain("pick another model");
  expect(card!.querySelector("details")?.textContent).toContain("fixture-code");
  (card!.querySelector("button") as HTMLButtonElement).click();
  expect(onRegenerate).toHaveBeenCalledTimes(1);
  app.unmount();
});

it.each([
  ...(["hidden", "removed", "route", "billing", "limit"] as const).map(reason => backupRefusalLine(reason, "Backup engine", "Main engine")),
  backupNotStartedLine("Backup engine"),
])("shows a refused backup with Tool calls off: %s", async name => {
  renderActivity({ tool: { name, ok: false } });
  await settle();
  expect(document.querySelector('[role="status"]')?.textContent).toBe(name);
});

it.each([
  { name: "Read a file", ok: false },
  { name: backupNotStartedLine("Backup engine"), ok: true },
])("keeps other tool rows hidden with Tool calls off: $name", async tool => {
  renderActivity({ tool });
  await settle();
  expect(document.body.textContent).not.toContain(tool.name);
});

it.each([[SIGN_IN_CHANGED_LINE], [SIGN_IN_KEY_LINE]])("the line that says why a sign-in did not send again leaves the button on the card above it (RETRYSMALL): %s", async (line) => {
  const { app, onRegenerate } = renderRow(murageStartFailureLine("memory_not_ready"), line);
  await settle();
  expect(document.body.textContent).toContain(line);
  expect(visibleCard().buttons).toEqual(["Retry"]);
  (visibleCard().card!.querySelector("button") as HTMLButtonElement).click();
  expect(onRegenerate).toHaveBeenCalledTimes(1);
  app.unmount();
});

it.each([
  "Your message was not sent again.", SIGN_IN_CHANGED_LINE, SIGN_IN_KEY_LINE,
])("after a proven sign-in the notice and its one Send again replace the old sign-in card: %s", async line => {
  const tool = { name: "error: Signed out. Sign in again.", ok: false, setup: true, authRequired: true };
  const before = renderActivity({ tool });
  await settle();
  expect(visibleCard().card).not.toBeNull();
  before.app.unmount();
  const { app, onRegenerate } = renderActivity({ tool }, line);
  await settle();
  expect(visibleCard().card).toBeNull();
  expect(document.querySelector('[data-mid="after"] [role="status"]')?.textContent).toContain(line);
  const send = [...document.querySelectorAll("button")].filter(b => b.textContent?.trim() === "Send again");
  expect(send).toHaveLength(1);
  expect(onRegenerate).not.toHaveBeenCalled();
  send[0]!.click();
  expect(onRegenerate).toHaveBeenCalledTimes(1);
  app.unmount();
});

it.each([
  ["a sign-in card marked setup only", [], 1],
  ["a card that names an account, which the chat draws from a copy", [], 1, "fixture"],
  ["another row after the notice", [{ id: "run", role: "bot", kind: "activity", at: 4, tool: { name: "Read a file", ok: true } }], 1],
  ["a newer message of the owner", [{ id: "next", role: "user", kind: "text", at: 4, text: "never mind" }], 0],
] as const)("the notice keeps its button while the question waits: %s", async (_case, last, buttons, accountRef?: string) => {
  const { app } = renderActivity({ tool: { name: "error: Signed out. Sign in again.", ok: false, setup: true, accountRef } },
    "Your message was not sent again.", [...last]);
  await settle();
  expect(visibleCard().card).toBeNull();
  expect([...document.querySelectorAll("button")].filter(b => b.textContent?.trim() === "Send again")).toHaveLength(buttons);
  app.unmount();
});

it("metered sign-in notices including saved rows explain the cost and keep Retry", async () => {
  const prior = "You are signed in again, with an API key this time, so Murage didn't send your message again. Send it again if you still want it.";
  for (const line of [prior, SIGN_IN_KEY_LINE]) {
    const { app } = renderRow(murageStartFailureLine("memory_not_ready"), line);
    await settle();
    expect(document.body.textContent).toContain("This engine charges per use");
    expect(document.body.textContent).not.toContain("API key");
    expect(visibleCard().buttons).toEqual(["Retry"]);
    app.unmount();
  }
});
