import { lstatSync } from "node:fs";
import { link, lstat, mkdtemp, realpath, rmdir, unlink } from "node:fs/promises";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";

// Keep the socket below Darwin's Unix socket path limit even with a long userData path.
export function devCuaStuckSocket(generation) {
  return `/tmp/murage-cua-${process.getuid()}-${generation}/stuck.sock`;
}

export function notifyDevCuaStuck(generation) {
  const socket = devCuaStuckSocket(generation);
  try {
    const directory = lstatSync(dirname(socket));
    if (!directory.isDirectory() || directory.uid !== process.getuid() || (directory.mode & 0o077) !== 0) return;
    const endpoint = lstatSync(socket);
    if (!endpoint.isSocket() || endpoint.uid !== directory.uid) return;
  } catch {
    return; // The desktop or this generation may already be gone.
  }
  const client = createConnection(socket);
  client.once("connect", () => client.destroy()).once("error", () => {}).unref();
}

function attachedDriverPid(socketPath) {
  return new Promise((resolve) => {
    const client = createConnection(socketPath);
    const timer = setTimeout(() => client.destroy(), 1000);
    let response = "";
    client.setEncoding("utf8");
    client.once("connect", () => client.write('{"method":"metadata"}\n'));
    client.on("data", (chunk) => {
      response += chunk;
      if (response.length > 65536) return client.destroy();
      const end = response.indexOf("\n");
      if (end === -1) return;
      try {
        const { ok, result } = JSON.parse(response.slice(0, end));
        if (ok === true && Number.isSafeInteger(result?.pid) && result.pid > 0) resolve(result.pid);
      } catch {
        // An unrecognized response proves no process identity.
      }
      client.destroy();
    });
    client.once("error", () => client.destroy());
    client.once("close", () => { clearTimeout(timer); resolve(undefined); });
  });
}

// The driver proxy opens a fresh Unix connection for each request. Link the
// socket inode into a private directory so none can follow a rebinding.
export async function pinDevCuaDriver(socketPath) {
  const endpoint = await realpath(socketPath);
  let directory = await mkdtemp("/tmp/murage-cua-proxy-");
  let pinned = join(directory, "s");
  try {
    try {
      await link(endpoint, pinned);
    } catch (error) {
      if (error?.code !== "EXDEV") throw error;
      await rmdir(directory);
      directory = await mkdtemp(join(dirname(endpoint), ".m"));
      pinned = join(directory, "s");
      await link(endpoint, pinned);
    }
    const identity = await lstat(pinned);
    if (!identity.isSocket() || identity.uid !== process.getuid()) throw new Error("Unowned driver socket");
    const pid = await attachedDriverPid(pinned);
    if (!pid) throw new Error("Unknown driver process");
    return { socket: pinned, pid, close: async () => { await unlink(pinned); await rmdir(directory); } };
  } catch (error) {
    await unlink(pinned).catch(() => {});
    await rmdir(directory).catch(() => {});
    throw error;
  }
}

export function devCuaDriverExited(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
}
