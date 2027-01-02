// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { ChildProcess } from "node:child_process";
import { on } from "node:events";

/** A server whose engines are fixture CLIs needs the same native-execution
 * stand-ins as the Vitest worker. Approval policy remains real in the child. */
export function fakeEngineServerArgs(...args: string[]): string[] {
  return ['--import', new URL('./fake-engine-server-preload.mjs', import.meta.url).href, ...args];
}

export async function awaitFixtureServer(child: ChildProcess, base: string, diagnostics: () => string, startupMs = 20_000): Promise<void> {
  const stdout = child.stdout!;
  const listening = `murage server on ${base}\n`;
  const signal = AbortSignal.timeout(startupMs);
  const onError = (error: Error) => stdout.destroy(error);
  child.on("error", onError);
  try {
    let tail = "";
    for await (const [chunk] of on(stdout, "data", { close: ["end"], signal })) {
      tail += chunk;
      if (tail.includes(listening)) {
        const health = await fetch(`${base}/api/health`, { signal });
        if (health.ok && (await health.json() as { pid?: number }).pid === child.pid) return;
        throw new Error(`Fixture health did not identify its child at ${base}\n${diagnostics()}`);
      }
      tail = tail.slice(1 - listening.length);
    }
    throw new Error(`Fixture exited before it listened\n${diagnostics()}`);
  } catch (error) {
    if (signal.aborted) throw new Error(`Fixture did not become healthy within ${startupMs} ms\n${diagnostics()}`, { cause: error });
    throw error;
  } finally {
    child.off("error", onError);
  }
}
