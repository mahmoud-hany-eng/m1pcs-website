/** A carrier or tracking link as staff entered it: a link only when it is a plain http(s) address, otherwise the text itself. Never a script or any other scheme. */
export function carrierDisplay(carrier: string | null): { text: string; href: string | null } | null {
  const text = (carrier ?? "").trim();
  if (!text) return null;
  try {
    const url = new URL(text);
    if (url.protocol === "https:" || url.protocol === "http:") return { text: url.host + (url.pathname === "/" ? "" : url.pathname), href: url.toString() };
  } catch {
    /* not an address: shown as text */
  }
  return { text, href: null };
}
