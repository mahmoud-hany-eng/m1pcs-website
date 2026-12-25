import "server-only";
/**
 * PLAT-0032: a TEST login sees the ordinary customer screens. Instead of the database's customer tables, its reads are answered from data built here for that login alone, so the same routes,
 * layouts and components draw it and nothing real is read or written. Only the shared wording tables (order statuses and workflow stages) and the sign-in functions reach the database.
 * A table or function not listed here answers empty. Real customers never pass through this: the database says who is a test account (public.my_test_account).
 */
import { cache } from "react";
import type { TestAccountView } from "@/lib/platform/database.types";
import { buildSample, type SampleData } from "./test-sample";
import type { AppSupabaseClient } from "./client";

/** Wording only, the same for everyone. */
const SHARED_TABLES = new Set(["order_statuses", "order_workflow_stages"]);
/** The caller's own sign-in steps: they read and change nothing but this session. */
const SHARED_FUNCTIONS = new Set(["my_auth_status", "verify_login_code", "complete_totp_login", "revoke_my_other_sessions", "my_test_account"]);

type Row = Record<string, unknown>;
type Answer = { data: unknown; error: { code: string } | null };

class SampleQuery implements PromiseLike<Answer> {
  private filters: ((row: Row) => boolean)[] = [];
  private sorts: { column: string; ascending: boolean }[] = [];
  private max = Infinity;
  private single = false;
  private changes: Row | null = null;

  private readonly rows: readonly Row[];
  private readonly save: ((changes: Row, id: unknown) => Promise<Answer>) | null;

  constructor(rows: readonly Row[], save: ((changes: Row, id: unknown) => Promise<Answer>) | null) {
    this.rows = rows;
    this.save = save;
  }

  select(): this {
    return this;
  }
  update(changes: Row): this {
    this.changes = changes;
    return this;
  }
  eq(column: string, value: unknown): this {
    this.filters.push((r) => r[column] === value);
    return this;
  }
  in(column: string, values: readonly unknown[]): this {
    this.filters.push((r) => values.includes(r[column]));
    return this;
  }
  gte(column: string, value: string): this {
    this.filters.push((r) => String(r[column]) >= value);
    return this;
  }
  order(column: string, options: { ascending?: boolean } = {}): this {
    this.sorts.push({ column, ascending: options.ascending !== false });
    return this;
  }
  limit(n: number): this {
    this.max = n;
    return this;
  }
  maybeSingle(): this {
    this.single = true;
    return this;
  }

  private async run(): Promise<Answer> {
    const found = this.rows.filter((r) => this.filters.every((f) => f(r)));
    if (this.changes) {
      if (!this.save || found.length === 0) return { data: null, error: { code: "42501" } };
      return this.save({ ...found[0], ...this.changes }, found[0].id);
    }
    const sorted = [...found].sort((a, b) => {
      for (const { column, ascending } of this.sorts) {
        const x = String(a[column] ?? "");
        const y = String(b[column] ?? "");
        if (x !== y) return (x < y ? -1 : 1) * (ascending ? 1 : -1);
      }
      return 0;
    });
    const data = sorted.slice(0, this.max);
    return { data: this.single ? (data[0] ?? null) : data, error: null };
  }

  then<A = Answer, B = never>(ok?: ((value: Answer) => A | PromiseLike<A>) | null, no?: ((reason: unknown) => B | PromiseLike<B>) | null): PromiseLike<A | B> {
    return this.run().then(ok, no);
  }
}

export function sampleClient(real: AppSupabaseClient, sample: SampleData): AppSupabaseClient {
  const saveProfile = async (row: Row, id: unknown): Promise<Answer> => {
    const { data, error } = await real.rpc("save_my_test_profile", { p_profile: row });
    return error || !data ? { data: null, error: { code: error?.code ?? "42501" } } : { data: [{ id }], error: null };
  };
  const client = {
    auth: real.auth,
    from(table: string) {
      if (SHARED_TABLES.has(table)) return real.from(table as "order_statuses");
      return new SampleQuery(sample.tables[table] ?? [], table === "customers" ? saveProfile : null);
    },
    rpc(name: string, args: Record<string, unknown> = {}) {
      if (SHARED_FUNCTIONS.has(name)) return (real.rpc as (n: string, a: unknown) => unknown)(name, args);
      if (name === "my_attachments") return Promise.resolve({ data: sample.files.filter((f) => !args.p_order_id || f.meta.order_id === args.p_order_id).map((f) => f.meta), error: null });
      if (name === "my_attachment_download") {
        const file = sample.files.find((f) => f.meta.id === args.p_receipt_id);
        return Promise.resolve({ data: file ? { id: file.meta.id, order_id: file.meta.order_id, file_name: file.meta.file_name, size_bytes: file.meta.size_bytes, content_base64: file.content } : null, error: null });
      }
      // A claim code is never tried from a test login, so no real record can be reached: the answer is the ordinary refusal.
      return Promise.resolve({ data: null, error: null });
    },
  };
  return client as unknown as AppSupabaseClient;
}

/** The client to read this login's customer screens with: the real one for every real account. Asked once per request. */
export const clientForAccount = cache(async (supabase: AppSupabaseClient, userId: string, email: string | null): Promise<AppSupabaseClient> => {
  let account: TestAccountView | null = null;
  try {
    const answer = await supabase.rpc("my_test_account");
    account = answer.data ?? null;
  } catch {
    // Not answered: the real client, which shows a test login nothing (row level security) and never gives it a customer profile (the database refuses).
    account = null;
  }
  return account ? sampleClient(supabase, buildSample(account, userId, email)) : supabase;
});
