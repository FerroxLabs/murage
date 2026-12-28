// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// UI-14: after a restart a project holds only its newest threads. The Threads panel offers the rest.
import { act, createElement as h } from 'react';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { cleanup, installDOMHarness, mount, settle } from '../testing/dom-harness';
import { ProjectSidePanel } from './ProjectPage';
import { initialState, type Group } from '../state/store';

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), api: vi.fn(), group: {} as unknown }));
vi.mock('../state/store', async original => ({ ...await original<typeof import('../state/store')>(), useStore: () => ({ state: { ...initialState, groups: [fixture.group] }, dispatch: fixture.dispatch }), useStoreActions: () => ({ dispatch: fixture.dispatch }), api: fixture.api }));

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(async () => { cleanup(); await settle(); document.body.replaceChildren(); });

it('offers the older threads of a project and asks the server for them', async () => {
  const group = { id: 'g1', name: 'Fixture', threadId: 't1', members: [], defaultResponder: { kind: 'nobody' }, tasksTotal: 14, tasksOlder: 'cursor-1',
    tasks: [{ threadId: 't1', title: 'Main', createdAt: 2 }, { threadId: 't2', title: 'Newest', createdAt: 3 }] } as unknown as Group;
  fixture.group = group;
  fixture.api.mockImplementation(async () => ({ tasks: [], next: null }));
  mount(h(ProjectSidePanel, { group, members: [], project: null, tab: 'threads', onTab: vi.fn(), onSettings: vi.fn(), overlay: false, onClose: vi.fn() }));
  await settle();
  const older = [...document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Show older');
  expect(older).toBeTruthy();
  await act(async () => { older!.click(); });
  await settle();
  expect(fixture.api.mock.calls.map(call => String(call[0])).join(' ')).toContain('cursor-1');
});
