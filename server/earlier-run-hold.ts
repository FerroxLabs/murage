// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// H98, Cloud half. A turn an EARLIER server run answered but whose engine close that run never confirmed keeps its 'release' owed
// (send-attempt-state.ts turn_cleanup_owed), and every waiting line of its chat stays held. owed-reboot.ts frees it only when the COMPUTER
// restarted since, which on a Cloud home a crash or a Restart Murage does not do. There ONE question answers it for every chat at once: have
// all turn scopes that were in murage-turns.slice when this server started ended (cloud-process-hooks.ts cloudEarlierRunCheck)? The lines are
// freed only after that positive answer. The desktop's own check is earlier-engines.ts. No check installed: nothing here runs.
import type { CleanupEffect } from "./send-attempt-state.ts";

export type EarlierRunAnswer = "gone" | "alive" | "unclear";
export interface EarlierRunCheck {
  /** gone: no engine of an earlier run is left; alive: one still runs; unclear: it could not be read (held, asked again). */
  answer(): Promise<EarlierRunAnswer>;
}

let installed: EarlierRunCheck | undefined;
export function setEarlierRunCheck(check: EarlierRunCheck | undefined): void { installed = check; }

const CHECK_MS = 5_000;
/** One answer of the installed check: a throw, a timeout or anything else is unclear. */
export async function earlierRunAnswer(): Promise<EarlierRunAnswer> {
  if (!installed) return "unclear";
  const check = installed;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer = await Promise.race([
      check.answer(),
      new Promise<unknown>(resolve => { timer = setTimeout(() => resolve("timeout"), CHECK_MS); timer.unref?.(); }),
    ]);
    return answer === "gone" || answer === "alive" ? answer : "unclear";
  } catch { return "unclear"; } finally { clearTimeout(timer); }
}

/** Timers (ms); tests may shorten them. */
export const earlierRunTimers = { aliveMs: 1_000, unclearMs: 2_000, boundMs: 30_000, afterBoundMs: 30_000 };
const sleep = (ms: number): Promise<void> => new Promise(resolve => { setTimeout(resolve, ms).unref?.(); });

/** Reads the owed releases now, before this server admits any work (they are an earlier run's). The returned boot step waits for "gone", then
 * frees each once and wakes the queues; `free` retries its own failed write. Past the bound it says so once in the log, wakes the queues
 * once so that a chat with something waiting tells its owner (index.ts releaseOver), and keeps asking. */
export function prepareEarlierRunRelease(pending: () => CleanupEffect[]):
  ((free: (release: CleanupEffect) => void, wake: () => void) => Promise<void>) | undefined {
  if (!installed) return undefined;
  let releases: CleanupEffect[] = [];
  try { releases = pending(); } catch { /* fail closed: held, never rescanned after admission */ }
  return async (free, wake) => {
    if (!releases.length) return;
    const since = Date.now();
    for (let said = false; ;) {
      const answer = await earlierRunAnswer();
      if (answer === "gone") break;
      const late = Date.now() - since >= earlierRunTimers.boundMs;
      if (late && !said) {
        said = true;
        console.error(`[ops-alert] [earlier-engine] ${releases.length} chat(s) held answer=${answer}`);
        wake();
      }
      await sleep(late ? earlierRunTimers.afterBoundMs : answer === "alive" ? earlierRunTimers.aliveMs : earlierRunTimers.unclearMs);
    }
    console.log(`[earlier-engine] ${releases.length} chat(s) an earlier run left owed: its engines have ended, freed`);
    for (const release of releases.splice(0)) free(release);
    wake();
  };
}
