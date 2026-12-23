import { encode, encoder } from "../src/wire.js";

export const pins = {
  origin: "https://members.example.test", issuer: "https://members.example.test/auth/v1",
  audience: "authenticated", publicClientKey: "fixture-public-project",
};
export const relayOrigin = "https://relay.example.test";
export const pageOrigin = "https://page.example.test";
export const accountA = "5e683851-ec79-4af4-87c9-03d121537b93";
export const accountB = "0c993962-780a-4bf0-b2f6-4004d1867521";
export const sessionId = (n) => `1fbc5f29-10da-4c31-8b5a-${n.toString(16).padStart(12, "0")}`;
export const handle = async (n) => encode(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(sessionId(n)))));

export async function identity(n, subject = accountA) {
  return { iss: pins.issuer, aud: pins.audience, sub: subject, session_id: sessionId(n), role: "authenticated",
    app_metadata: { email_verified: true }, is_anonymous: false, iat: Date.now() / 1000, exp: Math.floor(Date.now() / 1000) + 600 };
}

export async function signer(kid) {
  const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = { ...await crypto.subtle.exportKey("jwk", key.publicKey), kid, alg: "ES256", use: "sig" };
  return { jwk, async sign(claims, header = {}) {
    const base = [JSON.stringify({ alg: "ES256", kid, ...header }), JSON.stringify(claims)]
      .map((part) => encode(encoder.encode(part))).join(".");
    const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, encoder.encode(base));
    return `${base}.${encode(new Uint8Array(signature))}`;
  } };
}

export function claimsFromFixture(token) {
  return JSON.parse(atob(token.split(".")[1].replaceAll("-", "+").replaceAll("_", "/")));
}
