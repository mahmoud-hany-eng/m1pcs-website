# Customer-number test lab (local, synthetic data)

Needs Node 22, Docker Desktop (running) and this branch. `npm ci` once, then `npm run lab:numbering`.
It starts the LOCAL Supabase stack, **resets the local database** with every migration of the branch, moves a synthetic duplicate profile's order to the original, applies a synthetic
chronological mapping with the operator scripts, and serves the real site and admin on `localhost` until Ctrl+C. It refuses any address that is not this computer.
The address, the sign-ins, a claim code and three checks are printed at the end.

- Staff sign-in asks you to set up an authenticator app (once per run).
- Operator scripts: `supabase/release/plat0030_transfer_duplicate.sql` and `plat0030_resequence.sql`. They hold no real record; approved inputs are private and supplied at run time.
