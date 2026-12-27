// SPDX-License-Identifier: AGPL-3.0-or-later
import { mkdtempSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach } from "vitest";
import { brokerSocketPath } from "../procs.ts";
import { removeTempDirSync } from "./cleanup.ts";

export const fixtureBrokerPath = (dir: string) => brokerSocketPath(dir, basename(dir));

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

export async function broker(handle: (socket: Socket, ask: any, dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "wipe-hook-"));
  const path = fixtureBrokerPath(dir);
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket); socket.on("close", () => sockets.delete(socket));
    socket.once("data", chunk => handle(socket, JSON.parse(chunk.toString()), dir));
  });
  cleanups.push(async () => {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    removeTempDirSync(dir);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => { server.off("error", reject); resolve(); });
  });
  return { path, dir };
}
