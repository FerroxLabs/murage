// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { accessSync, constants, statSync } from "node:fs";
import { userInfo } from "node:os";
import { deleteEnvNames } from "./workspace-credential-env.ts";

export const ENGINE_ACCOUNT_NAMES = ["USER", "LOGNAME", "USERNAME", "USERDOMAIN"] as const;

/** A readable file is only a local hint. An unreadable path gives no answer, even about absence. */
export function loginFileThere(path: string): boolean | undefined {
  try { accessSync(path, constants.R_OK); return statSync(path).isFile(); }
  catch (error) { return ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "") ? false : undefined; }
}

/** The login store can be keyed by USER. Neither instance settings nor a captured shell may select that account. */
export function pinEngineAccount(env: NodeJS.ProcessEnv, session: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): void {
  if (process.env.MURAGE_CLOUD_ROLE === "home") return;
  deleteEnvNames(env, ENGINE_ACCOUNT_NAMES, platform);
  const windows = platform === "win32";
  const user = windows ? "USERNAME" : "USER";
  for (const name of [user, windows ? "USERDOMAIN" : "LOGNAME"]) {
    const key = windows ? Object.keys(session).find(key => key.toUpperCase() === name) : name;
    let value = key && session[key];
    if (!value && name === user) {
      try { value = userInfo().username; } catch { /* No OS account entry. */ }
    }
    if (value && !/[\0\r\n]/.test(value)) env[name] = value;
  }
}
