# Hosted DEV smoke checklist: customer second step and session security (PLAT-0021)

Run **after** the staged DEV release, by hand, with **designated test accounts only** (one customer test account, one staff test account, one owner test account on separate browser profiles). It creates no business records, changes no settings, and the automated real-stack suites must **never** be pointed at hosted DEV (they refuse to run).

Before: enforcement is OFF (`CUSTOMER_SECOND_STEP` off, database switch off). Expected at each step is in brackets.

1. **Enforcement off.** Sign in as the customer test account. [Works as before, no second step.]
2. **Switch on** (release step, app and database together). Sign in with the password. [Taken to the code screen; nothing of the account is visible yet.]
3. **Email code.** Request a code. [Branded email arrives; code works once; wrong code refused; "Remember me" off: signed in for 7 days.]
4. **Sign out, sign in again** with Remember me. [30 days; refreshing the page does not extend it.]
5. **Security tab.** Add an authenticator: password confirmation first, then the code. [Notice email arrives; other devices signed out as the page says.]
6. **Second profile.** Sign in with the password, choose the authenticator. [Works. A code from another account or an old code fails.]
7. **Two sessions at once.** Keep two profiles in the code step together; verify in one. [The other stays on the code step.]
8. **Remove the authenticator** from the Security tab. [Confirmation message states exactly what happened; the second profile loses access; email code still works.]
9. **Password reset.** Use "forgot password" for the test account. [All sessions end; the new password still needs the second step.]
10. **Staff test account.** Sign in to /admin. [Authenticator required as before; customer account cannot open /admin.]
11. **Owner, after the 24-hour setting is turned on** (last release step). [A sign-in older than 24 hours asks for the authenticator again.]
12. **Look at:** no customer data seen before step 3; no emails to real people; no changes to orders, payments or expenses.

Stop and roll back (`supabase/release/customer_second_step_rollback.sql`, then switch the app off) if step 2 shows any data, or step 3 emails do not arrive.
