/**
 * The intake address an adapter or the extension may send to: this machine only, with no credential in
 * the address (REQ-025). A machine elsewhere reaches its own loopback through a tunnel.
 */
export function loopbackIntake(address: string): { ok: true; url: string } | { ok: false; reason: string } {
  let u: URL;
  try { u = new URL(address); } catch { return { ok: false, reason: "not an address" }; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, reason: "only http or https" };
  if (u.username || u.password) return { ok: false, reason: "a credential in an address" };
  if (u.search || u.hash) return { ok: false, reason: "a query or fragment in an address" };
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") return { ok: false, reason: "not a loopback address" };
  return { ok: true, url: `${u.protocol}//${u.host}` };
}
