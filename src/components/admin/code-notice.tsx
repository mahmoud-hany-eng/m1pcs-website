import Link from "next/link";
import type { StaffApi } from "@/lib/staff/api";

export interface CustomerCodeNotice {
  code: string;
  holder: { id: string; name: string; customer_code: string } | null;
  former: { reason: "resequenced" | "merged_signup" | "deleted"; id: string | null; name: string | null; customer_code: string | null }[];
}

/** A full customer number typed into a staff search. Anything else is not looked up. A failed lookup shows nothing extra and never breaks the page. */
export async function loadCodeNotice(api: StaffApi, query: string): Promise<CustomerCodeNotice | null> {
  if (!/^C\d{7,}$/i.test(query.trim())) return null;
  try {
    return await api.customerCodeNotice(query.trim());
  } catch {
    return null;
  }
}

/** Says who held a searched number before, so that an old number is never silently read as today's customer. */
export function CodeNotice({ notice }: { notice: CustomerCodeNotice | null }) {
  if (!notice) return null;
  return (
    <div role="alert" data-testid="code-notice" className="rounded-glass-sm border border-warning/50 bg-warning/10 px-4 py-3 text-sm text-warning">
      <p className="font-semibold">
        {notice.holder ? (
          <>
            Check before you use it: {notice.code} is now <Link className="underline" href={`/admin/customers/${notice.holder.id}`}>{notice.holder.name}</Link>, but it was used before.
          </>
        ) : (
          <>{notice.code} is a retired number. No customer has it now.</>
        )}
      </p>
      <ul className="mt-1">
        {notice.former.map((f, i) => (
          <li key={i}>
            {f.id && f.name ? (
              <>
                {f.reason === "merged_signup" ? "It was a temporary website number, now part of " : "Before the renumbering it was "}
                <Link className="underline" href={`/admin/customers/${f.id}`}>
                  {f.name} ({f.customer_code})
                </Link>
              </>
            ) : (
              "It belonged to a record that has since been deleted."
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
