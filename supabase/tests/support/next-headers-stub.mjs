// Test stand-in for `next/headers`: the cookies and request headers the test installed on `globalThis.__M1_NAV__`.
export async function cookies() {
  const all = globalThis.__M1_NAV__?.cookies ?? [];
  return {
    getAll: () => all,
    get: (name) => all.find((c) => c.name === name),
    has: (name) => all.some((c) => c.name === name),
    // writes are recorded for the test to look at (a server action may set or delete a cookie)
    set: (name, value, options) => (globalThis.__M1_COOKIES_SET__ ??= []).push({ name, value, options }),
    delete: (name) => (globalThis.__M1_COOKIES_DELETED__ ??= []).push(name),
  };
}
export async function headers() {
  return new Headers(globalThis.__M1_NAV__?.headers ?? {});
}
