# Large backups

Keep the recovery key separate from the backup. A backup can hold up to 1,001,000 items, including application records, shortcuts and extra names for a file. On Windows the entire encrypted file must fit within 20 GiB. An early size warning in the log lets the backup continue. Murage checks the actual size as it prepares the backup. Keep space beside your Murage data for a temporary copy and the readback check.

Murage tries an open document again after collecting the other files. If it still cannot read the document, the backup says “not complete”. Backups and Health show the count and an example. Open the backup details to see the list. The next daily backup will try again. Close the document and use Back up now if you need it sooner. Packages and caches that can be installed again are listed separately. Murage goes by a folder's contents, never by its name alone, so your own notes in a folder named venv are backed up.

Use the same or a newer Murage to restore. Murage 1.0.28 and older can't open a backup with more than 4,096 project files, or one that left out more than 1,000 items. They say that the file is damaged or incomplete, and restore nothing. Nothing is wrong with the file: keep it, and restore it with this version or a newer one. Check the preview for missing items before restoring.
