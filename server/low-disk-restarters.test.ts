// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// LOWDISK-DESIGN rev3a W3c (W3a, the desktop supervisor, is in electron/startup-slow.test.mjs): a start that met a full disk ends 74
// (server/boot-writer-wait.ts LOW_DISK_START_EXIT) and relies on whoever started it to start it again. A guard (green on v6a 667b31e785): it fails if
// the Cloud home's restarters learn to treat 74 as final.
// Owners: this test = q1025-lowdiskfix; the Cloud home supervisor and unit (server/cloud-home/supervisor.ts, deploy/cloud-home/murage-home.service)
// = MurageCloud, read here and never changed by this lane.
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { superviseHome } from "./cloud-home/supervisor.ts";
import { LOW_DISK_START_EXIT } from "./boot-writer-wait.ts";

describe("W3c the Cloud home restarts a 74", () => {
  // W3c: superviseHome (its own spawnChild seam) stops with code 1 on a server child that ended 74 and does not respawn it in-process (only the restore
  // code 75 does); systemd's Restart=on-failure starts the home again because 74 is not in RestartPreventExitStatus.
  it("W3c the Cloud home supervisor stops with 1 on a 74 and systemd restarts it", () => {
    const run = (code: number) => {
      const launched: EventEmitter[] = [], stops: number[] = [];
      const spawnChild = (() => {
        const child = Object.assign(new EventEmitter(), { stdio: [null, null, null, new PassThrough(), null], kill: () => true });
        launched.push(child);
        return child;
      }) as unknown as typeof import("node:child_process").spawn;
      superviseHome({ env: {}, serverCommand: "node", serverArgs: [], envelope: () => "{}", attach: () => {}, spawnChild, onStop: c => stops.push(c) });
      launched[0]!.emit("exit", code);
      return { launches: launched.length, stops };
    };
    const unit = readFileSync(new URL("../deploy/cloud-home/murage-home.service", import.meta.url), "utf8");
    const prevent = (/^RestartPreventExitStatus=(.*)$/m.exec(unit)?.[1] ?? "").trim().split(/\s+/);
    expect({ lowDisk: run(LOW_DISK_START_EXIT), restore: run(75), restart: /^Restart=on-failure$/m.test(unit), prevents74: prevent.includes(String(LOW_DISK_START_EXIT)) })
      .toEqual({ lowDisk: { launches: 1, stops: [1] }, restore: { launches: 2, stops: [] }, restart: true, prevents74: false });
  });
});
