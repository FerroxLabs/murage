import { readFileSync, watch } from "node:fs";
import { dirname } from "node:path";
import { onTestFinished } from "vitest";

export function fixtureFileReceipt(path: string, ready = (_text: string) => true): Promise<string> {
  return new Promise((resolve, reject) => {
    const check = () => {
      try {
        const text = readFileSync(path, "utf8");
        if (!ready(text)) return;
        watcher.close();
        resolve(text);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        watcher.close();
        reject(error);
      }
    };
    const watcher = watch(dirname(path), { persistent: false }, check);
    watcher.once("error", reject);
    onTestFinished(() => watcher.close());
    check();
  });
}
