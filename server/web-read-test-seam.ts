// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Test seam for booted-server witnesses of card-free web reads (1.0.24 row 62). A verification server has no egress and the
// production guard refuses loopback, so a fixture names one made-up host that resolves to a public-looking address and is
// dialled to its own loopback page, plus fixed search rows. Honored only with NODE_ENV=test (like the engine-exclusion stub);
// anything else, or a malformed value, yields no seam and the guard keeps its production resolver and dial.
import type { GuardSeams } from "./web-read-guard.ts";

export interface WebReadTestSeam { seams: GuardSeams; rows: { title: string; url: string; snippet: string }[]; unready: boolean }
const PUBLIC_STAND_IN = "93.184.216.34";

export function webReadTestSeam(env: NodeJS.ProcessEnv = process.env): WebReadTestSeam | null {
  if (env.NODE_ENV !== "test" || !env.MURAGE_TEST_WEB_READ) return null;
  try {
    const { host, port, rows, unready } = JSON.parse(env.MURAGE_TEST_WEB_READ) as { host: string; port: number; rows: WebReadTestSeam["rows"]; unready?: boolean };
    if (typeof host !== "string" || !host || !Number.isInteger(port) || !Array.isArray(rows)) return null;
    return {
      rows,
      // a fixture that reports the guard self-test as failed (mint clause 3 reads guard.ready)
      unready: unready === true,
      seams: {
        resolver: async (name) => name === host ? [{ address: PUBLIC_STAND_IN, family: 4 }] : [],
        dial: () => ({ host: "127.0.0.1", port }),
      },
    };
  } catch { return null; }
}
