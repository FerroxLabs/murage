import { NotModelRequest } from "../../shared/engine-transport.ts";
import { isRetiredAnthropicModel } from "../../shared/retired-anthropic-models.ts";
import type { ModelCatalog } from "../contracts.ts";
import { oneShots } from "../engine-one-shots.ts";
import { probeFolder } from "../probe-folder.ts";
import { awaitCliTreeStopped, engineJob, spawnCli } from "../procs.ts";
import { requireClaudeCliVersion } from "./claude-guards.ts";

/** Claude Code's own short names. While no gateway serves one, a saved one means the person's Claude. */
export function claudeShortName(model: string): boolean {
  return /^(?:best|opusplan|(?:fable|opus|sonnet|haiku)(?:\[1m\])?)$/.test(model);
}
/** Only a qualified picker choice bypasses legacy gateway lookup, including before discovery on restart. */
export function nativeClaudePick(model: string) {
  const id = model.startsWith("claude@") ? model.slice(7) : "";
  return advertisedId(id) ? id : undefined;
}

function advertisedId(id: unknown): id is string {
  return typeof id === "string" && /^[a-z][a-z0-9._-]{0,180}(?:\[1m\])?$/.test(id)
    && id !== "default" && !id.startsWith("flux-") && !isRetiredAnthropicModel(id.replace(/\[1m\]$/, ""));
}

/** Only Claude's matching initialization reply can add native names. Never interpret
 * a provider override, a local route or the moving "default" sentinel as a model. */
export function claudeCatalog(cli: string, prepare: () => Promise<{env: NodeJS.ProcessEnv; isolation: string[]}>): Promise<ModelCatalog["options"]> {
  return oneShots.run("claude", undefined, async signal => {
    const { env, isolation } = await prepare();
    await requireClaudeCliVersion(cli, env, signal);
    if (signal.aborted) return [];
    const child = spawnCli(cli, ["-p", "--output-format", "stream-json", "--input-format", "stream-json", "--verbose",
      "--include-partial-messages", "--tools", "", ...isolation], {
      env: { ...env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1" },
      cwd: probeFolder(), stdio: ["pipe", "pipe", "pipe"],
    }, engineJob());
    let timer: ReturnType<typeof setTimeout>;
    let stop: () => void;
    try {
      return await new Promise<ModelCatalog["options"]>(resolve => {
        stop = () => resolve([]);
        timer = setTimeout(stop, 8000);
        signal.addEventListener("abort", stop, {once:true});
        child.on("error", stop).on("close", stop);
        child.stdin.on("error", stop);
        child.stderr.resume();
        let data = "";
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
          data += chunk;
          if (data.length > 1024 * 1024) return stop();
          const lines = data.split("\n");
          data = lines.pop()!;
          for (const line of lines) {
            let frame;
            try { frame = JSON.parse(line); } catch { continue; }
            const result = frame?.response;
            if (frame?.type !== "control_response" || result?.request_id !== "models") continue;
            const models = result.response?.models;
            if (result.subtype !== "success" || !Array.isArray(models) || models.length > 512) return stop();
            const rows: ModelCatalog["options"] = [];
            for (const model of models) {
              const id = model?.value;
              if (!advertisedId(id)) continue;
              const label = model.displayName;
              rows.push({ id, selectionId: `claude@${id}`, label: typeof label === "string" && label.trim() && !/[\x00-\x1f]/.test(label) ? label.slice(0,160) : id });
            }
            return resolve(rows);
          }
        });
        NotModelRequest("Claude Code initialization only, no user message", child.stdin.write(JSON.stringify({
          type: "control_request", request_id: "models", request: { subtype: "initialize" },
        }) + "\n"));
      });
    } finally {
      clearTimeout(timer!);
      signal.removeEventListener("abort", stop!);
      await awaitCliTreeStopped(child);
    }
  });
}
