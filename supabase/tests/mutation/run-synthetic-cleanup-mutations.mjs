// Mutation check for the synthetic test-data cleanup (DEV only). Not part of CI (it runs the suites many times): run it by hand with
//   node --disable-warning=ExperimentalWarning supabase/tests/mutation/run-synthetic-cleanup-mutations.mjs [id ...]
// Each mutation breaks ONE safety rule in a COPY of the working tree (the real files are never touched), runs the suites that are supposed to notice, and requires at
// least one of them to FAIL. A mutation that survives (every suite still passes) means a rule is not really tested. A suite may be given as [file, "name pattern"] to run
// only the group that should catch the mutation (the suite's own setup still runs once). The browser file is not part of this run: it needs a rebuild of the copy.
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SQL = "supabase/dev-only/synthetic-cleanup/install.sql";
const DB = "supabase/tests/synthetic-cleanup.db.test.mjs";
const PAGES = "supabase/tests/synthetic-cleanup.pages.db.test.mjs";
const LIB = "supabase/tests/synthetic-cleanup-lib.test.mjs";
const STATIC = "supabase/tests/synthetic-cleanup.static.test.mjs";
const GATE = "src/lib/staff/synthetic-cleanup.ts";
const ACTIONS = "src/lib/staff/synthetic-actions.ts";
const GATEWAY = "src/lib/staff/gateway.ts";
const FORMS = "src/components/admin/synthetic-forms.tsx";
const SHELL = "src/components/admin/AdminShell.tsx";
const P_OVERVIEW = "src/app/admin/test-data/page.tsx";
const P_CUSTOMER = "src/app/admin/test-data/customers/[id]/page.tsx";
const P_BATCH = "src/app/admin/test-data/batches/[id]/page.tsx";
const P_CUSTOMER_DETAIL = "src/app/admin/customers/[id]/page.tsx";
const SELDB = "supabase/tests/synthetic-cleanup.selection.db.test.mjs";
const SELPAGES = "supabase/tests/synthetic-cleanup.selection.pages.db.test.mjs";
const SEL_CONTROLS = "src/lib/staff/deletion-controls.ts";
const g = (pattern) => [DB, pattern]; // one group of the database suite

/** [id, what the mutation breaks, [[file, text to find, replacement, occurrences?]...], the suites, any of which must catch it] */
const MUTATIONS = [
  // ---- the database: who may run it, and where --------------------------------------------------------------------------------------------------------------
  ["S01", "sql: the marker (this is a synthetic DEV database, and it is switched on) is not checked", [[SQL, "if not exists (select 1 from private.synthetic_environment where singleton and kind = 'synthetic_dev' and enabled) then", "if false then"]], [g("^[AB]\\. ")]],
  ["S02", "sql: the permission (owner only, second factor) is not checked", [[SQL, "  perform private.require_permission('synthetic.cleanup');\n  if not exists (select 1 from private.synthetic_environment", "  if not exists (select 1 from private.synthetic_environment"]], [g("^B\\. ")]],
  ["S03", "sql: the five staff functions are executable by anonymous callers", [[SQL, "execute format('grant execute on function %s to authenticated, m1_staff_gateway', f);", "execute format('grant execute on function %s to authenticated, m1_staff_gateway, anon', f);"]], [g("^[AB]\\. ")]],
  ["S04", "sql: installing again leaves the tool switched ON", [[SQL, "update private.synthetic_environment set enabled = false, changed_at = now() where singleton;", "select 1;"]], [g("^A\\. ")]],
  ["S05", "sql: the install attestation is not checked", [[SQL, "if current_setting('m1.install_synthetic_cleanup', true) is distinct from 'this-is-the-synthetic-dev-database' then", "if false then"]], [g("^A\\. ")]],
  ["S06", "sql: a preview is VOLATILE (it could write)", [[SQL, "create or replace function admin.synthetic_customer_preview(p_customer_id uuid)\nreturns jsonb\nlanguage plpgsql\nstable", "create or replace function admin.synthetic_customer_preview(p_customer_id uuid)\nreturns jsonb\nlanguage plpgsql"]], [g("^[AC]\\. ")]],
  // ---- the execute step: every check that must hold before anything is deleted ------------------------------------------------------------------------------
  ["S07", "sql: a stale preview is accepted (the fingerprint is not compared)", [[SQL, "if p_fingerprint is distinct from (plan ->> 'fingerprint') then", "if false then"]], [g("^F\\. ")]],
  ["S08", "sql: the typed confirmation is not compared", [[SQL, "if btrim(coalesce(p_confirm, '')) is distinct from (plan ->> 'confirm_phrase') then", "if false then"]], [g("^[DF]\\. ")]],
  ["S09", "sql: the extra acknowledgement for a record that does not look synthetic is not required", [[SQL, "if (plan ->> 'needs_ack')::boolean and coalesce(p_ack, false) is not true then", "if false then"]], [g("^D\\. ")]],
  ["S10", "sql: two cleanups may run at once (the advisory lock is not taken)", [[SQL, "if not pg_try_advisory_xact_lock(hashtextextended('m1.synthetic_cleanup', 0)) then", "if false then"]], [g("^F\\. ")]],
  ["S11", "sql: the tables are not locked against concurrent writers", [[SQL, "execute 'lock table ' || tbl_list || ' in share row exclusive mode';", "null;"]], [g("^F\\. ")]],
  ["S12", "sql: blockers found under the lock do not stop the delete", [[SQL, "if jsonb_array_length(plan -> 'blockers') > 0 then\n    raise exception 'this cleanup is blocked", "if false then\n    raise exception 'this cleanup is blocked"]], [g("^[EH]\\. ")]],
  // ---- what is selected, and what is protected --------------------------------------------------------------------------------------------------------------
  ["S13", "sql: a loyalty entry of ANOTHER customer that points at a deleted order is deleted with it", [[SQL, "'Loyalty entries', 'customer_id = any($1) or id = any($5)'),", "'Loyalty entries', 'customer_id = any($1) or id = any($5) or order_id = any($2)'),"]], [g("^[DH]\\. ")]],
  ["S14", "sql: a STAFF account linked to a test profile is deleted", [[SQL, "if not u.is_staff and u.other_links = 0 and not u.is_self then", "if u.other_links = 0 and not u.is_self then", 2]], [g("^D\\. ")]],
  // The "signed-in account" rule is a second line BEHIND the staff rule: the acting user always holds a staff row (the permission is derived from it), so removing the self rule alone changes nothing a
  // test can observe (an equivalent mutant: S15 first survived for exactly that reason). Both rules are removed here, so the owner's own account would be deleted.
  ["S15", "sql: the owner's own account, which is also a staff account, can be deleted (the staff rule AND the signed-in-account rule are both gone)", [[SQL, "if not u.is_staff and u.other_links = 0 and not u.is_self then", "if u.other_links = 0 then", 2]], [g("^D\\. ")]],
  ["S16", "sql: an account shared with ANOTHER profile is deleted", [[SQL, "if not u.is_staff and u.other_links = 0 and not u.is_self then", "if not u.is_staff and not u.is_self then", 2]], [g("^D\\. ")]],
  ["S17", "sql: a customer from a historical import can be deleted on its own", [
    [SQL, "  end if;\n\n  if exists (select 1 from private.historical_customers h where h.customer_id = c.id)", "  end if;\n\n  if false and (exists (select 1 from private.historical_customers h where h.customer_id = c.id)"],
    [SQL, "or exists (select 1 from private.historical_import_groups g where g.customer_id = c.id or g.existing_customer_id = c.id) then\n    blockers :=", "or exists (select 1 from private.historical_import_groups g where g.customer_id = c.id or g.existing_customer_id = c.id)) then\n    blockers :="],
  ], [g("^D\\. ")]],
  ["S18", "sql: imported points that were spent afterwards do not block the batch", [[SQL, "  if redeemed > 0 then", "  if false then"]], [g("^E\\. ")]],
  ["S19", "sql: a profile that stays but has a sign-in account does not block the batch", [[SQL, "      if action = 'keep' then\n        blockers := blockers || jsonb_build_array(jsonb_build_object('code', 'kept_profile_has_account'", "      if false then\n        blockers := blockers || jsonb_build_array(jsonb_build_object('code', 'kept_profile_has_account'"]], [g("^E\\. ")]],
  ["S20", "sql: a staff or shared account linked to an imported profile does not block the batch", [[SQL, "elsif u.is_staff or u.other_links > 0 then", "elsif false then"]], [g("^E\\. ")]],
  ["S21", "sql: a row outside the selection that refers to a selected row does not block (it would be orphaned)", [[SQL, "    if n > 0 then\n      blockers := blockers || jsonb_build_array(jsonb_build_object('code', 'outside_reference'", "    if false then\n      blockers := blockers || jsonb_build_array(jsonb_build_object('code', 'outside_reference'"]], [g("^[DH]\\. ")]],
  ["S22", "sql: a delete trigger nobody reviewed does not block", [[SQL, "if g.fn <> all (private.synthetic_allowed_guards()) then", "if false then"]], [g("^H\\. ")]],
  ["S23", "sql: a table that refers to a deleted table and is not in the registry does not block", [[SQL, "  for g in select * from private.synthetic_coverage_gaps() loop", "  for g in select * from private.synthetic_coverage_gaps() where false loop"]], [g("^H\\. ")]],
  ["S24", "sql: a batch that is not committed can be 'removed'", [[SQL, "  if b.status <> 'committed' then", "  if false then"]], [g("^E\\. ")]],
  ["S25", "sql: a child table is deleted AFTER its parent (a wrong order in the registry)", [[SQL, "(31, 'public.order_items',", "(99, 'public.order_items',"]], [g("^[ADE]\\. ")]],
  // ---- what is proved afterwards ----------------------------------------------------------------------------------------------------------------------------
  ["S26", "sql: the guards are not switched back on, and nobody checks", [
    [SQL, "    execute format('alter table %s %s trigger %I', trg.tbl, case trg.state when 'O' then 'enable' when 'R' then 'enable replica' else 'enable always' end, trg.name);", "    null;"],
    [SQL, "  if trig_after is distinct from trig_before then", "  if false then"],
  ], [g("^G\\. ")]],
  ["S27", "sql: the guards are not switched back on, but the check stays", [[SQL, "    execute format('alter table %s %s trigger %I', trg.tbl, case trg.state when 'O' then 'enable' when 'R' then 'enable replica' else 'enable always' end, trg.name);", "    null;"]], [g("^[DEG]\\. ")]],
  ["S28", "sql: a delete that removes other rows than the preview promised is accepted", [[SQL, "    if n is distinct from expected then", "    if false then"]], [g("^[EG]\\. ")]],
  ["S29", "sql: a change to an unrelated record is not detected", [[SQL, "  if unrelated_after is distinct from unrelated_before then", "  if false then"]], [g("^G\\. ")]],
  ["S30", "sql: a profile that stays can lose more than the imported awards without notice", [[SQL, "    if (balances_before ->> p.id)::bigint - p.awards is distinct from (balances_after ->> p.id)::bigint then", "    if false then"]], [g("^[EG]\\. ")]],
  ["S31", "sql: the reporting totals are not checked to add up", [[SQL, "    if (totals_before ->> k)::bigint - (removed ->> k)::bigint is distinct from (totals_after ->> k)::bigint then", "    if false then"]], [g("^[EG]\\. ")]],
  ["S32", "sql: the audit entry carries the customer's name", [[SQL, "coalesce(p_target::text, left(plan ->> 'fingerprint', 32)), summary || extra);", "coalesce(p_target::text, left(plan ->> 'fingerprint', 32)), summary || extra || jsonb_build_object('name', (select full_name from public.customers where id = p_target)));"]], [g("^[GJ]\\. ")]],
  // ---- the website: the gate and the form -------------------------------------------------------------------------------------------------------------------
  ["W01", "gate: the tool is available on Production", [[GATE, "  if (env.VERCEL_ENV === \"production\") return { available: false, reason: \"blocked_in_production\" };\n", ""]], [LIB, PAGES, STATIC]],
  ["W02", "gate: any non-empty value of the switch turns it on", [[GATE, "env.SYNTHETIC_CLEANUP_ENABLED !== \"true\"", "!env.SYNTHETIC_CLEANUP_ENABLED"]], [LIB, PAGES]],
  ["W03", "gate: the project the switch names is not compared with the project the website is connected to", [[GATE, "if (projectRefOf(env.NEXT_PUBLIC_SUPABASE_URL) !== named) return", "if (false) return"]], [LIB, PAGES]],
  ["W04", "gate: no project needs to be named", [[GATE, "if (!/^[a-z0-9]{8,40}$/.test(named)) return { available: false, reason: \"project_not_named\" };", ""]], [LIB, PAGES]],
  ["W05", "form rule: a blocker does not keep the button off", [[GATE, "  if (input.blocked) return false;\n", ""]], [LIB]],
  ["W06", "form rule: an empty phrase (none sent by the database) counts as typed", [[GATE, "input.phrase === \"\" || ", ""]], [LIB]],
  ["W07", "form rule: the acknowledgement is not needed", [[GATE, "  return !input.needsAck || input.acknowledged;", "  return true;"]], [LIB]],
  ["W08", "form reader: anything the browser sends as 'acknowledge' counts as yes", [[GATE, "acknowledge: formData.get(\"acknowledge\") === \"yes\"", "acknowledge: formData.get(\"acknowledge\") !== null", 2]], [LIB]],
  ["W09", "result text: every check is claimed whether or not the database reported it", [[GATE, "if (v.rows_match_preview) details.push(", "if (true) details.push("]], [LIB]],
  ["W10", "actions: the environment gate is not checked before the database is called", [[ACTIONS, "  if (!gate.available) return failed({ status: \"error\", message: GATE_MESSAGE[gate.reason] });\n", ""]], [STATIC]],
  ["W11", "actions: the permission is not checked before the database is called", [[ACTIONS, "  if (!ctx.can(SYNTHETIC_CLEANUP_PERMISSION)) return failed({ status: \"error\", message: DENIED });\n", ""]], [STATIC]],
  ["W12", "gateway: the two deletions are not write calls (no commit handling, no retry rules)", [[GATEWAY, "  \"synthetic_customer_delete\", \"synthetic_batch_delete\", \"synthetic_selection_delete\",\n", ""]], [STATIC, g("^B\\. ")]],
  ["W13", "page: the overview is drawn even when the gate is closed", [[P_OVERVIEW, "if (!isSyntheticCleanupAvailable(process.env)) notFound();", ""]], [PAGES]],
  ["W14", "page: the customer preview is drawn even when the gate is closed", [[P_CUSTOMER, "if (!isSyntheticCleanupAvailable(process.env)) notFound();", ""]], [PAGES]],
  ["W15", "page: the batch preview is drawn even when the gate is closed", [[P_BATCH, "if (!isSyntheticCleanupAvailable(process.env)) notFound();", ""]], [PAGES]],
  ["W16", "page: the batch preview does not check the permission", [[P_BATCH, " || !can(SYNTHETIC_CLEANUP_PERMISSION)", ""]], [PAGES]],
  ["W17", "page: the customer preview does not check the permission", [[P_CUSTOMER, " || !can(SYNTHETIC_CLEANUP_PERMISSION)", ""]], [PAGES]],
  ["W18", "form: the preview's fingerprint is not sent with the deletion", [[FORMS, "      <input type=\"hidden\" name=\"fingerprint\" value={fingerprint} />\n", ""]], [PAGES]],
  ["W19", "form: the button is not kept off by the rule", [[FORMS, "disabled={!ready}", "disabled={false}"]], [PAGES]],
  ["W20", "form: the phrase box stays open when the database reports a blocker", [[FORMS, "          spellCheck={false}\n          disabled={blocked}", "          spellCheck={false}"]], [PAGES]],
  ["W21", "customer page: 'Delete test customer…' is offered whenever the person holds the permission (gate ignored)", [[P_CUSTOMER_DETAIL, "const deletable = can(SYNTHETIC_CLEANUP_PERMISSION) && isSyntheticCleanupAvailable(process.env);", "const deletable = can(SYNTHETIC_CLEANUP_PERMISSION);"]], [PAGES]],
  ["W22", "navigation: 'Test data' is shown whenever the person holds the permission (gate ignored)", [[SHELL, " when: () => isSyntheticCleanupAvailable(process.env) },", " },"]], [PAGES]],
  // ---- PLAT-0010: deleting a selection (orders, customers, bulk, part of a historical import) ---------------------------------------------------------------
  ["P01", "sql: a profile that stays may be left with a NEGATIVE points balance", [[SQL, "if balance - removed_points < 0 then", "if false then"]], [SELDB]],
  ["P02", "sql: the rows that stay (other tables, the rest of an import) are not compared before and after", [[SQL, "if remainder_after is distinct from remainder_before then", "if false then"]], [SELDB]],
  // P03 and P04: the same fact is guarded by TWO layers (the comparison of every row that stays, and a check of its own), so a single layer can be removed without a test noticing:
  // the mutation removes both, and the tests must notice.
  ["P03", "sql: a profile that stays may be changed by the deletion (neither its own row nor the rows that stay are compared)", [[SQL, "if kept_rows_after is distinct from kept_rows_before then", "if false then"], [SQL, "if remainder_after is distinct from remainder_before then", "if false then"]], [SELDB]],
  ["P04", "sql: the points of a profile that stays may change by more than the removed awards (neither the balance reconciliation nor the rows that stay are compared)", [[SQL, "if (balances_before ->> p.id)::bigint - p.awards is distinct from (balances_after ->> p.id)::bigint then", "if false then"], [SQL, "if remainder_after is distinct from remainder_before then", "if false then"]], [SELDB]],
  ["P05", "sql: a selection of any size is accepted (no cap)", [[SQL, "if cardinality(v_sel_customers) > c_max or cardinality(v_sel_orders) > c_max then", "if false then"]], [SELDB]],
  ["P06", "sql: ids that no longer exist are ignored instead of refused", [[SQL, "  if missing > 0 then\n    raise exception '% of the selected records no longer exist", "  if false then\n    raise exception '% of the selected records no longer exist"]], [SELDB]],
  ["P08", "sql: a profile that keeps a sign-in account is not warned about", [[SQL, "if exists (select 1 from public.customer_accounts ca where ca.customer_id = c.id) then\n      warnings :=", "if false then\n      warnings :="]], [SELDB]],
  ["P09", "sql: points the profile spent elsewhere are not warned about", [[SQL, "if removed_points > 0 and exists (select 1 from public.loyalty_ledger l where l.customer_id = c.id and l.points < 0 and l.id <> all(v_ledger)) then", "if false then"]], [SELDB]],
  ["P10", "actions: 'everything that matches' selects more than the cap", [[ACTIONS, "if (first.total > MAX_SELECTION) return", "if (false) return"]], [SELPAGES]],
  ["P11", "actions: 'everything that matches' accepts a list that changed while it was read", [[ACTIONS, "if (ids.size !== first.total) return", "if (false) return"]], [SELPAGES]],
  ["P12", "controls: the deletion controls are drawn although the installed SQL is the old one (no selection)", [[SEL_CONTROLS, " && status.value.selection === true", ""]], [SELPAGES]],
];

const only = new Set(process.argv.slice(2));
const work = mkdtempSync(join(tmpdir(), "m1-synthetic-cleanup-mutation-"));
const copy = join(work, "tree");
for (const dir of ["src", "supabase", "ops", "docs", "public"]) cpSync(join(ROOT, dir), join(copy, dir), { recursive: true });
for (const f of ["package.json", "tsconfig.json", "next.config.ts", "tailwind.config.ts", "postcss.config.mjs", "next-env.d.ts", "eslint.config.mjs", "vercel.json", ".env.example"]) {
  try {
    cpSync(join(ROOT, f), join(copy, f));
  } catch {
    // a file this project does not have
  }
}
symlinkSync(join(ROOT, "node_modules"), join(copy, "node_modules"));

const results = [];
try {
  for (const [id, what, edits, suites] of MUTATIONS) {
    if (only.size && !only.has(id)) continue;
    const originals = new Map();
    let notApplied = null;
    for (const [file, find, replace, expected = 1] of edits) {
      const path = join(copy, file);
      const text = readFileSync(path, "utf8");
      if (!originals.has(file)) originals.set(file, text);
      const hits = text.split(find).length - 1;
      if (hits !== expected) {
        notApplied = `NOT APPLIED (${file}: the text occurs ${hits} times, expected ${expected})`;
        break;
      }
      writeFileSync(path, text.split(find).join(replace));
    }
    if (notApplied) {
      for (const [file, text] of originals) writeFileSync(join(copy, file), text);
      results.push({ id, what, verdict: notApplied });
      console.log(`${id}  ${notApplied}  ${what}`);
      continue;
    }
    if (process.env.M1_MUTATION_DRY === "1") {
      // only prove that every mutation applies to the current text (each anchor occurs exactly as often as expected)
      for (const [file, text] of originals) writeFileSync(join(copy, file), text);
      results.push({ id, what, verdict: "CAUGHT (dry run: applies cleanly)" });
      console.log(`${id}  applies  ${what}`);
      continue;
    }
    const caught = [];
    for (const entry of suites) {
      const [suite, pattern] = Array.isArray(entry) ? entry : [entry, null];
      const args = ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--disable-warning=ExperimentalWarning", "--test", ...(pattern ? [`--test-name-pattern=${pattern}`] : []), suite];
      const r = spawnSync(process.execPath, args, { cwd: copy, encoding: "utf8", timeout: 900_000, env: { ...process.env, M1_REQUIRE_PG: "1" } });
      const failing = (r.stdout.match(/^\s*not ok /gm) ?? []).length;
      if (r.status !== 0 && failing > 0) caught.push(`${suite.split("/").pop()}${pattern ? ` [${pattern}]` : ""} (${failing} failing)`);
    }
    for (const [file, text] of originals) writeFileSync(join(copy, file), text);
    results.push({ id, what, verdict: caught.length ? `CAUGHT by ${caught.join(", ")}` : "SURVIVED" });
    console.log(`${id}  ${caught.length ? "caught" : "SURVIVED"}  ${what}  ${caught.join(", ")}`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
const survived = results.filter((r) => !r.verdict.startsWith("CAUGHT"));
console.log(`\n${results.length - survived.length} of ${results.length} mutations caught.`);
for (const r of survived) console.log(`  ${r.id}: ${r.verdict}  (${r.what})`);
process.exit(survived.length ? 1 : 0);
