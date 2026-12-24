import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SendStore, recoveredSteerLine, resendOrigin, rowOrigin, type AcceptInput } from "./send-store.ts";

// SET A (MC63 1.0.26): only the owner's own words count as the owner's. A Send again, a retry and a drained line run by one rule:
// the row's recorded origin rides only an owner press, and a row with no origin (older data) is unproven, never the owner.
let db: DatabaseSync;
let store: SendStore;
const input = (over: Partial<AcceptInput> = {}): AcceptInput => ({
  kind: "bot", ownerId: "bot-a", threadId: "thread-a", sendId: "send-a", fingerprint: "same words", text: "open the report", ...over,
});
const refusedRow = (origin: AcceptInput["origin"]) => {
  const made = store.accept(input({ status: "refused", notice: "refused", ...(origin ? { origin } : {}) }));
  expect(made.kind).toBe("new");
  return made.row;
};
beforeEach(() => { db = new DatabaseSync(":memory:"); store = new SendStore(() => db); });
afterEach(() => { db.close(); });

describe("one origin rule for Send again, retry and drains", () => {
  it("the rule: the row's owner origin rides only an owner press; no origin or a via row is unproven", () => {
    expect(resendOrigin({ via: null, origin: "desktop" }, "desktop")).toBe("desktop");
    expect(resendOrigin({ via: null, origin: "companion" }, "desktop")).toBe("companion");
    expect(resendOrigin({ via: null, origin: "desktop" }, "unproven")).toBe("unproven");
    expect(resendOrigin({ via: null, origin: null }, "desktop")).toBe("unproven");
    expect(resendOrigin({ via: "ask-intent", origin: "desktop" }, "desktop")).toBe("unproven");
    expect(rowOrigin({ via: null, origin: null })).toBe("unproven");
    expect(rowOrigin({ via: null, origin: "companion" })).toBe("companion");
  });

  it.each([
    ["no origin, owner press", null, "desktop", "unproven"],
    ["desktop row, unproven press", "desktop", "unproven", "unproven"],
    ["desktop row, owner press", "desktop", "desktop", "desktop"],
  ] as const)("a plain retry of a refused chip (%s) runs with the one rule", (_name, stored, press, expected) => {
    refusedRow(stored ?? undefined);
    const retried = store.accept(input({ origin: press }));
    expect(retried.kind).toBe("new");
    expect(retried.row.origin).toBe(expected);
  });

  it.each([
    ["no origin, owner press", null, "desktop", "unproven"],
    ["desktop row, unproven press", "desktop", "unproven", "unproven"],
    ["companion row, owner press", "companion", "desktop", "companion"],
  ] as const)("an explicit Send again of a refused chip (%s) gets a replacement with the one rule", (_name, stored, press, expected) => {
    refusedRow(stored ?? undefined);
    const again = store.accept(input({ origin: press, resend: true, actionId: "press-1" }));
    expect(again.kind).toBe("new");
    expect(again.row.sendId).toBe("r-press-1");
    expect(again.row.origin).toBe(expected);
  });

  it("a recovered steer line of a row with no origin is unproven, never an owner line", () => {
    const row = refusedRow(undefined);
    expect(recoveredSteerLine(row, "line-1").origin).toBe("unproven");
    const owner = store.accept(input({ sendId: "send-b", origin: "desktop" })).row;
    expect(recoveredSteerLine(owner, "line-2").origin).toBe("desktop");
  });
});
