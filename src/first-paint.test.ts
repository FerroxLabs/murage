// The first paint loads only what a chat needs (spec §6).
//
// A phone over cellular pays for every byte of the entry chunk before it can
// show a single message, and Vite puts in that chunk everything reachable
// from src/main.tsx through static imports. The call screen with its speech
// model runtime, both Markdown editors with Tiptap, Settings, and the computer
// panel are each opened by a tap, so each is reached through `lazy()` or
// `await import()` instead. That is a property of the import graph, not of a
// build, so this reads the graph the way a bundler does: esbuild's metafile,
// which records for every import whether it is static or dynamic. No build
// output is written or needed.
import { lazyEnglish } from "../scripts/lazy-english";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Metafile, type Plugin } from "esbuild";
import { readdirSync, readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));

const graphOnly: Plugin = {
  name: "first-paint-graph",
  setup(build) {
    // Vite-only suffixes (?url, ?raw) name a file, not a module.
    build.onResolve({ filter: /\?(?:url|raw)$/ }, (args) => ({ path: args.path, external: true }));
    // `@/…` is the app (tsconfig paths); every other bare specifier is a
    // package, recorded by name and not walked. (esbuild filters are Go
    // regular expressions, which have no lookahead, hence the check inside.)
    // A Windows entry path starts with a drive letter, not "." or "/".
    build.onResolve({ filter: /^[^./]/ }, (args) => (args.path.startsWith("@/") || args.kind === "entry-point" || isAbsolute(args.path) ? undefined : { path: args.path, external: true }));
  },
};

let graph: Metafile;
beforeAll(async () => {
  const result = await build({
    entryPoints: [join(root, "src/main.tsx")],
    absWorkingDir: root,
    bundle: true,
    write: false,
    metafile: true,
    format: "esm",
    platform: "browser",
    loader: { ".css": "empty", ".webp": "empty", ".png": "empty", ".svg": "empty", ".jpg": "empty" },
    logLevel: "silent",
    plugins: [graphOnly],
  });
  graph = result.metafile;
}, 60_000);

/** Every module and package main.tsx reaches through static imports alone. */
export function staticallyReached(meta: Metafile, entry = "src/main.tsx"): Set<string> {
  const reached = new Set<string>([entry]);
  const queue = [entry];
  while (queue.length) {
    for (const edge of meta.inputs[queue.pop()!]?.imports ?? []) {
      if (edge.kind === "dynamic-import" || reached.has(edge.path)) continue;
      reached.add(edge.path);
      if (!edge.external) queue.push(edge.path);
    }
  }
  return reached;
}

const importsOf = (file: string) => graph.inputs[file]?.imports ?? [];

describe("the first paint", () => {
  it("really is reading the app's graph, so an empty answer cannot pass", () => {
    const reached = staticallyReached(graph);
    expect(reached.size).toBeGreaterThan(200);
    for (const file of ["src/App.tsx", "src/components/ChatView.tsx", "src/components/ChatHeader.tsx", "react"]) {
      expect(reached, file).toContain(file);
    }
  });

  it("shows a routine's result in chat without loading the schedule editor", () => {
    const chat = staticallyReached(graph);
    expect(chat).toContain("src/components/RoutineRunAgainRow.tsx");
    const schedule = "src/lib/schedule-words.ts";
    expect(staticallyReached(graph, "src/components/routines/NewRoutineSheet.tsx")).toContain(schedule);
    expect(chat.has(schedule)).toBe(false);
  });

  it("delivers the build's English fallback with the first view that needs it", () => {
    const id = join(root, "src/locales/en.json");
    const source = readFileSync(id, "utf8");
    const transform = lazyEnglish().transform;
    if (typeof transform !== "function") throw new Error("Missing English build transform");
    const words = (query: string) => JSON.parse(Reflect.apply(transform, {}, [source, id.replaceAll("\\", "/") + query]));
    const boot = words("");
    const original = JSON.parse(source);
    expect(boot["settings.bot.header.title"]).toBe(original["settings.bot.header.title"]);
    expect(boot["channelReply.taskFailed"]).toBeUndefined();
    for (const [view, key] of [
      ["SettingsModal", "settings.l1.card.about.version"], ["MemorySection", "memoryPage.bots.empty"],
      ["ConnectedAppsLock", "connectedApps.lock.body"], ["EngineSignInDialog", "signInWindow.browser"],
      ["McpServersPanel", "mcp.panel.add"], ["ProjectPage", "projects.page.addMemory"],
    ] as const) {
      expect(original[key]).toBeTruthy();
      expect(boot[key], key).toBeUndefined();
      const imports = [...staticallyReached(graph, `src/components/${view}.tsx`)];
      const packs = imports.filter(file => file.includes("en.json?")).map(file => words(file.slice(file.indexOf("?"))));
      expect(packs.some(pack => pack[key] === original[key]), key).toBe(true);
    }
  });

  it("keeps English for the new team, calendar, help, connected apps and phone pairing in their opening views", () => {
    const transform = lazyEnglish().transform;
    if (typeof transform !== "function") throw new Error("Missing English build transform");
    for (const [pack, view, key] of [
      ["g1a", "SidebarMenus", "team"], ["g1b", "routines/CalendarPage", "calendar"],
      ["g6b", "PhoneSetupFlow", "pair.noCamera"], ["g6b", "ReplaceOldDevice", "pair.unknown"],
      ["g5", "SidebarYouMenuPanel", "menu.more"], ["g6a", "PluginsPanel", "apps.note.unreachable"],
    ]) {
      const file = `src/locales/en-ux/face-${pack}.json`;
      const id = join(root, file).replaceAll("\\", "/");
      const source = readFileSync(id, "utf8");
      const boot = JSON.parse(Reflect.apply(transform, {}, [source, id]) ?? source);
      const lazy = JSON.parse(Reflect.apply(transform, {}, [source, id + "?words"]) ?? source);
      const word = `ux.face-${pack}.${key}`;
      expect.soft(boot[word], pack).toBeUndefined();
      expect.soft(lazy[word], pack).toBe(JSON.parse(source)[word]);
      if (pack === "g6b") expect(boot["ux.face-g6b.call.controls"]).toBeTruthy();
      expect.soft(staticallyReached(graph, `src/components/${view}.tsx`), view).toContain(file + "?words");
    }
  });

  it("leaves the call screens and the speech model runtime to the first call", () => {
    const reached = staticallyReached(graph);
    for (const file of ["src/components/CallView.tsx", "src/components/GroupCallView.tsx", "src/lib/call-mic.ts", "src/lib/silero-vad.ts"]) {
      expect(reached, file).not.toContain(file);
      // …and they are still in the app, one dynamic import away
      expect(graph.inputs[file], file).toBeDefined();
    }
    expect([...reached].filter((path) => path.startsWith("onnxruntime-web"))).toEqual([]);
    // The buttons stay: the header shows them before anyone calls.
    expect(reached).toContain("src/components/CallControls.tsx");
  });

  it("leaves Settings, its search words, the shortcut list and the You menu's list to the first time they open (0.1.62)", () => {
    const reached = staticallyReached(graph);
    for (const file of ["src/components/SettingsModal.tsx", "src/lib/settings-search.ts", "src/components/KeyboardShortcutsDialog.tsx", "src/lib/keyboard-shortcuts.ts", "src/components/SidebarYouMenuPanel.tsx"]) {
      expect(reached, file).not.toContain(file);
      expect(graph.inputs[file], file).toBeDefined();
    }
    // the rail's doors (UX 1.0.13) and menu are the first paint, and small
    for (const file of ["src/components/shell/RailDoors.tsx", "src/components/SidebarYouMenu.tsx", "src/lib/settings-sections.ts", "src/lib/mod-shortcut.ts"]) {
      expect(reached, file).toContain(file);
    }
  });

  it("keeps the desktop startup picture writer and its catalogue off the first paint", () => {
    const file = "src/components/StartupPictureWriter.tsx";
    const reached = staticallyReached(graph);
    expect(reached, file).not.toContain(file);
    expect(reached).not.toContain("src/lib/startup-picture-compose.ts");
    expect(reached).not.toContain("src/lib/startup-picture-schedule.ts");
    expect(reached).not.toContain("src/locales/startup-tips/en.json");
    expect(graph.inputs[file], file).toBeDefined();
    expect(importsOf("src/App.tsx").filter((edge) => edge.path === file).map((edge) => edge.kind)).toEqual(["dynamic-import"]);
  });

  it("loads team instructions when the sidebar editor opens", () => {
    const file = "src/components/SectionContextDialog.tsx";
    expect(staticallyReached(graph), file).not.toContain(file);
    expect(graph.inputs[file], file).toBeDefined();
    expect(importsOf("src/components/Sidebar.tsx").filter((edge) => edge.path === file).map((edge) => edge.kind)).toEqual(["dynamic-import"]);
  });

  it("loads the menus of the sidebar's rows and its + when the pointer or the keyboard reaches the sidebar (1.0.28)", () => {
    const file = "src/components/SidebarRowMenus.tsx";
    expect(staticallyReached(graph), file).not.toContain(file);
    expect(graph.inputs[file], file).toBeDefined();
    expect(importsOf("src/components/Sidebar.tsx").filter((edge) => edge.path === file).map((edge) => edge.kind)).toEqual(["dynamic-import"]);
  });

  it("leaves the first run's long wording to the cards that say it (1.0.28)", () => {
    const file = "src/lib/first-run-copy.ts";
    expect(staticallyReached(graph), file).not.toContain(file);
    expect(graph.inputs[file], file).toBeDefined();
  });

  it("loads the speech detector with the microphone, not with the call screen", () => {
    const silero = importsOf("src/lib/call-mic.ts").filter((edge) => edge.path === "src/lib/silero-vad.ts");
    expect(silero.map((edge) => edge.kind)).toEqual(["dynamic-import"]);
  });

  it("leaves the level table and the card fold to the first time they open (1.0.13)", () => {
    const reached = staticallyReached(graph);
    for (const file of ["src/components/approval/LevelExamples.tsx", "shared/level-examples.ts", "src/components/approval/GrantFold.tsx"]) {
      expect(reached, file).not.toContain(file);
    }
    // The Undo host mounts with the shell since 1.0.12, and Today and the update banner read it: the budget test holds its size.
    expect(reached).toContain("src/lib/undo-window.ts");
  });

  it("leaves the Hermes mark's path data to the rows that draw it (1.0.13)", () => {
    expect.soft(staticallyReached(graph).has("src/components/DroidMark.tsx")).toBe(false);
    expect.soft(graph.inputs["src/components/DroidMark.tsx"]).toBeDefined();
    expect(staticallyReached(graph)).not.toContain("src/components/HermesMark.tsx");
    expect(importsOf("src/components/ProviderIcons.tsx").filter((edge) => edge.path === "src/components/HermesMark.tsx").map((edge) => edge.kind)).toEqual(["dynamic-import"]);
  });

  it("opens Settings, a bot's settings and the computer panel on first use", () => {
    const reached = staticallyReached(graph);
    for (const file of ["src/components/SettingsModal.tsx", "src/components/BotSettingsDialog.tsx", "src/components/BotSettingsPane.tsx", "src/components/SettingsPanel.tsx", "src/components/bot-pages/BotPanel.tsx", "src/components/ComputerPanel.tsx"]) {
      expect(reached, file).not.toContain(file);
      expect(graph.inputs[file], file).toBeDefined();
    }
  });

  it("leaves plan sign-in (ChatGPT, Grok) to the Models page", () => {
    const reached = staticallyReached(graph);
    expect(reached).not.toContain("src/components/SubscriptionSignIn.tsx");
    expect(importsOf("src/components/ModelsSettings.tsx").filter((edge) => edge.path === "src/components/SubscriptionSignIn.tsx").map((edge) => edge.kind)).toEqual(["dynamic-import"]);
  });

  it("defers occasional workspaces and panels until they are opened", () => {
    const reached = staticallyReached(graph);
    for (const file of ["RoutinesPage", "RoutineCalendarPage", "TeamMapPage", "PluginsPanel", "SkillRecorderPage", "LocalVmWorkspace", "BrowserWorkspace", "TeamLibraryPanel", "ConnectorReconnectDialog"]) {
      const path = `src/components/${file}.tsx`;
      expect(reached, path).not.toContain(path);
      expect(graph.inputs[path], path).toBeDefined();
    }
    expect([...reached].filter(path => path.startsWith("src/components/routines/"))).toEqual([]);
    expect(reached).toContain("src/lib/connected-apps-preload.ts");
  });

  it("loads guided setup and its job picker with the first setup transcript card", () => {
    const reached = staticallyReached(graph);
    for (const path of ["src/components/FirstRunCard.tsx", "src/components/FirstRunJobsCard.tsx"]) {
      expect(reached, path).not.toContain(path);
      expect(graph.inputs[path], path).toBeDefined();
    }
    expect(importsOf("src/components/LazyChatCards.tsx").filter((edge) => edge.path === "src/components/FirstRunCard.tsx").map((edge) => edge.kind)).toEqual(["dynamic-import"]);
  });

  it("loads Today's first-run card in its own chunk, only while setup is going (UX-L7 part 2, 1.0.19)", () => {
    const reached = staticallyReached(graph);
    expect(reached).not.toContain("src/components/today/FirstRunTodayCard.tsx");
    expect(graph.inputs["src/components/today/FirstRunTodayCard.tsx"]).toBeDefined();
    expect(importsOf("src/components/today/TodayView.tsx").filter((edge) => edge.path === "src/components/today/FirstRunTodayCard.tsx").map((edge) => edge.kind)).toEqual(["dynamic-import"]);
  });

  it("loads the steps line and its words with the first chat that shows one (1.0.28)", () => {
    const reached = staticallyReached(graph);
    for (const file of ["src/components/StepsLine.tsx", "src/lib/step-words.ts", "src/components/QuestionNav.tsx", "src/locales/lazy/steps/en.json"]) {
      expect(reached, file).not.toContain(file);
      expect(Object.keys(graph.inputs), file).toContain(file);
    }
  });

  it("loads Today's board and cards right after the first paint, with their styles (one look, 1.0.27)", () => {
    const reached = staticallyReached(graph);
    for (const path of ["src/components/today/board-parts.tsx", "src/components/today/TodayBoard.tsx", "src/components/today/NeedsBlock.tsx", "src/components/today/today-cards.css"]) {
      expect(reached, path).not.toContain(path);
      expect(graph.inputs[path], path).toBeDefined();
    }
    expect(importsOf("src/components/today/TodayView.tsx").filter((edge) => edge.path === "src/components/today/board-parts.tsx").map((edge) => edge.kind)).toEqual(["dynamic-import"]);
  });

  it("opens a group or project chat's room view and details panel on first open, not with Today (1.0.17)", () => {
    const reached = staticallyReached(graph);
    for (const path of ["src/components/GroupView.tsx", "src/components/ChannelDetailsPanel.tsx"]) {
      expect(reached, path).not.toContain(path);
      expect(graph.inputs[path], path).toBeDefined();
    }
    expect(importsOf("src/App.tsx").filter((edge) => edge.path === "src/components/GroupView.tsx")).toEqual([]);
    expect(importsOf("src/lib/group-view-preload.ts").filter((edge) => edge.path === "src/components/GroupView.tsx").map((edge) => edge.kind)).toEqual(["dynamic-import"]);
    // The room is warm before the click: a pointer or focus on a rail room
    // starts it, so its composer is there to take the first keystroke.
    const sidebar = readFileSync(join(root, "src/components/Sidebar.tsx"), "utf8");
    const row = sidebar.slice(sidebar.indexOf('onClick={() => { openSidebarChat(dispatch, group.id); onNavigate(); }}'));
    expect(row.slice(0, 400)).toMatch(/onPointerEnter=\{preloadGroupView\}[\s\S]*onFocus=\{preloadGroupView\}/);
    // A one-to-one chat still paints with the first frame.
    expect(reached).toContain("src/components/ChatView.tsx");
    // While the room arrives it spins in the main pane, never over the rail.
    const app = readFileSync(join(root, "src/App.tsx"), "utf8");
    const rooms = app.match(/<Suspense fallback=\{<LazyFallback[^>]*\/>\}><GroupView /g) ?? [];
    expect(rooms.length).toBe(2);
    for (const room of rooms) expect(room).toContain("<LazyFallback inline />");
  });

  it("loads the publish, browser-setup and app sign-in chat cards the first time a bot raises one (1.0.0)", () => {
    const reached = staticallyReached(graph);
    for (const name of ["PublishCard", "BrowserSetupCard", "McpSignInCard"]) {
      const path = `src/components/${name}.tsx`;
      expect(reached, path).not.toContain(path);
      expect(graph.inputs[path], path).toBeDefined();
    }
    expect(reached).toContain("src/components/LazyChatCards.tsx");
  });

  it("loads occasional transcript cards and the browser site list only when needed", () => {
    const reached = staticallyReached(graph);
    expect(reached).toContain("src/components/BotCallMessage.tsx");
    for (const name of [
      "ArtifactCards", "BrowserUnavailableRow", "BrowserExtensionPanel", "BrowserGrantSwitches",
      "widget/WidgetMessage", "TriageReview", "EmailSendCard", "SecretRequestCard", "ConnectorCard", "BotCallCard", "QuestionCard",
    ]) {
      const file = `src/components/${name}.tsx`;
      expect(reached, file).not.toContain(file);
      expect(graph.inputs[file], file).toBeDefined();
    }
    expect(reached).not.toContain("shared/public-suffix-snapshot.ts");
    expect(reached).not.toContain("shared/redact.ts");
    expect(reached).toContain("src/components/ChatMarkdown.tsx");
  });

  it("keeps the Files command eager and loads the file browser on demand", () => {
    const reached = staticallyReached(graph);
    for (const name of ["FilesDialog", "Files", "WorkspaceFiles"]) {
      const file = `src/components/${name}.tsx`;
      expect(reached, file).not.toContain(file);
      expect(graph.inputs[file], file).toBeDefined();
    }
    for (const file of ["src/lib/workspace-adds.ts", "src/components/MediaPlayer.tsx"]) {
      expect.soft(reached.has(file), file).toBe(false);
      expect(graph.inputs[file], file).toBeDefined();
    }
    expect(reached).toContain("src/lib/open-files.ts");
  });

  it("loads the inbox's learning suggestions and the learning screen copy when there is one to show (1.0.0)", () => {
    const reached = staticallyReached(graph);
    for (const path of ["src/components/InboxLearningSuggestions.tsx", "src/lib/inbox-learning-suggestions.ts", "src/lib/learning-screen.ts"]) {
      expect(reached, path).not.toContain(path);
      expect(graph.inputs[path], path).toBeDefined();
    }
  });

  it("keeps the project page shell with the room view's first paint and its settings and channel views lazy", () => {
    // 1.0.26: the project page (header row + Threads | Context panel) draws
    // with the group room, never after it; the settings dialog and a
    // channel's Files / Memory views load on first use.
    const room = staticallyReached(graph, "src/components/GroupView.tsx");
    expect(room).toContain("src/components/ProjectPage.tsx");
    const reached = staticallyReached(graph);
    for (const name of ["ProjectSettingsDialog", "ProjectFilesView", "ProjectMemoryView"]) {
      const path = `src/components/${name}.tsx`;
      expect(reached).not.toContain(path);
      expect(room).not.toContain(path);
      expect(graph.inputs[path]).toBeDefined();
    }
  });

  it("loads the conversation cache, team settings, find-in-conversation and bundle import on first use (1.0.2)", () => {
    const reached = staticallyReached(graph);
    for (const file of ["src/lib/conversation-cache.ts", "src/components/TeamSettingsDialog.tsx", "src/components/ChatFindBar.tsx", "src/components/BundleImportDialog.tsx", "src/components/ConnectorReconnectDialog.tsx"]) {
      expect(reached, file).not.toContain(file);
      expect(graph.inputs[file], file).toBeDefined();
    }
    // what the first paint does carry: the transcript that mounts only what
    // is on screen, and the small handle that loads the cache
    for (const file of ["src/components/VirtualTranscript.tsx", "src/lib/conversation-cache-host.ts", "src/components/TeamSettingsHost.tsx"]) {
      expect(reached, file).toContain(file);
    }
  });

  it("loads the approval cards' plain words, with the strict shell parser, after the first paint (1.0.2)", () => {
    const reached = staticallyReached(graph);
    for (const file of ["shared/approval-plain.ts", "shared/readonly-shell.ts", "shared/connected-app-calls.ts"]) {
      expect(reached, file).not.toContain(file);
      expect(graph.inputs[file], file).toBeDefined();
    }
    // the chat card, the words it reads and the small loader are the first paint
    for (const file of ["src/components/ApprovalCard.tsx", "src/lib/pending-approval.ts", "src/lib/plain-approval.ts"]) {
      expect(reached, file).toContain(file);
    }
  });

  it("loads the composer's answer panel with the first card that waits (APPROVAL-ONE-CARD, 1.0.15)", () => {
    const reached = staticallyReached(graph);
    for (const file of ["src/components/PendingApprovalQueue.tsx", "src/components/PendingApproval.tsx"]) {
      expect(reached, file).not.toContain(file);
      expect(graph.inputs[file], file).toBeDefined();
    }
  });

  it("loads a Cloud home's engine sign-in terminal, with xterm, the first time a sign-in opens (1.0.3)", () => {
    const reached = staticallyReached(graph);
    expect.soft(reached.has("src/components/EngineManagement.tsx")).toBe(false);
    expect(graph.inputs["src/components/EngineManagement.tsx"]).toBeDefined();
    expect(reached).not.toContain("src/components/EngineLoginTerminal.tsx");
    expect(graph.inputs["src/components/EngineLoginTerminal.tsx"]).toBeDefined();
    expect([...reached].filter((path) => path.startsWith("@xterm/"))).toEqual([]);
  });

  it("loads the Cloud home's door only on a page a Cloud home served, and the Connect panel when it opens (1.0.3)", () => {
    const reached = staticallyReached(graph);
    for (const file of ["src/components/cloud/Door.tsx", "src/lib/cloud-door.ts", "src/components/cloud/ConnectHome.tsx", "src/components/cloud/EngineSignIns.tsx"]) {
      expect(reached, file).not.toContain(file);
      expect(graph.inputs[file], file).toBeDefined();
    }
    // what the first paint does carry: the meta read that decides, and the workspace switch itself
    for (const file of ["src/lib/cloud-home-meta.ts", "src/components/cloud/WorkspaceSwitch.tsx"]) {
      expect(reached, file).toContain(file);
    }
  });

  it("loads an engine sign-in's dialog and session on the press (1.0.14)", () => {
    const reached = staticallyReached(graph);
    for (const file of ["src/components/EngineSignInDialog.tsx", "src/components/EngineChatLinkDialog.tsx", "src/lib/local-engine-login.ts"]) {
      expect(reached, file).not.toContain(file);
      expect(graph.inputs[file], file).toBeDefined();
    }
    // the buttons stay: a chat and a failed turn show them before anyone presses
    for (const file of ["src/components/EngineSignInButton.tsx", "src/components/EngineChatLink.tsx", "src/lib/engine-signin-surface.ts"]) {
      expect(reached, file).toContain(file);
    }
  });

  it("has no analytics client at all, first paint or later (1.0.20 re-cut: Murage sends no usage analytics)", () => {
    expect(Object.keys(graph.inputs).filter((path) => /posthog|src\/lib\/analytics/i.test(path))).toEqual([]);
  });

  it("loads the bundled model price snapshot after the first paint, while the picker's rules stay (1.0.18)", () => {
    // About 100 KiB brotli of a 1.6 MB string that no screen draws on arrival.
    const snapshot = importsOf("src/lib/model-metadata.ts").filter((edge) => edge.path.endsWith("data/model-metadata.json?raw"));
    expect(snapshot.map((edge) => edge.kind)).toEqual(["dynamic-import"]);
    const reached = staticallyReached(graph);
    expect([...reached].filter((path) => path.endsWith("model-metadata.json?raw"))).toEqual([]);
    // the lookup rules and the picker's pill are the first paint, and small
    for (const file of ["src/lib/model-metadata.ts", "src/lib/provider-model-picker.ts", "src/components/ModelPicker.tsx"]) {
      expect(reached, file).toContain(file);
    }
  });

  it("draws the model picker's pill with the chat and loads its dialog on the first open (1.0.19)", () => {
    const reached = staticallyReached(graph);
    // the dialog, its groups and rows, and the zone and order rules behind them
    for (const file of ["src/components/ModelPickerDialog.tsx", "src/lib/provider-model-picker-dialog.ts"]) {
      expect(reached, file).not.toContain(file);
      expect(graph.inputs[file], file).toBeDefined();
    }
    // one door into the dialog: a dynamic import from the pill
    expect(importsOf("src/components/ModelPicker.tsx").filter((edge) => edge.path === "src/components/ModelPickerDialog.tsx").map((edge) => edge.kind)).toEqual(["dynamic-import"]);
  });

  it("loads the browser words before any browser card or panel can draw", () => {
    const pack = "src/lib/browser-words.ts";
    expect(staticallyReached(graph)).not.toContain(pack);
    for (const name of ["BrowserChoice", "BrowserChatCard", "BrowserSetupCard", "BrowserExtensionPanel", "BrowserChatLine", "BrowsesWith"]) {
      const file = `src/components/${name}.tsx`;
      expect(staticallyReached(graph, file), file).toContain(pack);
    }
  });

  it("keeps settings and memory fallbacks with the views that read them", () => {
    for (const [view, pack] of [["SettingsModal", "settings"], ["MemorySettings", "memory"]]) {
      const file = `src/lib/${pack}-words-pack.ts`;
      expect(staticallyReached(graph)).not.toContain(file);
      expect(staticallyReached(graph, `src/components/${view}.tsx`)).toContain(file);
    }
  });

  it("leaves the Settings and picker words to Settings and the picker dialog (1.0.19)", () => {
    const reached = staticallyReached(graph);
    const pack = Object.keys(graph.inputs).filter((path) => path.startsWith("src/locales/en-settings/"));
    expect(pack.sort()).toEqual(["src/locales/en-settings/picker.json", "src/locales/en-settings/settings.json"]);
    for (const file of ["src/lib/settings-copy.ts", ...pack]) {
      expect(reached, file).not.toContain(file);
      expect(graph.inputs[file], file).toBeDefined();
    }
  });

  it("leaves the WhatsApp and picture settings' words to the Settings chunk that draws them (1.0.27)", () => {
    // Out of the boot catalogue; imageSettings.refresh stays, the connected apps panel reads it without Settings.
    const boot = JSON.parse(readFileSync(join(root, "src/locales/en.json"), "utf8")) as Record<string, string>;
    const lazy = JSON.parse(readFileSync(join(root, "src/locales/en-settings/settings.json"), "utf8")) as Record<string, string>;
    const moved = (key: string) => /^(?:whatsapp|imageSettings|imageLibrary)\./.test(key) && key !== "imageSettings.refresh";
    expect(Object.keys(boot).filter(moved)).toEqual([]);
    // Every file that reads one of them reads it from the pack, and each word it asks for is there.
    const readers = Object.keys(graph.inputs).filter((file) => {
      if (!/\.tsx?$/.test(file)) return false;
      let source = readFileSync(join(root, file), "utf8");
      // RuntimeErrorCard.test renders all locales. Only non-English packs supply this word here.
      if (file === "src/components/RuntimeErrorCard.tsx") {
        source = source.replace('localeCode() === "en" ? unavailable[0] : sw("imageSettings.modelUnavailable", { model: unavailable[1]! })', "");
      }
      return [...source.matchAll(/["'`]((?:whatsapp|imageSettings|imageLibrary)\.[A-Za-z.]+)["'`]/g)].some((match) => moved(match[1]!));
    }).sort();
    expect(readers).toEqual(["ImageLibrary", "ImageSettings", "ToolsSettings", "WhatsAppSettings", "settings/pages/ChannelsPage"].map((name) => `src/components/${name}.tsx`));
    for (const file of readers) {
      const source = readFileSync(join(root, file), "utf8");
      expect([...source.matchAll(/(?<![\w.])t\(\s*["'`]([\w.]+)/g)].map((match) => match[1]!).filter(moved), file).toEqual([]);
      const asked = [...source.matchAll(/["'`]((?:whatsapp|imageSettings|imageLibrary)\.[A-Za-z.]+)["'`]/g)].map((match) => match[1]!);
      expect(asked.filter((key) => !Object.hasOwn(lazy, key) && !Object.hasOwn(boot, key)), file).toEqual([]);
    }
    // No way into those files, static or on a press, that does not bring the pack: walk every import from the
    // start, but stop at each module that loads the pack before it draws.
    const pack = "src/lib/settings-copy.ts";
    const brings = new Set(Object.keys(graph.inputs).filter((file) => staticallyReached(graph, file).has(pack)));
    expect(brings).toContain("src/components/SettingsModal.tsx");
    const without = new Set(["src/main.tsx"]);
    for (const file of without) for (const edge of graph.inputs[file]?.imports ?? []) if (!edge.external && !brings.has(edge.path)) without.add(edge.path);
    expect(without).toContain("src/components/PluginsPanel.tsx");
    expect(readers.filter((file) => without.has(file))).toEqual([]);
  });

  it("leaves both Markdown editors and Tiptap to the first edit", () => {
    const reached = staticallyReached(graph);
    for (const file of ["src/components/MarkdownEditor.tsx", "src/components/editor/RichMarkdownEditor.tsx", "src/lib/markdown-fidelity.ts"]) {
      expect(reached, file).not.toContain(file);
      expect(graph.inputs[file], file).toBeDefined();
    }
    expect([...reached].filter((path) => path.startsWith("@tiptap/"))).toEqual([]);
  });

  it("carries English only; every other language pack loads when that language is chosen", () => {
    const reached = staticallyReached(graph);
    expect(reached).toContain("src/locales/en.json");
    for (const code of ["de", "es", "fr", "hi", "ja", "pt-br", "zh"]) {
      const file = `src/locales/${code}.json`;
      expect(reached, file).not.toContain(file);
      expect(graph.inputs[file], file).toBeDefined();
    }
    // the translators' bookkeeping never ships to the renderer at all
    expect(graph.inputs["src/locales/source-hashes.json"]).toBeUndefined();
  });

  // L-COPY r3 (design section 5, test a): Help copy is its own partition, loaded with the help chunk only.
  it("leaves every Help catalogue, the help copy store and the copy lint's files to the help chunk", () => {
    const reached = [...staticallyReached(graph)];
    const banned = /^src\/locales\/(?:help|en-help|copy-lint)\/|^src\/lib\/help-copy-store\.ts$|^src\/lib\/help-screen-copy\.ts$|^src\/components\/help\/help-copy\.ts$|^src\/lib\/help-pack-search\.ts$|^shared\/help-tokenize\.ts$/;
    expect(reached.filter((path) => banned.test(path))).toEqual([]);
    // ...and they are still in the app, past a dynamic import (an empty answer cannot pass)
    for (const file of ["src/lib/help-copy-store.ts", "src/lib/help-screen-copy.ts", "src/locales/en-help/screens.json", "src/components/help/help-copy.ts"]) {
      expect(graph.inputs[file], file).toBeDefined();
    }
    for (const code of ["de", "es", "fr", "hi", "ja", "pt-br", "zh"]) {
      const file = `src/locales/help/${code}.json`;
      expect(graph.inputs[file], file).toBeDefined();
      expect(reached, file).not.toContain(file);
    }
    // Every reader of the ux.l4b words stays past the dynamic import too.
    for (const file of ["src/lib/help-ask-chief.ts", "src/components/help/HelpAskChief.tsx"]) {
      expect(graph.inputs[file], file).toBeDefined();
      expect(reached, file).not.toContain(file);
    }
    // HelpHost is in the first paint: its words come from the main pack, never through hx or the store.
    expect(reached).toContain("src/components/help/HelpHost.tsx");
    expect(importsOf("src/components/help/HelpHost.tsx").filter((edge) => edge.kind !== "dynamic-import").map((edge) => edge.path)
      .filter((path) => /help-copy|help-screen-copy|HelpPanel/.test(path))).toEqual([]);
  });

  it("boots with main keys only: neither boot English nor any main pack carries a Help key", async () => {
    const { en } = await import("@/locales");
    const helpDir = join(root, "src/locales/en-help");
    const helpKeys = readdirSync(helpDir).filter((name) => name.endsWith(".json"))
      .flatMap((name) => Object.keys(JSON.parse(readFileSync(join(helpDir, name), "utf8")) as Record<string, string>));
    expect(helpKeys.length).toBeGreaterThan(50);
    expect(helpKeys.filter((key) => Object.hasOwn(en, key))).toEqual([]);
    for (const code of ["de", "es", "fr", "hi", "ja", "pt-br", "zh"]) {
      const pack = JSON.parse(readFileSync(join(root, `src/locales/${code}.json`), "utf8")) as Record<string, string>;
      expect(helpKeys.filter((key) => Object.hasOwn(pack, key)), code).toEqual([]);
    }
  });
});

it("C2 keeps picker search and expanded matches outside the first paint", () => {
  const reached = staticallyReached(graph);
  for (const file of ["src/components/ChatPickerSearch.tsx", "src/components/ChatThreadMatches.tsx"]) {
    expect(graph.inputs[file], file).toBeDefined(); expect(reached, file).not.toContain(file);
  }
});

// #9982: a browser that translates pages swaps the text React wrote, the owner's draft included, for its own nodes. Murage
// has its own languages (src/locales); the page says so before anything is drawn.
it("asks the browser not to translate the app", () => {
  const html = readFileSync(join(root, "index.html"), "utf8");
  expect(html).toMatch(/<html\b[^>]*\btranslate="no"/);
  expect(html.slice(0, html.indexOf("<script"))).toContain('<meta name="google" content="notranslate" />');
});
