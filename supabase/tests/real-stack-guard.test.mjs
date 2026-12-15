// The official-stack suites change settings, gateway credentials, staff fixtures and authentication timestamps. They must refuse any target that is not on this machine,
// before a single test connects. (Synthetic addresses only; nothing here connects anywhere.)
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { assertDisposableTarget, readStack } from "./real/stack.mjs";

// assembled at run time so no file holds anything shaped like a real connection string
const conn = (user, host, port) => ["postgresql", "://", user, ":", "SECRET", "-", "PASSWORD", "@", host, ":", port, "/postgres"].join("");
const local = { url: "http://127.0.0.1:54321", dbUrl: conn("postgres", "127.0.0.1", "54322"), mailUrl: "http://localhost:54324" };

describe("the real-stack suites accept only a disposable local target", () => {
  it("accepts loopback addresses", () => {
    assert.equal(assertDisposableTarget(local), local);
    assert.doesNotThrow(() => assertDisposableTarget({ ...local, url: "http://[::1]:54321", dbUrl: conn("u", "localhost", "5432") }));
  });
  it("refuses a hosted API, database or mail address, naming only the host and never a secret", () => {
    for (const bad of [
      { url: "https://hosted-project.supabase.co" },
      { dbUrl: conn("postgres", "db.hosted-project.supabase.co", "5432") },
      { dbUrl: conn("postgres.abc", "pooler.hosted-region.supabase.com", "6543") },
      { mailUrl: "https://mail.example.org" },
      { url: "http://10.0.0.5:54321" },
      { url: "http://127.0.0.1.evil.example:54321" },
      { dbUrl: "not a url" },
    ]) {
      assert.throws(() => assertDisposableTarget({ ...local, ...bad }), (e) => /^REFUSED/.test(e.message) && !/SECRET-PASSWORD/.test(e.message), JSON.stringify(Object.keys(bad)));
    }
  });
  it("readStack stops the run (it does not skip) when the environment names a hosted target", () => {
    const saved = { ...process.env };
    try {
      Object.assign(process.env, { M1_STACK_URL: "https://hosted-project.supabase.co", M1_STACK_ANON_KEY: "synthetic", M1_STACK_DB_URL: conn("postgres", "db.hosted-project.supabase.co", "5432") });
      assert.throws(() => readStack(), /^Error: REFUSED/);
    } finally {
      for (const k of ["M1_STACK_URL", "M1_STACK_ANON_KEY", "M1_STACK_DB_URL"]) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });
});
