// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The "Murage is still closing" dialog (SWEEP-1210 SE25): the cleanup stage is an internal name, so the owner
// reads what Murage is doing in plain words, how long to wait, and what to do next. The stage name stays in the log.
const PLAIN = {
  "owned harness": "stopping your bots",
  "native speech and recorder helpers": "stopping voice and recording",
  "desktop startup": "finishing startup",
  "credential writes": "saving your sign-ins",
  "companion startup": "closing the companion app",
  "owned companion": "closing the companion app",
  "browser cleanup": "closing the browser",
  "browser host": "closing the browser",
  "computer-use startup/cleanup": "stopping computer control",
  "android helper": "closing the Android connection",
  "installation lease release": "saving your data",
};

export function stillClosingMessage(stage) {
  const doing = Object.hasOwn(PLAIN, stage) ? PLAIN[stage] : "finishing its work";
  return `Murage is still ${doing}, so it has not closed yet. Your data is kept. Wait about a minute, then choose Quit again. If it still does not close, you can force quit Murage from your operating system.`;
}

// Both "still closing" sites show this one dialog: Quit again asks to quit once more; Open diagnostics opens the log
// folder (the stage name is in the log) and shows the dialog again, so the owner always keeps a way to quit.
export async function showStillClosing({ dialog, stage, quitAgain, openDiagnostics }) {
  for (;;) {
    const { response } = await dialog.showMessageBox({ type: "warning", title: "Murage is still closing", message: stillClosingMessage(stage),
      buttons: ["Quit again", "Open diagnostics"], defaultId: 0, cancelId: 0, noLink: true });
    if (response !== 1) return quitAgain();
    void Promise.resolve().then(openDiagnostics).catch(() => {}); // never awaited: a folder that does not open never hides Quit again
  }
}
