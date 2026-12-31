// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A step the engine ended without running it is one quiet line in a direct chat, a room and on the phone, with Tool calls
// on or off. It never reads as an open problem, also when the same file was written later in the turn. Any other failed step
// stands in the turn's one steps line (1.0.28, spec/STEPS.md), never as a line of its own and never by its raw name.
import { createElement as h } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { setLocale } from "@/lib/i18n";
import { groupTranscript } from "@/lib/activity-runs";
import { sanitizeBotDisplayMessage, storedRowDisplayMetadata } from "../../server/transcript-page";
import { MessagesList } from "./ChatView";
import { Transcript } from "./GroupView";
import type { Message } from "@/state/store";

const fixture = vi.hoisted(() => ({ state: {} as any, dispatch: vi.fn(), phone: false }));
vi.mock("@/state/store", async original => ({ ...(await original<typeof import("@/state/store")>()),
  useStore: () => fixture, useStoreActions: () => ({ dispatch: fixture.dispatch }),
  useStoreSelector: () => fixture.state, useStoreSnapshot: () => () => fixture.state,
  api: vi.fn(async () => ({})),
}));
vi.mock("@/lib/phone-client", async original => ({ ...(await original<any>()), isPhoneClient: () => fixture.phone }));
vi.mock("@/lib/use-surface", async original => ({ ...(await original<any>()), useDesktopSurface: () => !fixture.phone }));
vi.mock("@/lib/bot-email", () => ({ useEmailStatus: () => ({ kind: "off" }) }));
vi.mock("@/lib/learning-counts", async original => ({ ...(await original<any>()), useLearningBadge: () => 0 }));
vi.mock("./SettingsPanel", () => ({ SettingsPanel: () => null }));

const bot: any = { id: "bot", name: "Nova", threadId: "thread", modelSelection: { instanceId: "fixture", model: "fixture" } };
const from = { botId: "bot", name: "Nova" } as Message["from"];
const LINE = "This step was cut off and not carried out: report.md. It changed nothing.";
const REASON = "The fixture answer ended before this call was complete.";
const row = (id: string, at: number, rest: Partial<Message>): Message => ({ id, at, role: "bot", kind: "activity", turnId: "turn", from, ...rest });
const cut = row("cut", 2, { tool: { name: "Write /fixture/private/report.md", summary: "/fixture/private/report.md", ok: false, errorDetails: REASON, notRun: true, notRunFile: "report.md" } });
const plain = row("plain", 3, { tool: { name: "plain-step", ok: false, errorDetails: "permission denied" } });
const later = row("later", 4, { tool: { name: "Write report.md", ok: true } });
const said = row("said", 1, { kind: "text", text: "Writing it now." }), done = row("done", 5, { kind: "text", text: "Done.", turnTerminal: true });

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(async () => { cleanup(); await settle(); document.body.replaceChildren(); await setLocale("en"); });

async function chips(rows: Message[], { room = false, show = false, phone = false, members = [bot] as any[], group = {} } = {}) {
  fixture.phone = phone;
  fixture.state = { config: { features: { showToolCalls: show } }, showToolCalls: show, instances: [], bots: [], focusMessage: null };
  // the row as the transcript route hands it to a reader who is not the owner alone (a phone, a shared room)
  const messages = rows.map(item => sanitizeBotDisplayMessage(item, storedRowDisplayMetadata(item)) as unknown as Message);
  const common: any = { messages, transcript: messages, onReply: vi.fn(), scrollRef: { current: null }, followRef: { current: false }, follow: false };
  mount(room ? h(Transcript, { ...common, group: { id: "room", threadId: "thread", messages, ...group }, members }) : h(MessagesList, { ...common, bot, editingId: null, editDrafts: {}, canRetryLast: false }));
  await settle();
  return [...document.querySelectorAll<HTMLElement>('[data-testid="tool-chip"]')];
}

it.each([
  ["direct chat", {}], ["room", { room: true }], ["phone", { phone: true }], ["phone room", { phone: true, room: true }],
  ["direct chat, Tool calls on", { show: true }], ["room, Tool calls on", { room: true, show: true }],
  ["project room", { room: true, group: { channelProject: { id: "p" } } }], ["room its bot has left", { room: true, members: [] }],
] as Array<[string, any]>)("%s: one quiet line, with the reason under it", async (_name, options) => {
  const found = (await chips([said, cut, later, done], options)).filter(chip => chip.textContent?.includes("cut off"));
  expect(found.map(chip => chip.textContent), document.body.innerHTML).toEqual([LINE]);
  expect(found[0].className).not.toContain("text-danger");
  expect(found[0].className).toContain("text-ink-secondary");
  expect(document.querySelector('[data-testid="tool-chip-reason"]')?.textContent).toBe(REASON);
  expect(document.body.textContent).not.toContain("/fixture/private");
});

it.each([["direct chat", {}], ["room", { room: true }]])("%s: another failed step stands in the steps line, with Tool calls off and on", async (_name, options) => {
  for (const show of [false, true]) {
    expect(await chips([said, plain, done], { ...options, show })).toEqual([]);
    const line = () => [...document.querySelectorAll('[data-testid="steps"]')].map(node => node.textContent).join();
    await expect.poll(async () => { await settle(); return line(); }, { timeout: 10_000 }).toContain("1 didn't work");
    expect(line()).not.toContain("plain-step");
    cleanup(); document.body.replaceChildren();
  }
});

it("no file name: the line says a step was cut off", async () => {
  const bare = { ...cut, tool: { ...cut.tool!, notRunFile: undefined } };
  expect((await chips([said, bare, done])).map(chip => chip.textContent)).toEqual(["A step was cut off and not carried out. It changed nothing."]);
});

it("the line stands between two texts itself, so no steps line is drawn for it", () => {
  const lines = (rows: Message[]) => groupTranscript(rows).filter(item => item.kind === "steps").length;
  expect(lines([said, cut, done])).toBe(0);
  expect(lines([said, plain, done])).toBe(1);
});

it.each([false, true])("a stale write explains the refusal even with tool calls hidden (room %s)", async room => {
  const path = "workspace/".repeat(18) + "note.txt";
  const stale = row("stale", 2, { tool: { name: "Write note.txt", ok: false,
    errorDetails: `${path} changed since you last read or wrote it. Read it again before overwriting it.` } });
  await chips([said, stale, done], { room });
  expect(document.body.textContent).toContain("The file changed. The bot needs to read it again before writing.");
  expect(document.body.textContent).not.toContain(path);
  expect(groupTranscript([said, stale, done]).filter(item => item.kind === "steps").length).toBe(0);
  cleanup(); document.body.replaceChildren();
  await chips([said, stale, done], { room, show: true });
  expect(document.querySelector('[data-testid="tool-chip-reason"]')?.textContent).toContain("The file changed.");
  expect(document.querySelector('[data-testid="tool-chip-detail"]')?.textContent).toBe(stale.tool!.errorDetails);
});

it("a refused saved model in a room opens that member's model settings", async () => {
  const refused = row("error", 2, { tool: { name: 'error: Model "fixture/retired" is unavailable.', ok: false, errorKind: "model_unavailable" } });
  await chips([refused], { room: true });
  const button = [...document.querySelectorAll("button")].find(b => b.textContent?.includes("Use another AI"));
  button?.click();
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: "toggleSettings", open: true, botId: bot.id, intent: { section: "model" } });
});
