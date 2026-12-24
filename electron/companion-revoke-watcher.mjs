// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// MAIN imgA order, M6 (MC63 12-13): a sign-out that could not reach the server is retried automatically when this computer is
// back online, without Settings, a restart, state polling or Retry. Main owns it. It wakes on an observed offline-to-online
// change, on resume, and on a bounded interval for changes it missed. Concurrent wakes share one attempt; a wake during an
// attempt leaves one follow-up. The account service's own transition queue orders the revoke before any connector start.
export const REVOKE_RETRY_INTERVAL_MS = 60_000;

export function createRevokeRetryWatcher({
  pending,
  isOnline,
  retry,
  intervalMs = REVOKE_RETRY_INTERVAL_MS,
  setTimer = setInterval,
  clearTimer = clearInterval,
}) {
  let wasOnline = false;
  let running = null;
  let again = false;
  let timer = null;

  const due = () => {
    try {
      return pending() === true && isOnline() === true;
    } catch {
      return false;
    }
  };

  const attempt = () => {
    if (running) {
      again = true;
      return running;
    }
    if (!due()) return Promise.resolve(false);
    running = (async () => {
      try {
        do {
          again = false;
          await Promise.resolve(retry()).catch(() => {});
        } while (again && due());
        return true;
      } finally {
        running = null;
      }
    })();
    return running;
  };

  const tick = () => {
    const online = isOnline() === true;
    wasOnline = online;
    return online ? attempt() : Promise.resolve(false);
  };

  return Object.freeze({
    /** Start watching; one check now. */
    start() {
      if (!timer) {
        timer = setTimer(() => void tick(), intervalMs);
        timer?.unref?.();
      }
      return tick();
    },
    stop() {
      if (timer) clearTimer(timer);
      timer = null;
    },
    /** An observed connectivity change or resume. */
    wake() {
      return tick();
    },
  });
}
