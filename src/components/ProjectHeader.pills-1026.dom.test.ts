// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// 1.0.26 top pill bar overhaul (UI-SIDEBAR-PILLS-1222 section B, MAIN-RULING r173): mounted on the real ProjectHeader
// with fixture data. The status pill names its state for the stylesheet and says only its word (the dot is drawn, not
// typed); the folder, settings and panel controls carry drawn icons instead of emoji glyphs; the search field has its
// own magnifier; and the members' faces and "<lead> answers" are one button that opens Members.
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, createElement as h } from 'react';
import { cleanup, installDOMHarness, mount, press, settle } from '../testing/dom-harness';
import { GroupCallButton } from './CallControls';
import { ProjectHeader, ProjectStarters } from './ProjectPage';
import { initialState, type Bot, type Group } from '../state/store';
import type { ProjectRead } from '../lib/project-client';

vi.mock('../state/store', async original => ({ ...await original<typeof import('../state/store')>(), useStore: () => ({ state: initialState, dispatch: vi.fn() }), useStoreActions: () => ({ dispatch: vi.fn() }), api: vi.fn(async () => ({})) }));

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(async () => { cleanup(); await settle(); document.body.replaceChildren(); });

const members = [{ id: 'b1', name: 'Ember' }, { id: 'b2', name: 'Draft Partner' }, { id: 'b3', name: 'Review Partner' }] as Bot[];
const room = (over: Partial<Group> = {}) => ({
  id: 'g1', name: 'Fixture Project', cwd: '/fixture/work/fixture-project', threadId: 't1', working: false,
  tasks: [{ threadId: 't1', title: 'Main' }], defaultResponder: { kind: 'member', botId: 'b1' }, ...over,
}) as unknown as Group;
const project = (runState: string, needsYou = 0) => ({ settings: { leadBotId: 'b1', runState }, strip: { needsYou } }) as unknown as ProjectRead;

async function open(group: Group, read: ProjectRead | null, onSettings = vi.fn()) {
  mount(h(ProjectHeader, { group, project: read, members, panelOpen: true, onSettings, onContext: vi.fn(), onTogglePanel: vi.fn() }));
  await settle();
  return document.querySelector<HTMLElement>('header')!;
}

describe('project top pill bar (1.0.26 overhaul)', () => {
  it.each([
    ['working', room({ working: true }), project('running'), 'Working'],
    ['waiting', room(), project('running', 2), 'Waiting for you'],
    ['paused', room(), project('paused'), 'Paused'],
    ['idle', room(), project('running'), 'Idle'],
  ])('the %s status pill names its state and says only its word', async (state, group, read, word) => {
    const bar = await open(group, read);
    const pill = bar.querySelector<HTMLElement>('[data-status]');
    expect(pill?.getAttribute('data-status')).toBe(state);
    expect(pill?.textContent).toBe(word);
    expect(pill?.getAttribute('aria-live')).toBe('polite');
  });

  it('arrows reach folded Call and Tab returns to the thread menu button', async () => {
    vi.stubGlobal('muragebox', {});
    try {
      const group = room();
      mount(h(ProjectHeader, { group, project: project('running'), members, panelOpen: false, onSettings: vi.fn(),
        onContext: vi.fn(), onTogglePanel: vi.fn(), tools: h(GroupCallButton, { group, members }) }));
      const trigger = document.querySelector<HTMLButtonElement>('button[aria-label="Thread menu"]')!;
      await act(async () => trigger.click());
      const call = document.querySelector<HTMLButtonElement>('[role="menu"] [data-testid="call-button-g1"]')!;
      expect(call).toBeTruthy();
      press('End');
      press('ArrowDown');
      expect(document.activeElement).toBe(call);
      press('Tab');
      expect(document.activeElement).toBe(trigger);
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
    } finally { vi.unstubAllGlobals(); }
  });

  it('the folder control shows a drawn folder icon and names the full path, and opens Context', async () => {
    const onContext = vi.fn();
    mount(h(ProjectHeader, { group: room(), project: project('running'), members, panelOpen: false, onSettings: vi.fn(), onContext, onTogglePanel: vi.fn() }));
    await settle();
    const chip = document.querySelector<HTMLButtonElement>('header button[aria-label="fixture-project"]')!;
    expect(chip).not.toBeNull();
    expect(chip.querySelector('svg')).not.toBeNull();
    expect(chip.title).toBe('/fixture/work/fixture-project');
    chip.click();
    expect(onContext).toHaveBeenCalledTimes(1);
  });

  it('settings and the panel toggle are drawn icons with their names, not emoji glyphs', async () => {
    const bar = await open(room(), project('running'));
    for (const name of ['Project settings', 'Toggle side panel']) {
      const button = bar.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;
      expect(button.querySelector('svg')).not.toBeNull();
      expect(button.title).toBe(name === 'Project settings' ? name : 'Threads and context');
    }
    expect(bar.querySelector('button[aria-label="Toggle side panel"]')!.getAttribute('aria-pressed')).toBe('true');
  });

  it('the search field carries its own magnifier inside the field', async () => {
    const bar = await open(room(), project('running'));
    await act(async () => bar.querySelector<HTMLButtonElement>('button[aria-label="Search this project"]')!.click());
    const input = bar.querySelector<HTMLInputElement>('input[type="search"]')!;
    expect(input.parentElement!.querySelector(':scope > svg')).not.toBeNull();
  });

  it('the members and "<lead> answers" are one button that opens Members', async () => {
    const onSettings = vi.fn();
    const bar = await open(room(), project('running'), onSettings);
    const team = [...bar.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.includes('Ember answers'))!;
    expect(team).not.toBeNull();
    expect(team.querySelectorAll('[data-pill-face]').length).toBe(members.length);
    // no second, loose row of faces outside the button
    expect(bar.querySelectorAll('[data-pill-face]').length).toBe(members.length);
    expect(team.querySelector('b')?.textContent).toBe('Ember answers');
    team.click();
    expect(onSettings).toHaveBeenCalledWith('members');
  });

  it('the Main pill says where you are and keeps the whole sentence', async () => {
    await open(room({ threadId: 'project-g1', tasks: [{ threadId: 't2', title: 'Fixture thread' }, { threadId: 'project-g1', title: 'Main' }] } as Partial<Group>), project('running'));
    const crumb = document.querySelector<HTMLElement>('nav[aria-label]')!;
    expect(crumb.querySelector('[aria-label="Project threads"]')?.textContent).toContain('Main');
    expect(crumb.querySelector('button')?.title).toContain('Main · Ember coordinates · 1 other thread');
  });

  it('a narrow bar may hide the folder and team words, so each button keeps its name and the team lists its members', async () => {
    const bar = await open(room(), project('running'));
    const folder = bar.querySelector<HTMLButtonElement>('button[aria-label="fixture-project"]');
    expect(folder?.getAttribute('aria-label')).toBe('fixture-project');
    const team = [...bar.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent?.includes('Ember answers'));
    expect(team?.getAttribute('aria-label')).toBe('Ember answers');
    expect(team?.getAttribute('title')).toBe('Ember answers · Ember, Draft Partner, Review Partner');
  });

  it('a starter sentence keeps its wrapping chip (regression guard: the pills are single-line, starters are not)', async () => {
    mount(h(ProjectStarters, { group: room(), starters: ['Summarise what changed in the fixture project this week and list the open questions'] }));
    await settle();
    const starter = document.querySelector<HTMLButtonElement>('section button')!;
    expect(starter.className).not.toContain('whitespace-nowrap');
    expect(starter.className).toContain('min-h-8');
  });
});

it("shows the conversation allowance only where it applies", async () => {
  const read = project("running");
  read.settings.mode = "conversation";
  await open(room(), read);
  expect(document.body.textContent).toContain("12 team steps or 60 minutes");
  cleanup();
  read.settings.mode = "ongoing";
  await open(room(), read);
  expect(document.body.textContent).not.toContain("12 team steps or 60 minutes");
});
