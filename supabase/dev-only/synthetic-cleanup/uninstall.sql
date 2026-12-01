-- SYNTHETIC DEV ONLY (see install.sql). Removes everything install.sql added: the functions, the marker table, the permission.
-- It deletes NO customer, order, payment, loyalty or import data, and it leaves the audit entries of earlier cleanups in place (the audit log is append-only).
-- It is outside supabase/migrations on purpose, so it is the only place a DROP of these objects is written.
drop function if exists admin.synthetic_selection_delete(uuid[], uuid[], text, text, boolean);
drop function if exists admin.synthetic_selection_preview(uuid[], uuid[]);
drop function if exists admin.synthetic_batch_delete(uuid, text, text, boolean);
drop function if exists admin.synthetic_customer_delete(uuid, text, text, boolean);
drop function if exists admin.synthetic_batch_preview(uuid);
drop function if exists admin.synthetic_customer_preview(uuid);
drop function if exists admin.synthetic_cleanup_status();
drop function if exists private.synthetic_execute(text, uuid, text, text, boolean);
drop function if exists private.synthetic_run(text, uuid, uuid[], uuid[], text, text, boolean);
drop function if exists private.synthetic_plan_selection(uuid[], uuid[]);
drop function if exists private.synthetic_plan_batch(uuid);
drop function if exists private.synthetic_plan_customer(uuid);
drop function if exists private.synthetic_looks_synthetic(text, text, text[]);
drop function if exists private.synthetic_mask_phone(text);
drop function if exists private.synthetic_mask_email(text);
drop function if exists private.synthetic_uuids(jsonb, text[]);
drop function if exists private.synthetic_trigger_state();
drop function if exists private.synthetic_orphan_counts();
drop function if exists private.synthetic_refund_summary(uuid[]);
drop function if exists private.synthetic_remainder_digest(uuid[], uuid[], uuid[], uuid, uuid[]);
drop function if exists private.synthetic_unrelated_digest(uuid[], uuid[], uuid[]);
drop function if exists private.synthetic_financials(uuid[], uuid[]);
drop function if exists private.synthetic_scope(uuid[], uuid[], uuid[], uuid, uuid[]);
drop function if exists private.synthetic_coverage_gaps();
drop function if exists private.synthetic_allowed_guards();
drop function if exists private.synthetic_registry();
drop function if exists private.synthetic_cleanup_guard();
delete from private.role_permissions where permission_code = 'synthetic.cleanup';
delete from private.permissions where code = 'synthetic.cleanup';
drop table if exists private.synthetic_environment;
