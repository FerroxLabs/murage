import { vi } from "vitest";
import * as jobs from "../memory/pip-job.ts";

// A Windows job cannot catch SIGTERM. Delay only delivery, never the real stop result.
export function holdWindowsStop() {
  if (process.platform !== "win32") return () => {};
  const stop = jobs.stopWindowsJob;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const spy = vi.spyOn(jobs, "stopWindowsJob").mockImplementation(async (...args) => {
    await gate;
    return stop(...args);
  });
  return () => { spy.mockRestore(); release(); };
}
