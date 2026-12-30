/** The bounded wait for owned work (harness children, quit stages, native
 * helper exits). A deadline reports uncertainty; it never releases ownership. */
export const OWNED_WORK_TIMEOUT_MS = 10_000;

/** What main sends the harness to ask it to close by itself (server/index.ts
 * answers it like SIGTERM). Windows has no signal for this: utilityProcess
 * kill() there is TerminateProcess, so no handler runs and the harness never
 * writes "Stopped: Murage closed while this was running" (G12). */
export const GRACEFUL_CLOSE_MESSAGE = Object.freeze({ type: "murage:close" });
/** The harness's own shutdown gives up after 6 s (server/graceful-shutdown.ts),
 * but closing its data files may take 7.5 s on paper (file workers 3 s,
 * server/shutdown-seal.ts; the WAL checkpointer 3 + 1.5 s, wal-maintenance.ts).
 * Past this, main stops waiting for it and kills it. A harness that exits
 * sooner ends the wait at once, so a normal quit is not slower. */
export const GRACEFUL_CLOSE_TIMEOUT_MS = 10_000;
/** The longest a graceful stop can take: the grace period, then the kill wait.
 * A caller's own deadline for stop() must be at least this. */
export const SERVER_CHILD_STOP_TIMEOUT_MS = GRACEFUL_CLOSE_TIMEOUT_MS + OWNED_WORK_TIMEOUT_MS;

/** Observe an exact owned child from the instant it is forked. A successful
 * kill call is only a request: only exit permits another persistent writer.
 * With gracefulClose, stop() first asks the child to close and waits a
 * bounded time for it to exit, then kills it. */
export function createServerChildLifecycle(child, { timeoutMs = OWNED_WORK_TIMEOUT_MS, gracefulClose = false, graceMs = GRACEFUL_CLOSE_TIMEOUT_MS } = {}) {
  let exited = child.exitCode != null || child.signalCode != null;
  let failed = false;
  let resolveExit;
  const exit = new Promise((resolve) => { resolveExit = resolve; });
  if (exited) resolveExit();
  // An Electron utility process has no pid until 'spawn' and none again by
  // 'exit' (a Node child process has one from fork). Keep the pid seen at
  // spawn so the exit record can still name the child.
  let pid = typeof child.pid === "number" ? child.pid : undefined;
  let exitCode = child.exitCode ?? null;
  const notePid = () => { if (typeof child.pid === "number") pid = child.pid; };
  child.once("spawn", notePid);
  child.once("exit", (code) => {
    notePid();
    if (typeof code === "number") exitCode = code;
    exited = true; resolveExit();
  });
  // UtilityProcess/ChildProcess errors must not become an unhandled event.
  // An error without exit is NOT evidence the child no longer owns data.
  child.on("error", () => { failed = true; });
  let stopping = null;
  let stopRequested = false;
  return {
    /** True once this app asked the child to stop, whatever its exit code.
     * An exit nobody asked for is a crash even when the code is 0. */
    get stopRequested() { return stopRequested; },
    get exited() { return exited; },
    /** The child's PID and exit code once it exited; null before. The parent
     * hands this to its lease release so a cleanly exited child's record clears. */
    get exitedRecord() { return exited && typeof pid === "number" ? Object.freeze({ pid, code: exitCode }) : null; },
    get failed() { return failed; },
    exit,
    /** Send the child a message; false once it exited or its port is closed. */
    post(message) {
      if (exited) return false;
      try { child.postMessage(message); return true; }
      catch { return false; }
    },
    stop({ graceful = gracefulClose } = {}) {
      stopRequested = true;
      if (exited) return Promise.resolve();
      if (stopping) return stopping;
      const operation = (async () => {
        // Writers may need the worker stop plus server cleanup. Keep the same total stop budget.
        const extraGrace = graceful && this.writing ? timeoutMs / 2 : 0;
        if (graceful && await askToClose(child, exit, graceMs + extraGrace)) return;
        try { child.kill(); }
        catch { /* Exit may race kill; otherwise the bounded wait refuses. */ }
        await awaitOwnedWork(exit, "The owned harness has not exited", timeoutMs - extraGrace);
      })();
      stopping = operation;
      void operation.then(() => { stopping = null; }, () => { stopping = null; });
      return operation;
    },
  };
}

/** True once the child exited within graceMs of being asked to close. A
 * child that cannot be asked (no message channel, a closed port) is not
 * waited for. */
async function askToClose(child, exit, graceMs) {
  try { child.postMessage(GRACEFUL_CLOSE_MESSAGE); }
  catch { return false; }
  let timer;
  try {
    return await Promise.race([
      exit.then(() => true),
      new Promise((resolve) => { timer = setTimeout(() => resolve(false), graceMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** A deadline reports uncertainty, never successful cleanup. Keep the work
 * observed so its late rejection cannot escape after the caller retries. */
export async function awaitOwnedWork(work, label, timeoutMs = OWNED_WORK_TIMEOUT_MS) {
  let timer;
  try {
    await Promise.race([
      work,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label}; Murage kept installation ownership. Wait and retry Quit.`)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
