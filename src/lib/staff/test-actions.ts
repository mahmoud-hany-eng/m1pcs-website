"use server";
import "server-only";

/** Test website accounts (PLAT-0031), owner only. The database checks the permission again, refuses any address that belongs to someone, and audits each step. */
import { signUpTestAccount } from "@/lib/accounts/server/test-account-signup";
import { PASSWORD_MAX_BYTES, PASSWORD_MIN_LENGTH, isWeakPassword } from "@/lib/accounts/shared/validation";
import { parseQarToMinor } from "@/lib/platform/money";
import { requireStaff, type StaffContext } from "./session";
import { echoValues, type StaffFormState } from "./form-state";
import { DENIED, failureState } from "./outcomes";
import { isUuid } from "./validation";

// No revalidatePath (it can leave a button on "Saving…"): each success reloads the page with a full load.
const PATH = "/admin/test-customers";
const field = (form: FormData, name: string): string => {
  const value = form.get(name);
  return typeof value === "string" ? value.trim() : "";
};

async function run(formData: FormData, work: (ctx: StaffContext) => Promise<StaffFormState>): Promise<StaffFormState> {
  const ctx = await requireStaff(PATH);
  const failed = (state: StaffFormState): StaffFormState => (state.status === "error" && !state.values ? { ...state, values: echoValues(formData) } : state);
  if (!ctx.can("testing.manage")) return failed({ status: "error", message: DENIED });
  try {
    return failed(await work(ctx));
  } catch (error) {
    return failed(failureState(error));
  }
}

const SIGNUP_PROBLEMS = {
  unavailable: "Accounts are not configured here. Nothing was created.",
  exists: "That email already has an account. It was not changed.",
  weak_password: "The auth service refused that password. Choose a longer, less common one.",
  rate_limited: "Too many sign-ups just now. Wait a few minutes and try again.",
  failed: "The account could not be created. Nothing else was changed.",
} as const;

export async function createTestAccountAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  return run(formData, async ({ api }): Promise<StaffFormState> => {
    const email = field(formData, "email").toLowerCase();
    const raw = formData.get("password");
    const password = typeof raw === "string" ? raw : "";
    const errors: Record<string, string> = {};
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 254) errors.email = "Enter an email address you control.";
    if (password.length < PASSWORD_MIN_LENGTH) errors.password = `Use at least ${PASSWORD_MIN_LENGTH} characters.`;
    else if (new TextEncoder().encode(password).length > PASSWORD_MAX_BYTES) errors.password = "That password is too long.";
    else if (password.toLowerCase() === email || isWeakPassword(password)) errors.password = "That password is too easy to guess.";
    if (Object.keys(errors).length) return { status: "error", fieldErrors: errors };
    const verify = formData.get("verify") === "yes";
    await api.testAccountPrecheck(email);
    const created = await signUpTestAccount(email, password);
    if (!created.ok) return { status: "error", message: SIGNUP_PROBLEMS[created.reason] };
    const code = await api.testAccountRegister(created.userId, email, verify);
    return { status: "success", message: verify ? `${code} is ready. It can sign in now on the customer sign-in page.` : `${code} was created. It must use the verification email before it can sign in.`, href: PATH };
  });
}

export async function loadSampleDataAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  return run(formData, async ({ api }): Promise<StaffFormState> => {
    const userId = field(formData, "user_id");
    if (!isUuid(userId)) return { status: "error", message: "That account could not be found." };
    const code = await api.testAccountLoadSample(userId);
    return { status: "success", message: `Sample data is loaded for ${code}.`, href: PATH };
  });
}

export async function deleteTestAccountAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  return run(formData, async ({ api }): Promise<StaffFormState> => {
    const userId = field(formData, "user_id");
    if (!isUuid(userId)) return { status: "error", message: "That account could not be found." };
    if (formData.get("sure") !== "yes") return { status: "error", fieldErrors: { sure: "Tick the box to remove this test account." } };
    const code = await api.testAccountDelete(userId);
    return { status: "success", message: `${code} was removed.`, href: PATH };
  });
}

export async function createTestServiceOrderAction(_previous: StaffFormState, formData: FormData): Promise<StaffFormState> {
  return run(formData, async ({ api }): Promise<StaffFormState> => {
    const userId = field(formData, "user_id");
    const requestKey = field(formData, "request_key");
    if (!isUuid(userId) || !isUuid(requestKey)) return { status: "error", message: "Reload the page and try again." };
    const description = field(formData, "description");
    const price = parseQarToMinor(field(formData, "price"));
    const complete = formData.get("received") === "yes";
    const method = field(formData, "method");
    const errors: Record<string, string> = {};
    if (description.length < 3 || description.length > 200) errors.description = "Describe the service in one line (3 to 200 characters).";
    if (price === null || price <= 0) errors.price = "Enter the price in QAR.";
    if (complete && !["cash", "card", "fawran"].includes(method)) errors.method = "Choose how the test payment was received.";
    if (Object.keys(errors).length || price === null) return { status: "error", fieldErrors: errors };
    const ref = await api.testServiceOrderCreate(userId, description, price, requestKey, complete, complete ? method : null);
    return { status: "success", message: `${ref} was saved.`, href: PATH };
  });
}
