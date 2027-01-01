// Which recovery a failed turn offers. Local contention between this device's
// own threads must read as "wait, then retry", never as provider or account
// trouble. Real narrow/wide, light/dark and keyboard behaviour is proved in
// src/e2e/provider-error.human.spec.ts; this pins the markup contract in node.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeErrorCard } from "./RuntimeErrorCard";
import { setLocale } from "@/lib/i18n";
import { plainError } from "@/lib/plain-error";
import approved from "../locales/copy-lint/reviews/2026-12-11-q1026-sr11c-handoff-8b216076c5bc.json";
import { ENGINE_ERROR_CATEGORIES, LOCAL_RESOURCE_BUSY_MESSAGES, engineErrorCategory } from "../../shared/provider-error";
import { en } from "@/locales";
import { allLocalePacks } from "@/locales/testing";

const locales = await allLocalePacks();

const droidWindowsResolution = "Droid on Windows needs one of two things: turn on Developer Mode (Settings, System, For developers), or create a Factory API key and save it as a Windows user environment variable named FACTORY_API_KEY, then restart Murage. Droid then signs in with that key instead of your sign-in.";

it("offers Try again with just the picked model line", () => {
  const message = "Fuigo stopped because it could not use flux-pinned-gpt-5.";
  const html = render({ message, botName: "Fixture", onRetry: () => {} });
  expect(html).toContain(">Try again</button>");
  expect(html.split("<button")[0]).toContain(message);
  expect(html).not.toContain("<details");
  expect(render({ message })).not.toContain("<button");
});

it("Droid W5: a renamed Droid gets its Windows instructions by driver kind", () => {
  const [visible] = render({ message: "Missing symlink privilege", localFailure: "engine-symlink-required", localFailureEngine: "Renamed", localFailureEngineKind: "droidAgent" }).split("<details");
  expect(visible).toContain(droidWindowsResolution);
});

it.each([["grokAgent", "Droid"], [undefined, "Droid"]])("Droid W5: %s keeps the generic instructions", (kind, name) => {
  const [visible] = render({ message: "Missing symlink privilege", localFailure: "engine-symlink-required", localFailureEngine: name, localFailureEngineKind: kind }).split("<details");
  expect(visible).toContain((en as Record<string, string>)["runtimeError.local.engine-symlink-required.resolution"]!.replace("{engine}", name!));
});


afterEach(() => { setLocale("en"); vi.unstubAllGlobals(); });

const render = (props: { message: string; details?: string; errorKind?: string; localFailure?: string; localFailureEngine?: string; localFailureEngineKind?: string; setup?: string; botName?: string; onRetry?: () => void }) =>
  renderToStaticMarkup(createElement(RuntimeErrorCard, { ...props, onOpenProviderSettings: () => {} }));

/** Catalog copy as it appears in the rendered markup: React escapes the same
 * five characters in a text node, and product copy is written with ordinary
 * apostrophes ("the engine's own logs"). */
const rendered = (copy: string) =>
  copy.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");

it.each([
  ["de", "The engine did not confirm it stopped, so this chat stays busy until it does. You can continue in a new chat. If anything else has to wait for this chat, restart Murage.", "Die Engine hat ihren Stopp noch nicht bestätigt. Dieser Chat bleibt bis dahin belegt. Du kannst in einem neuen Chat weitermachen. Wenn etwas anderes auf diesen Chat warten muss, starte Murage neu."],
  ["de", "Codex has not finished closing, so this chat stays busy until it does. You can continue in a new chat. If anything else has to wait for this chat, restart Murage.", "Codex wird noch geschlossen. Dieser Chat bleibt bis dahin belegt. Du kannst in einem neuen Chat weitermachen. Wenn etwas anderes auf diesen Chat warten muss, starte Murage neu."],
  ["de", "The engine has not finished closing in this chat, so this message was not sent. Try again in a moment, or continue in a new chat. If anything else has to wait for this chat, restart Murage.", "Die Engine wird in diesem Chat noch geschlossen. Die Nachricht wurde nicht gesendet. Versuch es gleich noch einmal oder mach in einem neuen Chat weiter. Wenn etwas anderes auf diesen Chat warten muss, starte Murage neu."],
  ["de", "CLAUDE_SESSION_NOT_STOPPED", "Claude wird in diesem Chat noch geschlossen. Die Nachricht wurde nicht gesendet. Versuch es gleich noch einmal oder mach in einem neuen Chat weiter. Wenn etwas anderes auf diesen Chat warten muss, starte Murage neu."],
  ["pt-br", "The engine has not finished closing in this chat, so this message was not sent. Try again in a moment, or continue in a new chat. If anything else has to wait for this chat, restart Murage.", "O mecanismo ainda não terminou de encerrar nesta conversa. A mensagem não foi enviada. Tente de novo em instantes ou continue em uma nova conversa. Se algo mais depender desta conversa, reinicie o Murage."],
])("SR11c localizes the visible failure card in %s for %s", async (locale, message, sentence) => {
  await setLocale(locale);
  try {
    const [visible] = render({ message, botName: "Atlas", onRetry: () => {} }).split("<details");
    expect(visible).toContain(rendered(sentence));
  } finally {
    await setLocale("en");
  }
});

const approvedCopy: Record<string, { text: string }> = approved.strings;
it.each(["en", "de", "es", "fr", "hi", "ja", "pt-br", "zh"])("shows the unavailable selection in %s", async locale => {
  await setLocale(locale);
  const [visible] = render({ message: "team::model: unavailable", errorKind: "model_unavailable" }).split("<details");
  const line = locale === "en" ? "{model}: unavailable" : (locales[locale] as Record<string, string>)["imageSettings.modelUnavailable"]!;
  expect(visible).toContain(rendered(line.replace("{model}", "team::model")));
  const [withReason] = render({ message: "team::model: unavailable\nModel mismatch", errorKind: "model_unavailable" }).split("<details");
  expect(withReason).toContain(rendered(line.replace("{model}", "team::model")));
  expect(withReason).not.toContain("Model mismatch");
});

it.each(["en", "de", "es", "fr", "hi", "ja", "pt-br", "zh"])("SR11c uses the approved recovery copy in %s", async locale => {
  await setLocale(locale);
  try {
    const copy = (key: string) => approvedCopy[`${locale}:engineClose.${key}`]!.text;
    const english = (key: string) => approvedCopy[`en:engineClose.${key}`]!.text;
    const visible = (message: string) => render({ message, onRetry: () => {} }).split("<details")[0];
    expect([
      visible(english("stopUnconfirmed")),
      visible(english("named").replace("{engine}", "Codex")),
      visible(english("sendRefused").replace("{engine}", "The engine")),
      plainError(english("restoreBlocked")).line,
    ]).toEqual([
      expect.stringContaining(rendered(copy("stopUnconfirmed"))),
      expect.stringContaining(rendered(copy("named").replace("{engine}", "Codex"))),
      expect.stringContaining(rendered(copy("sendRefused").replace("{engine}", copy("engine")))),
      copy("restoreBlocked"),
    ]);
  } finally {
    await setLocale("en");
  }
});

describe("runtime error recovery", () => {
  it("an internal code reads as a plain sentence with Retry, and the code stays under Technical details only", () => {
    const markup = renderToStaticMarkup(createElement(RuntimeErrorCard, { message: "CLAUDE_SESSION_RESET_TIMEOUT", botName: "Sable", onRetry: () => {}, onOpenProviderSettings: () => {} }));
    expect(markup).toContain(rendered("Sable's engine was starting a fresh conversation and needed a moment longer. Select Retry to send your message again."));
    expect(markup).toContain("Retry");
    const [visible, details] = markup.split("<details");
    expect(visible).not.toContain("CLAUDE_SESSION_RESET_TIMEOUT");
    expect(visible).not.toContain("pick another model");
    expect(details).toContain("CLAUDE_SESSION_RESET_TIMEOUT");
    // with no bot name, and with developer text after the code
    const unnamed = render({ message: "MEMORY_SESSION_RESET_UNAVAILABLE: this engine must end its retained session before authorized replay", onRetry: () => {} }).split("<details")[0]!;
    // a setting must change first: the copy says where, and never advises Retry
    expect(unnamed).toContain(rendered("The bot's current engine can't start a fresh conversation, which this message needs. Choose a different engine for the bot in Models & engines, or start a new conversation with the bot."));
    expect(unnamed).not.toContain("Select Retry");
    expect(unnamed).not.toContain("starting a fresh conversation and needed a moment longer");
    expect(unnamed).not.toContain("MEMORY_SESSION_RESET_UNAVAILABLE");
    expect(unnamed).not.toContain("authorized replay");
  });

  it("explains provider safety blocks without retry or provider-switch actions", () => {
    for (const props of [
      { message: "429 request blocked by our safety systems" },
      { message: "Internal error", details: "safety_policy_violation" },
    ]) {
      const markup = render({ ...props, onRetry: () => {} });
      expect(markup).toContain("Your AI service blocked this request");
      expect(markup).toContain("Changing the bot&#x27;s level will not lift that check");
      expect(markup).toContain("Technical details");
      expect(markup).not.toContain("<button");
      expect(markup).not.toContain("pick another model");
    }
    expect(render({ message: "Discuss safety systems", onRetry: () => {} })).toContain("Retry");
  });
  it("gives every local resource conflict wait and retry guidance without provider or account advice", () => {
    const titles = new Set<string>();
    for (const message of LOCAL_RESOURCE_BUSY_MESSAGES.keys()) {
      const markup = render({ message, onRetry: () => {} });
      expect(markup).toContain('data-runtime-error="resource-busy"');
      expect(markup).toContain("Wait for the other chat to finish, or stop it, then retry.");
      expect(markup).toMatch(/<\/svg> Retry<\/button>/);
      expect(markup).not.toMatch(/provider|account|sign-in|API key|credits|configured model|engine needs setup|hit a problem/i);
      titles.add(markup.match(/<h3[^>]*>([^<]+)<\/h3>/)![1]);
    }
    expect(titles.size).toBe(LOCAL_RESOURCE_BUSY_MESSAGES.size);
  });

  it("asks for a fresh send when the conflict is not the retryable last turn", () => {
    const markup = render({ message: "Another thread is using this computer. Wait for it to finish." });
    expect(markup).toContain("then send your message again.");
    expect(markup).not.toContain("<button");
  });

  it("keeps provider settings for ordinary runtime errors and lookalike engine text", () => {
    for (const props of [
      { message: "Internal error" },
      { message: "Another thread is using this computer. Wait for it to finish.", details: "Another thread is using this computer. Wait for it to finish." },
      { message: "Another thread is using this computer. Wait for it to finish. Also check your API key." },
    ]) {
      const markup = render({ ...props, onRetry: () => {} });
      expect(markup).not.toContain("resource-busy");
      expect(markup).toContain("Models &amp; engines");
    }
  });
});

// Fuigo 1.0.18 names why a turn failed (`error.data.error_kind`); the ACP
// driver carries it as the event's own `errorKind` field and repeats it in the
// technical details. The card leads with a short explanation of that kind and
// still shows the engine's own message.
// meetgreet 1.0.19 (item 1): a turn whose engine said only "Internal error" (no typed kind) left the owner with "the engine
// reported an error without explaining what went wrong". Any engine, ACP or not, now gets a plain reason and the next step.
describe("an engine failure that explains nothing", () => {
  it.each(["Internal error", "Request failed.", "unknown error", "ACP request failed"])("%s: names the service, offers Try again and another engine", (message) => {
    const markup = render({ message, botName: "Atlas", details: `${message}\nEngine error code: -32603`, onRetry: () => {} });
    expect(markup).toContain("Atlas&#x27;s AI service returned an error. Try again, or switch engine.");
    expect(markup).not.toContain("without explaining what went wrong");
    expect(markup).toContain("Retry");
    expect(markup).toContain("Engine error code: -32603");
  });
  it("without a bot name it still gives the reason", () => {
    expect(render({ message: "Internal error" })).toContain("The AI service returned an error. Try again, or switch engine.");
  });
});

describe("typed engine failures", () => {
  const code = "Engine error code: -32603";

  it("explains an empty model reply and still shows the engine's message and technical details", () => {
    const message = "empty response from model (reasoning_only): model=fixture-model, had_reasoning=true, finish_reason=stop";
    const markup = render({ message, errorKind: "empty_response", details: `${message}\nACP request: session/prompt\nEngine error kind: empty_response\n${code}`, onRetry: () => {} });
    expect(markup).toContain("The model returned an empty reply");
    expect(markup).toContain(message);
    expect(markup).toContain("ACP request: session/prompt");
    expect(markup).toContain(code);
    expect(markup).not.toContain("without explaining what went wrong");
  });

  it.each([
    ["idle_timeout", "The model stopped responding"],
    ["cancelled", "The request was cancelled"],
    ["session_unavailable", "The engine session stopped responding"],
    ["rate_limited", "limiting requests"],
    ["rate_limit", "limiting requests"],
    ["auth", "did not accept the sign-in"],
    ["http", "could not reach your AI service"],
    ["api", "turned down the request"],
    ["max_tokens_truncation", "output limit"],
    ["doom_loop", "repeating the same steps"],
    ["doom_loop_detected", "repeating the same steps"],
    ["serialization", "could not read the reply from your AI service"],
  ])("explains %s even when the engine's message is generic", (kind, explanation) => {
    const markup = render({ message: "Internal error", errorKind: kind, details: `Internal error\nEngine error kind: ${kind}\n${code}` });
    expect(markup).toContain(explanation);
    expect(markup).not.toContain("without explaining what went wrong");
  });

  // The canonical spelling of every kind is the token Fuigo actually puts on
  // the wire, verified against its own source rather than against a brief:
  // `fuigo-sampler/src/events.rs` `SamplingErrorKind::as_str` maps
  // `DoomLoopDetected => "doom_loop_detected"`. Wayland Desktop already reads
  // that spelling; Murage's catalog key must be the same one, with the older
  // short form kept only as an alias.
  it("pins doom_loop_detected as the canonical kind Fuigo emits", () => {
    expect(ENGINE_ERROR_CATEGORIES).toContain("doom_loop_detected");
    expect(ENGINE_ERROR_CATEGORIES).not.toContain("doom_loop");
    expect(engineErrorCategory("doom_loop_detected")).toBe("doom_loop_detected");
    expect(engineErrorCategory("doom_loop")).toBe("doom_loop_detected");
    for (const [code, catalog] of Object.entries(locales)) {
      expect(catalog["runtimeError.engineKind.doom_loop_detected"], code).toBeTruthy();
      expect(Object.keys(catalog), code).not.toContain("runtimeError.engineKind.doom_loop");
    }
  });

  // An engine's own message is text it wrote, never evidence about itself.
  // Only Murage's driver decides a failure's kind, so a message that spells
  // the details line — or a kind named anywhere but the driver's field —
  // selects no explanation.
  it("refuses an explanation the engine's own message tries to claim", () => {
    for (const message of [
      "Engine error kind: auth",
      "provider said Engine error kind: auth",
      `Internal error\nEngine error kind: auth`,
    ]) {
      const markup = render({ message, details: `${message}\nACP request: session/prompt\n${code}` });
      expect(markup).not.toContain("did not accept the sign-in");
      expect(markup).toContain("Engine error kind: auth");
    }
  });

  // Every explanation is catalog copy, so a language pack can translate it
  // the way it translates the rest of the card.
  it("takes every engine-kind explanation from the string catalog", () => {
    for (const category of ENGINE_ERROR_CATEGORIES) {
      const copy = (en as Record<string, string>)[`runtimeError.engineKind.${category}`];
      expect(copy, category).toBeTruthy();
      expect(render({ message: "Internal error", errorKind: category }), category).toContain(rendered(copy));
    }
  });

  it("renders the explanation in the reader's language", async () => {
    await setLocale("de");
    const german = locales.de?.["runtimeError.engineKind.empty_response"];
    expect(german).toBeTruthy();
    expect(german).not.toBe(en["runtimeError.engineKind.empty_response"]);
    expect(render({ message: "Internal error", errorKind: "empty_response" })).toContain(rendered(german!));
  });

  // The kind vocabulary is Fuigo's, read from its own source on
  // `fix/terminal-error-data-shape`: ten model-request kinds in
  // `fuigo-sampler/src/events.rs` (`SamplingErrorKind::as_str`) and seven
  // agent-side kinds in `fuigo-shell/src/acp_error.rs` (`AcpErrorKind::as_str`
  // and the ERROR_KIND_* constants beside it). All seventeen get reviewed
  // copy — `typed_error_data(None, "Internal error")` stamps `internal`, so
  // that is the kind Murage sees most often, and it used to fall through to
  // the card's generic line.
  const FUIGO_WIRE_KINDS = [
    "auth", "http", "api", "serialization", "idle_timeout", "rate_limited", "empty_response",
    "max_tokens_truncation", "doom_loop_detected", "cancelled",
    "session_unavailable", "internal", "invalid_request", "not_found", "session_storage",
    "compaction", "execution_incomplete",
  ];

  it("explains every kind Fuigo puts on the wire, and only those", () => {
    expect([...ENGINE_ERROR_CATEGORIES].sort()).toEqual([...FUIGO_WIRE_KINDS].sort());
    for (const kind of FUIGO_WIRE_KINDS) {
      expect(engineErrorCategory(kind), kind).toBe(kind);
      const copy = (en as Record<string, string>)[`runtimeError.engineKind.${kind}`];
      expect(copy, kind).toBeTruthy();
      const markup = render({ message: "Internal error", errorKind: kind, details: `Internal error\nEngine error kind: ${kind}\n${code}` });
      expect(markup, kind).toContain(rendered(copy));
      expect(markup, kind).not.toContain("without explaining what went wrong");
    }
  });

  // Copy describes what a kind MEANS; it never invents a reason Fuigo did not
  // report. `invalid_request` is stamped on -32600, -32601 and -32602 alike
  // (`fuigo-shell/src/acp_error.rs` invalid_request / method_not_found /
  // invalid_params), so a malformed parameter, an unknown method and a
  // malformed envelope all arrive under it — version skew is one possible
  // cause among several, not the explanation. `internal` is the catch-all
  // `typed_error_data(None, fallback)` stamps when nothing more specific is
  // known (acp_error.rs ~112-116), so it cannot claim the failure originated
  // in the engine at all.
  it("explains invalid_request and internal without asserting a cause Fuigo never reported", () => {
    const catalog = en as Record<string, string>;
    expect(catalog["runtimeError.engineKind.invalid_request"])
      .not.toMatch(/version|out of date|upgrade|disagree|update the engine/i);
    expect(catalog["runtimeError.engineKind.internal"])
      .not.toMatch(/of its own|inside the engine|the engine hit|the engine failed/i);
  });

  // …and it must not assert the opposite either. `internal` is the kind
  // Murage sees MOST often, and `typed_error_data(None, fallback)` stamps it
  // precisely WITH a fallback message — which the card renders on the very
  // next line. So "the engine did not report a reason" is disproved by the
  // card's own second paragraph in the normal case, not in an edge one. The
  // copy describes the CATEGORY and says nothing about whether a reason came
  // with it, so it reads correctly both ways.
  it("explains internal without contradicting the engine message rendered below it", () => {
    const copy = (en as Record<string, string>)["runtimeError.engineKind.internal"];
    // GOLDEN TEXT, not a vocabulary check. A regex over "no reason / reported
    // nothing / did not report" is the same heuristic class we abandoned
    // elsewhere for the same reason: "The engine gave no explanation for this
    // failure." passes it, passes the render assertions below, and reproduces
    // exactly the contradiction this test exists to remove.
    expect(copy, "GOLDEN TEXT: before updating this pin, render the card WITH an engine message — `typed_error_data(None, fallback)` stamps `internal` WITH one, so that is the normal case — and read the explanation and the message together. The explanation must stay true when a reason is printed directly below it.")
      .toBe("The engine did not give this error a more specific type. Try again, and check the engine's own record of errors if it keeps happening.");
    const message = "upstream connection reset by peer after 3 attempts";
    const markup = render({ message, errorKind: "internal", details: `${message}\nEngine error kind: internal\n${code}` });
    expect(markup).toContain(rendered(copy));
    expect(markup).toContain(message);
    expect(markup).not.toContain("without explaining what went wrong");
  });

  // The catalog's own convention, which `rendered()` above depends on: product
  // copy uses the ASCII apostrophe React escapes to `&#x27;`, never U+2019.
  it("writes every engine-kind explanation with ASCII apostrophes", () => {
    for (const category of ENGINE_ERROR_CATEGORIES) {
      expect((en as Record<string, string>)[`runtimeError.engineKind.${category}`], category)
        .not.toMatch(/[‘’]/);
    }
  });

  it.each([
    ["an unknown kind", "some_future_kind"],
    ["an uppercased kind", "INTERNAL"],
    ["a kind with trailing space", "internal "],
    ["an oversized token", `internal_${"x".repeat(80)}`],
  ])("keeps the generic explanation for %s", (_shape, errorKind) => {
    const markup = render({ message: "Internal error", errorKind, details: `Internal error\nEngine error kind: ${errorKind}\n${code}` });
    // meetgreet 1.0.19: the generic line is now a plain reason with the next step (it was "without explaining what went
    // wrong"); an unrecognised kind still gets that generic line, never a typed explanation.
    expect(markup).toContain("The AI service returned an error. Try again, or switch engine.");
    expect(markup).not.toContain("did not accept the sign-in");
  });
});

// A turn this device could not set up — the built-in browser, the bot's
// computer, its working folder — is not a provider failure. The card that
// said "choose another configured model in Provider settings" for a browser
// version check that timed out sent the person to the one place that could
// not help.
describe("local setup failures", () => {
  const providerAdvice = /Models &amp; engines|pick another model|Provider settings|configured model|choose another/;

  it.each([
    ["browser", "agent-browser command timed out", "The built-in browser could not start"],
    ["computer", "CUA Driver is not ready for this computer: check permissions and restart Murage", "This bot&#x27;s computer was not ready"],
    ["working-folder", "Project folder lease refused: conflict", "This bot&#x27;s working folder could not be used"],
  ])("gives a %s failure its own card, with Retry and no provider advice", (localFailure, message, title) => {
    const markup = render({ message, localFailure, onRetry: () => {} });
    expect(markup).toContain('data-runtime-error="local-setup"');
    expect(markup).toContain(`data-local-failure="${localFailure}"`);
    expect(markup).toContain(title);
    expect(markup).toContain(rendered(message));
    expect(markup).toContain("It is not your AI service, so another model will not fix it.");
    expect(markup).toMatch(/<\/svg> Retry<\/button>/);
    expect(markup).not.toMatch(providerAdvice);
    expect(markup).not.toContain("This request hit a problem");
  });

  // Windows: Claude's private folders need Murage's native helper. A missing or quarantined helper is this device's setup,
  // worded from its code (runtimeError.local.windows-helper.*); the raw code stays under Technical details only.
  it.each(["windows_browser_helper_missing", "windows_browser_private_storage_unavailable"])("gives a Windows helper failure (%s) the windows-helper card, never Provider settings", (code) => {
    const message = `Claude needs Murage's Windows helper (murage-browser-host.exe) to start (${code}).`;
    const markup = render({ message, localFailure: "windows-helper", onRetry: () => {} });
    expect(markup).toContain('data-runtime-error="local-setup"');
    expect(markup).toContain('data-local-failure="windows-helper"');
    const [visible, details] = markup.split("<details");
    expect(visible).toContain(rendered(en["runtimeError.local.windows-helper.title"]!));
    expect(visible).toContain(rendered(en["runtimeError.local.windows-helper.message"]!));
    expect(visible).toContain(rendered(en["runtimeError.local.windows-helper.resolution"]!));
    expect(en["runtimeError.local.windows-helper.message"]).toBe("Claude needs Murage's Windows helper (murage-browser-host.exe) to start. If your antivirus moved it to quarantine, restore it, or reinstall Murage. Then send your message again. Fuigo and Codex keep working.");
    expect(visible).not.toContain(code);
    expect(details).toContain(code);
    expect(markup).not.toMatch(providerAdvice);
    expect(markup).not.toContain("This request hit a problem");
  });

  // Turns saved by earlier builds, when a browser check failed the whole
  // turn, carry no tag. Their Murage-authored copy still gets the honest card.
  it.each([
    "agent-browser command timed out",
    "agent-browser command failed (1)",
    "agent-browser 0.36.0 is required",
    "No verified pinned agent-browser or executable on PATH; install the optional browser engine",
  ])("recognises the saved browser failure %j without a tag", (message) => {
    const markup = render({ message, onRetry: () => {} });
    expect(markup).toContain('data-local-failure="browser"');
    expect(markup).not.toMatch(providerAdvice);
  });

  it("never lets engine text or an unknown tag claim a local failure", () => {
    for (const props of [
      // Engine output always carries details; its message cannot choose the card.
      { message: "agent-browser command timed out", details: "agent-browser command timed out\nACP request: session/prompt" },
      { message: "provider said agent-browser command timed out" },
      { message: "CUA Driver is not ready for this computer: check permissions and restart Murage" },
      { message: "Internal error", localFailure: "provider" },
      { message: "Internal error", localFailure: "Browser" },
    ]) {
      const markup = render({ ...props, onRetry: () => {} });
      expect(markup, JSON.stringify(props)).not.toContain("local-setup");
      expect(markup, JSON.stringify(props)).toContain("Models &amp; engines");
    }
  });

  it("keeps a setup card for an engine that needs setup, whatever the tag", () => {
    const markup = render({ message: "agent-browser command timed out", localFailure: "browser", setup: "install" });
    expect(markup).toContain("This engine needs setup");
    expect(markup).not.toContain("local-setup");
  });
});

describe("M3: provider payment wording in the store apps", () => {
  const message = "The model provider needs payment or account access before it will answer. The provider says: Top up at the billing page.";
  it("shows the provider's sentence on the desktop", () => {
    expect(render({ message })).toContain("Top up at the billing page.");
  });
  it("drops it inside the store apps", () => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (iPhone) MurageApp/1.0.4 (ios)" });
    const markup = render({ message });
    expect(markup).toContain("needs payment or account access");
    expect(markup).not.toContain("Top up at the billing page.");
  });
});

it("T14 all three skill failure codes render the locale title, message and resolution",()=>{
  for(const code of ["skill-link-foreign","skill-link-staging","pinned-procedures"]){
    const markup=render({message:"diagnostic",localFailure:code});
    for(const part of ["title","message","resolution"]){const key=`runtimeError.local.${code}.${part}`;expect((en as Record<string,string>)[key]).toBeTruthy();expect(markup).toContain(rendered((en as Record<string,string>)[key]!));for(const pack of Object.values(locales))expect((pack as Record<string,string>)[key]).toBeTruthy();}
  }
});

it("DAYFIX5 the local timeout names the engine in the app language", async () => {
  await setLocale("de");
  const [visible] = render({ message: "Ollama did not answer in time. Try again in a moment." }).split("<details");
  expect(visible).toContain("Ollama hat nicht rechtzeitig geantwortet.");
});
