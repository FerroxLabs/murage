// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// On Windows the server acts on the screen only once the desktop shell has said that the screen driver named in the connection
// file is live and that the desktop is unlocked (host-computer-gate.ts, D10 and D15). A fixture server has no shell, so its fake
// driver would be refused for ever. This says what the shell says, through the gate's own message handler, at the moment the gate
// loads. scripts/control-murage.ts loads this file in every fixture server; without a fake driver, and on Mac and Linux, it
// changes nothing.
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";

/** What the desktop shell sends once `generation` runs on an unlocked desktop, as source for the end of the gate module. */
export const LIVE_SOURCE = `
{
  const { hostDesktopMessage, liveMessage } = await import("../shared/cua-host-messages.mjs");
  for (const message of [hostDesktopMessage("active"), liveMessage(globalThis.__fixtureScreenDriver())]) if (!hostGate.onHostMessage(message)) throw new Error("Fixture desktop message refused");
}
`;

/** The generation in the connection file the fixture's fake driver wrote, or undefined. */
export function fixtureGeneration(env = process.env) {
  try { return JSON.parse(readFileSync(join(env.MURAGE_USER_DATA, "cua-connection.json"), "utf8")).generation; } catch { return undefined; }
}

if (process.platform === "win32") {
  globalThis.__fixtureScreenDriver = fixtureGeneration;
  registerHooks({ load(url, context, next) {
    const loaded = next(url, context);
    if (!url.split("?")[0].endsWith("/server/host-computer-gate.ts") || !fixtureGeneration()) return loaded;
    return { ...loaded, source: String(loaded.source) + LIVE_SOURCE };
  } });
}
