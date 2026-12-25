import { describe } from "vitest";
import { registerRepeatedValueCases, useHeldBackFixture, ATTACKS } from "./testing/held-back-attack-fixture.ts";

describe("1.0.22 cause B attack set, real reply route: a reply that repeats what the turn masked is never read or stored, and a reply that repeats nothing is read word for word", () => {
  useHeldBackFixture();
  registerRepeatedValueCases(ATTACKS.slice(18, 36));
});
