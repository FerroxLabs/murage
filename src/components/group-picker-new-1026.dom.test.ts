// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// 1.0.26 P01bs (Sean :33223): a new thread never waits for the room, in project rooms and ordinary team channels alike
// (server/index.ts POST /api/groups/:id/tasks; W-STORED-OFF-GATE new in server/project-lanes-1026.test.ts). The channel chat
// list must not hold New while the room works. The open row's delete keeps the room's hold: a channel's rows carry no busy of
// their own (server groupTaskReader sends none), so without it a working thread's delete would be offered and answered 409.
// Owners: TaskPicker + this witness = q1026-projon (r6 Medium (a) of q1026-projfix-core); rulings = MAIN.
import { act, createElement as h } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, installDOMHarness, mount, press, settle } from '../testing/dom-harness';
import { GroupTaskPicker } from './TaskPicker';
import type { AppState } from '../state/store';

const fixture = vi.hoisted(() => ({ state: undefined as unknown as AppState, dispatch: vi.fn(), api: vi.fn() }));
vi.mock('../state/store', async (actual) => ({
  ...(await actual<typeof import('../state/store')>()),
  useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }),
  useStoreActions: () => ({ dispatch: fixture.dispatch }),
  api: fixture.api,
}));
vi.mock('../lib/use-surface', async (actual) => ({ ...(await actual<typeof import('../lib/use-surface')>()), useDesktopSurface: () => false }));
const { initialState } = await vi.importActual<typeof import('../state/store')>('../state/store');

// A plain team channel while the room works (its bot speaks), as the server sends it: the rows carry no busy.
const now = Date.parse('2026-12-18T04:00:00Z');
const office = {
  id: 'office', name: 'Office', threadId: 'office-main', memberIds: ['ember'], working: true, busyBotId: 'ember',
  tasks: [
    { threadId: 'office-main', title: 'Open main', createdAt: now - 60_000 },
    { threadId: 'office-b', title: 'Other B', createdAt: now - 30_000 },
  ],
} as unknown as AppState['groups'][number];

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(async () => { cleanup(); await settle(); vi.clearAllMocks(); document.body.replaceChildren(); });

const button = (label: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find((b) => b.textContent?.includes(label));
async function openList() {
  fixture.state = { ...initialState, groups: [office] } as AppState;
  mount(h(GroupTaskPicker, { group: office })); await settle();
  await act(async () => { document.querySelector<HTMLButtonElement>('button[aria-label="Chat list"]')!.click(); }); await settle();
}

describe('1.0.26 P01bs: the channel chat list starts a new thread while another thread of the room works', () => {
  it('W-PICKER-NEW: New chat is enabled and starts a new channel thread while the room works', async () => {
    await openList();
    const create = button('New chat');
    expect(create?.disabled, 'New chat held by the room').toBe(false);
    await act(async () => { create!.click(); }); await settle();
    expect(fixture.dispatch.mock.calls.map(([action]) => action).filter((action) => action.type === 'newGroupTask')).toEqual([{ type: 'newGroupTask', groupId: 'office' }]);
  });

  it('W-PICKER-NEW-KEY: Mod+Shift+N starts a new channel thread while the room works', async () => {
    fixture.state = { ...initialState, groups: [office] } as AppState;
    mount(h(GroupTaskPicker, { group: office })); await settle();
    press('N', document, { ctrlKey: true, shiftKey: true }); await settle();
    expect(fixture.dispatch.mock.calls.map(([action]) => action).filter((action) => action.type === 'newGroupTask')).toEqual([{ type: 'newGroupTask', groupId: 'office' }]);
  });

  it('W-PICKER-DELETE-OPEN: while the room works, the open thread keeps its delete hold', async () => {
    await openList();
    fixture.api.mockResolvedValue({ savedFiles: 0, messages: 0 });
    const del = new Map<string, boolean>();
    for (const title of ['Open main', 'Other B']) {
      const row = document.querySelector<HTMLButtonElement>(`[aria-label="Actions for ${title}"]`)!;
      await act(async () => row.click());
      const remove = document.querySelector<HTMLButtonElement>('button[aria-label^="Delete"]')!;
      del.set(title, remove.getAttribute('aria-disabled') === 'true');
      await act(async () => remove.click());
      const confirm = document.querySelector(`[role="group"][aria-label="Delete ${title}?"]`);
      if (title === 'Open main') expect(confirm).toBeNull();
      else expect(confirm).not.toBeNull();
      press('Escape', remove);
      await settle();
    }
    expect(Object.fromEntries(del), 'delete per row').toEqual({ 'Open main': true, 'Other B': false });
  });
});
