// q1024-memgate: rig-only preload (node --import) for the server under test (owner: q1024-memgate). It records, for every child process the server starts,
// how that child ENDED: the exit code and signal Node itself saw, and whether anyone sent it SIGKILL. A /proc poll cannot tell a clean exit from a
// forced death (a SIGKILLed helper is just as gone); this can. One JSON line per child: pid, cls, code, signal, killedWith. No argv text is written,
// only the class: "worker" = the memory worker (memory/worker.*, the helper MAIN ruling L is about), "proxy" = a memory mount proxy, "engine" = a fake engine
// process, "other". CHILDEXIT_LOG names the file; unset = does nothing.
import { createRequire } from "node:module";
import { appendFileSync } from "node:fs";
const log = process.env.CHILDEXIT_LOG;
if (log) {
  const { ChildProcess } = createRequire(import.meta.url)("node:child_process");
  const spawn = ChildProcess.prototype.spawn, kill = ChildProcess.prototype.kill;
  ChildProcess.prototype.spawn = function (options) {
    const r = spawn.call(this, options);
    const args = (this.spawnargs ?? []).join(" ");
    const cls = /[\\/]memory[\\/]worker\.\w+/.test(args) ? "worker" : /memory-proxy|murage-memory/.test(args) ? "proxy" : /fake-claude|claude-cli/.test(args) ? "engine" : "other";
    this.once("exit", (code, signal) => { try { appendFileSync(log, JSON.stringify({ pid: this.pid, cls, code, signal, killedWith: this.__mgKill ?? null }) + "\n"); } catch { /* the log dir is gone */ } });
    return r;
  };
  ChildProcess.prototype.kill = function (sig) { if (sig === "SIGKILL" || sig === 9) this.__mgKill = "SIGKILL"; return kill.call(this, sig); };
}
