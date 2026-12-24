// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { vi } from "vitest";
import type { MemoryWorkerController } from "../worker-controller.ts";

export async function stopWithFakeTimers(controller: MemoryWorkerController) {
  try {
    // Stand-in children may never emit exit. Drive the 5 s grace and 500 ms kill wait.
    await Promise.all([controller.stop(), vi.advanceTimersByTimeAsync(6_000)]);
  } finally {
    vi.useRealTimers();
  }
}
