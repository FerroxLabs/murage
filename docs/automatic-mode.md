# Full access

Murage starts in Full access. Your bots read, write and run things in their own folders and on your computer without stopping
to ask you first.

## When Murage asks

At every level, Murage normally asks before a wipe it recognizes, such as deleting your home folder,
a system folder or a whole disk, but it can miss some.
An ordinary folder can be deleted without asking at Full access and No limits.

At every level Murage refuses a payment it can recognize after the bot reads outside content, such as a web page, an email or a
downloaded file, or when someone else requests it.

In Murage's browser, your bot hands you a final pay button it recognizes, so you press it yourself. The exception is your own
No limits turn when nothing outside was read.

Below No limits, Murage also asks before these actions:

- Any other payment it can recognize
- Messaging someone new, or someone other than you
- Posting where other people will see it

An email you ask for can go to a new address without a card.

At No limits, actions can run without asking. The wipe check pauses only for signs of a wipe, such as erasing a disk or your home folder.

## Ask first

To be asked more often, click the arrow next to the level under the message box and choose Ask first.
At **Auto** or **No limits**, or in a routine’s chat, click the level itself to open the menu.
In a routine’s chat, your choice applies to the routine.

In a regular chat, clicking **Full access** switches to **Ask first**. Clicking **Ask first** switches back to
**Full access** and may ask you to confirm.

To start new chats at **Ask first**, choose it in **Bot settings → Permissions → Level for new chats**.
Both menus also offer **Auto** (asks more often than Full access) and **No limits** (asks less often).

## Running a project script on Auto

When a routine asks to run a Python script, check the command and folder. Choose **Run once** to allow just
this request. Choose **Run without asking from now on** for a command you trust, including after this routine
has read your connected Gmail. Each fixed command needs its own approval. Choosing **Run once** still lets
you save the command on a later run. You can tell saved versions apart by their approval dates in the
routine editor or bot settings.

For the desk commands that run `"$HOME/RebelTradingDesk/go.py"`, the folder on the card is the desk in
your home folder. A scheduled run can start in a different working folder and keep the approval.
Review `start`, `check` and `finish` separately. Changing the home folder in the command requires review.

If the card says the script uses a private copy of Python in this bot’s folder, your choice also covers that
copy and its libraries. A file added, removed or changed there requires another review. This includes
compiled files (`.pyc`) that Python may create the first time it runs. An empty cache folder is fine.

That choice applies only to this routine, engine, folder, exact command and version of the script. The version
includes the Python files the script can load from its own folder, so changing or adding one also asks again.
If the script loads code in a way Murage can't follow, you can only approve it once at a time. Examples are
starting another program, using an installed package, changing where Python looks for files, or loading files
from a folder without an `__init__.py` file. Before **Run once** starts the script, Murage checks these files
again. If one changed, or there are too many to check, the script doesn't start.
If anything in the choice changes, review the new request. Other
outside text, such as a web page, can still make Murage ask.
If Codex adds a new file after reading mail, Murage asks before running the script on this and every later
run in that chat unless the file is `inbox/mail-list.json`, `inbox/<id>.txt` or `journal/YYYY-MM/<id>.md`
(IDs use English letters, digits, hyphens or underscores, and journal names exclude AGENTS, CLAUDE and GEMINI).
The run may correct those files again as long as they still hold what this routine wrote.
After reading mail, Murage also asks when it sees any file written beside the script, or in a folder below it.
The folder you chose for the bot does not make Murage ask by itself. A file from outside in it still can.
If the bot or routine is set to Ask, you can only approve the script once.

Murage cannot see what the script does inside or every file it opens. The script can change or delete
files. Check the script and the files it uses before granting permission.

## Reviewing a new bot

If a bot is waiting for activation, open **Needs you** on your computer. Choose **Review** beside its name to read its setup and any waiting work. **Activate** makes the bot available for chat. Approve all cannot activate a bot.

## Upgrading

If you used Murage before this version, nothing changed: every bot keeps the level it had, and you will not see the first-run notice above the message box.

## Open chats

After choosing Auto for a bot, check the number of open chats shown in its level settings.
**Apply to my open chats** moves those eligible Ask chats to Auto in one click.
Chats already at a higher level keep it. Busy chats can be reviewed again after they finish.
If the list changes before you click, check it again. Full access and No limits still have a confirmation step.

When reporting a problem, open **About & help** and choose **Copy version**.
The short code after the installed version identifies the build when its revision is available.
