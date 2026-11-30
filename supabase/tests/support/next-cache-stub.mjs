// Test stand-in for next/cache: a server action's revalidatePath only records the path (there is no running Next.js server to tell).
export const revalidatePath = (path) => {
  (globalThis.__M1_REVALIDATED__ ??= []).push(path);
};
