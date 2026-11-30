import { isValidEmailSyntax } from "./emails";

export type VerifyStatus = "valid" | "risky" | "invalid" | "unknown";
export type VerifyResult = { email: string; status: VerifyStatus; reason: string };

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
  const domains = new Map<string, Promise<DomainState>>();
  return Promise.all(
    emails.map(async (email): Promise<VerifyResult> => {
      if (!isValidEmailSyntax(email)) {
        return { email, status: "invalid", reason: "Not a valid email format" };
      }
      const [local = "", domain = ""] = email.toLowerCase().split("@");
      if (DISPOSABLE.has(domain)) {
        return { email, status: "risky", reason: "Temporary, throwaway address" };
      }
      let state = domains.get(domain);
      if (!state) {
        state = checkDomain(domain);
        domains.set(domain, state);
      }
      switch (await state) {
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
    }),
  );
}
