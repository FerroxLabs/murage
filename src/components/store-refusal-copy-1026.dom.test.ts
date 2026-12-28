// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// H116 (MAIN-RULING :24383): in the store apps a Flux refusal names no way to buy, upgrade or raise a limit and offers
// no Flux page. Mounts the real ChatView transcript in the phone shell for every refusal code; desktop stays as it was.
import { createElement as h } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, installDOMHarness, mount, settle } from '../testing/dom-harness';
import { initialState, type AppState, type Bot } from '../state/store';
import { REFUSAL_REASONS } from '../../shared/flux-busyloop';
import { CLOUD_REFUSED_LINE, FLUX_REFUSAL_LINES } from '../../shared/flux-refusal-copy';
import en from '../locales/en.json';
import { ChatView } from './ChatView'; import type { GatewayBusyReason } from './GatewayBusyCard';

const fixture = vi.hoisted(() => ({ state: {} as AppState, dispatch: vi.fn() }));
vi.mock('@/state/store', async original => ({
  ...await original<typeof import('../state/store')>(),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch, refreshInstances: async () => {} }),
  useStoreActions: () => ({ dispatch: fixture.dispatch }),
  useStoreSelector: (select: (state: AppState) => unknown) => select(fixture.state),
  useStoreSnapshot: () => () => fixture.state,
  api: vi.fn(async () => ({ connections: [], outcomes: [], items: [] })),
}));
vi.mock('./Composer', () => ({ Composer: () => null }));
vi.mock('./DesktopCapabilities', () => ({ useDesktopCapabilities: () => ({ capabilities: {}, ready: true }) }));
vi.mock('./CallControls', () => ({ CallBarStrip: () => null, CallOverlaySlot: () => null, CallOverlay: () => null, CallButton: () => null, CallStatus: () => null }));
vi.mock('./ChatHeader', () => ({ ChatHeader: () => null }));

const REASONS = [...REFUSAL_REASONS, 'repeated'].sort() as GatewayBusyReason[];
// Words that sell, upgrade or send the reader to a page to pay or raise a limit.
const BUYING = /upgrade|add a card|billing|top up|raise|pricing|\$\d|add credit|auto-upgrade|overage|make a new key|open flux|view flux|contact|support@|check your flux account/i;
// Every sentence the store card shows must already exist in the app's copy (a NEW sentence goes to Sean, not the build).
const sentences = (text: string) => text.match(/[^.!?]+[.!?]+/g)?.map(s => s.trim()) ?? [];
const KNOWN_TEXT = [...Object.values(FLUX_REFUSAL_LINES), CLOUD_REFUSED_LINE, ...Object.values(en as Record<string, string>)].flatMap(v => sentences(String(v).replaceAll('{engine}', 'Flux')));
const KNOWN = new Set(KNOWN_TEXT);
// Only the hourly card fills a placeholder ({time}); any other placeholder stays literal so it can match nothing new.
const KNOWN_FILLED = KNOWN_TEXT.filter(t => t.includes('{time}')).map(t => new RegExp('^' + t.split('{time}').map(part => part.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&')).join('\\d{1,2}:\\d\\d(?:\\s?[AP]M)?') + '$'));
const known = (sentence: string) => KNOWN.has(sentence) || KNOWN_FILLED.some(re => re.test(sentence));

let restore: () => void;
beforeAll(() => {
  restore = installDOMHarness();
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value() {} });
});
afterAll(() => { restore(); Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo'); });
beforeEach(() => {
  window.matchMedia = vi.fn().mockImplementation((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { headers: { 'Content-Type': 'application/json' } })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); Reflect.deleteProperty(globalThis, 'murageNative'); });

async function card(store: boolean, reason: GatewayBusyReason) {
  // The store switch (opensPurchasePages) is "inside the phone app": the native bridge is present.
  if (store) Object.defineProperty(globalThis, 'murageNative', { configurable: true, value: { hello: () => ({ version: 1, methods: [] }) } });
  const bot: Bot = {
    id: 'store-bot', name: 'Fixture', threadId: 'store-thread', color: 'blue', title: 'Fixture', description: '', notifications: false, unread: false,
    activity: 'idle', busy: false, tasks: [], modelSelection: { instanceId: 'fuigo-fixture', model: 'flux-auto' },
    messages: [
      { id: 'kept', at: 1, role: 'user', kind: 'text', text: 'Keep these words' },
      { id: `r-${reason}`, at: 2, role: 'bot', kind: 'activity',
        tool: { name: 'error:Request refused', ok: false, busy: { engine: 'Flux', reason, resetsAt: Date.UTC(2026, 11, 31), shortReason: 'capacity unavailable' } } },
    ],
  };
  fixture.state = { ...initialState, bots: [bot], instances: [] };
  const app = mount(h(ChatView, { bot }));
  await settle();
  const found = reason === 'planLocked'
    ? [...app.container.querySelectorAll<HTMLElement>('[role="status"]')].find(row => row.textContent === "That model isn't on your plan")
    : app.container.querySelector<HTMLElement>(`[data-gateway-busy="${reason}"]`);
  expect(found, reason).not.toBeNull();
  return found!;
}

// These five cards named no way to buy on the lane base already (cd8d87f540): they are control rows that keep them clean,
// not witnesses of the fix (ASTRA precheck r3 pass 2). Every other reason is a witness, RED on the base.
const CLEAN_ON_BASE = new Set<GatewayBusyReason>(['busy', 'hourly', 'repeated', 'unknownLimit', 'unresolved'] as GatewayBusyReason[]);
it.each(REASONS.map(reason => [CLEAN_ON_BASE.has(reason) ? 'control' : 'witness', reason] as const))('store app (%s), %s: no buying words, no link to Flux, only existing sentences, says what still works', async (_role, reason) => {
  const shown = await card(true, reason);
  const text = shown.textContent ?? '';
  expect([...shown.querySelectorAll('a[href]')].map(a => a.getAttribute('href')), reason).toEqual([]);
  expect(text, reason).not.toMatch(BUYING);
  const heading = reason === 'planLocked' ? text : shown.querySelector('h3')!.textContent!;
  const body = shown.querySelector('.lk-error-text')?.textContent ?? '';
  const title = reason === 'hourly' ? heading + '. ' + body : heading;
  expect(sentences(title).filter(s => !known(s)), reason).toEqual([]);
  // What still works is said in the card's own lines; a Send again button counts only for the existing titles that say
  // nothing more (busy, which hold draws in the store app, and unresolved; r2 Medium: every card carries the button, so
  // it proved nothing for the rest).
  const lines = [heading, body].join(' ');
  // H145 requires the plan refusal alone, without a second sentence suggesting a retry or a switch.
  if (reason === 'planLocked') expect(text).toBe("That model isn't on your plan");
  else if (['busy', 'hold', 'unresolved'].includes(reason)) expect(shown.querySelector('[data-gateway-send-again]'), reason).not.toBeNull();
  else expect(lines, reason).toMatch(/pick another AI|Send it again|Try again|resets at|Requests resume/);
});

it('store app on a Cloud home: a refusal with no reason shows the Cloud line, no Flux page, no buying words', async () => {
  const meta = Object.assign(document.createElement('meta'), { name: 'murage-home-id', content: 'fixture-home' });
  document.head.append(meta);
  try {
    const shown = await card(true, 'keyRefused');
    expect(shown.querySelector('h3')!.textContent).toBe(CLOUD_REFUSED_LINE);
    expect([...shown.querySelectorAll('a[href]')]).toEqual([]);
    expect(shown.textContent).not.toMatch(BUYING);
  } finally { meta.remove(); }
});

// Desktop draws every cause's own Flux line unchanged (r2 Low: the row below covered 4 of them).
it.each(Object.keys(FLUX_REFUSAL_LINES) as GatewayBusyReason[])('desktop, %s: the Flux line is drawn as it was', async reason => {
  const shown = await card(false, reason);
  expect(reason === 'planLocked' ? shown.textContent : shown.querySelector('h3')!.textContent, reason).toBe(FLUX_REFUSAL_LINES[reason as keyof typeof FLUX_REFUSAL_LINES]);
});

it('desktop keeps the Flux lines and their Flux links as they were', async () => {
  const freeCap = await card(false, 'freeCap');
  expect(freeCap.querySelector('h3')!.textContent).toBe(FLUX_REFUSAL_LINES.freeCap);
  expect(freeCap.querySelector('[data-gateway-plan]')?.getAttribute('href')).toBe('https://fluxrouter.ai/pricing');
  cleanup();
  expect((await card(false, 'keyBudget')).querySelector('[data-gateway-account]')?.textContent).toContain('Open Flux keys');
  cleanup();
  expect((await card(false, 'keyRefused')).querySelector('[data-gateway-account]')?.textContent).toContain('Open Flux account');
  cleanup();
  expect((await card(false, 'credit')).querySelector('[data-gateway-credit]')).not.toBeNull();
});
