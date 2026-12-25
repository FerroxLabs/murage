# Smoke test for every release

On the packaged app of the exact release sha, the signed file people will download, before it goes to anyone. At most 45 minutes per
system. The three systems run at the same time. Any FAIL stops the release until it is explained. NOT-RUN is never a pass: it is written
on the yes page with its reason.

**Never on an owner's own data.** The script makes its own home, and starts the app without the variables that lead to a real one (every engine folder of `SIGNIN_ACCOUNT_ROOT_KEYS` in `server/engine-signin-recipe.ts`, `CODEX_SQLITE_HOME`, `XDG_*`). The sign-ins belong to the test account of that computer.

## What you need
- The signed package and its sha256 from the release run; the previous public version for that system.
- A checkout of the release sha with `node_modules`, and Node 24.
- The canary computer of that system, signed in with the test account to Claude, Codex, Gemini, Fuigo, OpenCode, Grok and Antigravity.
- A phone with the Murage app (one phone for all three systems).
- 25 GB free (the update journey at real size needs 12 GB of it). An evidence folder outside the checkout: `EV=<folder>/<system>-<sha10>`.

## Part A: the script (about 25 minutes, nobody needed)
Start all three; they use different homes. A3 may run beside A2.

| Step | Command | Expected | Saved in EV |
|---|---|---|---|
| A1 the file is the right one | Windows `kit-1026/win-canary-1026.ps1` row W0; Mac `codesign --verify --deep --strict`, `spctl -a -vv`, `xcrun stapler validate`; Linux `sha256sum -c` | signature valid, sum equals the release run's | the output |
| A2 the journeys | `node scripts/journeys/journeys.mjs --app <binary> --old <previous binary> --out $EV/journeys` (Linux without network: `container.sh`) | one line `JOURNEY <name> PASS` for each, exit 0 | per journey: screenshots, app log, which requests the engine got, notes |
| A3 real engines | `SHA=<sha> node scripts/release-canary/real-engine-canary.mjs <package> $EV/engines` after the same with `--preflight` | `5/5 engines passed`: answer, approval card, words into a running turn, Stop, answer after Stop | a receipt per engine, counts only |

What A2 does, on made-up data and a scripted model behind the real app and the real Fuigo engine:

| Journey | What must be true |
|---|---|
| longanswer | 3000 rows arrive in order, once, on the screen and after a restart |
| stop | Stop cuts the engine off, the stopped line never runs again, the next message is answered |
| crash | open for a minute or two, then killed in the middle of an answer: nothing of it lives on, it opens again, the owner's line is there once, the next message is answered. NOT-RUN on Linux and Windows when its watcher process was not met before the kill (the Mac app starts none) |
| several | three bots answer at once: each answer in its own chat, nobody else's words in any request |
| offline | the model is gone and comes back: the owner is told, no line lost or doubled, Retry answers the line once |
| approval | Automatic runs an ordinary command once; Ask runs nothing before the press; "Don't run" never runs it, "Run" runs it once |
| update | the previous version's data at real size (`--rows 2000000`: 5.6 GB, 17 minutes, most of it making the old lines; `--rows 100000`: 2 minutes): every old line and memory there, chats usable; then the step back, the previous version opens it, and forward again |
| backup | backup with a new key, data folder lost, restored: every line back |
| phone | paired by the code, reads the chats; removed: refused at once |
| forget | the forgotten word is in no later request, also after a restart |
| deleteall | "Delete all" in Archived bots takes the archived ones only, after the typed words, and not one line of the others |
| attach | a chosen file is named to that bot's engine only, stays untouched, and is in the chat after a restart |
| room | the asked bot answers, in the room only; what the owner told one bot alone reaches no other bot's engine |
| routine | a one-time routine runs once, also after a kill and a restart; one still to come survives the kill and runs once |
| sleeping | the app stands still for a minute in the middle of an answer: one line, one answer, the next one works (not on Windows: B8) |
| fulldisk | the drive is full: the owner is told, the words stay in sight, and go out once when there is room (needs a small drive, `JOURNEY_SMALL`) |

## Part B: a person (about 15 minutes, on the same computer, after A2)
A script can't judge these, or needs a real account, a second device or a real desktop. Tick each and take the named picture.

| Step | Do | Expected | Picture |
|---|---|---|---|
| B1 install | open the downloaded file by double click, as an owner would | no warning about an unknown maker; Murage opens; Terms once | first window |
| B2 real sign-in | sign in to Flux from Settings; then sign out and in to one other engine (another one each release: Claude, Codex, Grok, Antigravity, own key) | a real answer to "hello" after each | the answer |
| B3 Grok and Antigravity | one message to a bot on each | an answer | both |
| B4 browser | ask a bot to open a public page in the built-in browser, then in its own window, then with My Chrome | it names the page's title each time; My Chrome asks once | each mode |
| B5 computer use | ask a bot to open the system's text editor and type one line | the line is there | the editor |
| B6 email and apps | from the test mailbox, send one mail to the second test address; read one item from one connected app | arrives once, at that address only | the received mail |
| B7 phone | scan the code, send one line, answer an approval, make a 1-minute call; then remove the phone on the computer | all work; after removal the phone says it is not connected | phone screen after removal |
| B8 edges | pill, dock and tray: open, click, close; put the computer to sleep for 2 minutes and wake it, then send a line | they open and close; an answer after waking | dock and tray |
| B9 the real update | on an installed previous version press Download, then Restart to update (after the internal ring is live) | the new version opens with the same bots and chats | About page |
| B10 uninstall | the system's own way: Settings > Apps, drag to Bin, `sudo apt remove murage` (Linux: `uninstall-linux.sh <deb> $EV/uninstall` as root in a throw-away container does it by script) | the program is gone and nothing of it runs; the data folder is still there | the list of what is left |

## The verdict
Write `$EV/RESULT.md`: sha, sum of the file, start and end time, one line per step with PASS, FAIL or NOT-RUN and the reason. Give the folder's
path on the release board. If the clock passes 45 minutes on a system, stop, and say which step took the time.
