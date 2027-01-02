import { test, expect } from "./page-error-guard";
import { createServer, type ViteDevServer } from "vite";
import tailwindcss from "./scoped-tailwind";
import { fileURLToPath } from "node:url";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeWipeSync } from "../../server/testing/safe-wipe.mjs";

let server: ViteDevServer;
let origin: string;
let cache: string;
test.beforeAll(async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  cache = mkdtempSync(join(tmpdir(), "murage-destination-"));
  server = await createServer({ configFile: false, root, cacheDir: cache, envFile: false,
    resolve: { alias: { "@": `${root}/src` } }, server: { host: "127.0.0.1", watch: null, hmr: false },
    plugins: [tailwindcss(), { name: "destination-fixture", enforce: "pre",
      resolveId(id) { if (id === "/__destination.js") return "\0fixture-destination"; },
      load(id) {
        if (id !== "\0fixture-destination") return;
        return `import React,{useState} from 'react';import {createRoot} from 'react-dom/client';
          import {ComputerDestinationGrid} from '/src/components/ComputerPanel.tsx';import '/src/styles.css';
          function Fixture(){const [value,setValue]=useState('auto');const noVm=location.search==='?vm=unavailable';return React.createElement(ComputerDestinationGrid,{value,unavailable:noVm?{vm:'Local VM is unavailable here'}:{},onSelect:setValue});}
          createRoot(document.getElementById('root')).render(React.createElement(Fixture));`;
      },
      configureServer(vite) { vite.middlewares.use((req,res,next)=>{
        if(req.url?.split("?")[0]!=="/__destination")return next();res.setHeader("content-type","text/html");
        res.end('<meta name="viewport" content="width=device-width,initial-scale=1"><div id="root" style="max-width:390px;padding:16px"></div><script type="module" src="/__destination.js"></script>');
      }); },
    }],
  });
  await server.listen(0);const address=server.httpServer!.address();
  if(!address||typeof address==='string')throw new Error('No fixture port');origin=`http://127.0.0.1:${address.port}`;
});
test.afterAll(async()=>{await server?.close();safeWipeSync(cache);});

for(const skin of ['light','dark']) test(`computer destination grid is equal and usable at 390px in ${skin}`,async({page},testInfo)=>{
  await page.setViewportSize({width:390,height:844});
  await page.goto(`${origin}/__destination`);
  await page.evaluate(skin=>document.documentElement.setAttribute('data-skin',skin),skin);
  const grid=page.getByRole('radiogroup',{name:'Computer destination'});
  const choices=grid.getByRole('radio');
  // B11d (board :25682, UI-W11) keeps interactive Browser in its own tab.
  await expect(choices).toHaveCount(5);
  await expect(grid.getByRole('button',{name:'Browser',exact:true})).toHaveCount(0);
  await expect(grid.getByRole('radio',{name:'Browser',exact:true})).toHaveCount(0);
  await expect(page.getByRole('radio',{name:'Auto',exact:true})).toBeChecked();
  await page.getByRole('radio',{name:'Auto',exact:true}).focus();
  await page.keyboard.press('ArrowDown');
  await expect(page.getByRole('radio',{name:'Cloud',exact:true})).toBeChecked();
  for(const name of ['Separate desktop on this computer','This computer','Off','Auto']){
    await page.getByRole('radio',{name,exact:true}).click();
    await expect(page.getByRole('radio',{name,exact:true})).toBeChecked();
  }
  const sizes=await choices.evaluateAll(inputs=>inputs.map(input=>{
    const {width,height}=input.closest('label')!.getBoundingClientRect();
    return {width,height};
  }));
  expect(new Set(sizes.map(size=>size.width)).size).toBe(1);
  expect(new Set(sizes.map(size=>size.height)).size).toBe(1);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.screenshot({path:testInfo.outputPath(`computer-destination-${skin}.png`)});
  await page.goto(`${origin}/__destination?vm=unavailable`);
  await expect(grid.getByRole('radio',{name:'Separate desktop on this computer',exact:true})).toBeDisabled();
  await expect(grid.getByText('Local VM is unavailable here')).toBeVisible();
  await expect(grid.getByRole('radio',{name:'Auto',exact:true})).toBeChecked();
});
