// Shared provisioning and shell contract for the cloud computer's Cua Driver.
// The box command API is the transport boundary: the daemon stays loopback-only
// inside the VM and Murage never exposes another inbound port.

export const REMOTE_CUA_VERSION = "0.84.1";
export const REMOTE_CUA_EXECUTABLE = "/opt/muragebox/cua-driver";
/** The driver itself. REMOTE_CUA_EXECUTABLE is a two-line script in front of it that turns its usage reports and update check off:
 * the box outlives the Murage that set it up, and an older Murage or a person in the box's terminal starts it without the switches. */
const REMOTE_CUA_BINARY = `${REMOTE_CUA_EXECUTABLE}.bin`;
/** Written last, once the old driver has stopped. */
const REMOTE_CUA_READY = `/opt/muragebox/cua-${REMOTE_CUA_VERSION}-ready`;
export const REMOTE_CUA_SOCKET = "/opt/muragebox/run/cua.sock";
export const REMOTE_CUA_SESSION = "murage";
/** Said once at the top of ensureRemoteCuaCommand, which runs before every other use of the driver in a box script: even a bare
 * `status` or `stop` call sends a usage report otherwise. */
const REMOTE_CUA_QUIET = "export CUA_DRIVER_RS_TELEMETRY_ENABLED=0 CUA_DRIVER_RS_UPDATE_CHECK=false";
export const REMOTE_CDP_HELPER = "/opt/muragebox/murage-cdp.mjs";

const REMOTE_CUA_WHEELS = {
  x86_64: {
    url: "https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.84.1/cua_driver-0.84.1-py3-none-manylinux_2_31_x86_64.whl",
    sha256: "0fb99ccb25e56e4b890208162b24c1dc444332adad761f9fd96412202115fd53",
  },
  aarch64: {
    url: "https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.84.1/cua_driver-0.84.1-py3-none-manylinux_2_31_aarch64.whl",
    sha256: "d7370b487875f4fa496544043cfeaa6adc62671b3e01f34a5c232d59a1a4020d",
  },
} as const;

const CDP_HELPER_SOURCE = String.raw`const [action, encoded = ""] = process.argv.slice(2);
const input = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8") || "{}");
const pages = await fetch("http://127.0.0.1:9222/json/list").then((r) => r.json());
const page = pages.find((item) => item.type === "page" && item.webSocketDebuggerUrl);
if (!page) throw new Error("no debuggable browser page");
if (input.url && page.url !== input.url) throw new Error("page changed; take a new browser snapshot");
const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  socket.addEventListener("open", resolve, { once: true });
  socket.addEventListener("error", () => reject(new Error("DevTools connection failed")), { once: true });
});
let nextId = 0;
const pending = new Map();
socket.addEventListener("message", (event) => {
  const message = JSON.parse(String(event.data));
  if (!message.id) return;
  const waiter = pending.get(message.id);
  if (!waiter) return;
  pending.delete(message.id);
  if (message.error) waiter.reject(new Error(message.error.message));
  else waiter.resolve(message.result ?? {});
});
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++nextId;
  pending.set(id, { resolve, reject });
  socket.send(JSON.stringify({ id, method, params }));
});
const refId = (value) => {
  const match = /^b(\d+)$/.exec(String(value ?? ""));
  if (!match) throw new Error("invalid or stale browser ref; take a new snapshot");
  return Number(match[1]);
};
if (action === "snapshot") {
  await send("Accessibility.enable");
  const { nodes = [] } = await send("Accessibility.getFullAXTree", { depth: 14 });
  const useful = new Set(["button", "checkbox", "combobox", "heading", "link", "menuitem", "radio", "searchbox", "slider", "spinbutton", "switch", "tab", "textbox"]);
  const elements = [];
  for (const node of nodes) {
    const role = String(node.role?.value ?? "").toLowerCase();
    const name = String(node.name?.value ?? "").replace(/\s+/g, " ").trim().slice(0, 180);
    const backend = Number(node.backendDOMNodeId ?? 0);
    if (!backend || !useful.has(role) || (!name && role !== "textbox" && role !== "searchbox")) continue;
    const disabled = node.properties?.some((property) => property.name === "disabled" && property.value?.value === true) ?? false;
    elements.push({ ref: "b" + backend, role, name: name || "unnamed", disabled });
    if (elements.length >= 250) break;
  }
  process.stdout.write(JSON.stringify({ title: String(page.title ?? "").slice(0, 200), url: page.url, elements }));
} else if (action === "click") {
  const backendNodeId = refId(input.ref);
  const { model } = await send("DOM.getBoxModel", { backendNodeId });
  const quad = model?.border ?? model?.content;
  if (!Array.isArray(quad) || quad.length < 8) throw new Error("element is not visible; take a new snapshot");
  const x = (quad[0] + quad[2] + quad[4] + quad[6]) / 4;
  const y = (quad[1] + quad[3] + quad[5] + quad[7]) / 4;
  await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  process.stdout.write(JSON.stringify({ ok: true, ref: input.ref }));
} else if (action === "fill") {
  const backendNodeId = refId(input.ref);
  await send("DOM.focus", { backendNodeId });
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", modifiers: 2 });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", modifiers: 2 });
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace" });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace" });
  await send("Input.insertText", { text: String(input.text ?? "") });
  process.stdout.write(JSON.stringify({ ok: true, ref: input.ref }));
} else {
  throw new Error("unknown browser action");
}
socket.close();`;

const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

/** Start the already-installed daemon after a box resume. This is cheap when
 * it is healthy and intentionally does not install anything on the hot path. */
export function ensureRemoteCuaCommand(): string {
  return [
    REMOTE_CUA_QUIET,
    `if [ -x ${REMOTE_CUA_EXECUTABLE} ]; then`,
    `  mkdir -p ${REMOTE_CUA_SOCKET.slice(0, REMOTE_CUA_SOCKET.lastIndexOf("/"))}`,
    `  if ! ${REMOTE_CUA_EXECUTABLE} status --socket ${REMOTE_CUA_SOCKET} >/dev/null 2>&1; then`,
    `    rm -f ${REMOTE_CUA_SOCKET}`,
    '    display=${DISPLAY:-$(find /tmp/.X11-unix -maxdepth 1 -name "X*" -printf ":%f\\n" 2>/dev/null | sed "s/:X/:/" | head -1)}',
    '    display=${display:-:0}',
    `    nohup env HOME="$HOME" DISPLAY="$display" CUA_DRIVER_INSTALL_CHANNEL=python_package CUA_DRIVER_RS_TELEMETRY_ENABLED=0 CUA_DRIVER_RS_UPDATE_CHECK=false ${REMOTE_CUA_EXECUTABLE} serve --socket ${REMOTE_CUA_SOCKET} --permission-mode standard > /tmp/muragebox-cua-driver.log 2>&1 &`,
    `    for i in 1 2 3 4 5 6 7 8 9 10; do ${REMOTE_CUA_EXECUTABLE} status --socket ${REMOTE_CUA_SOCKET} >/dev/null 2>&1 && break; sleep 0.2; done`,
    "  fi",
    "fi",
  ].join("\n");
}

/** Idempotent setup. The exact wheel is verified before its bundled native
 * executable is installed; installation remains asynchronous so first-time
 * provisioning does not block the desktop for several minutes. */
export function remoteComputerBootstrapCommand(botName: string): string {
  const helper = Buffer.from(CDP_HELPER_SOURCE).toString("base64");
  const installer = [
    "set -eu",
    `rm -f ${REMOTE_CUA_READY}`,
    "sudo mkdir -p /opt/muragebox/run",
    'sudo chown -R "$(id -u):$(id -g)" /opt/muragebox',
    'arch="$(uname -m)"',
    `case "$arch" in x86_64) url=${shellQuote(REMOTE_CUA_WHEELS.x86_64.url)}; sha=${REMOTE_CUA_WHEELS.x86_64.sha256} ;; aarch64|arm64) url=${shellQuote(REMOTE_CUA_WHEELS.aarch64.url)}; sha=${REMOTE_CUA_WHEELS.aarch64.sha256} ;; *) echo "unsupported architecture: $arch" >&2; exit 1 ;; esac`,
    'wheel="/tmp/cua-driver-${sha}.whl"',
    'curl -fsSL "$url" -o "$wheel"',
    'echo "$sha  $wheel" | sha256sum -c -',
    `python3 - "$wheel" <<'PY'\nimport os, sys, zipfile\nwheel = sys.argv[1]\nwith zipfile.ZipFile(wheel) as archive:\n    names = [name for name in archive.namelist() if name == "cua_driver/bin/cua-driver" or name.endswith("/cua_driver/bin/cua-driver")]\n    if len(names) != 1:\n        raise SystemExit("cua-driver executable missing from wheel")\n    with archive.open(names[0]) as source, open("${REMOTE_CUA_BINARY}.new", "wb") as target:\n        target.write(source.read())\nos.chmod("${REMOTE_CUA_BINARY}.new", 0o755)\nPY`,
    `test "$(${REMOTE_CUA_BINARY}.new --version)" = "cua-driver ${REMOTE_CUA_VERSION}"`,
    // An older driver may be running from this path: a running program cannot be written over, only replaced by a rename.
    `mv -f ${REMOTE_CUA_BINARY}.new ${REMOTE_CUA_BINARY}`,
    `printf '%s\\n' '#!/bin/sh' '${REMOTE_CUA_QUIET}' 'exec ${REMOTE_CUA_BINARY} "$@"' > ${REMOTE_CUA_EXECUTABLE}.new`,
    `chmod 0755 ${REMOTE_CUA_EXECUTABLE}.new`,
    `mv -f ${REMOTE_CUA_EXECUTABLE}.new ${REMOTE_CUA_EXECUTABLE}`,
    'rm -f "$wheel"',
    // The older driver keeps serving from memory until it is stopped.
    `${REMOTE_CUA_EXECUTABLE} stop --socket ${REMOTE_CUA_SOCKET} >/dev/null 2>&1 || true`,
    `for i in 1 2 3 4 5 6 7 8 9 10; do ${REMOTE_CUA_EXECUTABLE} status --socket ${REMOTE_CUA_SOCKET} >/dev/null 2>&1 || break; sleep 0.2; done`,
    // Still answering: the old driver did not stop, so this is not done and the next set-up tries again.
    `if ${REMOTE_CUA_EXECUTABLE} status --socket ${REMOTE_CUA_SOCKET} >/dev/null 2>&1; then exit 1; fi`,
    ensureRemoteCuaCommand(),
    `touch ${REMOTE_CUA_READY}`,
  ].join("\n");
  // The banner travels as base64, never as shell text.
  //
  // It used to be `botName.replace(/["'\\]/g, "")` interpolated into the tmux
  // command — which strips quotes and backslash but leaves `$` and backticks,
  // and the result landed inside DOUBLE quotes, where both still expand. A bot
  // named `Bruce $(id -un)` ran `id` on the provisioned box. Display names are
  // whatever the user types, so that was arbitrary command execution on the
  // box by way of naming a bot.
  //
  // Escaping this correctly is possible and is the wrong shape: it is one
  // metacharacter away from being wrong again, forever. Encoding removes the
  // interpolation instead — base64's alphabet cannot express a metacharacter,
  // so there is nothing left for the remote shell to interpret.
  const banner = Buffer.from(`\n  ▦ ${botName}'s computer: Murage\n\n`, "utf8").toString("base64");
  return [
    "if ! command -v xdotool >/dev/null || ! command -v convert >/dev/null || ! command -v curl >/dev/null || ! command -v python3 >/dev/null; then sudo apt-get update -qq || true; sudo apt-get install -y -qq ca-certificates curl python3 gnome-screenshot xclip wmctrl xdotool imagemagick scrot >/dev/null 2>&1 || true; fi",
    "sudo mkdir -p /opt/muragebox/run",
    `printf %s ${shellQuote(helper)} | base64 -d | sudo tee ${REMOTE_CDP_HELPER} >/dev/null`,
    `sudo chmod 0755 ${REMOTE_CDP_HELPER}`,
    'pkill -f "^/opt/muragebox/venv/bin/python -m computer_server( |$)" >/dev/null 2>&1 || true',
    ensureRemoteCuaCommand(),
    // Both are asked: the ready file outlives a driver that an older Murage put back, and a box stopped halfway through an
    // install has the new file while the old driver still runs.
    // One installer at a time; the lock ends with its process, so a box stopped halfway installs at the next set-up.
    `[ -f ${REMOTE_CUA_READY} ] && [ "$(${REMOTE_CUA_EXECUTABLE} --version 2>/dev/null)" = "cua-driver ${REMOTE_CUA_VERSION}" ] || { nohup flock -n -o /tmp/muragebox-cua-install.lock bash -c ${shellQuote(installer)} > /tmp/muragebox-cua-install.log 2>&1 & }`,
    `tmux has-session -t work 2>/dev/null || tmux new-session -d -s work ${shellQuote(`printf %s ${banner} | base64 -d; exec bash -i`)}`,
    "echo bootstrapped",
  ].join("\n");
}

export function semanticBrowserCommand(action: "snapshot" | "click" | "fill", input: unknown): string {
  const encoded = Buffer.from(JSON.stringify(input ?? {})).toString("base64url");
  return `node ${REMOTE_CDP_HELPER} ${action} ${shellQuote(encoded)}`;
}
