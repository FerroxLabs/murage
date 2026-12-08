// SPDX-License-Identifier: AGPL-3.0-or-later
// q1025-forgetblank-fable (owner: q1025-forgetblank-fable; consumer: server/memory/forgetkill-1025.test.ts lateSettle; the code under test:
// server/memory/worker-controller.ts tick, the owner-delete batch's grant). Loaded with --import into the booted real server (NODE_OPTIONS).
// It changes no result and no message: it only delivers the memory helper's grant messages to the server LATE_MS late, in their order.
// That fixes the order a loaded machine picks about once in 25 starts (probe traces of forgetkill :322): the helper's "initialised" is
// read, the tick it wakes forms the owner-delete batch, and only then is the helper's settle of its open ticket read (the ticket the tick
// took for a pool the helper still held), followed by the helper's own background ask, refused on an idle minute.
import { ChildProcess } from "node:child_process";
import { writeSync } from "node:fs";

const LATE_MS = 500, LATE = new Set(["bg-grant-settle", "bg-grant-request"]);
const emit = ChildProcess.prototype.emit;
const said = new Set();
ChildProcess.prototype.emit = function (event, ...args) {
  const type = event === "message" ? args[0]?.type : undefined;
  if (!LATE.has(type)) return Reflect.apply(emit, this, [event, ...args]);
  if (!said.has(type)) { said.add(type); writeSync(1, `FORGETKILL-LATESETTLE held ${type}\n`); }
  setTimeout(() => Reflect.apply(emit, this, [event, ...args]), LATE_MS);
  return true;
};
