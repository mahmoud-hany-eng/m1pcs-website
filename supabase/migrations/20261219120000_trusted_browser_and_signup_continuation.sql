-- PLAT-0022: first-time authenticator enrolment without a second password entry, the new-signup continuation, and the staff trusted browser. Additive; nothing changes for anyone until the
-- application starts using the new functions. Previously applied migrations are not edited: the functions that change are replaced here (their earlier definitions are kept in
-- private.release_function_backups for the rollback).
--
-- 1. FIRST ENROLMENT EVIDENCE (customers). The server may open a 20-minute window on ONE customer session (private.customer_sessions.enroll_until) when that session has just completed the
--    second step with the e-mail code after a PASSWORD sign-in (or is a brand-new signup session), and the account has no authenticator at all. While the window is open the enrolment functions
--    accept it in place of the "password confirmed in the last 10 minutes" mark. It is never available for removal or replacement, never after an authenticator exists, and never to another session.
-- 2. SIGNUP CONTINUATION. At signup the server stores a one-way hash of a random secret that only the signing-up browser holds (a cookie). The confirmation link, opened in that browser within 24 hours,
--    may turn the confirmation session into a first customer session ONCE (method 'signup'); anything else requires the normal password sign-in.
-- 3. STAFF TRUSTED BROWSER. After a genuine authenticator verification a staff member may trust a browser for 24 hours (fixed deadline). A later password sign-in from that browser is bound to the trust
--    record by the server; private.mfa_satisfied() then accepts that session WITHOUT a second-level token, but only while every condition holds. Sensitive functions still demand the real thing.
do $need$
begin
  if to_regprocedure('extensions.digest(bytea,text)') is null then
    raise exception 'the pgcrypto functions are not available in the extensions schema: nothing was changed' using errcode = '55000';
  end if;
end
$need$;

insert into private.release_function_backups (signature, def)
select 'plat0022:' || sig, pg_get_functiondef(sig::regprocedure)
from (values ('private.mfa_satisfied()'), ('admin.auth_begin_factor(uuid)'), ('admin.auth_authorize_factor(uuid)')) v (sig)
on conflict (signature) do nothing;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. Customers: first enrolment evidence and the signup session
-- ---------------------------------------------------------------------------------------------------------------------------------
alter table private.customer_sessions add column if not exists enroll_until timestamptz;
alter table private.customer_sessions drop constraint if exists customer_sessions_method_check;
alter table private.customer_sessions add constraint customer_sessions_method_check check (method in ('email_otp', 'totp', 'signup'));

create table if not exists private.signup_continuations (
  user_id uuid primary key,
  secret_hash bytea not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  session_id uuid,
  onboarding_done_at timestamptz
);
alter table private.signup_continuations enable row level security;
revoke all on table private.signup_continuations from public, anon, authenticated, service_role;

-- the conditions every first enrolment needs, whatever the window says: no authenticator on the account at all (an unrecognized one counts), and the session is a live, authorized customer session
create or replace function private.first_enrollment_possible()
returns boolean language sql stable security definer set search_path = '' as $$
  select private.customer_session_ok()
     and not exists (select 1 from private.customer_factors cf where cf.user_id = (select auth.uid()) and cf.authorized_at is not null and cf.revoked_at is null)
     -- a verified authenticator that this very session is in the middle of enrolling (begun through our functions, not yet activated) does not count as an existing one
     and not exists (select 1 from auth.mfa_factors f where f.user_id = (select auth.uid()) and f.factor_type = 'totp' and f.status = 'verified'
                       and not exists (select 1 from private.customer_factors cf where cf.factor_id = f.id and cf.user_id = f.user_id and cf.session_id = private.auth_session_id()
                                         and cf.authorized_at is null and cf.revoked_at is null and cf.begun_at > now() - interval '30 minutes'))
$$;
revoke all on function private.first_enrollment_possible() from public;

-- the server opens the window right after the e-mail code (or the signup) proved this session
create or replace function admin.auth_open_first_enrollment()
returns boolean language plpgsql volatile security definer set search_path = '' as $$
declare
  uid uuid := (select auth.uid());
  sid uuid := private.auth_session_id();
  n int;
begin
  if not private.via_gateway() or uid is null or sid is null or not private.first_enrollment_possible() then
    return false;
  end if;
  update private.customer_sessions p set enroll_until = now() + interval '20 minutes'
   where p.session_id = sid and p.user_id = uid and p.revoked_at is null and p.verified_at > now() - interval '20 minutes'
     and ((p.method = 'email_otp' and private.jwt_has_amr('password')) or p.method = 'signup');
  get diagnostics n = row_count;
  return n = 1;
end;
$$;

create or replace function admin.auth_first_enrollment_ok()
returns boolean language sql stable security definer set search_path = '' as $$
  select private.via_gateway() and private.first_enrollment_possible()
     and exists (select 1 from private.customer_sessions p where p.session_id = private.auth_session_id() and p.user_id = (select auth.uid())
                   and p.revoked_at is null and p.enroll_until is not null and p.enroll_until > now())
$$;

-- what the setup page asks: may this session enrol now (a fresh password mark, or the first-enrolment window)?
create or replace function admin.auth_enroll_allowed()
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce(admin.auth_reauth_fresh(), false) or coalesce(admin.auth_first_enrollment_ok(), false)
$$;

create or replace function admin.auth_begin_factor(p_factor_id uuid)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare uid uuid := (select auth.uid());
begin
  if not private.via_gateway() or not private.customer_session_ok() or not coalesce(admin.auth_enroll_allowed(), false) then
    raise exception 'permission denied: a verified sign-in and a recent password confirmation are required' using errcode = '42501';
  end if;
  if not exists (select 1 from auth.mfa_factors f where f.id = p_factor_id and f.user_id = uid and f.factor_type = 'totp' and f.status = 'unverified' and f.created_at > now() - interval '15 minutes') then
    raise exception 'permission denied: no such new authenticator' using errcode = '42501';
  end if;
  -- an earlier attempt that was never finished is closed (the application discards its unverified authenticator): one pending enrolment at a time
  update private.customer_factors set revoked_at = now() where user_id = uid and authorized_at is null and revoked_at is null and factor_id <> p_factor_id;
  insert into private.customer_factors (factor_id, user_id, session_id) values (p_factor_id, uid, private.auth_session_id())
  on conflict (factor_id) do nothing;
end;
$$;

create or replace function admin.auth_authorize_factor(p_factor_id uuid)
returns void language plpgsql volatile security definer set search_path = '' as $$
declare uid uuid := (select auth.uid());
begin
  if not private.via_gateway() or not private.customer_session_ok() or not coalesce(admin.auth_enroll_allowed(), false) then
    raise exception 'permission denied: a verified sign-in and a recent password confirmation are required' using errcode = '42501';
  end if;
  if not exists (select 1 from private.customer_factors cf where cf.factor_id = p_factor_id and cf.user_id = uid and cf.session_id = private.auth_session_id() and cf.authorized_at is null and cf.revoked_at is null
                 and cf.begun_at > now() - interval '30 minutes')
     or not exists (select 1 from auth.mfa_factors f where f.id = p_factor_id and f.user_id = uid and f.status = 'verified')
     or not exists (select 1 from auth.mfa_challenges c where c.factor_id = p_factor_id and c.verified_at is not null and c.verified_at > now() - interval '2 minutes') then
    raise exception 'permission denied: this authenticator cannot be activated' using errcode = '42501';
  end if;
  update private.customer_factors set authorized_at = now() where factor_id = p_factor_id;
  update private.customer_sessions set enroll_until = null where session_id = private.auth_session_id();   -- the window is spent
end;
$$;

-- signup continuation ----------------------------------------------------------------------------------------------------------------
-- The server creates it right after the auth service accepted a NEW signup: the account must be brand new and unconfirmed. Only a hash is kept.
create or replace function admin.auth_create_signup_continuation(p_user_id uuid, p_secret text)
returns boolean language plpgsql volatile security definer set search_path = '' as $$
begin
  if not private.via_gateway() or p_user_id is null or p_secret is null or char_length(p_secret) < 32 then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  if not exists (select 1 from auth.users u where u.id = p_user_id and u.email_confirmed_at is null and u.created_at > now() - interval '10 minutes') then
    return false;
  end if;
  insert into private.signup_continuations (user_id, secret_hash, expires_at)
  values (p_user_id, extensions.digest(convert_to(p_secret, 'UTF8'), 'sha256'), now() + interval '24 hours')
  on conflict (user_id) do update set secret_hash = excluded.secret_hash, created_at = now(), expires_at = excluded.expires_at, consumed_at = null, session_id = null, onboarding_done_at = null
   where private.signup_continuations.consumed_at is null;
  return true;
end;
$$;

-- the confirmation link was opened by the browser that holds the secret: the confirmation session becomes the first customer session, once
create or replace function admin.auth_start_signup_session(p_secret text)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  uid uuid := (select auth.uid());
  sid uuid := private.auth_session_id();
  c private.signup_continuations%rowtype;
begin
  if not private.via_gateway() or uid is null or sid is null or p_secret is null then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  select * into c from private.signup_continuations where user_id = uid for update;
  if not found or c.consumed_at is not null or c.expires_at <= now()
     or c.secret_hash is distinct from extensions.digest(convert_to(p_secret, 'UTF8'), 'sha256') then
    raise exception 'permission denied: this sign-up cannot be continued here' using errcode = '42501';
  end if;
  -- a brand-new account that was confirmed just now, with no earlier customer session, and a live session of the auth service that is not a password-recovery session
  if not exists (select 1 from auth.users u where u.id = uid and u.email_confirmed_at is not null and u.email_confirmed_at > now() - interval '15 minutes')
     or exists (select 1 from private.customer_sessions p where p.user_id = uid)
     or private.jwt_has_amr('recovery')
     or not exists (select 1 from auth.sessions s where s.id = sid and s.user_id = uid and (s.not_after is null or s.not_after > now()) and s.created_at > now() - interval '15 minutes') then
    raise exception 'permission denied: this sign-up cannot be continued here' using errcode = '42501';
  end if;
  update private.signup_continuations set consumed_at = now(), session_id = sid where user_id = uid;
  perform private.audit('customer.signup_continued', 'customer_account', uid::text, '{}'::jsonb);
  return private.start_customer_session('signup', false);
end;
$$;

create or replace function admin.auth_onboarding_pending()
returns boolean language sql stable security definer set search_path = '' as $$
  select private.via_gateway() and private.customer_session_ok()
     and exists (select 1 from private.signup_continuations c where c.user_id = (select auth.uid()) and c.session_id = private.auth_session_id() and c.consumed_at is not null and c.onboarding_done_at is null)
     and private.first_enrollment_possible()
$$;

create or replace function admin.auth_finish_onboarding()
returns void language plpgsql volatile security definer set search_path = '' as $$
begin
  if not private.via_gateway() or not private.customer_session_ok() then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  update private.signup_continuations set onboarding_done_at = now() where user_id = (select auth.uid()) and session_id = private.auth_session_id() and onboarding_done_at is null;
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. Staff trusted browser
-- ---------------------------------------------------------------------------------------------------------------------------------
create table if not exists private.staff_trusted_browsers (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  secret_hash bytea not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  revoked_reason text,
  password_fp bytea not null,
  factors_fp text not null,
  last_used_at timestamptz,
  check (expires_at > created_at)
);
create index if not exists staff_trusted_browsers_user_idx on private.staff_trusted_browsers (user_id);
create table if not exists private.staff_trusted_sessions (
  session_id uuid primary key,
  browser_id uuid not null references private.staff_trusted_browsers (id) on delete cascade,
  user_id uuid not null,
  bound_at timestamptz not null default now()
);
alter table private.staff_trusted_browsers enable row level security;
alter table private.staff_trusted_sessions enable row level security;
revoke all on table private.staff_trusted_browsers, private.staff_trusted_sessions from public, anon, authenticated, service_role;

-- what the trust is tied to besides the browser secret: the password hash and the set of verified authenticators. If either changes, by any route, the trust stops counting.
create or replace function private.staff_password_fp(p_user uuid)
returns bytea language sql stable security definer set search_path = '' as $$
  select extensions.digest(convert_to(coalesce((select u.encrypted_password from auth.users u where u.id = p_user), ''), 'UTF8'), 'sha256')
$$;
revoke all on function private.staff_password_fp(uuid) from public;
create or replace function private.staff_factors_fp(p_user uuid)
returns text language sql stable security definer set search_path = '' as $$
  select coalesce(md5(string_agg(f.id::text, ',' order by f.id::text)), '') from auth.mfa_factors f where f.user_id = p_user and f.factor_type = 'totp' and f.status = 'verified'
$$;
revoke all on function private.staff_factors_fp(uuid) from public;

-- the session in the token is bound to a live trust record of the same person, and everything the trust depends on is unchanged
create or replace function private.trusted_session_ok()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
      from private.staff_trusted_sessions ts
      join private.staff_trusted_browsers b on b.id = ts.browser_id
      join private.staff_members sm on sm.user_id = ts.user_id and sm.is_active
      join auth.sessions s on s.id = ts.session_id and s.user_id = ts.user_id
     where ts.session_id = private.auth_session_id() and ts.user_id = (select auth.uid()) and b.user_id = ts.user_id
       and b.revoked_at is null and b.expires_at > now()
       and (s.not_after is null or s.not_after > now())
       and b.password_fp = private.staff_password_fp(ts.user_id) and b.factors_fp = private.staff_factors_fp(ts.user_id))
$$;
revoke all on function private.trusted_session_ok() from public;

-- the strict rule is the one that existed before: a second-level token the auth service itself confirms, and a recent enough authenticator verification
create or replace function private.strict_mfa_satisfied()
returns boolean language plpgsql stable security definer set search_path = '' as $$
begin
  if coalesce((select auth.jwt()) ->> 'aal', '') <> 'aal2' then
    return false;
  end if;
  if private.via_gateway() and not private.gateway_session_is_aal2() then
    return false;
  end if;
  return private.staff_mfa_fresh();
end;
$$;
revoke all on function private.strict_mfa_satisfied() from public;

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
  return private.strict_mfa_satisfied() or private.trusted_session_ok();
end;
$$;

-- sensitive functions call this: a session that is staff ONLY because of a trusted browser must verify the authenticator again (anyone else passes through unchanged)
create or replace function private.require_strict_mfa()
returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.strict_mfa_satisfied() and private.trusted_session_ok() then
    raise exception 'permission denied: verify your authenticator again for this action' using errcode = '42501';
  end if;
end;
$$;
revoke all on function private.require_strict_mfa() from public;
grant execute on function private.require_strict_mfa() to authenticated;

-- trust: only right after a genuine authenticator verification of THIS session. The deadline is fixed here and never moves.
create or replace function admin.auth_trust_browser(p_secret text, p_replace uuid default null)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  uid uuid := (select auth.uid());
  sid uuid := private.auth_session_id();
  bid uuid;
  exp timestamptz := now() + interval '24 hours';
begin
  if not private.via_gateway() or uid is null or sid is null or p_secret is null or char_length(p_secret) < 32
     or not private.strict_mfa_satisfied()
     or not exists (select 1 from private.staff_members sm where sm.user_id = uid and sm.is_active)
     or not exists (select 1 from auth.mfa_amr_claims c where c.session_id = sid and c.authentication_method = 'totp' and c.updated_at > now() - interval '5 minutes') then
    raise exception 'permission denied: trust needs an authenticator verification just now' using errcode = '42501';
  end if;
  if p_replace is not null then
    update private.staff_trusted_browsers set revoked_at = now(), revoked_reason = 'renewed' where id = p_replace and user_id = uid and revoked_at is null;
  end if;
  insert into private.staff_trusted_browsers (user_id, secret_hash, expires_at, password_fp, factors_fp)
  values (uid, extensions.digest(convert_to(p_secret, 'UTF8'), 'sha256'), exp, private.staff_password_fp(uid), private.staff_factors_fp(uid))
  returning id into bid;
  insert into private.staff_trusted_sessions (session_id, browser_id, user_id) values (sid, bid, uid) on conflict (session_id) do update set browser_id = excluded.browser_id;
  perform private.audit('staff.browser_trusted', 'staff_member', uid::text, jsonb_build_object('browser', bid, 'expires_at', exp));
  return jsonb_build_object('browser_id', bid, 'expires_at', exp);
end;
$$;

-- a password sign-in from a browser that holds the secret: bind this session to the record (never a second-level claim, never a boolean from the browser)
create or replace function admin.auth_bind_trusted_browser(p_browser uuid, p_secret text)
returns boolean language plpgsql volatile security definer set search_path = '' as $$
declare
  uid uuid := (select auth.uid());
  sid uuid := private.auth_session_id();
  b private.staff_trusted_browsers%rowtype;
begin
  if not private.via_gateway() or uid is null or sid is null or p_browser is null or p_secret is null or not private.jwt_has_amr('password')
     or not exists (select 1 from auth.sessions s where s.id = sid and s.user_id = uid and (s.not_after is null or s.not_after > now())) then
    return false;
  end if;
  select * into b from private.staff_trusted_browsers where id = p_browser and user_id = uid;
  if not found or b.revoked_at is not null or b.expires_at <= now()
     or b.secret_hash is distinct from extensions.digest(convert_to(p_secret, 'UTF8'), 'sha256')
     or b.password_fp is distinct from private.staff_password_fp(uid) or b.factors_fp is distinct from private.staff_factors_fp(uid)
     or not exists (select 1 from private.staff_members sm where sm.user_id = uid and sm.is_active) then
    return false;
  end if;
  insert into private.staff_trusted_sessions (session_id, browser_id, user_id) values (sid, b.id, uid) on conflict (session_id) do nothing;
  update private.staff_trusted_browsers set last_used_at = now() where id = b.id;
  perform private.audit('staff.trusted_browser_signin', 'staff_member', uid::text, jsonb_build_object('browser', b.id));
  return true;
end;
$$;

create or replace function admin.auth_staff_trusted()
returns boolean language sql stable security definer set search_path = '' as $$
  select private.via_gateway() and private.trusted_session_ok()
$$;

create or replace function admin.auth_forget_browser(p_browser uuid)
returns boolean language plpgsql volatile security definer set search_path = '' as $$
declare n int;
begin
  if not private.via_gateway() or (select auth.uid()) is null then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  update private.staff_trusted_browsers set revoked_at = now(), revoked_reason = 'forgotten' where id = p_browser and user_id = (select auth.uid()) and revoked_at is null;
  get diagnostics n = row_count;
  if n > 0 then
    perform private.audit('staff.browser_forgotten', 'staff_member', (select auth.uid())::text, jsonb_build_object('browser', p_browser));
  end if;
  return n > 0;
end;
$$;

create or replace function admin.auth_revoke_my_trusted_browsers(p_reason text default 'revoked')
returns integer language plpgsql volatile security definer set search_path = '' as $$
declare n int;
begin
  if not private.via_gateway() or (select auth.uid()) is null then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  update private.staff_trusted_browsers set revoked_at = now(), revoked_reason = left(coalesce(p_reason, 'revoked'), 40) where user_id = (select auth.uid()) and revoked_at is null;
  get diagnostics n = row_count;
  if n > 0 then
    perform private.audit('staff.trusted_browsers_revoked', 'staff_member', (select auth.uid())::text, jsonb_build_object('count', n));
  end if;
  return n;
end;
$$;

create or replace function admin.auth_my_trusted_browsers()
returns jsonb language sql stable security definer set search_path = '' as $$
  select case when private.via_gateway() then coalesce(jsonb_agg(jsonb_build_object('id', b.id, 'created_at', b.created_at, 'expires_at', b.expires_at,
           'current', exists (select 1 from private.staff_trusted_sessions ts where ts.browser_id = b.id and ts.session_id = private.auth_session_id())) order by b.created_at desc), '[]'::jsonb) else '[]'::jsonb end
    from private.staff_trusted_browsers b where b.user_id = (select auth.uid()) and b.revoked_at is null and b.expires_at > now()
$$;

-- an owner ends the trust of another staff member's browsers (or their own)
create or replace function admin.revoke_staff_trusted_browsers(p_user_id uuid)
returns integer language plpgsql volatile security definer set search_path = '' as $$
declare n int;
begin
  perform private.require_permission('staff.manage');
  perform private.require_strict_mfa();
  update private.staff_trusted_browsers set revoked_at = now(), revoked_reason = 'revoked_by_owner' where user_id = p_user_id and revoked_at is null;
  get diagnostics n = row_count;
  perform private.audit('staff.trusted_browsers_revoked', 'staff_member', p_user_id::text, jsonb_build_object('count', n, 'by', 'owner'));
  return n;
end;
$$;

-- relevant changes end the trust: a role or an active flag changes, the staff member is removed, or a role's permissions change
create or replace function private.revoke_trust_for_member()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    update private.staff_trusted_browsers set revoked_at = now(), revoked_reason = 'staff_removed' where user_id = old.user_id and revoked_at is null;
    return old;
  end if;
  if new.role_code is distinct from old.role_code or new.is_active is distinct from old.is_active then
    update private.staff_trusted_browsers set revoked_at = now(), revoked_reason = case when new.is_active then 'role_changed' else 'deactivated' end where user_id = new.user_id and revoked_at is null;
  end if;
  return new;
end;
$$;
revoke all on function private.revoke_trust_for_member() from public;
drop trigger if exists staff_members_revoke_trust on private.staff_members;
create trigger staff_members_revoke_trust after update or delete on private.staff_members for each row execute function private.revoke_trust_for_member();

create or replace function private.revoke_trust_for_permissions()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  update private.staff_trusted_browsers set revoked_at = now(), revoked_reason = 'permissions_changed' where revoked_at is null;
  return null;
end;
$$;
revoke all on function private.revoke_trust_for_permissions() from public;
drop trigger if exists role_permissions_revoke_trust on private.role_permissions;
create trigger role_permissions_revoke_trust after insert or update or delete on private.role_permissions for each statement execute function private.revoke_trust_for_permissions();

-- the particularly sensitive functions: record deletion, synthetic cleanup, policy changes and the historical import commit demand the real authenticator rule (originals kept for the rollback)
do $sens$
declare
  r record;
  def text;
  patched text;
begin
  for r in select p.oid::regprocedure::text as sig, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'admin' and p.prokind = 'f' and p.prolang = (select oid from pg_language where lanname = 'plpgsql')
              and p.proname in ('records_delete', 'synthetic_customer_delete', 'synthetic_batch_delete', 'synthetic_selection_delete', 'set_policy', 'hist_commit_batch') loop
    def := pg_get_functiondef(r.sig::regprocedure);
    insert into private.release_function_backups (signature, def) values ('plat0022:' || r.sig, def) on conflict (signature) do nothing;
    patched := regexp_replace(def, E'\nbegin\n', E'\nbegin\n  perform private.require_strict_mfa();\n', '');
    if patched = def then
      raise exception 'could not add the strict authenticator check to %', r.sig;
    end if;
    execute patched;
  end loop;
end
$sens$;

do $grants$
declare f text;
begin
  foreach f in array array['admin.auth_open_first_enrollment()', 'admin.auth_first_enrollment_ok()', 'admin.auth_enroll_allowed()', 'admin.auth_create_signup_continuation(uuid, text)',
                           'admin.auth_start_signup_session(text)', 'admin.auth_onboarding_pending()', 'admin.auth_finish_onboarding()', 'admin.auth_trust_browser(text, uuid)',
                           'admin.auth_bind_trusted_browser(uuid, text)', 'admin.auth_staff_trusted()', 'admin.auth_forget_browser(uuid)', 'admin.auth_revoke_my_trusted_browsers(text)',
                           'admin.auth_my_trusted_browsers()', 'admin.auth_begin_factor(uuid)', 'admin.auth_authorize_factor(uuid)'] loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role', f);
    execute format('grant execute on function %s to m1_staff_gateway', f);
  end loop;
  revoke all on function admin.revoke_staff_trusted_browsers(uuid) from public, anon, authenticated, service_role;
  grant execute on function admin.revoke_staff_trusted_browsers(uuid) to m1_staff_gateway;
end
$grants$;
