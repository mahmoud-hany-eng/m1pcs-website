// Makes a synthetic test database look like a hosted Supabase project as far as OWNERSHIP and PRIVILEGES go: the platform's service roles, objects owned by
// different roles, default privileges, role memberships and grants to `postgres` on objects it does not own. A single-owner database hides every restore problem
// that comes from these (PLAT-0013). All names are the platform's own role names; nothing here is data.
export const PLATFORM_ROLES = [
  "supabase_admin", "supabase_auth_admin", "supabase_storage_admin", "supabase_functions_admin", "supabase_replication_admin", "supabase_read_only_user",
  "supabase_etl_admin", "dashboard_user", "pgbouncer", "authenticator", "pgsodium_keyholder", "pgsodium_keyiduser", "pgsodium_keymaker", "supabase_privileged_role",
];

export function makeSupabaseLike(cluster) {
  const roles = PLATFORM_ROLES.map((r) => `do $$ begin if not exists (select 1 from pg_roles where rolname = '${r}') then create role ${r} nologin; end if; end $$;`).join("\n");
  const sql = `
${roles}
alter role authenticator login noinherit;
grant anon, authenticated, service_role to authenticator;
grant supabase_auth_admin to supabase_admin;
grant pgsodium_keyholder to pgsodium_keymaker;
-- the auth schema belongs to supabase_auth_admin, and postgres only holds privileges on it
alter schema auth owner to supabase_auth_admin;
grant usage on schema auth to postgres, dashboard_user, anon, authenticated, service_role;
do $o$ declare r record; begin
  for r in select c.relname, c.relkind from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'auth' and c.relkind in ('r','p','v','m','S') loop
    execute format('alter %s auth.%I owner to supabase_auth_admin', case r.relkind when 'S' then 'sequence' when 'v' then 'view' when 'm' then 'materialized view' else 'table' end, r.relname);
  end loop;
  for r in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'auth' loop
    execute format('alter function %s owner to supabase_auth_admin', r.sig);
  end loop;
end $o$;
grant all on all tables in schema auth to postgres, dashboard_user;
grant all on all sequences in schema auth to postgres, dashboard_user;
grant select on auth.users to supabase_read_only_user, authenticated;
do $g$ declare r record; begin
  for r in select p.oid::regprocedure as sig from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'auth' loop
    execute format('grant execute on function %s to postgres, dashboard_user, anon, authenticated, service_role', r.sig);
  end loop;
end $g$;
-- the migration history, owned by postgres, readable by the platform's tooling
create schema if not exists supabase_migrations;
create table if not exists supabase_migrations.schema_migrations (version text primary key, statements text[], name text);
insert into supabase_migrations.schema_migrations (version, name) values ('20260101000000', 'synthetic') on conflict do nothing;
grant usage on schema supabase_migrations to supabase_read_only_user;
grant select on supabase_migrations.schema_migrations to supabase_read_only_user, supabase_etl_admin;
-- default privileges the platform sets: for postgres and supabase_admin, in public and globally
alter default privileges for role postgres in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges for role postgres in schema public grant all on functions to anon, authenticated, service_role;
alter default privileges for role supabase_admin in schema public grant all on tables to postgres, anon, authenticated, service_role;
alter default privileges for role supabase_admin grant all on functions to postgres, service_role;
alter default privileges for role supabase_auth_admin in schema auth grant all on tables to postgres, dashboard_user;
-- objects that exist after those defaults were set (so they carry the explicit privileges), owned by someone else than the restoring user
create table public.zz_platform_owned (id int primary key, note text);
alter table public.zz_platform_owned owner to supabase_admin;
grant select, insert on public.zz_platform_owned to authenticated, supabase_read_only_user;
create sequence public.zz_seq; alter sequence public.zz_seq owner to supabase_admin; grant usage on sequence public.zz_seq to service_role;
create function public.zz_fn() returns int language sql as $f$ select 1 $f$;
alter function public.zz_fn() owner to supabase_admin;
revoke all on function public.zz_fn() from public; grant execute on function public.zz_fn() to postgres, authenticated;
insert into public.zz_platform_owned values (1, 'synthetic');
create type public.zz_state as enum ('a', 'b'); alter type public.zz_state owner to supabase_admin; grant usage on type public.zz_state to authenticated;
alter schema private owner to supabase_admin; grant usage on schema private to postgres;
grant select on all tables in schema private to supabase_read_only_user;
`;
  const r = cluster.psql(sql);
  if (!r.ok) throw new Error(`the Supabase-like fixture failed: ${r.err}`);
}
