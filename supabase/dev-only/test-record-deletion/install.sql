-- TEST-RECORD DELETION, DEV ONLY (PLAT-0015). Never run this on the operational database, on production, or on any database that holds real business records.
--
-- What it does: creates ONE small marker table, private.test_data_environment, with one row. While that row says `enabled`, the owner's administrative deletion (the delete icons on the
-- Customers and Orders pages; admin.records_delete) may delete a TEST order that carries payments, costs, cashback, refunds, loyalty entries and tracking history, together with
-- all of it, and says in the preview exactly what that is. Without the marker (every other database) the deletion refuses such orders, as it always did. Nothing else changes: the
-- owner-only permission, the second factor, the audit entry, the dependency checks, the refusal to delete a customer who can sign in, and the fact that issued reference numbers are
-- never reused are all unchanged.
--
-- It refuses to install unless (1) the caller attests that this is the synthetic DEV database, and (2) the DEV-only synthetic cleanup marker (private.synthetic_environment, which only
-- the DEV database has) exists: a database without it cannot be the DEV test database.
--   select set_config('m1.install_test_record_deletion', 'this-is-the-synthetic-dev-database', true);   -- in the same transaction, before this script
do $guard$
begin
  if current_setting('m1.install_test_record_deletion', true) is distinct from 'this-is-the-synthetic-dev-database' then
    raise exception 'refusing to install: this script is for the synthetic DEV database only. Attest it with set_config(''m1.install_test_record_deletion'', ''this-is-the-synthetic-dev-database'', true) in the same transaction.' using errcode = '55000';
  end if;
  if to_regclass('private.synthetic_environment') is null then
    raise exception 'refusing to install: the DEV-only synthetic cleanup marker does not exist here, so this is not the DEV test database.' using errcode = '55000';
  end if;
end
$guard$;

create table if not exists private.test_data_environment (
  singleton boolean primary key default true check (singleton),
  enabled boolean not null default false,
  changed_at timestamptz not null default now()
);
alter table private.test_data_environment enable row level security;
revoke all on table private.test_data_environment from public, anon, authenticated, service_role;
insert into private.test_data_environment (singleton, enabled) values (true, false) on conflict (singleton) do nothing;
