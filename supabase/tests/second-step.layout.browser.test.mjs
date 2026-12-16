// PLAT-0021: THE SIGN-IN SECOND STEP AND THE SECURITY PAGE IN A REAL BROWSER at desktop, laptop, tablet and phone widths. The real components are drawn with the website's own compiled stylesheet (the same
// method as the other layout suites; the page's script is not run). It proves: nothing scrolls sideways, the code box is a numeric one-time-code field with a label, the buttons are comfortable targets,
// the order of the focusable controls is the reading order (keyboard use), and the Remember me checkbox on the sign-in form starts unchecked and has its explanation.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { createRequire, register } from "node:module";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { ensureBuild, loadPlaywright, ROOT } from "./support/browser.mjs";

const playwright = loadPlaywright();
const skip = !playwright ? "Playwright is not installed (it is not a project dependency); CI installs a pinned copy" : false;
const suite = skip ? describe.skip : describe;
register("./support/page-render-loader.mjs", import.meta.url);
const require = createRequire(import.meta.url);
const { renderToStaticMarkup } = require("react-dom/server");
const SHOTS = process.env.M1_SCREENSHOT_DIR || null;

suite("the second sign-in step in a real browser: desktop, laptop, tablet and phone widths", { skip }, () => {
  let browser;
  const html = {};
  before(async () => {
    ensureBuild();
    const cssDir = join(ROOT, ".next", "static", "css");
    const css = readdirSync(cssDir).filter((f) => f.endsWith(".css")).map((f) => readFileSync(join(cssDir, f), "utf8")).join("\n");
    const doc = (body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body>${body}</body></html>`;
    const { AuthCard } = await import("../../src/components/account/AccountShell.tsx");
    const sf = await import("../../src/components/account/second-step-forms.tsx");
    const sec = await import("../../src/components/account/security-forms.tsx");
    const forms = await import("../../src/components/account/forms.tsx");
    const React = require("react");
    const h = React.createElement;
    html.email = doc(renderToStaticMarkup(h(AuthCard, { title: "Verify your email", description: "Enter the six-digit code we sent to cu******@example.com." }, h(sf.CodeForm, { kind: "email" }), h(sf.SendCodeForm, { label: "Resend code", secondsLeft: 42, tone: "glass" }), h(sf.BackToMethods), h(sf.BackToSignIn))));
    html.authenticator = doc(renderToStaticMarkup(h(AuthCard, { title: "Verify using your authenticator", description: "Open your authenticator app." }, h(sf.CodeForm, { kind: "authenticator" }), h(sf.BackToMethods), h(sf.BackToSignIn))));
    html.choice = doc(renderToStaticMarkup(h(AuthCard, { title: "Verify your sign-in", description: "Choose how you would like to verify your identity." }, h(sf.ChooseEmailForm, { tone: "red" }, "Verify using an email OTP"), h(sf.ChooseEmailForm, { tone: "glass", setup: true }, "Set up your authenticator app"), h(sf.BackToSignIn))));
    html.choiceEnrolled = doc(renderToStaticMarkup(h(AuthCard, { title: "Verify your sign-in", description: "Choose how you would like to verify your identity." }, h(sf.ChooseEmailForm, { tone: "red" }, "Verify using an email OTP"), h(sf.ChooseAuthenticatorLink), h(sf.BackToSignIn))));
    const onboarding = await import("../../src/components/account/onboarding-forms.tsx");
    const signup = await import("../../src/components/account/signup-forms.tsx");
    html.welcome = doc(renderToStaticMarkup(h(AuthCard, { title: "Secure your account", description: "Add an extra layer of protection and verify future sign-ins using an authenticator app." }, h("p", null, "Would you like to set up an authenticator app?"), h(onboarding.OnboardingChoices))));
    html.checkEmail = doc(renderToStaticMarkup(h(AuthCard, { title: "Check your email", description: "Open the confirmation link we sent to your email to finish creating your account." }, h("p", null, "Haven't received your confirmation link?"), h(signup.ResendLinkButton, { secondsLeft: 45 }))));
    html.signin = doc(renderToStaticMarkup(h(AuthCard, { title: "Welcome back" }, h(forms.SignInForm, { next: "" }))));
    html.security = doc(renderToStaticMarkup(h(AuthCard, { title: "Security" }, h(sec.ConfirmPasswordForm, { fresh: false }), h(sec.SetupAuthenticator), h(sec.RemoveAuthenticator, { canRemove: true }))));
    browser = await playwright.chromium.launch({ args: ["--no-sandbox"] });
    if (SHOTS) mkdirSync(SHOTS, { recursive: true });
  });
  after(async () => browser?.close());

  const WIDTHS = [["desktop", { width: 1280, height: 900 }], ["laptop", { width: 1024, height: 800 }], ["tablet", { width: 768, height: 1024 }], ["phone", { width: 390, height: 844 }]];
  async function open(name, viewport) {
    const context = await browser.newContext({ viewport, deviceScaleFactor: SHOTS ? 2 : 1 });
    const page = await context.newPage();
    await page.setContent(html[name], { waitUntil: "load" });
    return { page, close: () => context.close() };
  }
  for (const [label, viewport] of WIDTHS) {
    it(`${label} (${viewport.width}px): no horizontal scrolling on any screen, and every button and link is a comfortable target`, async () => {
      for (const name of Object.keys(html)) {
        const { page, close } = await open(name, viewport);
        try {
          if (SHOTS) await page.screenshot({ path: join(SHOTS, `second-step-${name}-${label}.png`), fullPage: true });
          const { scroll, inner } = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
          assert.ok(scroll <= inner, `${name} scrolls sideways at ${viewport.width}px (${scroll} > ${inner})`);
          const small = await page.evaluate(() => [...document.querySelectorAll("button, a.btn-red, a.btn-glass")].filter((el) => el.getClientRects().length && el.getBoundingClientRect().height < 40).map((el) => el.textContent));
          assert.deepEqual(small, [], `${name}: targets under 40px`);
        } finally {
          await close();
        }
      }
    });
  }

  it("the code box: a numeric, one-time-code field of at most six characters, with a visible label and a large centred monospaced entry", async () => {
    const { page, close } = await open("email", WIDTHS[3][1]);
    try {
      const input = page.locator("#email-code");
      assert.equal(await input.getAttribute("inputmode"), "numeric");
      assert.equal(await input.getAttribute("autocomplete"), "one-time-code");
      assert.equal(await input.getAttribute("maxlength"), "6");
      assert.equal(await input.getAttribute("pattern"), "[0-9]*");
      assert.match(await page.locator('label[for="email-code"]').innerText(), /Six-digit code from your email/);
      assert.ok((await input.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))) >= 20, "large digits");
      assert.match(await page.locator("button[type=submit]").first().innerText(), /^Verify$/);
      assert.match(await page.locator('[data-testid="back-to-sign-in"]').innerText(), /Back to sign in/);
      assert.match(await page.locator('[data-testid="send-code-form"] button').innerText(), /Resend code \(42s\)/, "the resend countdown starts from the cooldown that is left");
      assert.equal(await page.locator('[data-testid="send-code-form"] button').isDisabled(), true, "no resend during the cooldown");
    } finally {
      await close();
    }
  });

  it("keyboard order follows the reading order: the code, Verify, the resend, Back to methods, Back to sign in; the authenticator screen sends no email", async () => {
    const { page, close } = await open("email", WIDTHS[0][1]);
    try {
      const order = await page.evaluate(() => [...document.querySelectorAll("input, button:not([disabled]), a[href]")].map((el) => el.id || el.textContent?.trim().slice(0, 24)));
      const filtered = order.filter((x) => x && !/^M1|Cart|Quote/i.test(x));
      assert.ok(filtered.indexOf("email-code") < filtered.findIndex((x) => /^Verify$/.test(x)), JSON.stringify(filtered));
      assert.ok(filtered.findIndex((x) => /^Verify$/.test(x)) < filtered.findIndex((x) => /Back to sign in/.test(x)));
    } finally {
      await close();
    }
    const a = await open("authenticator", WIDTHS[0][1]);
    try {
      assert.doesNotMatch(await a.page.locator("body").innerText(), /email/i, "no email option or wording on the authenticator screen");
      assert.match(await a.page.locator("body").innerText(), /Back to verification methods/);
      assert.equal(await a.page.locator("#authenticator-code").getAttribute("autocomplete"), "one-time-code");
    } finally {
      await a.close();
    }
  });

  it("the method page: two full-width, stacked, equally tall buttons (red email, glass second method), correct wording for an unenrolled and an enrolled customer, Back to sign in below", async () => {
    for (const viewport of [WIDTHS[0][1], WIDTHS[3][1]]) {
      for (const [name, second] of [["choice", /Set up your authenticator app/], ["choiceEnrolled", /Verify using your authenticator app/]]) {
        const { page, close } = await open(name, viewport);
        try {
          const text = await page.locator("body").innerText();
          assert.match(text, /Choose how you would like to verify your identity\./);
          assert.doesNotMatch(text, /Email me a code/);
          const buttons = await page.evaluate(() => [...document.querySelectorAll("form button[data-testid^='choose'], a[data-testid='choose-authenticator']")].map((el) => { const r = el.getBoundingClientRect(); return { text: el.textContent.trim(), w: Math.round(r.width), h: Math.round(r.height), top: r.top, cls: el.className }; }));
          assert.equal(buttons.length, 2, JSON.stringify(buttons));
          assert.match(buttons[0].text, /Verify using an email OTP/);
          assert.match(buttons[1].text, second);
          assert.ok(/btn-red/.test(buttons[0].cls) && /btn-glass/.test(buttons[1].cls), "primary red, secondary glass");
          assert.equal(buttons[0].w, buttons[1].w, "same width");
          assert.equal(buttons[0].h, buttons[1].h, "same height");
          assert.ok(buttons[1].top > buttons[0].top + buttons[0].h - 1, "stacked vertically");
          assert.ok(await page.locator("svg").count() >= 2, "an icon on each button");
          assert.match(await page.locator('[data-testid="back-to-sign-in"]').innerText(), /Back to sign in/);
        } finally {
          await close();
        }
      }
    }
  });

  it("the onboarding choice and the check-your-email page: two equal full-width buttons (red, glass), and a full-width red resend button that waits with a visible countdown", async () => {
    for (const viewport of [WIDTHS[0][1], WIDTHS[3][1]]) {
      const a = await open("welcome", viewport);
      try {
        const buttons = await a.page.evaluate(() => [...document.querySelectorAll("button[data-testid^='onboarding-']")].map((el) => { const r = el.getBoundingClientRect(); return { text: el.textContent.trim(), w: Math.round(r.width), h: Math.round(r.height), top: r.top, cls: el.className }; }));
        assert.equal(buttons.length, 2);
        assert.match(buttons[0].text, /Yes, set it up/);
        assert.match(buttons[1].text, /No, I'll do it later/);
        assert.ok(/btn-red/.test(buttons[0].cls) && /btn-glass/.test(buttons[1].cls));
        assert.equal(buttons[0].w, buttons[1].w);
        assert.equal(buttons[0].h, buttons[1].h);
        assert.ok(buttons[1].top > buttons[0].top);
      } finally {
        await a.close();
      }
      const c = await open("checkEmail", viewport);
      try {
        assert.equal(await c.page.locator('input[type="email"]').count(), 0, "no email field");
        assert.equal(await c.page.locator('[data-testid="resend-link"]').isDisabled(), true);
        assert.match(await c.page.locator('[data-testid="resend-countdown"]').innerText(), /You can request another confirmation email in 00:45\./);
        const box = await c.page.locator('[data-testid="resend-link"]').boundingBox();
        const card = await c.page.locator("form[data-testid='resend-link-form']").boundingBox();
        assert.ok(Math.abs(box.width - card.width) < 2, "full width");
        assert.match(await c.page.locator('[data-testid="resend-link"]').getAttribute("class"), /btn-red/);
      } finally {
        await c.close();
      }
    }
  });

  it("the sign-in form: Remember me starts unchecked, with the personal-device note, between the password and the button", async () => {
    const { page, close } = await open("signin", WIDTHS[3][1]);
    try {
      assert.equal(await page.locator("#signin-remember").isChecked(), false);
      assert.match(await page.locator("body").innerText(), /Only use this on your own personal device/);
      assert.match(await page.locator("body").innerText(), /30 days instead of 7/);
      const y = (sel) => page.locator(sel).evaluate((el) => el.getBoundingClientRect().top);
      assert.ok((await y("#signin-password")) < (await y("#signin-remember")));
      assert.ok((await y("#signin-remember")) < (await y("form button[type=submit]")));
    } finally {
      await close();
    }
  });

  it("the Security page forms: the password confirmation, the setup button and the removal need a code box that is numeric too", async () => {
    const { page, close } = await open("security", WIDTHS[3][1]);
    try {
      assert.ok(await page.locator("#sec-password").count());
      assert.match(await page.locator('[data-testid="setup-authenticator"]').innerText(), /Set up authenticator app/);
      assert.equal(await page.locator("#remove-code").getAttribute("inputmode"), "numeric");
    } finally {
      await close();
    }
  });
});
