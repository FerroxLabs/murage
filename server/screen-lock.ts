// SPDX-License-Identifier: AGPL-3.0-or-later
// Protocol 1. Murage owns this handle. Standalone Fuigo and Take the Wheel own their respective handles.
import { execFileSync, spawnSync } from "node:child_process";
import { writeFileAtomic } from "./atomic.ts";
import { fchmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { loadExclusionAddon } from "./engine-exclusion.ts";

const windows = process.platform === "win32";
const mac = process.platform === "darwin";
const unsafe = "Murage can't lock your screen for screen control. Check the screen control folder and file.";
const network = "Murage needs a local home folder for screen control. A network drive can't share the screen lock.";

function local(path: string): boolean {
  const resolved = realpathSync.native(path);
  if (windows) {
    if (resolved.startsWith("\\\\")) return false;
    const drive = loadExclusionAddon()?.driveInfo?.(resolved);
    return drive?.type === "Fixed" || drive?.type === "Removable";
  }
  const lines = mac ? execFileSync("/sbin/mount", { encoding: "utf8" }) : readFileSync("/proc/self/mountinfo", "utf8");
  let length = 0, ok = false;
  for (const line of lines.split("\n")) {
    const mount = mac ? / on (.+) \((.*)\)$/.exec(line) : /^\S+ \S+ \S+ \S+ (\S+) .* - (\S+)/.exec(line);
    if (!mount) continue;
    const root = mount[1].replace(/\\([0-7]{3})/g, (_, n) => String.fromCharCode(parseInt(n, 8)));
    if (root.length < length || !(root === "/" || root === resolved || resolved.startsWith(root + "/"))) continue;
    length = root.length;
    ok = mac ? mount[2].split(", ").includes("local") : !/^(nfs|cifs|smb|9p|afs|ceph|glusterfs|fuse\.(sshfs|rclone|davfs|s3fs))/.test(mount[2]);
  }
  return ok;
}

function holder(dir: string): string {
  try {
    const path = join(dir, "info.json");
    const stat = lstatSync(path);
    if (stat.isFile() && stat.size <= 4096) {
      const { pid, product } = JSON.parse(readFileSync(path, "utf8"));
      const name = product === "fuigo" ? "Fuigo" : product === "take-the-wheel" ? "Take the Wheel" : product === "murage" ? "Murage" : null;
      if (name && Number.isInteger(pid) && pid > 0 && process.kill(pid, 0)) return name + " is using your screen right now. Try again when it has finished.";
    }
  } catch { /* Missing, stale or unreadable hints say nothing about the lock. */ }
  return "Another program is using your screen right now.";
}

/** Only the open file description owns the lock. Never unlink it or pass it to the driver. */
export async function takeScreenLock(current: () => boolean): Promise<string | ((() => void) & { fd: number })> {
  let fd: number | undefined;
  try {
    const { homedir, uid } = userInfo();
    if (!local(homedir)) return network;
    const dir = join(homedir, windows ? "AppData/Local/ScreenControl" : mac ? "Library/Application Support/ScreenControl" : ".local/state/screen-control");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const folder = lstatSync(dir);
    if (!folder.isDirectory() || (!windows && folder.uid !== uid)) return unsafe;
    if (!local(dir)) return network;
    if (!windows) {
      const directory = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        if (fstatSync(directory).uid !== uid) return unsafe;
        fchmodSync(directory, 0o700);
      } finally { closeSync(directory); }
    }
    const file = join(dir, "lock");
    // Node does not export UV_FS_O_EXLOCK (Windows share-none) or Darwin's O_EXLOCK.
    const extra = windows ? 0x10000000 : constants.O_NOFOLLOW | constants.O_NONBLOCK | (mac ? 0x20 : 0);
    for (let attempt = 0; ; attempt++) {
      if (!current()) return unsafe;
      try {
        const before = lstatSync(file, { throwIfNoEntry: false });
        if (before && (!before.isFile() || before.nlink !== 1)) return unsafe;
        fd = openSync(file, constants.O_RDWR | constants.O_CREAT | extra, 0o600);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (windows && code === "EBUSY" && attempt < 4) { await delay(200); continue; }
        return (windows && code === "EBUSY") || (mac && code === "EAGAIN") ? holder(dir) : unsafe;
      }
    }
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1) return unsafe;
    if (!windows) {
      const named = lstatSync(file);
      if (!named.isFile() || named.dev !== opened.dev || named.ino !== opened.ino || opened.uid !== uid) return unsafe;
    }
    if (!windows && !mac) {
      // Only flock gets fd 3. Its lock survives on our original descriptor after it exits.
      const result = spawnSync("/usr/bin/flock", ["-n", "-x", "3"], { stdio: ["ignore", "ignore", "ignore", fd] });
      if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return "Murage needs flock to use your screen. Install util-linux and try again.";
      if (result.status !== 0) return result.status === 1 ? holder(dir) : unsafe;
    }
    writeFileAtomic(join(dir, "info.json"), JSON.stringify({
      protocol: 1, product: "murage", pid: process.pid, started_at: new Date().toISOString(),
    }), { mode: 0o600 });
    const handle = fd;
    fd = undefined;
    return Object.assign(() => closeSync(handle), { fd: handle });
  } catch { return unsafe; }
  finally { if (fd !== undefined) closeSync(fd); }
}
