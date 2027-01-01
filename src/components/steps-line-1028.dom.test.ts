// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.28 "Steps in a chat" (spec/STEPS.md) through the real MessagesList and the real room Transcript: one line per turn in plain
// words, no raw tool name, no row mounted while it is closed, and a card that never claims more than the rows say.
import { act, createElement as h } from 'react';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { cleanup, installDOMHarness, mount, settle } from '../testing/dom-harness';
import { MessagesList } from './ChatView';
import { Transcript } from './GroupView';
import { api, type Message } from '@/state/store';
import { flashMessage } from '@/lib/focus-message';

const fixture = vi.hoisted(() => ({ state: { config: { features: { showToolCalls: false } }, showToolCalls: false, instances: [{ instanceId: 'fixture', driverKind: 'fuigoAgent' }], bots: [], focusMessage: null } as any, dispatch: vi.fn() }));
vi.mock('@/state/store', async original => ({ ...(await original<typeof import('@/state/store')>()),
  useStore: () => fixture, useStoreActions: () => ({ dispatch: fixture.dispatch }),
  useStoreSelector: () => fixture.state, useStoreSnapshot: () => () => fixture.state,
  api: vi.fn(async () => ({})),
}));
vi.mock('@/lib/use-surface', async original => ({ ...(await original<any>()), useDesktopSurface: () => true }));
vi.mock('@/lib/bot-email', () => ({ useEmailStatus: () => ({ kind: 'off' }) }));
vi.mock('@/lib/learning-counts', async original => ({ ...(await original<any>()), useLearningBadge: () => 0 }));
vi.mock('./SettingsPanel', () => ({ SettingsPanel: () => null }));

const BOT: any = { id: 'bot', name: 'Nova', threadId: 'thread', modelSelection: { instanceId: 'fixture', model: 'fixture' } };
const OTHER: any = { ...BOT, id: 'other', name: 'Wren' };
const by = (bot = BOT) => ({ botId: bot.id, name: bot.name }) as Message['from'];
const T0 = Date.parse('2026-12-20T10:00:00Z');
const ask: Message = { id: 'u', at: T0, role: 'user', kind: 'text', text: 'Please do it' };
const step = (n: number, name: string, tool: Record<string, unknown> = {}, extra: Partial<Message> = {}): Message => ({ id: `s${n}`, at: T0 + n * 1000, role: 'bot', kind: 'activity', turnId: 'T', from: by(), tool: { name, ok: true, ...tool } as Message['tool'], ...extra });
const note = (n: number, text: string, extra: Partial<Message> = {}): Message => ({ id: `s${n}`, at: T0 + n * 1000, role: 'bot', kind: 'text', turnId: 'T', from: by(), text, ...extra });
const done = (n: number, extra: Partial<Message> = {}): Message => note(n, 'All done.', { id: `z${n}`, turnTerminal: true, ...extra });
const RAW = ['mcp__composio__COMPOSIO_MULTI_EXECUTE_TOOL', 'mcp__acme__sync_ledger_v2', 'TodoWrite'];
const mixed = () => [ask, step(1, 'Read /work/q3/totals.csv'), step(2, RAW[0]!, { spoken: 'working in Gmail' }), note(3, 'Now the ledger.'), step(4, RAW[1]!), step(5, 'Bash', { ok: false }), step(6, RAW[2]!, { ok: undefined, unrecorded: true }), done(9)];

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(async () => { cleanup(); await settle(); document.body.replaceChildren(); });

async function render(messages: Message[], { room = false, show = false, bot = {}, props = {} }: { room?: boolean; show?: boolean; bot?: any; props?: any } = {}) {
  fixture.state.showToolCalls = show; fixture.state.config = { features: { showToolCalls: show } };
  const common: any = { messages, transcript: messages, onReply: vi.fn(), scrollRef: { current: null }, followRef: { current: false }, follow: false, ...props };
  const own = { ...BOT, messages, ...bot };
  const app = mount(room ? h(Transcript, { ...common, group: { id: 'room', threadId: 'thread' }, members: [own, OTHER] }) : h(MessagesList, { ...common, bot: own, editingId: null, editDrafts: {}, canRetryLast: false }));
  await settle();
  return app;
}
const lines = () => [...document.querySelectorAll<HTMLElement>('[data-testid="steps"]')];
const drawn = async (count: number) => { await expect.poll(async () => { await settle(); return lines().length; }, { timeout: 10_000 }).toBe(count); };
const toggle = (at = 0) => lines()[at]!.querySelector<HTMLElement>('[data-run-toggle]')!;
const press = async (node: HTMLElement) => { act(() => node.click()); await settle(); };
const key = async (node: Element, name: string) => { act(() => { node.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })); }); await settle(); };
const rows = () => [...document.querySelectorAll('[data-testid="step-row"], [data-testid="step-fold"], [data-testid="step-note"]')].map(row => row.textContent);

for (const room of [false, true]) {
  it(`${room ? "room" : "chat"}: a large batch links to the conversation's Files`, async () => {
    const open = vi.fn();
    window.addEventListener("murage:open-files", open, { once: true });
    const batch = { ...note(1, "Saved 20 files"), artifactWorkspaceBatch: BOT.id };
    try {
      await render([ask, batch], { room });
      const buttons = [...document.querySelectorAll("button")].filter(button => button.textContent === "Files");
      expect(buttons).toHaveLength(1);
      await press(buttons[0]!);
      expect(open).toHaveBeenCalledWith(expect.objectContaining({ detail: { botId: BOT.id, threadId: BOT.threadId } }));
      expect(document.querySelectorAll("[data-artifact-id]")).toHaveLength(0);
    } finally {
      window.removeEventListener("murage:open-files", open);
    }
  });

  it(`${room ? "room" : "chat"}: a batch with no new saved cards still links to Files`, async () => {
    const batch = { ...note(1, ""), artifactWorkspaceBatch: BOT.id };
    await render([ask, batch], { room });
    expect([...document.querySelectorAll("button")].filter(button => button.textContent === "Files")).toHaveLength(1);
  });
}

for (const room of [false, true]) {
  const where = room ? 'room' : 'chat';
  it(`${where}: a finished turn is one line in plain words above the answer, and opens to every step`, async () => {
    await render(mixed(), { room });
    await drawn(1);
    const line = lines()[0]!;
    expect(line.textContent).toContain("1 didn't work");
    expect(line.textContent).toContain("1 didn't finish");
    expect(rows()).toEqual([]);
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(toggle().getAttribute('aria-label')).toContain('Nova');
    expect(document.body.textContent!.indexOf("1 didn't work")).toBeLessThan(document.body.textContent!.indexOf('All done.'));
    await press(toggle());
    expect(rows()).toEqual(['Read totals.csv', 'Used Gmail', 'Now the ledger.', 'Used a tool', expect.stringMatching(/^Tried to run a command.*Didn.t work$/), expect.stringMatching(/^Started updating the plan.*Didn.t finish$/)]);
    for (const raw of [...RAW, '/work/q3']) expect(document.body.innerHTML).not.toContain(raw);
  });
}

it('Tool calls on never brings raw names back: the list starts open and a failed step says why', async () => {
  await render([ask, step(1, RAW[1]!, { ok: false, errorDetails: 'permission denied: ledger' }), step(2, 'Read'), done(3)], { show: true });
  await drawn(1);
  expect(toggle().getAttribute('aria-expanded')).toBe('true');
  expect(document.querySelector('[data-testid="tool-chip-reason"]')!.textContent).toContain('permission denied');
  expect(document.body.innerHTML).not.toContain(RAW[1]);
});

it('a step that typed or holds masked words shows none of them, closed or open', async () => {
  await render([ask, step(1, 'type_text', { summary: 'hunter-pass.txt' }), step(2, 'Read «redacted».md'), step(3, 'web_search', { summary: 'code ••••' }), done(4)], { show: true });
  await drawn(1);
  for (const secret of ['hunter', 'redacted', '••']) expect(document.body.innerHTML).not.toContain(secret);
});

it('a room keeps one line per bot, each under its own steps', async () => {
  await render([ask, step(1, 'Read'), step(2, 'Grep', {}, { from: by(OTHER), turnId: 'U' }), step(3, 'Bash'), done(4), note(5, 'Mine too.', { from: by(OTHER), turnId: 'U', turnTerminal: true })], { room: true });
  await drawn(2);
  const labels = lines().map(line => line.querySelector('[data-run-toggle]')?.getAttribute('aria-label') ?? line.textContent);
  expect(labels.filter(label => label!.includes('Nova'))).toHaveLength(1);
  expect(labels.some(label => label!.includes('Searched files'))).toBe(true);
});

it('a turn that is only partly loaded gives no total and no time', async () => {
  await render([step(1, 'Read'), step(2, 'Bash'), done(3)], { bot: { hasMore: true } });
  await drawn(1);
  expect(lines()[0]!.textContent).toBe('At least 2 steps');
});

it('Escape closes the card and gives focus back to the line; arrows walk what can be pressed', async () => {
  await render([ask, ...[1, 2, 3, 4].map(n => step(n, `Read f${n}.md`)), step(5, 'Bash'), ...[6, 7, 8, 9].map(n => step(n, `Edit g${n}.md`)), done(10)]);
  await drawn(1);
  await press(toggle());
  expect(rows()).toEqual(['Read 4 files', 'Ran a command', 'Edited 4 files']);
  const [first, second] = [...document.querySelectorAll<HTMLElement>('[data-step-stop]')];
  act(() => first!.focus());
  await key(first!, 'ArrowDown');
  expect(document.activeElement).toBe(second);
  await press(second!);
  expect(rows()).toContain('Edited g6.md');
  await key(second!, 'Escape');
  expect(rows()).toEqual(['Read 4 files', 'Ran a command', 'Edited 4 files']);
  await key(second!, 'Escape');
  expect(rows()).toEqual([]);
  expect(document.activeElement).toBe(toggle());
});

it('a running turn says what it does on that one line, and what is waited for', async () => {
  const live = [ask, step(1, 'Read'), step(2, 'Bash', { ok: undefined })];
  const app = await render(live, { bot: { busy: true, activity: 'working' } });
  await drawn(1);
  expect(lines()[0]!.dataset.state).toBe('live');
  expect(lines()[0]!.textContent).toContain('running a command');
  app.unmount();
  await render(live, { bot: { busy: true, activity: 'waiting-on-you' } });
  await drawn(1);
  expect(lines()[0]!.dataset.state).toBe('waiting');
  expect(lines()[0]!.textContent).toContain('Waiting for you');
});

it('a waiting approval leaves no row, gap or bare name in the chat; once answered it is the record', async () => {
  const card = (answered?: string): Message => ({ id: 'card', at: T0 + 2500, role: 'bot', kind: 'options', turnId: 'T', from: by(), card: { requestId: 'r', requestHandle: 'p.card-1', title: 'Approval needed', options: ['Allow', 'Deny'], tool: 'Write', answered } } as unknown as Message);
  for (const room of [false, true]) {
    let app = await render([ask, { ...card(), card: { ...card().card!, browser: { kind: 'site', site: 'example.org', bot: 'Nova', lines: [] } } } as unknown as Message], { room });
    expect(document.querySelector('[data-mid="card"], [data-row="card"]'), 'a Murage for Chrome card stays in the chat').not.toBeNull();
    app.unmount();
    app = await render([ask, card()], { room });
    expect(document.querySelector('[data-mid="card"], [data-row="card"]')).toBeNull();
    expect(document.body.textContent).not.toContain('Nova');
    app.unmount();
    app = await render([ask, card('allow')], { room });
    expect(document.querySelector('[data-mid="card"], [data-row="card"]')).not.toBeNull();
    app.unmount();
  }
});

const card = (n: number, answered: string, tool: string): Message => ({ id: `c${n}`, at: T0 + n * 1000, role: 'bot', kind: 'options', turnId: 'T', from: by(), card: { requestId: `r${n}`, title: 'Approval needed', options: [], tool, answered } } as unknown as Message);
it("only the gate denial overrides an old failed step", async () => {
  const failed = { ok: false, step: { ended: 'failed' } };
  await render([ask, step(1, 'Write', { ...failed, denied: true }), step(2, 'Write', failed),
    step(3, 'Write', { ok: false, step: { ended: 'unfinished' } }), done(4)]);
  await drawn(1);
  await press(toggle());
  expect(rows()).toEqual(["Wanted to write a fileBlocked", "Tried to write a fileFailed", "Started writing a fileDidn't finish"]);
});

for (const room of [false, true]) it(`${room ? 'room' : 'chat'}: a refused step never reads Failed; the stored outcome names who stopped it`, async () => {
  const rows = [ask, step(1, 'Bash', { ok: false, denied: true }), card(2, 'deny', 'Bash'), step(3, 'Delete', { ok: false, step: { ended: 'denied' } }), step(4, 'Bash', { ok: false, step: { ended: 'blocked' } }), done(9)];
  await render(rows, { room });
  await drawn(1);
  expect(lines()[0]!.textContent).toContain("1 not allowed·1 blocked·1 didn't run");
  await press(toggle());
  expect(document.querySelector('.steps')!.textContent).not.toMatch(/failed/i);
  expect([...document.querySelectorAll('[data-testid="step-row"]')].map(row => row.textContent)).toEqual(["Wanted to run a commandDidn't run", 'Wanted to delete a fileNot allowed', 'Wanted to run a commandBlocked']);
});

for (const room of [false, true]) it(`${room ? 'room' : 'chat'}: a step that failed before a refused call never reads Didn't run when that call left no row`, async () => {
  await render([ask, step(1, 'Bash', { ok: false }), card(2, 'deny', 'Bash'), done(9)], { room });
  await drawn(1);
  expect(lines()[0]!.textContent).not.toMatch(/failed|didn.t run/i);
});

for (const room of [false, true]) it(`${room ? 'room' : 'chat'}: two calls of one tool at once, one refused: the one that failed never reads Didn't run`, async () => {
  // nothing stored says which of the two the card was about
  await render([ask, step(1, 'Bash', { ok: false }), step(2, 'Bash', { ok: false }), card(3, 'deny', 'Bash'), done(9)], { room });
  await drawn(1);
  expect(lines()[0]!.textContent).not.toMatch(/failed|didn.t run/i);
  await press(toggle());
  expect(rows()).toEqual(["Tried to run a commandDidn't work", "Tried to run a commandDidn't work"]);
});

for (const room of [false, true]) {
  const where = room ? 'room' : 'chat';
  it.each(['Access denied by the owner', 'Permission denied; the tool was not executed. Not on this machine', "The user doesn't want to proceed", 'The user denied this operation. Do not retry it'])(`${where}: a call that ran and came back with "%s" reads Didn't work and keeps that detail, Tool calls off`, async errorDetails => {
    // no server fact says it was refused, a refused card of the same tool stands beside it, and its words sound like a refusal
    await render([ask, step(1, RAW[1]!, { ok: false, errorDetails }), card(2, 'deny', RAW[1]!), step(3, 'Read'), done(9)], { room });
    await drawn(1);
    expect(lines()[0]!.textContent).toContain("1 didn't work");
    expect(lines()[0]!.textContent).not.toMatch(/didn.t run|failed/i);
    await press(toggle());
    expect(document.querySelector('[data-testid="step-row"]')!.textContent).toContain("Didn't work");
    expect(document.querySelector('[data-testid="tool-chip-reason"]')?.textContent).toContain(errorDetails);
  });

  it(`${where}: a turn of one step that didn't work opens to its detail`, async () => {
    await render([ask, step(1, 'Bash', { ok: false, errorDetails: 'exit 1: no such ledger' }), done(9)], { room });
    await drawn(1);
    expect(document.body.textContent).not.toContain('no such ledger');
    await press(toggle());
    expect(document.querySelector('[data-testid="tool-chip-reason"]')?.textContent).toContain('no such ledger');
  });
}

for (const room of [false, true]) it(`${room ? 'room' : 'chat'}: a voice note sent between two steps stays a message of its own`, async () => {
  await render([ask, step(1, 'Read'), note(2, 'Morning, boss.', { artifactIds: ['0f1e2d3c-4b5a-4968-8776-655443322110'] }), step(3, 'Bash'), done(9)], { room });
  await drawn(1);
  expect(document.querySelector('[data-row="s2"]')?.textContent).toContain('Morning, boss.');
  expect(lines()[0]!.textContent).not.toContain('Morning, boss.');
});

for (const room of [false, true]) it(`${room ? 'room' : 'chat'}: a search hit on a one-step line lands on it and flashes`, async () => {
  await render([ask, step(1, 'Read /work/brief.md'), done(9)], { room });
  await drawn(1);
  const landed = vi.fn();
  Element.prototype.scrollIntoView ??= function () {} as never;
  vi.stubGlobal('CSS', { escape: (value: string) => value }); // jsdom has none
  const stop = flashMessage(document, 's1', landed, () => true);
  expect(landed).toHaveBeenCalledTimes(1);
  expect(lines()[0]!.querySelector('[data-flash-target]')?.textContent).toContain('brief.md');
  expect(lines()[0]!.closest('.transcript-row')!.hasAttribute('data-flash')).toBe(true);
  stop();
  vi.unstubAllGlobals();
});

it('a step shows its time when its end is known, and never reads Failed when nobody recorded how it ended', async () => {
  await render([ask, step(1, 'Read', { step: { kind: 'read', endedAt: T0 + 4000, ended: 'done' } }), step(5, 'Bash', { ok: false, step: {} }), done(9)]);
  await drawn(1);
  expect(lines()[0]!.textContent).not.toMatch(/failed/i);
  expect(lines()[0]!.querySelector('.lucide-check')).toBeNull();
  await press(toggle());
  expect(rows()).toEqual(['Read a file3s', "Tried to run a commandDidn't work"]);
});

for (const partial of [false, true]) it(`after a restart${partial ? ', with only part of the turn loaded' : ''} an approved step without a result does not read as finished`, async () => {
  // the owner allowed it, then the app went down: the row has no outcome and nothing runs any more
  await render([...(partial ? [] : [ask]), step(1, 'Bash', { ok: undefined }), card(2, 'allow', 'Bash')], { bot: { hasMore: partial, busy: false } });
  await drawn(1);
  expect(lines()[0]!.textContent).toMatch(/didn.t finish/i);
  expect(lines()[0]!.textContent).not.toMatch(/\bran\b|·\d+s/i);
  expect(lines()[0]!.querySelector('.lucide-check')).toBeNull();
});

it('5,000 steps: closed mounts no row, open mounts a short list, and more comes 200 at a time', async () => {
  const names = ['Read', 'Grep', 'Bash', 'Edit', 'WebFetch'];
  const many = [ask, ...Array.from({ length: 5000 }, (_, i) => step(i + 1, i % 2 ? names[(i >> 1) % 5]! : `Read doc-${i}.md`)), done(6000)];
  const before = performance.now();
  await render(many.slice(-60), { bot: { messages: many }, props: { transcript: many } });
  await drawn(1);
  const closedMs = performance.now() - before;
  const closed = document.querySelectorAll('*').length;
  expect(rows()).toEqual([]);
  expect(lines()[0]!.textContent).toMatch(/5,?000 steps/);
  const opening = performance.now();
  await press(toggle());
  const openMs = performance.now() - opening;
  const opened = rows().length;
  expect(opened).toBe(14);
  const more = document.querySelector<HTMLElement>('.steps-more')!;
  await press(more);
  expect(rows()).toHaveLength(214);
  console.log(`MEASURE 5000 steps: closed ${closed} nodes ${Math.round(closedMs)} ms, open ${opened} rows ${Math.round(openMs)} ms`);
});

it("DAYFIX7b the blocked step explains the engine rule in the app language", async () => {
  const { setLocale } = await import("@/lib/i18n");
  await setLocale("de");
  try {
    await render([ask, step(1, 'Bash', { ok: false, step: { ended: 'blocked' },
      errorDetails: 'Claude Code only allows this step in its working folders.' }), done(9)], { show: true });
    await drawn(1);
    await expect.poll(() => document.querySelector('[data-testid="tool-chip-reason"]')?.textContent)
      .toBe("Claude Code erlaubt diesen Schritt nur in seinen Arbeitsordnern.");
  } finally { await setLocale("en"); }
});

it.each(["chat", "room", "room bot"])("opens the saved file by name in %s", async where => {
  const id = "0f1e2d3c-4b5a-4968-8776-655443322110";
  const artifact = { id, name: "shopping-list.txt", relativePath: "shopping-list.txt", kind: "text", bytes: 42, botId: BOT.id, threadId: BOT.threadId, sourceState: "current", savedState: "available" };
  vi.mocked(api).mockImplementation(async path => path === `/api/artifacts/${id}` ? { artifact } : {});
  await render([ask, step(1, "Write"), done(2), note(3, "Saved file", { artifactIds: [id], actorKind: where === "room" ? "murage" : "bot" })], { room: where !== "chat" });
  const card = () => document.querySelector(`[data-artifact-id="${id}"]`);
  await expect.poll(async () => { await settle(); return card()?.textContent ?? ''; }).toContain(artifact.name);
  const open = card()!.querySelector<HTMLButtonElement>('[data-pane-action="open-here"]')!;
  expect(open.textContent).toContain("Open");
  await press(open);
  expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "workspacePane", action: expect.objectContaining({ type: "open", relativePath: artifact.relativePath }) }));
});
