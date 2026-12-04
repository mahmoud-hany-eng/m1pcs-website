import assert from "node:assert/strict";
import test from "node:test";
import process from "node:process";
import config from "../next.config.ts";

test("production hardening and preview isolation", async () => {
  const original = { NODE_ENV: process.env.NODE_ENV, VERCEL_ENV: process.env.VERCEL_ENV };
  try {
    assert.equal(config.poweredByHeader, false);
    assert.equal(config.images.dangerouslyAllowSVG, false);
    assert.deepEqual(config.images.remotePatterns, []);
    for (const [nodeEnv, vercelEnv] of [["production", "production"], ["production", "preview"], ["development", undefined], ["production", undefined]]) {
      process.env.NODE_ENV = nodeEnv;
      if (vercelEnv === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = vercelEnv;
      const rules = await config.headers();
      assert.equal(rules[0].source, "/:path*");
      const h = Object.fromEntries(rules[0].headers.map(({key,value}) => [key.toLowerCase(),value]));
      assert.equal(h["x-frame-options"], "DENY");
      assert.equal(h["x-content-type-options"], "nosniff");
      assert.equal(h["referrer-policy"], "strict-origin-when-cross-origin");
      assert.match(h["permissions-policy"], /camera=\(\), microphone=\(\), geolocation=\(\)/);
      for (const directive of ["base-uri 'self'", "object-src 'none'", "frame-ancestors 'none'", "form-action 'self'"]) assert.ok(h["content-security-policy"].includes(directive));
      assert.ok(!h["content-security-policy"].includes("unsafe-eval"));
      if (vercelEnv === "preview") {
        assert.equal(h["x-robots-tag"], "noindex, nofollow");
        assert.match(h["content-security-policy-report-only"], /script-src 'self'/);
      } else {
        assert.equal(h["x-robots-tag"], undefined);
        assert.equal(h["content-security-policy-report-only"], undefined);
        if (nodeEnv === "production") assert.match(h["content-security-policy"], /script-src 'self' 'unsafe-inline'/);
      }
    }
  } finally {
    for (const [key,value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
