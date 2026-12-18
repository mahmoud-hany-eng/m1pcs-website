-- PLAT-0024 rollback of 20261222120000_profile_creation_serialized.sql (an OPERATOR script; run in ONE transaction). Puts back the original create_my_customer_profile (no lock). No data changes.
-- Switch the application back to the PLAT-0023 build first only if you also want the separate profile screen back.
create or replace function public.create_my_customer_profile(p_full_name text, p_phone text default null, p_email text default null, p_preferred_language text default 'en')
returns uuid language plpgsql volatile security definer set search_path = '' as $$
declare
  uid uuid := (select auth.uid());
  new_id uuid;
begin
  perform private.require_customer_session();
  if uid is null then
    raise exception 'sign in first' using errcode = '28000';
  end if;
  if exists (select 1 from public.customer_accounts where user_id = uid) then
    raise exception 'this account already has a customer profile' using errcode = '23505';
  end if;
  insert into public.customers (full_name, phone, email, preferred_language, source)
  values (p_full_name, p_phone, p_email, coalesce(p_preferred_language, 'en'), 'website')
  returning id into new_id;
  insert into public.customer_accounts (user_id, customer_id, linked_via) values (uid, new_id, 'self_signup');
  perform private.audit('customer.self_signup', 'customer', new_id::text, '{}'::jsonb);
  return new_id;
end;
$$;
revoke all on function public.create_my_customer_profile(text, text, text, text) from public, anon;
grant execute on function public.create_my_customer_profile(text, text, text, text) to authenticated;
