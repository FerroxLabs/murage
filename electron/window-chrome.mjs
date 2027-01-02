/**
 * Keep custom inset chrome only where the platform owns a stable inset model.
 * Windows' titleBarOverlay sits on top of renderer content, so every new page
 * must otherwise remember to reserve its width. Native Windows/Linux chrome
 * keeps caption controls outside the app layout and cannot cover actions.
 */
export function windowChromeOptions(platform) {
  if (platform === "darwin") {
    return { titleBarStyle: "hiddenInset", trafficLightPosition: { x: 16, y: 16 } };
  }
  return {};
}

/** A renderer may ask to keep the window open. Silence cannot hold a native close. */
export function guardSettingsWindowClose(window, { canAsk, channel }) {
  let pending;
  let deadline;
  let confirmed = false;
  const clear = () => {
    clearTimeout(deadline);
    pending?.close();
    pending = undefined;
  };
  window.webContents.on("did-start-navigation", (event, _url, isInPlace, isMainFrame) => {
    if ((event?.isMainFrame ?? isMainFrame) && !(event?.isSameDocument ?? isInPlace)) clear();
  });
  window.once("closed", clear);
  return (event, keepSettings = false) => {
    if (confirmed) {
      confirmed = false;
      return false;
    }
    clear();
    const frame = window.webContents.mainFrame;
    if (!frame || !canAsk(frame)) return false;
    const { port1, port2 } = channel();
    pending = port1;
    const close = () => {
      if (pending !== port1) return;
      clear();
      if (window.isDestroyed()) return;
      confirmed = true;
      try { window.close(); } catch { confirmed = false; }
    };
    port1.on("message", ({ data }) => {
      if (pending !== port1 || window.webContents.mainFrame !== frame || !canAsk(frame)) return;
      if (data === "stay") clearTimeout(deadline);
      else if (data === null) close();
    });
    try {
      frame.postMessage("desktop:settings-close", keepSettings, [port2]);
      port1.start();
    } catch {
      clear();
      port2.close();
      return false;
    }
    event.preventDefault();
    deadline = setTimeout(close, 3000);
    deadline.unref();
    return true;
  };
}
