import { CodeNotice, loadCodeNotice } from "@/components/admin/code-notice";
import { randomUUID } from "node:crypto";
import Link from "next/link";
import { AdminShell } from "@/components/admin/AdminShell";
import { AdminMissing } from "@/components/admin/Missing";
import { DataTable, SearchBar, Section } from "@/components/admin/ui";
import { SimpleOrderForm } from "@/components/admin/simple-forms";
import { OrderKindSwitch, ServiceOrderForm } from "@/components/admin/service-forms";
import { StaffOperationError, StaffUnavailableError } from "@/lib/staff/gateway";
import { Notice } from "@/components/account/ui";
import { isUuid } from "@/lib/staff/validation";
import { toContextView } from "@/lib/staff/pricing-form";
import { requireStaff } from "@/lib/staff/session";

const first = (value: string | string[] | undefined): string => (Array.isArray(value) ? value[0] : value) ?? "";

export default async function NewOrderPage({ searchParams }: { searchParams: Promise<{ customer?: string | string[]; q?: string | string[] }> }) {
  const { staff, api, can } = await requireStaff("/admin/orders/new");
  if (!can("orders.create") || !can("customers.read")) return <AdminMissing active="orders" email={staff.email} can={can} />;
  const params = await searchParams;
  const customerId = first(params.customer);
  const shell = { active: "orders" as const, email: staff.email, can, previewLabel: process.env.CUSTOMER_ACCOUNTS_PREVIEW_LABEL?.slice(0, 160) ?? null };

  if (isUuid(customerId)) {
    let customer;
    let pricing;
    let suggested = "";
    try {
      customer = await api.getCustomer(customerId);
      // The pricing section needs this customer's points, the point value, the deposit schedule and what this staff member may do (the discount is locked for anyone but the owner).
      pricing = await api.orderPricingContext(customerId);
      // Read only: showing the next number uses none. If it cannot be read the field starts empty and the database still picks the next free number when the order is saved.
      suggested = await Promise.resolve().then(() => api.nextOrderRefPreview()).then((r) => r.order_ref, () => "");
    } catch (error) {
      if (error instanceof StaffOperationError) return <AdminMissing active="orders" email={staff.email} can={can} />;
      if (error instanceof StaffUnavailableError) {
        return (
          <AdminShell {...shell} title="New order" description="The customer could not be loaded.">
            <Notice tone="error">{error.message} Nothing was changed. Reload the page to try again.</Notice>
          </AdminShell>
        );
      }
      throw error;
    }
    return (
      <AdminShell {...shell} title="New order" description="A PC or parts order, or a one-time service. Costs are added afterwards, on the order.">
        <Section title="Order details" aside={<Link href="/admin/orders/new" className="text-sm font-semibold text-accent hover:underline">Change customer</Link>}>
          {/* keyed by the customer: a different customer is a different form */}
          <OrderKindSwitch
            key={customer.id}
            goods={<SimpleOrderForm key={customer.id} customerId={customer.id} customerName={customer.full_name} idempotencyKey={randomUUID()} pricing={toContextView(pricing)} suggestedOrderNumber={suggested} />}
            service={<ServiceOrderForm customerId={customer.id} customerName={customer.full_name} idempotencyKey={randomUUID()} canTakePayment={can("payments.record") && can("orders.transition")} />}
          />
        </Section>
      </AdminShell>
    );
  }

  const q = first(params.q).slice(0, 80);
  const rows = await api.searchCustomers(q, 25);
  const codeNotice = await loadCodeNotice(api, q);
  return (
    <AdminShell {...shell} title="New order" description="First choose the customer. If they are not listed, create their record.">
      <Section title="Choose a customer" aside={can("customers.manage") ? <Link href="/admin/customers/new" className="text-sm font-semibold text-accent hover:underline">New customer</Link> : null}>
        <div className="mb-4">
          <SearchBar action="/admin/orders/new" value={q} placeholder="Search customers" />
        </div>
        <div className="mb-3 empty:hidden"><CodeNotice notice={codeNotice} /></div>
        <DataTable
          rows={rows}
          rowKey={(r) => r.id}
          rowHref={(r) => `/admin/orders/new?customer=${r.id}`}
          empty="No customer matches. Create their record first."
          columns={[
            { key: "name", header: "Customer", cell: (r) => r.full_name, primary: true },
            { key: "code", header: "Code", cell: (r) => <span className="font-mono text-xs">{r.customer_code}</span> },
            { key: "phone", header: "Phone", cell: (r) => r.phone ?? "—" },
            { key: "orders", header: "Orders", cell: (r) => r.order_count, align: "right" },
          ]}
        />
      </Section>
    </AdminShell>
  );
}
