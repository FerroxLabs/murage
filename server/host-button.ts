// SPDX-License-Identifier: AGPL-3.0-or-later
import { spawn } from "node:child_process";
import { withHideInherit } from "../shared/win-hide-child-process.mjs";
import { exclusionAddonPath } from "./engine-exclusion.ts";

// The observer must outlive a crashing harness. It holds a duplicate of the
// share-none lock on fd 3. No later process can replay an old press.
const observer = `
const [file, pid, button, ...keys] = process.argv.slice(1);
const parts = [1, ...keys.map(Number).reverse()];
const requested = parts.reduce((mask, part) => mask | part, 0);
const device = require(file);
if (!require("node:fs").fstatSync(3).isFile() || !device.watchButton(+pid, +button, requested)) process.exit();
let sent = false, lost = false;
process.stdin.on("data", bytes => {
  if (sent || bytes.toString() !== "s") process.exit();
  sent = true;
});
process.stdin.on("error", () => process.exit());
process.stdin.on("end", () => {
  if (!sent) process.exit();
  lost = true;
  setTimeout(() => {
    // No pass is left: release everything that is still held.
    const press = device.pollButton();
    if (press > 0 && device.driverGone()) letGo(press, true);
    process.exit();
  }, 5000);
});
process.stdout.write("1");
// The button is released before the keys. A pass stops at a release that has
// to be repeated.
function letGo(press, last) {
  for (const part of parts) {
    if ((press & part) && device.buttonDown(part) && device.releaseButton(part, part === 8 || part === 16) === false && !last) return false;
  }
  return true;
}
function pump() {
  const press = device.pollButton();
  if (press < 0) process.exit();
  // After a refusal, stay for the next pass until everything is up, a person
  // takes over, or the limit above ends this process.
  if (lost && device.driverGone() && letGo(press)) process.exit();
  setImmediate(pump);
}
pump();
`;

// Bit 0 is the button. The pinned Windows driver presses only the left
// variants of these modifiers, in request order, and releases in reverse.
function modifierBit(key: unknown) {
  switch (typeof key === "string" && key.toLowerCase()) {
    case "shift": return 2;
    case "ctrl": case "control": return 4;
    case "alt": case "menu": case "option": return 8;
    case "win": case "meta": case "windows": case "cmd": case "command": return 16;
    default: return 0;
  }
}

export function watchPress(fd: number, pid: number, params: Record<string, unknown>) {
  const { name } = params;
  if (name !== "drag" && name !== "click" && name !== "right_click" && name !== "double_click") return;
  const { button: requested = "left", modifier } = (params.arguments ?? {}) as { button?: unknown; modifier?: unknown };
  const button = name === "right_click" ? "right" : name === "double_click" ? "left" : requested;
  const keys = name !== "double_click" && Array.isArray(modifier) ? [...new Set(modifier.map(modifierBit).filter(Boolean))] : [];
  const vk = button === "left" ? 1 : button === "right" ? 2 : button === "middle" ? 4 : undefined;
  const file = exclusionAddonPath();
  if (!vk || !file || !Number.isInteger(pid) || pid <= 0 || pid > 0xffffffff) return;
  try {
    const child = spawn(process.execPath, ["-e", observer, file, String(pid), String(vk), ...keys.map(String)], withHideInherit({
      windowsHide: true, detached: true, stdio: ["pipe", "pipe", "ignore", fd] as ["pipe", "pipe", "ignore", number],
      env: { ELECTRON_RUN_AS_NODE: "1", SystemRoot: process.env.SystemRoot },
    }));
    const { stdin, stdout } = child;
    let deadline: ReturnType<typeof setTimeout>;
    const done = new Promise<void>(resolve => child.once("close", () => { clearTimeout(deadline); resolve(); }));
    const stop = () => {
      if (!stdin?.writable) return;
      stdin.end("r");
      deadline = setTimeout(() => child.kill(), 1000);
    };
    child.on("error", stop);
    if (!stdin || !stdout) return;
    stdin.on("error", () => {});
    const ready = new Promise<void>(resolve => {
      const timer = setTimeout(() => { child.kill(); resolve(); }, 1500);
      const finish = () => { clearTimeout(timer); resolve(); };
      stdout.once("data", finish);
      stdout.on("error", stop);
      void done.then(finish);
    });
    return {
      ready,
      sent() { if (stdin.writable) stdin.write("s"); },
      finish(replied: boolean) {
        if (replied) stop();
        else if (stdin.writable) {
          stdin.end();
          deadline = setTimeout(() => child.kill(), 6000);
        }
        return done;
      },
    };
  } catch { return; } // Failure to observe must not block an authorized action.
}
