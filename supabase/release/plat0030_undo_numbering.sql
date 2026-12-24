-- PLAT-0030 ROLLBACK of the one-time resequencing (an OPERATOR script, ONE transaction, after a fresh verified backup). It holds NO mapping: it reads the from/to pairs the resequencing wrote to the audit log.
-- Run:   begin;  <this file>  commit;
-- Changes customer codes only, so orders, money, receipts, claims and customers added AFTER the resequencing are all kept as they are (their numbers are higher than any old one, so they never collide).
-- Counters are never lowered. All or nothing: it REFUSES when a resequenced customer now has some other number. A customer deleted since is skipped. A second run does nothing.
-- It does NOT move a transferred order back (use "Reverse merge" on the customer's page first) and does not restore the claim functions (plat0030_rollback.sql).
do $undo$
declare
  r record;
  ids uuid[];
begin
  lock table public.customers in share row exclusive mode;
  if exists (select 1 from (select distinct on (a.entity_id) a.entity_id, a.details ->> 'from' as old_code, a.details ->> 'to' as new_code
                              from private.audit_log a where a.action = 'customer.reference_resequenced' order by a.entity_id, a.id desc) x
               join public.customers c on c.id::text = x.entity_id where c.customer_code not in (x.old_code, x.new_code)) then
    raise exception 'a resequenced customer has another number now: stop and check before undoing' using errcode = '55000';
  end if;
  select array_agg(c.id) into ids
    from (select distinct on (a.entity_id) a.entity_id, a.details ->> 'to' as new_code
            from private.audit_log a where a.action = 'customer.reference_resequenced' order by a.entity_id, a.id desc) x
    join public.customers c on c.id::text = x.entity_id and c.customer_code = x.new_code;
  if ids is null then
    raise notice 'there is nothing to undo';
    return;
  end if;
  perform set_config('m1.assign_reference', 'on', true);
  perform private.set_write_ctx(true);
  insert into private.customer_code_history (code, customer_id, reason) select c.customer_code, c.id, 'resequenced' from public.customers c where c.id = any (ids);
  -- two steps, because numbers move between records and each must stay unique at every moment
  update public.customers set customer_code = 'RESEQ-' || id::text where id = any (ids);
  for r in select distinct on (a.entity_id) a.entity_id, a.details ->> 'from' as old_code, a.details ->> 'to' as new_code
             from private.audit_log a where a.action = 'customer.reference_resequenced' and a.entity_id = any (ids::text[]) order by a.entity_id, a.id desc loop
    perform private.set_write_ctx(true);
    update public.customers set customer_code = r.old_code where id = r.entity_id::uuid;
    perform private.audit('customer.reference_resequence_undone', 'customer', r.entity_id, jsonb_build_object('from', r.new_code, 'to', r.old_code));
  end loop;
  perform private.set_write_ctx(false);
  perform set_config('m1.assign_reference', '', true);
end
$undo$;
