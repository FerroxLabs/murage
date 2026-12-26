// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Why waiting messages did not start: one log line per chat and reason, at most once a minute. Never the words of a message.
const EVERY_MS = 60_000;
const said = new Map<string, number>();

export function noteQueueStop(threadId: string, why: string, now = Date.now()): void {
  const key = `${threadId}\0${why}`, last = said.get(key);
  if (last !== undefined && now - last < EVERY_MS) return;
  if (said.size >= 1_000) said.clear();
  said.set(key, now);
  console.log(`[queue] messages wait in chat ${threadId}: ${why}`);
}
