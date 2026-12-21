// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { runControlMurage, type VerificationServer } from "../../scripts/control-murage.ts";
import { request } from "../../scripts/mcp-server.ts";

// H122 (MAIN :27985): keep the control projection, but read desktop turns as their sender, not setup.ts's unsigned door.
export async function desktopMessages({ info }: VerificationServer, destination: string[], limit: number) {
  const { secret } = await request("/api/desktop-secret", {}, info.url);
  if (typeof secret !== "string" || !secret) throw new Error("Missing fixture desktop proof");
  return runControlMurage(["messages", ...destination, "--limit", String(limit), "--url", info.url], {
    env: { MURAGE_DATA_DIR: info.dataDir },
    request(path, options) {
      const headers = new Headers(options?.headers);
      headers.set("x-murage-surface", "desktop");
      headers.set("x-murage-surface-secret", secret);
      return request(path, { ...options, headers }, info.url);
    },
  }) as Promise<{ messages: { text?: string; tool?: { name?: string } }[] }>;
}
