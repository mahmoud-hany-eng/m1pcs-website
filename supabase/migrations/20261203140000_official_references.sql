-- Official business references (PLAT-0012). Numbering only.
--   Customer   C + two-digit year + five-digit sequence        C2600001   (a new customer: the Qatar registration year; an imported one: the year of the earliest purchase)
--   Order      YY + 1 + at least three digits                  261001     (Qatar year; the sequence restarts every year and grows past 999 without truncation)
--   Historical order without an official reference  H-YY + three digits   H-24001   (its own sequence; never consumes an official order number)
--   Refund     R-<order reference>, then -02, -03 ...          R-261007, R-261007-02;  unallocated historical refund  RU-YYNNN
--   Quotation  YY + 0 + sequence (260001): reserved by the third digit; quotations are not built here.
-- Every number comes from private.reference_counters: one row per (kind, scope), advanced by an atomic upsert, never decreased, never deleted, so no number is reused after a
-- deletion and two sessions cannot receive the same one. No existing record is changed by this migration; the counter of 2026 orders starts at 9 because the owner already
-- holds the official numbers 261001 to 261009 outside the system (the next new order is 261010). Existing references keep working: an assigned reference keeps the old one
-- in legacy_ref / legacy_code, which the Orders and Customers searches also match.
create table if not exists private.reference_counters (
  kind text not null check (kind ~ '^[A-Z]{1,3}$'),
  scope text not null check (char_length(scope) between 1 and 64),
  last_value bigint not null check (last_value >= 0),
  primary key (kind, scope)
);
alter table private.reference_counters enable row level security;
revoke all on table private.reference_counters from public, anon, authenticated, service_role;
create or replace function private.reference_counter_guard()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and new.last_value < old.last_value then
    raise exception 'a reference counter never goes back' using errcode = '55000';
  end if;
  if tg_op = 'DELETE' or tg_op = 'TRUNCATE' then
    raise exception 'a reference counter is never deleted' using errcode = '55000';
  end if;
  return new;
end;
$$;
revoke all on function private.reference_counter_guard() from public;
drop trigger if exists reference_counters_guard on private.reference_counters;
create trigger reference_counters_guard before update or delete on private.reference_counters for each row execute function private.reference_counter_guard();
drop trigger if exists reference_counters_no_truncate on private.reference_counters;
create trigger reference_counters_no_truncate before truncate on private.reference_counters for each statement execute function private.reference_counter_guard();
insert into private.reference_counters (kind, scope, last_value) values ('O', '26', 9) on conflict (kind, scope) do nothing;

create or replace function private.issue_ref(p_kind text, p_scope text)
returns bigint
language sql
volatile
security definer
set search_path = ''
as $$
  insert into private.reference_counters as c (kind, scope, last_value) values (p_kind, p_scope, 1)
  on conflict (kind, scope) do update set last_value = c.last_value + 1
  returning last_value
$$;
revoke all on function private.issue_ref(text, text) from public;

-- the sequence number at its minimum width, never truncated (lpad would cut a longer number)
create or replace function private.ref_seq(p_n bigint, p_min integer)
returns text
language sql
immutable
set search_path = ''
as $$ select case when length(p_n::text) >= p_min then p_n::text else lpad(p_n::text, p_min, '0') end $$;
revoke all on function private.ref_seq(bigint, integer) from public;

create or replace function private.next_customer_code(p_year integer)
returns text
language sql
volatile
security definer
set search_path = ''
as $$ select 'C' || lpad((p_year % 100)::text, 2, '0') || private.ref_seq(private.issue_ref('C', lpad((p_year % 100)::text, 2, '0')), 5) $$;
revoke all on function private.next_customer_code(integer) from public;

create or replace function private.next_code(p_prefix text)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  n bigint;
  yy text := to_char(now() at time zone 'Asia/Qatar', 'YY');
begin
  case p_prefix
    when 'C' then return 'C' || yy || private.ref_seq(private.issue_ref('C', yy), 5);
    when 'O' then return yy || '1' || private.ref_seq(private.issue_ref('O', yy), 3);
    when 'Q' then n := nextval('private.quotation_code_seq');
    when 'R' then n := nextval('private.receipt_code_seq');
    else raise exception 'unknown reference prefix %', p_prefix using errcode = '22023';
  end case;
  return p_prefix || '-' || to_char(now() at time zone 'Asia/Qatar', 'YYMM') || '-' || lpad(n::text, 5, '0');
end;
$$;

create or replace function private.next_historical_ref(p_date date)
returns text
language sql
volatile
security definer
set search_path = ''
as $$ select 'H-' || to_char(p_date, 'YY') || private.ref_seq(private.issue_ref('H', to_char(p_date, 'YY')), 3) $$;
revoke all on function private.next_historical_ref(date) from public;

-- a number the owner already holds (from a file or by assignment): the counter of its year never stays behind it
create or replace function private.claim_official_order_ref(p_ref text)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  if p_ref !~ '^[0-9]{2}1[0-9]{3,}$' then
    raise exception 'an official order number is the year, a 1 and at least three digits, for example 261007' using errcode = '22023';
  end if;
  insert into private.reference_counters as c (kind, scope, last_value) values ('O', substr(p_ref, 1, 2), substr(p_ref, 4)::bigint)
  on conflict (kind, scope) do update set last_value = greatest(c.last_value, excluded.last_value);
end;
$$;
revoke all on function private.claim_official_order_ref(text) from public;

alter table public.orders add column if not exists legacy_ref text;
alter table public.customers add column if not exists legacy_code text;
create unique index if not exists orders_legacy_ref_unique on public.orders (legacy_ref) where legacy_ref is not null;
create unique index if not exists customers_legacy_code_unique on public.customers (legacy_code) where legacy_code is not null;
alter table private.historical_import_rows add column if not exists official_ref text check (official_ref is null or official_ref ~ '^[0-9]{2}1[0-9]{3,}$');

-- the customer code is permanent; only the owner's reference assignment (which keeps the old one) may change it
create or replace function private.keep_customer_identity()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.source is distinct from old.source then
    raise exception 'customer_code and source cannot be changed' using errcode = '55000';
  end if;
  if new.customer_code is distinct from old.customer_code and current_setting('m1.assign_reference', true) is distinct from 'on' then
    raise exception 'customer_code and source cannot be changed' using errcode = '55000';
  end if;
  return new;
end;
$$;

-- refunds: R-<order reference> (-02, -03 ...), RU-YYNNN for a historical refund that belongs to no order. The two old generators still run (the callers are unchanged);
-- this trigger replaces their placeholder, so a new refund never carries an RF-YYMM-NNNNN reference; the references already issued stay as they are.
alter table public.order_refunds drop constraint if exists order_refunds_refund_ref_check;
alter table public.order_refunds add constraint order_refunds_refund_ref_check check (refund_ref ~ '^(RF-[0-9]{4}-[0-9]{5}|R-[A-Z0-9][A-Z0-9-]*|RU-[0-9]{2}[0-9]{3,})$');
create or replace function private.official_refund_ref(p_order uuid, p_on date)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  oref text;
  n bigint;
  yy text;
begin
  if p_order is not null then
    select o.order_ref into oref from public.orders o where o.id = p_order;
    n := private.issue_ref('RF', p_order::text);
    return 'R-' || oref || case when n = 1 then '' else '-' || private.ref_seq(n, 2) end;
  end if;
  yy := to_char(coalesce(p_on, (now() at time zone 'Asia/Qatar')::date), 'YY');
  return 'RU-' || yy || private.ref_seq(private.issue_ref('RU', yy), 3);
end;
$$;
revoke all on function private.official_refund_ref(uuid, date) from public;
create or replace function private.order_refunds_official_ref()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.refund_ref ~ '^RF-[0-9]{4}-[0-9]{5}$' then
    new.refund_ref := private.official_refund_ref(new.order_id, new.refund_date);
  end if;
  return new;
end;
$$;
revoke all on function private.order_refunds_official_ref() from public;
drop trigger if exists order_refunds_official_ref on public.order_refunds;
create trigger order_refunds_official_ref before insert on public.order_refunds for each row execute function private.order_refunds_official_ref();

-- the earliest purchase date of an imported customer (a profile of the import, merged groups included)
create or replace function private.hist_group_first_date(p_batch uuid, p_group uuid)
returns date
language sql
stable
security definer
set search_path = ''
as $$
  select min(x.happened_on) from private.historical_import_rows x join private.historical_import_groups xg on xg.id = x.group_id
  where x.batch_id = p_batch and x.kind = 'purchase' and x.decision = 'import' and x.status = 'staged' and coalesce(xg.merged_into, xg.id) = p_group
$$;
revoke all on function private.hist_group_first_date(uuid, uuid) from public;

insert into private.permissions (code, description) values ('references.manage', 'Assign an existing official order number to an order; read the proposed numbering (owner only)')
on conflict (code) do nothing;
insert into private.role_permissions (role_code, permission_code) values ('owner', 'references.manage') on conflict do nothing;

create or replace function admin.hist_stage_batch(p_payload jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  opts jsonb;
  rows_in jsonb;
  n integer;
  rate integer;
  chash text;
  b private.historical_import_batches%rowtype;
  bid uuid := gen_random_uuid();
  today date := private.qatar_today();
  e jsonb;
begin
  perform private.require_permission('import.manage');
  perform pg_advisory_xact_lock(727001);
  if p_payload is null or jsonb_typeof(p_payload) is distinct from 'object' or jsonb_typeof(p_payload -> 'rows') is distinct from 'array' then
    raise exception 'the import payload is not valid' using errcode = '22023';
  end if;
  rows_in := p_payload -> 'rows';
  opts := coalesce(p_payload -> 'options', '{}'::jsonb);
  n := jsonb_array_length(rows_in);
  if n < 1 or n > 2000 then
    raise exception 'an import needs between 1 and 2000 data rows' using errcode = '22023';
  end if;
  if (opts ->> 'date_format') is not null and (opts ->> 'date_format') not in ('iso', 'dmy', 'mdy') then
    raise exception 'unknown date format' using errcode = '22023';
  end if;
  if coalesce(jsonb_typeof(opts -> 'notes'), 'array') <> 'array' or jsonb_array_length(coalesce(opts -> 'notes', '[]'::jsonb)) > 40 then
    raise exception 'the notes are not valid' using errcode = '22023';
  end if;
  for e in select x from jsonb_array_elements(rows_in) x loop
    perform private.hist_check_row(e, today);
  end loop;
  if (select count(distinct (x ->> 'row_number')) from jsonb_array_elements(rows_in) x) <> n then
    raise exception 'two rows have the same row number' using errcode = '22023';
  end if;

  rate := (private.policy('loyalty.earn_rate') ->> 'qar_per_point_minor')::integer;
  if rate is null or rate < 1 then
    raise exception 'the loyalty earning policy is missing; the importer needs it to work out the points' using errcode = '55000';
  end if;

  -- The same content (whatever its row order) is the same batch: find it instead of making a second one.
  select encode(sha256(convert_to(string_agg(s.sig, E'\n' order by s.sig), 'UTF8')), 'hex') into chash from private.hist_signatures(rows_in) s;
  select * into b from private.historical_import_batches x where x.content_hash = chash and x.status in ('staged', 'committed') limit 1;
  if found then
    return jsonb_build_object('batch_id', b.id, 'status', b.status, 'reused', true);
  end if;

  perform private.set_write_ctx(true);
  insert into private.historical_import_batches (id, created_by, source_label, parser_version, date_format, date_format_reason, content_hash, qar_per_point_minor, notes)
  values (bid, (select auth.uid()), nullif(left(btrim(coalesce(opts ->> 'source_label', '')), 120), ''), coalesce((opts ->> 'parser_version')::integer, 1),
          opts ->> 'date_format', left(opts ->> 'date_format_reason', 40), chash, rate,
          coalesce((select jsonb_agg(jsonb_build_object('code', left(x ->> 'code', 60), 'severity', x ->> 'severity', 'message', left(x ->> 'message', 300)))
                    from jsonb_array_elements(coalesce(opts -> 'notes', '[]'::jsonb)) x), '[]'::jsonb));

  -- the customers of the file: one group per normalised name and phone
  insert into private.historical_import_groups (batch_id, group_no, name_key, phone_key, display_name, phone)
  select bid, (row_number() over (order by s.first_rn))::integer, s.name_key, s.phone_key, s.display_name, s.phone
  from (
    select coalesce(x ->> 'name_key', '') as name_key, coalesce(x ->> 'phone_key', '') as phone_key,
           (array_agg(x ->> 'customer_name' order by (x ->> 'row_number')::integer))[1] as display_name,
           (array_agg(x ->> 'phone' order by (x ->> 'row_number')::integer) filter (where x ->> 'phone' is not null))[1] as phone,
           min((x ->> 'row_number')::integer) as first_rn
    from jsonb_array_elements(rows_in) x where x ->> 'kind' = 'purchase'
    group by 1, 2
  ) s;

  insert into private.historical_import_rows (batch_id, row_number, kind, customer_name, name_key, phone, phone_key, happened_on, month_label,
                                              revenue_minor, cost_minor, profit_minor, refund_minor, refund_source, refund_reference, refund_note,
                                              refund_recovery_file_minor, refund_recovery_minor, refund_recovery_decided, occurrence, fingerprint, points, issues, group_id, official_ref)
  select bid, (x ->> 'row_number')::integer, x ->> 'kind', x ->> 'customer_name', coalesce(x ->> 'name_key', ''), x ->> 'phone', coalesce(x ->> 'phone_key', ''),
         (x ->> 'happened_on')::date, left(x ->> 'month_label', 40), (x ->> 'revenue_minor')::bigint, (x ->> 'cost_minor')::bigint, (x ->> 'profit_minor')::bigint,
         (x ->> 'refund_minor')::bigint, x ->> 'refund_source', left(nullif(btrim(coalesce(x ->> 'refund_reference', '')), ''), 60), left(nullif(btrim(coalesce(x ->> 'refund_note', '')), ''), 200),
         case when x ->> 'kind' = 'refund' then (x ->> 'recovery_minor')::bigint end, case when x ->> 'kind' = 'refund' then (x ->> 'recovery_minor')::bigint end,
         (x ->> 'kind' = 'refund' and (x ->> 'recovery_minor') is not null),
         case when x ->> 'kind' in ('purchase', 'refund') then sg.occ end, sg.fingerprint,
         case when x ->> 'kind' = 'purchase' then ((x ->> 'revenue_minor')::bigint / rate)::integer else 0 end,
         coalesce((select jsonb_agg(jsonb_build_object('code', left(i ->> 'code', 60), 'severity', i ->> 'severity', 'message', left(coalesce(i ->> 'message', ''), 300),
                                                       'field', left(coalesce(i ->> 'field', ''), 20)))
                   from jsonb_array_elements(coalesce(x -> 'issues', '[]'::jsonb)) i), '[]'::jsonb),
         grp.id, case when x ->> 'kind' = 'purchase' then left(nullif(btrim(coalesce(x ->> 'official_ref', '')), ''), 20) end
  from jsonb_array_elements(rows_in) x
  join private.hist_signatures(rows_in) sg on sg.rn = (x ->> 'row_number')::integer
  left join private.historical_import_groups grp on grp.batch_id = bid and x ->> 'kind' = 'purchase'
                                                and grp.name_key = coalesce(x ->> 'name_key', '') and grp.phone_key = coalesce(x ->> 'phone_key', '');

  insert into private.historical_import_attachments (batch_id, row_id, position, file_name, declared_ext, source_ref, source_host, source_expiring)
  select bid, r.id, (a.ord)::integer, a.item ->> 'file_name', a.item ->> 'ext', a.item ->> 'ref', nullif(left(coalesce(a.item ->> 'host', ''), 255), ''),
         coalesce((a.item ->> 'expiring')::boolean, false)
  from jsonb_array_elements(rows_in) x
  join private.historical_import_rows r on r.batch_id = bid and r.row_number = (x ->> 'row_number')::integer
  cross join lateral jsonb_array_elements(coalesce(x -> 'attachments', '[]'::jsonb)) with ordinality as a(item, ord)
  where r.kind in ('purchase', 'invalid') and r.status = 'staged';

  perform private.hist_refresh(bid);
  perform private.audit('historical_import.staged', 'import_batch', bid::text,
    jsonb_build_object('rows', n, 'orders', (private.hist_totals(bid) ->> 'orders')::integer));
  perform private.set_write_ctx(false);
  return jsonb_build_object('batch_id', bid, 'status', 'staged', 'reused', false);
end;
$$;
create or replace function admin.hist_update_row(p_batch_id uuid, p_row_id uuid, p_row jsonb)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  b private.historical_import_batches%rowtype;
  r private.historical_import_rows%rowtype;
  today date := private.qatar_today();
  e jsonb;
  gid uuid;
begin
  perform private.require_permission('import.manage');
  perform pg_advisory_xact_lock(727001);
  b := private.hist_staged_batch(p_batch_id);
  select * into r from private.historical_import_rows where id = p_row_id and batch_id = b.id for update;
  if not found then
    raise exception 'row not found' using errcode = 'P0002';
  end if;
  if r.kind not in ('purchase', 'refund', 'invalid') then
    raise exception 'only a purchase, a refund or an invalid row can be corrected' using errcode = '55000';
  end if;
  e := p_row || jsonb_build_object('row_number', r.row_number);
  perform private.hist_check_row(e, today);
  if e ->> 'kind' not in ('purchase', 'refund', 'invalid') then
    raise exception 'a corrected row is a purchase, a refund, or still invalid' using errcode = '22023';
  end if;
  perform private.set_write_ctx(true);
  gid := case when e ->> 'kind' = 'purchase'
              then private.hist_group_for(b.id, e ->> 'customer_name', coalesce(e ->> 'name_key', ''), e ->> 'phone', coalesce(e ->> 'phone_key', '')) end;
  update private.historical_import_rows set
    kind = e ->> 'kind', customer_name = e ->> 'customer_name', name_key = coalesce(e ->> 'name_key', ''), phone = e ->> 'phone',
    phone_key = coalesce(e ->> 'phone_key', ''), happened_on = (e ->> 'happened_on')::date, month_label = left(e ->> 'month_label', 40),
    revenue_minor = (e ->> 'revenue_minor')::bigint, cost_minor = (e ->> 'cost_minor')::bigint, profit_minor = (e ->> 'profit_minor')::bigint,
    refund_minor = (e ->> 'refund_minor')::bigint, refund_source = e ->> 'refund_source',
    refund_recovery_file_minor = case when e ->> 'kind' = 'refund' then (e ->> 'recovery_minor')::bigint end,
    refund_recovery_minor = case when e ->> 'kind' = 'refund' then (e ->> 'recovery_minor')::bigint end,
    refund_recovery_decided = (e ->> 'kind' = 'refund' and (e ->> 'recovery_minor') is not null),
    refund_reference = left(nullif(btrim(coalesce(e ->> 'refund_reference', '')), ''), 60), refund_note = left(nullif(btrim(coalesce(e ->> 'refund_note', '')), ''), 200),
    official_ref = case when e ->> 'kind' = 'purchase' then left(nullif(btrim(coalesce(e ->> 'official_ref', '')), ''), 20) end,
    issues = coalesce((select jsonb_agg(jsonb_build_object('code', left(i ->> 'code', 60), 'severity', i ->> 'severity', 'message', left(coalesce(i ->> 'message', ''), 300),
                                                          'field', left(coalesce(i ->> 'field', ''), 20)))
                       from jsonb_array_elements(coalesce(e -> 'issues', '[]'::jsonb)) i), '[]'::jsonb),
    group_id = gid, corrected = true, decision = 'import', skip_reason = null, status = 'staged',
    -- the purchase shape needs these two while it is a purchase; hist_refresh makes them right a moment later
    occurrence = case when e ->> 'kind' in ('purchase', 'refund') then 1 end,
    fingerprint = case when e ->> 'kind' in ('purchase', 'refund') then repeat('0', 64) end
  where id = r.id;
  perform private.hist_refresh(b.id);
  perform private.audit('historical_import.row_corrected', 'import_batch', b.id::text, jsonb_build_object('row_number', r.row_number));
  perform private.set_write_ctx(false);
  return jsonb_build_object('row_id', r.id, 'batch_id', b.id);
end;
$$;
create or replace function admin.hist_commit_batch(p_batch_id uuid, p_confirm jsonb, p_dry_run boolean default false)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  b private.historical_import_batches%rowtype;
  att jsonb := coalesce(p_confirm -> 'attest', '{}'::jsonb);
  expd jsonb := coalesce(p_confirm -> 'expected', '{}'::jsonb);
  totals jsonb;
  blocking integer;
  rate_now integer;
  uid uuid := (select auth.uid());
  costs_complete boolean;
  today date := private.qatar_today();
  res jsonb;
  g record;
  r record;
  cid uuid;
  cust_code text;
  oid uuid;
  ref text;
  lid uuid;
  pts integer;
  ts timestamptz;
  created_customers integer := 0;
  reused_customers integer := 0;
  n_imported integer := 0;
  points_total bigint := 0;
  per_order jsonb := '[]'::jsonb;
  customer_codes jsonb := '[]'::jsonb;
  reason text;
  has_orders boolean;
  has_refunds boolean;
  phrase text;
  pl record;
  rid uuid;
  roid uuid;
  rcid uuid;
  rref text;
  rscope text;
  has_award boolean;
  refunds_imported integer := 0;
  refund_total bigint := 0;
  refunds_unallocated integer := 0;
  per_refund jsonb := '[]'::jsonb;
begin
  perform private.require_permission('import.manage');
  perform pg_advisory_xact_lock(727001);
  select * into b from private.historical_import_batches where id = p_batch_id for update;
  if not found then
    raise exception 'import not found' using errcode = 'P0002';
  end if;
  if b.status = 'committed' then
    -- the same import confirmed again (a double click, a retry): the same answer, and nothing else happens
    return b.result || jsonb_build_object('replayed', true);
  end if;
  if b.status <> 'staged' then
    raise exception 'this import was discarded and cannot be committed' using errcode = '55000';
  end if;

  -- 1. what the owner attests. For sales: the three statements are required, and the costs statement must be answered either way. For refunds: that
  --    they were really returned to the customers on the dates in the file (they are recorded as confirmed, never as pending).
  totals := private.hist_totals(b.id);
  has_orders := (totals ->> 'orders')::integer > 0;
  has_refunds := (totals ->> 'refunds')::integer > 0;
  if has_orders and (att -> 'date_is_completion_date' is distinct from 'true'::jsonb or att -> 'revenue_is_final_payable' is distinct from 'true'::jsonb
     or att -> 'orders_fully_paid' is distinct from 'true'::jsonb) then
    raise exception 'confirm all three statements: the dates are the completion dates, the revenue is the final amount payable, and the orders were fully paid' using errcode = '22023';
  end if;
  if has_orders and jsonb_typeof(att -> 'costs_complete') is distinct from 'boolean' then
    raise exception 'say whether the costs in the file are the complete direct costs of each order' using errcode = '22023';
  end if;
  if has_refunds and att -> 'refunds_returned' is distinct from 'true'::jsonb then
    raise exception 'confirm that the refunds in the file were really returned to the customers on the dates shown' using errcode = '22023';
  end if;
  costs_complete := coalesce((att ->> 'costs_complete')::boolean, false);

  -- 2. what is about to happen is exactly what was reviewed
  totals := private.hist_totals(b.id);
  if not has_orders and not has_refunds then
    raise exception 'there is nothing to import in this batch' using errcode = '55000';
  end if;
  phrase := case when has_orders and has_refunds then 'IMPORT ' || (totals ->> 'orders') || ' ORDERS AND ' || (totals ->> 'refunds') || ' REFUNDS'
                 when has_refunds then 'IMPORT ' || (totals ->> 'refunds') || ' REFUNDS'
                 else 'IMPORT ' || (totals ->> 'orders') || ' ORDERS' end;
  if upper(btrim(coalesce(p_confirm ->> 'phrase', ''))) <> phrase then
    raise exception 'type the confirmation exactly: %', phrase using errcode = '22023';
  end if;
  if (expd ->> 'orders') is distinct from (totals ->> 'orders') or (expd ->> 'revenue_minor') is distinct from (totals ->> 'revenue_minor')
     or (expd ->> 'cost_minor') is distinct from (totals ->> 'cost_minor') or (expd ->> 'points') is distinct from (totals ->> 'points')
     or (has_refunds and ((expd ->> 'refunds') is distinct from (totals ->> 'refunds') or (expd ->> 'refund_minor') is distinct from (totals ->> 'refund_minor')))
     or (has_refunds and expd ? 'recovered_minor' and (expd ->> 'recovered_minor') is distinct from (totals ->> 'recovered_minor')) then
    raise exception 'the import is no longer what you reviewed (orders, revenue, cost, refunds or points differ); reload the page and review it again' using errcode = '55000';
  end if;
  rate_now := (private.policy('loyalty.earn_rate') ->> 'qar_per_point_minor')::integer;
  if rate_now is distinct from b.qar_per_point_minor then
    raise exception 'the loyalty earning rate changed since this import was prepared; prepare it again' using errcode = '55000';
  end if;
  select count(*)::integer into blocking from private.hist_flags(b.id) f where f.severity = 'error' and not f.resolved;
  if blocking > 0 then
    raise exception '% item(s) still need your decision before this can be imported', blocking using errcode = '55000';
  end if;
  if exists (select 1 from private.historical_import_rows x where x.batch_id = b.id and x.kind = 'purchase' and x.decision = 'import' and x.status = 'staged' and x.happened_on > today) then
    raise exception 'a purchase is dated in the future' using errcode = '22023';
  end if;
  if exists (select 1 from private.historical_import_rows x join private.historical_orders h on h.source_fingerprint = x.fingerprint
             where x.batch_id = b.id and x.kind = 'purchase' and x.decision = 'import' and x.status = 'staged') then
    raise exception 'a purchase in this import was imported in the meantime; reload the page' using errcode = '55000';
  end if;

  reason := 'Historical import ' || left(b.id::text, 8) || ': the date was attested by the owner as the completion date';
  perform private.set_write_ctx(true);
  begin
    -- 3. the customers: one profile per person, no password, no account, no email. Existing ones only by the owner's explicit choice.
    for g in
      select eg.* from private.historical_import_groups eg
      where eg.batch_id = b.id and eg.merged_into is null
        and exists (select 1 from private.historical_import_rows x join private.historical_import_groups xg on xg.id = x.group_id
                    where x.batch_id = b.id and x.kind = 'purchase' and x.decision = 'import' and x.status = 'staged' and coalesce(xg.merged_into, xg.id) = eg.id)
      order by private.hist_group_first_date(b.id, eg.id), eg.group_no
    loop
      if g.customer_choice = 'existing' then
        cid := g.existing_customer_id;
        reused_customers := reused_customers + 1;
      else
        insert into public.customers (full_name, phone, source, marketing_consent, preferred_language, customer_code)
        values (g.display_name, g.phone, 'whatsapp', false, 'en',
                private.next_customer_code(extract(year from coalesce(private.hist_group_first_date(b.id, g.id), (now() at time zone 'Asia/Qatar')::date))::integer)) returning id, customer_code into cid, cust_code;
        insert into private.historical_customers (customer_id, batch_id, name_key, phone_key) values (cid, b.id, g.name_key, g.phone_key)
        on conflict (name_key, phone_key) where phone_key <> '' do nothing;
        created_customers := created_customers + 1;
        customer_codes := customer_codes || to_jsonb(cust_code);
      end if;
      update private.historical_import_groups set customer_id = cid where id = g.id;
    end loop;

    -- 4. the orders, in date order: delivered, with their private cost, their completion record, their points and their provenance
    for r in
      select x.*, coalesce(xg.merged_into, xg.id) as root_group
      from private.historical_import_rows x join private.historical_import_groups xg on xg.id = x.group_id
      where x.batch_id = b.id and x.kind = 'purchase' and x.decision = 'import' and x.status = 'staged'
      order by x.happened_on, x.row_number
    loop
      select gg.customer_id into cid from private.historical_import_groups gg where gg.id = r.root_group;
      select c.customer_code into cust_code from public.customers c where c.id = cid;
      oid := gen_random_uuid();
      ts := (to_char(r.happened_on, 'YYYY-MM-DD') || ' 12:00:00+03')::timestamptz;
      if r.official_ref is not null then
        if exists (select 1 from public.orders o2 where o2.order_ref = r.official_ref or o2.legacy_ref = r.official_ref) then
          raise exception 'row %: the official reference % is already used by another order', r.row_number, r.official_ref using errcode = '55000';
        end if;
        perform private.claim_official_order_ref(r.official_ref);
        ref := r.official_ref;
      else
        ref := private.next_historical_ref(r.happened_on);
      end if;

      perform set_config('m1.historical_import', oid::text, true);
      insert into public.orders (id, order_ref, customer_id, status, total_minor, deposit_required_minor, amount_paid_minor, placed_via, origin, workflow_version, completed_at)
      values (oid, ref, cid, 'delivered', r.revenue_minor, 0, r.revenue_minor, 'whatsapp', 'historical_import', 1, ts);
      perform set_config('m1.historical_import', '', true);

      insert into public.order_items (order_id, position, kind, description, quantity, unit_price_minor)
      values (oid, 1, 'other', 'Historical order (items not recorded)', 1, r.revenue_minor);
      insert into private.order_completions (order_id, completed_at, basis, history_id, gross_minor, discount_minor, loyalty_credit_minor, net_revenue_minor, recorded_by, reason)
      values (oid, ts, 'historical_import', null, r.revenue_minor, 0, 0, r.revenue_minor, uid, left(reason, 500));

      if r.cost_minor is not null then
        perform private.insert_order_cost(oid, jsonb_build_object('category', 'other', 'description', 'Historical direct cost (imported total)', 'amount_minor', r.cost_minor,
                                                                  'cost_kind', 'actual', 'supplier_ref', null, 'incurred_on', to_char(r.happened_on, 'YYYY-MM-DD'), 'notes', null),
                                          null, left(reason, 500));
        if costs_complete then
          insert into private.order_cost_state (order_id, costs_complete, changed_by) values (oid, true, uid);
          insert into private.order_cost_revisions (order_id, cost_id, action, old_values, new_values, reason, actor)
          values (oid, null, 'marked_complete', jsonb_build_object('costs_complete', false), jsonb_build_object('costs_complete', true), left(reason, 500), uid);
        end if;
      end if;

      -- the retroactive award: floor(net revenue / the earning rate), per order, once (the ledger itself allows one award per order)
      pts := (r.revenue_minor / b.qar_per_point_minor)::integer;
      lid := null;
      if pts > 0 then
        insert into public.loyalty_ledger (customer_id, order_id, entry_type, points, description)
        values (cid, oid, 'award', pts, 'Points earned on historical order ' || ref) returning id into lid;
        insert into private.loyalty_entry_reasons (entry_id, reason, recorded_by) values (lid, 'Retroactive award for ' || left(reason, 400), uid);
      end if;

      insert into private.historical_orders (order_id, batch_id, row_id, source_fingerprint, source_row_number, historical_date, date_meaning, imported_by,
                                             revenue_minor, cost_minor, points_awarded, loyalty_entry_id)
      values (oid, b.id, r.id, r.fingerprint, r.row_number, r.happened_on, 'completion', uid, r.revenue_minor, r.cost_minor, pts, lid);
      update private.historical_import_rows set status = 'imported', order_id = oid where id = r.id;
      perform private.audit('historical_import.order', 'order', oid::text, jsonb_build_object('batch', b.id, 'points', pts));

      n_imported := n_imported + 1;
      points_total := points_total + pts;
      per_order := per_order || jsonb_build_object('row_number', r.row_number, 'order_ref', ref, 'customer_code', cust_code, 'points', pts);
    end loop;

    -- 4b. the refunds, in date order, after their sales exist: each one CONFIRMED (the owner attested the money went back), dated by the file, with the
    --     file row as its provenance. A refund tied to a sale belongs to that order; one that is not tied to anything is recorded UNALLOCATED. No payment is
    --     created, no customer or order is invented, and no points move: the points of a tied refund wait for the owner's decision on the refund page.
    for pl in select p.*, x.refund_reference, x.refund_note, x.happened_on, x.fingerprint, x.row_number, x.refund_recovery_minor as rec_minor, x.refund_recovery_decided as rec_decided,
                     x.refund_recovery_file_minor as rec_file, v.verified as rec_verified, v.problem as rec_problem
                from private.hist_refund_plan(b.id) p join private.historical_import_rows x on x.id = p.rrow left join private.hist_recovery_plan(b.id) v on v.rrow = p.rrow
               order by x.happened_on, x.row_number loop
      if pl.problem is not null then
        raise exception 'row %: %', pl.row_number, pl.problem using errcode = '55000';
      end if;
      roid := case pl.target when 'row' then (select s.order_id from private.historical_import_rows s where s.id = pl.t_row) when 'order' then pl.t_order end;
      if pl.target <> 'none' and roid is null then
        raise exception 'row %: the sale this refund belongs to was not imported', pl.row_number using errcode = '55000';
      end if;
      rid := gen_random_uuid();
      rref := private.official_refund_ref(roid, pl.happened_on);
      rscope := coalesce(pl.scope, 'partial');
      rcid := case when roid is not null then (select o.customer_id from public.orders o where o.id = roid) end;
      insert into public.order_refunds (id, refund_ref, order_id, customer_id, allocation, source, status, scope, amount_minor, method, refund_date, revenue_effect, reference, confirmed_at)
      values (rid, rref, roid, rcid, case when roid is null then 'unallocated' else 'order' end, 'historical_import', 'confirmed', rscope, pl.amount, 'other', pl.happened_on, true,
              left(nullif(btrim(coalesce(pl.refund_reference, '')), ''), 120), now());
      insert into private.order_refund_details (refund_id, reason, internal_notes, requested_by, confirmed_by)
      values (rid, left('Historical refund imported from row ' || pl.row_number || ' of import ' || left(b.id::text, 8) || coalesce(': ' || nullif(pl.refund_note, ''), ''), 500), null, uid, uid);
      has_award := roid is not null and exists (select 1 from public.loyalty_ledger l where l.order_id = roid and l.entry_type = 'award');
      insert into private.refund_loyalty (refund_id, status, note)
      values (rid, case when has_award then 'pending_review' else 'not_applicable' end,
              case when roid is null then 'unallocated historical refund: no customer or order, so no points are touched'
                   when has_award then 'imported refund: the points are decided by the owner on the refund page, never automatically' end);
      insert into private.refund_import_provenance (refund_id, batch_id, row_id, source_fingerprint, source_row_number, imported_by)
      values (rid, b.id, pl.rrow, pl.fingerprint, pl.row_number, uid);
      -- the recovery: exactly what the review showed (a file value, the owner's amount, 0, or not stated). Above zero it is checked against the cost of the order it
      -- lands on, with the order locked and the earlier rows of this file already counted; on an unallocated refund it needs the owner's verification.
      if pl.rec_decided is not true then
        raise exception 'row %: say what product cost was recovered (an amount, 0, or not stated) before importing', pl.row_number using errcode = '55000';
      end if;
      if pl.rec_problem is not null then
        raise exception 'row %: %', pl.row_number, pl.rec_problem using errcode = '55000';
      end if;
      if roid is null and coalesce(pl.rec_minor, 0) > 0 and pl.rec_verified is not true then
        raise exception 'row %: verify the recovered cost of this unallocated refund, or change it to 0 or not stated', pl.row_number using errcode = '55000';
      end if;
      if roid is not null and coalesce(pl.rec_minor, 0) > 0 then
        perform 1 from public.orders where id = roid for update;
        perform private.recovery_check(roid, pl.rec_minor, null, true);
      end if;
      perform private.recovery_store(rid, roid, pl.rec_minor, null, case when pl.rec_file is not null then 'imported_file' else 'import_review' end,
                                     roid is null and coalesce(pl.rec_minor, 0) > 0, 'historical import row ' || pl.row_number);
      perform private.refund_event(rid, 'imported', null, 'confirmed', 'historical import', jsonb_build_object('batch', b.id, 'row_number', pl.row_number));
      update private.historical_import_rows set status = 'imported', refund_id = rid where id = pl.rrow;
      perform private.audit('historical_import.refund', 'refund', rid::text, jsonb_build_object('batch', b.id, 'allocated', roid is not null));
      refunds_imported := refunds_imported + 1;
      refund_total := refund_total + pl.amount;
      if roid is null then
        refunds_unallocated := refunds_unallocated + 1;
      end if;
      per_refund := per_refund || jsonb_build_object('row_number', pl.row_number, 'refund_ref', rref, 'order_ref', (select o.order_ref from public.orders o where o.id = roid),
                                                     'amount_minor', pl.amount, 'allocated', roid is not null);
    end loop;

    -- 5. the report, and the batch becomes committed
    res := jsonb_build_object(
      'batch_id', b.id, 'committed_at', now(),
      'orders', n_imported, 'customers_created', created_customers, 'customers_reused', reused_customers,
      'revenue_minor', (totals ->> 'revenue_minor')::bigint, 'cost_minor', (totals ->> 'cost_minor')::bigint, 'profit_minor', (totals ->> 'profit_minor')::bigint,
      'orders_with_cost', (totals ->> 'orders_with_cost')::integer, 'loss_orders', (totals ->> 'loss_orders')::integer,
      'points', points_total, 'qar_per_point_minor', b.qar_per_point_minor, 'costs_declared_complete', costs_complete,
      'skipped', jsonb_build_object('by_owner', (totals ->> 'skipped_by_owner')::integer, 'already_imported', (totals ->> 'skipped_already_imported')::integer),
      'exclusions', jsonb_build_object('ad_rows', (totals ->> 'ad_rows')::integer, 'ad_minor', (totals ->> 'ad_minor')::bigint,
                                       'invalid_summary_rows', (totals ->> 'invalid_summary_rows')::integer),
      'attachments', jsonb_build_object(
        'total', (select count(*) from private.historical_import_attachments a join private.historical_import_rows x on x.id = a.row_id where x.batch_id = b.id and x.status = 'imported'),
        'pending', (select count(*) from private.historical_import_attachments a join private.historical_import_rows x on x.id = a.row_id where x.batch_id = b.id and x.status = 'imported' and a.status = 'pending')),
      'warnings', coalesce((select jsonb_agg(jsonb_build_object('code', w.code, 'severity', w.severity, 'count', w.n) order by w.severity, w.code)
                            from (select i ->> 'code' as code, i ->> 'severity' as severity, count(*) as n
                                  from private.historical_import_rows x cross join lateral jsonb_array_elements(x.issues) i
                                  where x.batch_id = b.id and x.status = 'imported' and i ->> 'severity' in ('warning', 'info') group by 1, 2) w), '[]'::jsonb),
      'refunds', refunds_imported, 'refund_minor', refund_total, 'refunds_unallocated', refunds_unallocated,
      'gross_revenue_minor', (totals ->> 'revenue_minor')::bigint, 'net_revenue_minor', (totals ->> 'revenue_minor')::bigint - refund_total,
      'profit_after_refunds_minor', (totals ->> 'profit_after_refunds_minor')::bigint, 'per_refund', per_refund,
      'original_costs_minor', (totals ->> 'original_costs_minor')::bigint, 'recovered_minor', (totals ->> 'recovered_minor')::bigint,
      'adjusted_direct_costs_minor', (totals ->> 'adjusted_direct_costs_minor')::bigint, 'profit_reduction_minor', (totals ->> 'profit_reduction_minor')::bigint,
      'customer_codes', customer_codes, 'per_order', per_order);
    update private.historical_import_batches
       set status = 'committed', committed_at = now(), committed_by = uid, result = res,
           attestation = jsonb_build_object('date_is_completion_date', has_orders, 'revenue_is_final_payable', has_orders, 'orders_fully_paid', has_orders,
                                            'refunds_returned', has_refunds, 'costs_complete', costs_complete, 'attested_by', uid, 'attested_at', now())
     where id = b.id;
    if p_dry_run then
      -- everything above is real, so every constraint and trigger has been exercised; now undo all of it
      raise exception 'dry run' using errcode = 'M1D01';
    end if;
  exception when sqlstate 'M1D01' then
    null;
  end;
  perform private.set_write_ctx(false);

  if p_dry_run then
    perform private.audit('historical_import.dry_run', 'import_batch', b.id::text, jsonb_build_object('orders', n_imported, 'points', points_total, 'refunds', refunds_imported));
    return res || jsonb_build_object('dry_run', true);
  end if;
  perform private.audit('historical_import.committed', 'import_batch', b.id::text,
    jsonb_build_object('orders', n_imported, 'points', points_total, 'customers_created', created_customers, 'customers_reused', reused_customers));
  return res;
end;
$$;
create or replace function admin.create_refund(
  p_order_id uuid, p_scope text, p_items jsonb, p_amount_minor bigint, p_method text, p_refund_date date, p_reason text, p_notes text,
  p_reference text, p_issued boolean, p_loyalty text, p_idempotency_key text, p_expected_active_minor bigint, p_recovery_minor bigint)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  o public.orders%rowtype;
  el jsonb;
  res jsonb;
  rid uuid := gen_random_uuid();
  replay uuid;
  today date := private.qatar_today();
  rdate date;
  ref text;
  amt bigint;
  item jsonb;
  status_now text;
  eff boolean;
  loy text;
  first_day date;
begin
  perform private.require_permission('refunds.manage');
  if p_recovery_minor is not null and (p_recovery_minor < 0 or p_recovery_minor > 10000000000) then
    raise exception 'the recoverable product cost must be an amount of QAR from 0 upward (leave it empty if you have not decided)' using errcode = '22023';
  end if;
  if p_method is null or p_method not in ('cash', 'fawran', 'bank_transfer', 'card', 'other') then
    raise exception 'choose how the money is, or will be, returned' using errcode = '22023';
  end if;
  if p_reason is null or char_length(btrim(p_reason)) not between 3 and 500 then
    raise exception 'give a reason for the refund (3 to 500 characters)' using errcode = '22023';
  end if;
  if p_notes is not null and char_length(p_notes) > 1000 then
    raise exception 'the internal note is too long (1000 characters at most)' using errcode = '22023';
  end if;
  if p_reference is not null and char_length(btrim(p_reference)) > 120 then
    raise exception 'the transaction reference is too long (120 characters at most)' using errcode = '22023';
  end if;
  if coalesce(p_loyalty, 'leave') not in ('apply', 'leave') then
    raise exception 'the loyalty choice is apply or leave' using errcode = '22023';
  end if;
  if p_expected_active_minor is null and private.via_gateway() then
    raise exception 'the refunds already recorded on the order must be supplied; reload the page and try again' using errcode = '22023';
  end if;
  rdate := coalesce(p_refund_date, today);
  if rdate > today then
    raise exception 'a refund cannot be dated in the future' using errcode = '22023';
  end if;

  replay := private.idempotency_claim('refund.create', p_idempotency_key,
    jsonb_build_object('order_id', p_order_id, 'scope', p_scope, 'items', p_items, 'amount_minor', p_amount_minor, 'method', p_method, 'refund_date', p_refund_date,
                       'reason', p_reason, 'notes', p_notes, 'reference', p_reference, 'issued', p_issued, 'loyalty', p_loyalty, 'expected', p_expected_active_minor)
                       || case when p_recovery_minor is not null then jsonb_build_object('recovery_minor', p_recovery_minor) else '{}'::jsonb end, rid);
  if replay is not null then
    return (select jsonb_build_object('refund_id', r.id, 'refund_ref', r.refund_ref, 'status', r.status, 'replayed', true) from public.order_refunds r where r.id = replay);
  end if;

  select * into o from public.orders where id = p_order_id for update;
  if not found then
    raise exception 'order not found' using errcode = 'P0002';
  end if;
  el := private.refund_eligibility(o.id);
  if p_expected_active_minor is not null and (el ->> 'active_minor')::bigint <> p_expected_active_minor then
    raise exception 'the refunds on this order changed while you were working (you saw QAR %, it is now QAR %); nothing was recorded. Reload the page and check them before recording again',
      to_char(p_expected_active_minor / 100.0, 'FM999999999999990.00'), to_char((el ->> 'active_minor')::bigint / 100.0, 'FM999999999999990.00') using errcode = 'M1K03';
  end if;
  res := private.refund_resolve(o.id, p_scope, p_items, p_amount_minor);
  if not (res ->> 'ok')::boolean then
    raise exception '%', res ->> 'error' using errcode = '55000';
  end if;
  amt := (res ->> 'amount_minor')::bigint;
  eff := (el ->> 'revenue_effect')::boolean;
  perform private.recovery_check(o.id, p_recovery_minor, null, eff);
  first_day := ((coalesce(o.completed_at, o.created_at)) at time zone 'Asia/Qatar')::date;
  if rdate < first_day then
    raise exception 'a refund cannot be dated before the order was %', case when o.completed_at is not null then 'completed' else 'placed' end using errcode = '22023';
  end if;
  status_now := case when coalesce(p_issued, false) then 'confirmed' else 'pending' end;

  ref := private.official_refund_ref(o.id, rdate);
  perform private.set_write_ctx(true);
  insert into public.order_refunds (id, refund_ref, order_id, customer_id, allocation, source, status, scope, amount_minor, method, refund_date, revenue_effect, reference, confirmed_at)
  values (rid, ref, o.id, o.customer_id, 'order', 'staff', status_now, p_scope, amt, p_method, rdate, eff, nullif(btrim(coalesce(p_reference, '')), ''),
          case when status_now = 'confirmed' then now() end);
  insert into private.order_refund_details (refund_id, reason, internal_notes, requested_by, confirmed_by)
  values (rid, btrim(p_reason), nullif(btrim(coalesce(p_notes, '')), ''), (select auth.uid()), case when status_now = 'confirmed' then (select auth.uid()) end);
  for item in select x from jsonb_array_elements(res -> 'items') x loop
    insert into public.order_refund_items (refund_id, item_id, quantity, line_minor)
    values (rid, (item ->> 'item_id')::uuid, (item ->> 'quantity')::integer, (item ->> 'line_minor')::bigint);
  end loop;
  insert into private.refund_loyalty (refund_id, status, intent)
  values (rid, case when eff then 'pending_review' else 'not_applicable' end, case when eff then coalesce(p_loyalty, 'leave') end);
  perform private.recovery_store(rid, o.id, p_recovery_minor, null, 'owner_entered', false, case when p_recovery_minor is null then 'not stated when the refund was recorded' else 'proposed when the refund was recorded' end);
  perform private.refund_event(rid, 'requested', null, 'pending', p_reason, jsonb_build_object('amount_minor', amt, 'method', p_method, 'scope', p_scope));
  if status_now = 'confirmed' then
    perform private.refund_event(rid, 'issued_on_record', 'pending', 'confirmed', 'recorded as already returned', jsonb_build_object('refund_date', rdate));
    if eff then
      if coalesce(p_loyalty, 'leave') = 'apply' then
        loy := private.refund_apply_loyalty(rid, p_reason);
      else
        update private.refund_loyalty set status = 'waived', note = 'points left unchanged by the owner', decided_by = (select auth.uid()), decided_at = now() where refund_id = rid;
        perform private.refund_event(rid, 'loyalty_waived', 'confirmed', 'confirmed', 'points left unchanged by the owner');
      end if;
    end if;
  end if;
  perform private.audit('refund.recorded', 'refund', rid::text, jsonb_build_object('order_id', o.id, 'refund_ref', ref, 'amount_minor', amt, 'status', status_now, 'method', p_method, 'scope', p_scope));
  perform private.set_write_ctx(false);
  return jsonb_build_object('refund_id', rid, 'refund_ref', ref, 'status', status_now, 'replayed', false, 'recovery_minor', p_recovery_minor);
end;
$$;
create or replace function admin.list_orders_page(
  p_search text default null,
  p_status text default null,
  p_year integer default null,
  p_month integer default null,
  p_from date default null,
  p_to date default null,
  p_sort text default 'newest',
  p_page integer default 1,
  p_page_size integer default 5
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  q text := btrim(coalesce(p_search, ''));
  pattern text;
  sort_key text := coalesce(nullif(btrim(coalesce(p_sort, '')), ''), 'newest');
  status_code text := nullif(btrim(coalesce(p_status, '')), '');
  size integer := least(greatest(coalesce(p_page_size, 5), 1), 100);
  page integer;
  pages integer;
  total bigint;
  today date := (now() at time zone 'Asia/Qatar')::date;
  by_range boolean := p_from is not null or p_to is not null;
  eff_year integer;
  eff_month integer;
  first_day date;
  after_day date;
  from_ts timestamptz;
  to_ts timestamptz;
  years jsonb;
  rows jsonb;
begin
  perform private.require_permission('orders.read');
  if sort_key not in ('newest', 'oldest', 'price_asc', 'price_desc') then
    raise exception 'sort must be newest, oldest, price_asc or price_desc' using errcode = '22023';
  end if;
  if p_month is not null and p_month not between 1 and 12 then
    raise exception 'the month must be 1 to 12' using errcode = '22023';
  end if;
  if p_year is not null and p_year not between 2020 and 2100 then
    raise exception 'the year must be between 2020 and 2100' using errcode = '22023';
  end if;
  if (p_from is not null and p_from not between date '2020-01-01' and date '2100-12-31')
     or (p_to is not null and p_to not between date '2020-01-01' and date '2100-12-31') then
    raise exception 'the dates must be between 2020 and 2100' using errcode = '22023';
  end if;
  if p_from is not null and p_to is not null and p_from > p_to then
    raise exception 'the start date must not be after the end date' using errcode = '22023';
  end if;
  pattern := '%' || replace(replace(replace(q, '\', '\\'), '%', '\%'), '_', '\_') || '%';

  -- The period the orders were PLACED in, as exact instants: from (inclusive) to (exclusive), midnight to midnight in Qatar.
  if by_range then
    from_ts := case when p_from is null then null else p_from::timestamp at time zone 'Asia/Qatar' end;
    to_ts := case when p_to is null then null else (p_to + 1)::timestamp at time zone 'Asia/Qatar' end;
  elsif p_year is not null or p_month is not null then
    eff_year := coalesce(p_year, extract(year from today)::integer);
    eff_month := p_month;
    if eff_month is null then
      first_day := make_date(eff_year, 1, 1);
      after_day := make_date(eff_year + 1, 1, 1);
    else
      first_day := make_date(eff_year, eff_month, 1);
      after_day := (first_day + interval '1 month')::date;
    end if;
    from_ts := first_day::timestamp at time zone 'Asia/Qatar';
    to_ts := after_day::timestamp at time zone 'Asia/Qatar';
  end if;

  select count(*) into total
  from public.orders o
  join public.customers c on c.id = o.customer_id
  where (status_code is null or o.status = status_code)
    and (q = '' or (o.order_ref ilike pattern or o.legacy_ref ilike pattern) or c.full_name ilike pattern or (c.customer_code ilike pattern or c.legacy_code ilike pattern))
    and (from_ts is null or o.created_at >= from_ts)
    and (to_ts is null or o.created_at < to_ts);

  pages := greatest(1, ceil(total::numeric / size)::integer);
  page := least(greatest(coalesce(p_page, 1), 1), pages);

  select coalesce(jsonb_agg((to_jsonb(t) - 'rn') order by t.rn), '[]'::jsonb) into rows
  from (
    select row_number() over (
             order by
               case when sort_key = 'price_asc' then o.net_payable_minor end asc,
               case when sort_key = 'price_desc' then o.net_payable_minor end desc,
               case when sort_key = 'oldest' then o.created_at end asc,
               case when sort_key <> 'oldest' then o.created_at end desc,
               case when sort_key = 'oldest' then o.id end asc,
               case when sort_key <> 'oldest' then o.id end desc) as rn,
           o.id, o.order_ref, o.status, s.customer_label as status_label, o.total_minor, o.deposit_required_minor,
           (o.deposit_fixed_at is not null) as deposit_fixed,
           (o.deposit_fixed_at is not null and o.amount_paid_minor >= o.deposit_required_minor) as deposit_received,
           o.amount_paid_minor, o.balance_due_minor,
           o.discount_minor, o.loyalty_points_redeemed, o.loyalty_credit_minor, o.net_payable_minor,
           o.workflow_version, o.fulfillment_type,
           o.created_at, c.id as customer_id, c.full_name as customer_name, c.customer_code
    from public.orders o
    join public.customers c on c.id = o.customer_id
    join public.order_statuses s on s.code = o.status
    where (status_code is null or o.status = status_code)
      and (q = '' or (o.order_ref ilike pattern or o.legacy_ref ilike pattern) or c.full_name ilike pattern or (c.customer_code ilike pattern or c.legacy_code ilike pattern))
      and (from_ts is null or o.created_at >= from_ts)
      and (to_ts is null or o.created_at < to_ts)
    order by rn
    limit size offset (page - 1) * size
  ) t;

  select coalesce(jsonb_agg(y order by y desc), '[]'::jsonb) into years
  from (
    select extract(year from o.created_at at time zone 'Asia/Qatar')::integer as y from public.orders o
    union select extract(year from today)::integer
  ) s;

  return jsonb_build_object(
    'total', total, 'page', page, 'pages', pages, 'page_size', size,
    'first', case when total = 0 then 0 else (page - 1) * size + 1 end,
    'last', case when total = 0 then 0 else least(page::bigint * size, total) end,
    'sort', sort_key,
    'filters', jsonb_build_object(
      'search', q, 'status', status_code,
      'year', eff_year, 'month', eff_month, 'from', p_from, 'to', p_to,
      'range_overrides_period', by_range and (p_year is not null or p_month is not null)),
    'years', years,
    'rows', rows);
end;
$$;
create or replace function admin.list_customers_page(
  p_search text default null,
  p_sort text default 'historical_first',
  p_page integer default 1,
  p_page_size integer default 50
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  q text := btrim(coalesce(p_search, ''));
  pattern text;
  digits text;
  sort_key text := coalesce(nullif(btrim(coalesce(p_sort, '')), ''), 'historical_first');
  size integer := least(greatest(coalesce(p_page_size, 50), 1), 100);
  page integer;
  pages integer;
  total bigint;
  spend boolean;
  rows jsonb;
begin
  perform private.require_permission('customers.read');
  if sort_key not in ('historical_first', 'oldest', 'newest', 'name_asc', 'name_desc', 'spent_desc', 'spent_asc') then
    raise exception 'sort must be historical_first, oldest, newest, name_asc, name_desc, spent_desc or spent_asc' using errcode = '22023';
  end if;
  -- Order prices are private to the people who may read orders. Sorting by total spent would reveal their size, so it needs the same permission as seeing them.
  spend := private.has_permission('orders.read');
  if sort_key in ('spent_desc', 'spent_asc') then
    perform private.require_permission('orders.read');
  end if;
  pattern := '%' || replace(replace(replace(q, '\', '\\'), '%', '\%'), '_', '\_') || '%';
  digits := regexp_replace(q, '[^0-9]', '', 'g');

  -- The search: exactly admin.search_customers' rules (name, code, email, a phone number by its digits, an order reference). It only finds.
  select count(*) into total
  from public.customers c
  where q = ''
     or c.full_name ilike pattern
     or (c.customer_code ilike pattern or c.legacy_code ilike pattern)
     or coalesce(c.email, '') ilike pattern
     or (char_length(digits) >= 3 and regexp_replace(coalesce(c.phone, ''), '[^0-9]', '', 'g') like '%' || digits || '%')
     or exists (select 1 from public.orders o where o.customer_id = c.id and (o.order_ref ilike pattern or o.legacy_ref ilike pattern));

  pages := greatest(1, ceil(total::numeric / size)::integer);
  page := least(greatest(coalesce(p_page, 1), 1), pages);

  with m as (
    select c.id, c.customer_code, c.full_name, c.phone, c.email, c.source, c.created_at
    from public.customers c
    where q = ''
       or c.full_name ilike pattern
       or (c.customer_code ilike pattern or c.legacy_code ilike pattern)
       or coalesce(c.email, '') ilike pattern
       or (char_length(digits) >= 3 and regexp_replace(coalesce(c.phone, ''), '[^0-9]', '', 'g') like '%' || digits || '%')
       or exists (select 1 from public.orders o where o.customer_id = c.id and (o.order_ref ilike pattern or o.legacy_ref ilike pattern))
  ),
  f as (
    select m.*,
           coalesce(a.order_count, 0) as order_count,
           coalesce(a.spent, 0)::bigint as spent,
           coalesce(a.hist_orders, 0) > 0 as is_historical,
           -- the effective "customer since": the earliest historical completion for a historical customer, the profile's creation for everyone else
           case when coalesce(a.hist_orders, 0) > 0 then a.hist_since else m.created_at end as since,
           (select count(*) from public.customer_accounts ca where ca.customer_id = m.id) as linked_accounts,
           private.customer_name_key(m.full_name) collate "C" as name_key
    from m
    left join (
      select o.customer_id,
             count(*) as order_count,
             sum(o.net_payable_minor) filter (where o.status <> 'cancelled') as spent,
             count(*) filter (where o.origin = 'historical_import') as hist_orders,
             min(o.completed_at) filter (where o.origin = 'historical_import') as hist_since
      from public.orders o
      where o.customer_id in (select id from m)
      group by o.customer_id
    ) a on a.customer_id = m.id
  ),
  ranked as (
    select f.*,
           row_number() over (
             order by
               case when sort_key = 'historical_first' then (case when f.is_historical then 0 else 1 end) end asc,
               case when sort_key = 'spent_desc' then f.spent end desc,
               case when sort_key = 'spent_asc' then f.spent end asc,
               case when sort_key = 'name_asc' then f.name_key end asc,
               case when sort_key = 'name_desc' then f.name_key end desc,
               case when sort_key = 'newest' then f.since end desc,
               f.since asc, f.created_at asc, f.name_key asc, f.id asc) as rn
    from f
  )
  select coalesce(jsonb_agg(
           jsonb_build_object(
             'id', x.id, 'customer_code', x.customer_code, 'full_name', x.full_name, 'phone', x.phone, 'email', x.email, 'source', x.source,
             'created_at', x.created_at, 'customer_since', x.since, 'is_historical', x.is_historical,
             'order_count', x.order_count, 'linked_accounts', x.linked_accounts)
           || case when spend then jsonb_build_object('total_spent_minor', x.spent) else '{}'::jsonb end
           order by x.rn), '[]'::jsonb)
    into rows
  from ranked x
  where x.rn > (page - 1) * size and x.rn <= page::bigint * size;

  return jsonb_build_object(
    'total', total, 'page', page, 'pages', pages, 'page_size', size,
    'first', case when total = 0 then 0 else (page - 1) * size + 1 end,
    'last', case when total = 0 then 0 else least(page::bigint * size, total) end,
    'sort', sort_key, 'search', q, 'can_see_spend', spend,
    'rows', rows);
end;
$$;

-- Owner only: give an order its existing official number (for example one of the nine the owner already holds). The order is chosen by the owner, never matched by a name.
create or replace function admin.assign_order_reference(p_order_id uuid, p_ref text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  o public.orders%rowtype;
  want text := btrim(coalesce(p_ref, ''));
begin
  perform private.require_permission('references.manage');
  if want !~ '^[0-9]{2}1[0-9]{3,}$' then
    raise exception 'an official order number is the year, a 1 and at least three digits, for example 261007' using errcode = '22023';
  end if;
  select * into o from public.orders where id = p_order_id for update;
  if not found then
    raise exception 'this order does not exist' using errcode = '22023';
  end if;
  if o.order_ref ~ '^[0-9]{2}1[0-9]{3,}$' then
    raise exception 'this order already has the official number %', o.order_ref using errcode = '55000';
  end if;
  if exists (select 1 from public.orders x where (x.order_ref = want or x.legacy_ref = want) and x.id <> o.id) then
    raise exception 'the number % is already used by another order', want using errcode = '55000';
  end if;
  perform private.claim_official_order_ref(want);
  perform private.set_write_ctx(true);
  update public.orders set legacy_ref = coalesce(legacy_ref, order_ref), order_ref = want where id = o.id;
  perform private.audit('order.reference_assigned', 'order', o.id::text, jsonb_build_object('from', o.order_ref, 'to', want));
  return jsonb_build_object('order_id', o.id, 'order_ref', want, 'previous_ref', o.order_ref);
end;
$$;

-- Read only: the numbers the system WOULD give existing records, in date order, starting after what each counter has already issued. Nothing is changed.
-- The nine official order numbers are never guessed: they are listed as owner input.
create or replace function admin.proposed_reference_mapping()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  res jsonb;
begin
  perform private.require_permission('references.manage');
  with h as (
    select o.id, o.order_ref, to_char((o.completed_at at time zone 'Asia/Qatar')::date, 'YY') as yy,
           row_number() over (partition by to_char((o.completed_at at time zone 'Asia/Qatar')::date, 'YY')
                              order by (o.completed_at at time zone 'Asia/Qatar')::date, o.created_at, o.id) as rn
    from public.orders o
    where o.origin = 'historical_import' and o.order_ref !~ '^(H-[0-9]{2}[0-9]{3,}|[0-9]{2}1[0-9]{3,})$'
  ), po as (
    select h.id, h.order_ref as current_ref, 'H-' || h.yy || private.ref_seq(coalesce((select c.last_value from private.reference_counters c where c.kind = 'H' and c.scope = h.yy), 0) + h.rn, 3) as proposed
    from h
  ), cu as (
    select c.id, c.customer_code,
           coalesce((select min((o.completed_at at time zone 'Asia/Qatar')::date) from public.orders o where o.customer_id = c.id and o.origin = 'historical_import'
                     and exists (select 1 from private.historical_customers hc where hc.customer_id = c.id)),
                    (c.created_at at time zone 'Asia/Qatar')::date) as first_day
    from public.customers c where c.customer_code !~ '^C[0-9]{2}[0-9]{5,}$'
  ), cr as (
    select cu.*, to_char(cu.first_day, 'YY') as yy, row_number() over (partition by to_char(cu.first_day, 'YY') order by cu.first_day, cu.id) as rn from cu
  ), pc as (
    select cr.id, cr.customer_code as current_code, 'C' || cr.yy || private.ref_seq(coalesce((select k.last_value from private.reference_counters k where k.kind = 'C' and k.scope = cr.yy), 0) + cr.rn, 5) as proposed
    from cr
  )
  select jsonb_build_object(
    'orders', coalesce((select jsonb_agg(jsonb_build_object('id', po.id, 'current', po.current_ref, 'proposed', po.proposed) order by po.proposed) from po), '[]'::jsonb),
    'customers', coalesce((select jsonb_agg(jsonb_build_object('id', pc.id, 'current', pc.current_code, 'proposed', pc.proposed) order by pc.proposed) from pc), '[]'::jsonb),
    'official_order_numbers_reserved', (select jsonb_build_object('year', '26', 'issued_through', coalesce(max(c.last_value), 0)) from private.reference_counters c where c.kind = 'O' and c.scope = '26'),
    'note', 'Nothing is applied. The owner confirms which imported order holds each of 261001 to 261009; those are assigned one by one, never guessed.')
  into res;
  return res;
end;
$$;

do $grants$
declare
  f text;
begin
  foreach f in array array['admin.assign_order_reference(uuid, text)', 'admin.proposed_reference_mapping()'] loop
    execute format('revoke all on function %s from public, anon, service_role', f);
    execute format('grant execute on function %s to authenticated, m1_staff_gateway', f);
  end loop;
end
$grants$;
