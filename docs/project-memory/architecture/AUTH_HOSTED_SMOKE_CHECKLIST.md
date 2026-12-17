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

## PLAT-0022 additions
13. **First-time authenticator setup from sign-in.** Sign in, choose "Set up your authenticator app", enter the email code. [The QR code and key appear at once; no password field; the code and Verify finish setup and open the dashboard.]
14. **New signup.** Sign up with a test address. [Check your email shows the masked address and a countdown, no email field.] Open the link in the same browser. [Secure your account.] "No, I'll do it later" opens the dashboard; "Yes, set it up" shows the QR code at once.
15. **Staff trusted browser.** Sign in as the staff test account, enter the authenticator with "Trust this browser for 24 hours", sign out, sign in with the password only. [Opens /admin.] A second browser asks for the authenticator. /admin/security shows the deadline; "Forget this device" ends it.

## PLAT-0022-B additions
16. **Duplicate address.** On Create account enter an address that already has an account (any capitals). [Stays on the form; red message with a "sign in" link; no email; no countdown.]
17. **Never-confirmed address.** Start a sign-up with a test address, do not confirm, then submit the same address again. [Check your email with a countdown; one link works; the password you typed first is the one that signs in.]
18. **Older account, link opened elsewhere.** Open a confirmation link in a different browser. [A calm sign-in page: "Your email has been confirmed. Sign in to continue."; no flashing or repeated loading.]

## PLAT-0023 additions
19. **Delete a test customer with no login.** [The dialog says no website login is linked; the outcome appears within a second or two; closing it shows the list without that customer.]
20. **Delete a test customer with a login.** [Two labelled choices, neither selected. "Keep the login": the login can still sign in and appears under "Website logins without a customer". "Delete customer and website account": the result says the authentication service confirmed it is gone; the same email can sign up again.]
21. **Verify before deleting.** In a browser trusted for 24 hours (and with the last authenticator check older than the limit) press delete. [The dialog says "Verify your authenticator before deleting" with "Verify now"; after the code the dialog opens again with a fresh preview and nothing is deleted until you confirm.]
22. **Sign up on a computer, confirm on a phone.** [The computer shows a six-digit code; the phone says the email is confirmed and asks for that code; the computer moves to the authenticator setup by itself; the phone stays signed out.]
23. **Never delete a real login while testing.** Use disposable addresses only.

