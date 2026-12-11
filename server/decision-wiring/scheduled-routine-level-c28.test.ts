// SPDX-License-Identifier: AGPL-3.0-or-later
// c28 (S5, Sean 11-12 ruling): a routine the owner scheduled keeps the level the owner picked.
// Owners: judge side (decisionLiveLevel, routineTurnApproval) = MAIN wiring; this witness = q1025-c28.
// Driven through the real index.ts decision functions (decisionNoLimitsOrigin -> decisionLiveLevel),
// then through the approval listener's routineTurnApproval with that registered level (index.ts approval ingress).
// Webhooks and runs with no live owner keep their outside edge.
import { afterEach, expect, it } from 'vitest';
import { wiring, wiringCallArg } from './fixture.ts';
import { applyResolvedRoutineCeilings, applyRoutinePermissionMode, botPermissionMode, effectiveRoutinePermissionMode, routineTurnApproval } from '../routine-permissions.ts';
import { permissionsForNoLimitsOrigin, noLimitsAppliesTo } from '../no-limits-origin.ts';
import { installPermissionInheritance, permissionsForOrigin } from '../permission-inheritance.ts';
import { hasNoLimits, type AutoApprover } from '../auto-approve.ts';

let restore: (() => void) | undefined;
afterEach(() => { restore?.(); restore = undefined; });

const LEGACY_FULL = { autoApprove: true, fullAccess: true, permissionRev: 0 };
const UNMARKED_NO_LIMITS = { autoApprove: true, fullAccess: true, noLimits: true };

function judge(bot: AutoApprover, at: { trigger?: 'schedule' | 'manual'; liveOwner?: boolean; webhook?: boolean; ceiling?: string } = {}) {
  const profile = { ...bot, threadId: 'bot-thread' };
  const initiator = at.webhook ? { k: 'webhook' }
    : { k: 'routine-run', form: 'run', sourceRunId: 'run', sourceBotId: 'bot', recipientGeneration: 'g', trigger: at.trigger ?? 'schedule' };
  const { decisionLiveLevel } = wiring(['validDecisionRoutine', 'decisionRoutineLive', 'decisionNoLimitsOrigin', 'decisionLiveLevel'], {
    routines: { runById: (id: string) => id === 'run' ? { id: 'run', botId: 'bot', triggerSource: at.trigger ?? 'schedule' } : undefined, routineRunForThread: () => ({ runId: 'run' }) },
    currentTurnRoutineRunId: () => 'run', store: { bot: () => profile },
    threadHumanPrincipal: (thread: string) => ({ personId: thread === 'bot-thread' && at.liveOwner === false ? 'someone-else' : 'workspace-owner' }),
    isWorkspaceOwner: (p: { personId?: string }) => p?.personId === 'workspace-owner',
    routineRunLevel: () => at.ceiling ? { routineId: 'r', mode: at.ceiling, alwaysAllow: [], executing: true } : null,
    routineWakeByTurn: new Map(), routinePeerSources: new Map(), projectRoomRoutineCeiling: () => undefined,
    routineConversationMode: () => null, admittedRoutineCeilings: new Map(),
    applyResolvedRoutineCeilings, effectiveRoutinePermissionMode, permissionsForNoLimitsOrigin, hasNoLimits, noLimitsAppliesTo, permissionsForOrigin, botPermissionMode,
  });
  const level = decisionLiveLevel({ generation: 'g', botId: 'bot', threadId: 't', roomOwnerOnly: true, initiator }, profile);
  // The approval listener judges the call on the registered level (index.ts: applyRoutinePermissionMode(asker, registration.level)).
  const { mode } = routineTurnApproval({ bot: applyRoutinePermissionMode(profile, level), speaker: applyRoutinePermissionMode(profile, level), run: null,
    tool: 'Bash', summary: 'touch notes.txt', context: { unattended: true, automated: true, routineLevel: true, fullAccessOrigin: 'routine' } });
  return { level, mode };
}

// SITES.md rows: one per judge site the scheduled routine passes through.
it.each([
  ['S1 no-limits-origin.ts:13 via index.ts decisionLiveLevel: a scheduled routine of a Full access bot', LEGACY_FULL, 'full'],
  ['S2 no-limits-origin.ts:27 via index.ts decisionLiveLevel: a scheduled routine of a No limits bot with no level marker', UNMARKED_NO_LIMITS, 'unlimited'],
] as const)('c28 %s is judged at the level the owner picked', (_row, bot, expected) => {
  restore = installPermissionInheritance(() => false);
  const scheduled = judge(bot);
  expect(scheduled.level).toBe(expected);
  expect(scheduled.mode).toBe(expected);
  // Same as the run the owner starts by hand (owner-routine), which base already kept.
  expect(judge(bot, { trigger: 'manual' })).toEqual(scheduled);
});

it('c28 a level the owner set lower still wins: an explicit Auto bot and an Auto routine ceiling', () => {
  restore = installPermissionInheritance(() => false);
  expect(judge({ autoApprove: true, permissionExplicit: true }).level).toBe('auto');
  expect(judge(LEGACY_FULL, { ceiling: 'auto' }).level).toBe('auto');
});

it.each([
  ['a webhook run', { webhook: true }],
  ['a routine with no live owner (unattended)', { liveOwner: false }],
] as const)('c28 outside edge kept: %s of a legacy Full access bot stays at Ask', (_row, at) => {
  restore = installPermissionInheritance(() => false);
  expect(judge(LEGACY_FULL, at).level).toBe('ask');
});

// S3: the app child guard's No limits answer for an owner thread with no live turn policy (index.ts wireAppChildGuard noLimits)
// reads the bot's stored level through noLimitsAppliesTo('routine', ...), the same deleted no-limits-origin.ts:27 line.
function childGuardNoLimits(bot: Record<string, unknown> | null, owner = true) {
  const noLimits = wiringCallArg('wireAppChildGuard', 'noLimits', {
    isWorkspaceOwner: (p: { personId?: string }) => p?.personId === 'workspace-owner',
    threadHumanPrincipal: () => ({ personId: owner ? 'workspace-owner' : 'someone-else' }),
    readTurnPolicy: () => undefined, serviceThreadNoLimitsPolicy: () => undefined,
    peerContactSettings: () => bot, noLimitsAppliesTo,
  });
  return noLimits({ threadId: 'bot-thread', botId: 'bot' });
}

it('c28 S3 no-limits-origin.ts:27 via index.ts wireAppChildGuard noLimits: an owner thread of a No limits bot with no level marker keeps No limits', () => {
  restore = installPermissionInheritance(() => false);
  expect(childGuardNoLimits(UNMARKED_NO_LIMITS)).toBe(true);
  // Controls: another person's thread and a bot below No limits stay refused.
  expect(childGuardNoLimits(UNMARKED_NO_LIMITS, false)).toBe(false);
  expect(childGuardNoLimits(LEGACY_FULL)).toBe(false);
});

function decisionGlobals(profile: Record<string, unknown>, at: { trigger?: 'schedule' | 'manual'; liveOwner?: boolean; ceiling?: string }) {
  return {
    routines: { runById: (id: string) => id === 'run' ? { id: 'run', botId: 'bot', triggerSource: at.trigger ?? 'schedule' } : undefined, routineRunForThread: () => ({ runId: 'run' }) },
    currentTurnRoutineRunId: () => 'run', store: { bot: () => profile },
    threadHumanPrincipal: (thread: string) => ({ personId: thread === 'bot-thread' && at.liveOwner === false ? 'someone-else' : 'workspace-owner' }),
    isWorkspaceOwner: (p: { personId?: string }) => p?.personId === 'workspace-owner',
    routineRunLevel: () => at.ceiling ? { routineId: 'r', mode: at.ceiling, alwaysAllow: [], executing: true } : null,
  };
}

// S4: the service turn's No limits fact (index.ts startTurn -> servicePermissions.bindServiceTurn facts callback) judges a
// scheduled routine (origin 'routine') on the stored bot record through noLimitsAppliesTo, the same deleted :27 line.
function serviceTurnNoLimits(bot: Record<string, unknown>, at: { ceiling?: string; guest?: boolean } = {}) {
  const profile = { ...bot, threadId: 'bot-thread' };
  const globals = { ...decisionGlobals(profile, at), applyResolvedRoutineCeilings, effectiveRoutinePermissionMode, hasNoLimits, noLimitsAppliesTo };
  const { decisionNoLimitsOrigin } = wiring(['validDecisionRoutine', 'decisionRoutineLive', 'decisionNoLimitsOrigin'], globals);
  const initiator = at.guest ? { k: 'guest' }
    : { k: 'routine-run', form: 'run', sourceRunId: 'run', sourceBotId: 'bot', recipientGeneration: 'g', trigger: 'schedule' };
  const facts = wiringCallArg('servicePermissions.bindServiceTurn', '4', {
    ...globals, decisionNoLimitsOrigin, bot: { id: 'bot' }, threadId: 'bot-thread', opts: undefined, inheritedRoutine: undefined,
    peerContactSettings: () => profile, dispatchProvenance: { generation: 'g', botId: 'bot', threadId: 'bot-thread', roomOwnerOnly: true, initiator },
    directOwnerAudience: true, turnAudienceIsOwner: () => true, ownerSurfacesByThread: new Map(),
  });
  return facts();
}

it('c28 S4 no-limits-origin.ts:27 via index.ts bindServiceTurn facts: a scheduled routine of a No limits bot with no level marker keeps No limits', () => {
  restore = installPermissionInheritance(() => false);
  const facts = serviceTurnNoLimits(UNMARKED_NO_LIMITS);
  expect(facts.origin).toBe('routine');
  expect(facts.noLimits).toBe(true);
  // Controls: a lower routine ceiling the owner set, and a guest's turn, stay below No limits.
  expect(serviceTurnNoLimits(UNMARKED_NO_LIMITS, { ceiling: 'auto' }).noLimits).toBe(false);
  expect(serviceTurnNoLimits(UNMARKED_NO_LIMITS, { guest: true }).noLimits).toBe(false);
});
