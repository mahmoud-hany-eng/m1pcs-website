"use client";

/** Test website accounts (PLAT-0031): create, add a test service order, remove. */
import { createTestAccountAction, createTestServiceOrderAction, deleteTestAccountAction, loadSampleDataAction } from "@/lib/staff/test-actions";
import { SIMPLE_PAYMENT_METHODS } from "@/lib/staff/simplify";
import { Check, Feedback, Field, Input, Select, Submit, errorOf, useStaffForm } from "./forms";

export function CreateTestAccountForm() {
  const [state, action, pending] = useStaffForm(createTestAccountAction);
  return (
    <form action={action} noValidate className="flex flex-col gap-4" data-testid="test-account-form">
      <Feedback state={state} />
      <div className="grid gap-4 sm:grid-cols-2">
        <Field id="ta-email" label="Email you control" hint="Must not belong to any customer or staff account" error={errorOf(state, "email")} required>
          <Input state={state} id="ta-email" name="email" type="email" autoComplete="off" maxLength={254} />
        </Field>
        <Field id="ta-password" label="Initial password" hint="At least 8 characters. It is not shown again." error={errorOf(state, "password")} required>
          <Input state={state} id="ta-password" name="password" type="password" autoComplete="new-password" maxLength={72} />
        </Field>
      </div>
      <Check state={state} id="ta-verify" name="verify">
        <span className="font-semibold text-white">Mark this test email as verified now</span> (skips the verification email for this test account only)
      </Check>
      <div>
        <Submit pending={pending} pendingLabel="Creating…">Create test account</Submit>
      </div>
    </form>
  );
}

export function TestServiceOrderForm({ userId, requestKey }: { userId: string; requestKey: string }) {
  const [state, action, pending] = useStaffForm(createTestServiceOrderAction);
  const id = (name: string) => `${name}-${userId}`;
  return (
    <form action={action} noValidate className="flex flex-col gap-3" data-testid="test-service-form">
      <input type="hidden" name="user_id" value={userId} />
      <input type="hidden" name="request_key" value={requestKey} />
      <Feedback state={state} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field id={id("tsd")} label="Service" error={errorOf(state, "description")} required>
          <Input state={state} id={id("tsd")} name="description" maxLength={200} autoComplete="off" />
        </Field>
        <Field id={id("tsp")} label="Price (QAR)" error={errorOf(state, "price")} required>
          <Input state={state} id={id("tsp")} name="price" inputMode="decimal" maxLength={16} autoComplete="off" />
        </Field>
      </div>
      <Check state={state} id={id("tsr")} name="received">
        Test payment received: mark it paid and completed
      </Check>
      <Field id={id("tsm")} label="Payment method (when paid)" error={errorOf(state, "method")}>
        <Select state={state} id={id("tsm")} name="method" defaultValue="cash">
          {SIMPLE_PAYMENT_METHODS.map((m) => (
            <option key={m.value} value={m.value}>
              {m.label}
            </option>
          ))}
        </Select>
      </Field>
      <div>
        <Submit pending={pending} tone="glass">Add test service order</Submit>
      </div>
    </form>
  );
}

export function LoadSampleForm({ userId }: { userId: string }) {
  const [state, action, pending] = useStaffForm(loadSampleDataAction);
  return (
    <form action={action} noValidate className="flex flex-col gap-2" data-testid="load-sample-form">
      <input type="hidden" name="user_id" value={userId} />
      <Feedback state={state} />
      <div>
        <Submit pending={pending} pendingLabel="Loading…">Load sample data</Submit>
      </div>
      <p className="text-xs text-text-muted">A tracked order with a receipt, a paid service and 450 points, shown only to this test login.</p>
    </form>
  );
}

export function DeleteTestAccountForm({ userId, code }: { userId: string; code: string }) {
  const [state, action, pending] = useStaffForm(deleteTestAccountAction);
  return (
    <form action={action} noValidate className="flex flex-col gap-2" data-testid="test-account-delete">
      <input type="hidden" name="user_id" value={userId} />
      <Feedback state={state} />
      <Check state={state} id={`del-${userId}`} name="sure">
        Remove {code}, its login and its test orders
      </Check>
      <div>
        <Submit pending={pending} tone="danger" pendingLabel="Removing…">Remove test account</Submit>
      </div>
    </form>
  );
}
