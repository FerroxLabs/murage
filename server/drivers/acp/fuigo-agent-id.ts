// SPDX-License-Identifier: AGPL-3.0-or-later
// Fuigo keeps one id per home in `<FUIGO_HOME>/agent_id`. A home without it makes the engine work one out from the computer
// before it answers `initialize`: on Windows through PowerShell, 13 to 45 s on a fresh machine. Every home Murage starts a Fuigo
// in therefore holds the file first: the owner's own id as a copy, or one random id that the owner's home then keeps.
// Fuigo sends the id to Flux. It is never derived from the computer and never logged, and nothing here can stop an engine start.
import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { writeFileAtomic } from "../../atomic.ts";
import { envValueOf } from "../../engine-env.ts";
import { ownerEnvState } from "../../env-path.ts";
import { publishNoReplace } from "../../publish-file.ts";

/** The file's format, in this one place: plain text, one line. Murage writes a lower-case UUID without a line end and keeps any valid
 *  UUID it finds; Fuigo itself takes any text that is there. */
export const FUIGO_AGENT_ID = {
  file: "agent_id",
  mode: 0o600,
  valid: /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?:\r?\n)?$/i,
  make: (): Buffer => Buffer.from(randomUUID()),
} as const;

/** The home a Fuigo child started with `env` in `cwd` uses: the engine reads a relative FUIGO_HOME from its own folder, and its
 *  user home is USERPROFILE on Windows and HOME elsewhere. */
export function fuigoChildHome(env: Record<string, string | undefined>, cwd: string = process.cwd()): string {
  return resolve(cwd, envValueOf(env, "FUIGO_HOME") || join(envValueOf(env, process.platform === "win32" ? "USERPROFILE" : "HOME") || homedir(), ".fuigo"));
}

/** The owner's own Fuigo home, where a turn runs that gets no private one: this process, then the login shell, then the instance's settings. */
export function fuigoOwnerHome(instance: Record<string, string | undefined> = {}, cwd?: string): string {
  return fuigoChildHome({ ...process.env, ...ownerEnvState()?.env, ...instance }, cwd);
}

const pathOf = (home: string) => join(home, FUIGO_AGENT_ID.file);

/** The id in `file`; null: something is there that is none. Any text counts, as it does for Fuigo. */
function idIn(file: string): Buffer | null | undefined {
  let bytes: Buffer;
  try { bytes = readFileSync(file); }
  catch (error) { if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined; throw error; }
  return isUtf8(bytes) && bytes.toString().trim() ? bytes : null;
}

/** Runs `step`; false when it failed because of what another start did meanwhile (`code`). */
function unless(code: string, step: () => void): boolean {
  try { step(); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== code) throw error; return false; }
}

/** Puts `id` in a home that has none and returns the id the home then holds: another start's, when that one was first. In a home Murage
 *  `made`, text that is neither a real id nor the owner's own counts as none; an owner's text always stays. */
function keepId(home: string, id: Buffer, made = false): Buffer {
  const usable = (path: string) => { const found = idIn(path); return found && made && !found.equals(id) && !FUIGO_AGENT_ID.valid.test(found.toString()) ? null : found; };
  const file = pathOf(home), aside = `${file}.${randomUUID()}.tmp`;
  const publish = (from: string, to: string) => { publishNoReplace(from, to); rmSync(from, { force: true }); };
  mkdirSync(home, { recursive: true, mode: 0o700 });
  // What is no id is moved away, never deleted in place: an id another start put there between the look and the move goes back.
  if (usable(file) === null && unless("ENOENT", () => renameSync(file, aside))) {
    try { if (usable(aside)) unless("EEXIST", () => publish(aside, file)); } finally { rmSync(aside, { force: true }); }
  }
  unless("EEXIST", () => writeFileAtomic(file, id, { mode: FUIGO_AGENT_ID.mode, rename: publish }));
  const kept = usable(file);
  if (!kept) throw Object.assign(new Error("The id file is not there"), { code: "ENOENT" });
  return kept;
}

function attempt<T>(step: () => T): T | undefined {
  try { return step(); }
  catch (error) { console.warn(`[fuigo] agent-id-not-written code=${(error as NodeJS.ErrnoException).code ?? "unknown"}`); return undefined; }
}

/** For an owner's home that cannot be written: one id for as long as Murage runs, not a new one for each start. */
let spare: Buffer | undefined;

/** Called right before a Fuigo process starts in `home`. `ownerHome`: only for a home Murage made for this start, the owner's own Fuigo
 *  home whose id it gets; without it `home` is taken as the owner's. Where the folder lies says nothing: an owner's home can be in a bot's folder.
 *  A Cloud home is made by the launcher inside the turn, out of this process's reach. */
export function ensureFuigoAgentId(home: string, ownerHome?: string): void {
  if (process.env.MURAGE_CLOUD_ROLE === "home") return;
  attempt(() => {
    const kept = idIn(pathOf(home));
    if (kept && (ownerHome === undefined || FUIGO_AGENT_ID.valid.test(kept.toString()))) return;
    if (ownerHome === undefined) { keepId(home, FUIGO_AGENT_ID.make()); return; }
    keepId(home, attempt(() => idIn(pathOf(ownerHome)) || keepId(ownerHome, FUIGO_AGENT_ID.make())) ?? (spare ??= FUIGO_AGENT_ID.make()), true);
  });
}
