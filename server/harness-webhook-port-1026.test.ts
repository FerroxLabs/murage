// H88: the shared index harness boots a real server whose webhook receiver listens on the
// harness's WEBHOOK_PORT. When another process on the box already holds that port, the
// receiver cannot bind: POST /api/webhooks answers ingress { available: false } (index-3
// "creates an independent webhook") and a delivery to the hook url is refused (index
// AUTOOP1, ECONNREFUSED). The ports the kernel hands to any listen(0) or outbound connect
// (an engine, an MCP bridge, a fetch from a sibling suite) come from its ephemeral range,
// so the harness must never pick the receiver's port from that range.
//
// This file stands in for that sibling: it holds a port the kernel gave it from the
// ephemeral range, and pins Math.random while the harness module picks its ports so the
// old pick (39000 + random * 10000) lands exactly on it. Then it drives the real routes.
// The same pinned value also sets the server port (18800 + random * 10000 on the old pick,
// every freePortBlock attempt on the new one), so the held port is only taken when that
// alias and the port above it are free: a busy alias would fail the import, not the receiver.
import { readFileSync } from "node:fs";
import { createServer, type AddressInfo, type Server } from "node:net";
import { afterAll, expect, it, vi } from "vitest";

// Only Linux reads its range here, and only Linux puts the old pick inside it (32768-60999;
// macOS and Windows hand out 49152+). Elsewhere the file collects and skips (ASTRA :21816).
const linux = process.platform === "linux";
const [ephemeralLow, ephemeralHigh] = linux ? readFileSync("/proc/sys/net/ipv4/ip_local_port_range", "utf8").trim().split(/\s+/).map(Number) : [0, 0];
const OLD_PICK_LOW = 39_000, OLD_PICK_SPAN = 10_000;

const listenAnywhere = () => new Promise<Server>((resolve, reject) => {
  const server = createServer();
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => resolve(server));
});
const closeServer = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));
const isFree = (port: number) => new Promise<boolean>((resolve) => {
  const probe = createServer();
  probe.once("error", () => resolve(false));
  probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
});
const OLD_SERVER_LOW = 18_800;
const aliasFree = async (port: number) => {
  const alias = OLD_SERVER_LOW + port - OLD_PICK_LOW;
  return (await isFree(alias)) && (await isFree(alias + 1));
};

let held: Server | undefined;
let heldPort = 0;
for (let attempt = 0; linux && attempt < 400 && !held; attempt++) {
  const server = await listenAnywhere();
  const port = (server.address() as AddressInfo).port;
  if (port >= OLD_PICK_LOW && port < OLD_PICK_LOW + OLD_PICK_SPAN && await aliasFree(port)) { held = server; heldPort = port; } else await closeServer(server);
}
afterAll(async () => { if (held) await closeServer(held); });

let harness!: typeof import("./testing/index-harness.ts");
if (linux) {
  const random = vi.spyOn(Math, "random").mockReturnValue((heldPort - OLD_PICK_LOW + 0.5) / OLD_PICK_SPAN);
  harness = await import("./testing/index-harness.ts");
  random.mockRestore();
}

it.runIf(linux)("the harness webhook receiver binds and takes a delivery while a sibling holds an ephemeral port", async () => {
  // the held port is one the kernel hands out to anyone: the collision the old pick could land on
  expect(held).toBeDefined();
  expect(heldPort).toBeGreaterThanOrEqual(ephemeralLow);
  expect(heldPort).toBeLessThanOrEqual(ephemeralHigh);

  const bots = await harness.api("GET", "/api/bots");
  // the harness's port answers for its own child, not a sibling's server that took it first
  expect(bots.status).toBe(200);
  const created = await harness.desktopApi("POST", "/api/webhooks", {
    name: "Held port build",
    prompt: "Review the incoming build event",
    botId: bots.body.bots[0].id,
    runOn: "ember",
  });
  expect(created.status).toBe(201);
  expect(created.body.ingress).toMatchObject({ available: true, baseUrl: harness.WEBHOOK_BASE });
  const delivered = await fetch(created.body.credential.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ event: "held port" }),
  });
  expect(delivered.status).toBe(202);
  expect((await harness.desktopApi("DELETE", `/api/webhooks/${created.body.webhook.id}`)).status).toBeLessThan(300);
});
