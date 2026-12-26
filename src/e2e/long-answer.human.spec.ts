// A very long answer (3,000 rows with headings, a table and a code block) is read the way a person reads it: from its first
// row to its last with the wheel, in a wide and in a narrow window. Every row passes the reader's eyes, in order.
import { test, expect, type Page } from "./page-error-guard";
import { createServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "./scoped-tailwind";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { openSidebar } from "./fixtures.ts";

const ROWS = 3000, BOT = "Long answer fixture";
let fixture: VerificationServer, vite: ViteDevServer, origin: string;

test.beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const {Store}=await import(${JSON.stringify(new URL("../../server/store.ts", import.meta.url).href)});
    const store=new Store(()=>({instanceId:'verification',model:'sonnet'}));
    const bot=store.createBot({name:${JSON.stringify(BOT)}},{seedMessages:false});
    store.patchBot(bot.id,{computer:'off',browser:false,composio:false});
    const rows=[];
    for(let i=1;i<=${ROWS};i++){ if(i%500===1) rows.push('## Part '+(1+(i-1)/500)); rows.push('Row '+i+' of ${ROWS}: a plain line of text.'); if(i===1200) rows.push('| Name | Value |\\n| --- | --- |\\n| table | kept |'); if(i===1800) rows.push('\`\`\`js\\nconst code = "kept";\\n\`\`\`'); }
    store.appendMessage(bot.threadId,{role:'user',kind:'text',origin:'desktop',text:'Please count'});
    store.appendMessage(bot.threadId,{role:'bot',kind:'text',text:rows.join('\\n\\n')});
  ` });
  const root = fileURLToPath(new URL("../../", import.meta.url));
  vite = await createServer({ configFile: false, root, envFile: false, cacheDir: join(fixture.info.dataDir, "vite-cache"), resolve: { alias: { "@": join(root, "src") } }, plugins: [react(), tailwindcss()], server: { host: "127.0.0.1", port: 0, watch: null, hmr: false, proxy: { "/api": { target: fixture.info.url } } } });
  await vite.listen(0);
  const address = vite.httpServer!.address();
  if (!address || typeof address === "string") throw Error("No fixture UI port");
  origin = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => { try { await vite?.close(); } finally { await fixture?.close(); } });

/** The numbers of the rows inside the window right now, top to bottom. */
const inView = (page: Page) => page.getByTestId("chat-scroll").evaluate((el) => {
  const box = el.getBoundingClientRect(), found: number[] = [];
  for (const p of el.querySelectorAll("p")) {
    const at = p.getBoundingClientRect(), n = /^Row (\d+) of \d+: a plain line of text\.$/.exec(p.textContent ?? "");
    if (n && at.height > 0 && at.bottom > box.top && at.top < box.bottom) found.push(Number(n[1]));
  }
  return { found, top: el.scrollTop, height: el.clientHeight, wide: el.scrollWidth - el.clientWidth };
});

for (const [name, size] of [["wide", { width: 1440, height: 900 }], ["narrow", { width: 390, height: 844 }]] as const) {
  test(`a long answer is read from its first row to its last, ${name} window`, async ({ page }, info) => {
    await page.setViewportSize(size);
    await page.addInitScript(() => { localStorage.setItem("murage-email-gate", "skipped"); localStorage.setItem("help.seen.chat.level-chip", "1"); });
    await page.goto(origin);
    await (await openSidebar(page)).getByText(BOT, { exact: true }).click();
    const invitation = page.getByRole("complementary", { name: "Let your bots pick the right model", exact: true });
    if (await invitation.count()) await invitation.getByRole("button", { name: "Not now", exact: true }).last().click();
    const scroller = page.getByTestId("chat-scroll");
    // the chat opens at its end
    await expect(scroller.getByText(`Row ${ROWS} of ${ROWS}: a plain line of text.`, { exact: true })).toBeInViewport();
    await scroller.hover();
    await expect(async () => { await page.mouse.wheel(0, -1_000_000); expect((await inView(page)).found[0]).toBe(1); }).toPass({ timeout: 20_000 });
    const seen = new Set<number>();
    for (let turn = 0; turn < 1500 && !seen.has(ROWS); turn++) {
      const now = await inView(page);
      expect(now.found, "rows in the window are in order").toEqual([...now.found].sort((a, b) => a - b));
      expect(now.wide, "nothing sticks out sideways").toBeLessThanOrEqual(1);
      for (const n of now.found) seen.add(n);
      if (seen.has(ROWS)) break;
      await page.mouse.wheel(0, Math.floor(now.height * 0.8));
      await expect.poll(async () => (await inView(page)).top, { intervals: [10, 20, 50, 100] }).toBeGreaterThan(now.top);
    }
    expect(Array.from({ length: ROWS }, (_, i) => i + 1).filter((n) => !seen.has(n)), "rows the reader never saw").toEqual([]);
    await page.screenshot({ path: info.outputPath(`long-answer-end-${name}.png`) });
  });
}
