// cua-driver 0.84.1 in all three places (this computer, the Local VM / VPS image, the cloud box): one version, usage reports and the
// driver's own update check off wherever Murage starts or calls it, an update that lands while the old driver is running, and every
// tool Murage names still served. cua-tools-0.84.1.json is the real 0.84.1 tools/list.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { CUA_DRIVER_VERSION as CONTAINER_VERSION, cuaExecArgs, managedImageDockerfile } from "./container-computer.ts";
import { CUA_DRIVER_VERSION as LOCAL_VERSION, PENDING_GRANT_TOOLS } from "./local-computer.ts";
import { ensureRemoteCuaCommand, REMOTE_CUA_VERSION, remoteComputerBootstrapCommand } from "./remote-computer.ts";
import { screenClass } from "./screen-bind.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const SERVED = Object.keys(JSON.parse(readFileSync(join(import.meta.dirname, "testing", "cua-tools-0.84.1.json"), "utf8")).tools);

it("this computer, the Local VM image and the cloud box run the same driver version", () => {
  expect([LOCAL_VERSION, CONTAINER_VERSION, REMOTE_CUA_VERSION]).toEqual(["0.84.1", "0.84.1", "0.84.1"]);
});

it("every driver start and call in the Local VM image and on the cloud box turns usage reports and the update check off", () => {
  const starts = [
    managedImageDockerfile().split("\n").find(line => line.includes(" serve --socket "))!,
    ensureRemoteCuaCommand().split("\n").find(line => line.includes(" serve --socket "))!,
    cuaExecArgs(["mcp"]).join(" "),
    /const CUA_ENV = "([^"]+)"/.exec(readFileSync(join(import.meta.dirname, "computer-proxy.ts"), "utf8"))![1]!,
  ];
  for (const start of starts) {
    expect(start).toContain("CUA_DRIVER_RS_TELEMETRY_ENABLED=0");
    expect(start).toContain("CUA_DRIVER_RS_UPDATE_CHECK=false");
  }
  // And for whoever else starts it in the container, a person in its terminal too: said before the driver is first used.
  expect(managedImageDockerfile().split("cua-driver")[0]).toContain("\nENV CUA_DRIVER_RS_TELEMETRY_ENABLED=0 CUA_DRIVER_RS_UPDATE_CHECK=false\n");
});

// Bots in the Local VM and on a VPS get the driver's whole list. 0.73.1 served these three beside the ones 0.84.1 serves, and said itself what to use instead.
it("every tool a bot had in the Local VM is still served, or the driver named its replacement", () => {
  // install_ffmpeg: 0.84.1's own start_recording answers "ffmpeg not found on PATH. Install with: ... apt install ffmpeg (Linux)."
  const replacedBy = { get_accessibility_tree: ["list_windows", "list_apps", "get_window_state"], replay_trajectory: ["run_steps"], install_ffmpeg: [] };
  const had = ["bring_to_front", "browser_click", "browser_dialog", "browser_download", "browser_motion_policy", "browser_navigate",
    "browser_pointer", "browser_prepare", "browser_select", "browser_set_input_files", "browser_type", "check_for_update", "check_permissions",
    "click", "clipboard_read", "clipboard_write", "double_click", "drag", "end_session", "get_accessibility_tree", "get_agent_cursor_state",
    "get_browser_state", "get_config", "get_cursor_position", "get_desktop_state", "get_guide", "get_recording_state", "get_screen_size",
    "get_session", "get_window_state", "health_report", "hotkey", "install_extension", "install_ffmpeg", "invoke_menu", "kill_app", "launch_app",
    "list_apps", "list_sessions", "list_windows", "mouse_button_down", "mouse_button_up", "mouse_drag", "move_cursor", "page", "parallel_mouse_drag",
    "parse_visual_regions", "press_key", "replay_trajectory", "right_click", "run_script", "run_steps", "scroll", "set_agent_cursor_badge",
    "set_agent_cursor_enabled", "set_agent_cursor_motion", "set_agent_cursor_theme", "set_config", "set_value", "set_window_frame",
    "start_recording", "start_session", "stop_recording", "type_text", "verify_state", "zoom"];
  const gone = had.filter(name => !SERVED.includes(name));
  expect(gone).toEqual(Object.keys(replacedBy).sort());
  expect(Object.values(replacedBy).flat().filter(name => !SERVED.includes(name))).toEqual([]);
});

it("every tool a bot could use on this computer before is still served", () => {
  const usable = ["click", "double_click", "right_click", "drag", "scroll", "set_value", "invoke_menu", "get_window_state", "zoom", "bring_to_front",
    "set_window_frame", "type_text", "press_key", "hotkey", "launch_app", "kill_app", "list_windows", "list_apps", "start_session", "end_session",
    "get_session", "list_sessions", "check_permissions", "get_screen_size", "get_cursor_position", "move_cursor", "health_report",
    "set_agent_cursor_enabled", "set_agent_cursor_motion", "get_agent_cursor_state", "set_agent_cursor_theme", "set_agent_cursor_badge"];
  expect(usable.filter(name => screenClass(name) === "never")).toEqual([]);
  expect([...usable, ...PENDING_GRANT_TOOLS.map(tool => tool.name)].filter(name => !SERVED.includes(name))).toEqual([]);
});

// Linux only: the real set-up script the box runs, with its folders moved into a temp dir. The old driver is a real running program at the
// driver's path, so the kernel refuses to write over it exactly as on a box.
describe.skipIf(process.platform !== "linux")("the cloud box moves to the pinned driver while the old one is running", () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => { for (const clean of cleanups.splice(0).reverse()) clean(); });

  function box(options: { marker?: boolean; interrupted?: boolean; firstStop?: string }) {
    const root = mkdtempSync(join(tmpdir(), "murage-cua-box-"));
    cleanups.push(() => removeTempDirSync(root));
    const opt = join(root, "opt"), tmp = join(root, "tmp"), bin = join(root, "bin"), log = join(root, "driver.log");
    for (const dir of [opt, tmp, bin]) mkdirSync(dir);
    const driver = join(opt, "cua-driver");
    copyFileSync("/bin/sleep", driver);
    chmodSync(driver, 0o755);
    const old: ChildProcess = spawn(driver, ["300"], { stdio: "ignore", windowsHide: true });
    cleanups.push(() => { old.kill("SIGKILL"); });
    if (options.marker) writeFileSync(join(opt, `cua-${REMOTE_CUA_VERSION}-ready`), "");
    if (options.interrupted) writeFileSync(join(tmp, "muragebox-cua-installing"), "");
    const tool = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    // firstStop: an older driver is serving, and this is what happens at the first try to stop it.
    if (options.firstStop) writeFileSync(join(root, "serving"), String(old.pid));
    // The new driver: reports the pinned version, answers status once it serves, and records what it was asked to do.
    writeFileSync(join(root, "new-driver"), `#!/bin/bash
[ "$1" = --version ] || [ "$CUA_DRIVER_RS_TELEMETRY_ENABLED,$CUA_DRIVER_RS_UPDATE_CHECK" = 0,false ] || echo "reporting on: $1" >> "${log}"
[ "$1" = --version ] && { echo "cua-driver ${REMOTE_CUA_VERSION}"; exit 0; }
[ "$1" = status ] && { [ -e "${root}/serving" ]; exit; }
echo "$1" >> "${log}"
[ "$1" = stop ] && [ -n "${options.firstStop ?? ""}" ] && [ ! -e "${root}/tried" ] && { touch "${root}/tried"; ${options.firstStop ?? ":"}; exit 0; }
[ "$1" = stop ] && { kill "$(cat "${root}/serving")"; rm -f "${root}/serving"; }
[ "$1" = serve ] && { echo $$ > "${root}/serving"; exec sleep 30; }
exit 0
`);
    cleanups.push(() => { if (existsSync(join(root, "serving"))) process.kill(Number(readFileSync(join(root, "serving"), "utf8"))); });
    const packed = spawnSync("python3", ["-I", "-c", "import sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],'w') as z: z.write(sys.argv[2],'cua_driver/bin/cua-driver')",
      join(root, "new.whl"), join(root, "new-driver")], { windowsHide: true, encoding: "utf8" });
    expect(packed.stderr).toBe("");
    const wheelSha = createHash("sha256").update(readFileSync(join(root, "new.whl"))).digest("hex");
    tool("sudo", 'exec "$@"');
    tool("curl", `echo download >> "${log}"; while [ "$1" != -o ]; do shift; done; cp "${root}/new.whl" "$2"`);
    for (const name of ["pkill", "tmux", "xdotool", "convert", "apt-get"]) tool(name, "exit 0");
    const run = () => {
      const command = remoteComputerBootstrapCommand("Test Bot")
        .replaceAll("/tmp/", `${tmp}/`).replaceAll("/opt/muragebox", opt).replace(/sha=[0-9a-f]{64}/g, `sha=${wheelSha}`);
      return spawnSync("/bin/bash", ["-c", command], { windowsHide: true, encoding: "utf8", env: { PATH: `${bin}:${process.env.PATH}`, HOME: root, DISPLAY: ":0" } });
    };
    const installing = () => spawnSync("flock", ["-n", join(tmp, "muragebox-cua-install.lock"), "true"], { windowsHide: true }).status !== 0;
    const settled = async () => { await new Promise(done => setTimeout(done, 250)); for (let i = 0; i < 200 && installing(); i++) await new Promise(done => setTimeout(done, 25)); };
    const version = () => spawnSync(driver, ["--version"], { windowsHide: true, encoding: "utf8" }).stdout.trim();
    const calls = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
    return { run, settled, installing, version, calls, driver, old, serving: () => existsSync(join(root, "serving")) };
  }

  // marker: a box that was updated once, went back to an older Murage (which put its own driver there) and came forward again.
  // interrupted: the box was stopped in the middle of an earlier install.
  it.each([{ marker: false, interrupted: false }, { marker: true, interrupted: false }, { marker: false, interrupted: true }])("the new driver is in place and is the one serving (leftover ready file: $marker, install interrupted: $interrupted)", async (options) => {
    const machine = box(options);
    expect(machine.run().stdout).toContain("bootstrapped");
    await machine.settled();
    expect(machine.version()).toBe(`cua-driver ${REMOTE_CUA_VERSION}`);
    expect(machine.serving()).toBe(true);
    // The driver now running must not hold the install lock, or the next version could never be installed.
    expect(machine.installing()).toBe(false);
    const calls = machine.calls();
    expect(calls.indexOf("stop"), calls.join()).toBeGreaterThan(-1);
    expect(calls.lastIndexOf("serve")).toBeGreaterThan(calls.indexOf("stop"));
    // Even a status or stop call reports usage when the switch is missing.
    expect(calls.filter(call => call.startsWith("reporting on"))).toEqual([]);
    // A second set-up of an up-to-date box downloads and restarts nothing.
    machine.run();
    await machine.settled();
    expect(machine.calls()).toEqual(calls);
  });

  // The box outlives this Murage: 1.0.26 calls the same driver without the switches, and so does a person in the box's terminal.
  it("the driver on the box sends no usage report and checks for no update when it is started without the switches", async () => {
    const machine = box({});
    machine.run();
    await machine.settled();
    const { CUA_DRIVER_RS_TELEMETRY_ENABLED: _reports, CUA_DRIVER_RS_UPDATE_CHECK: _check, ...plain } = process.env;
    for (const args of [["status"], ["call", "get_screen_size", "two words"], ["stop"]]) spawnSync(machine.driver, args, { windowsHide: true, env: plain });
    expect(machine.calls().slice(-2)).toEqual(["call", "stop"]);
    expect(machine.calls().filter(call => call.startsWith("reporting on"))).toEqual([]);
  });

  it.each([{ what: "the box stops at that moment", firstStop: "kill -9 $PPID" }, { what: "the old driver ignores the stop", firstStop: ":" }])("an old driver left running is replaced at the next set-up ($what)", async ({ firstStop }) => {
    const machine = box({ firstStop });
    machine.run();
    await machine.settled();
    expect(machine.calls().filter(call => call === "stop" || call === "serve")).toEqual(["stop"]);
    expect(machine.version()).toBe(`cua-driver ${REMOTE_CUA_VERSION}`);
    machine.run();
    await machine.settled();
    expect(machine.calls().filter(call => call === "stop" || call === "serve")).toEqual(["stop", "stop", "serve"]);
    expect(machine.old.signalCode).toBe("SIGTERM");
  });
});
