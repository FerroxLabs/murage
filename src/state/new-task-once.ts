// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// New conversation makes one conversation per action. A double or triple
// click sent one POST per click, and each POST made its own empty
// conversation. An action belongs to the conversation it was pressed in, whose
// box is locked until it settles. Meanwhile the same press there (same folder,
// no other conversation opened in between) is that same action and is dropped;
// any other press there waits for it, then runs. A press in another
// conversation is its own action.
//
// Behaviour ported from upstream d124292a2 (OpenMausBot, MIT).

/** How long a New conversation request may take before it is given up: the guard above holds the button while it runs, so a
 *  request that never answers would leave it dead. */
export const NEW_TASK_DEADLINE_MS = 20_000;

/** A New conversation request that did not answer in time. The guard is free again, and the owner can try again. */
export class NewTaskStalled extends Error {
  constructor() {
    super("new conversation stalled");
    this.name = "NewTaskStalled";
  }
}

/** Runs `run` with a signal that is aborted after `ms`; the result rejects with NewTaskStalled then, even if `run` never
 *  settles (a stall before the request is sent). */
export function withDeadline<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const stop = new AbortController();
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const stalled = new NewTaskStalled();
      stop.abort(stalled);
      reject(stalled);
    }, ms);
    Promise.resolve()
      .then(() => run(stop.signal))
      .then(resolve, reject)
      .finally(() => clearTimeout(timer));
  });
}

export function createNewTaskOnce(onPending?: (threadId: string, pending: boolean) => void) {
  const beingMade = new Map<string, { press: string | undefined; done: Promise<void> }>();
  /** Kept clicks waiting, per conversation: a second one of the same press is the same action. */
  const waiting = new Map<string, Set<string | undefined>>();
  /**
   * `accept` runs at once for a click that is kept (made now or queued for
   * another press), never for a dropped one; its result goes to `make`. The
   * store takes its page intent there, so a queued create made after the
   * person switched to another conversation cannot take the screen back.
   */
  return function newTaskOnce<T>(threadId: string, press: string | undefined, accept: () => T, make: (accepted: T) => Promise<unknown>): void {
    const making = beingMade.get(threadId);
    if (making) {
      const queued = waiting.get(threadId) ?? new Set<string | undefined>();
      if (making.press !== press && !queued.has(press)) {
        queued.add(press);
        waiting.set(threadId, queued);
        const accepted = accept();
        void making.done.then(() => run(threadId, press, () => {
          waiting.get(threadId)?.delete(press);
          return make(accepted);
        }));
      }
      return;
    }
    const accepted = accept();
    onPending?.(threadId, true);
    run(threadId, press, () => make(accepted));
  };

  function run(threadId: string, press: string | undefined, make: () => Promise<unknown>): void {
    const making = beingMade.get(threadId);
    if (making) {
      // another kept click got in first: this one waits its turn
      void making.done.then(() => run(threadId, press, make));
      return;
    }
    const done = Promise.resolve()
      .then(make)
      .then(() => undefined, () => undefined)
      .finally(() => {
        if (beingMade.get(threadId)?.done !== done) return;
        beingMade.delete(threadId);
        // Keep the old box locked between accepted presses.
        if (!waiting.get(threadId)?.size) onPending?.(threadId, false);
      });
    beingMade.set(threadId, { press, done });
  }
}
