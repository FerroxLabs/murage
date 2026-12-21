// Run the real desktop main in an offline Node container. Replace only the
// platform/native Electron boundary; startup, quit and CUA run from main.mjs.
import { readFileSync, writeFileSync } from "node:fs";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import os from "node:os";

const root = new URL("../", import.meta.url);
const main = new URL("main.mjs", root);
const names = new Set();
for (const name of [main, new URL("cua.mjs", root), new URL("updater.mjs", root)]) {
  for (const match of readFileSync(name, "utf8").matchAll(/import\s*\{([^}]*)\}\s*from\s*["']electron["']/g)) {
    for (const item of match[1].split(",")) names.add(item.trim().split(/\s+as\s+/)[0]);
  }
}
names.delete("");
names.delete("app");
names.delete("Menu");
names.delete("BrowserWindow");

const electronUrl = "fixture:electron";
registerHooks({
  resolve(specifier, context, next) {
    return specifier === "electron" ? { url: electronUrl, format: "module", shortCircuit: true } : next(specifier, context);
  },
  load(url, context, next) {
    if (url !== electronUrl) return next(url, context);
    return { format: "module", shortCircuit: true, source: `
      import { EventEmitter } from "node:events";
      import { join } from "node:path";
      const directory = process.env.FIXTURE_DESKTOP_DIR;
      function inert() {
        return new Proxy(function () {}, {
          get: (_, key) => key === "then" ? undefined : key === Symbol.toPrimitive ? () => "" : inert(),
          apply: () => inert(), construct: () => inert(),
        });
      }
      const userData = process.env.FIXTURE_DESKTOP_USER_DATA;
      const paths = { home: directory, userData, sessionData: userData, logs: join(directory, "logs"),
        temp: directory, appData: directory, downloads: directory, desktop: directory, documents: directory, exe: process.execPath };
      const lifecycle = Object.assign(new EventEmitter(), {
        isPackaged: false, getPath: key => paths[key] ?? directory, setPath() {}, getAppPath: () => directory,
        getVersion: () => "1.0.26", getName: () => "Murage", getLocale: () => "en",
        whenReady: () => Promise.resolve(), isReady: () => true, requestSingleInstanceLock: () => true,
        quit() {
          let prevented = false;
          this.emit("before-quit", { preventDefault() { prevented = true; } });
          if (!prevented) process.exit(0);
        },
        exit: code => process.exit(code),
      });
      export const app = new Proxy(lifecycle, { get: (target, key) => key in target ? target[key] : inert() });
      export class Menu {
        static buildFromTemplate(items) { return { items }; }
        static getApplicationMenu() { return null; }
        static setApplicationMenu() {}
      }
      export class BrowserWindow {
        static getAllWindows() { return []; }
        constructor() { return inert(); }
      }
      ${[...names].map(name => "export const " + name + " = inert();").join("\n")}
      export default { app, Menu, BrowserWindow, ${[...names].join(", ")} };
    ` };
  },
});
Object.defineProperty(process, "platform", { value: "darwin" });
process.resourcesPath = fileURLToPath(new URL("resources/", root));
os.release = () => "23.0.0";
syncBuiltinESMExports();

const fetchHarness = globalThis.fetch;
globalThis.fetch = (input, options) => {
  const url = new URL(input);
  if (url.origin !== "http://127.0.0.1:8799") return Promise.reject(new Error("Fixture network disabled"));
  return fetchHarness(new URL(url.pathname + url.search, process.env.FIXTURE_HARNESS_URL), options);
};
const { app } = await import(electronUrl);
await import(main);
process.on("disconnect", () => { app.murageShutdownCause = "automatic"; app.quit(); });
writeFileSync(process.env.FIXTURE_DESKTOP_STARTED, String(process.pid));
