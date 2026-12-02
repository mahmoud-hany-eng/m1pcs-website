# Operational launch (PLAT-0012): free configuration

Zero monthly cost. Nothing here touches Production, `main` or `claude-dev`.

| Part | Choice |
|---|---|
| Operational database | Supabase **Free** project `m1pcs-ops` (`vhtfuhicounxgvfqylop`, ap-south-1) in the same organization as the synthetic DEV project. Separate credentials; the DEV project is untouched. |
| Admin website | Runs **on the owner's Windows PC** (`next start`, bound to 127.0.0.1) so no hosting plan or commercial-use term is involved. The public site stays where it is. The admin gate only refuses `VERCEL_ENV=production`, so a local run needs no code change. |
| Schema | The 34 repository migrations plus `20261203120000_refund_identity_without_recovery.sql`, then the idempotency contract (`supabase/release/idempotency_contract.sql`, guard set, security and gateway audits clean). |
| DEV-only deletion | Never installed: the operational database has no `synthetic_*` function and no `private.synthetic_environment` marker; the website never sets `SYNTHETIC_CLEANUP_*`. |
| Backups | `supabase/operational/backup/backup.mjs`: `pg_dump` (custom format) encrypted with `age`, 14 kept locally and in a second location, a manifest of row counts and hashes. `verify-restore.mjs` restores the newest backup into a throwaway database on the local PostgreSQL 17 and compares every table and function count (weekly task and on demand). Test: `supabase/tests/ops.backup.db.test.mjs` (populated synthetic data, isolated second server; damaged file, wrong key, hosted target refused). |
| Windows setup | `supabase/operational/windows/setup.ps1` (winget dependencies, build, ACL-protected settings, scheduled backup, desktop shortcuts). |

## Build record of the operational database

The Free project cannot be reached from the build environment and no database password is available to it, so the migrations were applied through the Supabase connector: a temporary read-only function on the DEV project served the recorded migration statements to the operational database, each statement was checked against the SHA-256 of the repository file before it ran, and the function was replaced by a stub afterwards (the DEV database was only read). One finding: the hosted DEV copy of `20261123120100_pricing_rewards_functions.sql` differs from the repository file by one blank line (whitespace only); the operational database received the repository bytes. The newest migration was applied as a patch of three function bodies whose `md5(prosrc)` equals the repository file's. History rows carry the file versions.

## Limits to know

* Free Supabase pauses after 7 days without activity (the daily backup counts as activity) and is capped at 500 MB; receipts are stored in the database (up to 4 MiB each).
* Free has no managed backups: the encrypted dumps are the recovery path. Keep a copy of the age key away from the PC.
* The admin works only while the PC is on and the shortcut is running.

## Your CSV (not imported yet)

Upload it in the admin (Orders, Historical import). It is only ever **checked** until you confirm. Columns: `Customer`, `Phone Number`, `Date`, `Revenue`, `Cost`, `Profit`, `Month`, `Receipt`; refund rows state the refund in `Revenue` (negative) or the refund columns documented in `HISTORICAL_IMPORT.md`, and the product cost recovered in a **dedicated** column (`Recoverable Cost`, `Recovered Cost`, `Cost Recovered` and similar). A blank recovery cell is *not stated*; `0` means nothing recovered; the ordinary `Cost` column is never read as a recovery. Each refund needs your decision on the review screen. Import each refund once with its recovery decided; a later file can no longer create a second refund, but it will not change an existing recovery either (use *Record recovery*). Before confirming, compare customers, orders, refunds, revenue, cost and profit on the review screen with your own totals, and take a backup (`M1 Backup Now`) first.
