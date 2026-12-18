// Stand-in for src/lib/accounts/server/signup-profile.ts in the page-render tests: the real module is exercised in the browser journeys. `globalThis.__M1_PROFILE_MADE__` says what it answers.
export async function ensureProfileFromSignup() {
  globalThis.__M1_PROFILE_CALLS__ = (globalThis.__M1_PROFILE_CALLS__ ?? 0) + 1;
  return globalThis.__M1_PROFILE_MADE__ === true;
}
