# Back up and restore case evidence

Use the Bun CLI from the repository root or `/app` in the application image. It takes explicit local paths. It never boots the application, applies migrations, starts a listener, runs a job or contacts a provider. Pass `--no-env-file` to skip Bun’s automatic environment loading.

## Create and verify a backup

The source in this example is the Compose database. Replace the storage paths with existing, private parent directories on trusted local filesystems. Mount the backup storage separately from the live data volume. Reserve space for the database and all referenced files. Verification also needs temporary space for one copy of the database in `TMPDIR`.

```sh
umask 077
db=/app/data/phishing_reporter.sqlite
archive="/mnt/backups/phishing-$(date -u +%Y%m%dT%H%M%SZ)"
bun --no-env-file scripts/backup.ts create "$db" "$archive" &&
  bun --no-env-file scripts/backup.ts verify "$archive"
```

Both commands must exit successfully. Exit code `1` indicates a failed operation or integrity check. Exit code `2` indicates invalid arguments. A backup destination must be new and outside the source blob tree. Existing files, empty directories and links are refused. Keep the whole directory together, including an empty `blobs/` if present.

* `database.sqlite` is a [SQLite VACUUM INTO snapshot](https://www.sqlite.org/lang_vacuum.html). It includes committed changes still in the WAL. Writes committed after the snapshot belong to a later backup.
* `blobs/` holds one independent copy of each file named by `artifacts`, `abuse_artifacts` (including approved MJP PDFs) and `email_inputs`. The inventory comes from the snapshot. A pre-upgrade 0049 database has no `email_inputs` yet. Unreferenced files and abandoned writes stay behind.
* `manifest.json` is written last. Version 1 records the SQLite file’s size and SHA-256 and a sorted list of the expected blob sizes and hashes. Verification reconstructs that inventory from a private database copy, runs SQLite’s [integrity and foreign key checks](https://sqlite.org/pragma.html#pragma_integrity_check), checks every file and rejects unexpected entries, including SQLite sidecars and links.

Verify again after transferring the archive. Keep a trusted copy of the manifest or its digest separately. The manifest detects damage, but anyone able to replace the entire archive could also replace the manifest. Protect the backup as sensitive case data. It includes mail, evidence, queued work and any sessions stored in SQLite. Configuration, environment secrets, external mailboxes and other files on the data volume require separate recovery arrangements.

## Restore offline

Use an isolated machine or mount with outbound traffic disabled. Choose a new directory outside the archive. The example uses the same `archive` variable as above.

```sh
recovery=/mnt/recovery/case-drill
bun --no-env-file scripts/backup.ts restore "$archive" "$recovery"
```

Restore checks the copied database and blob bytes before publishing `$recovery/database.sqlite` beside `$recovery/blobs/`. It leaves the archive unchanged. The recovered database preserves queued jobs and pending filings. Keep the server, worker and any older instance stopped during a cutover. Reconcile activity since the snapshot, especially uncertain external sends, before enabling delivery. Review the schema version before opening the restored data with application code, which applies migrations on startup.

For a reproducible recovery drill with synthetic data, run this test from the checkout.

```sh
NODE_ENV=test DB_FILE_NAME=:memory: bun test --no-env-file src/lib/db/backup_recovery.test.ts
```

The test prepares an offline filing, removes its original temporary database and blob store, restores the archive, runs orphan cleanup, rebuilds the two-site dossier and checks the approved PDFs against their original hashes. The filing must remain queued.

## Contention and interrupted operations

Backup, scheduled orphan cleanup and manual storage compaction all acquire `.blob-maintenance.lock`, an exclusive directory next to the source database. This keeps files alive while an older snapshot still needs them, even after their last live row is deleted. The database directory must be writable for the lock. Stop older workers or independent cleanup tools that do not honor it before starting a backup. Avoid schema changes and manual file moves during a copy.

When the lock is busy, retry after the current operation finishes. A normal failure releases the lock and removes only the newly created destination. A killed process or power loss can leave a partial directory and a stale lock. Never infer that a lock is stale from its age. Stop all workers, backups and manual compactions sharing that storage, confirm that no process still holds the operation, then remove only the empty lock directory.

```sh
rmdir /app/data/.blob-maintenance.lock
```

Quarantine partial output, choose a fresh destination and run the operation again. Use only a successfully verified archive. If a referenced file is missing or damaged, recover it from a trusted copy or use an earlier verified backup.
