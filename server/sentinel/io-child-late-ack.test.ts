// SPDX-License-Identifier: AGPL-3.0-or-later
// fr-iometer1r M1: a final receipt read after its child has stopped waiting for the acknowledgement. The child sends its final
// receipt and leaves; the server's loop was busy, so it reads the receipt after the child's end of the channel closed. The receipt
// is sealed and charged; only its acknowledgement cannot go out. That failed send used to reach the child's "error" event, which
// made the server's io meter unknown until the process restarted.
// Real processes: a child on a real IPC channel and this process's observer (observeChildIo), the one every owned launch uses.
import { expect, it } from "vitest";
import { spawn } from "node:child_process";
import { observeChildIo, ownedChildIoBytes, ownedChildIoKnown } from "./io-child-receipts.ts";

const CHILD = `const g=process.argv[1];process.send({type:"io",ioProtocol:1,generation:g,sequence:1,fsWriteBlocks:0,ioBytes:4096,known:true,final:true},()=>process.exit(0));`;

it("IOMETER a final receipt read after its child left (the acknowledgement cannot be sent) keeps the server's io known", async () => {
  expect(ownedChildIoKnown()).toBe(true);
  const generation = "fixture-late-ack";
  const child = spawn(process.execPath, ["-e", CHILD, generation], { stdio: ["pipe", "pipe", "pipe", "ipc"] });
  const finals: boolean[] = [];
  // A launched child always has other "error" listeners beside the observer's (the mount transport's, the job's), so a second
  // failed send is never an unhandled error; the observer's own listener is the one under test.
  child.on("error", () => {});
  observeChildIo(child, generation, { onIo: reading => { finals.push(reading.final); } });
  // Not events.once: it rejects on the child's "error" event, the very event this checks the observer survives.
  const closed = new Promise(resolve => child.once("close", (...status) => resolve(status)));
  // The server's loop is busy while the child sends its final receipt and leaves.
  const busyUntil = Date.now() + 600; while (Date.now() < busyUntil) { /* busy */ }
  expect(await closed).toEqual([0, null]);
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(finals, "the final receipt was read").toEqual([true]);
  expect(ownedChildIoBytes(), "and charged").toBe(4096);
  expect(ownedChildIoKnown(), "a sealed final receipt whose acknowledgement could not be sent keeps the server's io known").toBe(true);
});
