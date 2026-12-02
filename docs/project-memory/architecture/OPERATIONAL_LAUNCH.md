# Operational platform (PLAT-0012): fully online, free plans

Decisions of the owner: keep Vercel **Hobby**, both Supabase projects on **Free**, the existing GitHub repository and the Next.js application; no other hosting provider; nothing runs on the owner's computer; zero added monthly cost. Vercel Hobby does not permit commercial use, so the commercial launch is **separately gated** (below). Nothing here touches the public Production deployment, `main` or `claude-dev`.

## What exists

| Part | State |
|---|---|
| Operational database | Supabase Free project `m1pcs-ops` (`vhtfuhicounxgvfqylop`, ap-south-1): the 34 migrations, the refund-identity migration `20261203120000` and the idempotency contract are applied; no `synthetic_*` function, no cleanup marker. Separate from the synthetic DEV project (`tqdkxqjiadwashhwuglx`). |
| Online synthetic testing | The existing Vercel Preview of the feature branch, connected to the DEV synthetic database only. |
| Deployment identity gate | `src/lib/platform/deployment-mode.ts` (tested by `deployment-mode.test.mjs`). Decides from the deployment's own environment, failing closed; see below. |
| Backups | `supabase/operational/backup/` (encrypted dump, manifest, restore check; **verified** on populated synthetic data, PostgreSQL 16 tools) and the off-site template `supabase/operational/offsite/m1-backup.workflow.yml` (**implemented, not yet run**; it checks the restore on PostgreSQL 17 on every run). |

## The deployment identity gate (fail closed)

`deploymentMode(env)` returns `development` (a Preview or local run), `production_site` (the public site: staff and accounts stay off, unchanged), `operational`, or `blocked`.

* **Operational needs every condition:** `M1_DEPLOYMENT_MODE=operational`; Vercel **Production**; `NEXT_PUBLIC_SUPABASE_URL` and the staff gateway's pooler user (`m1_staff_gateway.<ref>`) both name the operational project, which `M1_OPERATIONAL_PROJECT_REF` names explicitly; the deployed commit equals `M1_APPROVED_RELEASE_SHA` (an unapproved commit can never take over: it is `blocked` and the admin and accounts answer 404); `M1_COMMERCIAL_LAUNCH_APPROVED=true` (the owner's separate commercial gate); and the DEV-only cleanup is not configured.
* **The operational database is blocked everywhere else:** any deployment that is not a fully verified operational one and points at the operational project (a Preview, a branch deployment, the public site) is `blocked`.
* **DEV-only deletion:** `syntheticCleanupGate` is closed unless the mode is plain `development`; the SQL is never installed on the operational database.
* MFA, the staff role and the gateway are unchanged: the gate only decides whether the existing admin and account routes may exist.

## Owner configuration (once; values never go through chat or Git)

1. **Vercel:** create a second project from the same repository (Hobby allows it), named for operations. Set its **Production Branch** to the approved release branch. Set these variables for the **Production** target only (never Preview or Development): `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `STAFF_GATEWAY_DATABASE_URL` (Sensitive), `STAFF_ADMIN_ENABLED=true`, `CUSTOMER_ACCOUNTS_ENABLED=true`, `M1_DEPLOYMENT_MODE=operational`, `M1_OPERATIONAL_PROJECT_REF=vhtfuhicounxgvfqylop`, `M1_APPROVED_RELEASE_SHA=<the approved commit>`. Do **not** set `M1_COMMERCIAL_LAUNCH_APPROVED` until hosting eligibility is resolved. Do not give the existing project any operational variable.
2. **Supabase `m1pcs-ops`:** SQL Editor: give `m1_staff_gateway` a long random password (`alter role m1_staff_gateway login password '...'`) and create the backup login (`m1_backup`: `bypassrls`, `pg_read_all_data`, read-only sessions; `pg_read_all_data` alone does not bypass row-level security). Authentication: confirm email ON, TOTP ON, Site URL and redirect URLs of the operational site, the templates in `supabase/templates`, and **custom SMTP** (Supabase's built-in sender only reaches team members and is rate-limited; use a free provider's SMTP account, for example one of the free tiers, entered in the dashboard).
3. **First owner:** sign up, confirm, then `insert into private.staff_members (user_id, role_code, display_name) select id, 'owner', 'Owner' from auth.users where lower(email) = lower('<your email>');` and enrol MFA.
4. **Releases:** each release = review, CI, set `M1_APPROVED_RELEASE_SHA` to that commit. Until then the deployment is blocked.

## Backups and recovery

* **Verified:** `ops.backup.db.test.mjs` (populated synthetic data, isolated second server): encrypted file, manifest, retention of 14, a login without `BYPASSRLS` refused, restore reproduces every table (rows and hashes), function counts, grants, row-level-security switches and policies with the roles recreated; damaged file, wrong key and a hosted target refused. Run with PostgreSQL 16 tools (no 17 client was available where it was built).
* **Implemented, not yet run:** the off-site job (`offsite/m1-backup.workflow.yml`): create a free **private** repository, copy the template to its `.github/workflows/` and the three files of `supabase/operational/backup/` to `backup/`, add the secrets `M1_BACKUP_DATABASE_URL` (session-pooler URL of `m1_backup`) and `M1_AGE_RECIPIENT` (public key). Daily it dumps with PostgreSQL 17 tools, encrypts to the owner's key plus a throwaway key, restores into a `postgres:17` service container and compares everything, then keeps the encrypted file as a private artifact for 14 days; a failed run e-mails the owner. Trust it after its first green run.
* **Manual alternative:** the same scripts on any machine with Node, PostgreSQL 17 client tools and `age`: `node backup/backup.mjs --env <file>`, then `node backup/verify-restore.mjs`.
* **The age private key** is kept by the owner outside GitHub and Vercel (password manager). Without it a backup cannot be opened.
* **Environment configuration without Vercel:** the variables above are names only in Git; their values are recoverable: the project URL and anon key from the Supabase dashboard, the gateway and backup passwords by resetting the roles with SQL, the approved commit from Git. Keep the SMTP credentials and the age key in the owner's password manager.
* **Rebuilding on another provider or a new project:** the code and migrations are in GitHub; apply the migrations at the approved commit, restore the verified dump (`pg_restore --no-owner --clean --if-exists` as `postgres`; grants come with it), reset the role passwords, set the environment variables on the new host.

## Monitoring (all free, all in dashboards the owner already has)

Supabase: Reports (database size against 500 MB, egress, API and auth), Advisors (performance and security), Logs. Vercel: Usage (bandwidth, function invocations on Hobby), Observability and Speed Insights for response times. The backup log (`backup.log` and the job log) prints database size, receipts size and a WARNING above 80% of 500 MB; a failed backup job e-mails the owner. Receipts are PDFs stored in the database (up to 4 MiB each): they are the main growth driver. No paid service or automatic upgrade is enabled.

## Your CSV (not imported)

Admin → Orders → Historical import: upload (it is only ever checked); resolve refunds and recoverable-cost decisions on the review screen (blank = not stated, `0` = nothing recovered, ordinary Cost is never read as a recovery); compare the review's customer and order counts and its revenue, cost, refund and profit totals with your source file; then confirm. Each refund is imported once; a later file cannot create a second refund and cannot change a recorded recovery (use *Record recovery*). Take a backup before confirming.

## Limits

Free Supabase pauses after 7 days without activity and is capped at 500 MB; Free has no managed backups (the off-site job is the recovery path); Vercel Hobby is non-commercial and has no commercial support, hence the separate launch gate; customer e-mail (registration, verification, recovery) works for everyone only after custom SMTP is configured, and that path is verified by the automated account tests but not yet by a live e-mail.

## Deleting erroneous records (administrative, owner only)

Migration `20261203130000_admin_record_deletion.sql` adds `admin.records_delete_preview` / `admin.records_delete` and the permission `records.delete` (owner role; MFA as for every staff function). It is independent of the DEV-only test-data cleanup: no marker, no environment switch, nothing installed by hand. It reuses the cleanup's reviewed dependency registry, impact plan and financial reconciliation (copied as `private.record_*`) and adds a policy: an order the platform issued that has recorded payments or is delivered is never deleted (cancel or refund it; its financial history is kept); an imported order, or a platform order with no payment that is not delivered, can be; a customer with a registered sign-in account is not deleted here; deleting an order never deletes its customer. The Orders and Customers pages show Select and the delete icons to the owner; the preview lists what goes, blocked records say why, the typed confirmation must match, all of it or nothing, and a `records.delete.*` audit entry (identifiers and counts only) is written. Tested by `records.delete.db.test.mjs` on synthetic fixtures with a row-by-row oracle. The hosted DEV database has the migration (verified by function-body hashes); the operational database receives it with the approved release. The DEV marker stays off.
