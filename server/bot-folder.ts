import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { withHideInherit } from "../shared/win-hide-child-process.mjs";

/** A turn cannot start without the folder supplied by its bot context. */
export class BotFolderUnavailableError extends Error {
  readonly code = "BOT_FOLDER_UNAVAILABLE";
  constructor(message = "couldn't find this bot's folder") {
    super(message);
    this.name = "BotFolderUnavailableError";
  }
}

/** No default: callers must carry the bot's resolved folder across every launch. */
export function botFolderOrThrow(bot: { cwd?: unknown } | null | undefined): string {
  const cwd = bot?.cwd;
  if (typeof cwd !== "string" || !cwd.trim() || !isAbsolute(cwd) || cwd.includes("\0")) throw new BotFolderUnavailableError();
  try { if (statSync(cwd).isDirectory()) return cwd; } catch { /* same user text for unavailable folders */ }
  throw new BotFolderUnavailableError();
}

export const FOLDER_PATH_TOO_LONG = "This folder's path is too long for Windows. Move it to a shorter one.";
/** The longest folder Windows always starts a program in: MAX_PATH less the closing backslash and the end mark. */
const WINDOWS_START_FOLDER_CHARS = 258;

/** The error code of one harmless start in the folder, undefined when it started. */
function startFailureIn(cwd: string): string | undefined {
  const cmd = join(process.env.SystemRoot || "C:\\Windows", "System32", "cmd.exe");
  const tried = spawnSync(cmd, ["/d", "/c", "exit 0"], withHideInherit({ cwd, stdio: "ignore", windowsHide: true, timeout: 5_000 }));
  return (tried.error as NodeJS.ErrnoException | undefined)?.code;
}

/** Whether Windows starts a program in this folder. Past the limit it still does where the drive keeps short (8.3) names and long paths are
 *  on, so length alone never refuses: one harmless start is tried there, and only a start refused over the folder counts. */
export function folderStartsPrograms(cwd: string, platform: string = process.platform, tryStart = startFailureIn): boolean {
  if (platform !== "win32" || cwd.length <= WINDOWS_START_FOLDER_CHARS) return true;
  const code = tryStart(cwd);
  return code !== "ENOENT" && code !== "ENAMETOOLONG";
}

/** botFolderOrThrow for a caller that starts a program there: refused before anything runs, with the true reason. */
export function programFolderOrThrow(bot: { cwd?: unknown } | null | undefined): string {
  const cwd = botFolderOrThrow(bot);
  if (!folderStartsPrograms(cwd)) throw new BotFolderUnavailableError(FOLDER_PATH_TOO_LONG);
  return cwd;
}
