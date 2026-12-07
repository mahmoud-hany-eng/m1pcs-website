# Security policy

The currently supported public website is the production version of M1 Gaming PCs at https://monepcs.qa.

Please report suspected security issues privately through the repository's [private vulnerability reporting form](https://github.com/mahmoud-hany-eng/m1pcs-website/security/advisories/new). Do not publish customer information, credentials or detailed exploit instructions in public issues or pull requests.

Do not access or modify other people's data, disrupt services, conduct load testing, or perform active testing against hosted infrastructure without explicit written authorization and compliance with the hosting provider's rules. An isolated local copy with synthetic data is the preferred testing environment.

Include a concise description, affected version or page, impact, and minimal reproduction information using synthetic data. Do not include passwords, tokens, or actual customer records.

## SEC-0001 status (V2 platform, DEV)

**Layers.** Public website (headers: CSP baseline, frame, referrer, permissions, nosniff; `X-Powered-By` off; SVG images off; HSTS is applied by the host). Customer and staff areas (`/account`, `/auth`, `/admin`: no-store, noindex, hardened cookies, same-site redirects only). Database (row-level security on every table, `private` and backups closed to `anon` and `authenticated`, every `admin.*` function checks its permission, claim codes hashed and single-use). Regression tests: `supabase/tests/security.db.test.mjs` and `tests/security-headers.test.mjs` run in the `test:db` CI step.

**Accepted by design.** Informational "RLS enabled, no policy" findings on `private.*` and backup tables are deliberate default-deny. `public.claim_customer_profile` and `public.create_my_customer_profile` are customer-callable `SECURITY DEFINER` functions that act only for `auth.uid()`; they are pinned in the security test.

**Residual / owner action.** Compromised-password screening by the auth service (leaked-password protection) is a paid-plan setting; until it is available the application refuses passwords under 12 characters and the commonest ones, locally, without sending the password anywhere. The auth service's own minimum length, rate limits, CAPTCHA and redirect allow-list are dashboard settings: confirm them there (minimum 12). The backup schema is inside the same database: an encrypted, independent copy (`ops/backup`) is required before the business launch. Branch-specific preview variables `SYNTHETIC_CLEANUP_ENABLED=true` remain on two old branches; remove them in Vercel when the owner approves. Commercial hosting (Vercel Hobby) terms must be resolved before the final launch.

**Official numbering (PLAT-0012), now integrated.** The numbering is merged onto this security branch and its migration is applied to DEV (see `docs/project-memory/architecture/OFFICIAL_NUMBERING.md`); the paragraph below is the earlier plan. The implementation was kept on the local branch `claude/plat-0011-refund-management` (commit `10a31a0`, bundle and SQL exports in `/home/user/m1-numbering-checkpoint`). It was built on `fdcb32a`, the baseline of this security branch, so it applies by merging that commit onto the secured code. Its migration `20261203140000` must be applied to DEV (backup first, then `verify_after_migration.sql`) before code that uses it is deployed. After the merge, rerun `security.db.test.mjs`: the new functions (`private.official_refund_ref`, `admin.assign_order_reference`, `admin.proposed_reference_mapping`) already carry fixed search paths and permission checks.

**Independent tester environment.** Use a local copy only: `npm ci`, then `npm run accounts:preview` (local emulator with synthetic data: fake customers, `+9745555xxxx` phones, no real email) and the disposable PostgreSQL started by the test suites. In scope: the application and its database functions in that copy. Out of scope without written authorization: monepcs.qa, any Vercel deployment, either Supabase project, load or brute-force tests. No credentials are shared; the emulator uses throwaway keys.
