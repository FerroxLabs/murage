// @vitest-environment jsdom
// 1020 double answer. One turn: the bot says something ("...about 560,000 to 580,000. Let me verify the latest
// figure."), runs a web search, then answers ("...588,000 (ONS mid-2025)"). The recorded event order of that turn
// (Fuigo via Flux Auto, owner chat, No limits) is item.completed assistant_text 4-0 -> item.started tool web_search 4-1
// -> item.completed tool 4-1 ok -> item.completed assistant_text 4-2 -> turn.completed. With the step out of sight
// (Tool calls off, the default) the two texts rendered back to back as two separate answers. The step must stay named
// between them, for every engine, in a direct chat and a room. The opening text stays a bubble, followed by the steps line
// and the answer. A short note between two steps stands inside that line, one press away.
import { act, createElement as h } from 'react';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { cleanup, installDOMHarness, mount, settle } from '../testing/dom-harness';
import { MessagesList } from './ChatView';
import { Transcript } from './GroupView';
import type { Message } from '@/state/store';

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

const bot: any = { id: 'bot', name: 'Nova', threadId: 'thread', modelSelection: { instanceId: 'fixture', model: 'fixture' } };
const from = { botId: 'bot', name: 'Nova' } as Message['from'];
const INTERIM = 'About 560,000 to 580,000 people. Let me verify the latest figure.';
const ANSWER = 'About 588,000 people (mid-2025 estimate).';

// The recorded turn, field for field from the event log (texts were not logged; the fixture words stand in).
type Ev = { type: 'item.completed' | 'item.started'; itemId: string; itemType: 'assistant_text' | 'tool'; at: number; title?: string; ok?: boolean; text?: string };
const RECORDED: Ev[] = [
  { type: 'item.completed', itemId: '4-0', itemType: 'assistant_text', at: Date.parse('2026-11-18T17:22:10.516Z'), text: INTERIM },
  { type: 'item.started', itemId: '4-1', itemType: 'tool', at: Date.parse('2026-11-18T17:22:10.546Z'), title: 'web_search' },
  { type: 'item.completed', itemId: '4-1', itemType: 'tool', at: Date.parse('2026-11-18T17:22:14.425Z'), ok: true },
  { type: 'item.completed', itemId: '4-2', itemType: 'assistant_text', at: Date.parse('2026-11-18T17:22:23.437Z'), text: ANSWER },
];

/** The rows the server writes for those events (server/index.ts runtime fold): one text row per assistant_text item,
 * one activity row per engine tool start that its completion settles, every bot row stamped with the turn; the
 * turn's end marks the closing reply. `tool` swaps in the name each engine gives its web search. */
function project(events: Ev[], { tool = 'web_search', settled = true }: { tool?: string; settled?: boolean } = {}): Message[] {
  const rows: Message[] = [];
  const byItem = new Map<string, Message>();
  for (const event of events) {
    if (event.itemType === 'assistant_text') rows.push({ id: `row-${event.itemId}`, at: event.at, role: 'bot', kind: 'text', text: event.text, turnId: 'turn-4', from });
    else if (event.type === 'item.started') {
      const row: Message = { id: `row-${event.itemId}`, at: event.at, role: 'bot', kind: 'activity', turnId: 'turn-4', from, tool: { name: tool === 'web_search' ? event.title! : tool } };
      byItem.set(event.itemId, row); rows.push(row);
    } else byItem.get(event.itemId)!.tool!.ok = event.ok;
  }
  const last = rows.at(-1)!;
  if (settled && last.kind === 'text') last.turnTerminal = true;
  return rows;
}

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(async () => { cleanup(); await settle(); document.body.replaceChildren(); });

async function render(messages: Message[], { room = false, show = false } = {}) {
  fixture.state.showToolCalls = show; fixture.state.config = { features: { showToolCalls: show } };
  const view = (rows: Message[], busy = false) => {
    const common: any = { messages: rows, transcript: rows, onReply: vi.fn(), scrollRef: { current: null }, followRef: { current: false }, follow: false };
    return room ? h(Transcript, { ...common, group: { id: 'room', threadId: 'thread', busyBotId: busy ? bot.id : undefined }, members: [bot] })
      : h(MessagesList, { ...common, bot: { ...bot, busy }, editingId: null, editDrafts: {}, canRetryLast: false });
  };
  const app = mount(view(messages));
  await settle();
  return { ...app, update: (rows: Message[], busy = false) => app.rerender(view(rows, busy)) };
}

const lines = () => [...document.querySelectorAll<HTMLElement>('[data-testid="steps"]')];
const drawn = async (count: number) => { await expect.poll(async () => { await settle(); return lines().length; }, { timeout: 10_000 }).toBe(count); };
const body = () => document.body.textContent ?? '';
const press = async () => { act(() => lines()[0]!.querySelector<HTMLElement>('[data-run-toggle]')!.click()); await settle(); };

it('keeps the same keyed opening bubble when the first step arrives', async () => {
  const opening = project(RECORDED.slice(0, 1), { settled: false });
  const app = await render(opening);
  const row = () => app.container.querySelector(`[data-vkey="${opening[0]!.id}"] [data-testid="msg-bubble"]`);
  const bubble = row();
  expect(bubble?.textContent).toContain(INTERIM);

  app.update(project(RECORDED.slice(0, 2), { settled: false }), true);
  await drawn(1);
  expect(row()).toBe(bubble);
  expect(lines()[0]!.dataset.state).toBe('live');
  expect(lines()[0]!.textContent).not.toContain(INTERIM);
});

// Fuigo/ACP and Codex call it web_search; Claude's CLI calls it WebSearch; an MCP mount prefixes it.
it.each([
  ['Fuigo/ACP', 'web_search'],
  ['Codex', 'web_search'],
  ['Claude', 'WebSearch'],
  ['MCP mount', 'mcp__murage__web_search'],
])('W1 %s: the opening bubble, the web search and the answer stay in order', async (_engine, tool) => {
  for (const room of [false, true]) {
    const app = await render(project(RECORDED, { tool }), { room });
    await drawn(1);
    expect(lines()[0]!.textContent).toContain('Searched the web');
    const opening = app.container.querySelector('[data-mid="row-4-0"] [data-testid="msg-bubble"]');
    expect(opening?.textContent).toContain(INTERIM);
    expect(body().indexOf(INTERIM)).toBeLessThan(body().indexOf('Searched the web'));
    expect(body().indexOf('Searched the web')).toBeLessThan(body().indexOf(ANSWER));
    expect(body()).not.toContain(tool);
    expect(lines()[0]!.textContent).not.toContain(INTERIM);
    app.unmount();
  }
});

it('W2 live turn (not settled yet): the step is named as soon as the answer text arrives', async () => {
  for (const room of [false, true]) {
    const app = await render(project(RECORDED, { settled: false }), { room });
    await drawn(1);
    expect(body().indexOf('Searched the web')).toBeGreaterThanOrEqual(0);
    expect(body().indexOf('Searched the web')).toBeLessThan(body().indexOf(ANSWER));
    app.unmount();
  }
});

it('W3 Tool calls on: the steps start open with the note between them', async () => {
  const rows = project(RECORDED);
  const closing = rows.pop()!;
  rows.push(
    { ...closing, id: 'note', at: closing.at - 2, turnTerminal: false, text: 'Checking a second source.' },
    { ...rows[1]!, id: 'second-step', at: closing.at - 1, tool: { name: 'WebFetch', ok: true } },
    closing,
  );
  const app = await render(rows, { show: true });
  await drawn(1);
  expect(body()).toContain(INTERIM);
  const details = () => [...lines()[0]!.querySelectorAll('[data-testid="step-note"], [data-testid="step-row"]')].map(row => row.getAttribute('data-mid'));
  expect(details()).toEqual(['row-4-1', 'note', 'second-step']);
  await press();
  expect(body()).toContain(INTERIM);
  expect(details()).toEqual([]);
  await press();
  expect(details()).toEqual(['row-4-1', 'note', 'second-step']);
  app.unmount();
});

it('W4 two stretches: one line above the last text, and a longer text the bot wrote between them stays a bubble', async () => {
  const LATER = 'Checked a second source too.';
  const LONG = `${ANSWER}\nThe second source is the yearly estimate.`;
  const rows = project(RECORDED, { settled: false });
  rows.at(-1)!.text = LONG;
  rows.push({ id: 'row-4-3', at: rows.at(-1)!.at + 1, role: 'bot', kind: 'activity', turnId: 'turn-4', from, tool: { name: 'WebFetch', ok: true } });
  rows.push({ id: 'row-4-4', at: rows.at(-1)!.at + 1, role: 'bot', kind: 'text', text: LATER, turnId: 'turn-4', from, turnTerminal: true });
  const app = await render(rows);
  await drawn(1);
  expect(lines()[0]!.textContent).toContain('Searched the web, read a web page');
  expect(body().indexOf(ANSWER)).toBeGreaterThanOrEqual(0);
  expect(body().indexOf(ANSWER)).toBeLessThan(body().indexOf('Searched the web'));
  expect(body().indexOf('Searched the web')).toBeLessThan(body().indexOf(LATER));
  app.unmount();
});

it('W5 a turn with no interim text (a step, then the answer) has the same one line, and nothing to open', async () => {
  for (const room of [false, true]) {
    const app = await render(project(RECORDED.slice(1)), { room });
    await drawn(1);
    expect(body()).toContain(ANSWER);
    expect(lines()[0]!.querySelector('button')).toBeNull();
    app.unmount();
  }
});

it('W6 two different turns are never joined: the first turn\'s answer stays a bubble above the next turn\'s line', async () => {
  const rows = project(RECORDED.slice(0, 1));
  rows[0].turnTerminal = true;
  const next = project(RECORDED.slice(1)).map(row => ({ ...row, id: `${row.id}-next`, turnId: 'turn-5' }));
  const app = await render([...rows, ...next]);
  await drawn(1);
  expect(body().indexOf(INTERIM)).toBeGreaterThanOrEqual(0);
  expect(body().indexOf(INTERIM)).toBeLessThan(body().indexOf('Searched the web'));
  expect(body()).toContain(ANSWER);
  app.unmount();
});
