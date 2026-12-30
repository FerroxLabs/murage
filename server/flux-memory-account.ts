// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic.ts";
import { DATA_DIR } from "./config.ts";
import { fluxKey } from "./flux-config.ts";
import { FLUX_MEMORY_API_BASE } from "./flux-memory-capture.ts";
import { fluxUsageHeaders } from "./flux-usage-tags.ts";
import { fluxExternalMemoryOn } from "./flux-memory-headers.ts";
import { fluxKeyFingerprint } from "./flux-memory-spaces.ts";

type Status = "on" | "off" | "not_available" | "bad_key" | "unknown";
type Result = { account: Status; accountRef?: string };
type Check = { fingerprint: string; confirmed: Status; result: Result; expires: number; ready?: Promise<void> };
let current: Check | undefined;
const choice = join(DATA_DIR, "flux-memory-choice");
let existing = false;

// Record both cohorts once. An On saved after upgrade must never become an old choice on restart.
export function startFluxMemoryAccount(): void {
  const enabled = fluxExternalMemoryOn();
  try {
    let saved: string | undefined;
    try { saved = readFileSync(choice, "utf8"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    existing = enabled && (saved === undefined || saved === "existing");
    if (saved === undefined || (!enabled && saved === "existing")) writeFileAtomic(choice, existing ? "existing" : "new", { mode: 0o600 });
  } catch { existing = false; }
  check();
}

export function newFluxMemoryChoice(): void {
  existing = false;
  current = undefined;
  writeFileAtomic(choice, "new", { mode: 0o600 });
}

const unknown: Result = { account: "unknown" };
async function read(key: string): Promise<Result> {
  try {
    const response = await fetch(FLUX_MEMORY_API_BASE + "/status", {
      headers: { authorization: `Bearer ${key}`, ...fluxUsageHeaders({ feature: "memory" }) }, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(3000),
    });
    if (response.status === 401) return { account: "bad_key" };
    if (response.status === 403 || response.status === 404) return { account: "not_available" };
    if (response.status !== 200) return unknown;
    const body = await response.json() as { status?: unknown; account?: unknown };
    if (body.status === "not_available") return { account: "not_available" };
    if (typeof body.account !== "string" || !/^[a-f0-9]{16}$/i.test(body.account)) return body.status === "off" ? { account: "off" } : unknown;
    if (body.status === "off") return { account: "off", accountRef: body.account };
    return body.status === "on" ? { account: "on" } : unknown;
  } catch { return unknown; }
}

// Only Settings waits. A late reply updates its own record, never the replacement key's.
function check(refresh = false): Check | undefined {
  const key = fluxExternalMemoryOn() && fluxKey();
  if (!key) return current = undefined;
  const fingerprint = fluxKeyFingerprint(key);
  const same = current?.fingerprint === fingerprint ? current : undefined;
  if (same && (same.ready || (!refresh && same.expires > Date.now()))) return same;
  // Only a fresh positive reply can clear a refusal in Settings. Turns keep the last confirmed choice.
  const next: Check = { fingerprint, confirmed: same?.confirmed ?? "unknown", result: unknown, expires: 0 };
  current = next;
  next.ready = read(key).then(result => {
    next.ready = undefined;
    next.expires = Date.now() + 60_000;
    next.result = result;
    if (result.account !== "unknown") next.confirmed = result.account;
    else setTimeout(() => { if (current === next) check(); }, 60_000).unref();
  });
  return next;
}

export function fluxAccountMemory(local: { capture: boolean; recall: boolean }) {
  const status = check()?.confirmed;
  if (status === "on") return local;
  return { capture: Boolean(existing && status && status !== "bad_key" && local.capture), recall: false };
}

export async function fluxMemoryAccountStatus(refresh: boolean) {
  const pending = check(refresh);
  await pending?.ready;
  const result = pending && pending === check() ? pending.result : unknown;
  return { ...result, existing };
}
