// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// 03-A4: the reflection Claude child keeps the Flux privacy headers its route set.
import { expect, it } from "vitest";
import { claudeAllowlistEnv } from "./headless-text-only.ts";
import type { TempRoot } from "../memory/pip-transport.ts";

it("passes ANTHROPIC_CUSTOM_HEADERS through to the reflection child with the Flux credential", () => {
  const temp = { root: "/tmp/r", home: "/tmp/r/h" } as unknown as TempRoot;
  const headers = "x-flux-memory-capture: off\nx-flux-memory-inject: off";
  const env = claudeAllowlistEnv(
    { PATH: "/usr/bin", ANTHROPIC_BASE_URL: "https://api.fluxrouter.ai", ANTHROPIC_API_KEY: "k", ANTHROPIC_CUSTOM_HEADERS: headers } as NodeJS.ProcessEnv,
    temp,
    1000,
  );
  expect(env.ANTHROPIC_BASE_URL).toBe("https://api.fluxrouter.ai");
  expect(env.ANTHROPIC_CUSTOM_HEADERS).toBe(headers);
});

it("passes the background model on Flux through to the reflection child", () => {
  const temp = { root: "/tmp/r", home: "/tmp/r/h" } as TempRoot;
  const models = { ANTHROPIC_DEFAULT_HAIKU_MODEL: "flux-fast", ANTHROPIC_DEFAULT_SONNET_MODEL: "flux-auto",
    ANTHROPIC_DEFAULT_OPUS_MODEL: "flux-auto", ANTHROPIC_DEFAULT_FABLE_MODEL: "flux-auto" };
  expect(claudeAllowlistEnv({ ...models, ANTHROPIC_BASE_URL: "https://api.fluxrouter.ai/anthropic" }, temp, 1000)).toMatchObject(models);
  expect(claudeAllowlistEnv(models, temp, 1000)).not.toHaveProperty("ANTHROPIC_DEFAULT_HAIKU_MODEL");
});
