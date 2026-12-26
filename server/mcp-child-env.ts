// SPDX-License-Identifier: AGPL-3.0-or-later
import { augmentedPath } from "./env-path.ts";

/** Configured values travel under reserved names until the wrapper starts the owner process. */
export const MCP_CONFIGURED_ENV_PREFIX = "MURAGE_MCP_CONFIGURED_";

const POSIX_ENV_ALLOW = new Set(["HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR", "TEMP", "TMP", "TERM"]);
const WINDOWS_ENV_ALLOW = new Set([
  "HOME", "LANG", "LC_ALL", "LC_CTYPE", "TZ",
  "SystemRoot", "SystemDrive", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
  "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "HOMEDRIVE", "HOMEPATH", "USERNAME", "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE", "OS",
].map((name) => name.toLowerCase()));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
// A name spawn would refuse, or one that would touch the record's prototype, is never copied.
const usableEnvName = (name: string): boolean => name !== "" && name !== "__proto__" && !name.includes("=") && !name.includes("\0");

/** The child's whole environment: the fixed non-secret system allowlist copied from `source` when present, PATH from
 *  augmentedPath(), then the mount entry's own env LAST (the only way a token reaches a server). Names compare
 *  case-insensitively on Windows, where a later name replaces an earlier one of any case. */
export function chatMcpChildEnv(
  entryEnv: unknown,
  source: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const windows = platform === "win32";
  const out: Record<string, string> = {};
  const put = (name: string, value: string) => {
    if (!usableEnvName(name) || value.includes("\0")) return;
    if (windows) {
      const lower = name.toLowerCase();
      for (const existing of Object.keys(out)) if (existing.toLowerCase() === lower) delete out[existing];
    }
    out[name] = value;
  };
  for (const [name, value] of Object.entries(source)) {
    if (typeof value !== "string") continue;
    if (windows ? WINDOWS_ENV_ALLOW.has(name.toLowerCase()) : POSIX_ENV_ALLOW.has(name)) put(name, value);
  }
  put("PATH", augmentedPath());
  if (isRecord(entryEnv)) for (const [name, value] of Object.entries(entryEnv)) if (typeof value === "string") put(name, value);
  return out;
}
