// q1024-toolgaps M3 (TOOLAUDIT-B :11641): Pi advertises consumingMcp:false (MAIN RULING 2026-11-17T07:33Z R4, project-proposal-api.test.ts),
// so the registry withholds every Murage mount from it (harness/consuming-mcp-policy.ts) and Pi refuses an explicit mount. The help
// answers and the phone-jobs table still named Pi for features that need those mounts. Each promise below must follow the capabilities
// of a Pi instance built the way the app builds one: PiDriver through ProviderRegistry.load.
import { expect, it } from "vitest";
import { ProviderRegistry } from "./harness/registry.ts";
import { PiDriver } from "./drivers/pi.ts";
import { CAPABILITY_ENTRIES } from "../shared/capability-db.ts";
import { driverMountsPhoneJobs } from "./phone-jobs-engines.ts";

// SITES.md M3: every help entry that names Pi, and the mount its feature needs on the turn.
const HELP_ROWS: ReadonlyArray<[id: string, mount: "agentsMcp" | "localComputerMcp"]> = [
  // index.ts webRead: Boolean(integrations.agents)
  ["cap:apps.web-read", "agentsMcp"],
  // acp/core.ts and pi.ts localComputerMcp: the local computer mount
  ["cap:install-account.ubuntu-computer-control", "localComputerMcp"],
];

it("no help answer or phone-jobs row promises Pi a Murage tool its registry instance does not mount", async () => {
  const registry = new ProviderRegistry([PiDriver]);
  try {
    await registry.load({ pi: { driver: "piAgent", config: { cli: "/nonexistent/fixture-pi", fullAuto: false } } });
    const capabilities = registry.get("pi")!.adapter.capabilities;
    for (const [id, mount] of HELP_ROWS) {
      const entry = CAPABILITY_ENTRIES.find(candidate => candidate.id === id);
      expect(entry, id).toBeTruthy();
      // soft: every row and the phone-jobs table are judged in one run, so base RED shows each stale promise
      expect.soft({ id, promisesPi: entry!.engines.includes("pi"), appliesNamesPi: /\bPi\b/.test(entry!.applies) },
        `${id} needs ${mount}=${String(capabilities[mount])}`)
        .toEqual({ id, promisesPi: capabilities[mount] === true, appliesNamesPi: capabilities[mount] === true });
    }
    // every other help entry naming Pi must be classified above (a new promise cannot slip in unchecked)
    expect.soft(CAPABILITY_ENTRIES.filter(entry => entry.engines.includes("pi") && !HELP_ROWS.some(([id]) => id === entry.id)).map(entry => entry.id)).toEqual([]);
    // index.ts phoneJobs mount: agentsMcp === true && driverMountsPhoneJobs(driverKind); the table must say what the mount does
    expect({ phoneJobsTable: driverMountsPhoneJobs("piAgent") }).toEqual({ phoneJobsTable: capabilities.agentsMcp === true });
  } finally { await registry.disposeAll(); }
});
