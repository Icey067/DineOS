# Database backup and recovery

How to check that DineOS database backups exist, are recent and can be restored, and what to do when data is lost. Supabase makes and stores the backups. This repository only verifies them, and nothing here restores production automatically.

Supabase facts below were checked against its documentation on 2027-01-01 and are linked. Check the links again before relying on them.

## Current configuration

**What the repository shows**

- The database, Auth and Storage run on hosted Supabase (see [DEPLOYMENT.md](../DEPLOYMENT.md)).
- `supabase/config.toml` sets up local stacks only. It says nothing about production backups.
- No file here configures a backup schedule, retention or Point-in-Time Recovery (PITR), and no workflow runs these checks on a schedule.

**What only the project owner can confirm, in the dashboard under Database > Backups**

- [ ] Plan: ______ (on the Free plan, Supabase recommends [exporting data yourself](https://supabase.com/docs/guides/platform/backups))
- [ ] Daily backups and retention: ______ ([documented](https://supabase.com/docs/guides/platform/backups): Pro 7 days, Team 14, Enterprise up to 30)
- [ ] PITR on or off, and its recovery period: ______ (a paid add-on that replaces daily backups)
- [ ] Who may approve a production restore: ______
- [ ] Where `ENCRYPTION_KEY` is stored outside Vercel: ______

## What backups leave out

- **Storage files.** The database holds only metadata, so receipts and menu images need their own copy. Files deleted after a backup [do not come back](https://supabase.com/docs/guides/platform/backups).
- **Passwords of custom roles.** [Reset them](https://supabase.com/docs/guides/platform/backups) after a restore.
- **`ENCRYPTION_KEY` and other environment variables.** Keep `ENCRYPTION_KEY` in a separate secret store, never beside the dumps. Without it, the encrypted restaurant Razorpay secrets in a restored database cannot be read.
- **Logical dumps also omit** Vault secrets, migration history, and [changes to the `auth` and `storage` schemas](https://supabase.com/docs/guides/platform/migrating-within-supabase/backup-restore#schema-changes-to-auth-and-storage). For DineOS that includes the `menu images are managed by the server` policy, which blocks browser uploads. Recreate it from `supabase/migrations/00032_menu_image_lifecycle.sql`.
- **Auth settings, API keys and Realtime settings** are [not carried to a new project](https://supabase.com/docs/guides/platform/clone-project).

## Required permissions

| Task | Permission |
|---|---|
| `availability` check | A [scoped token](https://supabase.com/docs/guides/platform/personal-access-tokens) for this one project with **Backups: Read only** (`backups_read`) |
| Create logical dumps | The database password |
| Restore test | None in Supabase. Local Docker only |
| Restore production | Owner, Administrator or Developer ([access control](https://supabase.com/docs/guides/platform/access-control)), plus the human approval below |

Do not use a full-access token, and do not add these variables to Vercel.

## How often

These are suggested intervals. The owner can change them.

- **Every day:** `availability`. Run it from a trusted scheduler that alerts on a non-zero exit code.
- **Every month, and before a risky migration:** the isolated restore test.
- **Every quarter:** review the owner checklist and walk through the recovery steps.

## Check availability

Set `SUPABASE_BACKUPS_READ_TOKEN` and `SUPABASE_BACKUPS_PROJECT_REF` in `.env.local` or the environment, then:

```sh
npm run backup:verify -- availability
```

It calls [List all backups](https://supabase.com/docs/reference/api/v1-list-all-backups) and passes only when a `COMPLETED` backup or a PITR recovery point is newer than `BACKUP_MAX_AGE_HOURS` (26 by default: one day plus slack). It fails when a failed backup is newer than the newest good one.

With PITR, an idle database [can have an old recovery point and still be fully recoverable](https://supabase.com/docs/guides/platform/backups#point-in-time-recovery). The check still reports `BACKUP_TOO_OLD`, so that a person looks at it. Confirm that the database was idle, or raise the limit.

This proves that a recent backup is listed. Only a restore test shows that data can be recovered. Supabase's physical backups cannot be loaded by this tool: test those with [Restore to a new project](https://supabase.com/docs/guides/platform/clone-project), which costs money and starts any `pg_cron` or `pg_net` jobs straight away.

## Isolated restore test

You need Docker, the Supabase CLI and a current `psql` (16.10, 17.6 or newer, for `\restrict`).

**The dumps contain real customer data.** Keep them outside the repository on an encrypted disk, limit who can read them, and delete them after the test.

### 1. Create the dumps

Follow the [Supabase CLI backup guide](https://supabase.com/docs/guides/platform/migrating-within-supabase/backup-restore#back-up-database-using-the-cli) to create `roles.sql`, `schema.sql` and `data.sql`. Prefer a linked project with the password in `SUPABASE_DB_PASSWORD`, because a connection string typed as an argument is visible in the process list and shell history. Record the checksums at once:

```sh
umask 077
sha256sum roles.sql schema.sql data.sql > SHA256SUMS
```

### 2. Start a blank local database

Use a new folder outside the repository. A stack started inside it applies the DineOS migrations and seed, and the tool then refuses it because it is not empty.

```sh
export RESTORE_DIR="$(mktemp -d)"
supabase init --workdir "$RESTORE_DIR"
supabase db start --workdir "$RESTORE_DIR"
```

The default port is 54322. If it is in use, change the `db` port in `$RESTORE_DIR/supabase/config.jsonc` first. Its `major_version` must match production.

### 3. Load and check

```sh
BACKUP_RESTORE_ALLOW_LOAD=true BACKUP_RESTORE_DB_PORT=54322 \
  npm run backup:verify -- restore \
  --roles /path/roles.sql --schema /path/schema.sql --data /path/data.sql \
  --data-sha256 <expected SHA-256>
```

`--roles-sha256`, `--schema-sha256` and `--data-sha256` are optional. A mismatch stops the run before anything is loaded.

The tool connects only to `127.0.0.1` and ignores inherited `PG*` settings. Before writing, it requires the opt-in variable, no tables in `public` and no rows in `auth.users`. The last two matter because a tunnel can make production answer on a local port: **close any database tunnel first**. The load is one transaction, and the tool never drops or resets anything.

It then checks that key tables and functions exist, RLS is enabled on those tables, at least one restaurant exists, and no orders, order items or payments lost their parent rows. It does not prove that every row is present, so compare important totals yourself.

**Supported format:** the three plain SQL files made by `supabase db dump` with the commands in the guide above. Tested with Supabase CLI 3.8.0, `pg_dump` 17.12 (bundled with the CLI's database image) and `psql` 16.16. `tests/backup/restore-real-dump.sh` repeats this test with freshly made dumps.

psql commands inside a dump, such as `\connect` or `\!`, are blocked. The same text inside row data is fine. A dump still runs as SQL, so use only files you created yourself.

**If a dump has a live `\restrict` line,** the tool refuses it with `DUMP_HAS_PSQL_COMMAND`. Newer `pg_dump` versions write a `\restrict` and `\unrestrict` pair, and the Supabase CLI comments them out (`-- \restrict ...`). Create the dump again with the Supabase CLI. If you can't, for example because the original database is gone, comment out only those two lines in a copy, as the CLI does, and record the copy's new checksum. The tool still blocks every other psql command. Don't remove any other line to make a dump load.

### 4. Clean up

```sh
supabase stop --no-backup --workdir "$RESTORE_DIR"
```

This deletes the local test database. Then delete the dumps and `$RESTORE_DIR`.

## Reports and exit codes

Each run appends one JSON line to `backup-reports/verifications.jsonl`, which git ignores: UTC start and finish times, command, outcome, every check, an error code and, for restores, the SHA-256 of each dump. Copy the file somewhere durable if the machine is temporary. A run that is killed midway leaves no line.

| Exit code | Meaning |
|---|---|
| 0 | Passed |
| 1 | A check failed, or the report could not be written |
| 2 | Wrong configuration, or the restore target was refused |

Reports and output hold only counts, fixed codes and checksums, never tokens, rows or raw error text. For a failed load you get the [SQLSTATE](https://www.postgresql.org/docs/current/errcodes-appendix.html). To investigate further, run psql by hand on the local copy and treat what it prints as customer data.

## Recover production

A restore [replaces the current data and takes the project offline](https://supabase.com/docs/guides/platform/backups#restoration-process). A person does this. Never script it.

1. **Stop the damage.** Pause the faulty deployment or job. Write down the UTC time of the problem.
2. **Choose the recovery point:** the newest one before the problem. Work out which orders and payments after it would be lost.
3. **Keep the current state.** [Restore to a new project](https://supabase.com/docs/guides/platform/clone-project) if the plan allows it, or create fresh dumps. If only a few rows are missing, copy them back from the new project and skip the full restore.
4. **Get approval.** The approver named above confirms in writing the project ref, the recovery point, the expected data loss and the downtime. A second person checks the project ref.
5. **Restore** in the dashboard under Database > Backups. Drop your own replication slots and subscriptions first, as the [Supabase guide](https://supabase.com/docs/guides/platform/backups#restoration-process) explains.
6. **Check before reopening:** `/api/health`, sign-in, one restaurant's menu and orders, RLS, Storage files, and that `ENCRYPTION_KEY` is the original key. Reset custom role passwords.
7. **Reconcile payments** made after the recovery point against the Razorpay dashboard.
8. **Record** the times, the approver, the result and what to improve. Then run `availability` again.
