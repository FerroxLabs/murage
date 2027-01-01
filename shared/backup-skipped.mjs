// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What a finished backup left out, in plain words (0.1.60 audit A-01). A bot's
// ordinary work never stops a backup: what truly can't be backed up is left
// out and listed after it, e.g.
//   "Skipped 2 items in Mira's folder: site/node_modules (installed packages,
//    reinstall them after a restore), notes 10:30.md (couldn't be read).
//    Backups exclude documents saved only inside a Local VM."
// Paths are shown inside the bot's own folder, or inside Murage's data folder.

const REASONS = Object.freeze({
  rebuildable: "installed packages or a cache, reinstall them after a restore",
  "file-limit": "over the item limit for one backup",
  unreadable: "couldn't be read",
  "vm-workspace": "keep a separate copy of documents saved only there",
  special: "not a regular file",
  "too-deep": "too many folders deep",
  "linked-folder": "a shortcut to a folder outside Murage's data folder, so its contents aren't in the backup",
  "path-too-long": "its path is too long for another computer to hold",
  unrecognised: "not recognised by Murage, so the backup leaves it out; it stays where it is, so move it somewhere you keep your files if it matters",
});

/** GitHub #50: the rows SQLite's recovery left in the chat database can hold mail or forgotten words, so no backup carries them. */
export const RECOVERED_ROWS = "recovered-rows";
export const RECOVERED_ROWS_NOTICE = "Recovered database fragments were not included. They are still on this computer.";

const notificationFile = item => item.reason !== "unrecognised" ? null
  : item.path === "notify-origin.json" ? "notification defaults"
  : item.path === "notify-surfaces.json" ? "your notification settings" : null;

/** One sentence per folder, or [] when nothing was left out. `skipped` is
 * { count, items: [{ path, reason }], bots: { id: name } }. */
export function backupSkippedLines(skipped, roster = []) {
  if (!skipped || typeof skipped !== "object" || !Number.isSafeInteger(skipped.count) || skipped.count < 1 || !Array.isArray(skipped.items)) return [];
  const bots = skipped.bots && typeof skipped.bots === "object" ? skipped.bots : {};
  const groups = new Map(), messages = new Map();
  let recovered = 0;
  for (const item of skipped.items) {
    if (item?.reason === RECOVERED_ROWS) { recovered = 1; continue; }
    if (!item || typeof item.path !== "string" || !Object.hasOwn(REASONS, item.reason)) continue;
    const bot = /^workspaces\/([^/]+)\/(.+)$/.exec(item.path);
    // Resolve titles at display time so a deleted chat leaves no title in the backup receipt.
    const message = /^messages\.db\/conversation (.+)\/message /.exec(item.path);
    if (message) {
      messages.set(message[1], (messages.get(message[1]) ?? 0) + 1);
      continue;
    }
    const where = bot ? (typeof bots[bot[1]] === "string" ? `${bots[bot[1]]}'s folder` : "a bot's folder") : "Murage's data folder";
    const shown = bot ? bot[2] : item.path;
    if (!groups.has(where)) groups.set(where, []);
    groups.get(where).push(`${shown} (${notificationFile(item) ?? REASONS[item.reason]})`);
  }
  const lines = [...groups].map(([where, entries]) => `Skipped ${entries.length} ${entries.length === 1 ? "item" : "items"} in ${where}: ${entries.join(", ")}.`);
  let listed = [...groups.values()].reduce((total, entries) => total + entries.length, recovered);
  for (const [thread, count] of messages) {
    let title;
    for (const owner of roster) {
      const task = owner.tasks?.find(task => task.threadId === thread);
      if (task || owner.threadId === thread) { title = task?.title || owner.name; break; }
    }
    lines.push(`Couldn't read ${count} ${count === 1 ? "message" : "messages"} in ${title ? `the chat “${title}”` : "a chat"}.`);
    listed += count;
  }
  if (recovered) lines.unshift(RECOVERED_ROWS_NOTICE);
  if (skipped.count > listed) lines.push(`${lines.length ? "And" : "Skipped"} ${skipped.count - listed} more ${skipped.count - listed === 1 ? "item" : "items"}. Murage has no reason listed for ${skipped.count - listed === 1 ? "it" : "them"}.`);
  if (lines.length) lines.push("Backups exclude documents saved only inside a Local VM.");
  return lines;
}

/** The list was really read: a count with its items, or a count of 0 with none. No list, or half of one, is not an answer. */
export function backupListRead(skipped) {
  return Boolean(skipped) && typeof skipped === "object" && Number.isSafeInteger(skipped.count) && skipped.count >= 0 && Array.isArray(skipped.items) && (skipped.count > 0 || skipped.items.length === 0);
}

/** The same list in the three groups the Backups page shows, by what is known: couldn't be read, not copied by Murage, and
 * what can be installed again. The list is cut at 50, so what is past it has no reason (`unlisted`). `calm` only when the
 * list is whole and every reason is "can be installed again". Null when nothing was left out. */
export function backupLeftOut(skipped) {
  if (!skipped || typeof skipped !== "object" || !Number.isSafeInteger(skipped.count) || skipped.count < 1 || !Array.isArray(skipped.items)) return null;
  const bots = skipped.bots && typeof skipped.bots === "object" ? skipped.bots : {};
  const chats = new Set(), reasons = new Set(), notifications = [], again = new Set();
  let unreadable = 0, messages = 0, other = 0, rebuildable = 0;
  for (const item of skipped.items) {
    if (!item || typeof item.path !== "string" || (item.reason !== RECOVERED_ROWS && !Object.hasOwn(REASONS, item.reason))) continue;
    if (item.reason === "unreadable") {
      unreadable++;
      const message = /^messages\.db\/conversation (.+)\/message /.exec(item.path);
      if (message) { messages++; chats.add(message[1]); }
    } else if (item.reason === "rebuildable") {
      rebuildable++;
      const bot = /^workspaces\/([^/]+)\//.exec(item.path);
      if (bot && typeof bots[bot[1]] === "string") again.add(bots[bot[1]]);
    } else {
      other++;
      const notification = notificationFile(item);
      if (notification) notifications.push(notification);
      else reasons.add(item.reason);
    }
  }
  const listed = unreadable + other + rebuildable, count = Math.max(skipped.count, listed);
  return { count, listed, unlisted: count - listed, unreadable, messages, chats: chats.size, other, notifications, otherReasons: [...reasons], rebuildable, rebuildableBots: [...again], calm: rebuildable === count || (skipped.ownerCount === 0 && listed === rebuildable) };
}

export function incompleteBackup(skipped) {
  if (!Number.isSafeInteger(skipped?.count) || !skipped.count) return null;
  const items = Array.isArray(skipped.items) ? skipped.items : [];
  const work = items.filter(item => item?.reason !== "rebuildable");
  const count = Number.isSafeInteger(skipped.ownerCount) && skipped.ownerCount >= work.length && skipped.ownerCount <= skipped.count
    ? skipped.ownerCount : skipped.count - items.length + work.length;
  if (!count) return null;
  const out = backupLeftOut(skipped);
  // Name the missing messages only when the receipt accounts for every omission that cannot be rebuilt.
  if (out?.messages === count && out.count === skipped.count && out.listed === items.length) {
    return `This backup is not complete. It was made without ${count.toLocaleString("en")} ${count === 1 ? "message" : "messages"}.`;
  }
  const path = work.find(item => item?.reason === "unreadable")?.path ?? work[0]?.path;
  const example = typeof path === "string" && path.includes("/") && !path.startsWith("messages.db/") ? path : "Murage's data folder";
  return `This backup is not complete. ${count.toLocaleString("en")} ${count === 1 ? "item was" : "items were"} left out${count > 1 ? ", including" : " from"} ${example}.`;
}
