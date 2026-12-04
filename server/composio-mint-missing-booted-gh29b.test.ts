// Owners: this file owns the booted witness; server/index.ts owns the route flags, server/composio.ts the ask.
// GitHub #29 on the real entry points: a booted server/index.ts that believes it runs under the desktop (a private-port shim
// in its instrumentation: parentPort is the IPC channel to this test, which plays the desktop). The desktop says the broker
// is on and holds no token; each owner connector route must then ask the desktop to mint ("mint-missing" on the private
// port), once. The ask goes out before any broker call, so no broker is needed.
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

// The shim keeps the desktop secret the server posts at boot (before this test can listen) and hands it over on request.
const shim = `let held; process.parentPort = { on(name, fn) { if (name === "message") process.on("message", data => fn({ data })); },
  postMessage(message) { if (message?.type === "murage:desktop-secret") held = message.secret; process.send(message); } };
process.on("message", message => { if (message?.type === "test:secret") process.send({ type: "test:secret-reply", secret: held }); });\n`;
let fixture: VerificationServer, owner: Record<string, string>;
let sent: Array<Record<string, unknown>> = [];
const asks = () => sent.filter(message => message.type === "murage:connected-apps-admission-request" && message.operation === "mint-missing");
// The desktop side of the private port: answers the hello with a generation and every mint-missing ask with a refusal, so a route never waits on it.
const watch = () => { fixture.child.on("message", (message: Record<string, unknown>) => {
  sent.push(message);
  if (message.type === "murage:connected-apps-admission-hello") tell({ type: "murage:connected-apps-admission-generation", generation: "g1" });
  if (message.type === "murage:connected-apps-admission-request" && message.operation === "mint-missing") {
    tell({ type: "murage:connected-apps-admission-result", generation: "g1", requestId: message.requestId, outcome: "failed", reason: "credential_recovery_failed", attempted: true, reconnected: false });
  }
}); };
const boot = async () => {
  sent = [];
  watch();
  const secret = await new Promise<string>(done => { const once = (message: Record<string, unknown>) => { if (message.type === "test:secret-reply") { fixture.child.off("message", once); done(String(message.secret)); } }; fixture.child.on("message", once); tell({ type: "test:secret" }); });
  owner = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
  await new Promise(done => setTimeout(done, 300));
  noToken();
};
const tell = (message: Record<string, unknown>) => { fixture.child.send(message); };
const noToken = () => tell({ type: "murage:managed-composio", access: null, fluxBrokerUrl: "https://broker.example.test", fluxAccess: null,
  fluxOwner: null, tokenError: null, legacyUntil: "" });
const call = async (method: string, path: string) => {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...owner, "content-type": "application/json" }, body: method === "POST" ? "{}" : undefined, signal: AbortSignal.timeout(20_000) }).catch(() => null);
  return response ? `${response.status} ${(await response.text()).slice(0, 200)}` : "none";
};

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { env: { NODE_ENV: "test" }, instrumentationSource: shim });
  await boot();
}, 150_000);
afterAll(async () => { await fixture?.close(); }, 60_000);

const OWNER_ROUTES: Array<[string, string, string]> = [
  ["GET", "/api/connectors", "status list"],
  ["GET", "/api/connectors/catalog", "catalog"],
  ["GET", "/api/connectors/catalog/search?q=mail", "catalog search"],
  ["GET", "/api/connectors/catalog/page", "catalog page"],
  ["GET", "/api/connectors/connected?force=1", "page Refresh (connectedPanelInventory force)"],
  ["POST", "/api/connectors/gmail/authorize", "connect an app"],
  ["DELETE", "/api/connectors/gmail", "remove an app"],
  ["DELETE", "/api/connectors/gmail/accounts/acct1", "remove an account"],
];
OWNER_ROUTES.forEach(([method, path, what], index) => {
  it(`GH29B-8${"abcdefgh"[index]} booted owner route ${what} asks the desktop to mint, once`, async () => {
    await fixture.restart(); await boot();
    const status = await call(method, path);
    expect(asks(), `${what}: status ${status}`).toHaveLength(1);
    await call(method, path);
    expect(asks()).toHaveLength(1);                                   // the one-a-minute gap holds on the real route
  }, 120_000);
});

it("GUARD-GH29B-9 booted: a route that asks no broker (needs-reconnect) never asks the desktop to mint", async () => {
  await fixture.restart(); await boot();
  expect(await call("GET", "/api/connectors/needs-reconnect")).toMatch(/^200 /);
  expect(asks()).toHaveLength(0);
}, 120_000);

it("GH29B-7 booted: the shim makes the server a desktop child (it says hello on the private port)", async () => {
  await new Promise(done => setTimeout(done, 500));
  expect(sent.some(message => message.type === "murage:connected-apps-admission-hello")).toBe(true);
});
