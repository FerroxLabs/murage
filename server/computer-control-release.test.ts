import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { boundProxyState, boundProxyTerminal, spawnBoundProxy } from "./testing/bound-proxy-fixture.ts";

it.each([401, 403])("computer control authorization failure %i seals the bound session without releasing backend content", async status => {
  let calls = 0;
  const server = createServer((req, res) => {
    calls++; req.resume();
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "private fixture backend detail" }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const child = await spawnBoundProxy("computer", process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./computer-proxy.ts", import.meta.url))], {
    env: { ...process.env, MURAGE_CONTROL_URL: `http://127.0.0.1:${port}/control`, MURAGE_CONTROL_TOKEN: "fixture-control", MURAGEBOX_BOX_ID: "fixture-box" },
  });
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const frames = output[Symbol.asyncIterator]();
  const closed = once(child, "close");
  child.stderr.resume();
  try {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
    const initialized = await frames.next();
    expect(initialized.done, "the proxy must answer initialize before the control call").toBe(false);
    expect(JSON.parse(initialized.value!)).toMatchObject({ id: 1, result: { capabilities: { tools: {} } } });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "screenshot", arguments: {} } }) + "\n");
    expect(await frames.next()).toEqual({ done: true, value: undefined });
    await closed;
    expect(boundProxyState(child)).toMatchObject({ sealed: true, refusals: 1 });
    expect(boundProxyTerminal(child)).toMatchObject({ error: { code: -32099, data: { terminal: true } } });
    expect(calls).toBe(1);
  } finally {
    output.close();
    child.kill();
    server.closeAllConnections();
    await closed;
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
