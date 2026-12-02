import { isValidEmailSyntax, type VerifyResult } from "./emails";

const DISPOSABLE = new Set([
  "mailinator.com", "guerrillamail.com", "10minutemail.com", "tempmail.com", "temp-mail.org",
  "yopmail.com", "trashmail.com", "sharklasers.com", "getnada.com", "throwawaymail.com",
  "dispostable.com", "maildrop.cc", "fakeinbox.com", "mailnesia.com", "tempr.email",
  "discard.email", "mohmal.com", "emailondeck.com", "mintemail.com", "moakt.com",
]);

const SHARED = new Set([
  "info", "admin", "support", "sales", "contact", "hello", "office", "noreply", "no-reply",
  "postmaster", "webmaster", "billing", "help", "team", "hr", "jobs", "careers", "marketing",
  "press", "abuse",
]);

type DomainState = "mail" | "site-only" | "no-mail" | "missing" | "error";
type DnsAnswer = { Status?: number; Answer?: { type: number; data: string }[] };

async function dns(domain: string, type: "MX" | "A", timeoutMs: number): Promise<DnsAnswer | null> {
  try {
    const res = await fetch(
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=${type}`,
      { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(timeoutMs) },
    );
    if (res.ok) return (await res.json()) as DnsAnswer;
  } catch {
    // lookup service unreachable from here; use the built-in resolver below
  }
  return builtInDns(domain, type);
}

/** Backup for places where the lookup service can't be reached. */
async function builtInDns(domain: string, type: "MX" | "A"): Promise<DnsAnswer | null> {
  try {
    const resolver = await import("node:dns/promises");
    if (type === "MX") {
      const records = await resolver.resolveMx(domain);
      return {
        Status: 0,
        Answer: records.map((r) => ({ type: 15, data: `${r.priority} ${r.exchange || ""}.` })),
      };
    }
    const records = await resolver.resolve4(domain);
    return { Status: 0, Answer: records.map((data) => ({ type: 1, data })) };
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ENOTFOUND") return { Status: 3 };
    if (code === "ENODATA") return { Status: 0, Answer: [] };
    return null;
  }
}

async function checkDomain(domain: string, timeoutMs: number): Promise<DomainState> {
  const mx = await dns(domain, "MX", timeoutMs);
  if (!mx) return "error";
  if (mx.Status === 3) return "missing";
  const records = (mx.Answer ?? []).filter((a) => a.type === 15);
  if (records.length > 0) {
    // "0 ." is the published way of saying "this domain takes no email".
    return records.every((r) => /^\d+\s+\.$/.test(r.data.trim())) ? "no-mail" : "mail";
  }
  const a = await dns(domain, "A", timeoutMs);
  if (!a) return "error";
  return (a.Answer ?? []).some((r) => r.type === 1) ? "site-only" : "no-mail";
}

export async function verifyEmailList(emails: string[], timeoutMs = 6000): Promise<VerifyResult[]> {
  const domainOf = (email: string) => email.toLowerCase().split("@")[1] ?? "";
  const todo = [
    ...new Set(
      emails.filter(isValidEmailSyntax).map(domainOf).filter((d) => !DISPOSABLE.has(d)),
    ),
  ];
  // A few lookups at a time: the server allows only a handful of outgoing requests at once.
  const states = new Map<string, DomainState>();
  await Promise.all(
    Array.from({ length: Math.min(3, todo.length) }, async () => {
      for (let domain = todo.pop(); domain; domain = todo.pop()) {
        states.set(domain, await checkDomain(domain, timeoutMs));
      }
    }),
  );

  return emails.map((email): VerifyResult => {
    if (!isValidEmailSyntax(email)) {
      return { email, status: "invalid", reason: "Not a valid email format" };
    }
    const domain = domainOf(email);
    const local = email.toLowerCase().split("@")[0] ?? "";
    if (DISPOSABLE.has(domain)) {
      return { email, status: "risky", reason: "Temporary, throwaway address" };
    }
    switch (states.get(domain) ?? "error") {
      case "missing":
        return { email, status: "invalid", reason: "Domain doesn't exist" };
      case "no-mail":
        return { email, status: "invalid", reason: "Domain can't receive email" };
      case "site-only":
        return { email, status: "risky", reason: "No mail server listed for this domain" };
      case "error":
        return { email, status: "unknown", reason: "Couldn't check right now" };
      case "mail":
        return {
          email,
          status: "valid",
          reason: SHARED.has(local) ? "Domain accepts email · shared inbox" : "Domain accepts email",
        };
    }
  });
}
