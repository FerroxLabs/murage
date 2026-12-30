// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect } from "./page-error-guard";
import { build } from "vite";
import tailwindcss from "./scoped-tailwind";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const root = fileURLToPath(new URL("../../", import.meta.url));
let css = "", js = "";
test.beforeAll(async () => {
  const bundle = await build({
    configFile: false, root, envFile: false, logLevel: "error", esbuild: { jsx: "automatic" },
    resolve: { alias: [{ find: /^@\/state\/store$/, replacement: "choice-store" }, { find: "@", replacement: join(root, "src") }] },
    build: { write: false, minify: false, rollupOptions: { input: "choice-entry", output: { inlineDynamicImports: true } } },
    plugins: [tailwindcss(), {
      name: "choice-fixture", enforce: "pre",
      resolveId(id) {
        if (id === "choice-entry" || id === "choice-store") return "\0" + id;
      },
      load(id) {
        if (id === "\0choice-store") return `
          export * from "${root}src/state/store.tsx";
          export const useStore = () => window.fixture;
          export const useStoreIfAny = useStore;
          export const api = async path => { if(path.endsWith('/use-fuigo')) window.presses++; return {}; };
        `;
        if (id === "\0choice-entry") return `
          import React from "react";
          import {createRoot} from "react-dom/client";
          import {NoEngines} from "@/components/NoEngines";
          import "@/styles.css";
          window.presses = 0;
          window.muragebox = {platform:"linux",localEngineLogin:{}};
          const bot = {id:"b",name:"Scout",threadId:"chat",modelSelection:{instanceId:"agent",model:"model"}};
          const engine = {instanceId:"agent",driverKind:"claudeAgent",displayName:"Claude Code",access:"subscription",
            snapshot:{state:"available",authenticated:false},install:{signInCommand:"fixture login",command:{}},models:{options:[]}};
          const fuigo = {instanceId:"fuigo",driverKind:"fuigoAgent",displayName:"Fuigo",snapshot:{state:"available"},
            models:{default:"flux-auto",options:[{id:"flux-auto",label:"Flux Auto"}]}};
          window.fixture = {state:{instances:[engine,fuigo],bots:[bot],selectedId:"b",config:{flux:{configured:true}}},dispatch:()=>{}};
          createRoot(document.getElementById("root")).render(React.createElement(NoEngines));
        `;
      },
    }],
  });
  if (Array.isArray(bundle) || !("output" in bundle)) throw Error("Missing browser bundle");
  for (const file of bundle.output) {
    if (file.type === "chunk") js = file.code;
    else if (file.fileName.endsWith(".css")) css = String(file.source);
  }
});
for (const skin of ["light", "dark"]) test("engine choice keyboard, credit description and 320px layout in " + skin, async ({ page }, info) => {
  await page.route("**/*", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/") return route.fulfill({ contentType: "text/html", body: `<html data-skin="${skin}"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/styles.css"><div id="root"></div><script type="module" src="/app.js"></script></html>` });
    if (path === "/styles.css") return route.fulfill({ contentType: "text/css", body: css });
    if (path === "/app.js") return route.fulfill({ contentType: "text/javascript", body: js });
    return route.fulfill({ json: { surface: "desktop", computer: true } });
  });
  await page.goto("http://fixture.invalid/");
  const setup = page.getByRole("button", { name: "Set up", exact: true });
  await expect(setup).toHaveAttribute("aria-expanded", "false");
  await setup.press("Enter");
  await expect(setup).toHaveAttribute("aria-expanded", "true");
  const flux = page.getByRole("button", { name: "Use instantly with Flux Router", exact: true });
  await expect(flux).toHaveAccessibleDescription("Fuigo answers this on Flux, right away. Uses your Flux credit.");
  for (const width of [720, 320]) {
    await page.setViewportSize({ width, height: 780 });
    const card = page.locator("[data-engine-choices]");
    await expect(card).toBeVisible();
    expect(await card.evaluate(node => node.scrollWidth <= node.clientWidth && node.getBoundingClientRect().right <= innerWidth)).toBe(true);
    await card.screenshot({ path: info.outputPath(skin + "-" + width + ".png"), animations: "disabled" });
  }
  await flux.focus();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Use my Claude subscription" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Add an API key" })).toBeFocused();
  await flux.press("Enter");
  await expect.poll(() => page.evaluate(() => (window as any).presses)).toBe(1);
});
