-- TEST-ONLY. Never applied to a real Supabase project.
--
-- A real Supabase project already has the roles, the `auth` schema and the default privileges that the
-- migrations rely on. This file recreates just enough of them in a plain local PostgreSQL server so that the
-- migrations and the row level security (RLS) policies can be executed and tested without Docker, without the
-- Supabase CLI and without any account. It is NOT Supabase: GoTrue (sign-in, token issue), PostgREST (the HTTP
-- API), Realtime, Storage and the dashboard are not reproduced. See supabase/tests/REAL_SUPABASE_CHECKS.md for
-- what only a real project can show.

create role anon nologin noinherit;
create role authenticated nologin noinherit;
create role service_role nologin noinherit bypassrls;

create schema auth;

-- pgcrypto lives in the extensions schema on every Supabase project
create schema extensions;
create extension pgcrypto with schema extensions;

create table auth.users (
  id uuid primary key default gen_random_uuid(),
  email text unique,
  encrypted_password text,
  email_confirmed_at timestamptz,
  raw_app_meta_data jsonb not null default '{}'::jsonb,
  raw_user_meta_data jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  last_sign_in_at timestamptz
);

-- The real auth service keeps one row per sign-in identity of a user (PLAT-0023 counts them; the shim needs the table only).
create table auth.identities (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade
);

-- Same contract as Supabase: the claims come from the request.jwt.claims setting that PostgREST fills in.
-- The real auth service keeps one row per sign-in session (and deletes it on sign-out). The staff gateway's database
-- check reads it, so the shim has the columns that check uses, with the real enum for the assurance level.
create type auth.aal_level as enum ('aal1', 'aal2', 'aal3');
create table auth.sessions (
  id uuid primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  aal auth.aal_level,
  not_after timestamptz,
  created_at timestamptz not null default now()
);

-- the auth service's own record of each verification a session completed (one row per session and method), and of each enrolled factor
create table auth.mfa_amr_claims (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null references auth.sessions (id) on delete cascade,
  authentication_method text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (session_id, authentication_method)
);
create table auth.mfa_factors (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  factor_type text not null default 'totp',
  status text not null default 'unverified',
  created_at timestamptz not null default now()
);

-- one row per challenge; verified_at is set when the code was right
create table auth.mfa_challenges (
  id uuid primary key default gen_random_uuid(),
  factor_id uuid not null references auth.mfa_factors (id) on delete cascade,
  created_at timestamptz not null default now(),
  verified_at timestamptz
);

create function auth.jwt() returns jsonb
  language sql stable
as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;

create function auth.uid() returns uuid
  language sql stable
as $$
  select nullif(
    coalesce(nullif(current_setting('request.jwt.claim.sub', true), ''), (auth.jwt() ->> 'sub')),
    ''
  )::uuid
$$;

create function auth.role() returns text
  language sql stable
as $$
  select coalesce(
    nullif(current_setting('request.jwt.claim.role', true), ''),
    (auth.jwt() ->> 'role'),
    current_user::text
  )
$$;

grant usage on schema auth to anon, authenticated, service_role;
grant execute on function auth.jwt(), auth.uid(), auth.role() to anon, authenticated, service_role;

-- Supabase hands every new object in `public` to the three API roles by default; RLS is then the only gate.
-- Recreating that default makes the tests prove that the migrations' own REVOKE and GRANT statements hold.
grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
