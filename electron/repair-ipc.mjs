// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SE04 + SE06 (1.0.26): the main-process side of two repair steps the renderer offers. main.mjs registers them through
// its owned-main gate (createOwnedMainIpc), so only the main window reaches them. Owners: these handlers and their witness =
// q1026-fix-errors1; the renderer side (ServerLifecycleBanner, ComputerLimitList) = the same lane.
import path from "node:path";

/** SE04: the one log file the "Murage has stopped" banner names and Open log opens: THIS computer's logs folder. */
export const serverLogFile = (logsDir) => path.join(logsDir, "server.log");

/**
 * @param {{ handle: (channel: string, listener: (...args: any[]) => unknown) => void }} ipcMain the owned-main gate
 * @param {{ logsDir: string, openPath: (file: string) => Promise<string>, accountService: () => { computers(): Promise<unknown>, removeComputer(id: string): Promise<unknown> } }} deps
 */
export function registerRepairIpc(ipcMain, { logsDir, openPath, accountService }) {
  // SE04: the banner's Open log button: this one file, nothing the renderer names.
  ipcMain.handle("desktop:open-server-log", async (_event, ...extra) => {
    if (extra.length) throw new Error("Invalid log request");
    const error = await openPath(serverLogFile(logsDir));
    if (error) throw new Error("DIAGNOSTICS_UNAVAILABLE");
    return true;
  });
  // SE06: at the computer limit, the account's other computers and Remove (companion-account-service.mjs computers/removeComputer).
  ipcMain.handle("companion-account:computers", () => accountService().computers());
  ipcMain.handle("companion-account:remove-computer", (_event, id) => accountService().removeComputer(typeof id === "string" ? id.slice(0, 128) : ""));
}
