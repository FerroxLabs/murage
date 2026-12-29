// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A message waits because the engine of an earlier run was never seen to close (designs projects-cards-1, SPEC section 3).
// "Check and continue" looks again. It asks the engine; it never reads an end from silence, because then two runs would write
// into one chat. It sends nothing itself: a run that is proven over is given up, and the chat's own queue, which sends each
// message once, does the rest.

export type EarlierRunState = "ended" | "running" | "unknown";
/** What the engine of the run says: it is over, it is still there, or it does not say. */
export type EngineSays = "gone" | "there" | "unknown";

export interface EarlierRunLook {
  /** Does an earlier run still keep this chat's waiting messages? */
  holds: () => boolean;
  engine: () => EngineSays;
  /** Gives the run up exactly as its own close would have. Asked only after "gone". */
  release: () => void | Promise<void>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** The window has to know within 10 s, the request's own time included. */
export const EARLIER_RUN_CHECK_MS = 8_000;
/** An engine that is just closing closes within this; only one that is still there after it is "still going". */
export const EARLIER_RUN_CLOSING_MS = 1_500;
const LOOK_EVERY_MS = 250;

export async function checkEarlierRun(look: EarlierRunLook): Promise<EarlierRunState> {
  const now = look.now ?? Date.now;
  const sleep = look.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const started = now();
  for (;;) {
    if (!look.holds()) return "ended";
    const says = look.engine();
    if (says === "gone") {
      await look.release();
      return look.holds() ? "unknown" : "ended";
    }
    const spent = now() - started;
    if (says === "there" && spent >= EARLIER_RUN_CLOSING_MS) return "running";
    if (spent >= EARLIER_RUN_CHECK_MS) return "unknown";
    await sleep(LOOK_EVERY_MS);
  }
}
