# Memory in Murage

Murage includes managed memory: durable records, source history, scoped retrieval and owner controls. A new installation starts in Capture and recall; an installation that already has a memory setting keeps it. It belongs to the application rather than to a particular engine.

## Follow a saved note

Open the remembered line under a reply and choose **Inspect memory** to see that version. Saves on the same reply share a line. Each reply with an eligible save gets its own line. For a note managed by a bot, **Memory settings** opens that bot’s editor.

After you forget a note, Murage may show similar lines. Tick only the lines you also want to forget. **Keep them** leaves those lines alone.

On the desktop, open **Bot settings → Memory → Start fresh for this bot**. Review what will change before confirming. New conversations start clean. Deleted and withdrawn information stays hidden.

## Read a step in a chat

Open the steps under a reply to see what the bot was doing. A command can show the bot’s own explanation. If the engine sent none, Murage names the action or program. Open the row to check the command and its result. **Review** takes you to the existing approval card.

A private step’s explanation, command, file name and output are kept together in memory. Forget clears these details across chats. They can also disappear when Murage restarts or needs the space. The step can still show its kind, result and elapsed time.

## Enable it

Open **More → Team map → Manage memory**. A bot's settings also provide a filtered memory view. Workspace administration is available to the local desktop owner; a remote session does not gain those controls.

| Mode | What happens |
|---|---|
| Off | No new capture or Murage-provided recall. Retained data stays on disk. |
| Capture only | Capture and local processing run, but memory is not added to agent turns. |
| Capture and recall (default on a new installation) | Capture, processing, scoped context and supported memory tools are enabled. |
| Paused | Retain data and incoming source capture; stop the worker and injection. |

Start with the conversations and audiences you want to retain. Excluding a conversation retires its eligible sources; removing that exclusion does not silently bring retired history back.

## Choose local retrieval

Keyword retrieval searches the local index. On Apple Silicon and Intel Macs, Windows x64 and Linux x64, you can also download the pinned local embedding model from **Local model** to enable semantic retrieval. Murage checks its size and hashes before use; inference does not silently download model files.

Intel Macs run the same pinned model on ONNX Runtime WebAssembly, because the pinned native runtime ships no Intel Mac binding. The model files, their size and hash checks, pooling and normalisation are the same; only the executor differs. The same WebAssembly runtime takes over on any machine where the native binding fails to load. It is slower, so indexing a large memory takes longer, but indexing runs in the background one record at a time and a search during a turn never waits behind it.

Missing or unusable embeddings are reported as degraded keyword recall. An invalid or oversized required pin can block dispatch rather than silently lose an important owner constraint.

## Search and what a reader cannot read

Search checks each result with the same rule `memory_get` uses. A record the reader cannot read is never shown.

- Results that score the same are ordered by record id, then version, so the order never depends on how the index or its cache happened to hold them.
- When a search scans more records than the index keeps in memory at once, it scans on in chunks inside its time budget. It offers a next page only if a record the reader may read lies past where the scan stopped.
- The index filters candidates by scope and eligibility. Search then checks access to each candidate, including the records it depends on. A search that runs out of time says its answer is partial and never offers a page past records it did not check.
- Page cursors are opaque, expire after ten minutes, and work only for the reader they were given to. They hold no per-reader state, so one reader's searches cannot use up another's.
- Coverage ("everything you may read was searched") ignores records the reader may not read. Bounds on work remain: a search reads up to 1,000 ranked candidates per list, up to 1,024 records that have no vector yet, and up to 1,024 records past a stopped scan, before it stops checking. When every record inside a bound is refused and more lie beyond it, the search reports coverage as incomplete rather than guess.

Bot recall uses word frequency in the reader’s scopes to choose search terms. For narrow searches, rarer words carry more weight. When the complete list fits on the first page of 50 candidates and access checks finish, recall counts only readable matches to weight those words. Otherwise it uses the original scope counts. Records later refused can therefore affect term selection, the order of readable results and which ones fit in the answer. The separate full-text helper uses shared BM25 statistics.

## Review what is remembered

Open the line under a reply to see what the bot kept. **Change** opens the words for editing. Saving the same words leaves the version alone. If another window saves different words, compare them with your draft. **Cancel** keeps the newer words. **Save** submits your draft against the version shown.

**Undo** takes back a newly learned memory. After a correction, **Archive memory** puts the current version away. **Put back** restores that version. A source archived by Undo stays archived.

Search by audience and status, then **Inspect memory** to see its text, exact version and source excerpts.

- **Approve** a candidate after reviewing it.
- **Correct** a record to create a new version.
- **Pin** an important constraint. Unpin it before archiving.
- **Share** by creating an approved copy for the selected audience.
- **Archive** material you no longer want active. Sources remain available for historical retrieval.
- **Forget** a source or record to invalidate dependent material and exclude it from future recall. When you forget a saved record, Murage looks for matching lines in saved records and bot notebooks. A short line such as a name must match the whole line. Murage also removes a quote within a longer line if the quote has at least four words and 20 characters, or 12 characters in a script such as Chinese, Japanese or Thai. Other details on that line stay. A pinned note containing the quote stays pinned. Check the bot's notebook for the same fact in other words. A matching line in an unrelated chat stays available to you and your bots. If a notebook cannot be updated, Murage leaves the line out of prompts and tries again at startup.

If a bot could still write the words back, Forget stays unfinished. Open **Settings → Memory** and choose **Try again**. If Murage says an earlier chat may still be writing, save your work, restart your computer and open Murage as soon as it starts. Restarting the app alone may leave the earlier chat running.

You can still read a reply after you use Forget. When Murage can confirm that your bots no longer see the reply, it shows “Bots no longer see this reply: you chose to forget it.” If memory is unavailable, the chat still opens, but the notice may be missing.

Scopes cover bots, conversations, rooms, teams, projects, workspace knowledge and selected preferences. A folder path or matching name is not automatically permission to access another audience. Sharing requires an owner decision; separate installations do not automatically synchronize memory.

**Review as skill** starts the existing `/learn` review workflow for an eligible bot with access to the source. It does not automatically install a skill. This explicit action can use the selected bot's model.

When cleanup can't finish after you delete a chat, Murage tells you what remains. If you repeat Delete after a restart, Murage still shows the cleanup warning until it can confirm local cleanup finished. It keeps a file if it cannot check whether another chat uses it. If another program keeps its files open, close the program named in the notice and choose **Finish now**. If Murage could not check whether the program is open, **Finish now** checks again. Murage also tries again at the next start.

If Murage stops while deleting a project room, it checks the saved room list and the deletion record at startup. It finishes a confirmed deletion without making another copy of your chats. After you delete a project and at startup, Murage checks project recovery copies older than seven days. It removes a copy only if all its projects have confirmed deletions and it can account for the other conversations. If removal fails, Murage tries again at the next start. Forget still lists any remaining copies that may contain your words.

## Import existing notes

Use **Import existing notes** to preview selected bot notebooks, topic files or a team brief. Confirm the reviewed contents before importing. Bot imports begin private and are labelled as unverified imports; original Markdown files remain intact. Changed files and disallowed links are rejected instead of importing different contents from the preview.

## Local storage and provider processing

Authoritative records and source history live in the installation's SQLite database; the search index is derived and rebuildable. Local indexing and embeddings do not require a paid extraction model.

Optional model-based extraction is **off by default**. It requires an explicitly selected eligible API instance and runs with bounded requests and no tools. It produces candidates for review, not automatically authoritative facts.

When recalled context is sent to a hosted engine, that provider processes it. Optional hosted extraction also sends its selected input to the configured provider. **Forgetting cannot retract content already delivered to an external provider.** Model usage remains subject to your account and provider charges.

Memory scope controls govern Murage's own disclosure. They do not sandbox an independently running process with filesystem access under your operating-system account, and they do not grant an agent new tool permissions.

## Backups and recovery

Use Murage's installation backup and reviewed restore flow. Backups retain authoritative memory and deletion history; indexes can be rebuilt. Restoring into an existing installation merges its destination deletion ledger before activation. A fresh installation cannot infer deletions absent from its backup and requires owner review. Restored memory remains paused until reviewed.

When you restore an older backup, Murage updates the extracted copy before installing it. The backup file stays unchanged. If the backup needs a newer version, update Murage first and try again.

After a restore, look above the message box for unsent replies. If you asked Murage to forget the line you quoted, your reply stays there without the quote. If Murage can’t check the Forget record, you can still read your words on your desktop. In either case the message stays unsent. Choose **Dismiss** to remove it.

Preserve a verified backup before migration or recovery. Do not open a migrated memory database with an older incompatible build or delete recovery markers to bypass review. For a reversible feature change, select Off or Paused in the compatible version.

### Going back to 0.1.53 after the memory upgrade

The first start of 0.1.54 or later upgrades the memory tables inside `messages.db` (schema v1 to v2). Before it does, it writes a consistent copy of the untouched v1 file to `messages.pre-memory-v2.db` next to `messages.db` (mode 0600). If that copy cannot be written, the upgrade does not run and startup stops with `MEMORY_SCHEMA_SNAPSHOT_FAILED: <reason>`; free the space or fix the permission and start again. The copy is left out of installation backups and is never deleted automatically; remove it yourself once you are sure you will not go back.

A 0.1.53 build refuses to start on an upgraded `messages.db`. To reinstall 0.1.53 and keep everything you did since the upgrade, first go through Murage 1.0.2 (see [Going back to 1.0.1 or older from a later version](#going-back-to-101-or-older-from-a-later-version)), then run the downgrade step from 1.0.2's install with Murage fully quit (it takes the same exclusive lease as the app and refuses while Murage is open):

```sh
# macOS
ELECTRON_RUN_AS_NODE=1 /Applications/Murage.app/Contents/MacOS/Murage \
  /Applications/Murage.app/Contents/Resources/server/installation-recovery.js \
  memory-downgrade --data-dir ~/.murage
# macOS or Linux with Node 22+: node <Resources>/server/installation-recovery.js memory-downgrade --data-dir <data dir>
```

On Windows, in PowerShell. The resources folder has to be named, or the step can refuse after you answered a skill change:

```powershell
$app = "$env:LOCALAPPDATA\Programs\Murage"
$env:ELECTRON_RUN_AS_NODE = "1"
$env:MURAGE_RESOURCES_PATH = "$app\resources"
& "$app\Murage.exe" "$app\resources\server\installation-recovery.js" memory-downgrade --data-dir "$env:USERPROFILE\.murage" | Out-Host
Remove-Item Env:ELECTRON_RUN_AS_NODE, Env:MURAGE_RESOURCES_PATH
```

A later version's command always needs a target, for example `--to 16`, right after the data folder.

It prints `{"ok":true,"operation":"memory-downgrade","status":"downgraded","from":10,"to":1}` (or `"already-v1"`). This step keeps your chats and memory rows. It removes the learning history, the bot-learning rows, the extra details on memory rows and the learning policy settings; a later upgrade does not bring those back, apart from which bots have learning paused and what learning uses, and it works out new details for each memory row from the row's kind and state. A later upgrade rebuilds the indexes and other tables Murage derives from your chats and memory. The step also removes records Murage 1.0.1 does not know: handoffs a bot already passed to its engine are recorded as interrupted, and other waiting handoffs go back to `delegations.json`. Some bots may start a fresh session with their engine. The next 0.1.54 start upgrades the memory tables again. Make a backup before this step if you may want the removed information back. Restoring `messages.pre-memory-v2.db` over `messages.db` by hand is the alternative, but it loses everything after the upgrade; if you do that, delete `messages.db-wal`, `messages.db-shm` and `memory-index.db` first so nothing stale is replayed (the index is rebuilt).

### When the disk is almost full

- **Murage opens on an almost full disk.** With less than 128 MB free it opens read-only: you can read and export your chats, and Murage says that the disk is almost full and what to do. Nothing is deleted to make room. Changes, deleting a chat among them, wait until there is room. The desktop app and a Cloud home look for it every 15 seconds and take changes again by themselves; a server you start yourself needs a restart. Work an earlier start left unfinished, a Forget among it, is finished at the next start with room.
- **An update that has to change the memory tables waits for room.** The app opens without memory until then ("Your disk is almost full, so memory is set aside for now. Nothing was deleted."), also when the disk fills while the tables are being changed; that change is undone whole. Forgetting something and deleting a bot, a room or a chat wait with it: Murage says so and changes nothing. The next start with room makes the update; the desktop app and a Cloud home restart for it by themselves once there is clearly more room and no answer is being written.
- **If a full disk prevents a reply from starting, the chat or room tells you.** For a routine, look in its conversation. For a hand-off, look in the receiving bot’s chat. Free some space and the conversation will work again within a few seconds. You can leave Murage open. A reply already in progress can still arrive when there’s space. If the AI may already have received a room message, Murage tells you and does not send it again. A spending pause keeps its own explanation. Stopping a reply clears its temporary disk notice in open windows once space returns. You can still read saved messages when you switch rooms. If a team goal stalls, the room is free once the engine closes. Murage updates the goal card when there’s space again. The wait for space uses no project work minutes.
- **Background indexing of long chats pauses** while less than 256 MB is free, writes one line about it in the log, and goes on by itself when there is room. A chat something needs now (you open it, or memory or a project summary reads it) is still prepared, until 64 MB is left.
- **A message to a bot that cannot be saved is not sent.** If Murage had already taken it in when the disk filled, it stays in the chat as "Not sent" with **Send again** and **Dismiss** as soon as there is room to write that, also after a crash or restart, and only **Send again** sends it. If Murage closed while it was already handing the message to the bot, the next start says instead that it may not have reached the bot, and does not send it again by itself. In a room, a waiting message that was being started when the disk filled or Murage closed is shown as "Not sent" at the latest at the next start, and never goes out by itself. If it could not be taken in at all, there is no such entry in the chat: your words stay in the message box, a line there says that the disk is almost full, and nothing goes out until you press Send again. That sends the message once.
- **To remember a refused message without new disk space**, Murage keeps a 64 KB file beside the data folder (`.<data folder name>-refused-sends`). It holds random ids, never your words. If that file cannot be written either, Murage says that it could not confirm whether the message was sent, and a restart may then send it. If the file cannot be read at a start, messages that never got an answer are shown as "Not sent" instead of being sent.
- **A message the bot already has** is never shown as "Not sent". Its line is written into the chat when there is room. If Murage closes before that, the next start writes the line and says that it may not have reached the bot.
- **A second message sent while the bot is working** goes into the answer the bot is writing. If the bot refused the message before taking it, Murage sends it once as a message of its own. If the answer breaks off and Murage cannot tell whether the bot acted on your message, its line says that it may not have reached the bot. Only you can send it again. The same happens if Murage closes in the middle of that answer. If you press Stop, or type "stop", a message that went into the stopped answer ends with it and is not sent later. If the Stop itself could not be finished, Murage says so and keeps the message. If Stop catches the message waiting to start its own turn, it and any messages being prepared with it stay under Not sent, in order. You can resend or dismiss each one. A message you write after Stop waits for a new turn.
- **Send again after a restart, for a message sent from a phone:** Murage no longer knows which phone sent it, so the button cannot send it. It puts your words into the message box instead, and you send them from there. The "Not sent" entry stays until you dismiss it.
- **Going back to Murage 1.0.26 or older:** those versions do not read this file. Use Settings → About & updates (or the Help menu) to prepare first: it moves the refusals into your chats, so that version shows "Not sent" and does not send them. A "Send again" that was still waiting is held the same way, and so is a room message that Murage was just starting when it closed. A second message that was to be sent once more is held as "Not sent" too, and one that may not have reached the bot keeps its line that says so. If Murage cannot read that file or cannot save this, preparing stops before anything is changed: free up some disk space, open this version again, then prepare again. If you install the older version without preparing, it may send such a message when it starts.

### Upgrading to 0.1.62 (memory schema v2 to v4)

Going from 0.1.61 to 0.1.62 upgrades the memory tables in `messages.db` straight from v2 to v4 in one step, after one full copy: `messages.pre-memory-v3.db` (a v2 file, so a 0.1.61 reinstall can use it). No second copy is taken. A development build that stopped at v3 gets `messages.pre-memory-v4.db` instead.

- **Disk space is checked first.** Murage needs the size of the copy plus about 10% (at least 64 MB) of working room. If the disk is short, nothing is written, `messages.db` stays at v2, and a start-up screen says how much to free; free it and open Murage again.
- **A full disk part way through** removes the partial copy and leaves `messages.db` at v2 (the upgrade is a single transaction). The copy is written as `<name>.partial` and renamed only when whole, so a copy cut short by a quit or crash is never mistaken for a finished one.
- **It can take a minute on a large history.** While it runs Murage shows "Upgrading your memory" with progress read from the growing copy, and the start-up wait is extended for as long as the upgrade reports it is running (capped at 30 minutes). Closing that screen quits Murage and stops the upgrade; nothing is changed and the next start begins it again. If the 30 minutes run out, Murage stops the upgrade the same way and says it could not finish.
- **0.1.61 and earlier cannot open a v4 file.** They stop on `MEMORY_SCHEMA_UNSUPPORTED` and show the generic "Murage couldn't finish starting" recovery page. To go back, go through 1.0.2 (see [Going back to 1.0.1 or older from a later version](#going-back-to-101-or-older-from-a-later-version)), quit Murage, and run 1.0.2's `memory-downgrade --data-dir <data dir> --to 2` (the command above), then install 0.1.61. Restoring `messages.pre-memory-v3.db` by hand also works but loses everything since the upgrade. Before you start 0.1.61, move `messages.pre-memory-v3.db` (and any `messages.pre-memory-v3.db.partial`) out of the data folder: 0.1.61 does not know those names, and its backups pause with `BACKUP_UNCLASSIFIED_COMPONENT` until they are gone. The same applies if 0.1.62 could not finish the upgrade and you go back to 0.1.61.
- **A file from a newer Murage** (a memory format above 4) is refused with `MEMORY_SCHEMA_NEWER`: install the latest version, or step back through 1.0.2 and run its `memory-downgrade --to 4` first.
- Once you are happy with 0.1.62, you can delete `messages.pre-memory-v3.db` (and `messages.pre-memory-v2.db` / `messages.pre-memory-v4.db` if present) from the data folder. They are never deleted automatically and are left out of backups.

Memory is verified for ordinary interactive use. Sustained high-throughput ingestion and continuous-search saturation tuning remain deferred; it is not a promise of unlimited recall capacity or perfect model answers.

### Going back to 1.0.1 from 1.0.2

Murage 1.0.2 upgrades memory to schema v10, and Murage 1.0.1 (which reads up to v6) will not open a `messages.db` above v6 (`MEMORY_SCHEMA_NEWER`). To go back, choose **Help > Prepare to reinstall Murage 1.0.1…** in the 1.0.2 app and press **Prepare and quit**. That is the one step: Murage closes, steps the memory database down to v6, and tells you when to install 1.0.1. Chats and memories stay; details only 1.0.2 uses are set aside, and the next start of 1.0.2 brings them up to date again. Handoffs your bots queued for a teammate that have not run yet are written back to `delegations.json`, the file 1.0.1 reads, so 1.0.1 runs them; if you come back to 1.0.2 first, or later, 1.0.2 brings them in once and none runs twice. A handoff that had already started is not handed on, because 1.0.1 could not tell and would start it again.

If the menu item is not available, run the same step by hand with Murage fully quit, using the command above with `--to 6`:

```sh
ELECTRON_RUN_AS_NODE=1 /Applications/Murage.app/Contents/MacOS/Murage \
  /Applications/Murage.app/Contents/Resources/server/installation-recovery.js \
  memory-downgrade --data-dir ~/.murage --to 6
```

### Going back to 1.0.17 from 1.0.18

Murage 1.0.18 keeps memory at schema v13, the same as 1.0.17, and adds a few parts 1.0.17 does not know: an index on the source stamps, the chats preview tables, and the card and spoken-reply tables. 1.0.17 stops on `MEMORY_SCHEMA_UNSUPPORTED` while they are there. To go back, quit Murage fully, run this version's command with `--to 13`, then install 1.0.17:

```sh
ELECTRON_RUN_AS_NODE=1 /Applications/Murage.app/Contents/MacOS/Murage \
  /Applications/Murage.app/Contents/Resources/server/installation-recovery.js \
  memory-downgrade --data-dir ~/.murage --to 13
```

It prints `{"ok":true,"operation":"memory-downgrade","status":"downgraded","from":13,"to":13,"removed":[...]}` (or `"already-v13"`), where `removed` names each part it took away. It may also print `phoneCallsPreservedAt`, a private copy of your phone call history kept beside the data folder. Only the parts 1.0.18 added leave. Your chats, memories, source stamps, phone history, bot calls and everything else 1.0.17 has stay as they are, and the next start of 1.0.18 builds the removed parts again. If something is still under way, the command says so and removes nothing. Before it checks, it marks a spoken reply that a crash left half sent as interrupted, the one write it makes first. That covers a phone call in progress, a message still waiting to send or restore (from a phone too), a spoken reply or a card post still waiting, a card's result still on its way to its project, a hand-off waiting for you, or a hand-off reply not yet in its conversation. Let it finish, or send, dismiss or cancel it in 1.0.18, then run the command again. Every `--to` target makes these same checks before it changes anything. Use `--to 13` for 1.0.17. The lower targets are for going back to 1.0.6 or older, and they also remove parts that 1.0.17 keeps.

If the step stops before it finishes, run the same command again (`memory-downgrade --data-dir <data dir> --to 13`). Until it completes, opening 1.0.17 shows the "Murage couldn't finish starting" page, and the log names `MEMORY_SCHEMA_UNSUPPORTED`. If the stopped run had already made its private copy of your phone call history, that copy stays in its own folder beside the data folder (its name starts with `.murage-phone-calls-preserved-`) and the second run makes another.

### Going back to 1.0.1 or older from a later version

A step to 1.0.1's memory format or older belongs to 1.0.2's own command, so a later version's `memory-downgrade` takes `--to 7` to `--to 16` (`--to 16` is the step back to 1.0.27 or 1.0.26: both read the data as it is, so it only finishes a Forget that was cut off before the bots' notebooks were cleaned and, on Windows, takes answered skill changes out of the queue 1.0.26 cannot save with them in it; `--to 15` is the step back to 1.0.25; `--to 14` is the step back from 1.0.25 to 1.0.24: its notes go to the bots' notebooks and its core file leaves) and always needs a target. Asked for anything older, or for no target, it changes nothing and names the route:

1. **Create a backup in the version you are on, before the first step.** Murage 1.0.1's backup and restore tools can't read your data after these steps. Your backup from this version restores in this version.
2. Quit Murage and run this version's `memory-downgrade --data-dir <data dir> --to 10`. From 1.0.25, if the data folder has a `memcore` folder, run `--to 14` first: until then every older target stops with `MEMORY_STEP_BACK_TO_1024_FIRST` and changes nothing.
3. Install 1.0.2.
4. In 1.0.2, decide any hand-off that is waiting for you (Send again or Dismiss), then choose **Help > Prepare to reinstall Murage 1.0.1…**, or run its `memory-downgrade --to 6` with Murage fully quit.
5. Install 1.0.1.

Chats and memories stay through these steps; details only the later versions use are set aside.

### Fuigo memory ownership

Murage owns persistent memory for Fuigo turns and always launches its private ACP process with `--no-memory`. Murage memory being off does not activate a second engine store. This does not change standalone Fuigo defaults, edit user configuration, delete existing memories, or disable ordinary conversation history.
