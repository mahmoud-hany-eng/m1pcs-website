import type { NextConfig } from "next";

const baselineCsp = [
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
];

// Static Next.js pages contain inline bootstrap and hydration scripts.
// Do not add unsafe-eval to production or switch to per-request nonces
// without a separate rendering/performance and browser compatibility review.
const nextConfig: NextConfig = {
  reactStrictMode: true,
  experimental: {
    // A PDF receipt (up to 4 MB) is uploaded through a server action. The default limit is 1 MB; 4.5 MB is the most the hosting platform accepts
    // in one request anyway, so this raises nothing beyond what the platform already allows.
    serverActions: { bodySizeLimit: "4.5mb" },
  },
  poweredByHeader: false,
  images: {
    remotePatterns: [],
    dangerouslyAllowSVG: false,
  },
  async headers() {
    const preview = process.env.VERCEL_ENV === "preview";
    const development = process.env.NODE_ENV === "development";
    const policy = [...baselineCsp];
    // The Vercel Preview toolbar may load its own scripts. Keep the
    // enforced baseline there; exercise the production script policy in CI.
    if (!development && !preview) {
      policy.push("script-src 'self' 'unsafe-inline'");
    }
    const headers = [
      { key: "Content-Security-Policy", value: policy.join("; ") },
      { key: "X-Frame-Options", value: "DENY" },
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
      { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()" },
    ];
    if (preview) {
      headers.push({ key: "X-Robots-Tag", value: "noindex, nofollow" });
      // Diagnostics only; no external report collector or customer data.
      headers.push({
        key: "Content-Security-Policy-Report-Only",
        value: [...baselineCsp, "script-src 'self'"].join("; "),
      });
    }
    // HTTPS/HSTS is managed at the hosting layer; verify on the live domain
    // rather than enabling subdomain or preload commitments in application code.
    return [{ source: "/:path*", headers }];
  },
};

export default nextConfig;
