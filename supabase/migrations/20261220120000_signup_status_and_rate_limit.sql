-- PLAT-0022-B: the sign-up form must know, reliably and without a public lookup, whether an e-mail address already has a CONFIRMED authentication account (the auth service deliberately hides it
-- in its own answers), and the attempt is rate limited BEFORE it is answered. Additive. One function, callable only through the server's secret connection (private.via_gateway()); it answers one
-- word for one address typed into the form: 'new', 'unconfirmed' or 'confirmed'. It reads only the auth service's own user record: a customer business record that staff made by hand (or a staff
-- or owner account, which looks the same as any other) is never consulted or revealed. Only a hash of the address is kept, for the limits.
create table if not exists private.signup_attempts (
  id bigint generated always as identity primary key,
  ip_hash text,
  email_hash bytea not null,
  at timestamptz not null default now()
);
create index if not exists signup_attempts_ip_idx on private.signup_attempts (ip_hash, at desc) where ip_hash is not null;
create index if not exists signup_attempts_email_idx on private.signup_attempts (email_hash, at desc);
alter table private.signup_attempts enable row level security;
revoke all on table private.signup_attempts from public, anon, authenticated, service_role;

create or replace function admin.auth_signup_status(p_email text, p_ip_hash text default null)
returns text language plpgsql volatile security definer set search_path = '' as $$
declare
  norm text := lower(btrim(coalesce(p_email, '')));
  eh bytea;
  found_confirmed boolean;
begin
  if not private.via_gateway() then
    raise exception 'permission denied' using errcode = '42501';
  end if;
  if char_length(norm) > 254 or norm !~ '^[^@[:space:]]+@[^@[:space:]]+$' then
    raise exception 'enter a valid email address' using errcode = '22023';
  end if;
  eh := extensions.digest(convert_to(norm, 'UTF8'), 'sha256');
  -- limits first: 15 attempts per network address and 6 per address in 10 minutes (the answer is only given inside them)
  if (p_ip_hash is not null and (select count(*) from private.signup_attempts where ip_hash = p_ip_hash and at > now() - interval '10 minutes') >= 15)
     or (select count(*) from private.signup_attempts where email_hash = eh and at > now() - interval '10 minutes') >= 6 then
    raise exception 'too many sign-up attempts: try again in a few minutes' using errcode = '54000';
  end if;
  insert into private.signup_attempts (ip_hash, email_hash) values (p_ip_hash, eh);
  select (u.email_confirmed_at is not null) into found_confirmed from auth.users u where lower(u.email) = norm order by (u.email_confirmed_at is not null) desc limit 1;
  if found_confirmed is null then
    return 'new';
  end if;
  return case when found_confirmed then 'confirmed' else 'unconfirmed' end;
end;
$$;
revoke all on function admin.auth_signup_status(text, text) from public, anon, authenticated, service_role;
grant execute on function admin.auth_signup_status(text, text) to m1_staff_gateway;
