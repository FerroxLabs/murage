// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
import { act, StrictMode, createElement as h, type ReactNode } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, gate, installDOMHarness, mount, press, settle } from '../testing/dom-harness';
import { permissionModeOf } from "../lib/permission-mode";
import { activeTrapCount, openLayers } from '../lib/focus-trap';
import { LazyOverlay, type LoadedLayerProps } from './LazyOverlay';
import { HireBotDialog } from './hire/HireBotDialog';
import { NewFromTemplateDialog } from './NewFromTemplateDialog';
import NewProjectDialog from './NewProjectDialog';
import { TeamSettingsDialog } from './TeamSettingsDialog';
import { initialState } from '../state/store';
const fixture = vi.hoisted(() => ({ state: {} as Record<string, unknown>, crash: false, desktop: false, dispatch: vi.fn(), api: vi.fn() }));
vi.mock('../state/store', async original => ({ ...await original<typeof import('../state/store')>(), useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }), api: fixture.api }));
vi.mock('../lib/use-surface', () => ({ useDesktopSurface: () => fixture.desktop, useSurfaceState: () => ({ desktop: false, confirmed: true }) }));
let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => { fixture.state = { ...initialState }; fixture.crash = false; fixture.desktop = false; fixture.dispatch.mockReset(); fixture.api.mockReset().mockRejectedValue(new Error("isolated unavailable data")); });
afterEach(async () => { cleanup(); await settle(); expect(activeTrapCount()).toBe(0); document.body.replaceChildren(); vi.restoreAllMocks(); });
const cases: Array<[string, (lifecycle: LoadedLayerProps) => ReactNode]> = [
  ['hire', lifecycle => h(HireBotDialog, { layerLifecycle: lifecycle, onClose: lifecycle.dismiss })],
  ['template', lifecycle => h(NewFromTemplateDialog, { layerLifecycle: lifecycle, kind: 'bot', onClose: lifecycle.dismiss, onBlank: vi.fn(), onOpenFile: vi.fn(), onCreated: vi.fn() })],
  ['project', lifecycle => h(NewProjectDialog, { layerLifecycle: lifecycle, onClose: lifecycle.dismiss })],
  ['team', lifecycle => h(TeamSettingsDialog, { layerLifecycle: lifecycle, section: 'Fixture', focus: 'rename', onClose: lifecycle.dismiss })],
];
it.each(cases.flatMap(([name, render]) => [false, true].flatMap(cold => [false, true].map(inert => ({ name, render, cold, inert })))))('R22-RETURN: actual $name cold=$cold inert=$inert', async ({ name, render, cold, inert }) => {
  const b = document.createElement('button'), fallback = document.createElement('button'); fallback.dataset.focusFallback = ''; document.body.append(b, fallback); b.focus();
  const returned = vi.fn(); (inert ? fallback : b).addEventListener('focus', returned);
  const chunk = gate<{ lifecycle: LoadedLayerProps }>(); const Child = ({ lifecycle }: { lifecycle: LoadedLayerProps }) => render(lifecycle);
  let app: ReturnType<typeof mount>; const close = vi.fn(() => app.unmount());
  app = mount(h(LazyOverlay, { name, kind: 'dialog', covers: 'while-loading', fallback: null, onDismiss: close, onRetry: chunk.retry, children: (lifecycle: LoadedLayerProps) => cold ? h(chunk.Component, { lifecycle }) : h(Child, { lifecycle }) }));
  let cover: string | undefined;
  if (cold) { cover = openLayers()[0].id; expect(document.querySelector('#murage-layer-host [data-layer-surface]')).not.toBeNull(); expect(document.activeElement?.textContent).toContain('Close'); await chunk.resolve(Child); }
  await settle(); expect(activeTrapCount()).toBe(1); if (cover) expect(openLayers()[0].id).not.toBe(cover); expect(returned).not.toHaveBeenCalled();
  if (inert) b.setAttribute('inert', '');
  press('Escape'); await settle(); expect(close).toHaveBeenCalledOnce(); expect(document.activeElement).toBe(inert ? fallback : b); expect(returned).toHaveBeenCalledOnce();
});
it.each(cases)('R23-H3: actual %s crash/retry makes no intermediate opener return', async (name, render) => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const b = document.createElement('button'); document.body.append(b); b.focus(); const returned = vi.fn(); b.addEventListener('focus', returned);
  const chunk = gate<{ lifecycle: LoadedLayerProps }>();
  const Child = ({ lifecycle }: { lifecycle: LoadedLayerProps }) => { if (fixture.crash) throw new Error('fixture render crash'); return render(lifecycle); };
  let app: ReturnType<typeof mount>; const close = vi.fn(() => app.unmount());
  const tree = () => h(LazyOverlay, { name, kind: 'dialog', covers: 'while-loading', fallback: null, onDismiss: close, onRetry: chunk.retry, children: (lifecycle: LoadedLayerProps) => h(chunk.Component, { lifecycle }) });
  app = mount(tree()); await chunk.resolve(Child); await settle(); const child = openLayers()[0].id;
  fixture.crash = true; app.rerender(tree()); await settle(); expect(activeTrapCount()).toBe(1); expect(openLayers()[0].id).not.toBe(child); expect(returned).not.toHaveBeenCalled();
  fixture.crash = false; const retry = Array.from(document.querySelectorAll('button')).find(b => /try again|retry/i.test(b.textContent ?? ''))!; act(() => retry.click()); await settle(); await chunk.resolve(Child); await settle(); expect(returned).not.toHaveBeenCalled();
  press('Escape'); await settle(); expect(close).toHaveBeenCalledOnce(); expect(returned).toHaveBeenCalledOnce(); expect(document.activeElement).toBe(b);
});
// Astra r3 Medium 7: "Today and Done open Hire" was a source pin. The Done card's actual Hire row opens the actual
// Hire sheet, which starts in the job box and returns to that row's button on Escape.
it('R5-M7: actual Done card Hire row opens Hire in the job box and Escape returns to the row', async () => {
  const card = await import('./FirstRunNextCard');
  mount(h(card.FirstRunNextCard, { bot: { id: 'b', name: 'Fixture bot' } as never }));
  const hire = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(node => node.textContent?.trim() === 'Hire a bot')!;
  expect(hire).toBeDefined();
  const returned = vi.fn(); hire.addEventListener('focus', returned);
  act(() => { hire.focus(); hire.click(); });
  returned.mockClear();
  for (let tries = 0; tries < 200 && !document.querySelector('#hire-bot-job'); tries++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
  expect(document.activeElement).toBe(document.querySelector('#hire-bot-job'));
  expect(openLayers()[0].name).toBe('hire-bot');
  press('Escape'); await settle();
  expect(activeTrapCount()).toBe(0); expect(document.activeElement).toBe(hire); expect(returned).toHaveBeenCalledOnce();
});

it("distinguishes a new bot's default from a disabled permission flag", async () => {
  expect(permissionModeOf({ autoApprove: false, fullAccess: false } as never)).toBe("ask");
  fixture.desktop = true;
  await chooser("bot");
  typeJob("Chase invoices");
  expect(document.querySelector("#hire-bot-level")?.textContent).toContain("Full access");
});

it.each([
  ["full", "Full access"], ["ask", "Ask"], ["auto", "Auto"], ["no-limits", "No limits"],
] as const)("hire describes the owner's %s default without promising approval", async (permissionLevel, expected) => {
  fixture.desktop = true;
  fixture.state.config = { newBots: { permissionLevel } };
  await openHire();
  typeJob("Chase invoices");
  const name = document.querySelector<HTMLInputElement>("#hire-bot-name")!.value;
  expect(document.querySelector("#hire-bot-level")?.textContent?.trim()).toBe(
    `${name} starts on ${expected}. You can change this in ${name}'s settings.`);
});

it("hire respects a No limits Chief even with a lower new-bot default", async () => {
  fixture.desktop = true;
  fixture.state.config = { newBots: { permissionLevel: "ask" } };
  fixture.state.bots = [{ name: "Lead", chiefOfStaff: true, chiefScope: "workspace", autoApprove: true, fullAccess: true, noLimits: true }];
  await openHire();
  typeJob("Chase invoices");
  expect(document.querySelector("#hire-bot-level")?.textContent).toContain("starts on No limits.");
});

it.each([
  [{ autoApprove: false }, "Full access"],
  [{ autoApprove: false, permissionExplicit: true }, "Ask"],
  [{ autoApprove: true }, "Auto"],
] as const)("hire without a saved default uses the owner's starting level for %j", async (flags, expected) => {
  fixture.desktop = true;
  fixture.state.config = {};
  fixture.state.bots = [{ name: "Lead", chiefOfStaff: true, chiefScope: "workspace", ...flags }];
  await openHire();
  typeJob("Chase invoices");
  expect(document.querySelector("#hire-bot-level")?.textContent).toContain(`starts on ${expected}.`);
});

it("Hire withholds the owner's default from a demo guest", async () => {
  fixture.state.config = { profile: { name: "", email: "" }, newBots: { permissionLevel: "full" } };
  fixture.state.bots = [{ name: "Lead", chiefOfStaff: true, chiefScope: "workspace", autoApprove: true, fullAccess: true }];
  await openHire();
  typeJob("Chase invoices");
  expect(document.querySelector("#hire-bot-job")).not.toBeNull();
  expect(document.body.textContent).not.toMatch(/Full access|No limits|starts on/);
  expect(document.querySelector("#hire-bot-job")?.getAttribute("aria-describedby")).toBe("hire-bot-short");
});

it("Hire keeps the default for a paired owner", async () => {
  fixture.state.config = { profile: { subject: "owner" }, newBots: { permissionLevel: "auto" } };
  await openHire();
  typeJob("Chase invoices");
  expect(document.querySelector("#hire-bot-level")?.textContent).toContain("starts on Auto.");
});

const findButton = (text: string) => Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes(text));
function typeJob(value: string) {
  const field = document.activeElement as HTMLInputElement;
  act(() => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function chooser(kind: 'bot' | 'team') {
  fixture.api.mockResolvedValue({ teams: [
    { slug: 'invoice', name: 'Invoice Chaser', category: 'Money', summary: 'Chases invoices', members: 1, skills: [] },
    { slug: 'sales', name: 'Pipeline', category: 'Sell', summary: 'Runs sales', members: 3, skills: [] },
  ] });
  const props = { kind, onBlank: vi.fn(), onOpenFile: vi.fn(), onCreated: vi.fn(), onClose: vi.fn() };
  mount(h(NewFromTemplateDialog, props));
  await settle();
  return props;
}

it('hires from the same field that finds templates and keeps the job on refusal', async () => {
  const { onClose } = await chooser('bot');
  typeJob('Chase invoices');
  expect(fixture.dispatch).not.toHaveBeenCalled();
  const hire = findButton('Hire Juno');
  expect(hire).toBeDefined();
  act(() => hire!.click());
  expect(fixture.dispatch).toHaveBeenCalledOnce();
  const action = fixture.dispatch.mock.calls[0][0];
  expect(action).toMatchObject({ type: 'newBot', profile: { name: 'Juno', description: 'Chase invoices' } });
  act(() => action.onSettled(new Error('Workspace full')));
  expect(onClose).not.toHaveBeenCalled();
  expect(document.querySelector<HTMLInputElement>('#hire-bot-job')?.value).toBe('Chase invoices');
  expect(findButton('Hire Juno')?.disabled).toBe(false);
});

it('offers a preview before adding a match and restores the Library and file tiles on clear', async () => {
  await chooser('bot');
  typeJob('Chase invoices');
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 250)); });
  expect(findButton('Preview')).toBeDefined();
  expect(findButton('Open a file')).toBeUndefined();
  expect(findButton('Browse the Library')).toBeDefined();
  expect(findButton('Start blank')).toBeDefined();
  typeJob('');
  expect(findButton('Open a file')).toBeDefined();
  expect(findButton('Hire this bot')?.disabled).toBe(true);
  act(() => findButton('Browse the Library')!.click());
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: 'showTeamLibrary', view: 'bots' });
});

it('builds a team only on request in the Chief’s own chat and keeps the manual choice', async () => {
  fixture.state.bots = [{ id: 'lead', name: 'Fern', chiefOfStaff: true, chiefScope: 'workspace', threadId: 'desk' }];
  const { onClose } = await chooser('team');
  expect(findButton('Build this team')?.disabled).toBe(true);
  typeJob('Run my sales pipeline');
  expect(findButton('Pick from my bots')).toBeDefined();
  expect(fixture.dispatch).not.toHaveBeenCalled();
  act(() => findButton('Build this team')!.click());
  expect(fixture.dispatch).toHaveBeenCalledOnce();
  const action = fixture.dispatch.mock.calls[0][0];
  expect(action).toMatchObject({ type: 'send', botId: 'lead', threadId: 'desk', text: expect.stringContaining('Run my sales pipeline') });
  expect(onClose).not.toHaveBeenCalled();
  act(() => action.onSent());
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: 'select', id: 'lead' });
  expect(onClose).toHaveBeenCalledOnce();
});

it('lets a direct hire start blank or open a file without switching dialogs', async () => {
  fixture.api.mockResolvedValue({ teams: [] });
  mount(h(HireBotDialog, { onClose: vi.fn() }));
  await settle();
  expect(findButton('Start blank')).toBeDefined();
  act(() => findButton('Open a file')!.click());
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: 'showTeamLibrary', tab: 'import' });
});

it('validates the job, ignores composing Enter and submits the edited profile only once', async () => {
  const { onClose, onBlank } = await chooser('bot');
  typeJob('hi');
  press('Enter');
  expect(fixture.dispatch).not.toHaveBeenCalled();
  typeJob('Send invoices');
  press('Enter', document.activeElement!, { isComposing: true });
  expect(fixture.dispatch).not.toHaveBeenCalled();
  const field = document.activeElement!;
  const name = document.querySelector<HTMLInputElement>('#hire-bot-name')!;
  act(() => name.focus());
  typeJob('Lime');
  press('Enter', field);
  press('Enter', field);
  expect(fixture.dispatch).toHaveBeenCalledOnce();
  const action = fixture.dispatch.mock.calls[0][0];
  expect(action.profile).toEqual({ name: 'Lime', description: 'Send invoices' });
  expect(field.hasAttribute('readonly')).toBe(true);
  expect(findButton('Browse the Library')).toBeUndefined();
  act(() => findButton('Start blank')!.click());
  expect(onBlank).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  act(() => action.onSettled(null));
  expect(onClose).toHaveBeenCalledOnce();
});

it('ignores a late hire settlement after dismissal even under effect replay', async () => {
  const close = vi.fn();
  const app = mount(h(StrictMode, null, h(HireBotDialog, { onClose: close })));
  await settle();
  typeJob('Send invoices');
  press('Enter');
  const first = fixture.dispatch.mock.calls[0][0];
  act(() => first.onSettled(new Error('Please try again')));
  expect(document.querySelector('[data-hire-bot]')?.textContent).toContain('Please try again');
  act(() => findButton('Hire Juno')!.click());
  const retry = fixture.dispatch.mock.calls[1][0];
  press('Escape');
  app.unmount();
  act(() => retry.onSettled(null));
  expect(close).toHaveBeenCalledOnce();
});

it('a topic opens only matching Library entries and Back cancels a late preview', async () => {
  const { onCreated } = await chooser('bot');
  act(() => findButton('Money')!.click());
  expect(findButton('Invoice Chaser')).toBeDefined();
  expect(findButton('Pipeline')).toBeUndefined();
  act(() => findButton('Invoice Chaser')!.click());
  act(() => findButton('Back')!.click());
  await settle();
  expect(findButton('All topics')).toBeDefined();
  expect(onCreated).not.toHaveBeenCalled();
  act(() => findButton('All topics')!.click());
  act(() => findButton('All ')!.click());
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: 'showTeamLibrary', view: 'bots' });
});

it('does not send a team brief to a hidden Chief or a different bot', async () => {
  fixture.state.bots = [
    { id: 'hidden', name: 'Fern', chiefOfStaff: true, chiefScope: 'workspace', hidden: true, threadId: 'desk' },
    { id: 'other', name: 'Maple', threadId: 'other' },
  ];
  const { onBlank } = await chooser('team');
  typeJob('Run my sales pipeline');
  press('Enter');
  expect(fixture.dispatch).not.toHaveBeenCalled();
  expect(findButton('Build this team')?.disabled).toBe(true);
  act(() => findButton('Pick from my bots')!.click());
  expect(onBlank).toHaveBeenCalledOnce();
});

it.each([409, 422])('keeps template guard %i in the preview and limits consent to a warning', async status => {
  const { onCreated } = await chooser('bot');
  act(() => findButton('Money')!.click());
  const manifest = { format: 'murage.team', version: 2, team: { name: 'Invoice Chaser', members: [{ name: 'Fern' }] } };
  fixture.api.mockResolvedValueOnce(manifest);
  act(() => findButton('Preview')!.click());
  await settle();
  expect(fixture.api).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ method: 'POST' }));
  const refusal = { status, body: { scan: { findings: [], blocked: status === 422, reviewRequired: status === 409 } } };
  fixture.api.mockRejectedValueOnce(refusal);
  act(() => findButton('Create')!.click());
  await settle();
  expect(findButton('Create')?.disabled).toBe(true);
  expect(onCreated).not.toHaveBeenCalled();
  const consent = document.querySelector<HTMLInputElement>('input[type=checkbox]');
  if (status === 422) {
    expect(consent).toBeNull();
    expect(document.querySelector('[role=alert]')?.textContent).toBeTruthy();
    return;
  }
  expect(consent).not.toBeNull();
  act(() => consent!.click());
  fixture.api.mockResolvedValueOnce({ bots: [] });
  act(() => findButton('Create')!.click());
  await settle();
  expect(fixture.api).toHaveBeenLastCalledWith(expect.stringContaining('acknowledgeWarnings=1'), expect.objectContaining({ method: 'POST', body: JSON.stringify(manifest) }));
  expect(onCreated).toHaveBeenCalledOnce();
});

async function openHire() {
  fixture.api.mockResolvedValue({ teams: [] });
  mount(h(HireBotDialog, { onClose: vi.fn() }));
  await settle();
}

it('keeps the job and remaining matches across Library browsing without hiring', async () => {
  const teams = ['Invoices', 'Billing', 'Payments', 'Collections'].map(name =>
    ({ name, slug: name, category: 'Money', summary: 'Chase invoices', members: 1, skills: [] }));
  fixture.api.mockResolvedValue({ teams });
  fixture.state.bots = [{ name: 'Invoices' }];
  const props = { kind: 'bot' as const, onBlank: vi.fn(), onOpenFile: vi.fn(), onCreated: vi.fn(), onClose: vi.fn() };
  mount(h(NewFromTemplateDialog, props));
  await settle();
  typeJob('Chase invoices');
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 250)); });
  expect(document.body.textContent).toContain('You have this');
  expect(findButton('Collections')).toBeUndefined();
  act(() => findButton('Show all matches')!.click());
  expect(findButton('Collections')).toBeDefined();
  act(() => findButton('Browse the Library')!.click());
  expect(findButton('Money')).toBeDefined();
  expect(findButton('Hire Juno')?.disabled).toBe(true);
  act(() => findButton('Money')!.click());
  act(() => findButton('All topics')!.click());
  act(() => findButton('Back')!.click());
  expect(document.querySelector<HTMLInputElement>('#hire-bot-job')?.value).toBe('Chase invoices');
  expect(findButton('Collections')).toBeDefined();
  expect(fixture.dispatch).not.toHaveBeenCalled();
  expect(props.onClose).not.toHaveBeenCalled();
});

it('keeps selected team members and the lead when a long roster is filtered', async () => {
  const { NewTeamDialog } = await import('./NewTeamDialog');
  fixture.state.bots = ['Moss', 'Lime', 'Sky', 'Blue', 'Spruce', 'Oak', 'Fern', 'Ash', 'Ivy'].map(name =>
    ({ id: name, name, modelSelection: { instanceId: 'local' } }));
  mount(h(NewTeamDialog, { onClose: vi.fn(), onDone: vi.fn() }));
  await settle();
  const search = document.querySelector<HTMLInputElement>('[aria-label="Find a bot"]');
  expect(search).not.toBeNull();
  const member = (name: string) => document.querySelector<HTMLInputElement>(`[data-bot-picker-row="${name}"]`);
  act(() => member('Moss')!.click());
  act(() => search!.focus());
  typeJob('lIM');
  expect(member('Moss')).toBeNull();
  expect(document.querySelector('select')?.textContent).toContain('Moss');
  act(() => member('Lime')!.click());
  act(() => search!.focus());
  typeJob('');
  expect(member('Moss')?.checked).toBe(true);
  expect(member('Lime')?.checked).toBe(true);
});

it('1C1 Escape keeps this account’s job and name until creation or clearing', async () => {
  const account = (subject: string) => { fixture.state.config = { profile: { subject } }; };
  const job = () => document.querySelector<HTMLInputElement>('#hire-bot-job')!;
  const name = () => document.querySelector<HTMLInputElement>('#hire-bot-name')!;
  account('first');
  const dialog = await chooser('bot');
  job().focus(); typeJob('Prepare a report');
  name().focus(); typeJob('Fern');
  press('Escape'); await settle();
  expect(dialog.onClose).toHaveBeenCalledOnce();
  cleanup();
  account('second'); await chooser('bot');
  expect(job().value).toBe('');
  cleanup();
  account('first'); await chooser('bot');
  expect([job().value, name()?.value]).toEqual(['Prepare a report', 'Fern']);
  act(() => findButton('Hire Fern')!.click());
  act(() => fixture.dispatch.mock.calls.at(-1)![0].onSettled(null));
  cleanup(); await chooser('bot');
  expect(job().value).toBe('');
  job().focus(); typeJob('Prepare a report'); typeJob('');
  cleanup(); await chooser('bot');
  expect(job().value).toBe('');
});
