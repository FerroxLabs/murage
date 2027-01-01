// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createHmac, randomBytes } from "node:crypto";
import { execCli } from "./procs.ts";
import type { EngineSigninRecipe } from "./engine-signin-recipe.ts";
import { ompSupport } from "./drivers/acp/omp.ts";

/** A key in one of these names is what an engine works with, before any login of the same program. Read them only in the
 * environment its chats get: a name the driver takes away there is not in use. */
const KEY_NAMES: Record<string, readonly string[]> = {
  claudeAgent: ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
  codex: ["CODEX_API_KEY", "CODEX_ACCESS_TOKEN"],
  cursorAgent: ["CURSOR_API_KEY", "CURSOR_AUTH_TOKEN"],
  kiroAgent: ["KIRO_API_KEY"],
  commandCodeAgent: ["COMMAND_CODE_API_KEY"],
  devinAgent: ["WINDSURF_API_KEY"],
  droidAgent: ["FACTORY_API_KEY"],
  deepseekAgent: ["DEEPSEEK_API_KEY"],
  clineAgent: ["CLINE_API_KEY"],
  opencodeGo: ["OPENCODE_API_KEY"],
  copilotAgent: ["COPILOT_GITHUB_TOKEN"],
  geminiAgent: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  ompAgent: ompSupport.credentialEnv!,
  museCode: ["META_API_KEY"],
  minimax: ["MINIMAX_API_KEY"],
  grok: ["XAI_API_KEY"],
  "openai-compat": ["OPENAI_COMPAT_API_KEY"],
};

export function engineUsesKey(driver: string, env: Record<string, string | undefined>, platform: NodeJS.Platform = process.platform): boolean {
  const names = KEY_NAMES[driver] ?? [];
  return Object.entries(env).some(([name, value]) => !!value?.trim() && names.includes(platform === "win32" ? name.toUpperCase() : name));
}

/** The environment holds more than paths, so what the window gets can only be matched here. */
const bindingKey = randomBytes(32);

/** Only an explicit account field may reach the local window. Never relay the command's output or errors. */
function identity(driver: string, stdout: string, stderr: string) {
  let id: unknown, org: unknown;
  let name: unknown;
  if (driver === "codex" || driver === "kiroAgent") {
    name = /^(?:logged in as |email:\s*)(\S+@\S+)\s*$/im.exec(`${stdout}\n${stderr}`)?.[1];
  } else {
    try {
      const row = JSON.parse(stdout);
      if (row?.loggedIn === true || row?.authenticated === true || row?.isAuthenticated === true) {
        name = row.email ?? row.auth?.email;
        id = row.accountId;
        org = row.orgId;
      }
    } catch { return; }
  }
  return typeof name === "string" && name.length <= 254 && /^[^\s@<>\p{C}]+@[^\s@<>\p{C}]+$/u.test(name) ? { name, id, org } : undefined;
}

export function engineAccount(recipe: EngineSigninRecipe, instanceId: string, commands: { status: string[]; logout: string[] }, expected?: string) {
  const [file, ...args] = recipe.argv;
  const options = { absoluteExecutable: true, env: recipe.env, timeout: 8000, maxBuffer: 65536 };
  return new Promise<{ name?: string; account?: string; ok?: boolean }>(resolve => {
    execCli(file, args, options, (error, stdout, stderr) => {
      const who = !error && identity(recipe.driverKind!, stdout, stderr ?? "");
      if (!who) return resolve(expected ? { ok: false } : {});
      // Bind the displayed identity to this CLI and its store without sending paths to the window.
      const account = createHmac("sha256", bindingKey).update(JSON.stringify([instanceId, recipe.driverKind, recipe.argv, recipe.env, who])).digest("hex");
      if (!expected) return resolve({ name: who.name, account });
      if (account !== expected) return resolve({ ok: false });
      const prefix = args.slice(0, -commands.status.length);
      execCli(file, [...prefix, ...commands.logout], options, error => resolve({ ok: !error }));
    });
  });
}
