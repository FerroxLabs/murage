// @vitest-environment jsdom
// SU07 (SWEEP-1210 uideadend): a routine whose bot was deleted stays under Paused routines. Before the fix its row
// offered only Resume (always "The assigned bot no longer exists") and Edit; now it says the bot was deleted and has Delete.
import { act, createElement as h } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, installDOMHarness, mount, settle } from '../testing/dom-harness';
import { PausedList } from './RoutineCalendarPage';
import { initialState } from '../state/store';
import type { Routine } from '../lib/routines';
import type { Bot, Group } from '../state/store';

const fixture = vi.hoisted(() => ({ state: {} as Record<string, unknown>, dispatch: vi.fn(), api: vi.fn() }));
vi.mock('../state/store', async original => ({ ...await original<typeof import('../state/store')>(), useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }), api: fixture.api }));
vi.mock('../lib/use-surface', () => ({ useDesktopSurface: () => true, useSurfaceState: () => ({ desktop: true, confirmed: true }) }));
vi.mock('./DesktopCapabilities', () => ({ useDesktopCapabilities: () => ({ capabilities: { host: { platform: 'linux' } }, ready: true }) }));

const base = { prompt: 'Fixture task', target: 'bot', runOn: 'ember', enabled: false, schedule: { type: 'daily', time: '09:00', weekdays: [1, 2, 3, 4, 5] }, durationMinutes: 30, nextRunAt: null, createdAt: 1, updatedAt: 1 } as const;
const orphan = { ...base, id: 'orphan', botId: 'deleted-bot', name: 'Weekly report' } as unknown as Routine;
const kept = { ...base, id: 'kept', botId: 'dax', name: 'Morning check' } as unknown as Routine;
const roomless = { ...base, id: 'roomless', botId: 'dax', name: 'Team standup', target: 'room-goal', groupId: 'deleted-room' } as unknown as Routine;
const leaderless = { ...base, id: 'leaderless', botId: 'deleted-bot', name: 'Launch plan', target: 'room-goal', groupId: 'launch-room' } as unknown as Routine;
const groups = [{ id: 'launch-room', name: 'Launch', memberIds: ['dax'] }] as unknown as Group[];
const bots = [{ id: 'dax', name: 'Dax' }] as unknown as Bot[];
let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => { fixture.api.mockReset().mockResolvedValue({ ok: true }); fixture.dispatch.mockReset(); fixture.state = { ...initialState, routines: [orphan, kept] }; });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const row = (name: string) => [...document.querySelectorAll('[role="dialog"] div')].find((el) => el.className.includes('rounded-xl') && el.textContent?.includes(name))!;
const buttons = (el: Element) => [...el.querySelectorAll('button')].map((b) => b.textContent);

describe('SU07 Paused routines of a deleted bot', () => {
  it('the orphan row says its bot was deleted and offers Delete; a live bot keeps Resume and Edit', async () => {
    mount(h(PausedList, { routines: [orphan, kept, roomless, leaderless], bots, groups, onClose: vi.fn(), onEdit: vi.fn(), onOpenRoom: vi.fn() }));
    await settle();
    expect(row('Weekly report').textContent).toContain('Its bot was deleted');
    expect(buttons(row('Weekly report')), 'SU07 an orphan routine offers Delete, not a Resume that always fails; Edit can pick another bot').toEqual(['Delete', 'Edit']);
    expect(buttons(row('Morning check'))).toEqual(['Resume', 'Edit']);
    expect(row('Team standup').textContent).toContain('Its channel was deleted');
    expect(buttons(row('Team standup')), 'SU07 a room goal whose room was deleted offers Delete too').toEqual(['Delete', 'Edit']);
    expect(buttons(row('Launch plan')), 'SU07 a room goal whose coordinator bot was deleted offers Delete too').toEqual(['Channel', 'Delete', 'Edit']);
    expect(row('Launch plan').textContent).toContain('Its bot was deleted');
  });
  // r2 M3: Delete asks first, like the routine's own Delete. Each case finds Delete itself, so a build without it reaches the check.
  const pressDelete = async (answer: boolean) => {
    mount(h(PausedList, { routines: [orphan, kept, roomless, leaderless], bots, groups, onClose: vi.fn(), onEdit: vi.fn(), onOpenRoom: vi.fn() }));
    await settle();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(answer);
    const remove = [...row('Weekly report').querySelectorAll('button')].find((b) => b.textContent === 'Delete');
    await act(async () => { remove?.click(); });
    await settle();
    return confirm;
  };
  it('Delete on the orphan row asks first', async () => {
    const confirm = await pressDelete(false);
    expect(confirm, 'SU07 Delete on the orphan row asks first').toHaveBeenCalledWith('Delete “Weekly report”?');
  });
  it('Cancel on the orphan Delete confirm deletes nothing (guard: a build without Delete deletes nothing either)', async () => {
    await pressDelete(false);
    expect(fixture.api, 'SU07 Cancel on the orphan Delete confirm deletes nothing').not.toHaveBeenCalled();
  });
  it('OK on the orphan Delete confirm deletes the routine', async () => {
    await pressDelete(true);
    expect(fixture.api, 'SU07 OK deletes the orphan routine').toHaveBeenCalledWith('/api/routines/orphan', { method: 'DELETE' });
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: 'routineDeleted', routineId: 'orphan' });
  });
});
