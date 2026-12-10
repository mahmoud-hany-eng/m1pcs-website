# Customer email delivery (Resend + Supabase custom SMTP) — PLAT-0016

Email verification stays **mandatory** (`enable_confirmations = true`). Supabase's built-in mail sender is rate-limited and only delivers to project members, which is why a customer's confirmation never arrived.

## State
* Resend (free plan): sending domain **`mail.monepcs.qa`** created, region eu-west-1, **click and open tracking OFF** (tracking would rewrite the confirmation / recovery links). Status: waiting for the DNS records below.
* Sender: **M1 Gaming PCs, sent from the address `no-reply` at the `mail.monepcs.qa` subdomain**. A dedicated subdomain, so the website and any mailbox on `monepcs.qa` are not touched.
* Templates (branded, dark / red / gold, link format unchanged): `supabase/templates/confirmation.html` (also used when the confirmation is **resent**), `recovery.html`, `magic_link.html` (inert: the site has no passwordless sign-in).

## DNS records to add at the authoritative DNS provider of `monepcs.qa` (add only these four; names are relative to `monepcs.qa`)
| Type | Name | Value | Priority |
| --- | --- | --- | --- |
| TXT | `resend._domainkey.mail` | the DKIM public key shown for the domain in Resend (Domains → mail.monepcs.qa) | |
| MX | `send.mail` | `feedback-smtp.eu-west-1.amazonses.com` | 10 |
| TXT | `send.mail` | `v=spf1 include:amazonses.com ~all` | |
| CNAME | `rsend.mail` | `send.forge.rmta.net` | |
All DNS-only (no proxy). They sit under `mail.`, so no existing website, MX or SPF record at the root is changed. The provider cannot be read from this environment (no DNS access); `monepcs.qa` is a .qa domain, so check the registrar / nameserver shown by your registrar.

## One manual procedure (no secret is ever pasted into chat or GitHub)
1. **DNS:** add the four records above; in Resend press *Verify* (or wait: it checks automatically).
2. **Resend → API Keys → Create:** name `supabase-smtp`, permission **Sending access**, domain `mail.monepcs.qa`. Copy the key (shown once).
3. **Supabase DEV (`tqdkxqjiadwashhwuglx`) → Authentication → Emails → SMTP Settings → Enable custom SMTP:** host `smtp.resend.com`, port `465`, username `resend`, password = the key, sender email: `no-reply` at `mail.monepcs.qa`, sender name `M1 Gaming PCs`.
4. **Authentication → URL Configuration:** Site URL = the website address customers use (`https://monepcs.qa`); Redirect URLs: `https://monepcs.qa/**` and the protected Preview (`https://*-m1-pc-s.vercel.app/**`). Remove old Preview addresses.
5. **Authentication → Emails → Templates:** paste the three templates (subjects: "Confirm your M1 Gaming PCs account", "Reset your M1 Gaming PCs password", "Sign in to M1 Gaming PCs with your password"). Keep **Confirm email** switched ON.
6. Rate limit: Authentication → Rate Limits → emails per hour: raise from the default 2 only as needed.

## Test checklist (about 5 minutes, one authorised mailbox)
1. Open the Preview `/auth/sign-up`, register with the authorised address → the confirmation arrives (check spam once) → press the button → you are signed in.
2. `/account/claim`: enter a code issued from the customer's admin page (the page shows the customer's name, reference and phone first) → the orders appear; check payments, balance, package tracking and loyalty.
3. Sign out → *Forgot password* → the recovery email arrives → set a new password → sign in.
4. Owner: customer page → *Linked Website Account* → *Unlink account* → confirm → the customer account page shows nothing; issue a new code and link again.
