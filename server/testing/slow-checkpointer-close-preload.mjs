// SPDX-License-Identifier: AGPL-3.0-or-later
// Loaded into a real server with --import (consumer: server/server-close-order.test.ts). It changes no production decision:
//  - the log checkpointer (server/wal-maintenance.ts) gets its close request 1 s late, as a thread that is still copying takes it, and nothing here keeps the process alive meanwhile;
//  - `CLOSE-PROBE quiet` is printed once no start-up timer holds the process any more (server/engine-repick.ts holds one for up to 15 s), the state a server is in after its start.
import { createRequire, syncBuiltinESMExports } from "node:module";
import { isMainThread } from "node:worker_threads";
if (isMainThread) {
  const threads = createRequire(import.meta.url)("node:worker_threads"), RealWorker = threads.Worker;
  threads.Worker = class extends RealWorker {
    postMessage(message, ...rest) {
      if (message?.op !== "close") return super.postMessage(message, ...rest);
      process.stdout.write("CLOSE-PROBE checkpointer-asked\n");
      setTimeout(() => super.postMessage(message, ...rest), 1_000).unref();
    }
  };
  syncBuiltinESMExports();
  let quiet = 0;
  const look = setInterval(() => {
    quiet = process.getActiveResourcesInfo().some(name => name === "Timeout" || name === "Immediate") ? 0 : quiet + 1;
    if (quiet === 10) { clearInterval(look); process.stdout.write("CLOSE-PROBE quiet\n"); }
  }, 100);
  look.unref();
}
