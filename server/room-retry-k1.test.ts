// H75 (1.0.26): the room Retry send id. The stored-message witness (two presses, one row, through the production route) is
// server/room-retry-k1-api.test.ts; the no-button check is src/components/room-failed-card.dom.test.ts.
import { describe, expect, it } from "vitest";
import * as ids from "../src/lib/send-id.ts";

// Before H75 a fresh ID was minted on each press.
const { roomRetrySendId = ids.newSendId } = ids;

describe("room Retry send id", () => {
  it("is stable per row, distinct across rows, and fits the server's key (16 to 80 of A-Za-z0-9_-)", () => {
    const a = "0b9f6c1e-52aa-4d3e-9c1b-7a8d2e4f6a10";
    expect(roomRetrySendId(a)).toBe(roomRetrySendId(a));
    expect(roomRetrySendId(a)).not.toBe(roomRetrySendId("1c9f6c1e-52aa-4d3e-9c1b-7a8d2e4f6a10"));
    expect(roomRetrySendId(a)).toMatch(/^[A-Za-z0-9_-]{16,80}$/);
    expect(roomRetrySendId("x")).toMatch(/^[A-Za-z0-9_-]{16,80}$/);
  });
});
