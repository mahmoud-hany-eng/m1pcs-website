# Numbering test lab (local, synthetic data)

Needs Node 22, Docker Desktop (running) and this branch. `npm ci` once, then `npm run lab:numbering`.
It starts the LOCAL Supabase stack, **resets the local database**, rehearses the customer-number correction on three synthetic customers, and serves the real site and admin on `localhost` until Ctrl+C. It refuses any address that is not this computer. The address, the two sign-ins and the expected next numbers are printed at the end.

- Staff sign-in asks you to set up an authenticator app (once per run).
- Do the claim-code step last: linking creates the website viewer's own profile, which takes the next customer number, and the claimed customer's record is then merged into it.
- A new order number is retired only once the order was "issued" (cancelled, moved past awaiting deposit, paid or with a receipt). A deleted order that was never issued gives its number back.
- The correction itself is `supabase/release/plat0029_customer_numbers.sql`; it holds no mapping. The approved mapping is private and supplied at run time.
