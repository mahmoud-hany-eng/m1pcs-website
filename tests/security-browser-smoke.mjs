// Runs only against the isolated localhost production build in CI.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import process from "node:process";
import { setTimeout } from "node:timers/promises";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.M1_PLAYWRIGHT_PATH);
const origin = "http://127.0.0.1:3100";
let ready = false;
for (let attempt = 0; attempt < 60; attempt++) {
  try { if ((await fetch(origin)).ok) { ready = true; break; } } catch {}
  await setTimeout(1000);
}
assert.ok(ready, "Local production server did not start");
for (const route of ["/", "/build-my-pc", "/contact", "/how-it-works", "/completed-builds", "/products", "/guides", "/policies", "/robots.txt", "/sitemap.xml"]) {
  const response = await fetch(origin + route);
  assert.equal(response.status, 200, route);
  assert.equal(response.headers.get("x-frame-options"), "DENY", route);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff", route);
  assert.equal(response.headers.get("x-powered-by"), null, route);
  assert.match(response.headers.get("content-security-policy") ?? "", /script-src 'self' 'unsafe-inline'/, route);
  assert.equal(response.headers.get("x-robots-tag"), null, route);
}
const browser = await chromium.launch({ channel: "chrome", args: ["--enable-unsafe-swiftshader", "--use-gl=angle", "--use-angle=swiftshader"] });
try {
  const context = await browser.newContext({ viewport: {width: 1440, height: 900} });
  await context.addInitScript(() => {
    window.m1Violations = [];
    window.addEventListener("securitypolicyviolation", (e) => {
      if (e.disposition === "enforce") window.m1Violations.push(e.effectiveDirective);
    });
    const original = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (this.href.startsWith("https://wa.me/")) { window.m1QuoteLink = this.href; return; }
      return original.call(this);
    };
  });
  // No external services or real messages are contacted.
  await context.route("**/*", (route) => route.request().url().startsWith(origin + "/") ? route.continue() : route.abort());
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  async function visit(route) {
    const response = await page.goto(origin + route);
    assert.equal(response.status(), 200, route);
    await page.locator("main").waitFor();
  }
  async function checkPage() {
    assert.deepEqual(await page.evaluate(() => window.m1Violations), []);
    assert.deepEqual(errors, []);
  }
  for (const route of ["/", "/products", "/completed-builds", "/guides", "/policies"]) {
    await visit(route);
    await checkPage();
  }
  await visit("/how-it-works");
  const webgl = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    return !!(canvas.getContext("webgl2") || canvas.getContext("webgl"));
  });
  if (webgl) {
    await page.locator("canvas").first().waitFor({timeout: 30000});
  } else {
    console.log("WebGL unavailable: hardware rendering requires manual preview review.");
  }
  await checkPage();
  await visit("/build-my-pc?category=constructor");
  await page.locator("#quote-category").waitFor();
  await page.getByRole("button", {name:"Build a Complete PC"}).click();
  assert.equal(await page.locator("#quote-category").inputValue(), "Complete Custom PC");
  await page.locator("#quote-category").selectOption("Other Tech Product");
  await page.locator("#fullName").fill("Synthetic Customer");
  await page.locator("#mobile").fill("00000000");
  await page.locator("#budget").fill("100");
  await page.getByRole("radio", {name:"Find me the best deal available"}).click();
  await page.getByRole("textbox", {name:/What product are you looking for/}).fill("Synthetic test product");
  await page.locator("form button[type=submit]").click();
  await page.getByRole("heading", {name:"WhatsApp should now be open"}).waitFor();
  const link = new URL(await page.evaluate(() => window.m1QuoteLink));
  assert.equal(link.hostname, "wa.me");
  assert.match(link.searchParams.get("text"), /Synthetic test product/);
  await checkPage();
  await visit("/contact");
  await page.locator("#complaint-name").fill("Synthetic Customer");
  await page.locator("#complaint-phone").fill("00000000");
  await page.locator("#complaint-email").fill("test@example.invalid");
  await page.locator("#complaint-subject").fill("Synthetic complaint");
  await page.locator("#complaint-details").fill("Local smoke test only");
  assert.equal(await page.locator("form").evaluate((form) => form.checkValidity()), true);
  await checkPage();
  console.log("Local HTTP headers, routes, hydration, quote handoff and complaint form smoke checks passed.");
} finally {
  await browser.close();
}
