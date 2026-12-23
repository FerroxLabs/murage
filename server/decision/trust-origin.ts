// Producer: TRUST-V2-a / MAIN decision lane; consumers: TRUST-V2-a/-c and WIN-GIT-BASH B4.
import { initiatorKindFor, readTurnPolicy } from './implementation.ts';
import type { Registration } from './types.ts';

export type TrustOrigin = {
  kind: 'owner-direct' | 'owner-routine-manual' | 'owner-routine-scheduled' | 'ineligible';
  level: Registration['level'];
  noLimits: boolean;
  authorityGeneration: string;
  threadId: string;
  botId: string;
};

/** MAIN-RULING :35078 Q2: the owner typed this turn on the owner's own surface. A linked owner's channel message is owner-direct for trust
 *  but a channel origin for the outbound secret check (refused like every channel). */
export function ownerTypedNow(q: { threadId: string; generation: string; botId: string }): boolean {
  try { return trustOriginNow(q).kind === 'owner-direct' && initiatorKindFor(q.generation)?.initiator.k === 'owner-typed'; } catch { return false; }
}

export function trustOriginNow(q: { threadId: string; generation: string; botId: string }): TrustOrigin {
  const fallback: TrustOrigin = { kind: 'ineligible', level: 'ask', noLimits: false,
    authorityGeneration: q.generation, threadId: q.threadId, botId: q.botId };
  try {
    const p = initiatorKindFor(q.generation);
    if (!p || p.generation !== q.generation || p.threadId !== q.threadId || p.botId !== q.botId) return fallback;
    const policy = readTurnPolicy(q);
    if (!policy) return fallback;
    const i = p.initiator;
    let kind: TrustOrigin['kind'] = 'ineligible';
    if (policy.actor === 'owner' && (i.k === 'owner-typed' || i.k === 'owner-channel-dm')) kind = 'owner-direct';
    else if (policy.actor === 'owner-routine' && (i.k === 'routine-run' || i.k === 'routine-wake')) {
      if (i.trigger === 'manual') kind = 'owner-routine-manual';
      else if (i.trigger === 'schedule') kind = 'owner-routine-scheduled';
    }
    return { ...fallback, kind, level: policy.level, noLimits: kind !== 'ineligible' && policy.permission.noLimits === true };
  } catch { return fallback; }
}

/** OVERREACH #8: whose folder-trust answer this is. The owner's own turn owns it at any access level; a routine run keeps the No limits
 * requirement (it has no one to ask), and every ineligible origin (a guest, another person, a stale turn) never owns it. */
export const folderTrustOwner = (o: TrustOrigin): boolean => o.kind === 'owner-direct' || folderTrustNoLimitsOwner(o);
/** The No limits fact alone (an owner or routine turn at No limits). It, not folderTrustOwner, is what lets a picked folder skip the card
 * AND take Murage's isolated configuration home: a turn below No limits keeps the owner's real home. */
export const folderTrustNoLimitsOwner = (o: TrustOrigin): boolean => o.kind !== 'ineligible' && o.noLimits;
