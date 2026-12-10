-- PLAT-0016 recovery step 1 (an OPERATOR script, run BEFORE 20261211120000_account_unlink_and_tracking_visibility.sql, in one transaction). It copies every table of the public and private
-- schemas, and the definitions of every admin.* and private.* function, into two schemas that no API role can read, and records a row count and a checksum of every table.
-- This is a snapshot INSIDE the same database. It is NOT a disaster-recovery backup: it does not survive the loss of the database. An independent encrypted copy is a separate
-- requirement (see docs/project-memory/architecture/ADMIN_SIMPLIFICATION.md). It never changes, drops or overwrites a live table.
create schema if not exists backup_v4;
create schema if not exists backup_v4_private;
revoke all on schema backup_v4, backup_v4_private from public, anon, authenticated;
do $snap$
declare
  t record;
begin
  if to_regclass('backup_v4._checksums') is not null then
    raise exception 'an account-unlink-and-visibility snapshot already exists; it is never overwritten (drop it deliberately, or use another name)' using errcode = '55000';
  end if;
  create table backup_v4._checksums (source text primary key, row_count bigint not null, checksum text not null, taken_at timestamptz not null default now());
  for t in select schemaname, tablename from pg_tables where schemaname in ('public', 'private') order by 1, 2 loop
    execute format('create table %I.%I as table %I.%I', case t.schemaname when 'public' then 'backup_v4' else 'backup_v4_private' end, t.tablename, t.schemaname, t.tablename);
    execute format('alter table %I.%I enable row level security', case t.schemaname when 'public' then 'backup_v4' else 'backup_v4_private' end, t.tablename);
    execute format('revoke all on %I.%I from public, anon, authenticated', case t.schemaname when 'public' then 'backup_v4' else 'backup_v4_private' end, t.tablename);
    execute format('insert into backup_v4._checksums (source, row_count, checksum) select %L, count(*), coalesce(md5(string_agg(x::text, %L order by x::text)), %L) from %I.%I x',
                   t.schemaname || '.' || t.tablename, ',', '', t.schemaname, t.tablename);
  end loop;
  create table backup_v4_private._function_defs as
    select n.nspname as schema_name, p.proname, pg_get_function_identity_arguments(p.oid) as args, pg_get_functiondef(p.oid) as def
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('admin', 'private') and p.prokind = 'f';
  alter table backup_v4._checksums enable row level security;
  alter table backup_v4_private._function_defs enable row level security;
  revoke all on backup_v4._checksums, backup_v4_private._function_defs from public, anon, authenticated;
end
$snap$;
-- To check the copy afterwards (expect no row), compare each recorded checksum with the live table's, for example for one table:
--   select c.row_count, c.checksum from backup_v4._checksums c where c.source = 'public.orders';
--   select count(*), md5(string_agg(x::text, ',' order by x::text)) from public.orders x;
