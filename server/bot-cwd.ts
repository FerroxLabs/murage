// A bot's working folder — where its shell tools run. Validated here, once,
// so a bad path is refused at PATCH time with a reason the settings panel
// can show, rather than surfacing later as a driver spawn failure.
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, parse, resolve } from "node:path";
import { samePath } from "../shared/path-identity.mjs";

export type CwdValidation = { ok: true; cwd: string | null } | { ok: false; error: string };

export function validateBotCwd(input: unknown): CwdValidation {
  if (input === null) return { ok: true, cwd: null };
  if (typeof input !== "string") return { ok: false, error: "working folder must be a path" };
  const trimmed = input.trim();
  if (!trimmed) return { ok: true, cwd: null };
  const expanded = trimmed === "~" || trimmed.startsWith("~/") ? homedir() + trimmed.slice(1) : trimmed;
  if (!isAbsolute(expanded)) return { ok: false, error: "working folder must be an absolute path" };
  const cwd = resolve(expanded);
  let stat;
  try {
    stat = statSync(cwd);
  } catch {
    return { ok: false, error: `that folder doesn't exist: ${cwd}` };
  }
  if (!stat.isDirectory()) return { ok: false, error: `that path is not a folder: ${cwd}` };
  return { ok: true, cwd };
}

/** True when `dir` is the home folder or a filesystem root in any spelling the filesystem accepts: another case on a case-insensitive
 *  volume, a symlink to it, an 8.3 name (SWEEP-1210 SP14: a raw string compare let `/Users/Owner` for `/Users/owner` through). Compared on
 *  native realpaths, as artifacts.ts rootPath does. A folder that cannot be resolved counts as home: never handed out without an ask. */
export function homeOrRoot(dir: string): boolean {
  let real: string, home: string;
  try { real = realpathSync.native(dir); } catch { return true; }
  try { home = realpathSync.native(homedir()); } catch { home = resolve(homedir()); }
  return real === parse(real).root || samePath(real, home);
}
