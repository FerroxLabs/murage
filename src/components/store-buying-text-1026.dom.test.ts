// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// H116 LIST (MAIN-RULING :24387): in the store apps no text the phone draws names a way to buy, top up or raise a limit, and
// nothing opens a Flux page. The text is gated where it is DRAWN, so desktop and web keep the same saved words. One row per
// SITES.md site, each mounted through the view that draws it on the phone; the desktop rows show the words are unchanged.
import { createElement as h } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, installDOMHarness, mount, settle } from '../testing/dom-harness';
import { initialState, type AppState, type Bot, type InstanceInfo } from '../state/store';
import { FLUX_REFUSAL_LINES } from '../../shared/flux-refusal-copy';
import { EMAIL_OWNER_COPY, FLUX_EMAIL_ANSWER_COPY, eligibilityLine, type EmailBotView, type EmailStatusView } from '../../shared/email-copy';
import type { ProviderErrorInfo } from '../../shared/provider-error';
import { ChatView } from './ChatView';
import { Inbox } from './Inbox';
import { ModelRouteRow } from './ModelRouteRow';
import { BotEmailAccountCard, BotEmailSection } from './BotEmailSettings';
import { BotEmailReadoutView } from './settings/pages/BotEmailReadout';
import ConnectionsPage from './settings/pages/ConnectionsPage';
import { EmailKeepRemoveSection } from './settings/pages/EmailKeepRemove';
import { createHttpEmailKeepRemoveClient } from '@/lib/email-keep-remove-client';
import { resetHeldEmailStatus } from '@/lib/bot-email';
import homeFixtures from '../../server/email/owner-view-fixtures.json';
import { VoiceSettings } from './VoiceSettings';
import { setLocale, t } from '@/lib/i18n';
import { speaker } from '@/lib/tts';
import '@/lib/settings-copy';

const fixture = vi.hoisted(() => ({ state: {} as AppState, dispatch: vi.fn(), health: null as unknown, emailStatus: null as EmailStatusView | null, emailBot: null as unknown, voices: [] as unknown[] }));
vi.mock('@/state/store', async original => ({
  ...await original<typeof import('../state/store')>(),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch, refreshInstances: async () => {} }),
  useStoreActions: () => ({ dispatch: fixture.dispatch }),
  useStoreSelector: (select: (state: AppState) => unknown) => select(fixture.state),
  useStoreSnapshot: () => () => fixture.state,
  api: vi.fn(async (path: string) => {
    // The status route answers 404 with the Flux line in its body when email is off for a Flux reason (lib/bot-email.ts).
    if (path.startsWith('/api/tts/voices')) return { voices: fixture.voices };
    if (path.startsWith('/api/email/status')) {
      if (fixture.emailStatus) return fixture.emailStatus;
      throw Object.assign(new Error('404'), { status: 404, body: {} });
    }
    return path.startsWith('/api/email/bots/') ? fixture.emailBot : { connections: [], outcomes: [], items: [] };
  }),
}));
// The server's engine-health answer (GET /api/engine-health); the Inbox reads it through useEngineReading (use-engine-health.ts:81).
vi.mock('@/components/today/use-engine-health', () => ({
  useEngineHealthAnswer: () => fixture.health,
  useEngineReading: () => ({ engine: null, health: null, flux: (fixture.health as { flux?: string } | null)?.flux ?? 'none', fromServer: true }),
}));
vi.mock('./Composer', () => ({ Composer: () => null }));
vi.mock('./DesktopCapabilities', () => ({ useDesktopCapabilities: () => ({ capabilities: { host: { label: 'Fixture' } }, ready: true }) }));
vi.mock('./CallControls', () => ({ CallBarStrip: () => null, CallOverlaySlot: () => null, CallOverlay: () => null, CallButton: () => null, CallStatus: () => null }));
vi.mock('./ChatHeader', () => ({ ChatHeader: () => null }));
vi.mock('@/lib/updater', () => ({ useUpdaterState: () => ({ status: 'idle', version: 'fixture' }) }));

// Words that sell, top up, raise a paid limit or point at a Flux or billing page (written here, not imported from the product).
const BUYING = /upgrade|add a card|billing|top.?up|topped up|add(?:ing)? credits?|add payment|pricing|\$\d|overage|fluxrouter\.ai|flux\.ferroxlabs|make a new key|open flux|view flux|support@/i;
const FLUX_PAGE = /fluxrouter|ferroxlabs|murage\.ai/i;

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
  vi.stubGlobal('open', vi.fn());
});
// The voice rows share the window's one speaker and the voices list: each row starts from a stopped speaker and no voices.
afterEach(() => { cleanup(); resetHeldEmailStatus(); fixture.emailStatus = null; speaker.stop(); fixture.voices = []; vi.unstubAllGlobals(); Reflect.deleteProperty(globalThis, 'murageNative'); });

// The store switch (opensPurchasePages) is "inside the phone app": the native bridge is present.
const shell = (store: boolean) => { if (store) Object.defineProperty(globalThis, 'murageNative', { configurable: true, value: { hello: () => ({ version: 1, methods: [] }) } }); };
const fuigo = { instanceId: 'fuigo-fixture', driverKind: 'fuigoAgent', displayName: 'Fuigo', enabled: true, snapshot: { state: 'available', authenticated: true }, models: { default: 'flux-auto', options: [] } } as unknown as InstanceInfo;
const botOf = (tool: Record<string, unknown>): Bot => ({
  id: 'store-bot', name: 'Fixture', threadId: 'store-thread', color: 'blue', title: 'Fixture', description: '', notifications: false, unread: false,
  activity: 'idle', busy: false, tasks: [], modelSelection: { instanceId: 'fuigo-fixture', model: 'flux-auto' },
  messages: [
    { id: 'kept', at: 1, role: 'user', kind: 'text', text: 'Keep these words' },
    { id: 'failed', at: 2, role: 'bot', kind: 'activity', tool: { ok: false, ...tool } as never },
  ],
} as Bot);
async function chat(store: boolean, tool: Record<string, unknown>, card: string) {
  shell(store);
  const bot = botOf(tool);
  fixture.state = { ...initialState, bots: [bot], instances: [fuigo] };
  const app = mount(h(ChatView, { bot }));
  await settle();
  const found = app.container.querySelector<HTMLElement>(card);
  expect(found, card).not.toBeNull();
  return found!;
}
const flux = (kind: ProviderErrorInfo['kind'], more: Partial<ProviderErrorInfo> = {}): ProviderErrorInfo => ({ kind, provider: 'flux-router', httpStatus: 402, engine: 'fuigoAgent', ...more });
const runtime = '[role="alert"]';

type Row = { site: string; draw: (store: boolean) => Promise<HTMLElement | string>; desktop: RegExp; storeKeeps?: () => string };
// One row per SITES.md site (file:line of the text, then the view that draws it).
const ROWS: Row[] = [
  { site: 'en.json providerError.named.fluxPayment (ProviderErrorCard.tsx advice)', desktop: /Add credit to your Flux plan/,
    draw: store => chat(store, { name: 'error:Payment required', providerError: flux('payment') }, '[data-provider-lead]') },
  { site: 'providerSaid + raw 402 details (ProviderErrorCard.tsx said/details)', desktop: /fluxrouter\.ai\/billing/,
    draw: store => chat(store, { name: 'error:Out of credit', providerError: flux('credits', { providerSaid: 'Insufficient credit. Add credits at fluxrouter.ai/billing to continue.' }), errorDetails: 'HTTP 402: {"error":"insufficient_credit","billing_url":"https://fluxrouter.ai/billing"}' }, '[data-provider-lead]') },
  { site: 'en.json providerError.named.payment summary/resolution (ProviderErrorCard.tsx, another service)', desktop: /needs payment/,
    draw: store => chat(store, { name: 'error:Payment required', providerError: { kind: 'payment', httpStatus: 402, engine: 'codex' } }, '[data-provider-lead]') },
  // FABLE :e6eeaabd3b High: one row per storeAdvice clause (ProviderErrorCard.tsx:102) that no other row reaches. xAI's own 402 wording on a
  // credits error has no named variant, so only Boolean(saidNote) gates it; a spend cap from another engine has no variant either.
  { site: 'en.json providerError.said.xaiSpendLimit.resolution (ProviderErrorCard.tsx storeAdvice saidNote clause)', desktop: /in xAI billing/, storeKeeps: () => t('providerError.unavailable.resolution'),
    draw: store => chat(store, { name: 'error:Out of credit', providerError: { kind: 'credits', httpStatus: 402, engine: 'xai', providerSaid: 'Your team fixture-team has either used all available credits or reached its monthly spending limit.' } }, '[data-provider-lead]') },
  { site: 'en.json providerError.spend-cap.resolution (ProviderErrorCard.tsx storeAdvice spend-cap clause)', desktop: /adding credit will not lift it/, storeKeeps: () => t('providerError.unavailable.resolution'),
    draw: store => chat(store, { name: 'error:Spending limit reached', providerError: { kind: 'spend-cap', httpStatus: 402, engine: 'codex' } }, '[data-provider-lead]') },
  { site: 'raw error details under Technical details (RuntimeErrorCard.tsx details)', desktop: /fluxrouter\.ai\/billing/,
    draw: store => chat(store, { name: 'error:Request failed', errorDetails: 'HTTP 402: Add credit at fluxrouter.ai/billing to continue.' }, runtime) },
  { site: 'GatewayBusyCard.tsx shortReason (gateway-busy-repeat.ts:32 lets advice through)', desktop: /Top up in Flux billing/,
    draw: store => chat(store, { name: 'error:Request refused', busy: { engine: 'Flux', reason: 'repeated', shortReason: 'Your plan is out of credit. Top up in Flux billing to continue.' } }, '[data-gateway-busy]') },
  { site: 'server/limit-continuation.ts:217 credit line (RuntimeErrorCard)', desktop: /Add credit to keep using Flux/,
    draw: store => chat(store, { name: 'error:Your Flux credit has run out. Add credit to keep using Flux. Your message is kept.' }, runtime) },
  { site: 'server/limit-continuation.ts:213 fluxRefusalLine planCap (RuntimeErrorCard)', desktop: /Upgrade/,
    draw: store => chat(store, { name: `error:${FLUX_REFUSAL_LINES.planCap}` }, runtime) },
  { site: 'server/drivers/acp/core.ts:879 (RuntimeErrorCard)', desktop: /Add credits in Flux Router/,
    draw: store => chat(store, { name: 'error:Flux Router is out of credits. Add credits in Flux Router, then try again, or pick another AI in Models & engines.' }, runtime) },
  { site: 'server/drivers/acp/core.ts:881 (RuntimeErrorCard)', desktop: /Add credit with your AI service/,
    draw: store => chat(store, { name: 'error:Your AI service says the account is out of credit. Add credit with your AI service, then try again, or pick another AI.' }, runtime) },
  { site: 'ModelRouteRow.tsx:29 Add credit -> flux.ferroxlabs.com (route-state.ts:125)', desktop: /Add credit/i,
    draw: async store => {
      shell(store);
      fixture.health = { flux: 'allowance-used-up', checkedAt: Date.now() };
      fixture.state = { ...initialState, bots: [], instances: [fuigo] };
      const app = mount(h('div', { 'data-route-host': '' }, h(ModelRouteRow, { engine: fuigo, manage: () => {} })));
      await settle();
      app.container.querySelector<HTMLButtonElement>('[data-route-fix]')?.click();
      const opened = (window.open as unknown as ReturnType<typeof vi.fn>).mock.calls.map(call => String(call[0])).join(' ');
      return `${app.container.textContent ?? ''} ${opened}`;
    } },
  { site: 'ModelRouteRow.tsx:29 Add credit on low credit (route-state.ts:129)', desktop: /Add credit/i,
    draw: async store => {
      shell(store);
      fixture.health = { flux: 'ok', checkedAt: Date.now(), fluxInfo: { spendPct: 99 } };
      fixture.state = { ...initialState, bots: [], instances: [fuigo] };
      const app = mount(h('div', { 'data-route-host': '' }, h(ModelRouteRow, { engine: fuigo, manage: () => {} })));
      await settle();
      app.container.querySelector<HTMLButtonElement>('[data-route-fix]')?.click();
      const opened = (window.open as unknown as ReturnType<typeof vi.fn>).mock.calls.map(call => String(call[0])).join(' ');
      return `${app.container.textContent ?? ''} ${opened}`;
    } },
  { site: 'shared/email-copy.ts:235 graceLine (BotEmailSection panel line)', desktop: /topped up/,
    draw: async store => {
      shell(store);
      fixture.emailBot = { botId: 'store-bot', botName: 'Fixture', state: 'grace', address: 'fixture@mail.invalid', chip: null, panelLine: EMAIL_OWNER_COPY.graceLine('Fixture'), failure: null, policy: 'ask', policyPending: false, dailyCap: false, trusted: [], blocked: [], activity: [], waiting: 0, pauseReason: null } satisfies EmailBotView;
      const app = mount(h(BotEmailSection, { bot: { id: 'store-bot', name: 'Fixture', threadId: 'store-thread' }, status: { kind: 'on', view: {} as never } }));
      await settle();
      const line = app.container.querySelector('[data-testid="bot-email-line"]');
      expect(line, 'panel line drawn').not.toBeNull();
      return line!.textContent ?? '';
    } },
  { site: 'shared/email-copy.ts:236 closingLine (BotEmailSection panel line)', desktop: /Top up/,
    draw: async store => {
      shell(store);
      fixture.emailBot = { botId: 'store-bot', botName: 'Fixture', state: 'closing', address: 'fixture@mail.invalid', chip: null, panelLine: EMAIL_OWNER_COPY.closingLine('2026-12-31T00:00:00Z'), failure: null, policy: 'ask', policyPending: false, dailyCap: false, trusted: [], blocked: [], activity: [], waiting: 0, pauseReason: null } satisfies EmailBotView;
      const app = mount(h(BotEmailSection, { bot: { id: 'store-bot', name: 'Fixture', threadId: 'store-thread' }, status: { kind: 'on', view: {} as never } }));
      await settle();
      const line = app.container.querySelector('[data-testid="bot-email-line"]');
      expect(line, 'panel line drawn').not.toBeNull();
      return line!.textContent ?? '';
    } },
  { site: 'shared/email-copy.ts:291 addCredit as fluxLine (BotEmailSettings.tsx:75 stub)', desktop: /Add credit to use email/,
    draw: async store => {
      shell(store);
      const app = mount(h(BotEmailSection, { bot: { id: 'store-bot', name: 'Fixture', threadId: 'store-thread' }, status: { kind: 'flux-line', line: FLUX_EMAIL_ANSWER_COPY.addCredit } }));
      await settle();
      expect(app.container.textContent, 'stub drawn').not.toBe('');
      return app.container;
    } },
  { site: 'shared/email-copy.ts:291 addCredit as fluxLine (BotEmailReadout.tsx:38)', desktop: /Add credit to use email/,
    draw: async store => {
      shell(store);
      const app = mount(h(BotEmailReadoutView, { status: { kind: 'flux-line', line: FLUX_EMAIL_ANSWER_COPY.addCredit }, fluxReady: true, chief: 'Fixture' }));
      await settle();
      const shown = app.container.querySelector<HTMLElement>('[data-testid="bot-email-readout"]');
      expect(shown, 'readout drawn').not.toBeNull();
      return shown!;
    } },
  { site: 'shared/email-copy.ts:291 addCredit as reasonLine (BotEmailSettings.tsx:253)', desktop: /Add credit to use email/,
    draw: async store => {
      shell(store);
      const view = { removing: [], ...structuredClone(homeFixtures.homeView), reasonLine: FLUX_EMAIL_ANSWER_COPY.addCredit } as never;
      const app = mount(h(BotEmailAccountCard, { status: { kind: 'on', view } }));
      await settle();
      expect(app.container.querySelector('[data-testid="bot-email-account"], [data-testid="bot-email-reason"]') ?? app.container.firstElementChild, 'card drawn').not.toBeNull();
      return app.container;
    } },
  { site: 'shared/email-copy.ts:236 closingLine as an owner row (EmailKeepRemove.tsx:150, server/email/owner-view.ts:121)', desktop: /Top up/,
    draw: async store => {
      shell(store);
      const view = structuredClone(homeFixtures.homeView) as { rows: Array<Record<string, unknown>> };
      for (const row of view.rows) row.threadId = row.botId ? `thread-${String(row.botId)}` : 'email-owner';
      view.rows[0]!.line = EMAIL_OWNER_COPY.closingLine('2026-12-31T00:00:00Z');
      const app = mount(h(EmailKeepRemoveSection, { client: createHttpEmailKeepRemoveClient(async () => view) }));
      await settle();
      const shown = app.container.querySelector<HTMLElement>('[data-testid="email-row-line"]');
      expect(shown, 'owner row drawn').not.toBeNull();
      return app.container;
    } },
  { site: 'server/tts/xai-speech.ts:93 (POST /api/tts/speak 502, lib/tts voiceFailure, VoicePicker.tsx:333 the shown voice error)', desktop: /Add credits with xAI/,
    draw: async store => {
      shell(store);
      // The voice page's Play on an xAI voice: /api/tts/prepare readies the sample, then /api/tts/speak fails as the server
      // answers it when xAI says 402 (xai-speech.ts:93 throws, server/index.ts /api/tts/speak sends 502 { error }).
      fixture.voices = [{ id: 'fixture-voice', label: 'Fixture voice', provider: 'xai' }];
      fixture.state = { ...initialState, config: { tts: { configured: true, ready: true, voice: '', provider: 'xai', available: { flux: false, xai: true, elevenlabs: false, system: false } } } as never };
      vi.stubGlobal('fetch', vi.fn(async (url: string) => String(url).includes('/api/tts/speak')
        ? new Response(JSON.stringify({ error: 'Your xAI account is out of credits. Add credits with xAI, then try again.' }), { status: 502, headers: { 'Content-Type': 'application/json' } })
        : new Response(JSON.stringify({ ready: true, utterances: ['Hello there.'] }), { headers: { 'Content-Type': 'application/json' } })));
      const app = mount(h(VoiceSettings, { bot: { ...botOf({}), voiceProvider: 'xai' } as Bot, onPatch: () => {} }));
      await settle();
      const play = app.container.querySelector<HTMLButtonElement>('button[aria-label="Play Fixture voice"]');
      expect(play, 'Play button drawn').not.toBeNull();
      play!.click();
      await settle();
      const shown = app.container.querySelector<HTMLElement>('[role="alert"]');
      expect(shown?.textContent, 'voice error drawn').toMatch(/^Couldn't play Fixture voice\./);
      return shown!;
    } },
];

it.each(ROWS.map(row => [row.site, row] as const))('store app, %s: no buying words and no Flux page', async (_site, row) => {
  const shown = await row.draw(true);
  const text = typeof shown === 'string' ? shown : shown.textContent ?? '';
  const links = typeof shown === 'string' ? [] : [...shown.querySelectorAll('a[href]')].map(a => a.getAttribute('href') ?? '');
  expect(links.filter(href => FLUX_PAGE.test(href)), row.site).toEqual([]);
  expect(text, row.site).not.toMatch(BUYING);
  if (row.storeKeeps) expect(text, `${row.site}: the existing pick-another-AI line is drawn`).toContain(row.storeKeeps());
});

it.each(ROWS.map(row => [row.site, row] as const))('desktop, %s: the same saved words are drawn as they were', async (_site, row) => {
  const shown = await row.draw(false);
  expect(typeof shown === 'string' ? shown : shown.textContent ?? '', row.site).toMatch(row.desktop);
});

// A line that sells nothing is drawn as it is in the store app too (a gate that blanks every line is not a fix); "needs payment"
// names what happened and stays, as ProviderErrorCard.test.ts and RuntimeErrorCard.test.ts already require.
it.each([
  ['a local engine error', 'error:The local model runner stopped. Please upgrade the runner, then retry.', 'The local model runner stopped. Please upgrade the runner, then retry.'],
  ['a payment fact with a top-up pointer', 'error:Your AI service needs payment or account access. Top up at the billing page.', 'Your AI service needs payment or account access.'],
] as const)('store app, %s keeps every sentence that sells nothing', async (_what, name, kept) => {
  const shown = await chat(true, { name }, runtime);
  expect(shown.textContent).toContain(kept);
});

// The card's own advice is translated: a German store app gets no "add credit to your Flux plan" in German either.
it('store app in German: the Flux payment card gives the existing pick-another-AI step, not the translated top-up advice', async () => {
  await setLocale('de');
  try {
    const advice = t('providerError.named.fluxPayment.resolution');
    expect(advice, 'German pack loaded').toMatch(/Guthaben/);
    const shown = await chat(true, { name: 'error:Payment required', providerError: flux('payment') }, '[data-provider-lead]');
    expect(shown.textContent).not.toContain(advice);
    expect(shown.textContent).toContain(t('providerError.unavailable.resolution'));
  } finally { await setLocale('en'); }
});

// Needs you (the Inbox) when Flux's allowance is used up (ASTRA precheck r3 pass 2): the store app's own Flux card said
// "...or you add more". By key, so every language: the store app draws the existing wait-or-pick-another line instead, and the
// engine-need detail "Add more Flux allowance" is drawn nowhere in the Inbox (Inbox.tsx draws the Flux card in its place).
const inbox = async (store: boolean) => {
  shell(store);
  fixture.health = { flux: 'allowance-used-up', engines: [], checkedAt: Date.now() };
  fixture.state = { ...initialState, bots: [], instances: [fuigo] };
  const app = mount(h(Inbox, { door: true, initialView: 'decisions', onOpen: () => {}, onClose: () => {} } as never));
  await settle();
  const card = app.container.querySelector<HTMLElement>('[data-needs-flux]');
  expect(card, 'Flux card drawn').not.toBeNull();
  return { card: card!, page: app.container.textContent ?? '' };
};
it.each(['en', 'de'] as const)('store app (%s): the Inbox Flux card names no adding more allowance', async code => {
  await setLocale(code);
  try {
    const { card, page } = await inbox(true);
    expect(card.textContent).not.toContain(t('ux.l2b.flux.detail'));
    expect(page).not.toContain(t('ux.l2b.health.need.fluxUsedUp'));
    expect(card.textContent).toContain(t('ux.l2b.health.doc.engineLimit.step'));
  } finally { await setLocale('en'); }
});
it('desktop: the Inbox Flux card keeps its words', async () => {
  const { card } = await inbox(false);
  expect(card.textContent).toContain(t('ux.l2b.flux.detail'));
});

it.each([
  ['store app', 'not_funded', null],
  ['browser', 'not_funded', FLUX_EMAIL_ANSWER_COPY.addCredit],
  ['store app', 'capacity', FLUX_EMAIL_ANSWER_COPY.full],
] as const)('ConnectionsPage on a phone (%s): enabled email, %s', async (surface, reason, expected) => {
  shell(surface === 'store app');
  fixture.state = initialState;
  fixture.emailStatus = {
    enabled: true, accountState: 'active', termsVersion: null, limits: {}, removing: [], rows: [],
    reasonLine: eligibilityLine(reason),
  };
  const app = mount(h(ConnectionsPage, { page: 'connections', mode: 'advanced', desktop: false, cloud: false, anchor: null }));
  await settle();
  const readout = app.container.querySelector('[data-testid="bot-email-readout"]');
  expect(readout?.textContent).toContain(EMAIL_OWNER_COPY.accountOnLine);
  if (!expected) expect(readout?.textContent).not.toMatch(BUYING);
  expect([...readout!.querySelectorAll(':scope > p')].map(p => p.textContent)).toEqual(
    expected ? [EMAIL_OWNER_COPY.accountOnLine, expected] : [EMAIL_OWNER_COPY.accountOnLine],
  );
});
