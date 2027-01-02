// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// Mount the real transcript and model picker; only external I/O and unrelated
// composer/call surfaces are replaced. No production app or data is contacted.
import { act, createElement as h } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, installDOMHarness, mount, settle } from '../testing/dom-harness';
import { initialState, type AppState, type Bot } from '../state/store';
import { ChatView } from './ChatView';

const fixture = vi.hoisted(() => ({
  state: {} as AppState, dispatch: vi.fn(), refreshInstances: vi.fn(async () => {}),
  api: vi.fn(async () => ({ connections: [], outcomes: [], items: [] })),
}));
vi.mock('@/state/store', async original => ({
  ...await original<typeof import('../state/store')>(),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch, refreshInstances: fixture.refreshInstances }),
  useStoreActions: () => ({ dispatch: fixture.dispatch }),
  useStoreSelector: (select: (state: AppState) => unknown) => select(fixture.state),
  useStoreSnapshot: () => () => fixture.state,
  api: fixture.api,
}));
vi.mock('./Composer', () => ({ Composer: () => null }));
vi.mock('./DesktopCapabilities', () => ({ useDesktopCapabilities: () => ({ capabilities: {}, ready: true }) }));
vi.mock('./CallControls', () => ({ CallBarStrip: () => null, CallOverlaySlot: () => null, CallOverlay: () => null, CallButton: () => null, CallStatus: () => null }));
// Keep the actual ModelPicker, including its event listener and lazy dialog.
vi.mock('./ChatHeader', async () => {
  const { ModelPicker } = await import('./ModelPicker');
  return { ChatHeader: ({ bot }: { bot: Bot }) => h(ModelPicker, { bot }) };
});

let restore: () => void;
let bot: Bot;
const exportDiagnostics = vi.fn(async () => ({ ok: true }));
beforeAll(() => {
  restore = installDOMHarness();
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value() {} });
});
afterAll(() => { restore(); Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo'); });
beforeEach(() => {
  vi.clearAllMocks();
  window.matchMedia = vi.fn().mockImplementation((media: string) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { headers: { 'Content-Type': 'application/json' } })));
  Object.defineProperty(window, 'muragebox', { configurable: true, value: { exportDiagnostics } });
  bot = {
    id: 'busy-bot', name: 'Fixture', threadId: 'busy-thread', color: 'blue',
    title: 'Fixture', description: '', notifications: false, unread: false, activity: 'idle', busy: false, tasks: [], modelSelection: { instanceId: 'fuigo-fixture', model: 'flux-auto' },
    messages: [
      { id: 'kept-message', at: 1, role: 'user', kind: 'text', text: 'Keep these exact words' },
      { id: 'refusal', at: 2, role: 'bot', kind: 'activity', tool: { name: 'error:Request refused', ok: false,
        busy: { engine: 'Fuigo', reason: 'repeated', shortReason: 'capacity unavailable' } } },
    ],
  };
  fixture.state = { ...initialState, bots: [bot], instances: [] };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); Reflect.deleteProperty(window, 'muragebox'); });

async function openChat() {
  const app = mount(h(ChatView, { bot }));
  await settle();
  expect(app.container.querySelectorAll('[data-gateway-busy="repeated"]')).toHaveLength(1);
  return app;
}
async function click(app: ReturnType<typeof mount>, selector: string) {
  const button = app.container.querySelector<HTMLButtonElement>(selector);
  expect(button, selector).not.toBeNull();
  await act(async () => { button!.click(); });
  await settle();
}
it('Try again replays the kept message through ChatView without changing the selected AI', async () => {
  const app = await openChat();
  expect(fixture.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'editMessage' }));
  await click(app, '[data-gateway-send-again]');
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: 'editMessage', botId: bot.id, threadId: bot.threadId, messageId: 'kept-message', text: 'Keep these exact words' });
  expect(fixture.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'updateBot' }));
  expect(fixture.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'setModel' }));
  expect(exportDiagnostics).not.toHaveBeenCalled();
});
it('Use another AI opens the existing model picker without changing selection or retrying', async () => {
  const app = await openChat();
  expect(document.querySelector('[role="dialog"][data-model-picker-content]')).toBeNull();
  await click(app, '[data-gateway-choose-ai]');
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(document.querySelector('[role="dialog"][data-model-picker-content]')).not.toBeNull();
  expect(fixture.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'editMessage' }));
  expect(fixture.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'updateBot' }));
  expect(fixture.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'setModel' }));
  expect(exportDiagnostics).not.toHaveBeenCalled();
});
it('Get help opens About at Diagnostics and exports the report once', async () => {
  const app = await openChat();
  expect(exportDiagnostics).not.toHaveBeenCalled();
  await click(app, '[data-gateway-help]');
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: 'toggleAppSettings', open: true, section: 'about', anchor: 'diagnostics-heading' });
  expect(exportDiagnostics).toHaveBeenCalledTimes(1);
});
it('Get help still navigates to Diagnostics when the native export bridge is absent', async () => {
  Reflect.deleteProperty(window, 'muragebox');
  const app = await openChat();
  await click(app, '[data-gateway-help]');
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: 'toggleAppSettings', open: true, section: 'about', anchor: 'diagnostics-heading' });
});
it('a Diagnostics export rejection is surfaced through the existing error state', async () => {
  exportDiagnostics.mockRejectedValueOnce(new Error('Report could not be saved'));
  const app = await openChat();
  await click(app, '[data-gateway-help]');
  expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'error', message: 'Report could not be saved' }));
});
it.each(['busy', 'older'] as const)('a %s refusal cannot retry the wrong turn', async kind => {
  if (kind === 'busy') bot.busy = true;
  else bot.messages.push({ id: 'newer', at: 3, role: 'user', kind: 'text', text: 'New turn' });
  const app = await openChat();
  expect(app.container.querySelector('[data-gateway-send-again]')).toBeNull();
  expect(app.container.querySelector('[data-gateway-choose-ai]')).not.toBeNull();
});

it.each([false, true])('H145 H1: lapsed Standard shows one plain line (completion patch: %s)', async patched => {
  bot.modelSelection.model = 'flux-standard';
  bot.messages[1]!.tool = {
    name: "error: That model isn't on your plan",
    ok: false,
    ...(patched ? { busy: { engine: 'Flux', reason: 'planLocked' } } : {}),
  };
  const app = mount(h(ChatView, { bot }));
  await settle();
  const planLine = [...app.container.querySelectorAll('[role="status"]')]
    .filter(node => node.textContent === "That model isn't on your plan");
  expect(planLine).toHaveLength(1);
  expect(app.container.querySelector('[data-gateway-busy], [data-gateway-send-again], [role="alert"]')).toBeNull();
  expect(app.container.textContent).toContain('Keep these exact words');
  expect(fixture.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'editMessage' }));
});

it.each([false, true])('a plan refusal after a step shows the warning once (completion patch: %s)', async patched => {
  const line = "That model isn't on your plan. The steps so far already ran, so ask only for what's left.";
  bot.messages[1]!.tool = { name: `error: ${line}`, ok: false, ...(patched ? { busy: { engine: 'Flux', reason: 'planLocked' } } : {}) };
  const app = mount(h(ChatView, { bot }));
  await settle();
  expect([...app.container.querySelectorAll('[role="status"]')].map(node => node.textContent)).toContain(line);
  expect(app.container.querySelector('[data-gateway-busy], [data-gateway-send-again], [role="alert"]')).toBeNull();
});

it('a budget refusal with completed steps keeps its own words before a card update', async () => {
  const line = "This key has reached its spending limit. Raise it in your Flux dashboard, or switch keys in Settings. The steps so far already ran, so ask only for what's left.";
  bot.messages[1]!.tool = { name: `error: ${line}`, ok: false, providerError: {
    provider: 'flux-router', kind: 'payment', httpStatus: 402, fluxBudget: true, fluxDecision: { reason: 'keyBudget', action: 'STOP', wait: '-' },
  } };
  const app = mount(h(ChatView, { bot }));
  await settle();
  expect(app.container.textContent).toContain(line);
});

it('a refused key after a step has run still says, on its card, to ask only for what is left', async () => {
  const row = (name: string) => ({ id: 'refusal', at: 2, role: 'bot', kind: 'activity', tool: { name, ok: false, busy: { engine: 'Flux', reason: 'keyBlocked' } } }) as Bot['messages'][number];
  const line = 'error: This Flux Router key is blocked. Contact support@fluxrouter.ai. Your message is kept.';
  for (const [name, said] of [[`${line} The steps so far already ran, so ask only for what's left.`, 1], [line, 0]] as const) {
    bot.messages = [bot.messages[0]!, row(name)];
    const app = mount(h(ChatView, { bot }));
    await settle();
    expect(app.container.querySelector('[data-gateway-busy="keyBlocked"]')).not.toBeNull();
    expect((app.container.textContent ?? '').split("so ask only for what's left").length - 1).toBe(said);
    cleanup();
  }
});

it.each([
  ['no_first_response', 'Fuigo did not start answering within 2 minutes. Flux Router may be out of reach. Try again in a moment.'],
  ['rpc_error', 'The engine could not finish this request.'],
])('Retry after %s queues the saved routine once and shows progress immediately', async (_reason, message) => {
  Object.assign(bot.messages[0]!, {
    routineRunPrompt: { routineName: 'Report', trigger: 'schedule' },
    automation: { kind: 'schedule', routineId: 'report' },
  });
  bot.messages[1]!.tool = { name: 'error: ' + message, ok: false };
  const app = mount(h(ChatView, { bot }));
  await settle();
  const retry = [...app.container.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Retry');
  expect(retry).toBeDefined();
  await act(async () => { retry!.click(); });
  const actions = fixture.dispatch.mock.calls.map(([action]) => action).filter(action => ['editMessage', 'runRoutine'].includes(action.type));
  expect(actions).toEqual([expect.objectContaining({ type: 'runRoutine', routineId: 'report' })]);
  expect(app.container.textContent).toContain('Starting routine');
  expect(app.container.textContent).not.toContain('Routine started');
  expect(retry!.isConnected && !retry!.disabled).toBe(false);
  await act(async () => { actions[0].settled.resolve(); });
  expect(app.container.textContent).toContain('Routine started');
});

it('a reopened Retry shows the existing queued run', async () => {
  Object.assign(bot.messages[0]!, {
    routineRunPrompt: { routineName: 'Report', trigger: 'manual', runId: 'original' },
    automation: { kind: 'manual', routineId: 'report' },
  });
  bot.messages[1]!.tool = { name: 'error: The engine could not finish this request.', ok: false };
  for (let i = 0; i < 2; i++) {
    const app = mount(h(ChatView, { bot }));
    await settle();
    const retry = [...app.container.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Retry');
    await act(async () => { retry!.click(); });
    const action = fixture.dispatch.mock.calls.map(([a]) => a).filter(a => a.type === 'runRoutine').at(-1);
    expect(action.retryOf).toBe('original');
    await act(async () => { action.settled.resolve({ id: 'existing', routineName: 'Report', status: 'queued' }); });
    expect(app.container.textContent).toContain('Report is queued');
    expect(app.container.textContent).not.toContain('Routine started');
    cleanup();
  }
});

it.each(['chat', 'missing id', 'busy', 'older'] as const)('Retry cannot start the wrong routine for %s', async kind => {
  if (kind !== 'chat') Object.assign(bot.messages[0]!, {
    routineRunPrompt: { routineName: 'Report', trigger: 'manual' },
    automation: { kind: 'manual', routineId: kind === 'missing id' ? undefined : 'report' },
  });
  bot.messages[1]!.tool = { name: 'error: The engine could not finish this request.', ok: false };
  if (kind === 'busy') bot.busy = true;
  if (kind === 'older') bot.messages.push({ id: 'later', at: 3, role: 'user', kind: 'text', text: 'New turn' });
  const app = mount(h(ChatView, { bot }));
  await settle();
  const retry = [...app.container.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Retry');
  if (kind === 'chat') {
    expect(retry).toBeDefined();
    await act(async () => { retry!.click(); });
    expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'editMessage', messageId: 'kept-message' }));
  } else expect(retry).toBeUndefined();
  expect(fixture.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'runRoutine' }));
});

it.each([false, true])('draws the missing messaging notice with Tool calls %s', async showToolCalls => {
  fixture.state.config = { features: { showToolCalls, skillRecorder: false } } as AppState["config"];
  const name = "Murage couldn't use the messaging other bots for this reply.";
  bot.messages[1]!.tool = { name: "Read a file", ok: true };
  bot.messages.push({ id: "answer", at: 3, role: "bot", kind: "text", text: "Report ready" },
    { id: "missing", at: 4, role: "bot", kind: "activity", tool: { name, ok: false, notice: true } });
  const app = mount(h(ChatView, { bot }));
  await settle();
  expect(app.container.textContent).toContain("Murage couldn't message other bots for this reply.");
  if (!showToolCalls) expect(app.container.textContent).not.toContain("Read a file");
});

it('Stop on the line that waits to send again names the run working now, and no run when none works', async () => {
  const row = bot.messages[1];
  row.tool!.busy = { engine: 'Fuigo', reason: 'busy', retryAt: Date.now() + 60_000 };
  const stops: unknown[] = [];
  for (const [busy, turnStartedAt] of [[false, null], [true, 11], [true, 22]] as const) {
    Object.assign(bot, { busy, turnStartedAt, activity: busy ? 'working' : 'idle' });
    const app = mount(h(ChatView, { bot: { ...bot } }));
    await settle();
    await click(app, '[data-gateway-busy-stop]');
    stops.push(fixture.dispatch.mock.calls.map(([action]) => action).filter(action => action.type === 'interrupt').at(-1));
    cleanup();
  }
  expect(stops).toEqual([undefined, 11, 22].map(turnStartedAt => ({ type: 'interrupt', botId: bot.id, threadId: bot.threadId, queueIds: [], turnStartedAt })));
});
