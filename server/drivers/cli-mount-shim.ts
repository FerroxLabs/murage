// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Dumb stdio transport. No child credentials, release authority or MCP replies.
import "../../shared/win-hide-child-process.mjs";
import { withHideInherit } from "../../shared/win-hide-child-process.mjs";
import { NotModelRequest } from "../../shared/engine-transport.ts";
import { spawn } from "node:child_process";
import { connect } from "node:net";
import { turnSecret } from "../turn-credential.ts";

const index = process.argv.indexOf("--server");
const server = index >= 0 ? process.argv[index + 1] : undefined;
const ticket = turnSecret("MURAGE_RELAY_TICKET");
const path = turnSecret("MURAGE_RELAY_SOCKET");
if (!server || !ticket || !path) process.exit(1);
const fail = () => { socket.destroy(); process.exitCode = 1; process.stdin.destroy(); process.stdout.destroy(); };
process.stdin.on("error", fail);
process.stdout.on("error", fail);

// Keep stdin untouched until the relay accepts the ticket. Only that handshake can be repeated.
function open(endpoint: string, retry: boolean) {
  const connection = connect(endpoint);
  let accepted = false;
  connection.once("connect", () => {
    NotModelRequest("Local CLI relay socket authenticates the mounted MCP server using its ticket.", connection.write(JSON.stringify({ ticket, server, pid: process.pid, ack: true }) + "\n"));
  });
  let reply = "";
  let proof: ReturnType<typeof spawn> | undefined;
  const admit = (chunk: Buffer) => {
    const end = chunk.indexOf(10);
    reply += chunk.subarray(0, end < 0 ? chunk.length : end).toString("ascii");
    if (reply.length > 32) return fail();
    if (end < 0) return;
    if (reply) {
      if (proof || !/^[a-f0-9]{32}$/.test(reply) || end + 1 !== chunk.length) return fail();
      // Only a replacement has to prove control of its claimed pid. The public challenge dies with this pipe.
      proof = spawn(process.execPath, ["-e", "process.stdin.resume()", reply], withHideInherit({
        env: { ELECTRON_RUN_AS_NODE: "1" }, windowsHide: true, stdio: ["pipe", "ignore", "ignore"],
      }));
      proof.once("error", fail);
      proof.stdin?.on("error", () => {});
      NotModelRequest("The local shim returns its process proof to the MCP relay.", connection.write(String(proof.pid) + "\n"));
      reply = "";
      return;
    }
    connection.off("data", admit);
    proof?.stdin?.end();
    accepted = true;
    if (chunk.length > end + 1) connection.unshift(chunk.subarray(end + 1));
    connection.pipe(process.stdout);
    process.stdin.pipe(connection);
  };
  connection.on("data", admit);
  connection.on("error", () => { if (accepted || !retry) fail(); });
  connection.once("close", () => {
    proof?.stdin?.end();
    if (!accepted && !proof && retry && !process.stdin.destroyed) socket = open(endpoint, false);
    else { process.stdin.destroy(); process.stdout.end(); }
  });
  return connection;
}
let socket = open(path, true);
