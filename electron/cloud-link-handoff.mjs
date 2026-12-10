// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Windows and Linux cold start by a murage://door link. The OS starts Murage with the link (and its one-time ticket) on the
// command line, where any process of this user can read it for as long as Murage runs. So that first process only carries the
// link across: at ready it seals the link with safeStorage into cloud-homes/door-handoff.bin (0600), lets go of the
// single-instance lock and relaunches itself WITHOUT the link, then exits. The relaunched process reads the stash at ready,
// deletes it, and queues the link like any other. door2s (DESIGN3 4.8 item 7): the file is a list. Until this process exits,
// every door link it accepts (second-instance too) is appended, and it exits only after the last append is on disk. The ticket is on a command line for about a second.
//
// connect-cloud and open-cloud carry no secret and never use this. macOS gets links through open-url, never argv.
// Nothing here logs.
import fs from "node:fs/promises";
import path from "node:path";

import { doorLinkFromDeepLink } from "./cloud-door-link.mjs";

export const HANDOFF_FILE = "door-handoff.bin";
/** A stash older than this is from a crashed handoff, not this launch: deleted unread. */
export const HANDOFF_MAX_AGE_MS = 2 * 60_000;

const isMurageArg = (value) => typeof value === "string" && /^murage:\/\//i.test(value.trim());

/** The arguments to relaunch with: every murage:// argument removed, everything else kept in order. */
export function argvWithoutLink(args) {
  return Array.isArray(args) ? args.filter((value) => !isMurageArg(value)) : [];
}

/** Whether this cold start should hand its door link over (Windows and Linux only; a door link, never the other kinds). */
export function needsDoorHandoff({ platform = process.platform, link }) {
  return (platform === "win32" || platform === "linux") && link?.kind === "door";
}

/** The entries sealed in the file: a list, or the one entry an older app wrote. Unreadable is empty. */
async function readEntries({ safeStorage, target, fsImpl }) {
  let sealed;
  try { sealed = await fsImpl.readFile(target); } catch { return []; }
  try {
    const value = JSON.parse(safeStorage.decryptString(sealed));
    return (Array.isArray(value) ? value : [value]).filter((entry) => entry && typeof entry.url === "string" && Number.isSafeInteger(entry.at));
  } catch { return []; }
}
let appends = Promise.resolve();
/** Append `url` (a murage://door link) to <directory>/door-handoff.bin, owner-only: read, append, write, rename, one at a time. Throws when it cannot be sealed. */
export function stashDoorLink({ safeStorage, directory, url, now = Date.now, fsImpl = fs }) {
  const run = appends.then(() => appendSealed({ safeStorage, directory, url, now, fsImpl }));
  appends = run.catch(() => {});
  return run;
}
async function appendSealed({ safeStorage, directory, url, now, fsImpl }) {
  if (doorLinkFromDeepLink(url)?.kind !== "door") throw new TypeError("not a door link");
  if (!safeStorage?.isEncryptionAvailable?.()) throw new Error("no sealed storage");
  const target = path.join(directory, HANDOFF_FILE), temporary = `${target}.${process.pid}.tmp`;
  const entries = await readEntries({ safeStorage, target, fsImpl });
  const sealed = safeStorage.encryptString(JSON.stringify([...entries, { url, at: now() }]));
  await fsImpl.mkdir(directory, { recursive: true, mode: 0o700 });
  await fsImpl.writeFile(temporary, sealed, { mode: 0o600 });
  await fsImpl.rename(temporary, target);
  await fsImpl.chmod(target, 0o600).catch(() => {});
}

/** Every stashed door link in order (and the file deleted), each with its own age test. The file is deleted whatever it held. Never throws. */
export async function takeStashedDoorLinks({ safeStorage, directory, now = Date.now, fsImpl = fs }) {
  const target = path.join(directory, HANDOFF_FILE);
  try { await fsImpl.access(target); } catch { return []; }
  const entries = await readEntries({ safeStorage, target, fsImpl });
  await fsImpl.rm(target, { force: true }).catch(() => {});
  return entries.flatMap(({ url, at }) => {
    const age = now() - at;
    if (age < 0 || age > HANDOFF_MAX_AGE_MS) return [];
    const link = doorLinkFromDeepLink(url);
    return link?.kind === "door" ? [link] : [];
  });
}
/** The first stashed door link, or null (see takeStashedDoorLinks). */
export async function takeStashedDoorLink(options) { return (await takeStashedDoorLinks(options))[0] ?? null; }

// The handoff in progress in this process (door2s): links that arrive by second-instance are sealed too, and kept here in case
// the handoff is not taken.
let handing = null, late = [];
/** During a handoff: seal a door link that reached this process (true). Otherwise false: the caller queues it as usual. */
export function sealDuringHandoff(url) {
  if (!handing || doorLinkFromDeepLink(url)?.kind !== "door") return false;
  late.push({ kind: "door", url });
  stashDoorLink({ ...handing, url }).catch(() => {});
  return true;
}
/** The links sealed during a handoff that was not taken: this process queues them itself. */
export function takeLateHandoffLinks() { const taken = late; late = []; return taken; }
/** Wait until every append started so far is on disk, including ones started while waiting. */
async function appendsSettled() { let seen; do { seen = appends; await seen; } while (seen !== appends); }

/**
 * The first process's whole job when a door link started it: seal, acknowledge relaunch without the link, release the lock, exit.
 * Returns true when it handed over (the caller stops starting up), false when it could not (the caller keeps the link in
 * this process instead, so the person still connects).
 */
export async function handOffDoorLink({ app, safeStorage, directory, url, argv = process.argv, relaunch, blocked = () => null }) {
  if (blocked()) return false;
  try { await stashDoorLink({ safeStorage, directory, url }); } catch { return false; }
  handing = { safeStorage, directory }; late = [];
  const notTaken = async () => {
    handing = null;
    await appendsSettled();
    await fs.rm(path.join(directory, HANDOFF_FILE), { force: true }).catch(() => {});
  };
  try {
    if (await relaunch(argvWithoutLink(argv.slice(1))) === false) { await notTaken(); return false; }
    // Sealing goes on until exit: the last accepted append is on disk before the lock is released, and again before exit.
    await appendsSettled();
    app.releaseSingleInstanceLock?.();
    await appendsSettled();
    app.exit(0);
    handing = null;
    return true;
  } catch (error) {
    if (error?.code === "HANDOFF_HELPER_ALIVE") { handing = null; throw error; }
    await notTaken();
    return false;
  }
}
