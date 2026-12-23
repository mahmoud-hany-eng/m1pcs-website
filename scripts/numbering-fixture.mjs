// Synthetic data only: the "before" state of the numbering rehearsal (used by the lab and by the test). Nothing here is a real record.
export const EXAMPLE = [
  { n: 1, old: "C-2612-00001", year: "25", orders: [{ ref: "H-2503-00001", day: "2025-03-10", total: 250000 }] },
  { n: 2, old: "C-2612-00002", year: "26", orders: [{ ref: "H-2602-00002", day: "2026-02-14", total: 180000 }] },
  { n: 3, old: "C-2612-00003", year: "26", orders: [{ ref: "H-2605-00003", day: "2026-05-20", total: 320000 }] },
];
export const customerId = (n) => `00000000-0000-4000-8000-0000000029${String(n).padStart(2, "0")}`;
const orderId = (n) => `00000000-0000-4000-8000-0000000039${String(n).padStart(2, "0")}`;

/** SQL (run as the database owner, with triggers off) that creates the old-format customers with a historical order, payment, receipt and refund each. */
export function seedSql() {
  const sql = ["begin;", "set local session_replication_role = replica;"];
  for (const c of EXAMPLE) {
    const day = c.orders[0].day;
    sql.push(`insert into public.customers (id, full_name, source, customer_code, created_at) values ('${customerId(c.n)}', 'Example Customer ${c.n}', 'whatsapp', '${c.old}', '${day} 09:00+03');`);
    for (const o of c.orders) {
      sql.push(`insert into public.orders (id, order_ref, customer_id, status, total_minor, deposit_required_minor, amount_paid_minor, placed_via, origin, workflow_version, completed_at) values ('${orderId(c.n)}', '${o.ref}', '${customerId(c.n)}', 'delivered', ${o.total}, 0, ${o.total}, 'whatsapp', 'historical_import', 2, '${day} 12:00+03');`);
      sql.push(`insert into public.payments (order_id, receipt_number, entry_type, purpose, method, amount_minor, received_at) values ('${orderId(c.n)}', 'R-EXAMPLE-${c.n}', 'payment', 'balance', 'cash', ${o.total}, '${day} 12:00+03');`);
      sql.push(`insert into private.order_receipts (id, order_id, file_name, size_bytes, sha256, content, uploaded_by) values (gen_random_uuid(), '${orderId(c.n)}', 'example-receipt-${o.ref}.pdf', 9, repeat('${c.n}', 64), '\\x255044462d312e340a', '${customerId(c.n)}');`);
    }
  }
  sql.push(`insert into public.order_refunds (id, refund_ref, order_id, customer_id, allocation, source, status, scope, amount_minor, method, refund_date, revenue_effect, confirmed_at) values (gen_random_uuid(), 'RF-2612-00001', '${orderId(2)}', '${customerId(2)}', 'order', 'historical_import', 'confirmed', 'partial', 10000, 'cash', '2026-02-20', true, now());`);
  sql.push("commit;");
  return sql.join("\n");
}

/** The official numbers proposed for the examples: the next free ones of each year, in date order. */
export function proposed(counters = {}) {
  const next = { ...counters };
  return EXAMPLE.map((c) => {
    next[c.year] = Number(next[c.year] ?? 0) + 1;
    return { old: c.old, next: `C${c.year}${String(next[c.year]).padStart(5, "0")}` };
  });
}

/** The operator's private input, here for the synthetic example. `counters` are the 'C' counters at the time the mapping is made. */
export function mappingSql(counters = {}, mapping = proposed(counters)) {
  return [
    "create temporary table numbering_map (current_code text primary key, new_code text not null unique) on commit drop;",
    "create temporary table numbering_expected (scope text primary key, last_value bigint not null) on commit drop;",
    `insert into numbering_map values ${mapping.map((m) => `('${m.old}', '${m.next}')`).join(", ")};`,
    ...Object.entries(counters).map(([scope, v]) => `insert into numbering_expected values ('${scope}', ${v});`),
  ].join("\n");
}

/** Everything that must NOT change: one fingerprint per area, without the two code columns. */
export const FINGERPRINT_SQL = `select jsonb_build_object(
  'customer ids and details', (select md5(string_agg((to_jsonb(c) - 'customer_code' - 'legacy_code' - 'updated_at')::text, '|' order by c.id)) from public.customers c),
  'orders, links and amounts', (select md5(string_agg(to_jsonb(o)::text, '|' order by o.id)) from public.orders o),
  'payments', (select md5(string_agg(to_jsonb(p)::text, '|' order by p.id)) from public.payments p),
  'refunds', (select md5(string_agg(to_jsonb(r)::text, '|' order by r.id)) from public.order_refunds r),
  'receipts', (select md5(string_agg(to_jsonb(f)::text, '|' order by f.id)) from private.order_receipts f))::text as r`;
