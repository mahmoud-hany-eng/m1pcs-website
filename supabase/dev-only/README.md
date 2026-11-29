# supabase/dev-only: scripts that are NOT migrations and must never run on Production

Everything under this folder is applied **by hand, to the synthetic DEV database only**. `supabase db push`, the release plan in `supabase/release/README.md` and every
automated path read **`supabase/migrations` only**, so nothing here can reach another environment by accident. A static test (`synthetic-cleanup.static.test.mjs`) fails if any
migration mentions these objects, if a script here is added to the migrations, or if one of them loses its guards.

## synthetic-cleanup/

Owner-only, dry-run-first, permanent deletion of **synthetic test records**: one test customer, or one whole synthetic historical import batch. Design, safety argument,
what a deletion means for rows / sign-in accounts / files / audit records, and the staged DEV plan: `docs/project-memory/architecture/SYNTHETIC_CLEANUP.md`.

| File | What it does | Changes data? |
| --- | --- | --- |
| `install.sql` | creates the marker table (disabled), the permission `synthetic.cleanup` (owner only), the helper functions and the five `admin.synthetic_*` functions; ends with self-checks (the platform security audit, dependency coverage, the guard switch-off capability) | no customer / order / loyalty / payment / import row is touched |
| `enable.sql` | one row: switches the cleanup ON for the cleanup window | no |
| `disable.sql` | one row: switches it OFF again (every function then refuses) | no |
| `uninstall.sql` | drops everything `install.sql` created (the audit entries of earlier cleanups stay: the audit log is append-only) | no |

### Run order (DEV only, by an approved person, never by a release)

1. `select set_config('m1.install_synthetic_cleanup', 'this-is-the-synthetic-dev-database', true);` then `install.sql`, **in the same transaction**. Without that first statement the script refuses (a
   speed bump against running it on the wrong database; it is one of several independent layers, not the only one).
2. `enable.sql` only for the cleanup window.
3. The owner uses **Test data** in the admin area (the website needs `SYNTHETIC_CLEANUP_ENABLED=true` and `SYNTHETIC_CLEANUP_PROJECT_REF=<the DEV project id>`; never on Production): preview first, then the typed confirmation.
4. `disable.sql` as soon as the window closes. `uninstall.sql` when the tool is no longer needed.

### Why Production cannot use it

* It is not a migration, so no release applies it. A database that never ran `install.sql` has none of these functions, no `synthetic.cleanup` permission and no marker table.
* Even where it is installed it starts **disabled**; the functions refuse until `enable.sql` is run, and they ask for the permission (owner only) with the second factor first.
* The website shows nothing and calls nothing unless its own gate is open: `SYNTHETIC_CLEANUP_ENABLED=true`, **not** `VERCEL_ENV=production`, and the named project is the one it is connected to.
* No existing function, trigger, policy or privilege of the platform is changed. The append-only guarantees of the loyalty and payment ledgers, the audit log and the import tables stay exactly as they
  are for every other caller: the cleanup switches off, by name, only the delete triggers on the tables it deletes from (every one of them runs one of five reviewed guard functions; any other delete trigger blocks the cleanup) for the length of ONE transaction, inside its own functions, and proves they are back before it commits.
