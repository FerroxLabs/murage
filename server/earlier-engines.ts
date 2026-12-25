// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The desktop's answer to "has every engine of an earlier Murage run ended?" (earlier-run-hold.ts asks it before a chat is given back).
// This server holds the data folder's lease, so the earlier server is gone.
//   Windows       every engine runs in a job only its server holds, and ends with it (procs.ts engineJob): gone.
//   macOS, Linux  an engine outlives its server only as an orphan. The first look at the process list notes every process that could be one,
//                 by pid and start time; the answer is "gone" once none of those runs any more.
// A process could be one when it is an engine, runs as this user, was not started by this server, and looks as procs.ts starts an engine
// and a dead server leaves it: its own process group, no terminal, no living parent but the system's. The owner's own CLI in a terminal,
// an editor's, a desktop app and another Murage's engine are none of that. What can not be read is "unclear", never "gone".
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import type { EarlierRunAnswer, EarlierRunCheck } from "./earlier-run-hold.ts";
import { MATCHED_ENGINES, processVerdict } from "./engine-closed.ts";
import type { NativeProcess } from "./engine-exclusion.ts";
import { exclOps } from "./engine-fs.ts";
import { engineIdentities } from "./env-path.ts";

/** A process's group leader and whether it has a terminal. */
export interface ProcessPlace { group: number; terminal: boolean }

/** The engines engine-closed.ts has no names for; they are known by the program Murage runs. */
const OTHER_COMMANDS = ["pi", "copilot", "muse"];

export async function processPlaces(processes: readonly NativeProcess[]): Promise<Map<number, ProcessPlace>> {
  const places = new Map<number, ProcessPlace>();
  if (process.platform === "linux") {
    for (const { pid } of processes) {
      try {
        const text = readFileSync(`/proc/${pid}/stat`, "utf8"), rest = text.slice(text.lastIndexOf(")") + 2).split(" ");
        places.set(pid, { group: Number(rest[2]), terminal: rest[4] !== "0" });
      } catch { /* gone, or not readable: no place, so it counts */ }
    }
    return places;
  }
  const text = await new Promise<string>((resolve, reject) => {
    execFile("ps", ["-A", "-o", "pid=,pgid=,tty="], { encoding: "utf8", timeout: 3_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => error ? reject(error) : resolve(stdout));
  });
  for (const line of text.split("\n")) {
    const found = /^\s*(\d+)\s+(\d+)\s+(\S+)/.exec(line);
    if (found) places.set(Number(found[1]), { group: Number(found[2]), terminal: !/^[?-]+$/.test(found[3]!) });
  }
  return places;
}

const nameOf = (proc: NativeProcess): string => (proc.comm ?? proc.exe?.split("/").at(-1) ?? "").toLowerCase();

/** The processes an earlier server may have left behind, whatever program they are. */
export function leftBehind(processes: readonly NativeProcess[], places: ReadonlyMap<number, ProcessPlace>, own: { pid: number; uid: number | null }): NativeProcess[] {
  const byPid = new Map(processes.map(proc => [proc.pid, proc]));
  const above = (pid: number): Set<number> => {
    const seen = new Set<number>();
    for (let at = byPid.get(pid)?.ppid; at !== undefined && at > 0 && !seen.has(at); at = byPid.get(at)?.ppid) seen.add(at);
    return seen;
  };
  const ancestors = above(own.pid);
  // An orphan is handed to the system's first process, to a session manager, or to a process that also stands above this server.
  const orphan = (proc: NativeProcess): boolean => !byPid.has(proc.ppid) || proc.ppid === 1 || ancestors.has(proc.ppid) || nameOf(byPid.get(proc.ppid)!) === "systemd";
  return processes.filter(proc => {
    if (proc.pid === own.pid || ancestors.has(proc.pid) || above(proc.pid).has(own.pid)) return false;
    if (own.uid !== null && typeof proc.uid === "number" && proc.uid !== own.uid) return false;
    const place = places.get(proc.pid);
    if (!place) return true;
    if (place.terminal) return false;
    const leader = byPid.get(place.group);
    if (!leader) return true; // the engine that started it has ended
    if (leader.pid === proc.pid) {
      const parent = byPid.get(proc.ppid);
      return orphan(proc) || parent !== undefined && nameOf(parent) === "bwrap" && orphan(parent);
    }
    return nameOf(leader) === "bwrap" && orphan(leader); // the engine inside its sandbox (procs.ts startWrapped)
  });
}

/** Is one of these an engine? A desktop app that bears an engine's name is not one. */
function engineAmong(processes: readonly NativeProcess[], identities: readonly string[]): EarlierRunAnswer {
  let answer: EarlierRunAnswer = "gone";
  for (const engine of MATCHED_ENGINES) {
    const verdict = processVerdict(engine, processes, exclOps.ownPid(), identities);
    if (verdict.state === "open" && verdict.app === undefined) return "alive";
    if (verdict.state === "unknown") answer = "unclear";
  }
  return answer;
}

export function earlierEnginesCheck(configured: () => readonly string[], places: typeof processPlaces = processPlaces): EarlierRunCheck {
  let noted: Map<number, number> | undefined;
  return {
    async answer() {
      if (exclOps.mode === "win32") return "gone";
      const processes = exclOps.processes();
      if (!processes.some(proc => proc.pid === exclOps.ownPid())) return "unclear"; // a list without this process is not the whole list
      const left = leftBehind(processes, await places(processes), { pid: exclOps.ownPid(), uid: exclOps.ownUid() });
      noted ??= new Map(left.map(proc => [proc.pid, proc.start]));
      return engineAmong(left.filter(proc => noted!.get(proc.pid) === proc.start), engineIdentities("", [...configured(), ...OTHER_COMMANDS]));
    },
  };
}
