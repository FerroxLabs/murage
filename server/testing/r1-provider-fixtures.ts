// SPDX-License-Identifier: AGPL-3.0-or-later

const material = (length: number) => "A7".repeat(Math.ceil(length / 2)).slice(0, length);

export const r1Providers = [
  ["desktop-device", ["omd", material(43)].join("_")],
  ["desktop-model", ["omg", material(43)].join("_")],
  ["stripe-secret-live", ["sk", "live", material(20)].join("_")],
  ["stripe-secret-test", ["sk", "test", material(20)].join("_")],
  ["stripe-restricted-live", ["rk", "live", material(20)].join("_")],
  ["stripe-restricted-test", ["rk", "test", material(20)].join("_")],
  ["cerebras", ["csk", material(32)].join("-")],
  ["meta", ["LLM", "104812", material(20)].join("|")],
  ["webhook", ["whsec", material(24)].join("_")],
  ["bot-api", ["bak", material(24)].join("_")],
] as const;
