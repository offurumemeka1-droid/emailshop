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

async function dns(domain: string, type: "MX" | "A"): Promise<DnsAnswer | null> {
  try {
    const res = await fetch(
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=${type}`,
      { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(6000) },
    );
    return res.ok ? ((await res.json()) as DnsAnswer) : null;
  } catch {
    return null;
  }
}

async function checkDomain(domain: string): Promise<DomainState> {
  const mx = await dns(domain, "MX");
  if (!mx) return "error";
  if (mx.Status === 3) return "missing";
  const records = (mx.Answer ?? []).filter((a) => a.type === 15);
  if (records.length > 0) {
    // "0 ." is the published way of saying "this domain takes no email".
    return records.every((r) => /^\d+\s+\.$/.test(r.data.trim())) ? "no-mail" : "mail";
  }
  const a = await dns(domain, "A");
  if (!a) return "error";
  return (a.Answer ?? []).some((r) => r.type === 1) ? "site-only" : "no-mail";
}

export async function verifyEmailList(emails: string[]): Promise<VerifyResult[]> {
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
        states.set(domain, await checkDomain(domain));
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
