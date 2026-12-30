# Desktop backup proof

One command for the nightly test build, the same on macOS, Windows and Linux:

    node scripts/backup-proof.mjs

It needs Node 24, the locked dependencies, the full git history (the sources
of 1.0.24 to 1.0.27 are unpacked from it) and the pinned backup tool:
MURAGE_BACKUP_TEST_AGE_DIR on macOS and Linux, MURAGE_TEST_WIN_BACKUP_TOOLS on
Windows (the built helper, age.exe, age-keygen.exe and LICENSE, as a standard
user). It uses synthetic data only and stops itself after at most 30 minutes
(`--minutes 20` for less). It exits 0 only when the last line starts with
"Backups work".

The last line is for an owner. The table with every row is a separate file,
named just above that line (`--table <file>` chooses the place).

## What is counted

- **restored and compared**: a copy was restored by the app's own desktop
  code, its whole owner data was compared before Murage opened it, Murage
  opened it, and the whole data was compared again. Only this is a proven
  restore. A copy that lacks a file another program held open, and says so
  itself, is counted apart and never as a proven restore.
- **refused, original whole**: the app did not restore. The next start opens
  the original, whose whole data was compared before and after it opened. A
  refusal is red where a restore had to work: nothing in its way, or a fault
  that leaves a good copy (`mustRestore` in backup-proof-plan.mjs).
- **not reached**: the row did not run, its fault never happened, the time ran
  out, or a tool or older release is missing in the test place.

The whole owner data is every row of every table, every JSON record, every
routine run and the digest of every other file. The few differences the app
makes on purpose (a restored copy is paused, keys are left out, start-up notes
are made again) are named with their reason in
server/testing/backup-proof-rules.mjs. Anything else is red. A fault of the app
that every restore meets is listed there under its row name. It turns one test
and the owner line red until it is repaired; remove the entry then.

The nightly rows are in server/testing/backup-proof-plan.mjs. 24 to 27 are
copies made by that release and restored here. to24 to to27 are copies made here
and restored by that release. The proof lists every file that changed in the
checkout, the owner's Murage folders and the temp folder while it ran. That
list must be empty. The app keeps one small ledger in /tmp on purpose, whatever
TMPDIR says. server/testing/backup-proof-preload.mjs moves it into the test
folder for the proof's own servers.

## Single rows and the full matrix

`pnpm exec vitest run electron/backup-proof.test.mjs --reporter=verbose` runs
one clean row per trigger. Choose with comma-separated BACKUP_PROOF_ROWS,
BACKUP_PROOF_FAULTS and BACKUP_PROOF_STEPS. Release rows need
BACKUP_PROOF_RELEASES, a folder with the source trees 24 to 27, each with a
node_modules link: they run with the dependencies installed here, not with the
packages they shipped. Run `full` alone, as an unprivileged user with an empty
Docker mount `--tmpfs /strict:size=700m`.

Power loss is modelled: the desktop and its utility process are killed together
and an unflushed edit is taken back. This does not certify storage hardware, a
signed build or the native windows.

`node scripts/backup-proof-large.mjs` is the separate 20 GB probe. It needs 130
GiB free.
