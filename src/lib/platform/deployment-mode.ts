/**
 * Which kind of deployment this is, decided only from its own environment, failing closed (PLAT-0012).
 *
 *   development  a Preview or local run (the synthetic DEV database): the existing switches apply unchanged.
 *   production_site  the public website's Production deployment: staff and customer accounts stay off, as before.
 *   operational  the one deployment that may serve the business database. It needs EVERY condition below; any miss is "blocked", never "operational".
 *   blocked  something that must never run: the operational database outside an operational deployment, or an operational deployment with a condition missing.
 *
 * Operational conditions (all required): M1_DEPLOYMENT_MODE=operational; Vercel Production (VERCEL_ENV=production, so a feature-branch Preview can never qualify);
 * the website's database AND the staff gateway's database are the operational project, which the variable M1_OPERATIONAL_PROJECT_REF names explicitly; the
 * deployed commit is the approved one (VERCEL_GIT_COMMIT_SHA equals M1_APPROVED_RELEASE_SHA, so an unapproved commit never takes over); the owner's separate
 * commercial approval (M1_COMMERCIAL_LAUNCH_APPROVED=true); and the DEV-only cleanup is not configured. Variable names only: no value is ever returned or logged.
 */
export type EnvSource = Readonly<Record<string, string | undefined>>;

/** The operational Supabase project and the synthetic DEV project (short ids, not secrets). */
export const OPERATIONAL_PROJECT_REF = "vhtfuhicounxgvfqylop";
export const SYNTHETIC_DEV_PROJECT_REF = "tqdkxqjiadwashhwuglx";

export type BlockedReason =
  | "operational_database_outside_operational_mode"
  | "operational_not_production"
  | "operational_database_mismatch"
  | "gateway_database_mismatch"
  | "synthetic_cleanup_configured"
  | "release_not_approved"
  | "commercial_launch_not_approved";

export type DeploymentMode =
  | { mode: "development" | "production_site" | "operational" }
  | { mode: "blocked"; reason: BlockedReason };

const refOfSupabaseUrl = (url: string | undefined): string | null => {
  try {
    const m = /^([a-z0-9]{8,40})\.supabase\.co$/.exec(new URL((url ?? "").trim()).hostname.toLowerCase());
    return m ? m[1] : null;
  } catch {
    return null;
  }
};

/** The gateway's pooler user name is `<role>.<project ref>`: the pooler routes by that ref, so it is the identity of the database the gateway reaches. */
const refOfGatewayUrl = (url: string | undefined): string | null => {
  const m = /^postgres(?:ql)?:\/\/[^.:@/]+\.([a-z0-9]{8,40})[:@]/.exec((url ?? "").trim());
  return m ? m[1] : null;
};

export function deploymentMode(env: EnvSource): DeploymentMode {
  const dbRef = refOfSupabaseUrl(env.NEXT_PUBLIC_SUPABASE_URL);
  const gatewayRef = refOfGatewayUrl(env.STAFF_GATEWAY_DATABASE_URL);
  if (env.M1_DEPLOYMENT_MODE !== "operational") {
    if (dbRef === OPERATIONAL_PROJECT_REF || gatewayRef === OPERATIONAL_PROJECT_REF) return { mode: "blocked", reason: "operational_database_outside_operational_mode" };
    return { mode: env.VERCEL_ENV === "production" ? "production_site" : "development" };
  }
  if (env.VERCEL_ENV !== "production") return { mode: "blocked", reason: "operational_not_production" };
  if (dbRef !== OPERATIONAL_PROJECT_REF || (env.M1_OPERATIONAL_PROJECT_REF ?? "").trim().toLowerCase() !== OPERATIONAL_PROJECT_REF) return { mode: "blocked", reason: "operational_database_mismatch" };
  if (gatewayRef !== OPERATIONAL_PROJECT_REF) return { mode: "blocked", reason: "gateway_database_mismatch" };
  if (env.SYNTHETIC_CLEANUP_ENABLED === "true" || (env.SYNTHETIC_CLEANUP_PROJECT_REF ?? "").trim() !== "") return { mode: "blocked", reason: "synthetic_cleanup_configured" };
  const sha = (env.VERCEL_GIT_COMMIT_SHA ?? "").trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(sha) || (env.M1_APPROVED_RELEASE_SHA ?? "").trim().toLowerCase() !== sha) return { mode: "blocked", reason: "release_not_approved" };
  if (env.M1_COMMERCIAL_LAUNCH_APPROVED !== "true") return { mode: "blocked", reason: "commercial_launch_not_approved" };
  return { mode: "operational" };
}
