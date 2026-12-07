# PURPOSE

B1 consolidates the three internal browser MCP proxies so equivalent requests receive the same policy decision and response where their transports expose the same facts and authority.

## USER PROMISES

- All three entries answer an unsupported MCP method locally and keep the mount alive for the next request.
- With the same checkout snapshot and authority, all three entries hold the same payment step with the same handoff text or dispatch it once under the owner's No limits policy. The unified proxy still asks the host for live permission to lift the floor, and extension dispatch keeps its server-side policy enforcement.
- Proxy consolidation preserves tool catalogs, request ownership, output redaction, transport accounting and cleanup. A failed transport cannot fall back to another browser or replay an action.

Owners: B1 owns the shared MCP core, its three adapters and the parity witnesses. The 1.0.24 `q1024-journeybuild` lane owns server routing and removal of the legacy panel entry and dormant headless HTTP route. `q1024-journeyind` owns the extension and indicator. The host owns turn admission and the live No limits decision.

## Touched files

- `DESIGN-B1.md` records the contract and scope.
- `server/drivers/unified-browser-core.ts` handles local MCP methods and dispatches floor-checked actions through each transport. It tracks tool snapshots for the two agent-browser adapters.
- `server/drivers/browser-proxy.ts` supplies the panel's HTTP transport, catalog, argument validation, structured page observations and owner-control checks. Its MCP calls and floor-checked actions use the shared core.
- `server/browser-floor-builtin.ts` types the shared refusal as text tool content for all three adapters.
- `server/drivers/headless-browser-proxy.ts` supplies the native transport, spec and authority checks, filtered tool catalog, mediated reads, redaction and child cleanup.
- `server/drivers/unified-browser-proxy.ts` supplies the authenticated HTTP transport, live lift query, catalog observation and release, and its existing error and listing retry behavior.
- `server/drivers/unified-browser-proxy.test.ts` exercises three-entry request and checkout parity. `server/drivers/browser-proxy.test.ts` exercises the panel's protocol negotiation and local invalid-tool error.
- `scripts/busyloop-nonmodel.json` updates the fingerprints of the local MCP transports. The existing test suite already has a CI tier, and both tier lists are owned by the journey lanes.

The headless adapter keeps the exported callable API and process transport used by the browser engine and computer broker. Its authority reader still talks to the headless route. A shared core with no executable entry point allows source and bundled adapters to import it safely. The panel adapter requires a JSON-RPC ID for tool calls and keeps its own protocol negotiation and invalid-tool error. It uses the common bounded response for unsupported methods.

## Verification

Use isolated bound-proxy fixtures on Hetzner. Run the local-method parity witness against base to show the panel's long unsupported method echo differs and retain the earlier headless discovery failure. For checkout, spawn each registered entry, feed it the same page facts through its own transport, and count the forwarded clicks. Check equal answers under equal authority, then deny the unified route's live lift while its mount still carries the No limits flag. Run checkout with the shared floor refusal removed to show the witness catches an action reaching the browser. Remove the panel registration in a test copy to verify the suite reports the mismatch while the proxy file exists. Run the existing proxy, release, packaged, native lifecycle and floor suites and the CI tier checker against the integrated tip. Check branch changes against both journey lane file sets before pushing.

## GAP-CHECK

### Fixed

- Rule conflict. The panel still ships on the B1 base. B1 routes it through the core in place, keeping its registration and host API so the journey builder can retire the adapter and the entry together.
- Failure path. A packaged headless process can start a second stdin reader if it imports the executable unified entry. Both entries import a side-effect-free core instead.
- Safety. A held step can reach the browser if tool dispatch bypasses preflight, or if an extension call starts using the built-in transport's authority. The core runs preflight before dispatch when given a built-in gate. Each adapter retains its own authority checks, and the extension continues to delegate policy to its host.
- Failure path. A user action may have run when the host returns an uncoded 500. The unified adapter keeps the single retry restricted to tool discovery.
- Failure path. A checkout fixture that calls the adapters in process can miss a stdio or authority regression. Each fixture now waits for the snapshot reply before sending the panel click and reaches the native stdio and unified HTTP transports through the spawned proxies.
- Rule conflict. If a merge drops the panel registration while its proxy file is still present, the parity tests would silently omit a required entry. The suite requires the registration and file to agree.
- Failure path. A held panel can expose private input if the shared dispatcher moves preflight ahead of the owner-control check. The adapter checks owner control and validates tool arguments before giving the core a checked action to run.

### Parked

- A shared live lift endpoint for obsolete mounts would change the journey lane's routes and authority contract. The adapters keep their existing lift authorities.
