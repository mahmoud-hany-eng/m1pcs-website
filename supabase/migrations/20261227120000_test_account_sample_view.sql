-- PLAT-0032: a test login uses the ordinary customer screens. Its data is made by the website for that login only; the database keeps just a switch (sample data loaded) and the profile text
-- the test login may edit, both in private.test_accounts. No customer, order, payment, receipt, loyalty or counter row is written. Additive.
-- Rollback: redeploy the previous website; the two columns and the functions can stay.
alter table private.test_accounts add column if not exists sample_loaded_at timestamptz;
alter table private.test_accounts add column if not exists profile jsonb not null default '{}'::jsonb check (jsonb_typeof(profile) = 'object');

create or replace function admin.test_account_load_sample(p_user_id uuid)
returns text
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  c text;
begin
  perform private.require_permission('testing.manage');
  update private.test_accounts set sample_loaded_at = coalesce(sample_loaded_at, now()) where user_id = p_user_id returning code into c;
  if c is null then
    raise exception 'test account not found' using errcode = 'P0002';
  end if;
  perform private.audit('test_account.sample_loaded', 'test_account', p_user_id::text, jsonb_build_object('code', c));
  return c;
end;
$$;
revoke all on function admin.test_account_load_sample(uuid) from public, anon, service_role;
grant execute on function admin.test_account_load_sample(uuid) to authenticated, m1_staff_gateway;

create or replace function admin.test_account_list()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform private.require_permission('testing.manage');
  return coalesce((
    select jsonb_agg(jsonb_build_object('user_id', t.user_id, 'code', t.code, 'email', u.email, 'verified', u.email_confirmed_at is not null, 'created_at', t.created_at, 'last_sign_in_at', u.last_sign_in_at,
      'sample_loaded_at', t.sample_loaded_at,
      'orders', coalesce((select jsonb_agg(jsonb_build_object('ref', o.ref, 'description', o.description, 'price_minor', o.price_minor, 'completed_at', o.completed_at) order by o.created_at desc)
                          from private.test_service_orders o where o.user_id = t.user_id), '[]'::jsonb)) order by t.created_at desc)
    from private.test_accounts t join auth.users u on u.id = t.user_id), '[]'::jsonb);
end;
$$;

create or replace function public.my_test_account()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object('code', t.code, 'created_at', t.created_at, 'sample_loaded_at', t.sample_loaded_at, 'profile', t.profile, 'orders', coalesce((
      select jsonb_agg(jsonb_build_object('ref', o.ref, 'description', o.description, 'price_minor', o.price_minor, 'method', o.method, 'created_at', o.created_at, 'completed_at', o.completed_at) order by o.created_at)
      from private.test_service_orders o where o.user_id = t.user_id), '[]'::jsonb))
  from private.test_accounts t where t.user_id = (select auth.uid())
$$;

-- The test login's own "My profile" edits. Only the signed-in test account's own row, only the profile fields.
create or replace function public.save_my_test_profile(p_profile jsonb)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $$
begin
  perform private.require_customer_session();
  update private.test_accounts set profile = jsonb_strip_nulls(jsonb_build_object(
      'full_name', left(p_profile ->> 'full_name', 120), 'phone', left(p_profile ->> 'phone', 24), 'preferred_language', left(p_profile ->> 'preferred_language', 2),
      'delivery_address', left(p_profile ->> 'delivery_address', 500), 'marketing_consent', (p_profile ->> 'marketing_consent')::boolean))
   where user_id = (select auth.uid());
  return found;
end;
$$;
revoke all on function public.save_my_test_profile(jsonb) from public, anon;
grant execute on function public.save_my_test_profile(jsonb) to authenticated;
