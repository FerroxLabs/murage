// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Preload for the small-disk server only. Move the watchdog's clock independently of the storage worker and the retry timer.
import { registerHooks } from "node:module";
import { existsSync, readFileSync, statfsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { TurnWatchdog } from "../turn-watchdog.ts";

const scenario = process.env.DISK_SCENARIO;
if (scenario === "concurrent-io") {
  process.on("message", message => {
    if (message !== "sample-io") return;
    const stat = readFileSync("/proc/self/stat", "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const io = Object.fromEntries(readFileSync("/proc/self/io", "utf8").trim().split("\n").map(line => line.split(": ")));
    process.send({ pid: process.pid, cpuMs: (Number(fields[11]) + Number(fields[12])) * 10, writes: Number(io.syscw), bytes: Number(io.wchar) });
  });
} else if (scenario === "room" || scenario === "routine" || scenario === "stall" || scenario === "direct") {
  const { RoomTurnStallRegistry } = await import("../room-turn-timeout.ts");
  const register = RoomTurnStallRegistry.prototype.register;
  let registry;
  RoomTurnStallRegistry.prototype.register = function (...args) {
    registry = this;
    return register.apply(this, args);
  };
  const start = TurnWatchdog.prototype.start;
  TurnWatchdog.prototype.start = function () {
    this.opts.checkMs = 100;
    let advanced = 0;
    this.opts.now = () => {
      if (!advanced && existsSync("/strict/home-under-test/tick")) {
        advanced = (scenario === "routine" ? 6 : 21) * 60_000;
        console.log("watchdog tick", this.turns.size, registry?.handlers.size ?? 0, [...this.turns.values()].map(t => t.firstResponseMs));
      }
      return Date.now() + advanced;
    };
    start.call(this);
  };
} else {
  // Fill the real volume at the exact boundary, then let the original write or the engine failure run.
  function fill() {
    if (!existsSync("/strict/home-under-test") || !statfsSync("/strict").bavail) throw new Error("expected a fresh test disk");
    spawnSync("dd", ["if=/dev/zero", "of=/strict/fill-a", "bs=1M"], { stdio: "ignore" });
    if (statfsSync("/strict").bavail) throw new Error("test disk still has space");
    console.log("filled at", scenario);
  }
  if (scenario === "browser") {
    const { Store } = await import("../store.ts");
    const append = Store.prototype.appendMessage;
    Store.prototype.appendMessage = function (...args) {
      if (new Error().stack.includes("appendBrowserUnavailable")) fill();
      return append.apply(this, args);
    };
  } else if (scenario === "spend") {
    // At the last spend check, before dispatch invokes the adapter. A refusal after invocation is unsafe to requeue.
    globalThis.fillAtSpend = fill;
    registerHooks({ load(url, context, next) {
      if (!url.endsWith("/server/index.ts")) return next(url, context);
      const source = readFileSync(new URL(url), "utf8");
      const gate = "return key ? spendGate.dispatchStart(key, turn.threadId, dispatch) : dispatch();";
      if (!source.includes(gate)) throw new Error("missing spend check");
      return { format: "module-typescript", shortCircuit: true,
        source: source.replace(gate, 'globalThis.fillAtSpend(); throw new SpendGateRefusal([{ kind: "limit" }]);') };
    } });
  } else {
    const { ClaudeDriver } = await import("../drivers/claude.ts");
    const { SpendGateRefusal } = await import("../spend-gate.ts");
    const create = ClaudeDriver.create;
    ClaudeDriver.create = async function (...args) {
      const instance = await create.apply(this, args);
      if (scenario === "unconfirmed stop") {
        const interrupt = instance.adapter.interruptTurn.bind(instance.adapter);
        instance.adapter.interruptTurn = async (threadId, turnId) => {
          await interrupt(threadId, turnId);
          console.log("withholding close", threadId, turnId);
          return { closeConfirmed: false, reason: "timeout" };
        };
        instance.adapter.awaitTurnTeardown = async () => ({ closeConfirmed: false, reason: "timeout" });
        return instance;
      }
      instance.adapter.sendTurn = async turn => {
        if (scenario === "uncertain") turn.beforeSubmit();
        fill();
        if (scenario === "after invocation") throw new SpendGateRefusal([{ kind: "limit" }]);
        throw new Error("MEMORY_CONTEXT_REVOKED");
      };
      return instance;
    };
  }
}
