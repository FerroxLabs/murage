# EmberBot Markdown

EmberBot Markdown is Murage's portable bot and team playbook format. New exports
use a filename such as `research-team.emberbot.md` and YAML frontmatter beginning
with `emberbot: 1`. The file includes the team definition and readable sections
for activation, mission, outcomes, connections, roles, coordination, and completion.

Import the file through Library → Import to preview its members and requirements
before adding it. Importing does not grant credentials, permissions, or spending
authority. Files using the earlier `botmrr: 1` marker remain supported; a document
must use only one format marker. Existing JSON and ZIP package imports still work.

A repository-root `EmberBot.md` is recognized by the GitHub importer. Direct links
to other Markdown filenames are also supported. The Markdown marker does not
change the underlying `murage.package` version 1 definition.
## Ready-made routines

Choose a ready-made routine to put it on your current Chief. It starts paused.
You can try it once, see its report and cost, then turn on the schedule. A
manual run uses the selected engine as usual. Missing apps do not prevent
installation. If the Chief cannot check any source, the run explains why.
The morning routine shares the existing day watch, including a changed time
or pause. An existing automatic day watch keeps its schedule.

In version 1 JSON and EmberBot Markdown, keep the routine's ordinary `agent`
and `enabledAfterInstall: false`. These optional fields extend a routine.

| Field | Meaning |
| --- | --- |
| `for: "chief"` | An explicit single-routine install uses the current Chief. Ordinary team imports keep the package's fallback bot. |
| `ask` | Up to three entries such as `{"key":"topic","question":"Which topic?","default":"Travel"}`. Use `{{topic}}` in the instructions. Answers are quoted data and expand once. |
| `carryLastReport` | Start a recurring run with up to 2,000 characters from the previous eligible report. |
| `without` | Map declared app slugs to one-line alternatives, such as `{"gmail":"Use the calendar alone."}`. |

Older JSON and Markdown readers ignore the four fields. Older ZIP readers
reject unknown fields, so share JSON or Markdown with those versions.

The desktop can preview templates with `GET /api/routines?readyMade=1` and
install with `POST /api/routines`. For example, a card can submit
`{"readyMade":"morning-brief","answers":{"time":"08:15"},"sources":[{"app":"gmail","accountId":"work"}]}`.
Use the account ID shown by the inventory. Send `sources` to
`PATCH /api/routines/<id>` to replace the selection, or `[]` to clear it.
A ready-made routine you add opens no connected app until you choose its
accounts. Its first run asks for them once and otherwise uses only public
topics and the notes you give it. Only a morning watch that starts when
you connect Gmail or press Turn on, or one you had before, already uses
your connected apps. It does so until you pick sources.
A missing account stays disconnected even if another account is available.
For a shared definition use `POST /api/teams/import?routine=<key>` with
the version 1 JSON document and optional top-level `answers`. The usual
package review applies. Run once with `POST /api/routines/<id>/run` and
enable with `PATCH /api/routines/<id>` and `{"enabled":true}`.
Morning trials accept up to 1,000 characters of text. Longer input
returns a limit message before the run starts.

The run history and the chat card carry an `outcome` of `done`,
`nothing-new` or `could-not` alongside the scheduler status. Read the
error for a failure. The server names the sources it read and any that failed.
When every selected app fails, or a provider refuses a paid read, no model
runs and the run is not marked done. The morning page can
still show carried decisions or the notes supplied for a trial.

A configured morning brief saves its page in Files. Paste the copied
answers into your private Chief chat. You can paste in parts.
Done and Drop close decisions. A repeat gets a numbered skip line.
A paste with only repeats returns HTTP 409. A mixed paste applies
the new decisions once. A preview leaves the latest daily page usable.
Carry over keeps them open. If a mail card offers a draft, the Chief
checks the message again before showing the saved reply for review.
A changed or unavailable message stops the draft. A note asks for review.
Pasting answers never sends mail. The usual permission checks still apply.

A carried card keeps your answer. Its title, sender and time come from the
source on that day. A card whose record changed says **Changed**. A deleted
or trashed message takes its card with it, and a cancelled appointment is
named once. When a source is unavailable the brief lists it first and counts
the open cards it could not check. Those stay open and return with the source. If every source
fails and there is nothing to report, the run explains the failure and
keeps the previous edition.

Run once on a paused routine previews its results. Pasted notes and
unanswered preview suggestions stay out of future checks. Copy includes
only the decisions you made. The schedule keeps its own last successful
checks. An empty check skips the model, names the sources checked and
reports any missing coverage in the same line.

Topics or edited instructions never add accounts to a routine with
chosen sources.
Each Gmail message has its own card, even within a thread. Handle it
checks that exact message on the selected account, including when you
add a note. If the check or delivery fails, the decision stays open.

For each selected account the server keeps the record IDs and fingerprints
it delivered last. It updates that list after every delivered run, and a
record counts as new when it is not on the list. Failed reads and previews
leave it unchanged. Mail is read up to the 100 newest messages. The page says
when there are more. A check that stops halfway reports the rest next time.
An empty check skips the editor. When your words or the private calendar
answer left something out, the report says how many instead of "Nothing new".
A card closes on its own only when a lookup of its record finds nothing.
Slack has no such lookup, so its card stays open and is named as not checked. Open cards can still appear on a quiet day.
The morning page lists records without a decision under **Also new**. The
routine conversation holds the full list even when the result card is short.

Leave out matches whole words in titles, senders and message text, ignoring
case. It never removes a topic you chose. Words under Never show on the page
work the same way. The report counts the items left out. A note on a daily card counts
as Carry over for that card alone. Untouched cards stay open.
If a plan or requested draft comes back empty, use **Run again**.
