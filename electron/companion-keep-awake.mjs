// A saved on keeps its battery behavior. Automatic wake needs confirmed mains power.
export function companionShouldStayAwake(state, onBattery) {
  return Boolean(
    state?.enabled === true
      && !state.error
      && state.keepAwake === true
      && (!state.keepAwakeOnMains || onBattery === false)
      && Array.isArray(state.devices)
      && state.devices.some(device => device?.id && !device.removalPending),
  );
}

/** How long the computer stays awake after bots were last seen at work. It bridges the seconds between two turns of one job
 *  and a busy server, and ends well inside a minute after a finish, a Stop, a crash or a server that stopped answering. */
export const WORK_AWAKE_MS = 30_000;
export const LOW_BATTERY = 0.2;

/** Awake while bots work. `hold` is the one power blocker in main.mjs, shared with the phones. The desktop's five second
 *  beat calls `tick`; each answer of the server goes to `seen`. On battery an unreadable level lets the computer sleep. */
export function createWorkKeepAwake({ enabled, onBattery, batteryLevel, hold, lowBattery, now = Date.now }) {
  let seenAt = null, reading = null, told = false;
  const fresh = at => at !== null && at !== undefined && now() - at < WORK_AWAKE_MS;
  const battery = () => { try { return onBattery() !== false; } catch { return true; } };
  const apply = () => {
    const wanted = enabled() === true && fresh(seenAt), draining = battery();
    if (!draining) { reading = null; told = false; }
    const level = draining && fresh(reading?.at) ? reading.level : null;
    hold(wanted && (!draining || (level !== null && level >= LOW_BATTERY)));
    if (wanted && level !== null && level < LOW_BATTERY && !told) { told = true; lowBattery(); }
    return wanted && draining;
  };
  const tick = () => {
    if (!apply()) return;
    void Promise.resolve().then(batteryLevel).then(level => {
      if (typeof level !== "number" || !(level >= 0 && level <= 1)) return;
      reading = { level, at: now() };
      apply();
    }).catch(() => { /* the last reading stands until it is too old */ });
  };
  return { tick, seen(working) { if (working === true) seenAt = now(); tick(); } };
}
