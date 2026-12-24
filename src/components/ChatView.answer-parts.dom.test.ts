// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// MC63 H103: what the owner sees in the chat after answering a question of three parts by typing (answer-as-send, the agents server's
// ask_user). The owner types 2, then some words, then 1 as the last part; the real server stores the owner's line
// (server/question-answer-parts-api.test.ts pins the route) and this file renders that stored line in the real chat row (ChatView), so
// the owner can tell where the long line comes from: each question next to its answer, a choice by its label.
// Today a choice shows its label only (the owner typed 1, the line reads "Open"), never "1 (Open)": answerSendText
// (server/question-normalize.ts) writes the label, the number is not kept.
// An answer holding a line break: the stored line keeps the real line break, the further line indented by two spaces (MC63 H103 v4),
// typed or pressed on the card; the last two rows pin what the owner sees there.
import { createElement as h } from "react";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { initialState, type AppState, type Bot } from "../state/store";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { raiseLevel } from "../../server/testing/raise-level.ts";
import { ChatView } from "./ChatView";
import { questionDisplayActionByLabel } from "./QuestionCard";

const fixture = vi.hoisted(() => ({ state: {} as AppState, dispatch: vi.fn() }));
vi.mock("@/state/store", async original => ({
  ...await original<typeof import("../state/store")>(),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }),
  useStoreActions: () => ({ dispatch: fixture.dispatch }),
  useStoreSelector: (select: (state: AppState) => unknown) => select(fixture.state),
  useStoreSnapshot: () => () => fixture.state,
  api: vi.fn(async () => ({ connections: [], outcomes: [], items: [] })),
}));
vi.mock("./Composer", () => ({ Composer: () => null }));
vi.mock("./ChatHeader", () => ({ ChatHeader: () => null }));
vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({ capabilities: {}, ready: true }) }));
vi.mock("./CallControls", () => ({ CallBarStrip: () => null, CallOverlaySlot: () => null, CallOverlay: () => null, CallButton: () => null, CallStatus: () => null }));

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "server");
const SIGN = { questions: [
  { question: "Which colour should the sign be?", options: [{ label: "Red" }, { label: "Blue" }], allowOther: false },
  { question: "What should the small line under it say?", options: [{ label: "Opening hours" }], allowOther: true },
  { question: "Which word should the shop sign show?", options: [{ label: "Open" }, { label: "Closed" }], allowOther: false },
] };
const instrumentation = `
    const fs=await import('node:fs');const path=await import('node:path');
    const dataDir=process.env.MURAGE_DATA_DIR;const askDir=path.join(dataDir,'ask');fs.mkdirSync(askDir,{recursive:true});
    const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "drivers", "builtIn.ts")).href)});
    const { makeAskDriver } = await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "testing", "fake-ask-driver.ts")).href)});
    BUILT_IN_DRIVERS.push(makeAskDriver());
    const file=path.join(dataDir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.steers={driver:'fakeAsk',displayName:'Steers',environment:{FAKE_ASK_DIR:askDir,FAKE_ASK_TOOLS:'1',FAKE_ASK_STEER:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  `;
let server: VerificationServer;
let headers: Record<string, string> = {};
const serverFetch = globalThis.fetch;
const api = async (method: string, path: string, body?: unknown) => {
  const response = await serverFetch(`${server.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as any };
};
const askDir = () => join(server.info.dataDir, "ask");
const liveTurnId = () => existsSync(join(askDir(), "live")) ? readFileSync(join(askDir(), "live"), "utf8") : null;
const ownerMessages = async (threadId: string) =>
  ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[]).filter(message => message.role === "user");

/** A No limits bot on a live (held) turn asks SIGN through ask_user; the owner answers with `answer` (typed parts or a card press); the
 * owner's newest line. */
async function answered(name: string, answer: (bot: { id: string; threadId: string }) => Promise<void>) {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "steers", model: "ask-1" } });
  expect(created.status).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  expect((await raiseLevel((method, path, body) => api(method, path, body), bot.id, { fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
  for (const file of ["hold", "live", "release", "agents-env.json"]) rmSync(join(askDir(), file), { force: true });
  writeFileSync(join(askDir(), "hold"), "");
  expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `Make the shop sign (${name})` })).status).toBe(202);
  await expect.poll(liveTurnId, { timeout: 15_000 }).not.toBeNull();
  await expect.poll(() => existsSync(join(askDir(), "agents-env.json")), { timeout: 15_000 }).toBe(true);
  const turnId = liveTurnId()!;
  const env = JSON.parse(readFileSync(join(askDir(), "agents-env.json"), "utf8")) as Record<string, string>;
  const asked = await serverFetch(`${server.info.url}/api/internal/ask-user`, { method: "POST", headers: { authorization: `Bearer ${env.MURAGE_COMMS_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(SIGN) });
  expect(asked.status).toBe(201);
  await answer(bot);
  const lines = await ownerMessages(bot.threadId);
  if (liveTurnId() === turnId) writeFileSync(join(askDir(), "release"), turnId);
  return lines[lines.length - 1] as { id: string; at: number; text: string };
}
/** The owner types each part as a chat message. */
const typedAnswer = (name: string, typed: readonly string[]) => answered(name, async bot => {
  for (const [index, text] of typed.entries()) {
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId: `${name.toLowerCase().replace(/\W+/g, "-")}-part-${index + 1}` })).status).toBe(202);
  }
});
/** The owner presses the card's answer with every part at once, as the chat card posts it (QuestionCard's display action): `parts` per
 * question, a label or the owner's own words. */
const cardAnswer = (name: string, parts: readonly { selected?: string; other?: string }[]) => answered(name, async bot => {
  const message = ((await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[]).find(row => row.card?.answerAsSend);
  expect(message?.card?.questions).toHaveLength(parts.length);
  const answers = parts.map((part, index) => ({ id: message.card.questions[index].handle ?? message.card.questions[index].id, selected: part.selected ? [part.selected] : [], ...(part.other ? { other: part.other } : {}) }));
  const pressed = await api("POST", `/api/threads/${bot.threadId}/respond`, questionDisplayActionByLabel(message.card, message.id, answers));
  expect([pressed.status, pressed.body]).toMatchObject([200, { ok: true }]);
});

let restore: () => void;
beforeAll(async () => {
  server = await launchVerificationServer(process.env, undefined, { instrumentationSource: instrumentation });
  mkdirSync(askDir(), { recursive: true });
  const proof = await api("GET", "/api/desktop-secret");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  restore = installDOMHarness();
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value() {} });
}, 120_000);
afterAll(async () => { restore?.(); Reflect.deleteProperty(HTMLElement.prototype, "scrollTo"); await server?.close(); });
beforeEach(() => {
  vi.clearAllMocks();
  window.matchMedia = vi.fn().mockImplementation((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

/** The chat row of the owner's stored line, rendered by the real ChatView: the owner's bubble and the text it shows. */
async function ownerRow(line: { id: string; at: number; text: string }) {
  const bot: Bot = {
    id: "parts-bot", name: "Sign maker", threadId: "parts-thread", color: "blue",
    title: "Sign maker", description: "", notifications: false, unread: false, activity: "idle", busy: false, tasks: [],
    modelSelection: { instanceId: "fixture", model: "fixture" },
    messages: [{ id: line.id, at: line.at, role: "user", kind: "text", text: line.text }],
  };
  fixture.state = { ...initialState, bots: [bot] };
  // the row renders offline: the chat's own calls get an empty answer (the server calls above use serverFetch)
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { headers: { "Content-Type": "application/json" } })));
  const { container } = mount(h(ChatView, { bot }));
  await settle();
  const shown = Array.from(container.querySelectorAll<HTMLElement>("div[dir=auto]")).find(element => element.closest(".bg-bubble-user"));
  expect(shown).toBeDefined();
  const bubble = shown!.closest<HTMLElement>(".bg-bubble-user")!;
  // the evidence of the row (the lane copies it out of the log): the html the owner's line renders to
  console.log(`ANSWER-PARTS-ROW ${JSON.stringify({ line: line.text, html: bubble.outerHTML })}`);
  return { bubble, text: shown!.textContent ?? "" };
}

it("the owner types 2, some words, then 1: the chat row shows each question next to its answer, a choice by its label", async () => {
  const { bubble, text } = await ownerRow(await typedAnswer("Sign typed", ["2", "Back at noon", "1"]));
  // one line per part, in the order asked; the line breaks are kept on screen (whitespace-pre-wrap)
  expect(text.split("\n")).toEqual([
    '"Which colour should the sign be?": Blue',
    '"What should the small line under it say?": Back at noon',
    '"Which word should the shop sign show?": Open',
  ]);
  expect(bubble.className).toContain("whitespace-pre-wrap");
  // a choice is shown by its label only: the number the owner typed is not in the row
  expect(text).not.toMatch(/: [12]( |$)/m);
  // three short lines: the row is shown whole, no "Show full message"
  expect(Array.from(document.querySelectorAll("button")).some(button => button.textContent === "Show full message")).toBe(false);
});

// MC63 H103 v4 (arb-answerparts4/LAYOUT.md): no JSON any more; the line break stays a real one and the further line is indented
const BREAK_LINES = [
  '"Which colour should the sign be?": Blue',
  '"What should the small line under it say?": Back at noon',
  "  Ring the bell",
  '"Which word should the shop sign show?": Open',
];
it("an answer holding a line break: the row shows each question next to its answer, the further line indented under it", async () => {
  const { text } = await ownerRow(await typedAnswer("Sign break", ["2", "Back at noon\nRing the bell", "1"]));
  expect(text.split("\n")).toEqual(BREAK_LINES);
  expect(text).not.toContain("Answers (JSON)");
});

it("the same answer pressed on the card: the row shows the same lines", async () => {
  const { text } = await ownerRow(await cardAnswer("Sign card", [{ selected: "Blue" }, { other: "Back at noon\nRing the bell" }, { selected: "Open" }]));
  expect(text.split("\n")).toEqual(BREAK_LINES);
});
