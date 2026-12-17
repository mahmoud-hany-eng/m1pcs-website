-- PLAT-0023: explicit customer vs website-account deletion, unlinked website accounts, the existence check after an uncertain deletion, and the two-device signup handoff.
-- ADDITIVE: no record, history row or existing column is changed. Existing functions keep their exact behaviour unless a new, transaction-local setting asks otherwise.
--   * private.record_plan_pick / private.record_plan_checked  re-created with one extra input: the transaction-local setting m1.delete_account_mode.
--       unset (every existing caller)  exactly as before: a customer with a linked website account is blocked
--       'record_only'                  the customer is deleted, the website login is KEPT (only its link to the customer goes)
--       'with_account'                 the customer and the website login are deleted, but only a login that is used by nothing else (never staff, never the login in use, never one linked to a profile that stays)
--   * admin.records_delete_preview_choice / admin.records_delete_choice  the same preview and the same one-transaction deletion with the choice; the result says what was done to the login and the
--       deletion is verified against auth.users inside the same transaction (the login is gone, or everything rolls back).
--   * admin.records_exist             read only: how many of the named records still exist (to reconcile an answer that never arrived).
--   * admin.list_unlinked_accounts / admin.unlinked_account_preview / admin.unlinked_account_delete  owner only (records.delete + the authenticator): website logins that no customer record uses.
--   * the signup handoff (gateway only): the computer that started a signup keeps a private key in its own HttpOnly cookie; the phone that confirms seals its session to the matching public key and
--       releases it only after the person types the code the computer shows. Single use, 10 minutes, five wrong codes end it.
create or replace function private.record_plan_pick(p_customers uuid[], p_orders uuid[])
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  account_mode text := coalesce(nullif(current_setting('m1.delete_account_mode', true), ''), 'legacy');
  c_max constant integer := 500;
  v_sel_customers uuid[];
  v_sel_orders uuid[];
  v_cust uuid[];
  v_orders uuid[];
  v_kept uuid[];
  v_affected uuid[];
  v_ledger uuid[];
  v_refunds uuid[];
  v_groups uuid[];
  v_users uuid[] := '{}';
  blockers jsonb := '[]'::jsonb;
  warnings jsonb := '[]'::jsonb;
  people jsonb := '[]'::jsonb;
  accounts jsonb := '[]'::jsonb;
  imports jsonb;
  c record;
  u record;
  reasons jsonb;
  looks boolean;
  any_unlooking boolean := false;
  scope jsonb;
  fin jsonb;
  needs_ack boolean;
  phrase text;
  subject text;
  fp text;
  ids jsonb;
  audit_ids text[];
  removed_points bigint;
  balance bigint;
  n_orders integer;
  n_cust integer;
  n_own integer;
  missing integer;
begin
  v_sel_customers := coalesce(array(select distinct x from unnest(p_customers) x where x is not null order by x), '{}'::uuid[]);
  v_sel_orders := coalesce(array(select distinct x from unnest(p_orders) x where x is not null order by x), '{}'::uuid[]);
  if cardinality(v_sel_customers) + cardinality(v_sel_orders) = 0 then
    raise exception 'nothing is selected' using errcode = '22023';
  end if;
  if cardinality(v_sel_customers) > c_max or cardinality(v_sel_orders) > c_max then
    raise exception 'too many records are selected at once (at most % customers and % orders). Narrow the selection and try again. Nothing was deleted.', c_max, c_max using errcode = '22023';
  end if;

  v_cust := array(select cu.id from public.customers cu where cu.id = any(v_sel_customers) order by cu.id);
  missing := (cardinality(v_sel_customers) - cardinality(v_cust)) + (cardinality(v_sel_orders) - (select count(*) from public.orders o where o.id = any(v_sel_orders))::integer);
  if missing > 0 then
    raise exception '% of the selected records no longer exist (someone may already have deleted them). Reload the page and select again. Nothing was deleted.', missing using errcode = 'P0002';
  end if;

  -- the orders that go: the ones ticked, and every order of a customer that goes
  v_orders := array(select o.id from public.orders o where o.id = any(v_sel_orders) or o.customer_id = any(v_cust) order by o.id);
  -- the profiles that STAY although one of their orders goes
  v_kept := array(select distinct o.customer_id from public.orders o where o.id = any(v_orders) and o.customer_id <> all(v_cust) order by o.customer_id);
  v_affected := array(select x from (select unnest(v_cust) as x union select unnest(v_kept)) s order by x);

  -- loyalty entries that go: ALL entries of a customer that goes; of a profile that stays, only the entries recorded against a deleted order (and the entries that reverse them)
  v_ledger := array(
    with recursive l(id) as (
      select e.id from public.loyalty_ledger e
       where e.customer_id = any(v_cust) or (e.order_id = any(v_orders) and e.customer_id = any(v_kept))
      union
      select r.id from public.loyalty_ledger r join l on r.reverses_entry_id = l.id where r.customer_id = any(v_affected))
    select id from l order by id);

  -- the refunds that go: those of every order that goes (an unallocated historical refund belongs to no order and no customer, so a selection never touches it)
  v_refunds := array(select rf.id from public.order_refunds rf where rf.order_id = any(v_orders) or rf.customer_id = any(v_cust) order by rf.id);

  -- the import customer groups that go with the customers that go (and the groups merged into them)
  v_groups := array(
    select g.id from private.historical_import_groups g
     where g.customer_id = any(v_cust) or g.existing_customer_id = any(v_cust)
        or g.merged_into in (select g2.id from private.historical_import_groups g2 where g2.customer_id = any(v_cust) or g2.existing_customer_id = any(v_cust))
     order by g.id);

  -- the sign-in accounts of the customers that go: deleted only when nothing else uses them (never a staff account, never the account in use, never one linked to a profile that stays)
  for u in
    select ca.user_id,
           (array_agg(au.email))[1] as email,
           array_agg(distinct cu.customer_code order by cu.customer_code) as codes,
           exists (select 1 from private.staff_members s where s.user_id = ca.user_id) as is_staff,
           (select count(*) from public.customer_accounts x where x.user_id = ca.user_id and x.customer_id <> all(v_cust)) as other_links,
           ca.user_id = (select auth.uid()) as is_self
    from public.customer_accounts ca
    join public.customers cu on cu.id = ca.customer_id
    left join auth.users au on au.id = ca.user_id
    where ca.customer_id = any(v_cust)
    group by ca.user_id
    order by ca.user_id
  loop
    if account_mode = 'record_only' then
      -- the owner chose to keep the website login: only its link to the deleted customer is removed (the link rows go with the customer, step 92)
      accounts := accounts || jsonb_build_array(jsonb_build_object('user_id', u.user_id, 'email_masked', private.record_mask_email(u.email), 'customer_code', array_to_string(u.codes, ', '),
        'action', 'keep', 'why', 'You chose to keep the website login. It stays registered and can still sign in; only its link to the deleted customer is removed.'));
    elsif not u.is_staff and u.other_links = 0 and not u.is_self then
      v_users := v_users || u.user_id;
      accounts := accounts || jsonb_build_array(jsonb_build_object('user_id', u.user_id, 'email_masked', private.record_mask_email(u.email), 'customer_code', array_to_string(u.codes, ', '),
        'action', 'delete', 'why', 'Sign-in account used only by the customer(s) being deleted: it is deleted with its sessions and sign-in identities.'));
    else
      accounts := accounts || jsonb_build_array(jsonb_build_object('user_id', u.user_id, 'email_masked', private.record_mask_email(u.email), 'customer_code', array_to_string(u.codes, ', '),
        'action', 'keep',
        'why', case when u.is_staff then 'Staff account: it is NEVER deleted. Only its link to the customer is removed.'
                    when u.is_self then 'This is the account you are signed in with: it is never deleted. Only its link to the customer is removed.'
                    else 'This account is also linked to ' || u.other_links || ' other customer profile(s) that stay: it is kept. Only its link to the deleted customer is removed.' end));
    end if;
  end loop;

  -- the customers that go
  for c in select cu.* from public.customers cu where cu.id = any(v_cust) order by cu.created_at, cu.id loop
    reasons := '[]'::jsonb;
    n_own := (select count(*) from public.orders o where o.customer_id = c.id)::integer;
    if n_own > 0 then
      reasons := reasons || to_jsonb(n_own || ' order(s) of this customer are deleted with it.');
    end if;
    if exists (select 1 from private.historical_customers h where h.customer_id = c.id)
       or exists (select 1 from public.orders o where o.customer_id = c.id and o.origin = 'historical_import')
       or exists (select 1 from private.historical_import_groups g where g.customer_id = c.id or g.existing_customer_id = c.id) then
      reasons := reasons || to_jsonb('Part of a historical import: only this customer''s rows, orders and points leave the import. The rest of the import stays.'::text);
    end if;
    looks := private.record_looks_synthetic(c.phone, c.email,
      array(select au.email from public.customer_accounts ca join auth.users au on au.id = ca.user_id where ca.customer_id = c.id));
    if not looks then any_unlooking := true; end if;
    people := people || jsonb_build_array(jsonb_build_object('id', c.id, 'code', c.customer_code, 'name', c.full_name, 'action', 'delete', 'looks_synthetic', looks, 'reasons', reasons,
      'orders', n_own, 'balance_points', coalesce((select sum(l.points) from public.loyalty_ledger l where l.customer_id = c.id), 0)));
  end loop;

  -- the profiles that stay: what changes for them (points) and what to know before confirming
  for c in select cu.* from public.customers cu where cu.id = any(v_kept) order by cu.created_at, cu.id loop
    n_own := (select count(*) from public.orders o where o.customer_id = c.id and o.id = any(v_orders))::integer;
    removed_points := coalesce((select sum(l.points) from public.loyalty_ledger l where l.customer_id = c.id and l.id = any(v_ledger)), 0);
    balance := coalesce((select sum(l.points) from public.loyalty_ledger l where l.customer_id = c.id), 0);
    reasons := jsonb_build_array('The profile stays: only ' || n_own || ' order(s) are removed from it. Its other orders, payments and details are not touched.');
    if balance - removed_points < 0 then
      blockers := blockers || jsonb_build_array(jsonb_build_object('code', 'kept_balance_negative', 'rows', 1,
        'message', 'Removing the loyalty entries of the selected order(s) would leave ' || c.customer_code || ' with a negative points balance (' || (balance - removed_points) || '). Nothing can be deleted.'));
    end if;
    if exists (select 1 from public.customer_accounts ca where ca.customer_id = c.id) then
      warnings := warnings || jsonb_build_array(jsonb_build_object('code', 'kept_profile_has_account', 'rows', 1,
        'message', c.customer_code || ' is linked to a sign-in account: the selected order(s) will no longer appear in that customer''s account.'));
    end if;
    if removed_points > 0 and exists (select 1 from public.loyalty_ledger l where l.customer_id = c.id and l.points < 0 and l.id <> all(v_ledger)) then
      warnings := warnings || jsonb_build_array(jsonb_build_object('code', 'points_spent_elsewhere', 'rows', 1,
        'message', c.customer_code || ' has spent or lost points on other records. The balance stays at or above zero after this deletion, but part of the removed points may already have been used.'));
    end if;
    looks := private.record_looks_synthetic(c.phone, c.email,
      array(select au.email from public.customer_accounts ca join auth.users au on au.id = ca.user_id where ca.customer_id = c.id));
    if not looks then any_unlooking := true; end if;
    people := people || jsonb_build_array(jsonb_build_object('id', c.id, 'code', c.customer_code, 'name', c.full_name, 'action', 'keep', 'looks_synthetic', looks, 'reasons', reasons,
      'orders', n_own, 'balance_points', balance, 'award_points', removed_points));
  end loop;

  scope := private.record_scope(v_cust, v_orders, v_users, null, v_ledger || v_refunds);
  blockers := blockers || (scope -> 'blockers');
  fin := private.record_financials(v_orders, v_ledger || v_refunds);
  needs_ack := any_unlooking;

  n_orders := cardinality(v_orders);
  n_cust := cardinality(v_cust);
  subject := case
    when cardinality(v_sel_customers) = 1 and cardinality(v_sel_orders) = 0 then 'CUSTOMER ' || (select cu.customer_code from public.customers cu where cu.id = v_cust[1])
    when cardinality(v_sel_customers) = 0 and cardinality(v_sel_orders) = 1 then 'ORDER ' || (select o.order_ref from public.orders o where o.id = v_orders[1])
    when n_cust = 0 then n_orders || case when n_orders = 1 then ' ORDER' else ' ORDERS' end
    when n_orders = 0 then n_cust || case when n_cust = 1 then ' CUSTOMER' else ' CUSTOMERS' end
    else n_orders || case when n_orders = 1 then ' ORDER ' else ' ORDERS ' end || n_cust || case when n_cust = 1 then ' CUSTOMER' else ' CUSTOMERS' end end;
  phrase := 'DELETE ' || case when needs_ack then 'NON-SYNTHETIC ' else '' end || subject;

  -- what each historical import loses (and keeps): a removal never needs the whole import to go
  imports := coalesce((
    select jsonb_agg(jsonb_build_object(
             'batch_id', b.id, 'label', b.source_label, 'status', b.status,
             'orders_removed', (select count(*) from private.historical_orders h where h.batch_id = b.id and h.order_id = any(v_orders)),
             'orders_remaining', (select count(*) from private.historical_orders h where h.batch_id = b.id and h.order_id <> all(v_orders)),
             'customers_removed', (select count(*) from private.historical_customers hc where hc.batch_id = b.id and hc.customer_id = any(v_cust)),
             'customers_remaining', (select count(*) from private.historical_customers hc where hc.batch_id = b.id and hc.customer_id <> all(v_cust)),
             'rows_removed', (select count(*) from private.historical_import_rows r where r.batch_id = b.id and (r.order_id = any(v_orders) or r.group_id = any(v_groups) or r.refund_id = any(v_refunds))),
             'rows_remaining', (select count(*) from private.historical_import_rows r where r.batch_id = b.id and not (coalesce(r.order_id = any(v_orders), false) or coalesce(r.group_id = any(v_groups), false) or coalesce(r.refund_id = any(v_refunds), false))),
             'refunds_removed', (select count(*) from private.refund_import_provenance p where p.batch_id = b.id and p.refund_id = any(v_refunds)),
             'refunds_remaining', (select count(*) from private.refund_import_provenance p where p.batch_id = b.id and p.refund_id <> all(v_refunds)),
             'groups_removed', (select count(*) from private.historical_import_groups g where g.batch_id = b.id and g.id = any(v_groups))) order by b.created_at, b.id)
    from private.historical_import_batches b
    where b.id in (
      select h.batch_id from private.historical_orders h where h.order_id = any(v_orders)
      union select hc.batch_id from private.historical_customers hc where hc.customer_id = any(v_cust)
      union select r.batch_id from private.historical_import_rows r where r.order_id = any(v_orders) or r.group_id = any(v_groups) or r.refund_id = any(v_refunds)
      union select g.batch_id from private.historical_import_groups g where g.id = any(v_groups))), '[]'::jsonb);

  ids := jsonb_build_object('customers', to_jsonb(v_cust), 'affected', to_jsonb(v_affected), 'orders', to_jsonb(v_orders), 'users', to_jsonb(v_users),
                            'ledger', to_jsonb(v_ledger), 'awards', '[]'::jsonb, 'refunds', to_jsonb(v_refunds));
  fp := md5(jsonb_build_object('v', 1, 'kind', 'selection', 'ids', ids, 'tables', scope -> 'tables', 'needs_ack', needs_ack, 'people', people, 'accounts', accounts,
                               'imports', imports, 'warnings', warnings)::text);

  audit_ids := array(select x::text from unnest(v_affected) x) || array(select x::text from unnest(v_orders) x)
               || array(select p.id::text from public.payments p where p.order_id = any(v_orders));
  return jsonb_build_object(
    'kind', 'selection',
    'target', jsonb_build_object('customers_selected', cardinality(v_sel_customers), 'orders_selected', cardinality(v_sel_orders), 'orders_total', n_orders, 'customers_total', n_cust),
    'ids', ids,
    'customers', people,
    'customers_deleted', n_cust,
    'customers_kept', cardinality(v_kept),
    'accounts', accounts,
    'orders_total', n_orders,
    'orders', coalesce((select jsonb_agg(jsonb_build_object('order_ref', o.order_ref, 'status', o.status, 'origin', o.origin, 'customer_code', cu.customer_code, 'customer_name', cu.full_name,
                          'completed_at', o.completed_at, 'total_minor', o.total_minor, 'net_payable_minor', o.net_payable_minor, 'paid_minor', o.amount_paid_minor,
                          'items', (select count(*) from public.order_items i where i.order_id = o.id),
                          'payments', (select count(*) from public.payments p where p.order_id = o.id),
                          'with_customer', o.customer_id = any(v_cust)) order by o.created_at, o.id)
                        from (select * from public.orders where id = any(v_orders) order by created_at, id limit 100) o join public.customers cu on cu.id = o.customer_id), '[]'::jsonb),
    'imports', imports,
    'audit_imports', coalesce((select jsonb_agg(e - 'label') from jsonb_array_elements(imports) e), '[]'::jsonb),
    'financials', fin,
    'refunds', private.record_refund_summary(v_refunds),
    'loyalty', jsonb_build_object('entries', cardinality(v_ledger), 'points_net', (fin ->> 'loyalty_points_net')::bigint,
                                  'points_awarded', (fin ->> 'loyalty_points_awarded')::bigint, 'points_deducted', (fin ->> 'loyalty_points_deducted')::bigint),
    'scope', scope,
    'audit', jsonb_build_object(
      'entries_kept', (select count(*) from private.audit_log a where a.entity_id = any(audit_ids)),
      'entries_with_typed_text', (select count(*) from private.audit_log a where a.entity_id = any(audit_ids) and (a.details ? 'reason' or a.details ? 'file_name'))),
    'blockers', blockers,
    'warnings', warnings,
    'needs_ack', needs_ack,
    'confirm_phrase', phrase,
    'fingerprint', fp,
    'can_execute', jsonb_array_length(blockers) = 0);
end;
$$;
revoke all on function private.record_plan_pick(uuid[], uuid[]) from public;
create or replace function private.record_plan_checked(p_customers uuid[], p_orders uuid[])
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  base jsonb;
  extra jsonb := '[]'::jsonb;
  warns jsonb := '[]'::jsonb;
  v_orders uuid[];
  v_users uuid[];
  r record;
  all_blockers jsonb;
  test_mode boolean := private.test_deletion_enabled();
begin
  base := private.record_plan_pick(p_customers, p_orders);
  v_orders := private.record_uuids(base, '{ids,orders}');
  v_users := private.record_uuids(base, '{ids,users}');
  for r in
    select o.id, o.order_ref, o.status,
           (select count(*) from public.payments p where p.order_id = o.id) as n_pay,
           (select count(*) from private.order_costs c where c.order_id = o.id) as n_cost,
           (select count(*) from private.order_cashback k where k.order_id = o.id) as n_cashback,
           (select count(*) from public.order_refunds rf where rf.order_id = o.id) as n_refund,
           (select count(*) from public.loyalty_ledger l where l.order_id = o.id) as n_loyalty,
           (select count(*) from public.order_tracking_events e where e.order_id = o.id)
             + (select count(*) from public.order_package_events pe join public.order_packages pk on pk.id = pe.package_id where pk.order_id = o.id) as n_tracking
    from public.orders o
    where o.id = any (v_orders) and o.origin <> 'historical_import'
      and (o.status = 'delivered' or exists (select 1 from public.payments p where p.order_id = o.id))
    order by o.order_ref
  loop
    if test_mode and private.is_test_order(r.id) then
      -- A designated test order in a verified DEV test database: the financial history is deleted with the order, and the preview says exactly what that is.
      warns := warns || jsonb_build_array(jsonb_build_object('code', 'financial_history_deleted', 'order_ref', r.order_ref,
        'message', 'Order ' || r.order_ref || ' is marked as a test order with financial history (' || r.n_pay || ' payment entr' || case when r.n_pay = 1 then 'y' else 'ies' end || ', '
                   || r.n_cost || ' cost entr' || case when r.n_cost = 1 then 'y' else 'ies' end || ', ' || r.n_cashback || ' cashback, ' || r.n_refund || ' refund' || case when r.n_refund = 1 then '' else 's' end
                   || ', ' || r.n_loyalty || ' loyalty entr' || case when r.n_loyalty = 1 then 'y' else 'ies' end || ', ' || r.n_tracking || ' tracking update' || case when r.n_tracking = 1 then '' else 's' end
                   || '). It is deleted with them, and the totals and loyalty balances are recalculated. Its order number is never reused.'));
    else
      extra := extra || jsonb_build_array(jsonb_build_object('code', 'issued_financial_record', 'rows', 1,
        'message', 'Order ' || r.order_ref || case when r.n_pay > 0 then ' has recorded payments' else ' is delivered' end
                   || ', so its financial history is kept and it cannot be deleted.'
                   || case when test_mode then ' Only an order you have marked as a test order can be deleted with its financial history: mark it on its order page first, or cancel or refund it instead.'
                           else ' Cancel it or refund it instead.' end));
    end if;
  end loop;
  if coalesce(array_length(v_users, 1), 0) > 0 and coalesce(nullif(current_setting('m1.delete_account_mode', true), ''), 'legacy') = 'legacy' then
    extra := extra || jsonb_build_array(jsonb_build_object('code', 'registered_account', 'rows', array_length(v_users, 1),
      'message', 'A selected customer has a registered sign-in account. Deleting a customer who can sign in is not offered here.'));
  end if;
  all_blockers := (base -> 'blockers') || extra;
  return base || jsonb_build_object('needs_ack', false, 'confirm_phrase', replace(base ->> 'confirm_phrase', 'NON-SYNTHETIC ', ''),
                                    'blockers', all_blockers, 'can_execute', jsonb_array_length(all_blockers) = 0, 'warnings', coalesce(base -> 'warnings', '[]'::jsonb) || warns, 'test_mode', test_mode);
end;
$$;
revoke all on function private.record_plan_checked(uuid[], uuid[]) from public;
-- grants as before for the re-created plan functions (they are called only from other security definer functions)
revoke all on function private.record_plan_checked(uuid[], uuid[]) from public;

create or replace function private.record_set_mode(p_mode text)
returns void language plpgsql volatile security definer set search_path = '' as $$
begin
  if p_mode is null or p_mode not in ('record_only', 'with_account') then
    raise exception 'choose what happens to the website login' using errcode = '22023';
  end if;
  perform set_config('m1.delete_account_mode', p_mode, true);
end;
$$;
revoke all on function private.record_set_mode(text) from public;

create or replace function admin.records_delete_preview_choice(p_customer_ids uuid[], p_order_ids uuid[], p_account_mode text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.record_cleanup_guard();
  perform private.record_set_mode(p_account_mode);
  return private.record_plan_checked(p_customer_ids, p_order_ids) - 'ids' || jsonb_build_object('account_mode', p_account_mode);
end;
$$;

-- The deletion with the choice. ONE transaction: the business records and the website login go together or not at all, so there is no half-finished state to explain.
-- The login is removed from the authentication tables by the database's own cascade (identities, sessions, factors, tokens), as the original executor always did; afterwards the function reads
-- auth.users again, in the same transaction, and raises if the login is still there. Only then is the audit entry written, with what actually happened.
create or replace function admin.records_delete_choice(p_customer_ids uuid[], p_order_ids uuid[], p_fingerprint text, p_confirm text, p_account_mode text)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  plan jsonb;
  v_users uuid[];
  v_links bigint;
  result jsonb;
  outcome jsonb;
  gone boolean;
begin
  perform private.record_cleanup_guard();
  perform private.record_set_mode(p_account_mode);
  plan := private.record_plan_checked(p_customer_ids, p_order_ids);
  v_users := private.record_uuids(plan, '{ids,users}');
  v_links := (select count(*) from public.customer_accounts ca where ca.customer_id = any(private.record_uuids(plan, '{ids,customers}')));
  result := private.record_run('selection', null, p_customer_ids, p_order_ids, p_fingerprint, p_confirm, false);
  gone := cardinality(v_users) = 0 or not exists (select 1 from auth.users u where u.id = any(v_users));
  if not gone then
    raise exception 'the website login is still there after the deletion. Everything was rolled back.' using errcode = '55000';
  end if;
  outcome := jsonb_build_object('mode', p_account_mode, 'accounts_deleted', cardinality(v_users), 'links_removed', v_links,
                                'accounts_kept', (select count(*) from jsonb_array_elements(plan -> 'accounts') a where a ->> 'action' = 'keep'), 'auth_removal_confirmed', gone);
  perform private.audit('records.delete.account_outcome', 'selection', left(plan ->> 'fingerprint', 32), outcome);
  return result || jsonb_build_object('account_outcome', outcome);
end;
$$;

-- How many of the named records still exist. Read only. Used to reconcile after a deletion whose answer never reached the screen.
create or replace function admin.records_exist(p_customer_ids uuid[], p_order_ids uuid[])
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.record_cleanup_guard();
  return jsonb_build_object(
    'customers_asked', coalesce(cardinality(p_customer_ids), 0), 'customers_remaining', (select count(*) from public.customers c where c.id = any(coalesce(p_customer_ids, '{}'::uuid[]))),
    'orders_asked', coalesce(cardinality(p_order_ids), 0), 'orders_remaining', (select count(*) from public.orders o where o.id = any(coalesce(p_order_ids, '{}'::uuid[]))));
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- Website logins that no customer record uses (owner only)
-- ---------------------------------------------------------------------------------------------------------------------------------
create or replace function private.unlinked_reasons(p_user_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(x.r), '[]'::jsonb) from (
    select 'This is a staff account. It is never deleted here.' as r where exists (select 1 from private.staff_members s where s.user_id = p_user_id)
    union all select 'This is the account you are signed in with.' where p_user_id = (select auth.uid())
    union all select 'This login is linked to a customer record. Unlink it first, or delete the customer with its login.' where exists (select 1 from public.customer_accounts ca where ca.user_id = p_user_id)
    union all select 'This login no longer exists.' where not exists (select 1 from auth.users u where u.id = p_user_id)
  ) x
$$;
revoke all on function private.unlinked_reasons(uuid) from public;

create or replace function admin.list_unlinked_accounts(p_search text default null, p_limit integer default 50)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  s text := nullif(btrim(coalesce(p_search, '')), '');
begin
  perform private.record_cleanup_guard();
  return jsonb_build_object('accounts', coalesce((
    select jsonb_agg(jsonb_build_object('user_id', u.id, 'email_masked', private.record_mask_email(u.email), 'created_at', u.created_at, 'last_sign_in_at', u.last_sign_in_at,
                                        'confirmed', u.email_confirmed_at is not null) order by u.created_at desc, u.id)
    from (select * from auth.users x
           where not exists (select 1 from public.customer_accounts ca where ca.user_id = x.id)
             and not exists (select 1 from private.staff_members sm where sm.user_id = x.id)
             and (s is null or lower(x.email) = lower(s))
           order by x.created_at desc, x.id limit least(greatest(coalesce(p_limit, 50), 1), 200)) u), '[]'::jsonb),
    'search_exact', s is not null);
end;
$$;

create or replace function private.unlinked_plan(p_user_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  u auth.users%rowtype;
  reasons jsonb := private.unlinked_reasons(p_user_id);
  impact jsonb;
begin
  select * into u from auth.users where id = p_user_id;
  if not found then
    return jsonb_build_object('found', false, 'blockers', reasons, 'can_execute', false);
  end if;
  impact := jsonb_build_object(
    'sessions', (select count(*) from auth.sessions s where s.user_id = u.id),
    'identities', (select count(*) from auth.identities i where i.user_id = u.id),
    'authenticators', (select count(*) from auth.mfa_factors f where f.user_id = u.id),
    'customer_sessions', (select count(*) from private.customer_sessions c where c.user_id = u.id),
    'sign_in_attempts', (select count(*) from private.auth_attempts a where a.user_id = u.id));
  return jsonb_build_object('found', true, 'user_id', u.id, 'email_masked', private.record_mask_email(u.email), 'created_at', u.created_at, 'last_sign_in_at', u.last_sign_in_at,
    'confirmed', u.email_confirmed_at is not null, 'impact', impact, 'blockers', reasons,
    'confirm_phrase', 'DELETE WEBSITE LOGIN ' || private.record_mask_email(u.email),
    'fingerprint', md5(jsonb_build_object('v', 1, 'id', u.id, 'created', u.created_at, 'signed_in', u.last_sign_in_at, 'impact', impact, 'blockers', reasons)::text),
    'can_execute', jsonb_array_length(reasons) = 0);
end;
$$;
revoke all on function private.unlinked_plan(uuid) from public;

create or replace function admin.unlinked_account_preview(p_user_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.record_cleanup_guard();
  return private.unlinked_plan(p_user_id);
end;
$$;

create or replace function admin.unlinked_account_delete(p_user_id uuid, p_fingerprint text, p_confirm text)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  plan jsonb;
  n bigint;
begin
  perform private.record_cleanup_guard();
  if not pg_try_advisory_xact_lock(hashtextextended('m1.unlinked_account', 0)) then
    raise exception 'another account deletion is running right now. Nothing was deleted.' using errcode = '55000';
  end if;
  -- a customer link or a claim could appear at any moment: lock the login row, then decide
  perform 1 from auth.users where id = p_user_id for update;
  plan := private.unlinked_plan(p_user_id);
  if not coalesce((plan ->> 'found')::boolean, false) then
    raise exception 'this website login no longer exists. Nothing was deleted.' using errcode = 'P0002';
  end if;
  if jsonb_array_length(plan -> 'blockers') > 0 then
    raise exception 'this login can no longer be deleted here: %', (select string_agg(b, ' ') from jsonb_array_elements_text(plan -> 'blockers') b) using errcode = '55000';
  end if;
  if p_fingerprint is distinct from (plan ->> 'fingerprint') then
    raise exception 'the login has changed since the preview. Nothing was deleted; run the preview again.' using errcode = '55000';
  end if;
  if btrim(coalesce(p_confirm, '')) is distinct from (plan ->> 'confirm_phrase') then
    raise exception 'the confirmation does not match: type exactly  %', plan ->> 'confirm_phrase' using errcode = '22023';
  end if;
  -- the sign-in bookkeeping that refers to the login without a foreign key goes with it, then the login itself (identities, sessions, factors and tokens cascade)
  delete from private.totp_challenges where user_id = p_user_id;
  delete from private.login_challenges where user_id = p_user_id;
  delete from private.customer_sessions where user_id = p_user_id;
  delete from private.customer_factors where user_id = p_user_id;
  delete from private.signup_continuations where user_id = p_user_id;
  delete from private.auth_reauth where user_id = p_user_id;
  delete from private.auth_attempts where user_id = p_user_id;
  delete from private.claim_attempts where user_id = p_user_id;
  delete from auth.users where id = p_user_id;
  get diagnostics n = row_count;
  if n <> 1 or exists (select 1 from auth.users u where u.id = p_user_id) then
    raise exception 'the login could not be removed. Everything was rolled back.' using errcode = '55000';
  end if;
  perform private.audit('account.unlinked_deleted', 'website_account', p_user_id::text, jsonb_build_object('auth_removal_confirmed', true, 'impact', plan -> 'impact'));
  return jsonb_build_object('ok', true, 'auth_removal_confirmed', true, 'impact', plan -> 'impact');
end;
$$;

-- ---------------------------------------------------------------------------------------------------------------------------------
-- The signup handoff (gateway only, no person yet: the secrets are the proof)
-- ---------------------------------------------------------------------------------------------------------------------------------
alter table private.signup_continuations
  add column if not exists public_key text,
  add column if not exists code_hash bytea,
  add column if not exists approve_hash bytea,
  add column if not exists sealed text,
  add column if not exists handoff_state text,
  add column if not exists handoff_expires_at timestamptz,
  add column if not exists approve_attempts integer not null default 0;
alter table private.signup_continuations drop constraint if exists signup_continuations_handoff_state_check;
alter table private.signup_continuations add constraint signup_continuations_handoff_state_check check (handoff_state is null or handoff_state in ('confirmed', 'approved', 'used'));

-- the computer registers the public key and the hash of the code it shows (only for the continuation it holds the secret of)
create or replace function admin.auth_set_signup_handoff(p_user_id uuid, p_secret text, p_public_key text, p_code text)
returns boolean language plpgsql volatile security definer set search_path = '' as $$
begin
  if not private.via_gateway() or p_user_id is null or p_secret is null or p_public_key is null or p_code is null or p_code !~ '^[0-9]{6}$' or char_length(p_public_key) not between 40 and 64 then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  update private.signup_continuations
     set public_key = p_public_key, code_hash = extensions.digest(convert_to(p_code || ':' || p_user_id::text, 'UTF8'), 'sha256'),
         handoff_state = null, sealed = null, approve_hash = null, approve_attempts = 0, handoff_expires_at = null
   where user_id = p_user_id and consumed_at is null and expires_at > now() and secret_hash = extensions.digest(convert_to(p_secret, 'UTF8'), 'sha256');
  return found;
end;
$$;

-- the phone: which public key may this account's confirmation be sealed to? Only for a brand-new account that was just confirmed, with an open handoff and no earlier use
create or replace function admin.auth_signup_handoff_key(p_user_id uuid)
returns text language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.via_gateway() or p_user_id is null then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  return (select c.public_key from private.signup_continuations c
           where c.user_id = p_user_id and c.consumed_at is null and c.expires_at > now() and c.public_key is not null and c.handoff_state is null
             and exists (select 1 from auth.users u where u.id = p_user_id and u.email_confirmed_at is not null and u.email_confirmed_at > now() - interval '5 minutes'
                                                    and u.created_at > now() - interval '24 hours'));
end;
$$;

create or replace function admin.auth_stage_signup_handoff(p_user_id uuid, p_sealed text, p_approve_token text)
returns boolean language plpgsql volatile security definer set search_path = '' as $$
begin
  if not private.via_gateway() or p_user_id is null or p_sealed is null or p_approve_token is null or char_length(p_approve_token) < 32 or char_length(p_sealed) > 8192 then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  update private.signup_continuations
     set sealed = p_sealed, approve_hash = extensions.digest(convert_to(p_approve_token, 'UTF8'), 'sha256'), handoff_state = 'confirmed',
         handoff_expires_at = now() + interval '10 minutes', approve_attempts = 0
   where user_id = p_user_id and consumed_at is null and expires_at > now() and public_key is not null and handoff_state is null;
  if found then
    perform private.audit('customer.signup_handoff_staged', 'customer_account', p_user_id::text, '{}'::jsonb);
  end if;
  return found;
end;
$$;

-- the phone approves: the code typed must be the one the computer shows. A wrong code is counted and answered with a plain word (nothing is raised, so the count is kept); five end the handoff.
create or replace function admin.auth_approve_signup_handoff(p_approve_token text, p_code text)
returns text language plpgsql volatile security definer set search_path = '' as $$
declare
  c private.signup_continuations%rowtype;
begin
  if not private.via_gateway() or p_approve_token is null or p_code is null then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  select * into c from private.signup_continuations where approve_hash = extensions.digest(convert_to(p_approve_token, 'UTF8'), 'sha256') for update;
  if not found or c.handoff_state is distinct from 'confirmed' or c.handoff_expires_at <= now() then
    return 'expired';
  end if;
  if c.approve_attempts >= 5 then
    update private.signup_continuations set handoff_state = null, sealed = null, approve_hash = null where user_id = c.user_id;
    return 'locked';
  end if;
  if c.code_hash is distinct from extensions.digest(convert_to(btrim(p_code) || ':' || c.user_id::text, 'UTF8'), 'sha256') then
    update private.signup_continuations set approve_attempts = approve_attempts + 1 where user_id = c.user_id;
    return 'wrong';
  end if;
  update private.signup_continuations set handoff_state = 'approved' where user_id = c.user_id;
  perform private.audit('customer.signup_handoff_approved', 'customer_account', c.user_id::text, '{}'::jsonb);
  return 'approved';
end;
$$;

-- the computer asks (the secret is the proof; nothing but a word comes back)
create or replace function admin.auth_signup_handoff_status(p_secret text)
returns text language plpgsql stable security definer set search_path = '' as $$
declare
  c private.signup_continuations%rowtype;
begin
  if not private.via_gateway() or p_secret is null then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  select * into c from private.signup_continuations where secret_hash = extensions.digest(convert_to(p_secret, 'UTF8'), 'sha256');
  if not found or c.expires_at <= now() then return 'none'; end if;
  if c.consumed_at is not null or c.handoff_state = 'used' then return 'used'; end if;
  if c.handoff_state is null then return 'waiting'; end if;
  if c.handoff_expires_at <= now() then return 'expired'; end if;
  return c.handoff_state;
end;
$$;

-- the computer takes what the phone sealed, once: it must have been approved and not expired
create or replace function admin.auth_take_signup_handoff(p_secret text)
returns text language plpgsql volatile security definer set search_path = '' as $$
declare
  c private.signup_continuations%rowtype;
  out text;
begin
  if not private.via_gateway() or p_secret is null then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  select * into c from private.signup_continuations where secret_hash = extensions.digest(convert_to(p_secret, 'UTF8'), 'sha256') for update;
  if not found or c.consumed_at is not null or c.handoff_state is distinct from 'approved' or c.handoff_expires_at <= now() or c.sealed is null then
    return null;
  end if;
  out := c.sealed;
  update private.signup_continuations set sealed = null, handoff_state = 'used', approve_hash = null, public_key = null where user_id = c.user_id;
  return out;
end;
$$;

do $grants$
declare f text;
begin
  foreach f in array array['admin.records_delete_preview_choice(uuid[], uuid[], text)', 'admin.records_delete_choice(uuid[], uuid[], text, text, text)', 'admin.records_exist(uuid[], uuid[])',
                           'admin.list_unlinked_accounts(text, integer)', 'admin.unlinked_account_preview(uuid)', 'admin.unlinked_account_delete(uuid, text, text)'] loop
    execute format('revoke all on function %s from public, anon, service_role', f);
    execute format('grant execute on function %s to authenticated, m1_staff_gateway', f);
  end loop;
  foreach f in array array['admin.auth_set_signup_handoff(uuid, text, text, text)', 'admin.auth_signup_handoff_key(uuid)', 'admin.auth_stage_signup_handoff(uuid, text, text)',
                           'admin.auth_approve_signup_handoff(text, text)', 'admin.auth_signup_handoff_status(text)', 'admin.auth_take_signup_handoff(text)'] loop
    execute format('revoke all on function %s from public, anon, authenticated, service_role', f);
    execute format('grant execute on function %s to m1_staff_gateway', f);
  end loop;
end
$grants$;
