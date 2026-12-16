-- Customer second step, absolute session policy and staff authenticator freshness (PLAT-0021). Additive; nothing changes for anyone until the owner switches enforcement on (see below).
--
-- THE MODEL. A customer is authorized in the database only while the sign-in SESSION named in the verified token has a row in private.customer_sessions that is not revoked and not past its
-- absolute deadline, and the auth service still holds that session. The row is written ONLY by
--   * public.verify_login_code(code): the six-digit e-mail code of a challenge issued to this very session, after PASSWORD authentication (the token's amr lists the password method), or
--   * public.complete_totp_login(challenge, remember): the native TOTP factor was verified for this very session (the token is aal2, amr lists totp and password, and the auth service's own record
--     auth.mfa_amr_claims shows a fresh totp verification for the session).
-- A session that came from an e-mail link, a one-time code of the auth service or a recovery link has no password in its amr, so it can never get a row. The deadline (7 or 30 days) is calculated
-- here, from the moment the second step was completed, and a token refresh never moves it. Nothing comes from user-editable metadata or from the browser.
-- Enforcement is a RESTRICTIVE policy on every table a customer can read and a check inside every customer function. It is OFF until private.auth_settings 'customer.second_step_enforced' is
-- true (the staged release: database first, then the application, then the switch), and it fails CLOSED if that row is missing.
-- Staff: unchanged, except that private.mfa_satisfied() also honours the optional maximum age of the last authenticator verification of the session ('staff.mfa_max_age_hours', 0 = off).
-- pgcrypto (keyed hashes, cryptographic random bytes) is installed in the extensions schema on every Supabase project; this migration only uses it and stops if it is missing.
do $need$
begin
  if to_regprocedure('extensions.hmac(bytea,bytea,text)') is null or to_regprocedure('extensions.gen_random_bytes(integer)') is null then
    raise exception 'the pgcrypto functions are not available in the extensions schema: nothing was changed' using errcode = '55000';
  end if;
end
$need$;

create table if not exists private.release_function_backups (signature text primary key, def text not null);
alter table private.release_function_backups enable row level security;
revoke all on table private.release_function_backups from public, anon, authenticated, service_role;
insert into private.release_function_backups (signature, def)
select 'plat0021:' || sig, pg_get_functiondef(sig::regprocedure)
from (values ('private.mfa_satisfied()'), ('public.create_my_customer_profile(text,text,text,text)'), ('public.claim_customer_profile(text)'),
             ('public.my_attachments(uuid)'), ('public.my_attachment_download(uuid)')) v (sig)
on conflict (signature) do nothing;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- Settings and the key that protects the one-time codes
-- ---------------------------------------------------------------------------------------------------------------------------------
create table if not exists private.auth_settings (
  key text primary key check (key ~ '^[a-z_]+(\.[a-z_]+)+$'),
  value jsonb not null,
  updated_at timestamptz not null default now()
);
alter table private.auth_settings enable row level security;
revoke all on table private.auth_settings from public, anon, authenticated, service_role;
insert into private.auth_settings (key, value) values
  ('customer.second_step_enforced', 'false'::jsonb),
  ('customer.session_hours', '168'::jsonb),
  ('customer.session_hours_remembered', '720'::jsonb),
  ('staff.mfa_max_age_hours', '0'::jsonb)
on conflict (key) do nothing;

create table if not exists private.auth_secrets (name text primary key, secret bytea not null, created_at timestamptz not null default now());
alter table private.auth_secrets enable row level security;
revoke all on table private.auth_secrets from public, anon, authenticated, service_role;
insert into private.auth_secrets (name, secret) values ('login_code_hmac', extensions.gen_random_bytes(32)) on conflict (name) do nothing;

create or replace function private.auth_setting(p_key text)
returns jsonb language sql stable security definer set search_path = '' as $$ select value from private.auth_settings where key = p_key $$;
revoke all on function private.auth_setting(text) from public;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- Tables: authorized customer sessions, e-mail code challenges, attempts
-- ---------------------------------------------------------------------------------------------------------------------------------
create table if not exists private.customer_sessions (
  session_id uuid primary key,
  user_id uuid not null,
  method text not null check (method in ('email_otp', 'totp')),
  remember boolean not null,
  verified_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  check (expires_at > verified_at)
);
create index if not exists customer_sessions_user_idx on private.customer_sessions (user_id);
create table if not exists private.login_challenges (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  session_id uuid not null,
  purpose text not null check (purpose in ('customer_login')),
  code_hmac bytea not null,
  remember boolean not null,
  ip_hash text,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  attempts integer not null default 0 check (attempts >= 0),
  consumed_at timestamptz,
  superseded_at timestamptz
);
create index if not exists login_challenges_session_idx on private.login_challenges (session_id, created_at desc);
create table if not exists private.auth_attempts (
  id bigint generated always as identity primary key,
  user_id uuid,
  session_id uuid,
  ip_hash text,
  kind text not null check (kind in ('code_issue', 'code_undelivered', 'code_fail', 'totp_fail')),
  at timestamptz not null default now()
);
create index if not exists auth_attempts_user_idx on private.auth_attempts (user_id, kind, at desc);
create index if not exists auth_attempts_ip_idx on private.auth_attempts (ip_hash, kind, at desc) where ip_hash is not null;
-- The authenticator factors that were set up THROUGH OUR ENROLLMENT: begun by a fully verified customer session after a recent password confirmation (begun_at), and activated by the same session
-- once the auth service verified the factor (authorized_at). Only such a factor can authorize a customer sign-in. A factor made directly with the auth API, or by a password-only session, is
-- never in this table, so it can never satisfy the second step.
create table if not exists private.customer_factors (
  factor_id uuid primary key,
  user_id uuid not null,
  session_id uuid not null,
  begun_at timestamptz not null default now(),
  authorized_at timestamptz,
  revoked_at timestamptz
);
create index if not exists customer_factors_user_idx on private.customer_factors (user_id);

-- Ownership of an authenticator challenge is fixed BEFORE the code is checked: the server registers the challenge it just opened (admin.auth_register_challenge, gateway only) against the customer, the
-- originating session and the authorized factor, and the sign-in can later be completed only by that same session, once.
create table if not exists private.totp_challenges (
  challenge_id uuid primary key,
  user_id uuid not null,
  session_id uuid not null,
  factor_id uuid not null,
  registered_at timestamptz not null default now(),
  used_at timestamptz
);
create table if not exists private.auth_reauth (session_id uuid primary key, user_id uuid not null, at timestamptz not null default now());
alter table private.customer_sessions enable row level security;
alter table private.login_challenges enable row level security;
alter table private.auth_attempts enable row level security;
alter table private.auth_reauth enable row level security;
alter table private.customer_factors enable row level security;
alter table private.totp_challenges enable row level security;
revoke all on table private.customer_sessions, private.login_challenges, private.auth_attempts, private.auth_reauth, private.customer_factors, private.totp_challenges from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------------------------------------------------------------
create or replace function private.auth_session_id()
returns uuid language plpgsql stable security definer set search_path = '' as $$
begin
  return nullif((select auth.jwt()) ->> 'session_id', '')::uuid;
exception when others then
  return null;
end;
$$;
revoke all on function private.auth_session_id() from public;

-- the token's authentication methods (signed by the auth service): the password, an e-mail one-time code, a recovery link, the authenticator
create or replace function private.jwt_has_amr(p_method text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from jsonb_array_elements(case when jsonb_typeof((select auth.jwt()) -> 'amr') = 'array' then (select auth.jwt()) -> 'amr' else '[]'::jsonb end) a
                  where a ->> 'method' = p_method)
$$;
revoke all on function private.jwt_has_amr(text) from public;

create or replace function private.second_step_enforced()
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((select value = 'true'::jsonb from private.auth_settings where key = 'customer.second_step_enforced'), true)
$$;
revoke all on function private.second_step_enforced() from public;

-- the session in the token is an authorized customer session: it has a live row, the auth service still holds it for the same user, and the absolute deadline is not past
create or replace function private.customer_session_ok()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from private.customer_sessions p
    join auth.sessions s on s.id = p.session_id and s.user_id = p.user_id
    where p.session_id = private.auth_session_id() and p.user_id = (select auth.uid())
      and p.revoked_at is null and p.expires_at > now() and (s.not_after is null or s.not_after > now()))
$$;
revoke all on function private.customer_session_ok() from public;

-- the freshness of the authenticator verification of a staff session; 'staff.mfa_max_age_hours' = 0 switches the rule off
create or replace function private.staff_mfa_fresh()
returns boolean language plpgsql stable security definer set search_path = '' as $$
declare hours integer := coalesce((select (value #>> '{}')::integer from private.auth_settings where key = 'staff.mfa_max_age_hours'), 0);
begin
  if hours <= 0 then
    return true;
  end if;
  return exists (select 1 from auth.mfa_amr_claims c where c.session_id = private.auth_session_id() and c.authentication_method = 'totp'
                   and c.updated_at > now() - make_interval(hours => hours));
end;
$$;
revoke all on function private.staff_mfa_fresh() from public;

-- the same rule as before, plus the optional maximum age of the authenticator verification (a token refresh never changes the auth service's record of it)
create or replace function private.mfa_satisfied()
returns boolean language plpgsql stable security definer set search_path = '' as $$
declare
  required boolean;
begin
  select (value ->> 'required')::boolean into required from private.business_policies where key = 'admin.mfa';
  if required is null then
    required := true;
  end if;
  if not required then
    return true;
  end if;
  if coalesce((select auth.jwt()) ->> 'aal', '') <> 'aal2' then
    return false;
  end if;
  if private.via_gateway() and not private.gateway_session_is_aal2() then
    return false;
  end if;
  return private.staff_mfa_fresh();
end;
$$;

-- who may read customer data: an authorized customer session, or an active staff member who passed the authenticator rule. Off (everyone) while the owner has not switched enforcement on.
create or replace function private.session_access_ok()
returns boolean language sql stable security definer set search_path = '' as $$
  select (not private.second_step_enforced()) or private.customer_session_ok()
         or (exists (select 1 from private.staff_members sm where sm.user_id = (select auth.uid()) and sm.is_active) and private.mfa_satisfied())
$$;
revoke all on function private.session_access_ok() from public;
grant execute on function private.session_access_ok() to authenticated;

create or replace function private.require_customer_session()
returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.session_access_ok() then
    raise exception 'permission denied: the second sign-in step is not complete' using errcode = '42501';
  end if;
end;
$$;
revoke all on function private.require_customer_session() from public;
grant execute on function private.require_customer_session() to authenticated;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- The restrictive policies: every customer-readable table
-- ---------------------------------------------------------------------------------------------------------------------------------
do $pol$
declare t text;
begin
  foreach t in array array['customers', 'customer_accounts', 'quotations', 'quotation_lines', 'orders', 'order_items', 'order_tracking_events', 'payments', 'loyalty_ledger',
                           'order_refunds', 'order_refund_items', 'order_packages', 'order_package_events'] loop
    execute format('drop policy if exists second_step_required on public.%I', t);
    execute format('create policy second_step_required on public.%I as restrictive for all to authenticated using (private.session_access_ok()) with check (private.session_access_ok())', t);
  end loop;
end
$pol$;

-- the four customer functions refuse an unverified session; the originals are kept for the rollback
do $fn$
declare
  sig text;
  def text;
  patched text;
begin
  foreach sig in array array['public.create_my_customer_profile(text,text,text,text)', 'public.claim_customer_profile(text)'] loop
    def := pg_get_functiondef(sig::regprocedure);
    patched := regexp_replace(def, E'\nbegin\n', E'\nbegin\n  perform private.require_customer_session();\n', '');
    if patched = def or position('perform private.require_customer_session()' in patched) = 0 then
      raise exception 'could not add the second-step check to %', sig;
    end if;
    execute patched;
  end loop;
  foreach sig in array array['public.my_attachments(uuid)', 'public.my_attachment_download(uuid)'] loop
    def := pg_get_functiondef(sig::regprocedure);
    patched := replace(def, 'private.owns_order(r.order_id)', 'private.owns_order(r.order_id) and private.session_access_ok()');
    if patched = def then
      raise exception 'could not add the second-step check to %', sig;
    end if;
    execute patched;
  end loop;
end
$fn$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- Second step 1: the authenticator (native TOTP verified by the auth service)
-- ---------------------------------------------------------------------------------------------------------------------------------
create or replace function private.start_customer_session(p_method text, p_remember boolean)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  sid uuid := private.auth_session_id();
  uid uuid := (select auth.uid());
  hours integer;
  deadline timestamptz;
begin
  hours := coalesce((select (value #>> '{}')::integer from private.auth_settings where key = case when p_remember then 'customer.session_hours_remembered' else 'customer.session_hours' end),
                    case when p_remember then 720 else 168 end);
  deadline := now() + make_interval(hours => hours);
  -- the auth service must hold this very session for this very user
  if sid is null or uid is null or not exists (select 1 from auth.sessions s where s.id = sid and s.user_id = uid and (s.not_after is null or s.not_after > now())) then
    raise exception 'permission denied: no sign-in session' using errcode = '42501';
  end if;
  insert into private.customer_sessions (session_id, user_id, method, remember, verified_at, expires_at)
  values (sid, uid, p_method, p_remember, now(), deadline)
  on conflict (session_id) do nothing;   -- the deadline of a session is set once and never moves
  return jsonb_build_object('method', (select method from private.customer_sessions where session_id = sid), 'expires_at', (select expires_at from private.customer_sessions where session_id = sid));
end;
$$;
revoke all on function private.start_customer_session(text, boolean) from public;

create or replace function public.complete_totp_login(p_challenge uuid, p_remember boolean default false)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  uid uuid := (select auth.uid());
  sid uuid := private.auth_session_id();
  fid uuid;
begin
  if uid is null or sid is null or p_challenge is null then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  -- password first, then the authenticator, both in the token of this session; and the auth service's own record shows a fresh authenticator verification for THIS session
  if coalesce((select auth.jwt()) ->> 'aal', '') <> 'aal2' or not private.jwt_has_amr('password') or not private.jwt_has_amr('totp')
     or not exists (select 1 from auth.mfa_amr_claims c where c.session_id = sid and c.authentication_method = 'totp' and c.updated_at > now() - interval '2 minutes') then
    raise exception 'permission denied: the authenticator was not verified for this sign-in' using errcode = '42501';
  end if;
  -- The verification is named and OWNED. Before the code was checked, the server registered the challenge it opened for this customer, this very session and an authorized factor
  -- (admin.auth_register_challenge). Here the challenge is consumed atomically (one statement, row locked), only by the session that owns it, once, within five minutes of registration;
  -- then the auth service's own record must show it verified just now for a factor of this account that is still authorized and not revoked. Nothing depends on the challenge id being secret.
  update private.totp_challenges t set used_at = now()
   where t.challenge_id = p_challenge and t.user_id = uid and t.session_id = sid and t.used_at is null and t.registered_at > now() - interval '5 minutes'
  returning t.factor_id into fid;
  if fid is null then
    raise exception 'permission denied: this verification does not belong to this sign-in, or was already used' using errcode = '42501';
  end if;
  if not exists (select 1 from auth.mfa_challenges c join auth.mfa_factors f on f.id = c.factor_id
                  where c.id = p_challenge and c.factor_id = fid and f.user_id = uid and f.status = 'verified' and c.verified_at is not null and c.verified_at > now() - interval '2 minutes')
     or not exists (select 1 from private.customer_factors cf where cf.factor_id = fid and cf.user_id = uid and cf.authorized_at is not null and cf.revoked_at is null) then
    raise exception 'permission denied: this authenticator was not set up through the account Security page' using errcode = '42501';   -- rolls the consumption back
  end if;
  return private.start_customer_session('totp', coalesce(p_remember, false));
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- Second step 2: the e-mail code
-- ---------------------------------------------------------------------------------------------------------------------------------
-- Issued ONLY through the staff gateway (the server holds the secret connection; a signed-in customer cannot call it directly, so cannot read the code). Returns the plaintext code once.
create schema if not exists admin;
create or replace function admin.auth_issue_login_code(p_remember boolean, p_ip_hash text default null)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  uid uuid := (select auth.uid());
  sid uuid := private.auth_session_id();
  mail text;
  last_issue timestamptz;
  num bigint;
  code text;
  cid uuid := gen_random_uuid();
  key bytea;
begin
  if not private.via_gateway() then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  if uid is null or sid is null or not exists (select 1 from auth.sessions s where s.id = sid and s.user_id = uid and (s.not_after is null or s.not_after > now())) then
    raise exception 'permission denied: no sign-in session' using errcode = '42501';
  end if;
  -- password first: a session that began with an e-mail link, a one-time code or a recovery link has no password in its token
  if not private.jwt_has_amr('password') then
    raise exception 'permission denied: sign in with your password first' using errcode = '42501';
  end if;
  if private.customer_session_ok() then
    raise exception 'this sign-in is already complete' using errcode = '55000';
  end if;
  select u.email into mail from auth.users u where u.id = uid and u.email is not null;
  if mail is null then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  -- limits: 60 seconds between codes for a session, 6 codes an hour for an account, 30 an hour for a network address, and the failures of the last hour count across every code
  select max(at) into last_issue from private.auth_attempts where session_id = sid and kind = 'code_issue';
  if last_issue is not null and last_issue > now() - interval '60 seconds' then
    raise exception 'wait a minute before asking for another code' using errcode = '54000';
  end if;
  if (select count(*) from private.auth_attempts where user_id = uid and kind = 'code_issue' and at > now() - interval '1 hour') >= 6
     or (p_ip_hash is not null and (select count(*) from private.auth_attempts where ip_hash = p_ip_hash and kind = 'code_issue' and at > now() - interval '1 hour') >= 30) then
    raise exception 'too many codes were requested: try again later' using errcode = '54000';
  end if;
  if (select count(*) from private.auth_attempts where user_id = uid and kind = 'code_fail' and at > now() - interval '1 hour') >= 15 then
    raise exception 'too many wrong codes: try again later' using errcode = '54000';
  end if;
  -- six digits from the cryptographic generator; values that would bias the result are drawn again
  loop
    num := ('x' || encode(extensions.gen_random_bytes(4), 'hex'))::bit(32)::bigint;
    exit when num < 4294000000;
  end loop;
  code := lpad((num % 1000000)::text, 6, '0');
  select secret into key from private.auth_secrets where name = 'login_code_hmac';
  update private.login_challenges set superseded_at = now() where session_id = sid and consumed_at is null and superseded_at is null;
  insert into private.login_challenges (id, user_id, session_id, purpose, code_hmac, remember, ip_hash, expires_at)
  values (cid, uid, sid, 'customer_login', extensions.hmac(convert_to(cid::text || ':' || uid::text || ':' || sid::text || ':customer_login:' || code, 'UTF8'), key, 'sha256'), coalesce(p_remember, false), p_ip_hash, now() + interval '10 minutes');
  insert into private.auth_attempts (user_id, session_id, ip_hash, kind) values (uid, sid, p_ip_hash, 'code_issue');
  return jsonb_build_object('challenge_id', cid, 'code', code, 'email', mail, 'expires_in_seconds', 600);
end;
$$;

-- A code that could not be e-mailed is cancelled, so it can never be used (the next request is allowed at once: the failure was ours)
create or replace function admin.auth_cancel_login_code(p_challenge_id uuid)
returns void language plpgsql volatile security definer set search_path = '' as $$
begin
  if not private.via_gateway() then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  update private.login_challenges set superseded_at = now() where id = p_challenge_id and user_id = (select auth.uid()) and consumed_at is null;
  -- an undelivered code does not count against the cooldown or the hourly limits
  update private.auth_attempts set kind = 'code_undelivered' where id = (select max(id) from private.auth_attempts where session_id = private.auth_session_id() and kind = 'code_issue');
end;
$$;

-- Callable with the customer's own token (a direct call needs the code, which only the e-mail carries). All the checks and the counting are in ONE statement under a row lock, so two
-- simultaneous attempts cannot both succeed and cannot both be missed; a wrong answer says nothing about why.
create or replace function public.verify_login_code(p_code text)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  uid uuid := (select auth.uid());
  sid uuid := private.auth_session_id();
  ch private.login_challenges%rowtype;
  key bytea;
  expected bytea;
  started jsonb;
begin
  if uid is null or sid is null or not exists (select 1 from auth.sessions s where s.id = sid and s.user_id = uid and (s.not_after is null or s.not_after > now())) then
    raise exception 'permission denied: no sign-in session' using errcode = '42501';
  end if;
  if not private.jwt_has_amr('password') then
    raise exception 'permission denied: sign in with your password first' using errcode = '42501';
  end if;
  if private.customer_session_ok() then
    return jsonb_build_object('ok', true, 'already', true);
  end if;
  if p_code is null or p_code !~ '^[0-9]{6}$' then
    return jsonb_build_object('ok', false, 'reason', 'invalid');
  end if;
  if (select count(*) from private.auth_attempts where user_id = uid and kind = 'code_fail' and at > now() - interval '1 hour') >= 15 then
    return jsonb_build_object('ok', false, 'reason', 'locked');
  end if;
  select * into ch from private.login_challenges where session_id = sid and user_id = uid and consumed_at is null and superseded_at is null order by created_at desc limit 1 for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'invalid');
  end if;
  if ch.expires_at <= now() then
    return jsonb_build_object('ok', false, 'reason', 'expired');
  end if;
  if ch.attempts >= 5 then
    return jsonb_build_object('ok', false, 'reason', 'locked');
  end if;
  select secret into key from private.auth_secrets where name = 'login_code_hmac';
  expected := extensions.hmac(convert_to(ch.id::text || ':' || uid::text || ':' || sid::text || ':customer_login:' || p_code, 'UTF8'), key, 'sha256');
  if expected is distinct from ch.code_hmac then
    update private.login_challenges set attempts = attempts + 1 where id = ch.id;
    insert into private.auth_attempts (user_id, session_id, kind) values (uid, sid, 'code_fail');
    return jsonb_build_object('ok', false, 'reason', case when ch.attempts + 1 >= 5 then 'locked' else 'invalid' end);
  end if;
  update private.login_challenges set consumed_at = now() where id = ch.id;
  started := private.start_customer_session('email_otp', ch.remember);
  return jsonb_build_object('ok', true, 'expires_at', started -> 'expires_at');
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- Authenticator rate limiting, fresh authentication for security settings, revocation, status
-- ---------------------------------------------------------------------------------------------------------------------------------
create or replace function admin.auth_check_totp_allowed(p_ip_hash text default null)
returns void language plpgsql stable security definer set search_path = '' as $$
declare uid uuid := (select auth.uid());
begin
  if not private.via_gateway() then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  if (select count(*) from private.auth_attempts where user_id = uid and kind = 'totp_fail' and at > now() - interval '15 minutes') >= 10
     or (p_ip_hash is not null and (select count(*) from private.auth_attempts where ip_hash = p_ip_hash and kind = 'totp_fail' and at > now() - interval '15 minutes') >= 40) then
    raise exception 'too many attempts: try again in a few minutes' using errcode = '54000';
  end if;
end;
$$;
create or replace function admin.auth_record_totp_failure(p_ip_hash text default null)
returns void language plpgsql volatile security definer set search_path = '' as $$
begin
  if not private.via_gateway() then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  insert into private.auth_attempts (user_id, session_id, ip_hash, kind) values ((select auth.uid()), private.auth_session_id(), p_ip_hash, 'totp_fail');
end;
$$;

-- the server checked the password again for a security change; it is fresh for ten minutes. Only the gateway can write it.
create or replace function admin.auth_mark_reauth()
returns void language plpgsql volatile security definer set search_path = '' as $$
begin
  if not private.via_gateway() or not private.customer_session_ok() then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  insert into private.auth_reauth (session_id, user_id, at) values (private.auth_session_id(), (select auth.uid()), now())
  on conflict (session_id) do update set at = now() where private.auth_reauth.user_id = excluded.user_id;
end;
$$;
create or replace function admin.auth_reauth_fresh()
returns boolean language sql stable security definer set search_path = '' as $$
  select private.via_gateway() and private.customer_session_ok()
         and exists (select 1 from private.auth_reauth r where r.session_id = private.auth_session_id() and r.user_id = (select auth.uid()) and r.at > now() - interval '10 minutes')
$$;

-- after a factor change or a password change: every OTHER sign-in of this account loses its authorization (the application also asks the auth service to end them)
create or replace function public.revoke_my_other_sessions()
returns integer language plpgsql volatile security definer set search_path = '' as $$
declare n integer;
begin
  if (select auth.uid()) is null or not private.session_access_ok() then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  update private.customer_sessions set revoked_at = now() where user_id = (select auth.uid()) and session_id is distinct from private.auth_session_id() and revoked_at is null;
  get diagnostics n = row_count;
  return n;
end;
$$;


-- Enrollment authorization (gateway only). begin: right after the auth service created the (unverified) factor, by a fully verified customer session that confirmed the password in the last 10 minutes.
-- register: the server opened an authenticator challenge for the signed-in customer's authorized factor and records its owner BEFORE the code is checked. Gateway only; the owner is taken from the
-- verified token (customer and session), never from a parameter. A challenge can be registered once, and only while it is new and unverified.
create or replace function admin.auth_register_challenge(p_challenge uuid)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare
  uid uuid := (select auth.uid());
  sid uuid := private.auth_session_id();
  fid uuid;
  rows int;
begin
  if not private.via_gateway() or uid is null or sid is null or p_challenge is null or not private.jwt_has_amr('password')
     or not exists (select 1 from auth.sessions s where s.id = sid and s.user_id = uid and (s.not_after is null or s.not_after > now())) then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  select c.factor_id into fid
    from auth.mfa_challenges c join auth.mfa_factors f on f.id = c.factor_id
    join auth.sessions s on s.id = sid
   where c.id = p_challenge and f.user_id = uid and f.status = 'verified' and c.verified_at is null
     and c.created_at > now() - interval '2 minutes' and c.created_at >= s.created_at - interval '5 seconds';
  if fid is null or not exists (select 1 from private.customer_factors cf where cf.factor_id = fid and cf.user_id = uid and cf.authorized_at is not null and cf.revoked_at is null) then
    raise exception 'permission denied: no such new challenge of your authenticator' using errcode = '42501';
  end if;
  insert into private.totp_challenges (challenge_id, user_id, session_id, factor_id) values (p_challenge, uid, sid, fid) on conflict do nothing;
  get diagnostics rows = row_count;
  if rows = 0 then
    raise exception 'permission denied: this challenge already has an owner' using errcode = '42501';
  end if;
end;
$$;

create or replace function admin.auth_begin_factor(p_factor_id uuid)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare uid uuid := (select auth.uid());
begin
  if not private.via_gateway() or not private.customer_session_ok() or not coalesce(admin.auth_reauth_fresh(), false) then
    raise exception 'permission denied: a verified sign-in and a recent password confirmation are required' using errcode = '42501';
  end if;
  if not exists (select 1 from auth.mfa_factors f where f.id = p_factor_id and f.user_id = uid and f.factor_type = 'totp' and f.status = 'unverified' and f.created_at > now() - interval '15 minutes') then
    raise exception 'permission denied: no such new authenticator' using errcode = '42501';
  end if;
  insert into private.customer_factors (factor_id, user_id, session_id) values (p_factor_id, uid, private.auth_session_id())
  on conflict (factor_id) do nothing;
end;
$$;

-- authorize: after the auth service verified the factor with a code. Same account, the very session that began it, a fresh password confirmation, and a successful verification of THIS factor just now.
create or replace function admin.auth_authorize_factor(p_factor_id uuid)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare uid uuid := (select auth.uid());
begin
  if not private.via_gateway() or not private.customer_session_ok() or not coalesce(admin.auth_reauth_fresh(), false) then
    raise exception 'permission denied: a verified sign-in and a recent password confirmation are required' using errcode = '42501';
  end if;
  if not exists (select 1 from private.customer_factors cf where cf.factor_id = p_factor_id and cf.user_id = uid and cf.session_id = private.auth_session_id() and cf.authorized_at is null and cf.revoked_at is null
                 and cf.begun_at > now() - interval '30 minutes')
     or not exists (select 1 from auth.mfa_factors f where f.id = p_factor_id and f.user_id = uid and f.status = 'verified')
     or not exists (select 1 from auth.mfa_challenges c where c.factor_id = p_factor_id and c.verified_at is not null and c.verified_at > now() - interval '2 minutes') then
    raise exception 'permission denied: this authenticator cannot be activated' using errcode = '42501';
  end if;
  update private.customer_factors set authorized_at = now() where factor_id = p_factor_id;
end;
$$;

-- revoke: after the auth service removed the factor (or when one must stop counting). It also ends the authorization of every OTHER session that signed in with an authenticator.
create or replace function admin.auth_revoke_factor(p_factor_id uuid)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare uid uuid := (select auth.uid());
begin
  if not private.via_gateway() or not private.customer_session_ok() or not coalesce(admin.auth_reauth_fresh(), false) then
    raise exception 'permission denied: a verified sign-in and a recent password confirmation are required' using errcode = '42501';
  end if;
  update private.customer_factors set revoked_at = now() where factor_id = p_factor_id and user_id = uid and revoked_at is null;
  update private.customer_sessions set revoked_at = now() where user_id = uid and method = 'totp' and session_id is distinct from private.auth_session_id() and revoked_at is null;
end;
$$;

-- what the sign-in screens need (readable without the second step: it says nothing about the account's data)
create or replace function public.my_auth_status()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  uid uuid := (select auth.uid());
  p private.customer_sessions%rowtype;
begin
  if uid is null then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  select * into p from private.customer_sessions where session_id = private.auth_session_id() and user_id = uid and revoked_at is null and expires_at > now();
  return jsonb_build_object('verified', found, 'method', p.method, 'remember', p.remember, 'expires_at', p.expires_at,
    'password_authenticated', private.jwt_has_amr('password'),
    -- only an authenticator set up through our enrollment counts; one made directly with the auth service is not offered at sign-in
    'authenticator_enabled', exists (select 1 from private.customer_factors cf join auth.mfa_factors f on f.id = cf.factor_id where cf.user_id = uid and cf.authorized_at is not null and cf.revoked_at is null
                                      and f.user_id = uid and f.factor_type = 'totp' and f.status = 'verified'),
    'authorized_factor_id', (select cf.factor_id from private.customer_factors cf join auth.mfa_factors f on f.id = cf.factor_id where cf.user_id = uid and cf.authorized_at is not null and cf.revoked_at is null
                              and f.user_id = uid and f.factor_type = 'totp' and f.status = 'verified' order by cf.authorized_at desc limit 1),
    'unrecognized_authenticator', exists (select 1 from auth.mfa_factors f where f.user_id = uid and f.factor_type = 'totp' and f.status = 'verified'
                                           and not exists (select 1 from private.customer_factors cf where cf.factor_id = f.id and cf.authorized_at is not null and cf.revoked_at is null)),
    'code_sent_at', (select max(a.at) from private.auth_attempts a where a.session_id = private.auth_session_id() and a.kind = 'code_issue'),
    'code_live', exists (select 1 from private.login_challenges c where c.session_id = private.auth_session_id() and c.user_id = uid and c.consumed_at is null and c.superseded_at is null
                           and c.expires_at > now() and c.attempts < 5),
    'enforced', private.second_step_enforced());
end;
$$;

-- staff: is the authenticator verification of this session recent enough (used to show the second-step page again instead of a refusal)
create or replace function admin.my_mfa_fresh()
returns boolean language sql stable security definer set search_path = '' as $$ select private.staff_mfa_fresh() $$;

do $grants$
declare f text;
begin
  foreach f in array array['public.complete_totp_login(uuid, boolean)', 'public.verify_login_code(text)', 'public.revoke_my_other_sessions()', 'public.my_auth_status()'] loop
    execute format('revoke all on function %s from public, anon, service_role', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  foreach f in array array['admin.auth_issue_login_code(boolean, text)', 'admin.auth_cancel_login_code(uuid)', 'admin.auth_check_totp_allowed(text)', 'admin.auth_record_totp_failure(text)',
                           'admin.auth_mark_reauth()', 'admin.auth_reauth_fresh()', 'admin.my_mfa_fresh()', 'admin.auth_begin_factor(uuid)', 'admin.auth_authorize_factor(uuid)', 'admin.auth_revoke_factor(uuid)', 'admin.auth_register_challenge(uuid)'] loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role', f);
    execute format('grant execute on function %s to m1_staff_gateway', f);
  end loop;
end
$grants$;
