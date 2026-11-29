// THE WEBSITE'S SIDE OF THE SYNTHETIC TEST-DATA CLEANUP: pure rules, no database, no network. What decides whether the tool may be SHOWN (the gate), how a deletion form is read,
// and what the screen says afterwards. Nothing here can delete anything.
import assert from "node:assert/strict";
import { register } from "node:module";
import { describe, it } from "node:test";

register("./support/alias-loader.mjs", import.meta.url);

let lib = null;
let skipReason = false;
try {
  lib = await import("../../src/lib/staff/synthetic-cleanup.ts");
} catch (error) {
  if (process.env.M1_REQUIRE_PG === "1") throw error;
  skipReason = `this Node version cannot import TypeScript directly (${error.code ?? error.message}); use Node 22.18 or newer`;
}
const suite = skipReason ? describe.skip : describe;

const REF = "abcdefghijklmnopqrst";
const OPEN = { SYNTHETIC_CLEANUP_ENABLED: "true", SYNTHETIC_CLEANUP_PROJECT_REF: REF, NEXT_PUBLIC_SUPABASE_URL: `https://${REF}.supabase.co`, VERCEL_ENV: "preview" };
const form = (fields) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};
const ID = "00000000-0000-4000-8000-0000000000d1";
const FP = "0123456789abcdef0123456789abcdef";

suite("the cleanup gate: every part must be true, and Production always loses", () => {
  it("is open only when ALL of: the switch is exactly true, the deployment is not Production, a project is named, and it is the project this website is connected to", () => {
    assert.deepEqual(lib.syntheticCleanupGate(OPEN), { available: true, reason: "enabled" });
    assert.equal(lib.isSyntheticCleanupAvailable(OPEN), true);
  });

  it("is closed by default (nothing set), and for anything but the exact word true", () => {
    assert.deepEqual(lib.syntheticCleanupGate({}), { available: false, reason: "flag_off" });
    for (const value of ["", "TRUE", "True", "1", "yes", "on", " true", "true ", "false"]) {
      assert.deepEqual(lib.syntheticCleanupGate({ ...OPEN, SYNTHETIC_CLEANUP_ENABLED: value }), { available: false, reason: "flag_off" }, JSON.stringify(value));
    }
  });

  it("is NEVER open on Production, whatever else is set (the variable is ignored there)", () => {
    assert.deepEqual(lib.syntheticCleanupGate({ ...OPEN, VERCEL_ENV: "production" }), { available: false, reason: "blocked_in_production" });
    // Production wins even over a missing switch: the reason names Production
    assert.deepEqual(lib.syntheticCleanupGate({ VERCEL_ENV: "production" }), { available: false, reason: "blocked_in_production" });
    for (const env of ["preview", "development", undefined]) assert.equal(lib.syntheticCleanupGate({ ...OPEN, VERCEL_ENV: env }).available, true, String(env));
  });

  it("needs the project to be NAMED and to be the one the website is connected to", () => {
    assert.deepEqual(lib.syntheticCleanupGate({ ...OPEN, SYNTHETIC_CLEANUP_PROJECT_REF: undefined }), { available: false, reason: "project_not_named" });
    assert.deepEqual(lib.syntheticCleanupGate({ ...OPEN, SYNTHETIC_CLEANUP_PROJECT_REF: "" }), { available: false, reason: "project_not_named" });
    assert.deepEqual(lib.syntheticCleanupGate({ ...OPEN, SYNTHETIC_CLEANUP_PROJECT_REF: "short" }), { available: false, reason: "project_not_named" });
    assert.deepEqual(lib.syntheticCleanupGate({ ...OPEN, SYNTHETIC_CLEANUP_PROJECT_REF: "zzzzzzzzzzzzzzzzzzzz" }), { available: false, reason: "project_mismatch" });
    // a copy of a Preview's settings pointed at another database stops working
    assert.deepEqual(lib.syntheticCleanupGate({ ...OPEN, NEXT_PUBLIC_SUPABASE_URL: "https://otherprojectid12345.supabase.co" }), { available: false, reason: "project_mismatch" });
    assert.deepEqual(lib.syntheticCleanupGate({ ...OPEN, NEXT_PUBLIC_SUPABASE_URL: undefined }), { available: false, reason: "project_mismatch" });
    assert.deepEqual(lib.syntheticCleanupGate({ ...OPEN, NEXT_PUBLIC_SUPABASE_URL: "http://localhost:54321" }), { available: false, reason: "project_mismatch" });
    assert.deepEqual(lib.syntheticCleanupGate({ ...OPEN, NEXT_PUBLIC_SUPABASE_URL: "https://not-supabase.example.test" }), { available: false, reason: "project_mismatch" });
  });

  it("reads the project reference only from a real <ref>.supabase.co host", () => {
    assert.equal(lib.projectRefOf(`https://${REF}.supabase.co`), REF);
    assert.equal(lib.projectRefOf(`https://${REF}.supabase.co/`), REF);
    assert.equal(lib.projectRefOf(`https://${REF.toUpperCase()}.SUPABASE.CO`), REF);
    for (const bad of [undefined, "", "not a url", `https://evil.test/${REF}.supabase.co`, `https://${REF}.supabase.co.evil.test`, `https://x.${REF}.supabase.co`, "https://short.supabase.co"]) {
      assert.equal(lib.projectRefOf(bad), null, String(bad));
    }
  });

  it("every closed reason has a fixed sentence that names no variable value", () => {
    for (const reason of ["flag_off", "blocked_in_production", "project_not_named", "project_mismatch"]) {
      assert.match(lib.GATE_MESSAGE[reason], /^Test-data cleanup /);
      assert.doesNotMatch(lib.GATE_MESSAGE[reason], new RegExp(REF));
    }
  });

  it("the permission is the one the database checks", () => {
    assert.equal(lib.SYNTHETIC_CLEANUP_PERMISSION, "synthetic.cleanup");
  });
});

suite("reading a deletion form: only an id, the preview's fingerprint, the typed words and one acknowledgement", () => {
  it("accepts a well-formed form", () => {
    assert.deepEqual(lib.readDeletionForm(form({ customer_id: ID, fingerprint: FP, typed_confirmation: "DELETE TEST CUSTOMER C-2611-00001" }), "customer_id"), {
      id: ID, fingerprint: FP, typed: "DELETE TEST CUSTOMER C-2611-00001", acknowledge: false,
    });
    assert.equal(lib.readDeletionForm(form({ batch_id: ID, fingerprint: FP, typed_confirmation: "x", acknowledge: "yes" }), "batch_id").acknowledge, true);
  });

  it("the acknowledgement is only ever the exact word yes", () => {
    for (const value of ["on", "true", "1", "YES", "yes ", ""]) assert.equal(lib.readDeletionForm(form({ customer_id: ID, fingerprint: FP, typed_confirmation: "x", acknowledge: value }), "customer_id").acknowledge, false, JSON.stringify(value));
  });

  it("refuses a missing or malformed id, fingerprint or confirmation before any database call", () => {
    const ok = { customer_id: ID, fingerprint: FP, typed_confirmation: "x" };
    for (const [label, change] of [
      ["no id", { customer_id: undefined }], ["a non-uuid id", { customer_id: "not-a-uuid" }], ["an id with a suffix", { customer_id: `${ID}; drop table x` }],
      ["no fingerprint", { fingerprint: undefined }], ["a short fingerprint", { fingerprint: "abc" }], ["an upper-case fingerprint", { fingerprint: FP.toUpperCase() }],
      ["a fingerprint with a suffix", { fingerprint: `${FP}0` }], ["no confirmation field", { typed_confirmation: undefined }],
      ["a very long confirmation", { typed_confirmation: "x".repeat(201) }], ["a very long id", { customer_id: "0".repeat(65) }],
    ]) {
      const fields = { ...ok, ...change };
      for (const k of Object.keys(fields)) if (fields[k] === undefined) delete fields[k];
      assert.equal(lib.readDeletionForm(form(fields), "customer_id"), null, label);
    }
    // a file where text is expected
    const f = new FormData();
    f.set("customer_id", new Blob(["x"]), "x.txt");
    f.set("fingerprint", FP);
    f.set("typed_confirmation", "x");
    assert.equal(lib.readDeletionForm(f, "customer_id"), null);
  });

  it("ignores every other field: nothing the browser adds can name a table, a column or a set of ids", () => {
    const parsed = lib.readDeletionForm(form({ customer_id: ID, fingerprint: FP, typed_confirmation: "x", table: "public.orders", ids: "a,b,c", where: "true", all: "yes" }), "customer_id");
    assert.deepEqual(Object.keys(parsed).sort(), ["acknowledge", "fingerprint", "id", "typed"]);
  });

  it("isFingerprint accepts exactly 32 lower-case hex characters", () => {
    assert.equal(lib.isFingerprint(FP), true);
    for (const bad of [null, undefined, 1, "", FP.slice(1), `${FP}0`, FP.toUpperCase(), `${FP.slice(1)}g`]) assert.equal(lib.isFingerprint(bad), false, String(bad));
  });

  describe("the delete button's rule (the form and the browser test use this one function)", () => {
    const PHRASE = "DELETE IMPORT 25 ORDERS 19 CUSTOMERS";
    const ok = { blocked: false, typed: PHRASE, phrase: PHRASE, needsAck: false, acknowledged: false };
    it("is ready only with the exact phrase, nothing blocking, and the acknowledgement when one is asked for", () => {
      assert.equal(lib.isDeletionReady(ok), true);
      assert.equal(lib.isDeletionReady({ ...ok, needsAck: true }), false, "the acknowledgement is missing");
      assert.equal(lib.isDeletionReady({ ...ok, needsAck: true, acknowledged: true }), true);
      assert.equal(lib.isDeletionReady({ ...ok, blocked: true }), false, "a blocker beats a correct phrase");
      assert.equal(lib.isDeletionReady({ ...ok, blocked: true, needsAck: true, acknowledged: true }), false);
    });
    it("is off for anything but the exact phrase: other case, a missing or extra word, an empty box, another phrase", () => {
      for (const typed of ["", " ", PHRASE.toLowerCase(), PHRASE.slice(1), `${PHRASE} NOW`, PHRASE.replace("25", "24"), PHRASE.replace(/ /g, "  "), "DELETE TEST CUSTOMER C-2611-00001"]) {
        assert.equal(lib.isDeletionReady({ ...ok, typed }), false, JSON.stringify(typed));
      }
    });
    it("ignores spaces around the phrase (the database trims spaces), but NOT a tab or a line break (it does not trim those, so the button stays off instead of being refused there)", () => {
      assert.equal(lib.isDeletionReady({ ...ok, typed: `  ${PHRASE}   ` }), true);
      for (const typed of [`\t${PHRASE}`, `${PHRASE}\n`, `${PHRASE} `]) assert.equal(lib.isDeletionReady({ ...ok, typed }), false, JSON.stringify(typed));
    });
    it("is never ready when the database sent no phrase at all", () => {
      assert.equal(lib.isDeletionReady({ ...ok, typed: "", phrase: "" }), false);
      assert.equal(lib.isDeletionReady({ ...ok, typed: "   ", phrase: "" }), false);
    });
  });
});

suite("what the screen says afterwards: one true sentence per verified fact", () => {
  const result = (over = {}) => ({
    ok: true,
    kind: "batch",
    summary: { kind: "batch", fingerprint: FP, rows_deleted: 365, tables: 15, orders: 25, customers_deleted: 19, customers_kept: 0, accounts_deleted: 0, revenue_minor: "10633400", cost_minor: "9134600", profit_minor: "1498800", points_removed: "10632", ...over.summary },
    deleted: [],
    verification: {
      rows_match_preview: true, selected_rows_remaining: 0, new_orphans: 0, guards_restored: true, unrelated_unchanged: true, unrelated_tables_checked: ["a", "b", "c"], kept_profiles: [],
      reporting: { before: {}, removed: {}, after: {} }, ...over.verification,
    },
  });

  it("states the counts, the money removed and every check the database made", () => {
    const { message, details } = lib.describeResult(result());
    assert.match(message, /permanently deleted and the result was verified/);
    const text = details.join("\n");
    assert.match(text, /365 rows were permanently deleted from 15 tables, in one step: all of it or none of it\./);
    assert.match(text, /25 orders, 19 customer profiles and 0 sign-in accounts were removed\./);
    assert.match(text, /Reported revenue removed: QAR 106,334\.00\. Direct costs removed: QAR 91,346\.00\. Profit removed: QAR 14,988\.00\. Loyalty points removed: 10,632\./);
    assert.match(text, /exactly the number of rows the preview promised/);
    assert.match(text, /No orphaned record was created/);
    assert.match(text, /Every unrelated record and loyalty balance is identical to what it was before \(3 tables compared\)/);
    assert.match(text, /switched back on/);
    assert.match(text, /reporting totals add up/);
    assert.match(text, /One audit entry was added\. It holds identifiers and counts only/);
    assert.doesNotMatch(text, /sessions that were already issued/, "no account was deleted, so nothing is said about sessions");
  });

  it("says the singular where there is one, and mentions profiles that stay and the sessions of deleted accounts", () => {
    const { details } = lib.describeResult(result({
      summary: { rows_deleted: 1, tables: 1, orders: 1, customers_deleted: 1, customers_kept: 2, accounts_deleted: 1 },
      verification: { kept_profiles: [{ code: "C-2611-00007", balance_before: 1010, awards_removed: 1000, balance_after: 10 }] },
    }));
    const text = details.join("\n");
    assert.match(text, /1 row was permanently deleted from 1 table,/);
    assert.match(text, /1 order, 1 customer profile and 1 sign-in account were removed\./);
    assert.match(text, /2 customer profiles stay because other records use them/);
    assert.match(text, /C-2611-00007 stays: balance 1,010 before, 1,000 imported points removed, 10 after\./);
    assert.match(text, /Sign-in sessions that were already issued stay valid until they expire/);
  });

  it("never claims a check the database did not report (a false flag removes its sentence)", () => {
    const text = lib.describeResult(result({ verification: { rows_match_preview: false, new_orphans: 3, guards_restored: false, unrelated_unchanged: false } })).details.join("\n");
    assert.doesNotMatch(text, /exactly the number of rows the preview promised/);
    assert.doesNotMatch(text, /No orphaned record was created/);
    assert.doesNotMatch(text, /switched back on/);
    assert.doesNotMatch(text, /Every unrelated record/);
  });

  it("minorOf reads numbers and the database's bigint strings, and nothing else", () => {
    assert.equal(lib.minorOf(5), 5);
    assert.equal(lib.minorOf("10633400"), 10633400);
    for (const bad of [null, undefined, "x", {}, NaN, Infinity]) assert.equal(lib.minorOf(bad), 0, String(bad));
  });
});
