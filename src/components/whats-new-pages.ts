// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What's new: the words on each release's page, as data, one entry per
// version. Every release gets its own page, even a small one: a hero, then
// 1 to 6 tiles and a list of small wins when there are any. There is no
// fallback content: a version missing here has no page, and the dialog shows
// nothing for it.
//
// Pictures are named, not imported: WhatsNewDialog.tsx turns each name into
// its file in src/assets/whats-new, and only that lazy chunk loads them, so
// this table and every picture stay out of the first paint. The spec in
// src/e2e reads this file in Node, which is why it imports nothing.
//
// src/lib/whats-new.ts says which versions have a page (WHATS_NEW_BY_VERSION,
// first paint, no words); whats-new.test.ts fails when the two disagree or
// when package.json's version has no page here.
//
// Copy: plain words, no em dashes, never "safe" or "free", Fuigo and Flux
// first where they belong, and every tile and button goes to a real place.

export type WhatsNewAction =
  | "teams" | "rooms" | "blocks" | "packs" | "shapes" | "gemini" | "longwork"
  | "memory" | "routing" | "engines" | "chrome" | "speed" | "desktops" | "library"
  | "allChats" | "draftOnly" | "venues" | "ownWords" | "fuigo" | "backups"
  | "needsYou" | "health" | "skills" | "storage"
  | "general" | "computer" | "routines" | "claudeCode";

/** The pictures in src/assets/whats-new, by file name. */
export type WhatsNewArt =
  | "team-hero" | "memory-hero"
  | "tile-blocks" | "tile-chrome" | "tile-desktops" | "tile-engines" | "tile-gemini" | "tile-labs" | "tile-longwork"
  | "tile-packs" | "tile-rooms" | "tile-routing" | "tile-shapes" | "tile-speed"
  | "tile-fuigo-start" | "tile-one-place";

export type WhatsNewTile = { action: WhatsNewAction; art: WhatsNewArt; alt: string; dot: string; title: string; body: string };
export type WhatsNewHero = { art: WhatsNewArt; alt: string; fit: string; title: string; body: string; action: WhatsNewAction; button: string };
export type WhatsNewPageContent = {
  hero: WhatsNewHero;
  /** 0 to 6. With none, the page has no tiles card. */
  tiles: readonly WhatsNewTile[];
  /** The tiles card's title. */
  tilesTitle?: string;
  /** With none, the page has no list card. */
  more: readonly string[];
  /** The list card's title, when not the house one. */
  moreTitle?: string;
  /** A sentence or two at the top of the list card. */
  moreSummary?: string;
  /** A few short lines shown on the list card. With these, `more` is the full list, folded under them. */
  moreShort?: readonly string[];
  /** What opens the folded full list, when there are short lines. */
  moreAllLabel?: string;
};
export type WhatsNewCardKind = "hero" | "highlights" | "more";

/** The cards a page shows, in order: the hero, then tiles and list when it has them. */
export function whatsNewCards(page: WhatsNewPageContent): WhatsNewCardKind[] {
  return ["hero", ...(page.tiles.length ? ["highlights" as const] : []), ...(page.more.length ? ["more" as const] : [])];
}

// Square tile art in a hero is shown whole at the right, so it stays clear of the title.
const SQUARE_HERO = "object-contain object-right";

export const WHATS_NEW_TILES: WhatsNewTile[] = [
  { action: "rooms", art: "tile-rooms", alt: "Three glowing orange glass pebbles sharing one pool of light", dot: "bg-[var(--wn-accent)]", title: "Rooms that work as one", body: "Every bot in a room sees what its teammates said, and bots on Fuigo can ask and hand off to teammates again." },
  { action: "blocks", art: "tile-blocks", alt: "A stack of gold glass slabs with one slid forward", dot: "bg-[var(--wn-dot-gold)]", title: "Saved prompt blocks", body: "Save a character or a brand look as a named block, and every change keeps its own version." },
  { action: "packs", art: "tile-packs", alt: "A fan of blank violet glass panes", dot: "bg-[var(--wn-dot-violet)]", title: "Reference packs", body: "Keep up to 16 reference images as a named pack and use them again whenever you need them." },
  { action: "shapes", art: "tile-shapes", alt: "Four blue frames of light in different proportions", dot: "bg-[var(--wn-dot-blue)]", title: "Any shape, any size", body: "Portrait, landscape or exact pixels, several at once, PNG, JPEG or WebP, a seed or a clear background, where the model allows." },
  { action: "gemini", art: "tile-gemini", alt: "Two mint spheres joined by a looping ribbon of light", dot: "bg-[var(--wn-dot-mint)]", title: "Gemini for chat and images", body: "Add your Google Gemini key once and bots can chat on Gemini and make images with it." },
  { action: "longwork", art: "tile-longwork", alt: "One unbroken line of white light crossing a dark plain", dot: "bg-[var(--wn-ink)]", title: "Work runs to the end", body: "No fixed clocks: a working turn or a long command stops only when it goes quiet or you press Stop." },
];

export const WHATS_NEW_MORE: string[] = [
  "Your recovery key stays out of cloud-synced folders",
  "A one-time Move for a recovery key that already syncs",
  "Translations load when you pick them, so Murage opens faster",
  "The first 10 images in a message go through, with a note for the rest",
  "Withheld replies stay withheld, in memory and handoffs too",
  "Each teammate gets its turn right after its own reply",
  "Room replies stop only after 20 quiet minutes",
  "Long image renders are followed to the end",
  "See each image model's limits and when it last worked",
  "Every saved image-capable key shows in Image generation",
  "Slow models on MiniMax, xAI and OpenAI-compatible engines get time to answer",
  "Tool names match the engine each bot runs on",
];

/** The 1.0.2 tiles, from the 1.0.2 changelog. Each opens a real place in the app. */
export const WHATS_NEW_TILES_102: WhatsNewTile[] = [
  { action: "routing", art: "tile-routing", alt: "A ring of dim glass pebbles with one glowing orange pebble picked out by a thread of light", dot: "bg-[var(--wn-accent)]", title: "Ask the room, the right bot answers", body: "In a group chat, Murage picks the bot best placed to reply, in about a second." },
  { action: "library", art: "tile-labs", alt: "Five white glass pebbles in a crescent, one with a warm glow", dot: "bg-[var(--wn-ink)]", title: "Six teams, ready to hire", body: "Dev Shop, Marketing Agency, SEO Content Engine Room, Rival Watch, Follow-Up Desk and Community Lead Finder, each with a lead, a workflow and a first routine." },
  { action: "engines", art: "tile-engines", alt: "A glowing blue sphere resting among three differently shaped glass cradles", dot: "bg-[var(--wn-dot-blue)]", title: "Any model, any bot", body: "Move a bot between Claude, GPT, Grok and Gemini. It keeps working and tells you what it can do there." },
  { action: "chrome", art: "tile-chrome", alt: "Two matching gold glass rings, one set inside the other", dot: "bg-[var(--wn-dot-gold)]", title: "Your bot, right in Chrome", body: "Work beside your bot in Chrome, with its own name and colour and the same access levels you use in the app." },
  { action: "speed", art: "tile-speed", alt: "One calm ribbon of mint light running smoothly across a dark plane", dot: "bg-[var(--wn-dot-mint)]", title: "Long chats stay quick", body: "Memory answers in about a tenth of a second, even on a long history, and takes a fraction of the disk." },
  { action: "desktops", art: "tile-desktops", alt: "A neat row of eight violet glass panes, one slightly brighter", dot: "bg-[var(--wn-dot-violet)]", title: "Up to eight desktops per bot", body: "Give a busy bot several local desktops of its own and let it work on them side by side." },
];

export const WHATS_NEW_MORE_102: string[] = [
  "Memory stays compact on long conversations",
  "A Needs you block and an Inbox card list the memories waiting for your word",
  "Keep, Keep all, Later, Edit and Undo on every waiting memory",
  "One quiet note on your phone when memories are waiting",
  "Unmatched actions sit in the Inspector beside the chat",
  "House rules keep every word you type",
  "Pictures through Flux use Flux's live image service",
  "Murage checks your Flux key once and waits for you",
  "Up to eight desktops, one for each bot",
  "MCP tools start from Windows command shims",
  "Phone pairing picks your real Wi-Fi or Ethernet address",
  "Every release is checked on an Intel Mac",
];

/** The 1.0.6 tiles, from the 1.0.6 changelog, on art already in the app. Each opens a real place in the app. */
export const WHATS_NEW_TILES_106: WhatsNewTile[] = [
  { action: "allChats", art: "tile-blocks", alt: "A stack of gold glass slabs with one slid forward", dot: "bg-[var(--wn-dot-gold)]", title: "Every chat in one list", body: "Find any conversation in one searchable list, opened from a wider chat pop-up." },
  { action: "draftOnly", art: "tile-packs", alt: "A fan of blank violet glass panes", dot: "bg-[var(--wn-dot-violet)]", title: "Bots that draft, you send", body: "A draft-only bot prepares replies for you to review and send, on every engine and channel. Ticket Triage in the library works this way." },
  { action: "venues", art: "tile-rooms", alt: "Three glowing orange glass pebbles sharing one pool of light", dot: "bg-[var(--wn-accent)]", title: "Bots know where they belong", body: "Each bot knows which projects and groups it is part of." },
  { action: "ownWords", art: "tile-gemini", alt: "Two mint spheres joined by a looping ribbon of light", dot: "bg-[var(--wn-dot-mint)]", title: "Memories in your own words", body: "What your bots learn from you is anchored to what you said, and Forget clears it the moment you click." },
  { action: "fuigo", art: "tile-speed", alt: "One calm ribbon of mint light running smoothly across a dark plane", dot: "bg-[var(--wn-dot-blue)]", title: "Fuigo starts fast on Windows", body: "Fuigo starts quickly and steadily on Windows, however Murage was installed." },
  { action: "backups", art: "tile-longwork", alt: "One unbroken line of white light crossing a dark plain", dot: "bg-[var(--wn-ink)]", title: "Backups that cover it all", body: "Every backup includes every folder Murage keeps." },
];

export const WHATS_NEW_MORE_106: string[] = [
  "At Full access, your own scripts on disk run straight through",
  "Bots look through your past chats without stopping to ask",
  "A new chat follows its bot's model, and the chip shows it",
  "Chats keep their live updates on a desktop with no internet",
  "Hand-offs wait for their check, then land in the right chat",
  "A Codex that needs a moment to start says so",
  "Stop on a Codex turn ends it as stopped by you",
  "Stop on a shared cloud computer ends just your turn",
  "Deleting conversations on long histories finishes faster",
  "Account and card numbers are masked in more formats, IBANs included",
  "An app connects under the label you confirm",
  "Library cards say plainly what each template does for you",
];

/** 1.0.14, from release-notes/1.0.14.md: a hero and the list, no tiles. */
export const WHATS_NEW_MORE_1014: string[] = [
  "Fuigo 1.0.38 brings in a trusted folder's project instructions at the next turn",
  "On Flux Router, a new chat starts straight away in its own work folder",
  "A bot's voice note plays on your phone and in the browser too",
  "A voice note or file sent partway through a turn sits in its reply",
  "Health and Today say Checking sign-in until Murage knows",
  "Needs you asks you to sign in only to engines your bots or routines use",
  "When Murage can't read a command, its approval card says so and asks first",
  "A PowerShell command split across lines gets the same checks as one line",
  "A queued message shows its images and files as chips",
  "A turn cut short by a restart shows it did not finish",
];

/** The 1.0.15 tiles, from what merged to int/1015. Each opens a real place in the app. */
export const WHATS_NEW_TILES_1015: WhatsNewTile[] = [
  { action: "needsYou", art: "tile-one-place", alt: "Thin threads of orange light gathering into one small glowing glass dish", dot: "bg-[var(--wn-accent)]", title: "Answer in one place", body: "A bot waiting on you shows one line in the chat. Answer it in the panel above the box, or from the bar on your phone." },
  { action: "allChats", art: "tile-blocks", alt: "A stack of gold glass slabs with one slid forward", dot: "bg-[var(--wn-dot-gold)]", title: "All chats, easier to get around", body: "All chats has Back and a close button at the top right, like every other page." },
  { action: "health", art: "tile-longwork", alt: "One unbroken line of white light crossing a dark plain", dot: "bg-[var(--wn-ink)]", title: "Esc closes what's on top", body: "Esc closes the menu or panel in front first. Health closes with Back, its close button or Esc." },
];

export const WHATS_NEW_MORE_1015: string[] = [
  "Waiting messages fold to one tidy line each",
  "Memories keep what you said, not tool output",
  "Murage opens faster",
];

/** 1.0.16, from release-notes/1.0.16.md: a hero and the list, no tiles. */
export const WHATS_NEW_MORE_1016: string[] = [
  "Rows in Needs you open in place, so you can answer without leaving the list",
  "Every bot replies the same way: the answer first, one question at a time",
  "A team lead bot can now set up a new section for a client",
  "Bundled Fuigo moves to 1.0.39",
  "Pi tells you when a session is slow to start, and shows what it costs",
  "Entering the pairing code on your phone is quicker",
  "In a call, the transcript matches the words that were spoken",
];

/** 1.0.17, from release-notes/1.0.17.md: a hero and the list, no tiles. */
export const WHATS_NEW_MORE_1017: string[] = [
  "Settings search takes you straight to the setting",
  "Ask about this screen puts your question into your Chief of Staff's chat",
  "Choose the font Murage uses in Settings",
  "A reply with a wide table uses the full width of the chat",
  "With your own ElevenLabs key, search the Voice Library and add a voice",
  "If a bot paused your browser, Murage shows how to resume",
  "Commands that run PowerShell are checked faster",
];

/** 1.0.18, from release-notes/1.0.18.md: a hero and the list, no tiles. */
export const WHATS_NEW_MORE_1018: string[] = [
  "No limits: when you start the request yourself, your bot gets on with the job, and Murage keeps your keys, sign-ins and other protected places protected",
  "Today has a Calm view and a Detailed view",
  "Search all your chats from one box",
  "A bot can read your other chats, and you pick the excerpts it shares into a room",
  "Muse Code joins the engine list",
  "Use my Chrome setup takes you through it in three steps",
  "The phone app has tabs and a You sheet",
  "Fuigo 1.0.40 is on board",
  "The dollar meter gives you a heads-up at 80 percent",
  "A notice tells you when a new version is ready",
  "Stop works, and usage is counted, on every engine that is not ACP",
];

/** 1.0.19, from release-notes/1.0.19.md: a hero and the list, no tiles. */
const WHATS_NEW_MORE_1019: string[] = [
  "The whole library, within reach. Browse 2,247 skills across 141 topics. Search, pick a topic, or narrow to On your bots or Your copies. Every skill is reachable, down to the last one in a large topic.",
  "Read before you add. Open a skill to read its full instructions and see its file names. Add or remove bots puts those choices in one place. Save as my copy keeps your edits yours, and Go back to the original returns a skill to the library version.",
  "Settings, all in one place. Pages are grouped around you, your bots and the app. Search in your own words from any page, including a bot's page, and reach that bot's settings, the app's and every other bot's. When nothing matches, open a chat with your Chief of Staff or another bot with your question ready to send.",
  "Pick how Murage reaches you. Choose notifications, job receipts, badges, the bot bubble, the edge dock and a shortcut. The chooser shows what your computer supports.",
  "Read beyond the search result. A bot can open a web result to read the page.",
  "Review the whole change. At Ask, read the proposed change to a bot's instructions before you allow it. Allow applies that one change, and a waiting review is still there after a restart. Approve all counts the requests in your view and keeps each answer with its chat.",
  "Bring your Claude Code setup. In Settings, copy your Claude Code skills and tools into Murage in one step. Review the list first; everything arrives turned off, and a tool that needs a key tells you so.",
  "Fuigo keeps both copies of a history file when two share a name during an upgrade, so your chats carry over.",
  "Flux counts work across retries, and Stop ends a waiting retry before another request starts.",
  "The model picker puts superseded models under an Older versions heading.",
  "New Claude Code setups default to Sonnet 5.5, and Murage's Claude Code model list includes Fable 5.2.",
  "On your phone or in a Cloud window, Models & engines shows each engine and whether it is working. Keys and engine changes stay on your computer.",
  "Connected apps show when they will retry, and Try again lets you retry recovery of saved sign-in details.",
  "Your chosen access level carries through bots, apps, email, the browser and engine tools. Guests and other people's turns stay at Ask.",
  "Routines and webhooks follow your bot's No limits choice, and Settings shows each bot's level. A routine you set to a lower level keeps that choice.",
  "At No limits, Murage asks for a final confirmation before a direct disk wipe or deletion of an entire protected folder. Ordinary cleanup proceeds without that extra check.",
  "Connected apps tell you when to sign in again, and scheduled work names the connection it needs.",
  "When an engine asks for permission twice within one step, each request gets its own card.",
  "On Windows, Murage opens to the app or shows a setup screen that refreshes on its own.",
  "Windows builds are signed with the same trusted signing as 1.0.18.",
  "On Linux, the built-in browser also runs on older distributions, such as those based on RHEL 8.",
  "Search indexing runs in the background, and chat cleanup gives the app time to respond between batches.",
  "All chats looks up routine details for matching chats without reading the full run history.",
  "Desktop banners stay quiet while you're looking at Murage, and update notices return when you come back to the window.",
  "Engine diagnostics leave out private text and unknown labels. Memory learning tells you when it uses Flux to learn from your chats. Dictation tells you when your model will tidy your words.",
  "Your analytics choice holds after a restart. If your computer cannot save it, Settings tells you.",
  "Murage hides more kinds of keys in the text it shows and records, including AWS temporary keys, Notion keys and Perplexity keys.",
  "When a bot stops, its open requests for permission from the engine close with the turn.",
  "Restore remembers the job you started, and Windows saves restored files to disk as it goes.",
  "Scheduled backups pause while a restore finishes and start again on their own.",
  "Downgrading Murage on Windows saves a copy of queued requests and restore archives.",
  "When a restore includes a bot's email address, you choose Keep or Remove, and you can review the choice in Settings. Deleting a bot names its email address, and you type the bot's name to confirm.",
];

/** 1.0.26, the first page since 1.0.19: every change from 1.0.20 to 1.0.26, newest first, each line naming
 *  its release (release-notes/1.0.20.md to 1.0.26.md). Folded under WHATS_NEW_SHORT_1026 on the list card. */
const WHATS_NEW_MORE_1026: string[] = [
  "1.0.26: Open a project on one page and choose New thread to start a new chat right from it.",
  "1.0.26: Ask different bots by name in different threads, and they can work at the same time. The project's lead answers unless you name another bot, and a bot does one thing at a time, so a message for a busy bot waits its turn. Hand-offs between bots in a project run up to three at once, or the number you set under Threads at once, and up to four across Murage. The rest wait as Queued.",
  "1.0.26: Search this project, at the top of the page, finds its threads, messages, memories and file names.",
  "1.0.26: Main is the chat where you talk to the project.",
  "1.0.26: A project's other threads are grouped by status, with Waiting for you first, then Working, Queued, Idle and Done.",
  "1.0.26: A project's Instructions, Sources, Memory and Files now sit together in the side panel, under Context.",
  "1.0.26: In Sources, add links, connected apps, files and folders for the project's bots to use. A bot needs its own access to a connected app.",
  "1.0.26: Drop files into a project's Files, Sources or Memory, and folders into its Files or Sources.",
  "1.0.26: Turn off Ask before every change to let supported bots edit files in the project's trusted folders without asking each time. New projects start with it off. The update also turns it off in projects with no added work folders, and a line in the project's chat offers Keep asking.",
  "1.0.26: Project goals from 1.0.25 don't run in 1.0.26. If the update paused your project, press Resume in its settings. That starts waiting work, so check it before asking again.",
  "1.0.26: A limit you set on a project before the update stays. 1.0.26 has no screen to set a new one.",
  "1.0.26: Turn on Suggest next steps for tappable next steps after a bot's reply.",
  "1.0.26: In Settings, under Notify me, turn on what you want to see: the quick panel (Menu bar popover on Mac, Tray flyout on Windows, Tray popup on Linux), Notch pill on Mac, Pinned bot bubble or Edge dock.",
  "1.0.26: When you can answer a request in the menu bar or tray panel, the bot bubble or the edge dock, its card has one orange Allow button, and Reply opens a field right in the card.",
  "1.0.26: The menu bar or tray panel shows only what it has for you and sizes itself to fit.",
  "1.0.26: The Dock, taskbar or launcher counts what needs you. For unread conversations instead, see More choices in Notify me.",
  "1.0.26: The notch pill now also appears when a bot finishes a job or has a problem. With nothing to show it stays out of sight, unless Chief at the notch is on. That switch keeps your chief of staff there, with Dictate, Call and Chat, and starts on if you already use the pill.",
  "1.0.26: With notification previews on, bot bubbles and the edge dock show each bot's face. A status ring shows when a bot is working, needs you or has a problem.",
  "1.0.26: Cards from the bot bubble and the edge dock fit what they show. With nothing waiting, a bot's card is a one-line message box with Dictate, Call and Chat.",
  "1.0.26: The notch pill, bot bubble and edge dock follow your mouse to the screen you're working on and step aside while Murage is in front. Drag the pill where you want it. Click elsewhere to close a card, and your unsent text stays.",
  "1.0.26: Pick up to six bots for the edge dock in Settings, under Notify me.",
  "1.0.26: The model picker offers Claude Opus 5.6 and Sonnet 5.6, GPT-6.3 Astra, GPT-6.2 Sol, Gemini 4 Neon and MiniMax M4 when your engine supports them.",
  "1.0.26: When the sidebar shows names, each project and room has its kind on the avatar, and the waiting and working marks sit in one place on every row.",
  "1.0.26: In a new chat, a bot can build on what it told you in the last one.",
  "1.0.26: When a reply can't start, the chat tells you why and offers Retry when you can try again.",
  "1.0.26: If Murage's server stops, the notice offers a button to open its log.",
  "1.0.26: If Murage can't start, the startup screen gives you a next step, such as freeing disk space or retrying startup.",
  "1.0.26: When you're offline, Murage keeps your Cloud link and offers Try again.",
  "1.0.26: Record your global shortcut right in Settings, under Notify me, and turn it on. Press it from any app to open what needs you.",
  "1.0.26: The Browser tab has a Browses with section, where one click changes how a bot browses.",
  "1.0.26: At the computer limit, remove an old computer from the new one and carry on.",
  "1.0.26: On your own computer, a bot now works in one app window at a time. It can't see your whole screen or Murage itself.",
  "1.0.26: In a room, a bot can ask another bot it has access to.",
  "1.0.26: On Automatic access, a bot runs simple read-only checks, such as whether a file exists, without asking you first.",
  "1.0.26: New bots default to Fuigo with metered FluxRouter when it is available. You can choose your signed-in subscription engine instead. On your computer, without a Flux key, a signed-in Claude or Codex subscription stays first. Existing bots keep their engine.",
  "1.0.26: In a room, a bot gets the answer you share through its question card.",
  "1.0.26: In a room, choose Add from a private chat in the paperclip menu to share parts of a private chat.",
  "1.0.26: In a private chat, Murage turns down retries for a message 29 or more days old and sends nothing.",
  "1.0.26: Comes with Fuigo 1.0.53.",
  "1.0.26: When your own Flux key reaches its spending limit, the chat says so instead of saying Flux is on hold.",
  "1.0.26: On a Cloud home, a Codex sign-in counts as done only when it really finished; your bot stays on Fuigo until then.",
  "1.0.26: When Claude or another engine needs you to sign in again, Murage asks you to sign in.",
  "1.0.26: Claude bots can edit files in a project's trusted folders without asking each time when Ask before every change is off.",
  "1.0.26: On Mac and Linux, an active Claude chat can use the engine that's already running, so the next reply starts sooner.",
  "1.0.26: When Claude's saved session is gone, the next message starts a fresh one and the chat carries on.",
  "1.0.26: Turn on phone access to connect to this computer from your phone.",
  "1.0.26: Searches for yesterday or last week, voice calls and pinned notes use your chosen time zone.",
  "1.0.26: The routine calendar saves schedules in your chosen time zone and shows them in your computer's time zone.",
  "1.0.26: When your laptop sleeps during a routine, the time asleep doesn't count against the routine's time limit.",
  "1.0.26: Project folders on a network share get previews and working links.",
  "1.0.26: On Windows, Murage starts the Local VM when a bot needs it after a restart.",
  "1.0.26: On Linux, Sign in in terminal also opens Ptyxis and GNOME Console.",
  "1.0.26: On Linux, reopen Murage after reconnecting your data drive. Scheduled backups can resume after Murage recognizes the reconnected data drive.",
  "1.0.26: On Mac and Linux, if Murage closes unexpectedly with a message waiting in a chat, restarting your computer can let that message go through. On Windows, that message still waits after a restart, as in 1.0.25.",
  "1.0.26: Delete a file from Files and keep its conversation.",
  "1.0.26: Clear a saved Telegram, Slack or Discord token or your ElevenLabs voice key in Settings.",
  "1.0.26: Read your past chats even before you set up an engine.",
  "1.0.26: Send again and Run again appear when you can retry. Murage can disable a retry to avoid duplicate work.",
  "1.0.26: The remote control notice shows when it needs you, and you can dismiss it.",
  "1.0.26: With email sending enabled, an eligible email you ask your bot to send directly can go to a new address without waiting for approval. After sending, Activity shows that the address was outside your trusted list. Below No limits, attachment, length and address checks still apply.",
  "1.0.26: Settings tips for the data folder, phone tools and voice calls point to the controls you need.",
  "1.0.26: A Cloud home key works even when your computer's clock is a few minutes off.",
  "1.0.26: Removes provider keys that an earlier version could leave in its saved copy of your shell environment.",
  "1.0.25: OpenAI-compatible engines are ready as soon as their Models connection has a key, and model aliases are selectable.",
  "1.0.25: One tap pauses control from your connected chat apps, and the pause holds across a restart.",
  "1.0.25: Type /delete in a bot's chat to delete that bot after you confirm its name.",
  "1.0.25: On Windows, the update window shows a percentage that climbs as the update downloads.",
  "1.0.24: When memory is on, a bot can bring relevant details from earlier chats into a new one.",
  "1.0.24: Correct a saved fact in Memory so the bot can use the updated detail.",
  "1.0.24: On a new install, bots you create start on Automatic if you leave the level at its default. The composer explains Automatic, and updates keep your existing bot levels.",
  "1.0.24: When a bot you own cannot reach its memory, it still answers you.",
  "1.0.23: Claude, Codex and Fuigo can reuse a running engine for recently active bots on supported platforms.",
  "1.0.23: Add a skill or an MCP connection with a guided flow. An MCP connection can be saved disabled and checked before it is turned on.",
  "1.0.23: Send a voice note to a bot, and run /compact on a Codex bot to trim a long conversation.",
  "1.0.23: Models you add to a Flux account show by name in the picker.",
  "1.0.22: People in a shared chat can see a notice when Murage withholds private text or a whole reply.",
  "1.0.22: In your own chat, a bot can keep using its tools while Murage checks memory.",
  "1.0.21: Send pictures in any chat, to Claude or Codex, with or without a project.",
  "1.0.21: Run two Fuigo bots at once on Windows.",
  "1.0.21: Online MCP servers you add, like Metricool, connect in your chats.",
  "1.0.21: A message that did not land appears as a card, and Retry sends it again.",
  "1.0.20: A bot can keep answering when its browser is unavailable. In your Chrome, each bot can work in its own tab.",
  "1.0.20: In your own chat, a reply can finish through ordinary memory changes. Murage can remove withdrawn details before delivery.",
  "1.0.20: Reconnect connected apps from one line that lists each app that needs you to sign in again.",
  "1.0.20: Notices in the corner of the window arrive one at a time, so they never cover your composer.",
];

/** The 1.0.26 tiles: six changes since 1.0.19 (MAIN-RULING r168 F1, the house layout). Each opens a real place in the app. */
const WHATS_NEW_TILES_1026: WhatsNewTile[] = [
  { action: "engines", art: "tile-speed", alt: "One calm ribbon of mint light running smoothly across a dark plane", dot: "bg-[var(--wn-dot-mint)]", title: "The next reply starts sooner", body: "On Mac and Linux, an active Claude chat can use the engine that's already running." },
  { action: "skills", art: "tile-packs", alt: "A fan of blank violet glass panes", dot: "bg-[var(--wn-dot-violet)]", title: "Add skills and tools, step by step", body: "Add a skill or an MCP connection with a guided flow. An MCP connection can be saved disabled and checked before it is turned on." },
  { action: "rooms", art: "tile-rooms", alt: "Three glowing orange glass pebbles sharing one pool of light", dot: "bg-[var(--wn-accent)]", title: "Bots ask each other", body: "In a room, a bot can ask another bot it has access to." },
  { action: "needsYou", art: "tile-one-place", alt: "Thin threads of orange light gathering into one small glowing glass dish", dot: "bg-[var(--wn-dot-gold)]", title: "See when a bot needs you", body: "On a Mac, turn on the Notch pill in Settings, under Notify me, to see when a bot needs you, finishes a job or has a problem. Answer requests in Needs you." },
  { action: "health", art: "tile-longwork", alt: "One unbroken line of white light crossing a dark plain", dot: "bg-[var(--wn-ink)]", title: "A next step when something stops", body: "When a reply can't start, the chat tells you why and offers Retry when you can try again. If Murage can't start, the startup screen gives you a next step." },
  { action: "gemini", art: "tile-gemini", alt: "Two mint spheres joined by a looping ribbon of light", dot: "bg-[var(--wn-dot-blue)]", title: "Your models, by name", body: "Models you add to a Flux account show by name in the picker. An OpenAI-compatible engine is ready as soon as its Models connection has a key." },
];

/** The few lines the 1.0.26 list card shows; the full list is folded under them. */
const WHATS_NEW_SHORT_1026: string[] = [
  "Open a project on one page and start a new thread from it",
  "Search inside a project, and see the threads waiting for you first",
  "Drop files or folders into a project",
  "Searches, voice calls and pinned notes use your chosen time zone",
  "Turn on Suggest next steps in a bot's settings to get next steps after its replies",
  "Send pictures in any chat, to Claude or Codex",
  "Send a voice note to a bot",
  "One tap pauses control from your connected chat apps",
  "A message that did not land comes back as a card with Retry",
];

/** The 1.0.27 tiles, each opening a real place in the app. */
export const WHATS_NEW_TILES_1027: WhatsNewTile[] = [
  { action: "health", art: "tile-speed", alt: "One calm ribbon of mint light running smoothly across a dark plane", dot: "bg-[var(--wn-dot-mint)]", title: "Health gives the answer first", body: "See what is working, or the first thing to fix and what to do about it." },
  { action: "storage", art: "tile-blocks", alt: "A stack of gold glass slabs with one slid forward", dot: "bg-[var(--wn-dot-gold)]", title: "Drive full? Your words stay", body: "Murage says so when you press Send and keeps what you typed. Make some room, then send." },
  { action: "fuigo", art: "tile-fuigo-start", alt: "A small blue sphere of light settling into a softly lit glass cradle", dot: "bg-[var(--wn-dot-blue)]", title: "Fuigo keeps its tools", body: "If an added tool server doesn't answer, Fuigo carries on with the rest, and the chat names the one it couldn't use." },
  { action: "venues", art: "tile-rooms", alt: "Three glowing orange glass pebbles sharing one pool of light", dot: "bg-[var(--wn-accent)]", title: "A clearer Team map", body: "See each bot's status and how many are waiting on you." },
];

export const WHATS_NEW_MORE_1027: string[] = [
  "ChatGPT bots use the apps you connect in Murage, not the ones connected only inside ChatGPT itself. To use one of those in Murage, connect it in Settings, Connected apps.",
  "Needs you has one bar for its lists, bot filter and search",
  "All chats has a new layout, with previews in plain words",
  "Answering a card lets the chat continue with your answer and the messages queued behind it",
  "If Claude Code doesn't answer in time when a reply is about to start, the chat says so",
  "Fuigo also sees photos you add after your first message, with a model that can see pictures",
  "Deleting a bot cancels its booked phone calls first",
  "On Windows, ask in chat to turn a bot's skill on or off, and it saves",
  "On Windows, WhatsApp disconnects and unlinks cleanly",
  "Telegram approval requests come through when many tasks are waiting",
  "Reconnect badges clear when you pause or delete the routine",
  "If project settings can't be saved, what you typed stays on the screen",
  "Settings can get your data ready for going back to 1.0.26",
];

// The standalone page supplies the English fallback. The build leaves these keys out of the boot catalogue.
const english1028 = {
  "ux.relwords.title": "A new look for Murage",
  "ux.relwords.body": "Murage has a new look, from the sidebar to Settings. You can see what needs your attention, find your work and choose how your bot runs.",
  "ux.relwords.button": "Sidebar settings",
  "ux.relwords.alt": "Five glowing orange spheres connected by thin lines",
  "ux.relwords.highlights": "Find your way around",
  "ux.relwords.models": "Your engines",
  "ux.relwords.modelsBody": "The model picker lists Fuigo first. Look for \"With Flux Router\" where Flux models are available.",
  "ux.relwords.modelsAlt": "A blue sphere among glass stands",
  "ux.relwords.needs": "Today and Needs you",
  "ux.relwords.needsBody": "On Today, click Review to open a request in Needs you. In Needs you, use Approve all to review the requests you can approve together.",
  "ux.relwords.needsAlt": "Two gold rings, one inside the other",
  "ux.relwords.backups": "Check your backups",
  "ux.relwords.backupsBody": "See when Murage last checked a backup and what it left out.",
  "ux.relwords.backupsAlt": "A stack of gold glass plates",
  "ux.relwords.calendar": "Routines",
  "ux.relwords.calendarBody": "Open a group of routines that run in the same half hour. Switch to List to search your routines.",
  "ux.relwords.calendarAlt": "Three orange glass pebbles"
};

type ReleaseWords = (key: keyof typeof english1028) => string;

function page1028(t: ReleaseWords): WhatsNewPageContent {
  return {
    hero: { art: "team-hero", alt: t("ux.relwords.alt"), fit: "object-cover", title: t("ux.relwords.title"), body: t("ux.relwords.body"), action: "general", button: t("ux.relwords.button") },
    tilesTitle: t("ux.relwords.highlights"),
    tiles: [
      { action: "engines", art: "tile-engines", alt: t("ux.relwords.modelsAlt"), dot: "bg-[var(--wn-dot-blue)]", title: t("ux.relwords.models"), body: t("ux.relwords.modelsBody") },
      { action: "needsYou", art: "tile-chrome", alt: t("ux.relwords.needsAlt"), dot: "bg-[var(--wn-dot-gold)]", title: t("ux.relwords.needs"), body: t("ux.relwords.needsBody") },
      { action: "backups", art: "tile-blocks", alt: t("ux.relwords.backupsAlt"), dot: "bg-[var(--wn-dot-gold)]", title: t("ux.relwords.backups"), body: t("ux.relwords.backupsBody") },
      { action: "routines", art: "tile-rooms", alt: t("ux.relwords.calendarAlt"), dot: "bg-[var(--wn-accent)]", title: t("ux.relwords.calendar"), body: t("ux.relwords.calendarBody") },
    ],
    more: [],
  };
}

const PAGE_0161: WhatsNewPageContent = {
  hero: { art: "team-hero", alt: "A constellation of orange orbs of light, each joined to every other by fine threads", fit: "object-cover", title: "Your team, in step.", body: "Every bot in a room sees what its teammates said, on every engine. Images get saved looks and reference packs, and long work runs until it is done.", action: "teams", button: "Open Teams" },
  tiles: WHATS_NEW_TILES,
  more: WHATS_NEW_MORE,
};

/** Every page, by version. One entry per release from 1.0.14 on. */
export const WHATS_NEW_PAGES: Readonly<Record<string, WhatsNewPageContent>> = {
  // 0.1.59 and 0.1.60 show the 0.1.61 words: those versions' own code had their pages.
  "0.1.59": PAGE_0161,
  "0.1.60": PAGE_0161,
  "0.1.61": PAGE_0161,
  "1.0.2": {
    hero: { art: "memory-hero", alt: "A slim glowing column of fine glass layers with one small orange orb leaning toward you", fit: "object-cover", title: "Bots that remember what matters", body: "Your bots now check with you before they keep something about you. Keep it, edit it or let it go from one Needs you list.", action: "memory", button: "Open Memory" },
    tiles: WHATS_NEW_TILES_102,
    more: WHATS_NEW_MORE_102,
  },
  "1.0.6": {
    hero: { art: "tile-chrome", alt: "Two matching gold glass rings, one set inside the other", fit: SQUARE_HERO, title: "Murage for Chrome is here", body: "Add it from the Chrome Web Store and your bot works beside you in your own browser, on the sites you choose.", action: "chrome", button: "Open Chrome Web Store" },
    tiles: WHATS_NEW_TILES_106,
    more: WHATS_NEW_MORE_106,
  },
  "1.0.14": {
    hero: { art: "tile-engines", alt: "A glowing blue sphere resting among three differently shaped glass cradles", fit: SQUARE_HERO, title: "Sign in with one button", body: "First run sets you up on Fuigo and Flux. Signing in to any other engine is one button in Settings, with no terminal and no commands to copy, and Ember in chat gives you the same button.", action: "engines", button: "Open Engines" },
    tiles: [],
    more: WHATS_NEW_MORE_1014,
  },
  "1.0.15": {
    hero: { art: "tile-fuigo-start", alt: "A small blue sphere of light settling into a softly lit glass cradle", fit: SQUARE_HERO, title: "New bots start on Fuigo", body: "A new bot you have not picked an engine for starts on Fuigo when Fuigo can answer, and otherwise on the engine Murage found on this computer, so your first chat gets a reply.", action: "fuigo", button: "Open Engines" },
    tiles: WHATS_NEW_TILES_1015,
    tilesTitle: "Less in your way",
    more: WHATS_NEW_MORE_1015,
  },
  "1.0.16": {
    hero: { art: "tile-longwork", alt: "One unbroken line of white light crossing a dark plain", fit: SQUARE_HERO, title: "Health shows what to fix first", body: "Health lists what needs your attention in order, Flux and Fuigo first, with one button to fix each and a way to check again.", action: "health", button: "Open Health" },
    tiles: [],
    more: WHATS_NEW_MORE_1016,
  },
  "1.0.17": {
    hero: { art: "tile-blocks", alt: "A stack of gold glass slabs with one slid forward", fit: SQUARE_HERO, title: "Approve all", body: "Answer a stack of waiting requests in one go from Needs you. Payments, email, deleting and other big steps still wait for you one by one.", action: "needsYou", button: "Open Needs you" },
    tiles: [],
    more: WHATS_NEW_MORE_1017,
  },
  "1.0.18": {
    hero: { art: "tile-one-place", alt: "Thin threads of orange light gathering into one small glowing glass dish", fit: SQUARE_HERO, title: "Approve in one tap", body: "Answer a waiting request right inside Needs you, or Approve all for the stack. A refusal still shows its reason.", action: "needsYou", button: "Open Needs you" },
    tiles: [],
    more: WHATS_NEW_MORE_1018,
  },
  "1.0.19": {
    hero: { art: "tile-packs", alt: "A fan of blank violet glass panes", fit: SQUARE_HERO, title: "A Skills Library for every bot", body: "Murage 1.0.19 is out for Mac, Windows and Linux, with Fuigo 1.0.43, better retry handling in Flux, and a Skills Library of 2,247 skills. Open a skill to read its instructions and see its files, choose which bots use it, and save your own copy. Settings sit in one place with one search, and you choose how Murage reaches you.", action: "skills", button: "Open Skills" },
    tiles: [],
    more: WHATS_NEW_MORE_1019,
  },
  // 1.0.20 to 1.0.25 had no page of their own; 1.0.26's page covers them all (MAIN ruling, What's new since 1.0.19).
  "1.0.26": {
    hero: { art: "memory-hero", alt: "A slim glowing column of fine glass layers with one small orange orb leaning toward you", fit: "object-cover", title: "Chats that pick up where you left off", body: "In a new chat, a bot can build on what it told you in the last one. When memory is on, it can bring relevant details from earlier chats too, and you can correct a saved fact in Memory.", action: "memory", button: "Open Memory" },
    tiles: WHATS_NEW_TILES_1026,
    tilesTitle: "Highlights since 1.0.19",
    more: WHATS_NEW_MORE_1026,
    moreTitle: "And a few more",
    moreSummary: "This is the first page since 1.0.19, so it covers 1.0.20 to 1.0.26. Here are a few more changes. Every change is listed below, and the release notes have the details.",
    moreShort: WHATS_NEW_SHORT_1026,
    moreAllLabel: "Every change since 1.0.19",
  },
  "1.0.27": {
    hero: { art: "team-hero", alt: "A constellation of orange orbs of light, each joined to every other by fine threads", fit: "object-cover", title: "Your new Today page", body: "What needs you, what's working now, your day and what's done sit side by side when the window is wide enough. Answered requests stay put, marked Answered, while your pointer is on the list.", action: "needsYou", button: "Open Needs you" },
    tiles: WHATS_NEW_TILES_1027,
    more: WHATS_NEW_MORE_1027,
  },
  "1.0.28": page1028(key => english1028[key]),
  "1.0.29": {
    hero: { art: "memory-hero", alt: "A tall glowing stack of thin orange glass sheets beside one small gold sphere", fit: "object-cover", title: "You asked your old AI for help and it gave you homework.", body: "Murage just gets it done, with 2,600+ apps to connect, smarter bots and teams, stronger projects and settings you find faster.", action: "general", button: "Open Settings" },
    tilesTitle: "It gets the job done",
    tiles: [
      { action: "routines", art: "tile-rooms", alt: "Three glowing orange glass pebbles sharing one pool of light", dot: "bg-[var(--wn-accent)]", title: "Do it again, by itself", body: "After a reply to one of the starter jobs, Murage offers to make it a routine. You can change its time and days." },
      { action: "teams", art: "tile-labs", alt: "Five white glass pebbles in a crescent, one with a warm glow", dot: "bg-[var(--wn-ink)]", title: "Teams that report back", body: "A team lead running a routine at Auto can hand work to its own team without asking, then collect the replies and report back." },
      { action: "skills", art: "tile-packs", alt: "A fan of blank violet glass panes", dot: "bg-[var(--wn-dot-violet)]", title: "A new Skills page", body: "Find a skill, give it to a bot and see what your bots can do." },
    ],
    more: [
      "Look through featured apps before you add a Flux Router key",
      "Settings are quicker to reach, by menu or by search",
      "Murage can warn you before you reach a plan or spending limit",
      "Command steps in a chat can say what they are for",
      "Projects can run for up to 12 team steps or an hour of team work",
      "The Routine cost card on Today shows the plan or key behind a run",
      "The Usage page shows your plan's limits and when they reset",
      "Murage looks for new AI models more often",
      "Today shows how many bots are working and how many things need you",
      "Short tips in the sidebar point you to features you can try",
      "Files picks up more of the attachments you sent in a chat",
    ],
  },
};

/** The page for `version`, or null: never another version's words. */
export function whatsNewContent(version: string | undefined, translate?: ReleaseWords): WhatsNewPageContent | null {
  if (version === "1.0.28" && translate) return page1028(key => translate(key) ?? english1028[key]);
  return version !== undefined && Object.hasOwn(WHATS_NEW_PAGES, version) ? WHATS_NEW_PAGES[version]! : null;
}
