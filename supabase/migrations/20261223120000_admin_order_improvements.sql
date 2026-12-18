-- PLAT-0025: four focused admin order improvements. ADDITIVE storage only (three new private tables); no existing row is rewritten.
--
--   1. The recommended deposit is worked out on the subtotal AFTER the order discount. The ORIGINAL gross total still picks the tier (and so the percentage);
--      that percentage is then applied to (gross - discount). Fixed-amount rules are unchanged except that they can never exceed the subtotal. A confirmed order keeps the
--      deposit it recorded at confirmation (deposit_fixed_at): nothing here rewrites a confirmed or historical order, and no payment is touched. Loyalty credit is unchanged:
--      it is still never allowed to leave less to pay than the deposit.
--   2. Packages: a free-text "contents" label per package (admin only, in a private table, never part of a tracking update), and a deletion that archives the package's
--      whole history first. The remaining packages keep their ids, tracking and history; their positions close the gap.
--   3. "Amount paid now": a private per-order tracker for the owner. Separate table, separate functions; it is read by nothing else (not costs, profit, completion, payments,
--      loyalty, reports, exports or any customer view).
--
-- The earlier definitions of the changed functions are kept in private.release_function_backups for the rollback (supabase/release/plat0025_rollback.sql).

create table if not exists private.release_function_backups (signature text primary key, def text not null);
alter table private.release_function_backups enable row level security;
revoke all on table private.release_function_backups from public, anon, authenticated, service_role;
insert into private.release_function_backups (signature, def)
values
  ('plat0025:private.order_pricing_quote(uuid,bigint,jsonb,bigint)', pg_get_functiondef('private.order_pricing_quote(uuid,bigint,jsonb,bigint)'::regprocedure)),
  ('plat0025:private.transition_block_reason(public.orders,text,smallint)', pg_get_functiondef('private.transition_block_reason(public.orders,text,smallint)'::regprocedure)),
  ('plat0025:admin.transition_order(uuid,text,text)', pg_get_functiondef('admin.transition_order(uuid,text,text)'::regprocedure)),
  ('plat0025:private.record_registry()', pg_get_functiondef('private.record_registry()'::regprocedure))
on conflict (signature) do nothing;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 1. The deposit on the subtotal after the discount
-- ---------------------------------------------------------------------------------------------------------------------------------
-- The tier, the percentage, the policy version and the gate come from the ORIGINAL gross total (the existing one-argument function, unchanged). With a discount the
-- percentage is applied to gross - discount, to the nearest 0.01 (a half rounds up), never below the policy's minimum and never above that subtotal.
create or replace function private.deposit_quote(p_total_minor bigint, p_discount_minor bigint)
returns private.deposit_quote_result
language plpgsql
stable
set search_path = ''
as $$
declare
  q private.deposit_quote_result;
  after_discount bigint;
  floor_minor bigint;
begin
  q := private.deposit_quote(p_total_minor);
  if p_discount_minor is null or p_discount_minor <= 0 then
    return q;
  end if;
  if p_discount_minor > p_total_minor then
    raise exception 'the discount (%) is more than the order total (%)', p_discount_minor, p_total_minor using errcode = '22023';
  end if;
  after_discount := p_total_minor - p_discount_minor;
  if q.rate_bps is not null then
    floor_minor := coalesce((private.policy('orders.deposit') ->> 'minimum_minor')::bigint, 0);
    q.amount_minor := least(after_discount, greatest(floor_minor, (after_discount * q.rate_bps + 5000) / 10000));
    q.rule := replace(q.rule, 'of the whole order total', 'of the order total after the discount');
  else
    q.amount_minor := least(after_discount, q.amount_minor);
  end if;
  return q;
end;
$$;
revoke all on function private.deposit_quote(bigint, bigint) from public;

do $deposit$
declare
  def text;
begin
  -- the authoritative save path: the order's quote (create_order uses it, and checks the figures the screen showed against it)
  def := pg_get_functiondef('private.order_pricing_quote(uuid,bigint,jsonb,bigint)'::regprocedure);
  if position('dq := private.deposit_quote(p_gross_minor);' in def) = 0
     or position('worked out from the original order total (%)' in def) = 0
     or position('private.qar_text(p_gross_minor) using errcode' in def) = 0 then
    raise exception 'order_pricing_quote anchors missing';
  end if;
  def := replace(def, 'dq := private.deposit_quote(p_gross_minor);', 'dq := private.deposit_quote(p_gross_minor, disc);');
  def := replace(def, 'worked out from the original order total (%)', 'worked out from the order total after the discount (%)');
  def := replace(def, 'private.qar_text(p_gross_minor) using errcode', 'private.qar_text(after_disc) using errcode');
  execute def;

  -- confirmation of an order whose discount and credit would leave less to pay than the deposit
  def := pg_get_functiondef('private.transition_block_reason(public.orders,text,smallint)'::regprocedure);
  if position('(private.deposit_quote(o.total_minor)).amount_minor' in def) = 0
     or position('worked out from the original order total;' in def) = 0 then
    raise exception 'transition_block_reason anchors missing';
  end if;
  def := replace(def, '(private.deposit_quote(o.total_minor)).amount_minor', '(private.deposit_quote(o.total_minor, o.discount_minor)).amount_minor');
  def := replace(def, 'worked out from the original order total;', 'worked out from the order total after the discount;');
  execute def;

  -- confirmation: the deposit becomes the order's own, from the policy in force now, on the subtotal after the discount
  def := pg_get_functiondef('admin.transition_order(uuid,text,text)'::regprocedure);
  if position('q := private.deposit_quote(o.total_minor);' in def) = 0 then
    raise exception 'transition_order anchor missing';
  end if;
  def := replace(def, 'q := private.deposit_quote(o.total_minor);', 'q := private.deposit_quote(o.total_minor, o.discount_minor);');
  execute def;
end
$deposit$;

-- The preview a person can ask for before saving, with the discount. The existing admin.preview_deposit(bigint) is NOT touched: the website that is deployed today calls it exactly
-- as before, so it keeps answering (on the gross total, as it always did) while this release is rolled out.
create or replace function admin.preview_deposit_after_discount(p_total_minor bigint, p_discount_minor bigint)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  q private.deposit_quote_result;
begin
  perform private.require_permission('orders.read');
  q := private.deposit_quote(p_total_minor, coalesce(p_discount_minor, 0));
  return jsonb_build_object('amount_minor', q.amount_minor, 'rate_bps', q.rate_bps, 'policy_version', q.policy_version, 'rule', q.rule,
                            'after_discount_minor', p_total_minor - coalesce(p_discount_minor, 0));
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 2. Packages: a contents label per package, and deletion that keeps the history
-- ---------------------------------------------------------------------------------------------------------------------------------
-- The label lives in a PRIVATE table: public.order_packages is readable by the customer who owns the order, and the label must never be.
create table if not exists private.order_package_labels (
  package_id uuid primary key references public.order_packages (id) on delete cascade,
  contents text not null check (char_length(btrim(contents)) between 1 and 200),
  updated_by uuid,
  updated_at timestamptz not null default now()
);
alter table private.order_package_labels enable row level security;
revoke all on table private.order_package_labels from public, anon, authenticated, service_role;
create or replace trigger order_package_labels_write_guard before insert or update or delete on private.order_package_labels for each row execute function private.require_write_ctx();
create or replace trigger order_package_labels_no_truncate before truncate on private.order_package_labels for each statement execute function private.forbid_mutation();

-- A deleted package: the whole record (tracking, status, label and every history entry) is kept here, and the live rows are removed so that nothing refers to them.
create table if not exists private.order_package_archive (
  package_id uuid primary key,
  order_id uuid not null references public.orders (id) on delete cascade,
  position integer not null,
  tracking_number text,
  carrier text,
  status text not null,
  share_tracking boolean,
  contents text,
  events jsonb not null default '[]'::jsonb,
  deleted_by uuid,
  deleted_at timestamptz not null default now()
);
create index if not exists order_package_archive_order_idx on private.order_package_archive (order_id);
alter table private.order_package_archive enable row level security;
revoke all on table private.order_package_archive from public, anon, authenticated, service_role;
create or replace trigger order_package_archive_write_guard before insert or update or delete on private.order_package_archive for each row execute function private.require_write_ctx();
create or replace trigger order_package_archive_no_truncate before truncate on private.order_package_archive for each statement execute function private.forbid_mutation();

-- Saves (or, with an empty text, clears) the label. It writes no tracking update and tells nobody.
create or replace function admin.set_package_contents(p_package_id uuid, p_contents text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  pk public.order_packages%rowtype;
  c text := nullif(btrim(coalesce(p_contents, '')), '');
  current_label text;
begin
  perform private.require_permission('tracking.publish');
  if c is not null and char_length(c) > 200 then
    raise exception 'the package contents are too long (200 characters at most)' using errcode = '22023';
  end if;
  select * into pk from public.order_packages where id = p_package_id for update;
  if not found then
    raise exception 'package not found' using errcode = 'P0002';
  end if;
  select l.contents into current_label from private.order_package_labels l where l.package_id = pk.id;
  if current_label is not distinct from c then
    return jsonb_build_object('package_id', pk.id, 'contents', c, 'changed', false);
  end if;
  perform private.set_write_ctx(true);
  if c is null then
    delete from private.order_package_labels where package_id = pk.id;
  else
    insert into private.order_package_labels (package_id, contents, updated_by) values (pk.id, c, (select auth.uid()))
    on conflict (package_id) do update set contents = excluded.contents, updated_by = excluded.updated_by, updated_at = now();
  end if;
  perform private.audit('order.package_contents', 'order', pk.order_id::text, jsonb_build_object('package_id', pk.id, 'contents', c));
  perform private.set_write_ctx(false);
  return jsonb_build_object('package_id', pk.id, 'contents', c, 'changed', true);
end;
$$;

-- Deletes ONE package. An order keeps at least one package (an order cannot be created with none, so it cannot end up with none). A package that has a tracking record or a
-- history is archived first, in full; the others' ids, tracking, labels and history are not touched, and positions close the gap so "Package 2 of 3" stays true.
create or replace function admin.delete_order_package(p_package_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  pk public.order_packages%rowtype;
  o public.orders%rowtype;
  phase text;
  remaining integer;
  events_n integer;
  r record;
  keep_id uuid;
begin
  perform private.require_permission('tracking.publish');
  select * into pk from public.order_packages where id = p_package_id;
  if not found then
    raise exception 'package not found' using errcode = 'P0002';
  end if;
  select * into o from public.orders where id = pk.order_id for update;
  select * into pk from public.order_packages where id = p_package_id for update;
  if not found then
    raise exception 'package not found' using errcode = 'P0002';
  end if;
  if o.status = 'cancelled' then
    raise exception 'a cancelled order cannot be changed' using errcode = '55000';
  end if;
  select count(*) into remaining from public.order_packages where order_id = o.id;
  if remaining <= 1 then
    raise exception 'an order keeps at least one package, so the last one cannot be deleted' using errcode = '55000';
  end if;
  select count(*) into events_n from public.order_package_events where package_id = pk.id;
  phase := private.tracking_phase(o);
  if events_n > 0 and phase is not null and phase not in ('live', 'not_started') then
    raise exception 'this package has shipment history, and the history is read-only now (Live Tracking has ended or the order is on hold)' using errcode = '55000';
  end if;
  perform private.set_write_ctx(true);
  insert into private.order_package_archive (package_id, order_id, position, tracking_number, carrier, status, share_tracking, contents, events, deleted_by)
  select pk.id, pk.order_id, pk.position, pk.tracking_number, pk.carrier, pk.status, pk.share_tracking,
         (select l.contents from private.order_package_labels l where l.package_id = pk.id),
         coalesce((select jsonb_agg(jsonb_build_object('id', e.id, 'status', e.status, 'message', e.message, 'location', e.location, 'kind', e.event_kind,
                                                      'created_at', e.created_at, 'by', au.user_id) order by e.created_at, e.id)
                   from public.order_package_events e left join private.order_package_event_authors au on au.event_id = e.id where e.package_id = pk.id), '[]'::jsonb),
         (select auth.uid());
  delete from public.order_packages where id = pk.id;   -- the label, the events and their authors go with it
  for r in select id from public.order_packages where order_id = o.id and position > pk.position order by position loop
    update public.order_packages set position = position - 1 where id = r.id;
  end loop;
  select id into keep_id from public.order_packages where order_id = o.id and position = least(pk.position, remaining - 1) limit 1;
  perform private.audit('order.package_deleted', 'order', o.id::text,
    jsonb_build_object('package_id', pk.id, 'position', pk.position, 'status', pk.status, 'had_tracking_number', pk.tracking_number is not null, 'history_entries', events_n));
  perform private.set_write_ctx(false);
  return jsonb_build_object('deleted_package_id', pk.id, 'remaining', remaining - 1, 'selected_package_id', keep_id);
end;
$$;

-- The labels of an order's packages, as a map of package id to text. It is a read of its own (admin.order_packages is NOT changed, so every answer the deployed website gets stays
-- byte for byte what it was).
create or replace function admin.order_package_labels(p_order_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.require_permission('orders.read');
  return coalesce((select jsonb_object_agg(l.package_id::text, l.contents)
                   from private.order_package_labels l join public.order_packages p on p.id = l.package_id where p.order_id = p_order_id), '{}'::jsonb);
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- 3. "Amount paid now": a private per-order tracker
-- ---------------------------------------------------------------------------------------------------------------------------------
-- Nothing reads this table except the three functions below. It is not a cost, not a cashback, not a customer payment, not an expense and not a ledger entry.
create table if not exists private.order_amount_paid_now (
  id uuid primary key,
  order_id uuid not null references public.orders (id) on delete cascade,
  description text not null check (char_length(btrim(description)) between 1 and 200),
  amount_minor bigint not null check (amount_minor > 0 and amount_minor <= 100000000000),
  status text not null default 'active' check (status in ('active', 'voided')),
  version integer not null default 1,
  created_by uuid,
  created_at timestamptz not null default now(),
  voided_by uuid,
  voided_at timestamptz
);
create index if not exists order_amount_paid_now_order_idx on private.order_amount_paid_now (order_id, created_at);
alter table private.order_amount_paid_now enable row level security;
revoke all on table private.order_amount_paid_now from public, anon, authenticated, service_role;
create or replace trigger order_amount_paid_now_write_guard before insert or update or delete on private.order_amount_paid_now for each row execute function private.require_write_ctx();
create or replace trigger order_amount_paid_now_no_truncate before truncate on private.order_amount_paid_now for each statement execute function private.forbid_mutation();

create or replace function admin.add_order_paid_now(p_order_id uuid, p_entry_id uuid, p_description text, p_amount_minor bigint)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  existing private.order_amount_paid_now%rowtype;
  new_id uuid := coalesce(p_entry_id, gen_random_uuid());
  d text := btrim(coalesce(p_description, ''));
begin
  perform private.require_permission('finance.manage');
  if p_entry_id is null and private.via_gateway() then
    raise exception 'the entry needs the id the screen chose; reload the page and try again' using errcode = '22023';
  end if;
  if char_length(d) < 1 or char_length(d) > 200 then
    raise exception 'describe the amount in a few words (200 characters at most)' using errcode = '22023';
  end if;
  if p_amount_minor is null or p_amount_minor < 1 or p_amount_minor > 100000000000 then
    raise exception 'enter the amount paid now in QAR (more than zero)' using errcode = '22023';
  end if;
  perform 1 from public.orders where id = p_order_id;
  if not found then
    raise exception 'order not found' using errcode = 'P0002';
  end if;
  -- A retry of the same form (same entry id, same content) returns the entry that was already saved and saves nothing.
  select * into existing from private.order_amount_paid_now where id = new_id;
  if found then
    if existing.order_id = p_order_id and existing.description = d and existing.amount_minor = p_amount_minor then
      return existing.id;
    end if;
    raise exception 'this entry id was already used for a different entry; nothing was changed' using errcode = 'M1K01';
  end if;
  perform private.set_write_ctx(true);
  insert into private.order_amount_paid_now (id, order_id, description, amount_minor, created_by) values (new_id, p_order_id, d, p_amount_minor, (select auth.uid()));
  perform private.audit('order.paid_now_added', 'order', p_order_id::text, jsonb_build_object('entry_id', new_id, 'amount_minor', p_amount_minor));
  perform private.set_write_ctx(false);
  return new_id;
end;
$$;

-- Removing an entry keeps it in the history (status voided) and takes it out of the total.
create or replace function admin.void_order_paid_now(p_entry_id uuid, p_expected_version integer, p_reason text)
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  k private.order_amount_paid_now%rowtype;
  reason text := btrim(coalesce(p_reason, ''));
begin
  perform private.require_permission('finance.manage');
  if char_length(reason) < 3 then
    raise exception 'say why the entry is being removed (at least 3 characters); the reason is kept in the history' using errcode = '22023';
  end if;
  if p_expected_version is null or p_expected_version < 1 then
    raise exception 'the version of the entry the screen showed must be supplied; reload the page and try again' using errcode = '22023';
  end if;
  select * into k from private.order_amount_paid_now where id = p_entry_id for update;
  if not found then
    raise exception 'entry not found' using errcode = 'P0002';
  end if;
  if k.status = 'voided' then
    perform set_config('m1.replayed', 'true', true);
    return k.version;
  end if;
  perform set_config('m1.replayed', 'false', true);
  if k.version <> p_expected_version then
    raise exception 'this entry was changed by someone else while you were working on it; nothing was saved. Reload the page to see the current entry' using errcode = 'M1K03';
  end if;
  perform private.set_write_ctx(true);
  update private.order_amount_paid_now set status = 'voided', version = k.version + 1, voided_by = (select auth.uid()), voided_at = now() where id = k.id returning * into k;
  perform private.audit('order.paid_now_voided', 'order', k.order_id::text, jsonb_build_object('entry_id', k.id, 'reason', left(reason, 500)));
  perform private.set_write_ctx(false);
  return k.version;
end;
$$;

create or replace function admin.order_paid_now(p_order_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.require_permission('finance.read');
  return jsonb_build_object(
    'total_minor', coalesce((select sum(k.amount_minor) from private.order_amount_paid_now k where k.order_id = p_order_id and k.status = 'active'), 0),
    'can_edit', private.has_permission('finance.manage'),
    'entries', coalesce((select jsonb_agg(jsonb_build_object('id', k.id, 'description', k.description, 'amount_minor', k.amount_minor, 'status', k.status, 'version', k.version,
                 'created_at', k.created_at, 'by', sm.display_name, 'voided_at', k.voided_at, 'voided_by', vm.display_name) order by k.created_at, k.id)
               from private.order_amount_paid_now k left join private.staff_members sm on sm.user_id = k.created_by left join private.staff_members vm on vm.user_id = k.voided_by
               where k.order_id = p_order_id), '[]'::jsonb));
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- The deletion registry (records.delete) learns the three new tables, so a preview counts them and an order's deletion removes them first (unique steps; each of these tables is a leaf, so any step before its parent's will do).
-- ---------------------------------------------------------------------------------------------------------------------------------
do $reg$
declare
  def text;
begin
  def := pg_get_functiondef('private.record_registry()'::regprocedure);
  if position($r$    (57, 'private.order_cashback',$r$ in def) = 0 then
    raise exception 'record_registry anchor missing';
  end if;
  if position($r$'private.order_amount_paid_now'$r$ in def) = 0 then
    def := replace(def, $r$    (57, 'private.order_cashback',$r$,
      $r$    (38, 'private.order_package_labels',          'Package contents labels', 'package_id in (select id from public.order_packages where order_id = any($2))'),
    (39, 'private.order_package_archive',         'Archived packages', 'order_id = any($2)'),
    (37, 'private.order_amount_paid_now',         'Amount paid now entries', 'order_id = any($2)'),
    (57, 'private.order_cashback',$r$);
    execute def;
  end if;
end
$reg$;

do $grants$
declare
  f text;
begin
  foreach f in array array[
    'admin.preview_deposit_after_discount(bigint, bigint)', 'admin.order_package_labels(uuid)', 'admin.set_package_contents(uuid, text)', 'admin.delete_order_package(uuid)',
    'admin.add_order_paid_now(uuid, uuid, text, bigint)', 'admin.void_order_paid_now(uuid, integer, text)', 'admin.order_paid_now(uuid)'] loop
    execute format('revoke all on function %s from public, anon, service_role', f);
    execute format('grant execute on function %s to authenticated, m1_staff_gateway', f);
  end loop;
end
$grants$;
