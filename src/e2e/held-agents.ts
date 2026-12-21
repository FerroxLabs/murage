// c3-memory owns the fixture mailbox server. MC63 owns these browser callers.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "./page-error-guard";

// The fake CLI already owns the initialized agents relay. Ask that process to use it.
export const enableAgentsMailbox = (setup = "") => `
  import { readFileSync, writeFileSync } from "node:fs";
  import { join } from "node:path";
  const dataDir = process.env.MURAGE_DATA_DIR;
  const configPath = join(dataDir, "config.json");
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  config.instances.verification.environment = { ...config.instances.verification.environment, FIELD_REPLAY_MAILBOX: dataDir };
  ${setup}
  writeFileSync(configPath, JSON.stringify(config, null, 2));
`;

export function heldAgents(directory: string, pid: number, timeout: number) {
  expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
  return async (name: string, args: Record<string, unknown>) => {
    const id = randomUUID();
    const response = join(directory, `${pid}-${id}.json`);
    writeFileSync(response + ".pending", JSON.stringify({ id, server: "agents", name, args }), { mode: 0o600 });
    renameSync(response + ".pending", join(directory, `${pid}-request.json`));
    await expect.poll(() => existsSync(response), { timeout, message: `MCP ${name} answered` }).toBe(true);
    const reply = JSON.parse(readFileSync(response, "utf8"));
    expect(reply.error).toBeUndefined();
    return reply.result as { isError?: boolean; content: Array<{ text: string }> };
  };
}
