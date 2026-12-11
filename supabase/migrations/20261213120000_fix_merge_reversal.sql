-- PLAT-0017 fix: reversing a merge (a) never restores a claim-based link and removes any claim-based link the merged account still holds to the restored profile, so a wrong claim
-- stops exposing the moved orders to the account at once; (b) touches nothing of the customer's own profile or self-signup link (it never did: it only returns the moved rows);
-- and the profile overview says in which direction a merge is possible (the profile the customer created is always the destination).
-- The two earlier definitions are kept in private.customer_merge_function_backups (signature prefix 'fix1:') for supabase/release/merge_reversal_fix_rollback.sql.
insert into private.customer_merge_function_backups (signature, def)
select 'fix1:' || sig, pg_get_functiondef(sig::regprocedure)
from (values ('admin.reverse_customer_merge(uuid)'), ('admin.customer_merge_overview(uuid)')) v (sig)
on conflict (signature) do nothing;

create or replace function admin.reverse_customer_merge(p_merge_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  m private.customer_merges%rowtype;
  blockers jsonb;
  out_id uuid := gen_random_uuid();
  in_id uuid := gen_random_uuid();
  restored integer;
  revoked integer := 0;
begin
  perform private.require_permission('customers.unlink');
  select * into m from private.customer_merges where id = p_merge_id for update;
  if not found then
    raise exception 'merge not found' using errcode = 'P0002';
  end if;
  perform 1 from public.customers where id in (m.primary_customer_id, m.source_customer_id) order by id for update;
  blockers := private.merge_reversal_blockers(p_merge_id);
  if jsonb_array_length(blockers) > 0 then
    raise exception 'this merge cannot be reversed safely: %', blockers ->> 0 using errcode = '55000';
  end if;
  perform private.set_write_ctx(true);
  perform set_config('m1.customer_merge', 'on', true);
  -- Only the archive mark of the staff-created profile is cleared. The customer's own profile (name, phone, email, address, reference, language) and its self-signup link are never written.
  update public.customers set merged_into = null, merged_at = null where id = m.source_customer_id;
  update public.orders set customer_id = m.source_customer_id
   where id in (select row_key::uuid from private.customer_merge_moves where merge_id = p_merge_id and table_name = 'orders') and customer_id = m.primary_customer_id;
  get diagnostics restored = row_count;
  update public.order_refunds set customer_id = m.source_customer_id
   where id in (select row_key::uuid from private.customer_merge_moves where merge_id = p_merge_id and table_name = 'order_refunds') and customer_id = m.primary_customer_id;
  update public.quotations set customer_id = m.source_customer_id
   where id in (select row_key::uuid from private.customer_merge_moves where merge_id = p_merge_id and table_name = 'quotations') and customer_id = m.primary_customer_id;
  if m.points_moved > 0 then
    insert into public.loyalty_ledger (id, customer_id, entry_type, points, description) values (out_id, m.primary_customer_id, 'adjustment', -m.points_moved, 'Points returned to the restored customer profile');
    insert into public.loyalty_ledger (id, customer_id, entry_type, points, description) values (in_id, m.source_customer_id, 'adjustment', m.points_moved, 'Points returned from the merged profile');
    insert into private.loyalty_entry_reasons (entry_id, reason, recorded_by) values (out_id, 'Customer merge reversed', (select auth.uid())), (in_id, 'Customer merge reversed', (select auth.uid()));
  end if;
  -- The claim link that a merge dropped is NOT restored, and a claim-based link the account holds to the restored profile is removed: the account must not keep seeing the returned orders.
  -- Only that one claim link goes; the account's other links (its self-signup profile above all) are untouched.
  delete from public.customer_accounts where user_id = m.account_user_id and customer_id = m.source_customer_id and linked_via = 'claim_code';
  get diagnostics revoked = row_count;
  update private.customer_merges set status = 'reversed', reversed_at = now(), reversed_by = (select auth.uid()) where id = p_merge_id;
  perform private.audit('customer.merge_reversed', 'customer', m.primary_customer_id::text,
    jsonb_build_object('merge_id', p_merge_id, 'source', m.source_customer_id, 'orders', restored, 'points', m.points_moved, 'claim_links_removed', revoked));
  perform set_config('m1.customer_merge', '', true);
  perform private.set_write_ctx(false);
  return jsonb_build_object('merge_id', p_merge_id, 'orders_restored', restored, 'points_returned', m.points_moved, 'claim_links_removed', revoked);
end;
$$;

-- Same overview, plus 'merge_here' on each duplicate: true only when the profile being viewed is the one the customer created (the only possible destination).
create or replace function admin.customer_merge_overview(p_customer_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  dup jsonb;
  mer jsonb;
begin
  perform private.require_permission('customers.manage');
  select coalesce(jsonb_agg(jsonb_build_object(
      'customer_id', c.id, 'full_name', c.full_name, 'customer_code', c.customer_code, 'phone', c.phone, 'linked_via', ca2.linked_via,
      'merge_here', (ca1.linked_via = 'self_signup' and ca2.linked_via <> 'self_signup'),
      'orders', (select count(*) from public.orders o where o.customer_id = c.id),
      'refunds', (select count(*) from public.order_refunds r where r.customer_id = c.id),
      'points', private.loyalty_balance(c.id),
      'blockers', case when private.loyalty_balance(c.id) < 0 then jsonb_build_array('negative points balance') else '[]'::jsonb end
        || case when exists (select 1 from public.customer_accounts x where x.customer_id = c.id and x.user_id <> ca1.user_id) then jsonb_build_array('also linked to another website account') else '[]'::jsonb end
        || case when ca1.linked_via <> 'self_signup' then jsonb_build_array('this profile is not the one the customer created') else '[]'::jsonb end
    ) order by c.created_at), '[]'::jsonb) into dup
  from public.customer_accounts ca1
  join public.customer_accounts ca2 on ca2.user_id = ca1.user_id and ca2.customer_id <> ca1.customer_id
  join public.customers c on c.id = ca2.customer_id and c.merged_into is null
  where ca1.customer_id = p_customer_id;
  select coalesce(jsonb_agg(jsonb_build_object(
      'merge_id', m.id, 'merged_at', m.merged_at, 'status', m.status, 'via', m.via, 'reversed_at', m.reversed_at,
      'source', jsonb_build_object('customer_id', s.id, 'full_name', s.full_name, 'customer_code', s.customer_code, 'phone', s.phone),
      'orders', (select count(*) from private.customer_merge_moves mv where mv.merge_id = m.id and mv.table_name = 'orders'),
      'refunds', (select count(*) from private.customer_merge_moves mv where mv.merge_id = m.id and mv.table_name = 'order_refunds'),
      'points', m.points_moved,
      'blockers', case when m.status = 'active' then private.merge_reversal_blockers(m.id) else '[]'::jsonb end
    ) order by m.merged_at desc), '[]'::jsonb) into mer
  from private.customer_merges m join public.customers s on s.id = m.source_customer_id
  where m.primary_customer_id = p_customer_id;
  return jsonb_build_object('duplicates', dup, 'merges', mer);
end;
$$;

do $grants$
declare
  f text;
begin
  foreach f in array array['admin.customer_merge_overview(uuid)', 'admin.reverse_customer_merge(uuid)'] loop
    execute format('revoke all on function %s from public, anon, service_role', f);
    execute format('grant execute on function %s to authenticated, m1_staff_gateway', f);
  end loop;
end
$grants$;
