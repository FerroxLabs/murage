// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test as base } from "./fixtures";
import { launchVerificationServer } from "../../scripts/control-murage";
import { createServer } from "vite";

// Each road needs its own never-used checklist, including when the suite runs in one browser.
type World = "one" | "none" | "out" | "many" | "cloud" | "upgrade";
const test = base.extend<{ world: World; reply: string }>({
  world: "one",
  reply: "$$E[X]$$\n\n- [ ] Bean tacos\n- [ ] Tomato pasta\n- [ ] Vegetable soup\n- [ ] Lentil stew\n- [ ] Fried rice",
  app: async ({page, world, reply}, use) => {
    const fixture = await launchVerificationServer(process.env, undefined, {
      turnLog: { replies: [reply,"Thank you for your help."] },
      instrumentationSource: `
        process.env.FAKE_CLAUDE_TEXT_ONLY = "1";
        process.env.FAKE_CLAUDE_AUTH = "${world === "out" ? "out" : "in"}";
      `,
    });
    let ui: Awaited<ReturnType<typeof createServer>> | undefined;
    try {
      const proof = await fetch(fixture.info.url + "/api/desktop-secret");
      const { secret } = await proof.json();
      ui = await createServer({ server: { host: "127.0.0.1", port: 0, strictPort: false, watch: null, hmr: false,
        proxy: { "/api": { target: fixture.info.url, ws: true, headers: {
          "x-murage-surface": "desktop", "x-murage-surface-secret": secret,
        } } },
      } });
      await ui.listen();
      await page.addInitScript(() => {
        if (location.protocol !== "http:") return;
        localStorage.setItem("murage-email-gate", "skipped");
        localStorage.setItem("help.seen.chat.level-chip", "1");
      });
      if (world === "cloud") await page.route("**/api/setup", async route => {
        await page.evaluate(() => {
          if (!document.querySelector("meta[name=murage-home-id]")) document.head.insertAdjacentHTML("beforeend", '<meta name="murage-home-id" content="fixture">');
        });
        await route.continue();
      });
      if (world === "many" || world === "none") await page.route("**/api/setup*", async route => {
        const response = await route.fetch();
        const data = await response.json();
        if (world === "many") data.agents = [data.agents[0], ...Array.from({length:12}, (_,i) => ({
          installed:true,id:"engine-"+i,name:i === 0 ? "Codex" : "Local model "+(i+1),driverKind:i===0?"codex":"local",
        }))];
        else Object.assign(data,{agents:[], signedOutAgents:[], engines:[], nothingCanAnswer:true,fluxReady:false});
        await route.fulfill({response,json:data});
      });
      await page.addInitScript(() => {
        let enabled = false;
        const status = () => ({supported:true,enabled,pending:false,phase:"idle",revision:1,firstRun:{eligible:!enabled},
          refs:{installationRef:"i",destinationRef:"d",recoveryRef:"r",destinationLabel:"Backups",recoveryLabel:"recovery"},
          schedule:{enabled,time:"08:00",preUpgrade:false}});
        Object.assign(window, {muragebox:{
          backupSchedule:{
            status:async()=>status(),
            setUp:async()=>status(),
            configure:async (_revision:number, options:{enabled:boolean;allowIdleRestart:boolean})=>{
              enabled=options.enabled;
              document.body.dataset.daily=String(enabled && options.allowIdleRestart);
              return status();
            },
            runNow:async()=>{ document.body.dataset.captured="yes"; },
          },
          backup:{status:async()=>({supported:true}), restart:async()=>{ document.body.dataset.recovery = "requested"; return {restarting:false}; }},
          localEngineLogin:{preview:async()=>({ok:true,kind:"headless",label:"Claude",accountRoot:"fixture"})},
        }});
      });
      if (world === "upgrade") await prepareUpgrade(ui.resolvedUrls!.local[0]);
      await page.goto(ui.resolvedUrls!.local[0]);
      await use(page);
    } finally {
      await page.goto("about:blank").catch(() => {});
      try { await ui?.close(); } finally { await fixture.close(); }
    }
  },
});

test("Ember asks before using a name and a third press sends the real request", async ({ app }) => {
  await app.emulateMedia({ reducedMotion: "reduce" });
  const name = app.getByPlaceholder("Your name", { exact: true });
  await expect(name).toBeFocused();
  await expect(name).toHaveValue("");
  if (process.env.START_SHOTS) await app.screenshot({path: "/shots/name.png"});
  await expect(app.getByText("Your chats and files are kept on this computer. When I work on something, it goes to the AI you chose.")).toBeVisible();
  await name.fill("  水  ");
  await name.press("Enter");
  await expect(app.getByText("What would you like help with, 水?")).toBeVisible();
  const box = app.getByPlaceholder("Or just type what you need");
  await expect(box).toBeFocused();
  const home = app.getByRole("button", { name: "Home and family" });
  const before = await home.boundingBox();
  await home.click();
  const meals = app.getByRole("button", { name: "Suggest five easy dinners" });
  await expect(meals).toBeVisible();
  if (process.env.START_SHOTS) await app.screenshot({path: "/shots/ask.png"});
  expect(await home.boundingBox()).toEqual(before);
  const delivered = app.waitForResponse(r => new URL(r.url()).pathname.endsWith("/messages") && r.request().method() === "POST");
  await expect(app.locator("body")).not.toHaveAttribute("data-daily","true");
  await meals.click();
  await expect(app.getByRole("dialog", { name: /What would you like/ })).toHaveCount(0);
  await expect(app.getByTestId("chat-scroll")).toContainText("Fried rice");
  const response = await delivered;
  expect(response.ok()).toBe(true);
  expect(response.request().postDataJSON().text).toContain("Suggest five easy weeknight dinners from common ingredients");
  await expect(app.getByTestId("chat-scroll")).toContainText("Suggest five easy dinners");
  expect(await app.locator("body").getAttribute("data-daily")).toBe("true");
  await expect(app.locator("body")).not.toHaveAttribute("data-captured","yes");
  await app.reload();
  await app.locator('[data-door="today"]').first().click();
  await expect(app.locator('[data-view="today"]')).toBeVisible();
  const chief = app.getByRole("button", { name:"Ember · Chief of Staff" });
  await expect(chief).toBeVisible();
  await expect(chief).toBeEnabled();
  // The crown and the name are both part of the row's pointer target.
  const { x, y, width, height } = (await chief.boundingBox())!;
  await app.mouse.click(x + width / 2, y + height / 2);
  await expect(app.getByTestId("chat-scroll")).toContainText("Suggest five easy dinners");
  await expect(name).toHaveCount(0);
});

test.describe("typing", () => {
test.use({reply:"Thanks for your time.\nI appreciate your help."});
test("return to an already saved draft, then Enter alone sends the typed words", async ({ app }) => {
  const name = app.getByPlaceholder("Your name", { exact:true });
  await name.fill("Mika");
  await app.reload();
  await expect(name).toHaveValue("Mika");
  await name.press("Enter");
  await app.getByRole("button", {name:"Writing", exact:true}).click();
  const box = app.getByPlaceholder("Or just type what you need");
  const words = "Draft a two-line thank you";
  await box.fill(words);
  await app.getByRole("button", {name:"Back", exact:true}).click();
  await expect(name).toHaveValue("Mika");
  await name.press("Enter");
  await expect(box).toHaveValue(words);
  await app.reload();
  await expect(box).toHaveValue(words);
  await expect(app.getByRole("button", {name:"Writing", exact:true})).toHaveAttribute("aria-pressed","true");
  await box.press("Enter");
  await app.getByRole("dialog").getByRole("alert").or(app.getByText("I appreciate your help.", {exact:false})).first().waitFor();
  expect(await app.getByTestId("chat-scroll").innerText()).toContain(words);
  await expect(app.getByTestId("chat-scroll")).toContainText(words);
  await expect(app.getByTestId("chat-scroll")).toContainText("I appreciate your help.");
});
});

test("keyboard and short windows keep choices and entry within reach", async ({app}) => {
  await app.emulateMedia({ reducedMotion:"reduce" });
  const button = (name:string) => app.getByRole("button",{name,exact:true});
  const name = app.getByPlaceholder("Your name",{exact:true});
  await expect(name).toBeFocused();
  await name.fill("Mika");
  const sizes = [[2000,940],[1440,900],[390,600],[756,413]];
  const shot = async (label:string) => {
    if (process.env.START_SHOTS) await app.screenshot({path:"/shots/"+label+"-"+app.viewportSize()!.width+".png"});
  };
  /** A short window lets the page itself scroll a little: the language choice at its top stays in reach. */
  const fixedTop = async () => {
    const page = app.locator("dialog.ember-start");
    await page.evaluate(node => { node.scrollTop = node.scrollHeight; });
    await expect.soft(page.locator("> header select")).toBeInViewport({ratio:1});
    await page.evaluate(node => { node.scrollTop = 0; });
  };
  for (const [width,height] of sizes) {
    await app.setViewportSize({width,height});
    await app.emulateMedia({colorScheme:width===390?"dark":"light"});
    await fixedTop();
    await shot("name");
  }
  await name.press("Enter");
  await expect(app.getByText("I only looked for AI apps, not your files.",{exact:false})).toBeVisible();
  const box = app.getByPlaceholder("Or just type what you need");
  await expect(box).toBeFocused();
  const home = button("Home and family");
  for (const [width,height] of sizes) {
    await app.setViewportSize({width,height});
    await app.emulateMedia({colorScheme:width===390?"dark":"light"});
    await home.scrollIntoViewIfNeeded();
    const before = await home.boundingBox();
    await home.press("Space");
    await expect(button("Suggest five easy dinners")).toBeVisible();
    await fixedTop();
    await shot("ask");
    expect.soft(await home.boundingBox()).toEqual(before);
    await expect.soft(button("Organize my day")).toBeInViewport({ratio:1});
    await expect.soft(box).toBeInViewport({ratio:1});
    await expect.soft(button("Suggest five easy dinners")).toBeInViewport({ratio:1});
    await expect.soft(button("Write a polite repair request")).toBeInViewport({ratio:1});
  }
  await button("More").click();
  await button("Legal and contracts").click();
  await expect(box).toBeInViewport({ratio:1});
  await button("Choose an AI").click();
  await app.keyboard.press("Escape");
  await expect(button("Choose an AI")).toBeFocused();
});

for (const world of ["none","out","many","cloud","one"] as const) test.describe(world, () => {
  test.use({world});
  test("discovery, connection and Skip", async ({app}) => {
    const button = (name:string) => app.getByRole("button",{name,exact:true});
    const name = app.getByPlaceholder("Your name",{exact:true});
    const chat = app.getByTestId("chat-scroll");
    await expect(name).toBeFocused();
    if (world === "cloud") {
      await expect(app.getByText(/kept on this computer/)).toHaveCount(0);
      await expect(button("Restore a backup")).toHaveCount(0);
    }
    if (world === "one") {
      await button("Restore a backup").click();
      await expect(app.locator("body")).toHaveAttribute("data-recovery","requested");
      await expect(name).toHaveValue("");
      await button("Skip").click();
      await expect(chat.getByText("Welcome. I'm Ember.")).toBeVisible();
      await expect(app.getByRole("textbox",{name:"Message Ember"})).toBeFocused();
      await button("More ideas").click();
      await button("Something else").click();
      await expect(button("Explain how a QR code works")).toBeVisible();
      return;
    }
    await name.fill("Mika");
    await name.press("Enter");
    await expect(app.getByPlaceholder("Or just type what you need")).toBeFocused();
    if (world === "many") {
      await expect(app.getByText(/I found 13 AIs/)).toBeVisible();
      await expect(app.getByRole("searchbox")).toHaveCount(0);
      await button("See all").click();
      await app.getByRole("textbox",{name:"Search",exact:true}).fill("chatgpt");
      await expect(button("ChatGPT")).toBeVisible();
      await app.keyboard.press("Escape");
      await button("Skip").click();
      await expect(chat.getByText("Welcome, Mika. I'm Ember.")).toBeVisible();
      return;
    }
    if (world === "out") {
      await expect(app.getByText(/I found Claude. It just needs you to sign in/)).toBeVisible();
      await expect(button("Sign in")).toBeEnabled();
      await button("Something else").click();
      await expect(chat.getByText("Welcome, Mika. I'm Ember.")).toBeVisible();
      return;
    }
    if (world === "cloud") {
      await expect(button("Choose an AI")).toHaveCount(0);
      await expect(app.getByRole("dialog").getByText(/this computer/)).toHaveCount(0);
      await button("Skip").click();
      await expect(chat.getByText("Welcome, Mika. I'm Ember.")).toBeVisible();
      await expect(app.locator("body")).not.toHaveAttribute("data-daily","true");
      return;
    }
    await expect(app.getByText(/didn't find an AI/)).toBeVisible();
    await button("Writing").click();
    await button("Give me a simple article outline").click();
    await expect(button("Switch Ember on")).toBeVisible();
    await expect(button("Google Calendar")).toHaveCount(0);
    await button("Later").click();
    await expect(app.getByRole("textbox",{name:"Message Ember"})).toHaveValue(/Give me a simple article outline/);
  });
});

test("calendar requires Flux before apps and Not now takes the list route", async ({app}) => {
  const name = app.getByPlaceholder("Your name",{exact:true});
  await name.fill("Mika");
  await name.press("Enter");
  await app.getByRole("button",{name:"Organize my day"}).click();
  await app.getByRole("button",{name:"Show me my real day"}).click();
  await expect(app.getByRole("button",{name:"Connect Flux Router",exact:true})).toBeVisible();
  await expect(app.getByRole("button",{name:/Google Calendar|Outlook/})).toHaveCount(0);
  await app.getByRole("button",{name:"Not now",exact:true}).click();
  await expect(app.getByTestId("chat-scroll")).toContainText("Turn my list into a plan");
});

test("Enter after an offline calendar choice still requires Flux before the day can run", async ({app}) => {
  const name = app.getByPlaceholder("Your name",{exact:true});
  await name.fill("Mika");
  await name.press("Enter");
  await app.getByRole("button",{name:"Organize my day"}).click();
  await app.context().setOffline(true);
  await app.getByRole("button",{name:"Show me my real day"}).click();
  await expect(app.getByRole("dialog").getByRole("alert")).toBeVisible();
  const draft = app.locator(".ember-entry textarea");
  await expect(draft).toHaveValue(/Show me my real day/);
  await app.context().setOffline(false);
  await draft.press("Enter");
  const chat = app.getByTestId("chat-scroll");
  const connect = app.getByRole("button",{name:"Connect Flux Router",exact:true});
  await expect(connect.or(chat.getByText(/Bean tacos/)).first()).toBeVisible();
  expect({connect:await connect.isVisible(), sent:(await chat.innerText()).includes("Bean tacos")})
    .toEqual({connect:true,sent:false});
  await app.getByRole("button",{name:"Not now",exact:true}).click();
  await expect(chat).toContainText("Turn my list into a plan");
});

test("repeat press, duplicate press, edit, stop and undo use the same stored routine", async ({app}) => {
  await expect(app.getByPlaceholder("Your name",{exact:true})).toBeFocused();
  const result = await app.evaluate(async () => {
    const source = "/src/lib/ember-start.ts";
    const data = "/src/lib/ember-starters.ts";
    const { kinds } = await import(data);
    const { repeatStarter, changeStarterRoutine } = await import(source);
    const { chiefBotId } = await fetch("/api/setup").then(r => r.json());
    const mark = "/shared/routine-shown.ts";
    const { payerMark } = await import(mark);
    const read = (path:string) => fetch("/api/" + path).then(r => r.json());
    const team = await read("bots"), {instances} = await read("instances"), {modelConnections} = await read("config");
    const payerOf = (routine?:object) => payerMark(team,chiefBotId,instances,modelConnections,routine), payer = payerOf();
    const rows = async () => (await fetch("/api/routines").then(r => r.json())).routines.filter((r:{botId:string}) => r.botId === chiefBotId);
    const before = (await rows()).length;
    const press = () => repeatStarter?.(chiefBotId,kinds[1],kinds[1].points[0],payer);
    await repeatStarter?.(chiefBotId,kinds[1],kinds[1].points[1],payer);
    const noRepeat = (await rows()).length;
    const [first,again] = await Promise.all([press(),press()]);
    const created = await rows();
    const seen = async () => (await rows()).find((r:{id:string}) => r.id === first.id);
    if (!first) return {before,noRepeat,created:created.length};
    await changeStarterRoutine(first.id,{schedule:{type:"daily",time:"09:30",weekdays:[2,4]}});
    const edited = await seen();
    await changeStarterRoutine(first.id,{enabled:false});
    const stopped = await seen();
    await changeStarterRoutine(first.id,{enabled:true,shown:{payer:payerOf(stopped),schedule:stopped.schedule}});
    const undo = await seen();
    const daily = await repeatStarter(chiefBotId,kinds[0],kinds[0].points[0],payer);
    return {before,noRepeat,created:created.length, same:again.id===first.id, weekly:first.schedule, edited:edited.schedule,
      stopped:!stopped.enabled && stopped.nextRunAt===null, resumed:undo.enabled && !!undo.nextRunAt, daily:daily.schedule};
  });
  expect(result).toEqual({before:0,noRepeat:0,created:1,same:true,weekly:{type:"daily",time:"08:00",weekdays:[1]},
    edited:{type:"daily",time:"09:30",weekdays:[2,4]},stopped:true,resumed:true,daily:{type:"daily",time:"08:00",weekdays:[1,2,3,4,5]}});
});

test("language changes and offline failures keep the same name and unsent question", async ({app}) => {
  const name = app.getByPlaceholder("Your name",{exact:true});
  await name.fill("Mika");
  const language = app.getByRole("combobox",{name:"Language"});
  await language.selectOption("de");
  const german = app.getByPlaceholder("Dein Name",{exact:true});
  await expect(german).toBeFocused();
  await expect(german).toHaveValue("Mika");
  await german.press("Enter");
  const text = app.locator(".ember-entry textarea");
  await expect(text).toBeFocused();
  await text.fill("Schreib mir einen Entwurf");
  await app.getByRole("combobox").selectOption("en");
  await expect(text).toBeFocused();
  await app.context().setOffline(true);
  await text.press("Enter");
  await expect(app.getByRole("dialog").getByRole("alert")).toBeVisible();
  await expect(text).toHaveValue("Schreib mir einen Entwurf");
  await app.context().setOffline(false);
  await text.press("Enter");
  await expect(app.getByRole("dialog")).toHaveCount(0);
  await expect(app.getByTestId("chat-scroll")).toContainText("Schreib mir einen Entwurf");
});

test("Back during a slow engine check keeps the words here and sends nothing", async ({app}) => {
  const name = app.getByPlaceholder("Your name",{exact:true});
  await name.fill("Mika");
  await name.press("Enter");
  const box = app.getByPlaceholder("Or just type what you need");
  await box.fill("Private words");
  let release = () => {};
  const slow = new Promise<void>(done => { release = done; });
  await app.route("**/api/setup/skip", async route => { await slow; await route.continue(); });
  const asked = app.waitForRequest("**/api/setup/skip");
  await box.press("Enter");
  await asked;
  await app.getByRole("button",{name:"Back",exact:true}).click();
  await expect.soft(name).toBeEnabled({timeout:2000});
  const passed = app.waitForResponse("**/api/setup/skip");
  release();
  await passed;
  await expect(app.getByRole("textbox",{name:"Message Ember"})).toHaveValue("Private words");
  await app.waitForTimeout(1500);
  const said = await app.evaluate(async () => (await fetch("/api/bots").then(r => r.json())).bots
    .flatMap((bot:{messages?:{role:string;text?:string}[]}) => bot.messages ?? []).filter((row:{role:string}) => row.role === "user").map((row:{text?:string}) => row.text));
  expect(said).not.toContain("Private words");
  await expect(app.getByTestId("chat-scroll")).not.toContainText("Fried rice");
});

test("the finished result can be ticked, copied, saved to Files and refined in chat", async ({app, context}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const name = app.getByPlaceholder("Your name",{exact:true});
  await name.fill("Mika");
  await name.press("Enter");
  const button = (name:string) => app.getByRole("button",{name,exact:true});
  await button("Home and family").click();
  await button("Suggest five easy dinners").click();
  const chat = app.getByTestId("chat-scroll");
  await expect(chat).toContainText("Fried rice");
  const check = chat.getByRole("checkbox",{name:"Bean tacos"});
  await expect(check).toBeEnabled();
  await check.check();
  await expect(check).toBeChecked();
  await button("Copy").click();
  const copied = await app.evaluate(() => navigator.clipboard.readText());
  expect(copied).toContain("Fried rice");
  await check.uncheck();
  await chat.getByRole("checkbox",{name:"Tomato pasta"}).check();
  const saved = app.waitForResponse(r => r.url().includes("/api/workspace-files/add") && r.request().method()==="PUT");
  await button("Save to Files").click();
  await expect(chat).toContainText("File saved");
  const receipt = await saved;
  expect(receipt.status()).toBe(201);
  const target = new URL(receipt.url());
  target.searchParams.delete("directory");
  target.searchParams.delete("uploadId");
  const contents = await app.evaluate(async query => (await fetch("/api/workspace-files/read"+query)).json(),target.search);
  expect(contents.content).toContain("Fried rice");
  expect(copied).toContain("$$E[X]$$");
  expect(contents.content).toContain("$$E[X]$$");
  expect({copied, saved:contents.content}).toEqual({
    copied:expect.stringContaining("- [x] Bean tacos\n- [ ] Tomato pasta"),
    saved:expect.stringContaining("- [ ] Bean tacos\n- [x] Tomato pasta"),
  });
  await chat.getByRole("checkbox",{name:"Vegetable soup"}).check();
  await expect(chat).not.toContainText("File saved");
  await expect(button("Save to Files")).toBeEnabled();
  await button("Make it shorter").click();
  await expect(chat).toContainText("Thank you for your help.");
  await expect(app.getByRole("textbox",{name:"Message Ember"})).toHaveValue("");
});

async function prepareUpgrade(url:string) {
  const request = async (path:string, body?:unknown) => {
    const response = await fetch(url+"api/setup"+path, {method:body?"POST":"GET", headers:{"content-type":"application/json"}, body:JSON.stringify(body)});
    expect(response.ok).toBe(true);
    return response.json();
  };
  expect(await request("")).toMatchObject({next:"hello"});
  await request("/answer",{step:"hello",answer:"Reader"});
  for (const step of ["detect","flux","chat","flow"]) await request("/skip",{step});
  expect(await request("")).toMatchObject({firstRun:false,next:null});
}

test.describe("upgrade", () => {
  test.use({world:"upgrade"});
  test("a workspace with a previous checklist and a saved name opens ordinary chat", async ({app}) => {
    await app.getByRole("button",{name:"Ember · Chief of Staff"}).click();
    await expect(app.getByTestId("chat-scroll")).toContainText("Reader");
    await expect(app.locator("dialog.ember-start")).toHaveCount(0);
    await expect(app.getByRole("textbox",{name:"Message Ember"})).toBeEditable();
  });
});

test("Settings changes the one remembered kind after a job", async ({app}) => {
  const name = app.getByPlaceholder("Your name",{exact:true});
  await name.fill("Mika");
  await name.press("Enter");
  await app.getByRole("button",{name:"Home and family"}).click();
  await app.getByRole("button",{name:"Suggest five easy dinners"}).click();
  await expect(app.getByTestId("chat-scroll")).toContainText("Fried rice");
  const open = app.getByRole("button",{name:"App settings",exact:true});
  await open.click();
  const kind = app.getByRole("combobox",{name:"Kind of help"});
  await expect(kind).toHaveValue("k2");
  await kind.selectOption({label:"Writing"});
  await app.reload();
  await open.click();
  await expect(kind.locator("option:checked")).toHaveText("Writing");
});

test("choosing another AI keeps the question draft and never submits it", async ({app}) => {
  const name = app.getByPlaceholder("Your name",{exact:true});
  await name.fill("Mika");
  await name.press("Enter");
  await app.getByPlaceholder("Or just type what you need").fill("Not ready to send");
  await app.getByRole("button",{name:"I pay for another AI"}).click();
  await expect(app.getByRole("button",{name:"ChatGPT",exact:true})).toBeEnabled();
  await expect(app.getByRole("textbox",{name:"Message Ember"})).toHaveValue("Not ready to send");
  await expect(app.getByTestId("chat-scroll")).not.toContainText("Fried rice");
});

test.describe("starter catalogue", () => {
test.use({ reply:"The camera reads a pattern of squares as text. Check the address before opening a link." });
test("every kind opens its actual starting points in place and preserves each instruction", async ({app}) => {
  await app.setViewportSize({width:1440,height:900});
  const name = app.getByPlaceholder("Your name",{exact:true});
  await name.fill("Mika");
  await name.press("Enter");
  await app.getByRole("button",{name:"More",exact:true}).click();
  const menu = await app.evaluate(async () => {
    const source = "/src/lib/ember-start.ts";
    const data = "/src/lib/ember-starters.ts";
    const { kinds } = await import(data) as typeof import("../lib/ember-starters");
    const { starterRequest, word } = await import(source) as typeof import("../lib/ember-start");
    return kinds.map(kind => ({ name:word(kind.id), rows:kind.points.map(point => ({
      title:word(point.id), ask:point.ask, text:starterRequest(kind, point), needsList:point.id === "k1p1",
    })) }));
  });
  let choices = 0;
  for (const kind of menu) {
    const button = app.getByRole("button",{name:kind.name,exact:true});
    await button.scrollIntoViewIfNeeded();
    const before = await button.boundingBox();
    await button.click();
    if (kind.name === "Something else") {
      await app.getByRole("button",{name:"More ideas"}).click();
      await button.click();
    } else {
      await expect(button).toHaveAttribute("aria-pressed","true");
      expect(await button.boundingBox()).toEqual(before);
    }
    for (const row of kind.rows) {
      await expect(app.getByRole("button",{name:row.title,exact:true})).toBeEnabled();
      expect(row.text).toContain([kind.name,row.title,"",row.ask].join("\n"));
      expect(row.text).toContain(row.needsList ? "First ask once for the list" : "Ask no questions first. Leave unknown facts blank. Invent nothing.");
      choices++;
    }
  }
  expect(choices).toBe(56);
  await app.getByRole("button",{name:"Explain how a QR code works"}).click();
  await expect(app.getByTestId("chat-scroll")).toContainText("Explain in plain words how a QR code works");
  await expect(app.getByTestId("chat-scroll")).toContainText("The camera reads");
  await expect(app.locator(".ember-repeat")).toHaveCount(0);
});

});

test("the 390 name field stands apart from Continue and the repeat offer waits for its own press", async ({app}) => {
  await app.setViewportSize({width:390,height:600});
  const name = app.getByPlaceholder("Your name",{exact:true});
  await name.fill("Mika");
  const button = (name:string) => app.getByRole("button",{name,exact:true});
  const first = (await name.boundingBox())!;
  const next = (await button("Continue").boundingBox())!;
  expect.soft(await name.evaluate(el => getComputedStyle(el.closest("form")!).boxShadow)).toBe("none");
  expect.soft(first.height).toBe(54);
  expect.soft(next.y-first.y-first.height).toBe(12);
  expect.soft(next.width).toBe(first.width);
  await name.press("Enter");
  await button("Home and family").click();
  await button("Suggest five easy dinners").click();
  await expect(app.getByTestId("chat-scroll")).toContainText("Fried rice");
  const routines = () => app.evaluate(async () => (await fetch("/api/routines").then(r => r.json())).routines);
  expect(await routines()).toHaveLength(0);
  const card = app.locator(".ember-repeat");
  await expect(card).toBeVisible();
  if (process.env.START_SHOTS) await app.screenshot({path:"/shots/repeat-390.png"});
  await expect(card).toContainText("Every Monday");
  await card.getByRole("button",{name:"Save routine",exact:true}).click();
  await expect.poll(routines).toMatchObject([{enabled:true,schedule:{time:"08:00",weekdays:[1]}}]);
  await card.getByRole("button",{name:"Edit"}).click();
  await card.locator('input[type="time"]').fill("09:30");
  await card.getByRole("button",{name:"Friday"}).click();
  await card.getByRole("button",{name:"Save",exact:true}).click();
  await expect.poll(routines).toMatchObject([{enabled:true,schedule:{time:"09:30",weekdays:[1,5]}}]);
  await card.getByRole("button",{name:"Stop",exact:true}).click();
  await expect.poll(routines).toMatchObject([{enabled:false,nextRunAt:null}]);
  await card.getByRole("button",{name:"Undo",exact:true}).click();
  await expect.poll(routines).toMatchObject([{enabled:true,schedule:{time:"09:30",weekdays:[1,5]}}]);
});
