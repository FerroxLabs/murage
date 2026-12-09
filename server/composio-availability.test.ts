// "You have not set this up" and "I could not read your key" produce the same
// empty screen today. They are opposite situations: the first is the truth,
// the second is ignorance the UI must be told about so it can keep showing
// what it already knew.
import { describe, expect, it } from "vitest";

import * as composioModule from "./composio.ts";
import { connectorAvailability, connectorPanelFields, resetManagedBrokerState } from "./composio.ts";
import type { AppConfig } from "./config.ts";

const cfg = (over: Partial<AppConfig> = {}): AppConfig => ({ ...over }) as AppConfig;

describe("connectorAvailability", () => {
  it("is not configured by an old own key: it is saved, unused", () => {
    expect(connectorAvailability(cfg({ composio: { apiKey: "ak_live" } }), undefined)).toBe("unconfigured");
  });

  it("is unconfigured when there is no key and the store read fine", () => {
    expect(connectorAvailability(cfg(), undefined)).toBe("unconfigured");
    expect(connectorAvailability(cfg({ composio: { apiKey: "" } }), "ok")).toBe("unconfigured");
  });

  it("is unreadable when the desktop shell could not open the credential store", () => {
    expect(connectorAvailability(cfg(), "unavailable")).toBe("unreadable");
  });

  it("does not let an old own key hide an unreadable store", () => {
    expect(connectorAvailability(cfg({ composio: { apiKey: "ak_live" } }), "unavailable")).toBe("unreadable");
  });
});

// The unconfigured screen has to be able to tell three situations apart: this
// workspace never set connected apps up, FluxRouter is configured but its
// broker cannot be reached, and this build has no FluxRouter broker at all.
// Only the first one should offer to enable FluxRouter.
describe("what an unconfigured connectors response carries", () => {
  it("says whether FluxRouter is connected and whether this build can use it", () => {
    resetManagedBrokerState();
    const unconfigured = connectorPanelFields(cfg(), false);
    expect(unconfigured).toEqual({ // MAIN RULING 1115-COMPOSIO-A5
      broker: null,
      admission: { outcome: "completed", reason: "ready", attempted: false },
      migration: { state: "none", legacyUntil: null },
      fluxConfigured: false,
      fluxBrokerEnabled: false,
      freeRunsRemainingToday: null,
      ownKeyRetired: false,
      inventoryScope: null, // K17 S2: the scope rides every panel answer; null unless the answer carries the owner's own list
    });
    // `fluxConfigured` is a boolean the server computes; the key itself never
    // leaves the process.
    expect(connectorPanelFields(cfg(), true).fluxConfigured).toBe(true);
  });

  it("reports no free-run allowance while no FluxRouter broker is serving", () => {
    resetManagedBrokerState();
    expect(connectorPanelFields(cfg({ composio: { apiKey: "ak_live" } }), true).freeRunsRemainingToday).toBeNull();
  });
});

// read through the namespace so a build without the function fails at the answer, not at the call
const credentialStoreCause = (raw?: string): string => (composioModule as any).credentialStoreCause?.(raw) ?? "(absent)";

describe("credentialStoreCause (#29)", () => {
  it.each(["locked", "denied", "missing", "timeout", "corrupt"])("passes the closed word %s through", (word) => {
    expect(credentialStoreCause(word)).toBe(word);
  });
  it("never passes raw text: anything else is unknown", () => {
    expect(credentialStoreCause("denied /home/x/secret")).toBe("unknown");
    expect(credentialStoreCause(undefined)).toBe("unknown");
  });
});
