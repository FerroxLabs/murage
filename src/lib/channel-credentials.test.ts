// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it, vi } from "vitest";
import * as credentials from "./channel-credentials";
import { CHANNEL_CLOUD_COPY, cloudCredentialCopy, cloudSaveFailure, credentialDestination, credentialPatch } from "./channel-credentials";

const failed = (status?: number, body?: object) => Object.assign(new Error("x"), status === undefined ? {} : { status, body });

describe("channel credential destination (DESIGN-CHANTOKEN-1216 2A)", () => {
  const bridge = () => undefined;
  it("the paired window is Cloud first, with or without a status, a cloud flag or a bridge", () => {
    for (const status of [null, {}, { cloud: true }, { cloud: false }]) {
      expect(credentialDestination(status, true, bridge)).toBe("cloud");
      expect(credentialDestination(status, true, undefined)).toBe("cloud");
    }
  });
  it("a Cloud home's status outside the paired window never reaches a bridge", () => {
    expect(credentialDestination({ cloud: true }, false, bridge)).toBe("none");
  });
  it("this computer uses its bridge only when it has one", () => {
    expect(credentialDestination({}, false, bridge)).toBe("desktop");
    expect(credentialDestination(null, false, bridge)).toBe("desktop");
    expect(credentialDestination({}, false, undefined)).toBe("none");
    expect(credentialDestination({}, false, "setCredential")).toBe("none");
  });
  it("Cloud words follow the origin, or a cloud flag that is exactly true", () => {
    expect(cloudCredentialCopy(null, true)).toBe(true);
    expect(cloudCredentialCopy({ cloud: true }, false)).toBe(true);
    expect(cloudCredentialCopy({}, false)).toBe(false);
    expect(cloudCredentialCopy(null, false)).toBe(false);
    expect(cloudCredentialCopy({ cloud: "yes" } as never, false)).toBe(false);
  });
});

describe("the credential patch (2B)", () => {
  it("trims, and leaves out a blank token so a saved one is kept", () => {
    expect(credentialPatch({ appToken: "  a1 ", botToken: "b2" })).toEqual({ appToken: "a1", botToken: "b2" });
    expect(credentialPatch({ appToken: "   ", botToken: "b2" })).toEqual({ botToken: "b2" });
    expect(credentialPatch({ appToken: "a1", botToken: "" })).toEqual({ appToken: "a1" });
    expect(credentialPatch({ appToken: " ", botToken: "\t" })).toBeNull();
  });
});

describe("a failed Cloud save, in fixed words (2D)", () => {
  it("the home's own step-up 403 (the owner said no) and main's refusal are a cancel", () => {
    for (const error of [failed(403, { error: "step-up required" }), failed(403, { error: "anything", code: "step-up-refused" })]) {
      const result = cloudSaveFailure(error);
      expect(result.kind).toBe("cancelled");
      expect(result.message).toBe(CHANNEL_CLOUD_COPY.cancelled);
    }
  });
  it("any other refusal is a rejection", () => {
    for (const status of [400, 403, 404, 409, 413, 499]) {
      const result = cloudSaveFailure(failed(status, { error: "secret-canary" }));
      expect(result.kind, String(status)).toBe("rejected");
      expect(result.message).toBe(CHANNEL_CLOUD_COPY.credentialsRejected);
    }
    expect(cloudSaveFailure(failed(500, { error: "step-up required" })).kind).toBe("unconfirmed");
  });
  it("Opus Low 5: a 401 is the window's session, not the tokens: unconfirmed, never \"Check the tokens\"", () => {
    const result = cloudSaveFailure(failed(401, { error: "secret-canary" }));
    expect(result.kind).toBe("unconfirmed");
    expect(result.message).toBe(CHANNEL_CLOUD_COPY.credentialsUnconfirmed);
  });
  it("no answer, a timeout, a busy answer or a server error may have landed: unconfirmed", () => {
    for (const error of [failed(), failed(408), failed(429), failed(500), failed(502), failed(503), new TypeError("fetch failed"), null, "x"]) {
      const result = cloudSaveFailure(error);
      expect(result.kind).toBe("unconfirmed");
      expect(result.message).toBe(CHANNEL_CLOUD_COPY.credentialsUnconfirmed);
      expect(result.message).not.toContain("canary");
    }
  });
  it("the approved sentences, byte for byte (MAIN-RULING 18:15Z)", () => {
    expect(CHANNEL_CLOUD_COPY.confirmationRequired).toBe("Confirm this change to save your credentials.");
    expect(CHANNEL_CLOUD_COPY.credentialsUnconfirmed).toBe("We couldn't check whether your credentials were saved. Refresh status before trying again.");
    expect(CHANNEL_CLOUD_COPY.credentialsRejected).toBe("We couldn't save your credentials. Check the tokens and try again.");
    expect(CHANNEL_CLOUD_COPY.cancelled).toBe("Cancelled. Nothing was changed.");
  });
});

describe("Opus Low 5: a Cloud save of a locked card or of blank fields does nothing", () => {
  // The module's own helper, looked up at run time, so a tree without it fails each case here rather than the whole file.
  const save = (...args: unknown[]) => (credentials as unknown as { saveCloudCredentials: (...a: unknown[]) => Promise<boolean> }).saveCloudCredentials(...args);
  it.each([
    ["a locked card", { botToken: "typed-canary" }, true],
    ["blank fields", { appToken: "  ", botToken: "" }, false],
  ] as const)("%s: the fields keep what was typed, nothing is sent and no sentence is thrown", async (_name, values, locked) => {
    const clear = vi.fn(), send = vi.fn(async () => ({}));
    await expect(save(values, locked, clear, send)).resolves.toBe(false);
    expect(clear).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });
  it("otherwise the fields clear as ONE trimmed patch goes, and a failure becomes its fixed sentence", async () => {
    const order: string[] = [];
    const clear = vi.fn(() => { order.push("clear"); }), send = vi.fn(async () => { order.push("send"); throw failed(400, { error: "secret-canary" }); });
    await expect(save({ appToken: " a1 ", botToken: "" }, false, clear, send)).rejects.toMatchObject({ kind: "rejected", message: CHANNEL_CLOUD_COPY.credentialsRejected });
    expect(order).toEqual(["clear", "send"]);
    expect(send).toHaveBeenCalledWith({ appToken: "a1" });
    await expect(save({ botToken: "b2" }, false, vi.fn(), vi.fn(async () => ({})))).resolves.toBe(true);
  });
});

describe("MAIN-RULING 2026-12-17T00:15Z: the WhatsApp disclosure an older home keeps is the approved text, byte for byte", () => {
  it("is the tail of the approved Cloud line (WHATSAPP_CLOUD_COPY.local) and of this computer's whatsapp.risk.local", async () => {
    const generic = (credentials.WHATSAPP_CLOUD_COPY as Record<string, string>).localGeneric;
    expect(typeof generic, "the constant exists").toBe("string");
    expect(generic.length).toBeGreaterThan(40);
    expect(credentials.WHATSAPP_CLOUD_COPY.local.endsWith(` ${generic}`)).toBe(true);
    const en = (await import("../locales/en-settings/settings.json")).default as Record<string, string>;
    expect(en["whatsapp.risk.local"].endsWith(` ${generic}`)).toBe(true);
  });
});
