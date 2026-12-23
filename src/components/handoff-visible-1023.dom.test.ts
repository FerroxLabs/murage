// @vitest-environment jsdom
// F2 W15 (1.0.23, Opus M1): with Tool calls off (the default) a hand-off's status chip and the "Continued from / Continued in / can't be shared" lines
// still render, in a direct chat and in a room; an ordinary activity row stays hidden. Rows are the shapes the server writes
// (server/delegations.ts queue chip, server/continuation.ts, server/index.ts cont-unlent).
import { createElement as h } from 'react';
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
const CHIP = 'Queued for @Helper: after this turn';
const FROM = 'Continued from Planning';
const TO = 'Continued in Planning (continued)';
const UNLENT = "This chat's earlier history from Planning can't be shared with this bot's current engine.";
const STEP = 'read_file notes.md';
const rows: Message[] = [
  { id: 'ho-chip-dl-1', at: 1, role: 'bot', kind: 'activity', from, tool: { name: CHIP, handoff: { id: 'dl-1', state: 'queued', to: 'Helper' } } },
  { id: 'cont-from-1', at: 2, role: 'bot', kind: 'activity', tool: { name: FROM, continuation: true } } as Message,
  { id: 'cont-to-1', at: 3, role: 'bot', kind: 'activity', tool: { name: TO, continuation: true } } as Message,
  { id: 'cont-unlent-1', at: 4, role: 'bot', kind: 'activity', tool: { name: UNLENT, continuation: true } } as Message,
  { id: 'step-1', at: 5, role: 'bot', kind: 'activity', from, tool: { name: STEP, ok: true } },
];

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(async () => { cleanup(); await settle(); document.body.replaceChildren(); });

async function render(room: boolean) {
  const common: any = { messages: rows, transcript: rows, onReply: vi.fn(), scrollRef: { current: null }, followRef: { current: false }, follow: false };
  mount(room ? h(Transcript, { ...common, group: { id: 'room', threadId: 'thread' }, members: [bot] }) : h(MessagesList, { ...common, bot, editingId: null, editDrafts: {}, canRetryLast: false }));
  await settle();
  return document.body.textContent ?? '';
}

for (const room of [false, true]) {
  it(`W15 ${room ? 'room' : 'direct chat'}: Tool calls off shows the hand-off chip and every continuation line, and hides an ordinary step`, async () => {
    const text = await render(room);
    expect(text).toContain(CHIP);
    expect(text).toContain(FROM);
    expect(text).toContain(TO);
    expect(text).toContain(UNLENT);
    expect(text).not.toContain(STEP);
  });
}
