// The driver sends background input with core SendEvent. It never appears in
// QueryKeymap or QueryPointer, and a drag can use a fresh connection per step.
// Observe only the private driver's stream. Never synthesize physical input.
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { randomBytes, randomInt } = require("node:crypto");

const protocol = Buffer.from("MIT-MAGIC-COOKIE-1");
function displayCookie(env, number) {
  const file = env.XAUTHORITY || path.join(env.HOME, ".Xauthority");
  if (!fs.existsSync(file)) return null;
  const info = fs.statSync(file);
  if (!info.isFile() || info.size > 1024 * 1024) return null;
  const data = fs.readFileSync(file);
  let offset = 0;
  const word = () => { const n = data.readUInt16BE(offset); offset += 2; return n; };
  const field = () => { const n = word(); offset += n; return data.subarray(offset - n, offset); };
  while (offset < data.length) {
    const family = word();
    const host = field(), display = field(), name = field(), cookie = field();
    if ((family === 65535 || (family === 256 && host.toString() === os.hostname())) &&
        (!display.length || display.toString() === number) && name.equals(protocol) && cookie.length === 16) return cookie;
  }
  throw new Error("No local X authority");
}

function inputLedger() {
  const held = new Map();
  function observe(request) {
    const type = request[12], detail = request[13];
    const target = request.readUInt32LE(4);
    if (target <= 1 || target !== request.readUInt32LE(24)) return;
    if (type === 6) {
      for (const press of held.values()) {
        if (press[12] === 4 && press.readUInt32LE(4) === target) request.copy(press, 32, 32, 40);
      }
      return;
    }
    if (type < 2 || type > 5) return;
    const id = [target, type & ~1, detail].join("/");
    if (type & 1) held.delete(id);
    else held.set(id, Buffer.from(request));
  }
  function release(display, presses = [...held]) {
    for (const [id, press] of presses.reverse()) {
      if (held.get(id) !== press) continue;
      held.delete(id);
      const button = press[12] === 4;
      press[12]++;
      press.writeUInt32LE(button ? 8 : 2, 8);
      if (button && press[13] <= 5) press[41] |= 1 << (press[13] - 1);
      if (display.writable) display.write(press);
    }
  }
  return { observe, release, snapshot: () => [...held] };
}

function guardX11(env, directory) {
  const match = /^(?:unix)?:([0-9]+)(\.\d+)?$/.exec(env.DISPLAY);
  if (!match) return;
  const endpoint = "/tmp/.X11-unix/X" + match[1];
  const stat = fs.lstatSync(endpoint, { throwIfNoEntry: false });
  if (!stat?.isSocket() || (stat.uid !== 0 && stat.uid !== process.getuid())) return;
  const library = path.join(process.resourcesPath || path.join(__dirname, "../dist-native"), "cua-x11.so");
  if (!fs.existsSync(library)) return;
  const cookie = displayCookie(env, match[1]);
  const privateCookie = randomBytes(16);
  const number = randomInt(10000, 59000);
  const authority = path.join(directory, "Xauthority");
  const hello = Buffer.from([108, 0, 11, 0, 0, 0, 18, 0, 16, 0, 0, 0]);
  const auth = Buffer.concat([hello, protocol, Buffer.alloc(2), privateCookie]);
  const setup = cookie ? Buffer.concat([auth.subarray(0, 32), cookie]) : Buffer.from([108, 0, 11, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const input = inputLedger();
  const sockets = new Set();
  const display = net.createConnection(endpoint);
  display.on("error", () => display.destroy());
  display.resume();
  display.write(setup);
  const server = net.createServer((client) => {
    if (sockets.size >= 64 || !display.writable) return client.destroy();
    sockets.add(client);
    let upstream;
    let pending = Buffer.alloc(0);
    client.on("error", () => client.destroy());
    client.once("close", () => { sockets.delete(client); upstream?.end(); });
    client.setTimeout(1000, () => client.destroy());
    client.on("data", (chunk) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      if (!upstream) {
        if (pending.length < auth.length) return;
        if (!pending.subarray(0, auth.length).equals(auth)) return client.destroy();
        // An X server restart can reuse the same display number.
        let current;
        try { current = fs.lstatSync(endpoint); } catch { return client.destroy(); }
        if (current.dev !== stat.dev || current.ino !== stat.ino) return client.destroy();
        client.setTimeout(0);
        upstream = net.createConnection(endpoint);
        upstream.on("error", () => client.destroy());
        upstream.pipe(client);
        upstream.write(setup);
        pending = pending.subarray(auth.length);
      }
      while (pending.length >= 4) {
        let length = pending.readUInt16LE(2) * 4;
        if (!length) {
          if (pending.length < 8) break;
          length = pending.readUInt32LE(4) * 4;
          if (length < 8 || length > 16 * 1024 * 1024) return client.destroy();
        }
        if (pending.length < length) break;
        const request = pending.subarray(0, length);
        pending = pending.subarray(length);
        // File descriptors for shared-memory captures cannot cross a stream relay.
        if (request[0] === 98 && request.toString("ascii", 8, 15) === "MIT-SHM") request[8] = 0;
        if (request[0] === 25 && length === 44) input.observe(request);
        if (!upstream.write(request)) {
          client.pause();
          upstream.once("drain", () => client.resume());
        }
      }
    });
  });
  let created = false, closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    server.close();
    for (const socket of sockets) socket.destroy();
    input.release(display);
    display.end();
    if (created) { try { fs.unlinkSync(authority); } catch {} }
  };
  try {
    server.on("error", () => {});
    server.listen("\0/tmp/.X11-unix/X" + number);
    if (!server.listening) return close();
    fs.writeFileSync(authority, Buffer.concat([Buffer.from([255, 255, 0, 0, 0, 0, 0, 18]), protocol,
      Buffer.from([0, 16]), privateCookie]), { mode: 0o600, flag: "wx" });
    created = true;
    // Never put a package path (possibly containing spaces or colons) in LD_PRELOAD.
    const fd = fs.openSync(library, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const info = fs.fstatSync(fd);
    if (!info.isFile() || (info.mode & 0o022) || (info.uid !== 0 && info.uid !== process.getuid())) {
      fs.closeSync(fd);
      return close();
    }
    env.LD_PRELOAD = "/proc/self/fd/3";
    env.MURAGE_X11_DISPLAY = ":" + number + (match[2] ?? "");
    env.MURAGE_X11_AUTHORITY = authority;
    return {
      fd, close,
      stop() {
        const presses = input.snapshot();
        setTimeout(() => input.release(display, presses), 100).unref();
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}

module.exports = { guardX11 };
