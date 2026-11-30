// The Customers and Orders pages in a REAL browser with their REAL client code. No bundler, no jsdom, no Next.js server (the staff area needs a real second factor, so it cannot be reached through a login).
//
// What runs in the browser: the website's own TypeScript, transpiled on request (types stripped, JSX compiled, imports pointed at the files) and loaded as native ES modules with React 19 from node_modules:
// the REAL page functions (src/app/admin/customers/page.tsx, orders/page.tsx), the real DataTable and every real client component (the selection store, the boxes, the bar, the dialog and its form).
// What is stood in, because it needs a running Next.js server: next/link (a link that navigates without reloading, like Next's soft navigation, so module state survives it; a plain form still reloads the page,
// as it does in the site), next/navigation (refresh re-renders the page), the staff session, and the server actions.
//
// The data and the actions are REAL: the browser sends every api call and every server action to this process (POST /rpc), which runs the real database functions on the local PostgreSQL (the real migrations,
// the DEV-only SQL installed as on DEV) and the real src/lib/staff/synthetic-actions.ts, exactly as the gateway would. So a deletion pressed in the browser really deletes rows, and the tests then read the database.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { ROOT } from "./browser.mjs";

const require = createRequire(import.meta.url);
const ts = require("typescript");
const SRC = join(ROOT, "src");
const NM = join(ROOT, "node_modules");
const cjs = (file) => readFileSync(join(NM, file), "utf8");

/** Wraps a CommonJS build as an ES module. `requires` maps require() names to the URLs of the modules that provide them. */
function esmWrapper(source, requires, names) {
  const imports = Object.values(requires).map((url, i) => `import dep${i} from "${url}";`).join("\n");
  const table = Object.keys(requires).map((name, i) => `${JSON.stringify(name)}: dep${i}`).join(", ");
  return `${imports}
const module = { exports: {} };
const process = { env: { NODE_ENV: "development" } };
const require = (name) => ({ ${table} })[name];
(function (module, exports, require, process) {
${source}
})(module, module.exports, require, process);
const api = module.exports;
export default api;
${names.length ? `export const { ${names.join(", ")} } = api;` : ""}
`;
}
const IDENT = /^[A-Za-z_$][\w$]*$/;
const keysOf = (name) => Object.keys(require(name)).filter((k) => IDENT.test(k) && k !== "default");

function vendor(path) {
  switch (path) {
    case "/vendor/react.js":
      return esmWrapper(cjs("react/cjs/react.development.js"), {}, keysOf("react"));
    case "/vendor/jsx-runtime.js":
      return esmWrapper(cjs("react/cjs/react-jsx-runtime.development.js"), { react: "/vendor/react.js" }, ["Fragment", "jsx", "jsxs"]);
    case "/vendor/scheduler.js":
      return esmWrapper(cjs("scheduler/cjs/scheduler.development.js"), {}, []);
    case "/vendor/react-dom.js":
      return esmWrapper(cjs("react-dom/cjs/react-dom.development.js"), { react: "/vendor/react.js" }, keysOf("react-dom"));
    case "/vendor/react-dom-client.js":
      return esmWrapper(cjs("react-dom/cjs/react-dom-client.development.js"), { react: "/vendor/react.js", "react-dom": "/vendor/react-dom.js", scheduler: "/vendor/scheduler.js" }, ["createRoot", "hydrateRoot"]);
    default:
      return null;
  }
}

// ---- the stand-ins the browser loads instead of the modules that need a server -------------------------------------------------------------------------------
const STUB_SOURCES = {
  "/stubs/empty.js": "export {};",
  "/stubs/node-crypto.js": "export const randomUUID = () => crypto.randomUUID();",
  "/stubs/next-link.js": `import { createElement } from "react";
export default function Link({ href, children, prefetch, replace, scroll, onClick, ...rest }) {
  const url = typeof href === "string" ? href : (href?.pathname ?? "");
  return createElement("a", { href: url, ...rest, onClick: (event) => {
    onClick?.(event);
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || !url.startsWith("/admin")) return;
    event.preventDefault();
    window.__navigate(url);
  } }, children);
}`,
  "/stubs/next-navigation.js": `export const useRouter = () => ({ refresh: () => window.__refresh(), push: (url) => window.__navigate(url), replace: (url) => window.__navigate(url), back: () => history.back() });
export const usePathname = () => location.pathname;
export const useSearchParams = () => new URLSearchParams(location.search);
export const redirect = (url) => { throw new Error("redirect " + url); };
export const notFound = () => { throw new Error("not found"); };`,
  "/stubs/gateway.js": `export class StaffOperationError extends Error { constructor(message) { super(message); this.name = "StaffOperationError"; } }
export class StaffUnavailableError extends Error { constructor(message) { super(message); this.name = "StaffUnavailableError"; } }
export class StaffPermissionError extends Error {}
export class StaffOutcomeUnknownError extends Error {}
export const UNEXPECTED = "Something went wrong. Nothing was changed.";`,
  "/stubs/session.js": `export async function requireStaff() {
  const context = window.__CTX__;
  return { staff: context.staff, api: context.api, can: (permission) => context.permissions.has(permission) };
}`,
  "/stubs/synthetic-actions.js": `const rpc = (name, args) => window.__rpc("action", name, args);
export const previewSelectionAction = (customers, orders) => rpc("previewSelectionAction", [customers, orders]);
export const resolveMatchingAction = (kind, filters) => rpc("resolveMatchingAction", [kind, filters]);
export const deleteSelectionAction = (previous, formData) => rpc("deleteSelectionAction", [[...formData.entries()].filter(([, value]) => typeof value === "string")]);
export const deleteTestCustomerAction = async () => ({ status: "idle" });
export const deleteImportBatchAction = async () => ({ status: "idle" });`,
};
const STUBBED = new Map([
  ["next/link", "/stubs/next-link.js"],
  ["next/navigation", "/stubs/next-navigation.js"],
  ["server-only", "/stubs/empty.js"],
  ["node:crypto", "/stubs/node-crypto.js"],
  ["@/lib/staff/session", "/stubs/session.js"],
  ["@/lib/staff/gateway", "/stubs/gateway.js"],
  ["@/lib/staff/synthetic-actions", "/stubs/synthetic-actions.js"],
]);
const STUBBED_FILES = new Map([
  [join(SRC, "lib/staff/session.ts"), "/stubs/session.js"],
  [join(SRC, "lib/staff/gateway.ts"), "/stubs/gateway.js"],
  [join(SRC, "lib/staff/synthetic-actions.ts"), "/stubs/synthetic-actions.js"],
]);

const isFile = (p) => existsSync(p) && statSync(p).isFile();
function fileOf(base) {
  for (const candidate of [`${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx"), base]) if (isFile(candidate)) return candidate;
  return null;
}
const isServerActions = (text) => /^(?:\s*(?:\/\/[^\n]*\n|\/\*[\s\S]*?\*\/))*\s*["']use server["']/.test(text);
const urlOf = (file) => `/src/${relative(SRC, file).replaceAll("\\", "/")}`;

/** Where an import written in `fromFile` is served from. Bare names (react, ...) stay as they are: the page's import map answers them. */
function target(spec, fromFile) {
  if (STUBBED.has(spec)) return STUBBED.get(spec);
  let file = null;
  if (spec.startsWith("@/")) file = fileOf(join(SRC, spec.slice(2)));
  else if (spec.startsWith("./") || spec.startsWith("../")) file = fileOf(join(dirname(fromFile), spec));
  else return spec;
  if (!file) throw new Error(`cannot resolve ${spec} from ${fromFile}`);
  if (STUBBED_FILES.has(file)) return STUBBED_FILES.get(file);
  // A server-action module is never run in the browser: the forms get functions with the same names that answer "nothing happened".
  if (isServerActions(readFileSync(file, "utf8"))) return `/action-stub${urlOf(file)}`;
  return urlOf(file);
}

function appModule(urlPath) {
  const file = join(SRC, urlPath.replace(/^\/src\//, ""));
  if (!isFile(file)) return null;
  const js = ts.transpileModule(readFileSync(file, "utf8"), {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  return js.replace(/(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])([^"']+)\2/g, (whole, lead, quote, spec) => {
    const to = target(spec, file);
    return to === spec ? whole : `${lead}${quote}${to}${quote}`;
  });
}
function actionStub(urlPath) {
  const file = join(SRC, urlPath.replace(/^\/action-stub\/src\//, ""));
  if (!isFile(file)) return null;
  const names = [...readFileSync(file, "utf8").matchAll(/^export\s+async\s+function\s+(\w+)/gm)].map((m) => m[1]);
  return names.map((n) => `export const ${n} = async () => ({ status: "idle" });`).join("\n") || "export {};";
}

const BOOT = (env) => `
window.process = { env: ${JSON.stringify(env)} };
window.__errors = [];
window.addEventListener("error", (e) => window.__errors.push(String(e.message)));
window.addEventListener("unhandledrejection", (e) => window.__errors.push(String(e.reason && e.reason.message || e.reason)));
const { createElement } = await import("react");
const { createRoot } = await import("react-dom/client");
const { StaffOperationError } = await import("/stubs/gateway.js");
window.__rpc = async (kind, name, args) => {
  const response = await fetch("/rpc", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ kind, name, args }) });
  const answer = await response.json();
  if (answer.error) throw new StaffOperationError(answer.error);
  return answer.value;
};
const context = await (await fetch("/ctx")).json();
window.__CTX__ = {
  staff: { email: context.email },
  permissions: new Set(context.permissions),
  api: new Proxy({}, { get: (_, name) => (...args) => window.__rpc("api", String(name), args) }),
};
const pages = {
  customers: await import("/src/app/admin/customers/page.tsx"),
  orders: await import("/src/app/admin/orders/page.tsx"),
};
const root = createRoot(document.getElementById("root"));
let version = 0;
async function render() {
  const which = location.pathname.startsWith("/admin/orders") ? "orders" : "customers";
  const searchParams = Object.fromEntries(new URLSearchParams(location.search));
  const mine = ++version;
  const element = await pages[which].default({ searchParams: Promise.resolve(searchParams) });
  if (mine === version) root.render(element);
}
window.__refresh = () => render();
window.__navigate = (url) => { history.pushState({}, "", url); return render(); };
window.addEventListener("popstate", () => render());
await render();
window.__ready = true;
`;

/**
 * Starts the server for one database. `env` is what the page sees as process.env (the website's gate), `api` answers api calls, `actions` is the real server-actions module,
 * and `install(perms)` makes the staff context the real actions see. Returns { base, close }.
 */
export async function startSelectionServer({ css, env, permissions, email = "owner@example.test", api, actions, installStaff }) {
  const importMap = JSON.stringify({
    imports: { react: "/vendor/react.js", "react/jsx-runtime": "/vendor/jsx-runtime.js", "react-dom": "/vendor/react-dom.js", "react-dom/client": "/vendor/react-dom-client.js" },
  });
  const host = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Staff</title>
<style>${css}</style><script type="importmap">${importMap}</script></head><body><div id="root"></div><script type="module" src="/boot.js"></script></body></html>`;
  const requests = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const send = (type, body, status = 200) => res.writeHead(status, { "content-type": type }).end(body);
    try {
      if (req.method === "POST" && url.pathname === "/rpc") {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const { kind, name, args } = JSON.parse(raw);
        requests.push({ kind, name });
        try {
          if (kind === "api") {
            if (typeof api[name] !== "function") throw new Error(`no api method ${name}`);
            return send("application/json", JSON.stringify({ value: await api[name](...args) }));
          }
          installStaff();
          if (name === "deleteSelectionAction") {
            const data = new FormData();
            for (const [k, v] of args[0]) data.append(k, v);
            return send("application/json", JSON.stringify({ value: await actions.deleteSelectionAction({ status: "idle" }, data) }));
          }
          return send("application/json", JSON.stringify({ value: await actions[name](...args) }));
        } catch (error) {
          return send("application/json", JSON.stringify({ error: String(error?.message ?? error) }));
        }
      }
      if (url.pathname === "/ctx") return send("application/json", JSON.stringify({ email, permissions: [...permissions] }));
      if (url.pathname === "/boot.js") return send("text/javascript", BOOT(env));
      if (url.pathname.startsWith("/vendor/")) {
        const body = vendor(url.pathname);
        return body === null ? send("text/plain", "not found", 404) : send("text/javascript", body);
      }
      if (url.pathname.startsWith("/stubs/")) return STUB_SOURCES[url.pathname] ? send("text/javascript", STUB_SOURCES[url.pathname]) : send("text/plain", "not found", 404);
      if (url.pathname.startsWith("/action-stub/")) {
        const body = actionStub(url.pathname);
        return body === null ? send("text/plain", "not found", 404) : send("text/javascript", body);
      }
      if (url.pathname.startsWith("/src/")) {
        const body = appModule(url.pathname);
        return body === null ? send("text/plain", "not found", 404) : send("text/javascript", body);
      }
      if (url.pathname.startsWith("/admin")) return send("text/html", host);
      return send("text/plain", "not found", 404);
    } catch (error) {
      return send("text/plain", String(error?.stack ?? error), 500);
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { base: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise((resolve) => server.close(resolve)) };
}

/** The compiled stylesheet of the production build (so the pages are drawn with the website's own CSS). */
export function builtCss() {
  const dir = join(ROOT, ".next", "static", "css");
  return readdirSync(dir).filter((f) => f.endsWith(".css")).map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
}
