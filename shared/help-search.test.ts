import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { capabilityFacts } from "./capability-facts.ts";
import { HELP_INDEX } from "./help-index.ts";
import { searchHelp, searchHelpForBot, helpResultForBot, helpTopics, tokenize, stem, type HelpEntry } from "./help-search.ts";

const pairingQuestion = "pair phone Murage six digit code";

function botHelp(question: string, id: string): string {
  const result = searchHelpForBot(question).find((entry) => entry.id === id);
  return result ? helpResultForBot(result).text ?? "" : "";
}

it("points the saved Flux picture model notice to Image generation", () => {
  const advice = botHelp("FLUX.2 fast pictures", "features/bot-tools#files-images-and-voice");
  expect(advice).toContain("It costs more per picture.");
  expect(advice).toContain("Settings → Search, images and dictation → Image generation");
});

it.each([
  ["Notify me where Murage reaches you", "features/voice-and-memory#where-murage-reaches-you", "General"],
  ["Notification sounds", "features/voice-and-memory#notification-sounds", "General"],
  ["Turn the quick panel on or off", "features/whats-new-and-tray#turn-the-quick-panel-on-or-off", "General"],
  ["Flux Router and connected apps", "connected-apps#flux-router-and-connected-apps", "Connected apps"],
])("shows the Settings page for %s", (query, id, page) => {
  const match = searchHelp(query, { limit: 5 }).find(entry => entry.id === id);
  expect(match?.where).toBe(`Settings → ${page}`);
});

describe("pairing code copy", () => {
  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), "help-pairing-"));
    vi.stubEnv("MURAGE_COMPANION_DIR", dir);
    try {
      const { DeviceRegistry } = await import("../companion/src/devices.ts");
      vi.useFakeTimers({ toFake: ["Date"] });
      expect(new DeviceRegistry().openPairing().expiresAt - Date.now()).toBe(10 * 60_000);
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
      rmdirSync(dir);
    }
  });

  it.each([
    ["the shipped help article", () => botHelp(pairingQuestion, "devices/phone-app#pair-a-phone")],
    ["the shipped capability answer", () => botHelp(pairingQuestion, "cap:settings.phone-app")],
    ["the capability facts for a turn without help tools", () => capabilityFacts(pairingQuestion)
      .split("\n").find((line) => line.startsWith("- Set up Murage on your phone:")) ?? ""],
    ["the phone app docs", () => readFileSync(new URL("../apps/docs/content/docs/devices/phone-app.mdx", import.meta.url), "utf8")
      .split(/^## /m).find((section) => section.startsWith("Pair a phone\n")) ?? ""],
    ["the Companion README", () => readFileSync(new URL("../companion/README.md", import.meta.url), "utf8")
      .split("\n").find((line) => line.includes("**Pairing**")) ?? ""],
  ] as const)("%s gives the one-use, ten-minute lifetime", (_label, copy) => {
    const text = copy();
    expect(text).toContain("works once and lasts ten minutes");
    expect(text).not.toMatch(/two minutes/i);
  });
});

const CORPUS: readonly HelpEntry[] = [
  {
    id: "features/automation#routines", title: "Routines and webhooks",
    description: "Run work on a schedule.", heading: "Routines",
    breadcrumb: "Murage docs → Features → Routines and webhooks",
    where: "Murage docs → Features → Routines and webhooks",
    url: "https://murage.ai/docs/features/automation#routines",
    text: "A routine runs a bot on a schedule you choose. Paused routines never fire.",
  },
  {
    id: "security/permissions#approval-cards", title: "Permissions and secrets",
    description: "How approvals are handled.", heading: "Approval cards",
    breadcrumb: "Murage docs → Security → Permissions and secrets",
    where: "Settings → Permissions",
    url: "https://murage.ai/docs/security/permissions-and-secrets#approval-cards",
    text: "Murage shows a permission request inline and records the outcome. Do not paste API keys into chat.",
  },
  {
    // The decoy: it owns the rare word "webhook" and nothing else, the way
    // "Call mode" owns "call" in the real docs. A section matching one rare
    // word loudly must not beat one matching the whole question.
    id: "decoy#webhook", title: "Webhook notes",
    description: "", heading: "Webhook",
    breadcrumb: "Murage docs → Decoy",
    where: "Murage docs → Decoy",
    url: "https://murage.ai/docs/decoy#webhook",
    text: "Webhook webhook webhook.",
  },
  {
    id: "features/voice#memory", title: "Voice and memory",
    description: "Inspect what agents remember.", heading: "Memory",
    breadcrumb: "Murage docs → Features → Voice and memory",
    where: "Murage docs → Features → Voice and memory",
    url: "https://murage.ai/docs/features/voice-and-memory#memory",
    text: "Each bot can keep plain-text memory you can inspect, correct, or delete.",
  },
];

describe("help search", () => {
  it("finds the section that answers the question", () => {
    expect(searchHelp("how do I schedule a recurring job", { corpus: CORPUS })[0].id).toBe("features/automation#routines");
    expect(searchHelp("can you remember what I told you", { corpus: CORPUS })[0].id).toBe("features/voice#memory");
    expect(searchHelp("do I have to approve things", { corpus: CORPUS })[0].id).toBe("security/permissions#approval-cards");
  });

  it("prefers the section that covers more of the question over one loud rare word", () => {
    const results = searchHelp("webhook that runs a routine on a schedule", { corpus: CORPUS });
    expect(results[0].id).toBe("features/automation#routines");
  });

  it("folds the endings product prose varies", () => {
    expect(stem("approve")).toBe(stem("approval"));
    expect(stem("approvals")).toBe(stem("approval"));
    expect(stem("routine")).toBe(stem("routines"));
    expect(stem("connection")).toBe(stem("connect"));
    // and does not fold words that merely start alike
    expect(stem("costume")).not.toBe(stem("cost"));
  });

  it("returns nothing for a question the docs do not touch", () => {
    expect(searchHelp("what is the capital of Peru", { corpus: CORPUS })).toEqual([]);
    expect(searchHelp("", { corpus: CORPUS })).toEqual([]);
    expect(searchHelp("the a of", { corpus: CORPUS })).toEqual([]);
  });

  it("honours the limit and clamps it to a sane range", () => {
    expect(searchHelp("murage", { corpus: CORPUS, limit: 1 }).length).toBeLessThanOrEqual(1);
    expect(searchHelp("routine memory permission", { corpus: CORPUS, limit: 99 }).length).toBeLessThanOrEqual(5);
  });

  it("is deterministic — the same question gives the same answer", () => {
    const once = searchHelp("schedule a routine", { corpus: CORPUS });
    const twice = searchHelp("schedule a routine", { corpus: CORPUS });
    expect(once).toEqual(twice);
  });

  it("lists every documented topic once when there is no question", () => {
    const topics = helpTopics(CORPUS);
    expect(topics).toHaveLength(4);
    expect(new Set(topics).size).toBe(4);
    expect(topics[0]).toContain("Routines and webhooks");
  });

  it("tokenize drops noise but keeps product words", () => {
    expect(tokenize("How do I use Murage?")).toEqual(["use"]);
    expect(tokenize("connect a model provider")).toEqual(["connect", "model", "provider"]);
  });
});

describe("the shipped index", () => {
  it("covers the whole documentation set", () => {
    expect(HELP_INDEX.length).toBeGreaterThan(80);
    expect(new Set(HELP_INDEX.map((entry) => entry.title)).size).toBeGreaterThan(25);
  });

  it("never carries a path the user cannot act on", () => {
    // A path in the user's own home ("~/.murage/config.json") is documented
    // and actionable, so it is allowed. A path inside this repository, a
    // machine-specific absolute path, or a source filename is not: the person
    // reading a help answer has the app, not the checkout.
    for (const entry of HELP_INDEX) {
      for (const field of [entry.where, entry.url, entry.text, entry.title]) {
        expect(field, entry.id).not.toMatch(/\/Users\/|\/Volumes\/|\/home\/[a-z]|[A-Z]:\\\\|apps\/docs\/|\bserver\/|\.mdx\b|node_modules/);
      }
      expect(entry.url.startsWith("https://"), entry.id).toBe(true);
    }
  });

  it("keeps every quote short enough to paste into a chat reply", () => {
    for (const entry of HELP_INDEX) expect(entry.text.length, entry.id).toBeLessThanOrEqual(701);
  });

  it("holds no unrendered MDX", () => {
    for (const entry of HELP_INDEX) {
      expect(entry.text, entry.id).not.toMatch(/<[A-Za-z][^>]*>|^import |```/m);
    }
  });

  it("answers the real questions people ask about Murage", () => {
    const expectations: Array<[string, RegExp]> = [
      ["how do I add a bot", /bot|agent/i],
      ["what engines can I use", /engine|provider/i],
      ["where do connected apps live", /connected app|composio/i],
      ["how does memory work", /memory|remember/i],
      ["is my data sent anywhere", /local|data|security/i],
      ["how do routines run on a schedule", /routine|schedule/i],
    ];
    for (const [question, shape] of expectations) {
      const results = searchHelp(question);
      expect(results.length, question).toBeGreaterThan(0);
      expect(results.map((result) => `${result.title} ${result.heading ?? ""} ${result.text}`).join(" "), question).toMatch(shape);
    }
  });

  it("finds the MCP servers page for a bot asked how to add one (MCP-LINK T14)", () => {
    for (const question of ["how do I add an MCP server by pasting a link", "my MCP server says my sign-in has ended", "where do I paste an API key for an MCP server"]) {
      const top = searchHelp(question).slice(0, 3);
      expect(top.map((result) => result.id).join(" "), question).toMatch(/features\/mcp-servers#/);
    }
    const page = HELP_INDEX.filter((entry) => entry.id.startsWith("features/mcp-servers#"));
    expect(page.length).toBeGreaterThan(3);
    expect(page.map((entry) => entry.where).join(" ")).toContain("Connected apps → Connected tools");
  });

  it("names proxy and certificate settings as values to add to a command server", () => {
    const [top] = searchHelp("my command server needs a proxy or certificate setting");
    expect(top.id).toMatch(/^features\/mcp-servers#/);
    expect(top.text).toMatch(/proxy/i);
    expect(top.text).toMatch(/certificate/i);
    expect(top.text).toContain("press Test");
    // The advice about keys in arguments stays readable in full too.
    expect(HELP_INDEX.some((entry) => entry.id.startsWith("features/mcp-servers#")
      && entry.text.includes("offers to move it to an environment value."))).toBe(true);
  });

  it.each([
    ["Flux Router and connected apps", "connected-apps#flux-router-and-connected-apps", "Settings → Connected apps"],
    ["Notification sounds", "features/voice-and-memory#notification-sounds", "Settings → General"],
    ["Turn the quick panel on or off", "features/whats-new-and-tray#turn-the-quick-panel-on-or-off", "Settings → General"],
  ])("shows the Settings destination for %s", (query, id, where) => {
    expect(searchHelp(query).find(entry => entry.id === id)?.where).toBe(where);
  });

  it("places the graduated browser and recorder in regular Settings with their defaults", () => {
    for (const [id, where] of [
      ["built-in-browser", "Settings → Computer & browser → Built-in browser"],
      ["teach-a-skill", "Settings → Skills → Teach a skill"],
    ]) {
      const entry = HELP_INDEX.find((item) => item.id === `features/settings-guide#${id}`);
      expect(entry?.where).toBe(where);
      expect(entry?.text).toContain("on by default");
      expect(entry?.text).toContain("A switch you turned off stays off.");
    }
    const guide = HELP_INDEX.filter((entry) => entry.id.startsWith("features/settings-guide#"));
    expect(guide.map((entry) => entry.text).join(" ")).not.toContain("Experimental");
    expect(guide.find((entry) => entry.id.endsWith("#teach-a-skill"))?.text).toContain("Cloud homes keep the skills library without the recorder.");
  });

  it("is regenerated from the docs, never edited by hand", () => {
    const script = fileURLToPath(new URL("../scripts/build-help-index.mjs", import.meta.url));
    expect(() => execFileSync(process.execPath, [script, "--check"], { stdio: "pipe" })).not.toThrow();
  });

  it("ships every 1.0.26 changelog bullet intact in local Help", () => {
    const changelog = readFileSync(new URL("../apps/docs/content/docs/changelog/v1-0-26.mdx", import.meta.url), "utf8");
    const bullets = changelog.split("\n").filter((line) => line.startsWith("- "));
    const local = HELP_INDEX.filter((entry) => entry.id.startsWith("changelog/v1-0-26#"))
      .flatMap((entry) => entry.text.split("\n").filter((line) => line.startsWith("- ")));
    expect(local).toEqual(bullets);
  });

  it("finds how floating controls follow the mouse and how many bots the edge dock shows", () => {
    const text = searchHelp("notch pill bot bubble edge dock follow mouse six bots", { limit: 5 })
      .filter((entry) => entry.id.startsWith("changelog/v1-0-26#")).map((entry) => entry.text).join("\n");
    expect(text).toContain("follow your mouse to the screen you're working on");
    expect(text).toContain("Pick up to six bots for the edge dock");
  });

  it("points phone users to the current project controls", () => {
    const text = botHelp("what can I do in a project on the phone app", "devices/phone-app#what-the-phone-can-do");
    expect(text).toContain("Main chat");
    expect(text).toContain("thread picker");
    expect(text).not.toMatch(/\bbrief\b|\bgoals\b|Board cards|Activity/);
  });

  it("finds the steps for an old project safety copy named by Forget", () => {
    const text = botHelp("Forget isn't finished remove old project safety copy", "features/memory-and-learning#old-project-safety-copies");
    expect(text).toContain("quit Murage");
    expect(text).toContain("backups/projects-before-1.0.26");
    expect(text).toContain("permanently delete only that folder");
    expect(text).not.toContain("the file or folder Forget named");
    expect(text).toContain("Try again");
    // what is given up, and the warning about every other copy Forget names (forget-one.ts rescueReport)
    expect(text).toContain("Once it's deleted, that record can't be brought back.");
    expect(text).toContain("Any other file or folder Forget names may be the only copy of some notes or chats. Keep it until you're sure you don't need it.");
    // whole, never clipped by the index
    expect(text).not.toContain("…");
  });

  it("answers what Flux Router does in Models and engines", () => {
    const text = botHelp("what does Flux Router do in Models and engines", "providers#sign-in-with-flux");
    expect(text).toContain("Connected apps need Flux Router");
    expect(text).toContain("App allowances and model charges are separate");
  });

  it("directs app questions to the saved list and explains when sign-in is required", () => {
    const result = searchHelpForBot("do I need Flux Router for connected apps and are app allowances separate")
      .find(entry => entry.id === "connected-apps#flux-router-and-connected-apps");
    expect(result?.where).toBe("Settings → Connected apps");
    const { text } = helpResultForBot(result!);
    expect(text).toContain("browse the saved app list in Settings → Connected apps without a key");
    expect(text).toContain("Apps connect only through Flux Router");
    expect(text).toContain("App allowances and model charges are separate");
  });
});

describe("the named pipe limit on Codex on Windows", () => {
  it("answers from the real help index, with no version promise", () => {
    const [top] = searchHelp("codex refused a named pipe on windows");
    expect(top?.heading).toBe("Codex and named pipes on Windows");
    expect(top?.text).toContain("Use a Claude bot for that command.");
    expect(top?.text).not.toMatch(/\d+\.\d+/);
  });
});
