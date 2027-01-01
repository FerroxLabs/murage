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
