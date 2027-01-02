import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { en } from "@/locales";

// The cards talk to the harness and to the store. Neither exists in a node
// test, and neither is what these tests are about: what is being checked is
// that the right card renders the right words and never renders a control
// that could not work.
// THE SETUP VIEW IS ANSWERABLE, because half of what these cards say is a
// report about the machine and a card with no view says nothing at all. The
// stub is one variable the tests set, so a card can be rendered against a
// machine with six engines on it without a server.
let setupReply: unknown = {};
let instances: unknown[] = [];
vi.mock("@/state/store", () => ({
  api: async (path: string) => (path === "/api/setup" ? setupReply : {}),
  useStore: () => ({ state: { instances }, dispatch: () => {} }),
}));
// Which door the card came through. A confirmed computer unless a test says
// otherwise; `undefined` is the moment before the harness has answered.
let surfaceAnswer: boolean | undefined = true;
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => surfaceAnswer }));
vi.mock("@/lib/first-run-gate", () => ({ identifyEmail: () => {}, setEmailGateDone: () => {} }));

const { FirstRunCard } = await import("./FirstRunCard");
const { helloAnswerReady } = await import("./FirstRunHelloCard");
const { FirstRunFluxConnect } = await import("./FirstRunFluxCard");
const { FirstRunAppsCard } = await import("./FirstRunAppsCard");
const { FirstRunPhoneCard } = await import("./FirstRunPhoneCard");
const { readSetupView, forgetSetupView } = await import("./FirstRunChrome");
const { FIRST_RUN_COPY, firstRunAddress, greetingLine, lookedAroundLine } = await import("@/lib/first-run-copy");
const { SETUP_CARD_VARIANTS, setupCardKey } = await import("../../shared/setup-card");
// The server's own list of which card asked for which step. Imported rather
// than copied: a hand-kept twin of it is how the Flux step came to open on a
// card with no controls while every list in the tree agreed with itself.
const { SETUP_ASK_VARIANTS } = await import("../../server/setup-conversation");

/** Put a machine behind the cards. `renderToStaticMarkup` runs no effects, so
 *  the view has to be in the shared cache before the render, not after it. */
async function machine(view: Record<string, unknown>, catalog: unknown[] = []): Promise<void> {
  instances = catalog;
  setupReply = { steps: [], agents: [], signedOutAgents: [], ownerName: "", ...view };
  forgetSetupView();
  await readSetupView(true);
}

/** A sentence as it looks once React has put it in the document. */
const asHtml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");

type AnyMessage = Parameters<typeof FirstRunCard>[0]["message"];

const bot = { id: "chief", threadId: "thread-1", name: "Chief of Staff" } as Parameters<typeof FirstRunCard>[0]["bot"];

/**
 * The step a PARKED card rides on.
 *
 * `apps`, `brief` and `routines` stopped being steps in W16 and the cards
 * built against them are parked, not deleted: the apps rows, the morning
 * brief, the "a couple more" offer, the closing card and the phone
 * walkthrough are all real, tested work and the owner has not decided their
 * fate. Nothing emits them today, so the only way to exercise them is to
 * render them directly, and `FirstRunCard` dispatches on the VARIANT alone.
 * The step here is therefore just a valid one for the card envelope to carry
 * (`readSetupCard` validates it), and it matches PARKED_CARD_STEP in
 * FirstRunChrome so the whole park says one thing.
 */
const PARKED = "flow";

const render = (step: string, variant: string, extra: Record<string, unknown> = {}, chat = bot) =>
  renderToStaticMarkup(createElement(FirstRunCard, {
    bot: chat,
    message: {
      id: `card-${variant}`,
      role: "bot",
      kind: "options",
      at: 1,
      card: {
        title: "Setup",
        options: [],
        setup: { step, variant, key: setupCardKey(step as never, variant as never), ...extra },
      },
    } as unknown as AnyMessage,
  }));

describe("the first run card dispatch", () => {
  it("renders nothing for a message that is not a first run card", () => {
    const markup = renderToStaticMarkup(createElement(FirstRunCard, {
      bot,
      message: { id: "x", role: "bot", kind: "options", at: 1, card: { title: "t", options: [] } } as unknown as AnyMessage,
    }));
    expect(markup).toBe("");
  });

  it("renders nothing for a card from a build this one does not know", () => {
    // The defensive read, the same gate readIntakeCard applies: a restored
    // transcript must never throw its way into the message list.
    expect(render("hello", "sparkles")).toBe("");
    expect(render("not-a-step", "welcome")).toBe("");
  });
});

// A CARD THAT ASKS FOR A STEP MUST BE ANSWERABLE ON SCREEN.
//
// RELEASE BLOCK #1 IN ONE SENTENCE: the Flux step opened on `bare-needs-key`,
// which renders two paragraphs and no control, and `setupStepDone("flux")`
// wants a real saved key. The only `saveFluxKey` and the only
// `skipSetupStep("flux")` in the whole flow are on `FirstRunFluxCard`, and
// the server showed that card only when the machine was NOT blank. So a blank
// machine read "One key sorts that, and it is the next thing I will ask you
// for" and nothing ever followed. Every individual test passed.
//
// The list is not written here. `SETUP_ASK_VARIANTS` is the server's own
// answer to "which card asked for this step", and it is what the server
// settles cards by, so the two halves cannot drift apart: put a card with no
// button back into a step and this fails, and take it out of the list to
// quieten this and the server's own park test fails instead.
describe("every card that asks for a step can be answered on it", () => {
  /** The machine each ask is the LIVE question on. A card is only owed a
   *  control in the state where it is the outstanding one. */
  const WHERE: Record<string, Record<string, unknown>> = {
    welcome: { ownerName: "" },
    found: { ownerName: "Sean", agents: [{ id: "claude", name: "Claude Code", installed: true }] },
    bare: { ownerName: "Sean", agents: [], signedOutAgents: [] },
    "signed-out": {
      ownerName: "Sean",
      agents: [],
      signedOutAgents: [{ id: "codex", name: "Codex", installed: true, signInCommand: "codex login" }],
    },
    // THE ONE THAT WAS BROKEN, ON THE MACHINE IT WAS BROKEN FOR.
    key: { ownerName: "Sean", agents: [], signedOutAgents: [], nothingToThinkWith: true },
    jobs: { ownerName: "Sean", fluxReady: true, connectedJobApps: ["gmail", "googlecalendar"] },
    "do-it": {
      ownerName: "Sean",
      fluxReady: true,
      nothingToThinkWith: false,
      connectedJobApps: [],
      steps: [{ id: "chat", done: true, note: "notes", status: "done" }],
    },
  };

  it("keeps every question answerable and each automatic report button-free", async () => {
    for (const [step, variants] of Object.entries(SETUP_ASK_VARIANTS)) {
      for (const variant of variants) {
        const where = WHERE[variant];
        expect(where, `no machine written for the ${step} step's ${variant} card`).toBeDefined();
        await machine(where!);
        const markup = render(step, variant);
        expect(markup, `${step}:${variant} rendered nothing`).not.toBe("");
        if (step === "detect") {
          expect(markup).not.toContain("<button");
          continue;
        }
        // A button that is present and disabled is not a way out, which is
        // why this reads the attribute rather than counting `<button`.
        expect.soft(markup, `${step}:${variant} asks a question nobody can answer`)
          .toMatch(/<button(?![^>]*\sdisabled="")/);
      }
    }
  });

  // The words on the blank machine's Flux card, which is the report detection
  // never got to make. They were the reason a second card existed; the card
  // says them itself, above the box that takes the key.
  it("says on the blank machine's key card what the dead end used to say", async () => {
    await machine({ ownerName: "Sean", agents: [], signedOutAgents: [], nothingToThinkWith: true });
    const flux = FIRST_RUN_COPY.flux.key;
    const markup = render("flux", "key");
    expect(markup).toContain(flux.headingBare);
    // §1.4 Variant C: the Chief's bare-machine line sits above the example brief.
    expect(markup).toContain(asHtml(FIRST_RUN_COPY.agents["bare-needs-key"].second));
    expect(markup, "no way to enter the key the step cannot end without").toContain(flux.submit);
    expect(markup, "no way past it either").toContain(flux.dismiss);
  });
});

describe("card one: hello", () => {
  const copy = FIRST_RUN_COPY.hello.welcome;
  it("asks for two things, offers a way past, and says detection is already running", () => {
    const markup = render("hello", "welcome");
    expect(markup).toContain(copy.heading);
    expect(markup).toContain(copy.chief);
    expect(markup).toContain(copy.emailHelper);
    expect(markup).toContain(`aria-label="${copy.nameLabel}"`);
    expect(markup).toContain(`aria-label="${copy.emailLabel}"`);
    expect(markup).toContain(copy.skip);
    expect(markup).toContain(copy.detecting);
  });

  it("asks the approved question and says what each field is for", () => {
    // The step that builds the owner's list, so its words are the ones that
    // were signed off rather than a paraphrase of them. Both fields say what
    // they are FOR: a field with no stated purpose is a field people skip.
    // UX-FIRSTRUN-SCALE-1012 §1.3 (1.0.12): the Chief's line, the "Hello"
    // heading, and the email's purpose said under the field. Still single
    // opt-in (Sean 10-26), so no confirm line, and the setup guide is still
    // the reason to give a real address.
    expect(copy.chief).toBe("Hi. I am your Chief of Staff. Tell me what to call you and I will get the rest ready.");
    expect(copy.heading).toBe("Hello");
    expect(copy.emailHelper).toBe("For your setup guide and news. Nothing else.");
    expect(copy.emailHelper).not.toMatch(/confirm/i);
    expect(copy.submit).toBe("Continue");
    expect(copy.skip).toBe("Skip");
  });

  /**
   * THE DEFECT: THE STATED PURPOSE OF THE EMAIL WAS FALSE.
   *
   * "Your email is how I reach you when you are away from this computer" was
   * the first promise the flow made and there is nothing behind it: no
   * `ownerEmail` consumer anywhere in `server/`, and nothing in the product
   * mails the owner. The address is saved on the profile, it identifies them
   * to analytics, and it joins the announcement list. The morning brief is
   * separately ruled never to be emailed, so it was not a feature in flight.
   *
   * The lead is checked against `server/` here rather than against itself:
   * the sentence may come back the day something really does mail the owner,
   * and not one day before.
   */
  it("promises no message it cannot send", async () => {
    const { readFileSync, readdirSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const root = fileURLToPath(new URL("../../server/", import.meta.url));
    const consumers = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".ts") && !entry.name.includes(".test."))
      .filter((entry) => readFileSync(root + entry.name, "utf8").includes("ownerEmail"))
      .map((entry) => entry.name);
    expect(consumers, "something now reads an owner email; the lead may say so again").toEqual([]);
    expect(`${copy.chief} ${copy.emailHelper}`).not.toMatch(/reach you|away from this computer|email you/i);
    // The one mail the lead DOES promise (1.0.7): the address goes to the news
    // list, which sends the getting set up guide at once. That promise is only
    // true while the server really posts it there.
    const news = readFileSync(root + "news-signup.ts", "utf8");
    expect(news).toContain('NEWS_SUBSCRIBE_PATH = "/api/news/subscribe"');
    expect(news).toContain('DEFAULT_NEWS_BASE_URL = "https://murage.ai"');
  });

  it("will not save until the email is one", () => {
    // The button is the only way to save and it starts disabled, so a typo
    // never reaches /api/config.
    expect(render("hello", "welcome")).toContain("disabled=\"\"");
  });

  // THE DEFECT: Continue used to need only the email. Then it needed both,
  // and O16 (0.1.61): the email is optional, as Skip already proved it was.
  // A name is still required, so the Chief never has an address and nobody
  // to call; an email, when typed, still has to be a real one.
  it("needs a name, and an email only if one is typed, before Continue does anything", () => {
    expect(helloAnswerReady("Sean", "sean@example.com")).toBe(true);
    expect(helloAnswerReady("", "sean@example.com")).toBe(false);
    expect(helloAnswerReady("   ", "sean@example.com")).toBe(false);
    expect(helloAnswerReady("Sean", "")).toBe(true);
    expect(helloAnswerReady("Sean", "   ")).toBe(true);
    expect(helloAnswerReady("Sean", "sean@example")).toBe(false);
    expect(helloAnswerReady("Sean", "not an address")).toBe(false);
    // Whitespace around a real pair is a paste, not a refusal.
    expect(helloAnswerReady("  Sean  ", "  sean@example.com  ")).toBe(true);
  });

  // SKIPPING SETS THE NAME TO "there" ON SCREEN, AND NOWHERE ELSE.
  //
  // The two sentences want opposite things from the same blank: the Chief's
  // question a step later reads "What can I take off your plate, there?", and
  // the greeting DROPS the clause rather than saying "Good to meet you,
  // there." Both are only possible while the blank stays blank, which is why
  // nothing writes a word the person never typed onto the owner profile.
  it("calls a skipped person there, and still greets them without a name", () => {
    expect(firstRunAddress("")).toBe("there");
    expect(firstRunAddress("   ")).toBe("there");
    expect(firstRunAddress(null)).toBe("there");
    expect(firstRunAddress(undefined)).toBe("there");
    expect(firstRunAddress("Sean")).toBe("Sean");
    expect(firstRunAddress("  Sean  ")).toBe("Sean");
    expect(greetingLine("")).toBe("Good to meet you. Right then.");
    expect(greetingLine("")).not.toContain("there");
  });
});

const qwen = { id: "ollama::qwen3:8b", model: "qwen3:8b", host: "Ollama", place: "here" };
const LOCAL_ENGINE = { id: "ollama", name: "generic", installed: true, localModel: qwen };
const qwenView = { chiefInstanceId: "ollama", chiefLocalModel: qwen };
const qwenChat = { ...bot, modelSelection: { instanceId: "ollama", model: qwen.id } };

describe("card two: what is already here", () => {
  const copy = FIRST_RUN_COPY.agents.detect;

  it("draws a row for every runnable engine and names nothing else", async () => {
    const inventory = {
      ownerName: "Sean",
      agents: [
        LOCAL_ENGINE,
        { id: "claude", name: "Claude Code", installed: true },
      ],
      signedOutAgents: [
        { id: "codex", name: "Codex", installed: true },
        { id: "gemini", name: "Gemini CLI", installed: true },
      ],
    };
    await machine(inventory);
    const unknown = render("detect", "found");
    expect(unknown).toContain(copy.foundChief);
    expect(unknown).not.toContain(copy.localDetail);
    await machine({ ...inventory, ...qwenView });
    const markup = render("detect", "found", {}, qwenChat);
    expect(markup).toContain(copy.heading);
    // Every runnable engine, named the way its owner names it.
    expect(markup).toContain("qwen3:8b on Ollama");
    expect(markup).toContain("Claude Code");
    expect(markup).toContain(copy.localDetail);
    // The signed-out pair is not named at all, not even behind a button (1.0.14).
    expect(markup).not.toContain("more on this computer");
    expect(markup).not.toContain("Codex");
    expect(markup).not.toContain("Gemini");
    expect(markup).toContain(copy.closing);
  });

  // The wall this collapse exists to prevent is the owner's own machine, which
  // has eighteen engines on it. What must never happen is the opposite
  // mistake: hiding something that CAN think behind a button, so the person
  // cannot see what is about to answer them.
  // Astra r2 High: "I am using it now" with a local model is a claim about
  // the Chief's OWN turns. It is backed only by `chiefLocalModel` (the
  // Chief's own selected model, on a loopback host), never by the engine's
  // default model or a registered host.
  it("says the Chief is on the local model only when the Chief's own model is local", async () => {
    await machine({ agents: [LOCAL_ENGINE], ...qwenView });
    const markup = render("detect", "found", {}, qwenChat);
    expect(markup).toContain(asHtml(copy.localChief("qwen3:8b")));
    expect(markup).not.toContain(asHtml(copy.foundChief));
  });

  it("says the generic line when the Chief is on a remote model on an engine with a local default", async () => {
    await machine({ agents: [LOCAL_ENGINE], chiefInstanceId: "ollama" });
    const markup = render("detect", "found");
    expect(markup).toContain(asHtml(copy.foundChief));
    expect(markup).not.toContain(asHtml(copy.localChief("qwen3:8b")));
  });

  it("says the generic line when the Chief is on another engine or its model is unknown", async () => {
    const claude = { id: "claude", name: "Claude Code", installed: true };
    for (const view of [
      { agents: [LOCAL_ENGINE, claude], chiefInstanceId: "claude" },
      { agents: [LOCAL_ENGINE, claude] },
      // A local reading for an engine that is not one that can answer here.
      { agents: [LOCAL_ENGINE], chiefInstanceId: "gone", chiefLocalModel: qwen },
    ]) {
      await machine(view);
      const chat = { ...qwenChat, modelSelection: { ...qwenChat.modelSelection, instanceId: view.chiefInstanceId ?? "" } };
      const markup = render("detect", "found", {}, chat);
      expect.soft(markup).toContain(asHtml(copy.foundChief));
      expect.soft(markup).not.toContain(asHtml(copy.localChief("qwen3:8b")));
    }
  });

  it("never hides a runnable engine behind the button", async () => {
    await machine({
      agents: Array.from({ length: 6 }, (_, index) => ({ id: `e${index}`, name: `Engine ${index}`, installed: true })),
    });
    const markup = render("detect", "found");
    for (let index = 0; index < 6; index += 1) expect.soft(markup).toContain(`Engine ${index}`);
    expect(markup).not.toContain("more on this computer");
  });

  // THE FLOW STOPPED HERE FOR EVERYBODY WITH AN ENGINE, WHICH IS MOST OF THEM.
  //
  // `detect` is settled by `nothingToThinkWith(live) || setupStepAnswered`.
  // On any machine that has something, the first half is false, so the only
  // road out is a recorded answer, and nothing in the renderer ever recorded
  // one: `nextSetupStep` returned `detect` for ever and the Flux screen, the
  // one the company makes its money on, was never shown to anybody. The words
  // for the button existed and were sitting unused in the copy file.
  //
  // All three detection variants, because all three are the same step and any
  // of them can be the last card a person is looking at.
  it("B1 keeps the detection report without a Next button", async () => {
    await machine({
      ownerName: "Sean",
      agents: [{ id: "claude", name: "Claude Code", installed: true }],
      signedOutAgents: [],
    });
    expect(render("detect", "found"), "found").not.toContain(copy.action);

    await machine({ ownerName: "Sean", agents: [], signedOutAgents: [] });
    expect(render("detect", "bare"), "bare").not.toContain(copy.action);

    await machine({
      ownerName: "Sean",
      agents: [],
      signedOutAgents: [{ id: "codex", name: "Codex", installed: true, signInCommand: "codex login" }],
    });
    expect(render("detect", "signed-out"), "signed-out").not.toContain(copy.action);

    // ...including the one where they went and signed in, which empties the
    // list and settles nothing on its own.
    await machine({ ownerName: "Sean", agents: [], signedOutAgents: [] });
    expect(render("detect", "signed-out"), "signed in already").not.toContain(copy.action);
  });

  /**
   * NEVER A FALSE "SOMETHING IS RUNNING", AND NO OTHER ENGINE PUSHED.
   *
   * The signed-out card used to name the engine and offer its sign-in. Since
   * 1.0.14 it shows Fuigo and Flux only (FUIGO-FIRST-SIGNIN-PLACEMENT). What
   * stays true from the old defect: on a machine where nothing can answer
   * (`view.agents` empty), the card must not say the engine in the box is
   * running. It says the key is next instead.
   */
  it("never tells a machine with nothing running that something is running", async () => {
    await machine({
      ownerName: "Sean",
      nothingToThinkWith: false,
      agents: [],
      signedOutAgents: [{ id: "codex", name: "Codex", installed: true, signInCommand: "codex login" }],
    });
    const markup = render("detect", "signed-out");
    expect(markup, "nothing is running here and the card said something was")
      .not.toContain(asHtml(FIRST_RUN_COPY.agents.bare.second));
    expect(markup).toContain(asHtml(FIRST_RUN_COPY.agents["bare-needs-key"].second));
    expect(markup).not.toContain("Codex");
  });

  it("still tells a machine whose engine in the box can answer that it is running", async () => {
    await machine({
      ownerName: "Sean",
      nothingToThinkWith: false,
      agents: [{ id: "fuigo", name: "Fuigo", installed: false }],
      signedOutAgents: [{ id: "codex", name: "Codex", installed: true, signInCommand: "codex login" }],
    });
    const markup = render("detect", "signed-out");
    expect(markup).toContain(asHtml(FIRST_RUN_COPY.agents.bare.second));
    expect(markup).not.toContain(asHtml(FIRST_RUN_COPY.agents["bare-needs-key"].second));
  });

  // THE CARD THAT USED TO BE THE FLUX STEP'S OPENING ON A BLANK MACHINE.
  //
  // This test used to say "puts no detection control on the Flux step's own
  // opening" and pass, and it was enshrining release block #1: the card has
  // no control of ANY kind, and it was what the server sent the one machine
  // that cannot leave the Flux step without a key. The comment claimed "the
  // key card is below it". No key card was below it. `variantForCurrentStep`
  // returned one variant per step, and on that machine it returned this one.
  //
  // It is parked now, and what is checked is what makes parking safe: it is
  // still readable, and there is nothing on it to press.
  it("keeps the parked brain card readable, with nothing on it to press", async () => {
    await machine({ ownerName: "Sean", agents: [], signedOutAgents: [], nothingToThinkWith: true });
    const markup = render("flux", "bare-needs-key");
    expect(markup, "the parked card vanished instead of becoming history")
      .toContain(asHtml(FIRST_RUN_COPY.agents["bare-needs-key"].body));
    expect(markup).not.toContain(copy.action);
    // AND THIS IS THE BLOCK. A card with no button is a card nobody can leave,
    // which is exactly why this variant stopped being what a step opens with.
    expect(markup, "a parked card grew a control").not.toMatch(/<button/);
  });

  it("stops offering it once the step has been settled", async () => {
    await machine({ ownerName: "Sean", agents: [{ id: "claude", name: "Claude Code", installed: true }] });
    expect(render("detect", "found", { settled: true })).not.toContain(copy.action);
  });

  it("says nothing about a machine it cannot see", async () => {
    // No view is not an empty machine, and a report built from a guess is a
    // report that is wrong on half the machines it ships to.
    setupReply = {};
    forgetSetupView();
    await readSetupView(true);
    expect(render("detect", "found")).not.toContain(copy.heading);
  });
});

describe("card three: the key", () => {
  const copy = FIRST_RUN_COPY.flux.key;
  it("leads with routing, then the apps, then the models and the media", async () => {
    await machine({ agents: [{ id: "claude", name: "Claude Code", installed: true }] });
    const markup = render("flux", "key");
    expect(markup).toContain(copy.heading);
    expect(markup).toContain(copy.lead);
    // The order the rows are argued in is the order they appear in.
    const at = (text: string) => markup.indexOf(text);
    const places = copy.features.map((row) => at(row.title));
    for (const place of places) expect.soft(place).toBeGreaterThan(-1);
    expect([...places]).toEqual([...places].sort((a, b) => a - b));
    expect(markup).toContain(copy.recommendationBonus);
  });

  // NO PRICE, NO FIGURE, NO PLAN COMPARISON. It is a ruling, and this is the
  // rendered screen rather than the copy file: a number that arrived through a
  // component rather than through FIRST_RUN_COPY would sail past the copy gate
  // and land on the one screen it is banned from.
  it("puts no money on the screen the company makes its money on", () => {
    const markup = render("flux", "key");
    expect(markup).not.toMatch(/[$£€]\s?\d/);
    expect(markup).not.toMatch(/\b(per month|a month|free|cheap|pricing|plan)\b/i);
  });

  // THE COMING-SOON ROW CARRIES ITS PILL ON SCREEN.
  //
  // This is the other half of the narrowed speech test. That test lets a row
  // mention speaking out loud only when the row declares `coming-soon`, and
  // the declaration is only worth anything if the person READS it. A row that
  // bought the exemption in the data and rendered as though it worked today
  // would be the shipped false claim arriving through the exemption door.
  it("shows the coming soon row as coming soon", () => {
    const markup = render("flux", "key");
    // None today (voice shipped in 0.1.59); the pill is still owed to the
    // next row that is not ready.
    const soon = copy.features.filter((row) => row.state === "coming-soon");
    for (const row of soon) {
      expect.soft(markup, `${row.title} is not marked`).toContain(row.title);
      expect.soft(markup).toContain(copy.comingSoon);
      // The pill is beside the row it belongs to, not somewhere on the page.
      expect.soft(markup.indexOf(copy.comingSoon)).toBeGreaterThan(markup.indexOf(row.title));
    }
  });

  it("takes the key on the card, with the way to get one beside the box", () => {
    // The paste box is the SECOND screen. Asking somebody who has never heard
    // of Flux Router to paste something they do not have, with the way to get
    // one third in a row of three buttons, is the shape this replaces.
    const markup = render("flux", "key");
    expect(markup).toContain(copy.submit);
    // React escapes the apostrophe in "computer's keychain" on its way into
    // the markup, which is a fact about HTML rather than about the copy.
    expect(markup).toContain(asHtml(copy.keyCaveat));
    // 1.0.12 §1.5: the box is on the card, with "I need a key" beside it for
    // the owner who has none, so nobody is asked to paste blind.
    expect(markup).toContain('type="password"');
    expect(markup).toContain(copy.signup);
  });

  it("offers a blank machine nothing to carry on with, because it has nothing", async () => {
    await machine({ nothingToThinkWith: true, ownerName: "Sean" });
    const markup = render("flux", "key");
    expect(markup).toContain(copy.headingBare);
    expect(markup).toContain(asHtml(FIRST_RUN_COPY.agents["bare-needs-key"].second));
    expect(markup).toContain(copy.dismiss);
    expect(markup).not.toContain(copy.dismissLocal);
    expect(markup).not.toContain(copy.heading);
  });

  /**
   * THE DEFECT: A LOCAL MODEL OFFERED TO SOMEBODY WHO HAS NONE.
   *
   * The dismissal was `noBrain ? copy.dismiss : copy.dismissLocal`, and
   * `nothingToThinkWith` is FALSE on a machine whose only engine is signed
   * out: that machine is not blank, which is exactly why it gets the
   * `signed-out` variant. So the one audience that variant was built for was
   * offered "Not yet, start me on the local model" while `view.agents` was
   * empty and there was nothing to start.
   */
  it("offers no local model to a machine whose only engine is signed out", async () => {
    await machine({
      ownerName: "Sean",
      nothingToThinkWith: false,
      agents: [],
      signedOutAgents: [{ id: "codex", name: "Codex", installed: true, signInCommand: "codex login" }],
    });
    const markup = render("flux", "key");
    expect(markup, "a local model was offered to a machine with none").not.toContain(copy.dismissLocal);
    expect(markup).toContain(copy.dismiss);
    // Still not the blank machine's report: something IS here, and detection
    // ran on it. Only the dismissal changes.
    expect(markup).toContain(copy.heading);
    expect(markup).not.toContain(copy.headingBare);
  });

  it("offers a machine with an engine the local model it already has", async () => {
    await machine({
      nothingToThinkWith: false,
      ...qwenView,
      agents: [LOCAL_ENGINE],
    });
    const markup = render("flux", "key", {}, qwenChat);
    expect(markup).toContain(copy.heading);
    expect(markup).toContain(copy.dismissLocal);
    expect(markup).not.toContain(copy.headingBare);
  });

  it("takes the key on its own screen, with a way back that saves nothing", () => {
    const markup = renderToStaticMarkup(createElement(FirstRunFluxConnect, {
      value: "",
      busy: false,
      failure: "",
      onChange: () => {},
      onSubmit: () => {},
      onAgain: () => {},
      onCancel: () => {},
    }));
    expect(markup).toContain(copy.connectHeading);
    expect(markup).toContain(copy.connectLead);
    // A key is a secret even on the way in, and it is never re-displayed.
    expect(markup).toContain('type="password"');
    expect(markup).toContain(`aria-label="${copy.fieldLabel}"`);
    expect(markup).toContain(`placeholder="${copy.placeholder}"`);
    expect(markup).toContain(asHtml(copy.connectCaveat));
    expect(markup).toContain(copy.connectAgain);
    expect(markup).toContain(copy.connectCancel);
    // Connect is dead until there is something to connect with, so an empty
    // box can never reach the keychain.
    expect(markup).toMatch(/disabled=""[^>]*>Connect</);
  });

  it("says the not now card without a nudge to reconsider", () => {
    const markup = render("flux", "no-key");
    expect(markup).toContain(FIRST_RUN_COPY.flux["no-key"].body);
    expect(markup).toContain(FIRST_RUN_COPY.flux["no-key"].second);
    expect(markup).not.toContain(copy.submit);
  });
});

// STEPS FOUR AND FIVE, THROUGH THE DISPATCH THAT SHIPS.
//
// THE DEFECT: `firstRunCardBody` had no case for `jobs` or `do-it`. Both fell
// to `default: return null`, and `FirstRunCard` returns null on a null body,
// so the server planned both cards, appended both to the transcript, and the
// last two steps of the first run drew LITERALLY NOTHING. Not a blank card:
// nothing. The behaviour was all there, built and tested, in
// src/lib/first-run-jobs.ts and src/lib/first-run-flow.ts, and nothing
// rendered a line of it.
//
// These go through `render`, which is the real dispatch on the real variant,
// so the case coming back out of the switch is what is being checked.
describe("step four: what can I take off your plate", () => {
  const copy = FIRST_RUN_COPY.chat.jobs;

  it("draws the question and all five jobs rather than nothing at all", async () => {
    await machine({ ownerName: "Sean", fluxReady: true, connectedJobApps: ["gmail", "googlecalendar"] });
    const markup = render("chat", "jobs");
    expect(markup, "the jobs card rendered nothing").not.toBe("");
    expect(markup).toContain(asHtml(`${copy.question}, Sean?`));
    for (const row of copy.rows) {
      expect.soft(markup, row.id).toContain(asHtml(row.title));
      expect.soft(markup, row.id).toContain(asHtml(row.sub));
    }
    expect(markup).toContain(copy.escape);
  });

  /**
   * THE DEFECT: SKIPPING HELLO LEFT THE NAME EMPTY ON SCREEN.
   *
   * The approved flow gives a skipped person the word "there" for exactly
   * one sentence, this one, and `firstRunAddress` was written for it and
   * called by nothing: the card passed `view.ownerName` straight through, so
   * a skip produced the bare "What can I take off your plate?".
   *
   * It is a RENDER fallback. Nothing writes "there" to the owner profile,
   * because the greeting wants the opposite thing from the same blank, and
   * that is asserted here on the same machine rather than left to a comment.
   */
  it("calls a skipped person there, and still stores no name for them", async () => {
    await machine({ ownerName: "", fluxReady: true, connectedJobApps: ["gmail", "googlecalendar"] });
    const markup = render("chat", "jobs");
    expect(markup, "a skipped hello left a bare question").toContain(asHtml(`${copy.question}, there?`));
    expect(markup).not.toContain(asHtml(`${copy.question}?`));
    // The blank stays blank: the greeting drops the clause rather than
    // saying "Good to meet you, there."
    expect(greetingLine("")).not.toContain("there");
    expect(lookedAroundLine("")).not.toContain("there");
  });

  it("tags each job with what it is still waiting on, live", async () => {
    await machine({ ownerName: "Sean", fluxReady: false, nothingToThinkWith: false, connectedJobApps: [] });
    const missing = render("chat", "jobs");
    // Nothing connected, no key, an engine of its own: the brief and the day
    // need the key first and say so, and the jobs that reach for nothing
    // carry no tag at all (§1.6: a tag only when something is missing).
    expect(missing).toContain(copy.tags.flux);
    expect(missing).not.toContain(copy.tags.ready);

    await machine({ ownerName: "Sean", fluxReady: true, connectedJobApps: ["gmail", "googlecalendar"] });
    expect(render("chat", "jobs")).toContain(copy.status.ready);
  });

  // A machine nobody has looked at yet must not be told anything is ready.
  it("offers no tag and nothing to press while the machine is unknown", async () => {
    setupReply = {};
    forgetSetupView();
    await readSetupView(true);
    const markup = render("chat", "jobs");
    expect(markup).toContain(asHtml(copy.rows[0].title));
    expect(markup, "claimed a job was ready on a machine it cannot see").not.toContain(copy.tags.ready);
  });
});

describe("step five: the job, done", () => {
  it("draws the job's own screen rather than nothing at all", async () => {
    // Nothing connected and no key, so the brief opens on what it needs.
    await machine({
      ownerName: "Sean",
      fluxReady: false,
      nothingToThinkWith: false,
      connectedJobApps: [],
      steps: [{ id: "chat", done: true, note: "brief", status: "done" }],
    });
    const markup = render("flow", "do-it");
    expect(markup, "the do-it card rendered nothing").not.toBe("");
    const connect = FIRST_RUN_COPY.flow["do-it"].connect;
    expect(markup).toContain(asHtml(connect.lead));
    expect(markup).toContain(asHtml(connect.reasons.flux));
    expect(markup).not.toContain(asHtml(connect.reasons.gmail));
    expect(markup).not.toContain(asHtml(connect.reasons.googlecalendar));
    expect(markup).toContain(connect.elsewhere);
    await machine({
      fluxReady: true,
      nothingToThinkWith: false,
      connectedJobApps: [],
      steps: [{ id: "chat", done: true, note: "brief", status: "done" }],
    });
    const connected = render("flow", "do-it");
    expect(connected).not.toContain(asHtml(connect.reasons.flux));
    expect(connected).toContain(asHtml(connect.reasons.gmail));
    expect(connected).toContain(asHtml(connect.reasons.googlecalendar));
    expect(connected).toContain(connect.elsewhere);
  });

  it("opens the box straight away when the job needs nothing", async () => {
    await machine({
      ownerName: "Sean",
      fluxReady: true,
      nothingToThinkWith: false,
      connectedJobApps: [],
      steps: [{ id: "chat", done: true, note: "notes", status: "done" }],
    });
    const box = FIRST_RUN_COPY.flow["do-it"].input.notes;
    const markup = render("flow", "do-it");
    expect(markup).toContain(asHtml(box.heading));
    expect(markup).toContain(`placeholder="${asHtml(box.placeholder)}"`);
    // The box is the person's. An earlier version pre-filled it.
    expect(markup).not.toMatch(/<textarea[^>]*>[^<]/);
  });

  // RELEASE BLOCK #2, SECOND HALF, AND THE TEST THAT USED TO SAY IT WAS FINE.
  //
  // This read `expect(render("flow", "do-it")).toBe("")` and passed, and what
  // it was describing is the card rendering THE EMPTY STRING. That was
  // defensible while a job nobody chose was impossible: the server only plans
  // this card once `chat` is settled, and `chat` is settled by a recorded job
  // id. Then "Something else" made it the normal case. It calls
  // `reopenSetupStep("chat")`, `SetupChecklist.reopen` replaces the step with
  // `{ done: false }` and DROPS the note, so `chosenJob` returns null and
  // everybody who finished their first job and pressed the only control on
  // the screen landed on blank space.
  //
  // A card with no body is not a smaller card, it is a hole in a transcript.
  it("says where the question went rather than rendering nothing", async () => {
    const copy = FIRST_RUN_COPY.flow["do-it"];
    await machine({ ownerName: "Sean", steps: [{ id: "chat", done: false, status: "open" }] });
    const reopened = render("flow", "do-it");
    expect(reopened, "the do-it card rendered nothing after the step reopened").not.toBe("");
    expect(reopened).toContain(asHtml(copy.noJob));

    // ...including a note from a build that had other jobs in it, which is
    // the same fact arriving down a different road.
    await machine({ ownerName: "Sean", steps: [{ id: "chat", done: true, note: "phone", status: "done" }] });
    expect(render("flow", "do-it")).toContain(asHtml(copy.noJob));

    // And a machine nobody has read yet is a different sentence, because it
    // is a different fact: nothing has been chosen is not nothing is known.
    setupReply = {};
    forgetSetupView();
    await readSetupView(true);
    const unknown = render("flow", "do-it");
    expect(unknown, "the do-it card rendered nothing while the view was in flight").not.toBe("");
    expect(unknown).toContain(asHtml(copy.waiting));
  });
});

// NOT ONE CARD IN THE FLOW MAY RENDER NOTHING.
//
// Two shipped that did. `jobs` and `do-it` had no case in `firstRunCardBody`
// at all and drew literally nothing, and then `do-it` drew nothing again for
// everybody who pressed "Something else". Both were single cards found one at
// a time, after they shipped, which is what a sweep is for: the states below
// are the ones a card can actually be in, and every variant is put through
// all of them.
describe("no card in this flow can be reached and render nothing", () => {
  const STATES: Array<[string, Record<string, unknown>]> = [
    ["nothing known about the machine", {}],
    ["a blank machine, mid flow", { ownerName: "Sean", agents: [], signedOutAgents: [], nothingToThinkWith: true }],
    ["an engine, a key and two apps", {
      ownerName: "Sean",
      fluxReady: true,
      agents: [{ id: "claude", name: "Claude Code", installed: true }],
      connectedJobApps: ["gmail", "googlecalendar"],
      steps: [{ id: "chat", done: true, note: "brief", status: "done" }],
    }],
    ["the job chosen, then handed back", {
      ownerName: "Sean",
      fluxReady: true,
      connectedJobApps: [],
      steps: [{ id: "chat", done: false, status: "open" }],
    }],
  ];

  it("gives every variant a body in every state a person can be in", async () => {
    for (const [label, where] of STATES) {
      await machine(where);
      for (const variant of SETUP_CARD_VARIANTS) {
        for (const settled of [false, true]) {
          const markup = render(PARKED, variant, settled ? { settled: true } : {});
          // The words, not the elements: an empty body is still a div, and
          // that is exactly the shape the audit found.
          const words = markup.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
          expect.soft(words.length, `${variant} rendered nothing a person can read: ${label}, settled=${settled}`)
            .toBeGreaterThan(20);
        }
      }
    }
  });
});

describe("card four: the accounts", () => {
  const copy = FIRST_RUN_COPY.apps.apps;
  it("says why on every row", () => {
    const markup = render(PARKED, "apps");
    for (const row of copy.rows) {
      expect(markup).toContain(row.label);
      expect(markup).toContain(row.why);
    }
  });

  it("offers no Connect button until the surface is known to be the desktop", () => {
    // Undecided is not permission. A phone that showed a Connect button for
    // one frame has already shipped the bug. FirstRunCard itself now draws
    // nothing while undecided, so the card's own guard is checked directly.
    surfaceAnswer = undefined;
    let markup: string;
    try {
      markup = renderToStaticMarkup(createElement(FirstRunAppsCard, { settled: true }));
    } finally {
      surfaceAnswer = true;
    }
    expect(markup).toContain(copy.desktopOnly);
    expect(markup).not.toContain(`>${copy.connect}</button>`);
  });

  // The rendered half of the rule in first-run-copy.test.ts. This card is
  // where the person is actually asked for their mail account, so this is
  // where a promise about what happens to it lands on screen.
  //
  // It used to require, on screen, "Once you trust me with a kind of email,
  // I can send those myself". No such grant can exist: a remembered approval
  // is keyed by the whole tool name (`approvalKey`, server/auto-approve.ts)
  // and every connected-app call arrives through one wrapper tool, so
  // reading mail and sending it share one key. Asserting the sentence made
  // the sentence unfixable, so the assertion is the property: approval comes
  // before sending, and nothing narrower than one key is offered.
  it("puts email on graduated trust, and offers no grant the system cannot key", () => {
    const markup = render(PARKED, "apps");
    expect(markup).toContain(copy.trust);
    expect(markup).toMatch(/\byou approve\b/i);
    expect(markup).not.toMatch(/\b(?:kind|kinds|type|types|sort|sorts|categor\w+)\s+of\s+e-?mail/i);
    expect(markup).not.toMatch(/\bi (?:can|will|could) send (?:those|them|these)\b/i);
  });
});

describe("cards five and six: the brief", () => {
  const copy = FIRST_RUN_COPY.brief.brief;
  it("asks for one time and says it back on the button", async () => {
    // Rendered directly, because through the dispatch this card is PARKED and
    // arrives settled. The form is still real, tested work: it is held for
    // the owner's decision about where the morning brief goes, not deleted.
    const { FirstRunBriefCard } = await import("./FirstRunBriefCard");
    const markup = renderToStaticMarkup(createElement(FirstRunBriefCard, { settled: false }));
    expect(markup).toContain('type="time"');
    // 1.0.12 §1.7: the brief is offered at 8, one time everywhere.
    expect(markup).toContain('value="08:00"');
    expect(markup).toContain("Set my brief for 8:00 am");
    expect(markup).toContain(copy.weekdays);
  });

  it("points at the brief it has already run rather than promising one", () => {
    const markup = render(PARKED, "brief-ran");
    expect(markup).toContain(FIRST_RUN_COPY.brief["brief-ran"].body);
    expect(markup).toContain("From tomorrow it arrives on its own at 8:00 am.");
  });
});

describe("card seven: two more", () => {
  const copy = FIRST_RUN_COPY.routines["more-routines"];
  it("proposes exactly two and lets the watch one be aimed at something", () => {
    const markup = render(PARKED, "more-routines");
    for (const row of copy.rows) expect(markup).toContain(row.label);
    expect(markup).toContain("For example: anything from my accountant");
  });
});

describe("card six: done", () => {
  const copy = FIRST_RUN_COPY.routines.done;
  it("offers work and a teammate, one sentence and one button each", () => {
    const markup = render(PARKED, "next");
    expect(markup).toContain(asHtml(copy.chief));
    for (const row of [copy.work, copy.hire]) {
      expect(markup).toContain(asHtml(row.title));
      expect(markup).toContain(asHtml(row.line));
      expect(markup).toContain(row.button);
    }
    // No desktop bridge here, so no phone row: it is offered only once a
    // read-only probe has said what this computer can do.
    expect(markup).not.toContain(copy.phone.button);
    expect(markup).not.toContain(copy.phoneNeeds.button);
  });

  it("offers Bring what you already use last, on the desktop only, after the work and hire rows", () => {
    const markup = render(PARKED, "next");
    expect(markup).toContain('data-testid="bring-your-ai-row"');
    expect(markup).toContain(asHtml(en["bringYourAi.firstRunLine"]));
    expect(markup.indexOf('data-testid="bring-your-ai-row"')).toBeGreaterThan(markup.indexOf(asHtml(copy.hire.title)));
    surfaceAnswer = false;
    try {
      expect(render(PARKED, "next")).not.toContain('data-testid="bring-your-ai-row"');
    } finally {
      surfaceAnswer = true;
    }
  });

  // Static markup runs no effects, so the mount probe is held to its source:
  // refreshTailscale() starts the phone sidecar when it is off, and the Done
  // card must only READ (bridge.state()) until somebody presses the row. The
  // embedded phone card is live, and its "Not now" closes the row instead of
  // writing a setup step this card does not own.
  it("never starts phone access on mount, and keeps the phone walkthrough usable", async () => {
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const src = readFileSync(fileURLToPath(new URL("./FirstRunNextCard.tsx", import.meta.url)), "utf8");
    const code = src.replace(/\/\/.*$/gm, "").replace(/\{\/\*[\s\S]*?\*\/\}/g, "");
    expect(code).not.toMatch(/refreshTailscale|\.start\(|\.pairing\(/);
    expect(code).toMatch(/bridge\.state\(\)/);
    // The card loads on first use (first paint stays small), behind the row's press, and the wrapper hands every prop on.
    expect(code).toMatch(/\{phoneOpen && \([\s\S]*?<LazyFirstRunPhoneCard settled=\{false\} onClose=/);
    expect(code).not.toMatch(/import \{[^}]*\bFirstRunPhoneCard\b/);
    const lazy = readFileSync(fileURLToPath(new URL("./FirstRunPhoneCardLazy.tsx", import.meta.url)), "utf8");
    expect(lazy).toMatch(/<Chunk\.Component \{\.\.\.props\} \/>/);
    const phone = readFileSync(fileURLToPath(new URL("./FirstRunPhoneCard.tsx", import.meta.url)), "utf8");
    expect(phone).toMatch(/if \(onClose\) \{\s*onClose\(\);\s*return;\s*\}\s*try \{\s*await skipSetupStep/);
  });

  // The backups row and its schedule code load on first use, so first paint
  // stays small; the row says nothing until its read answers, and so does the wait.
  it("loads the backups row on first use and shows nothing while it loads", async () => {
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const src = readFileSync(fileURLToPath(new URL("./FirstRunNextCard.tsx", import.meta.url)), "utf8");
    expect(src).toMatch(/const backup = useFirstRunBackupRun\(useStore\(\)\.state\.appSettingsOpen\);/);
    expect(src).toMatch(/<LazyFirstRunBackupsRow backup=\{backup\} \/>/);
    expect(src).not.toMatch(/from "\.\/FirstRunBackupsRow"/);
    const lazy = readFileSync(fileURLToPath(new URL("./FirstRunBackupsRowLazy.tsx", import.meta.url)), "utf8");
    expect(lazy).toMatch(/<Suspense fallback=\{null\}>\s*<Chunk\.Component backup=\{backup\} \/>/);
  });

  // The card used to assert that backups were "already running quietly in the
  // background". Nothing in the first run had turned them on, and nothing
  // could have: choosing a folder and writing a recovery key are things
  // Murage asks about. So the row reads the real schedule, and with no
  // desktop bridge, which is what a test has, it says NOTHING rather than
  // guessing. A claim about somebody's backups is the last claim to get wrong.
  it("says nothing about backups when it cannot see the schedule", () => {
    const markup = render(PARKED, "next");
    expect(markup).not.toContain(FIRST_RUN_COPY.backups.on);
    expect(markup).not.toContain(FIRST_RUN_COPY.backups.turnOn);
  });
});

// WHAT A 0.1.57 INSTALL CAUGHT MID-FIRST-RUN SEES.
//
// THE DEFECT: W16 cut six steps to five, so `SETUP_STATE_VERSION` went 2 to 3
// and the checklist resets. The OLD CARDS ARE STILL IN THAT PERSON'S
// TRANSCRIPT, and every one of them was built against a step that no longer
// exists. Their controls write through `PARKED_CARD_STEP`, which is `flow`:
// pressing "Not now" on last week's Gmail card would have settled the new
// flow's final step, and the brief card would have attached a routine to a
// step about something else entirely.
//
// The decision is that a parked card is HISTORY. The words stay exactly as
// they were, because that is what a transcript is for, and nothing on one can
// be pressed into a step it was never about.
describe("an upgrade that arrives mid-flow, with the old cards still in the thread", () => {
  /** Every control on these cards that writes to the checklist. */
  const WRITERS: Array<[string, string[]]> = [
    ["apps", [FIRST_RUN_COPY.apps.apps.connect, FIRST_RUN_COPY.apps.apps.dismiss]],
    ["brief", ["Set my brief for 8:00 am", FIRST_RUN_COPY.brief.brief.dismiss]],
    ["more-routines", [FIRST_RUN_COPY.routines["more-routines"].add, FIRST_RUN_COPY.routines["more-routines"].dismiss]],
    ["phone", [FIRST_RUN_COPY.phone.phone.dismiss]],
    ["phone-needs-tailscale", [FIRST_RUN_COPY.phone.phone.dismiss]],
  ];

  it("keeps every word and offers nothing that would settle a step", () => {
    for (const [variant, controls] of WRITERS) {
      const markup = render(PARKED, variant);
      expect(markup, `${variant} vanished instead of becoming history`).not.toBe("");
      for (const control of controls) {
        // Present but disabled is fine; a live button is not. The attribute,
        // not the word: every one of these carries `disabled:opacity-60` in
        // its class list, and a check that matched THAT would pass on a fully
        // live button and prove nothing.
        const live = new RegExp(`<button(?![^>]*\\sdisabled="")[^>]*>(?:<[^>]*>)*${control.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`);
        expect.soft(markup, `${variant} still offers "${control}"`).not.toMatch(live);
      }
    }
  });

  it("still says what it said at the time", () => {
    // The apps card's reasons, and the brief's own explanation, are the
    // record of what the person was told. Settling a card must not blank it.
    const apps = render(PARKED, "apps");
    for (const row of FIRST_RUN_COPY.apps.apps.rows) expect.soft(apps).toContain(row.why);
    expect(render(PARKED, "brief")).toContain(FIRST_RUN_COPY.brief.brief.body);
  });
});

describe("card nine: the phone", () => {
  it("never draws a QR code on a surface that cannot pair one", () => {
    // No desktop bridge in a test, which is exactly the shape of a machine
    // without Tailscale: words, and no dead button.
    // Checked on the card itself, undecided: FirstRunCard draws nothing until
    // the surface is known, so this guard only matters below it.
    surfaceAnswer = undefined;
    try {
      const markup = renderToStaticMarkup(createElement(FirstRunPhoneCard, { settled: true }));
      expect.soft(markup, "drew a QR").not.toContain("<svg");
      expect.soft(markup).toContain(FIRST_RUN_COPY.phone.phone.title);
    } finally {
      surfaceAnswer = true;
    }
  });
});

describe("the first run on a phone", () => {
  // Every /api/setup route is the computer's, so a phone that drew a step drew
  // a "Not now" that could not skip and a waiting line that never ended.
  const asPhoneApp = <T,>(fn: () => T): T => {
    const nav = globalThis.navigator;
    Object.defineProperty(globalThis, "navigator", { value: { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) MurageApp/1.0.0 (ios)" }, configurable: true });
    try {
      return fn();
    } finally {
      Object.defineProperty(globalThis, "navigator", { value: nav, configurable: true });
    }
  };

  it("says every open step finishes on the computer, with no controls", async () => {
    await machine({ steps: [{ id: "flux", done: false, status: "open" }] });
    for (const variant of SETUP_CARD_VARIANTS) {
      const markup = asPhoneApp(() => render(PARKED, variant));
      expect.soft(markup, variant).toContain(asHtml(FIRST_RUN_COPY.elsewhere));
      expect.soft(markup, variant).not.toContain("<button");
      expect.soft(markup, variant).not.toContain("<input");
    }
  });

  it("draws nothing for a step already done", async () => {
    await machine({});
    for (const variant of SETUP_CARD_VARIANTS) {
      expect.soft(asPhoneApp(() => render(PARKED, variant, { settled: true })), variant).toBe("");
    }
  });

  it("draws nothing until it knows it is on the computer", async () => {
    await machine({ steps: [{ id: "flux", done: false, status: "open" }] });
    surfaceAnswer = undefined;
    try {
      for (const variant of SETUP_CARD_VARIANTS) expect.soft(render(PARKED, variant), variant).toBe("");
    } finally {
      surfaceAnswer = true;
    }
  });

  it("says the same in a phone browser once it knows", async () => {
    await machine({ steps: [{ id: "flux", done: false, status: "open" }] });
    surfaceAnswer = false;
    try {
      expect(render(PARKED, SETUP_CARD_VARIANTS[0])).toContain(asHtml(FIRST_RUN_COPY.elsewhere));
    } finally {
      surfaceAnswer = true;
    }
  });

  it("leaves the computer's cards as they were", async () => {
    await machine({ steps: [{ id: "flux", done: false, status: "open" }] });
    for (const variant of SETUP_CARD_VARIANTS) {
      const markup = render(PARKED, variant);
      expect.soft(markup, variant).not.toBe("");
      expect.soft(markup, variant).not.toContain(asHtml(FIRST_RUN_COPY.elsewhere));
    }
  });
});

const chatOn = (instanceId: string, model: string) => ({ ...bot, modelSelection: { instanceId, model } });
const catalog = (instanceId: string, displayName: string, id: string, label: string) =>
  ({ instanceId, displayName, models: { options: [{ id, label }] } });

it("FIRSTENGINENAME-1029 names the chat selection after hiring, independent of discovery order", async () => {
  const agents = [{ id: "one", name: "Grok", installed: true }, { id: "two", name: "Claude Code", installed: true }];
  for (const chiefInstanceId of ["two", "one", "gone", undefined]) {
    await machine({ agents, chiefInstanceId, crewSize: 4, fluxReady: false, nothingToThinkWith: false, nothingCanAnswer: false, connectedJobApps: [] },
      agents.map(agent => catalog(agent.id, agent.name, "chosen", "Selected")));
    const markup = render("chat", "jobs", {}, chiefInstanceId ? chatOn(chiefInstanceId, "chosen") : bot);
    const selected = chiefInstanceId === "two" ? "Claude Code" : chiefInstanceId === "one" ? "Grok" : "";
    expect(markup.match(/This chat uses [^<]+/g) ?? []).toEqual(selected ? [`This chat uses ${selected} · Selected.`] : []);
    expect(markup).not.toContain(selected === "Grok" ? "Claude Code" : "Grok");
    expect(markup.includes("I am ready.")).toBe(!selected);
  }
});

it("FIRSTCARD names the selected model without the server or the engine default", async () => {
  const localModel = { model: "default", host: "llama.cpp" };
  await machine({ agents: [{ id: "pi", name: "Pi", installed: true, localModel }],
    chiefInstanceId: "pi", chiefLocalModel: { model: "qwen4", host: "llama.cpp" } },
    [catalog("pi", "Pi", "llamacpp::qwen4", "qwen4 · llama.cpp")]);
  const jobs = render("chat", "jobs", {}, chatOn("pi", "llamacpp::qwen4"));
  expect(jobs).toContain("This chat uses Pi · qwen4.");
  expect(jobs).not.toMatch(/default|llama\.cpp/);
  expect(render("detect", "found")).not.toContain("default on llama.cpp");
});

it("MODELTWICE lists a local model once per host and keeps the Chief's tag", async () => {
  const local = (id: string, host: string) => ({ id, name: id, installed: id !== "fuigo", localModel: { model: "qwen4", host } });
  const agents = [local("local", "llama.cpp"), local("fuigo", "llama.cpp"), local("other", "Ollama")];
  for (const order of [agents, [...agents].reverse()]) {
    await machine({ agents: order, chiefInstanceId: "fuigo", chiefLocalModel: agents[1].localModel });
    const markup = render("detect", "found");
    expect(markup.split("qwen4 on llama.cpp")).toHaveLength(2);
    expect(markup.split("qwen4 on Ollama")).toHaveLength(2);
    expect(markup.split("using this now")).toHaveLength(2);
    expect(markup.match(/<li[^>]*>.*?<\/li>/g)?.find(row => row.includes("using this now"))).toContain("qwen4 on llama.cpp");
  }
});

it("FIRSTCARD a saved Flux key does not name a different service for the Chief", async () => {
  await machine({ fluxReady: true, chiefInstanceId: "claude", chiefUsesFlux: false,
    agents: [{ id: "claude", name: "Claude Code", installed: true }] }, [catalog("claude", "Claude Code", "sonnet", "Sonnet")]);
  expect(render("chat", "jobs", {}, chatOn("claude", "sonnet"))).toContain("This chat uses Claude Code · Sonnet.");
});

// Use the same probe and setup readings as the picker and the setup route.
async function modelView(model: string, defaultModel = "small", connectionId?: string) {
  const { mergeLocalInject } = await import("../../server/drivers/local-inject");
  const { readWorkspace, setupAgentsReading } = await import("../../server/setup");
  const models = await mergeLocalInject({ default: `ollama::${defaultModel}`, options: [] }, { MURAGE_PROBE_LOCAL_INJECT: "1" }, async input => {
    const url = new URL(String(input));
    if (url.port !== "11434") throw new TypeError("refused");
    if (url.pathname === "/api/tags") return Response.json({ models: [{ name: "small" }, { name: "helper", remote_model: "large:cloud" }, { name: "unknown" }] });
    if (url.pathname === "/api/ps") return Response.json({ models: [{ name: "small" }] });
    return Response.json({ data: [] });
  });
  const instanceId = "fuigo";
  const instances = [
    { instanceId, displayName: "Fuigo", driverKind: "fuigoAgent", snapshot: { state: "available" }, models },
    { instanceId: "claude", displayName: "Claude Code", snapshot: { state: "available" }, models: { default: "remote" } },
  ];
  const bots = [{ id: "chief", threadId: "thread", modelSelection: { instanceId, model, connectionId } }];
  const workspace = { bots, instances, messagesFor: () => [], routesThroughFlux: () => false };
  return { ...readWorkspace(workspace, "chief"), agents: setupAgentsReading(instances), fluxReady: true,
    nothingToThinkWith: false, nothingCanAnswer: false, connectedJobApps: [] };
}

it.each(["helper", "unknown"])("FIRSTPLACE jobs and detection name %s without claiming it runs here", async model => {
  const id = `ollama::${model}`;
  await machine(await modelView(id), [catalog("fuigo", "Fuigo", id, `${model} · Ollama`)]);
  const jobs = render("chat", "jobs", {}, chatOn("fuigo", id));
  expect(jobs).toContain(`This chat uses Fuigo · ${model}.`);
  expect(jobs).not.toContain("Ollama");
  expect.soft(jobs).not.toContain("on this computer");
  const detection = render("detect", "found");
  expect(detection).toContain(`${model} on Ollama`);
  expect(detection).toContain("using this now");
  expect.soft(detection).not.toContain("Runs on this computer.");
});

it("FIRSTPLACE an installed alias gives no local opening, probe or offer", async () => {
  const view = await modelView("ollama::helper", "helper");
  await machine({ ...view, agents: [{ ...view.agents[0], installed: true }], fluxReady: false });
  expect.soft(render("detect", "found")).not.toContain("Found helper running on this computer");
  expect.soft(render("hello", "welcome")).not.toContain("Found helper running on this computer");
  expect.soft(render("flux", "key")).not.toContain(FIRST_RUN_COPY.flux.key.dismissLocal);
});

it.each([["remote", undefined], ["ollama::small", "second"]] as const)("FIRSTPLACE never tags a local default for %s via %s", async (model, connection) => {
  await machine(await modelView(model, "small", connection), [catalog("fuigo", "Fuigo", model, "Remote")]);
  const active = render("detect", "found").match(/<li[^>]*>.*?<\/li>/g)?.find(row => row.includes("using this now"));
  expect(active).toContain("Fuigo");
  expect(active).not.toContain("small on Ollama");
  const jobs = render("chat", "jobs", {}, { ...bot, modelSelection: { instanceId: "fuigo", model, connectionId: connection } });
  expect(jobs).toContain(connection ? "I am ready." : "This chat uses Fuigo · Remote.");
  expect(jobs).not.toContain("small");
});

it("FIRSTPLACE omits the fallback for a refused Chief with a saved key", async () => {
  const view = await modelView("ollama::helper");
  await machine({ ...view, agents: view.agents.slice(1), signedOutAgents: [view.agents[0]] });
  const jobs = render("chat", "jobs", {}, chatOn("fuigo", "ollama::helper"));
  expect(jobs).toContain(FIRST_RUN_COPY.chat.jobs.rows[0].title);
  expect(jobs).not.toMatch(/Running on|This chat uses|Connected\.|I am ready/);
});

const localChat = { ...bot, modelSelection: { instanceId: "fuigo", model: "ollama::small" } };

it("FIRSTCHAT incomplete chat or setup identity cannot prove a local turn", async () => {
  const view = await modelView(localChat.modelSelection.model);
  await machine(view);
  expect.soft(render("chat", "jobs")).not.toContain("on this computer");
  await machine({ ...view, chiefLocalModel: { model: "small", host: "Ollama", place: "here" } });
  expect.soft(render("chat", "jobs", {}, localChat)).not.toContain("on this computer");
});

it.each([
  { instanceId: "fuigo", model: "ollama::helper" },
  { instanceId: "fuigo", model: "ollama::unknown" },
  { instanceId: "fuigo", model: "lmstudio::small" },
  { instanceId: "fuigo", model: "ollama::small", connectionId: "second" },
  { instanceId: "claude", model: "ollama::small" },
])("FIRSTCHAT a pinned chat cannot inherit the Chief's location %j", async modelSelection => {
  const { viewedTaskBot } = await vi.importActual<typeof import("@/state/store")>("@/state/store");
  const chat = viewedTaskBot({ ...localChat, tasks: [{ threadId: bot.threadId, title: "Setup", createdAt: 1, modelSelection }] });
  await machine(await modelView(localChat.modelSelection.model), [catalog("fuigo", "Fuigo", "ollama::small", "small · Ollama")]);
  expect(render("chat", "jobs", {}, localChat)).toContain("This chat uses Fuigo · small.");
  const jobs = render("chat", "jobs", {}, chat);
  expect(jobs).toContain(FIRST_RUN_COPY.chat.jobs.rows[0].title);
  expect.soft(jobs).not.toContain("on this computer");
  const detection = render("detect", "found", {}, chat);
  expect.soft(detection).not.toContain("Runs on this computer.");
  expect.soft(detection).not.toContain("small on Ollama");
  expect(render("chat", "jobs", {}, localChat)).toContain("This chat uses Fuigo · small.");
});

it("FIRSTCHAT a remote pin gets no local opening, probe or offer", async () => {
  const view = await modelView(localChat.modelSelection.model);
  const chat = { ...bot, modelSelection: { instanceId: "fuigo", model: "ollama::helper" } };
  await machine({ ...view, agents: [{ ...view.agents[0], installed: true }], fluxReady: false });
  expect.soft(render("detect", "found", {}, chat)).not.toContain("Found small running on this computer");
  expect.soft(render("hello", "welcome", {}, chat)).not.toContain("Found small running on this computer");
  expect.soft(render("flux", "key", {}, chat)).not.toContain(FIRST_RUN_COPY.flux.key.dismissLocal);
  expect(render("hello", "welcome", {}, localChat)).toContain("Found small running on this computer");
  expect(render("flux", "key", {}, localChat)).toContain(FIRST_RUN_COPY.flux.key.dismissLocal);
});

it("FIRSTPLACE keeps the exact model's location in detection only", async () => {
  await machine(await modelView("ollama::small", "helper"), [catalog("fuigo", "Fuigo", "ollama::small", "small · Ollama")]);
  const jobs = render("chat", "jobs", {}, localChat);
  expect(jobs).toContain("This chat uses Fuigo · small.");
  expect(jobs).not.toMatch(/Ollama|this computer|\bhere\b/);
  expect(render("detect", "found", {}, localChat)).toContain("Runs on this computer.");
});

it("FIRSTPLACE the default and research result need their own evidence", async () => {
  const view = await modelView("ollama::helper", "helper");
  await machine({ ...view, chiefInstanceId: "claude", chiefLocalModel: undefined });
  const detection = render("detect", "found");
  expect(detection).toContain("helper on Ollama");
  expect.soft(detection).not.toContain("Runs on this computer.");
  const { FirstRunResearchResultView } = await import("./FirstRunJobsCard");
  const markup = renderToStaticMarkup(createElement(FirstRunResearchResultView, { onAgain: () => {} }));
  expect(markup).toContain("Take something else off my plate");
  expect.soft(markup).not.toContain("Running on the local model");
});

it("FIRSTPLACE distinguishes remote, unknown and confirmed defaults beside a different Chief", async () => {
  for (const [model, icon] of [["helper", "☁"], ["unknown", ""], ["small", "▢"]]) {
    const view = await modelView("remote", model);
    await machine({ ...view, chiefInstanceId: "claude" });
    const remote = { ...bot, modelSelection: { instanceId: "claude", model: "remote" } };
    expect(render("detect", "found", {}, remote)).not.toContain("Runs on this computer.");
    await machine({ ...view, ...qwenView, agents: [...view.agents, LOCAL_ENGINE] });
    const row = render("detect", "found", {}, qwenChat).match(/<li[^>]*>.*?<\/li>/g)?.find(line => line.includes(`${model} on Ollama`));
    expect(row).toBeDefined();
    expect(row?.match(/[▢☁]/)?.[0] ?? "").toBe(icon);
    expect(row?.includes("Runs on this computer.")).toBe(model === "small");
  }
});

it.each([
  ["claude", "sonnet", undefined, "This chat uses Claude Code · Sonnet."],
  ["fuigo", "ollama::helper", undefined, "This chat uses Fuigo · helper."],
  ["fuigo", "ollama::small", "second", "I am ready."],
  ["claude", "absent", undefined, "I am ready."],
] as const)("FIRSTJOBS names only the pinned chat %s %s %s", async (instanceId, model, connectionId, status) => {
  const { viewedTaskBot } = await vi.importActual<typeof import("@/state/store")>("@/state/store");
  const chat = viewedTaskBot({ ...localChat, tasks: [{ threadId: bot.threadId, title: "Setup", createdAt: 1,
    modelSelection: { instanceId, model, connectionId } }] });
  const view = await modelView(localChat.modelSelection.model);
  await machine(view, [
    { instanceId: "claude", displayName: "Claude Code", models: { options: [{ id: "sonnet", label: "Sonnet" }] } },
    { instanceId: "fuigo", displayName: "Fuigo", models: { options: ["small", "helper"].map(name =>
      ({ id: `ollama::${name}`, label: `${name} · Ollama`, localServer: "Ollama" })) } },
  ]);
  const jobs = render("chat", "jobs", {}, chat);
  expect(jobs).toContain(status);
  expect(jobs).not.toMatch(/Running on|Connected\.|this computer|\bhere\b|Ollama|small/);
});
