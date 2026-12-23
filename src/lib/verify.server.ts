import { isBlockedProvider, isValidEmailSyntax, type VerifyResult } from "./emails";

const DISPOSABLE = new Set([
  "mailinator.com",
  "guerrillamail.com",
  "10minutemail.com",
  "tempmail.com",
  "temp-mail.org",
  "yopmail.com",
  "trashmail.com",
  "sharklasers.com",
  "getnada.com",
  "throwawaymail.com",
  "dispostable.com",
  "maildrop.cc",
  "fakeinbox.com",
  "mailnesia.com",
  "tempr.email",
  "discard.email",
  "mohmal.com",
  "emailondeck.com",
  "mintemail.com",
  "moakt.com",
]);

const SHARED = new Set([
  "info",
  "admin",
  "support",
  "sales",
  "contact",
  "hello",
  "office",
  "noreply",
  "no-reply",
  "postmaster",
  "webmaster",
  "billing",
  "help",
  "team",
  "hr",
  "jobs",
  "careers",
  "marketing",
  "press",
  "abuse",
]);

const DNS_CONCURRENCY = 15;
const DOMAIN_CACHE_TTL_MS = 10 * 60 * 1000;
const DOMAIN_CACHE_MAX_SIZE = 5000;

type DomainState = "mail" | "site-only" | "no-mail" | "missing" | "error" | "blocked-provider";
type DnsAnswer = { Status?: number; Answer?: { type: number; data: string }[] };
type CachedDomain = { state: DomainState; expiresAt: number };

const domainCache = new Map<string, CachedDomain>();

function getCachedDomain(domain: string): DomainState | null {
  const entry = domainCache.get(domain);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    domainCache.delete(domain);
    return null;
  }
  return entry.state;
}

function setCachedDomain(domain: string, state: DomainState): void {
  // Don't cache transient errors so they can be retried later.
  if (state === "error") return;
  if (domainCache.size >= DOMAIN_CACHE_MAX_SIZE) {
    const oldest = domainCache.keys().next().value;
    if (oldest !== undefined) domainCache.delete(oldest);
  }
  domainCache.set(domain, { state, expiresAt: Date.now() + DOMAIN_CACHE_TTL_MS });
}

async function dns(domain: string, type: "MX" | "A", timeoutMs: number): Promise<DnsAnswer | null> {
  try {
    const res = await fetch(
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(domain)}&type=${type}`,
      { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(timeoutMs) },
    );
    if (res.ok) return (await res.json()) as DnsAnswer;
  } catch {
    // lookup service unreachable; use built-in resolver below
  }
  return builtInDns(domain, type);
}

/** Backup for environments where the DNS-over-HTTPS endpoint cannot be reached. */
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
  const cached = getCachedDomain(domain);
  if (cached) return cached;

  const mx = await dns(domain, "MX", timeoutMs);
  if (!mx) return "error";
  if (mx.Status === 3) {
    setCachedDomain(domain, "missing");
    return "missing";
  }

  const records = (mx.Answer ?? []).filter((a) => a.type === 15);
  if (records.length > 0) {
    // "0 ." is the RFC standard for "this domain does not accept email".
    if (records.every((r) => /^\d+\s+\.$/.test(r.data.trim()))) {
      setCachedDomain(domain, "no-mail");
      return "no-mail";
    }

    // Detect if domain's MX points directly to Outlook, Office 365, or Google Workspace
    const isHostedBlocked = records.some((r) => {
      const host = r.data.toLowerCase();
      return (
        host.includes("outlook.com") ||
        host.includes("protection.outlook") ||
        host.includes("office365") ||
        host.includes("google.com") ||
        host.includes("googlemail.com") ||
        host.includes("aspmx.l.google.com")
      );
    });

    const state: DomainState = isHostedBlocked ? "blocked-provider" : "mail";
    setCachedDomain(domain, state);
    return state;
  }

  const a = await dns(domain, "A", timeoutMs);
  if (!a) return "error";
  const state: DomainState = (a.Answer ?? []).some((r) => r.type === 1) ? "site-only" : "no-mail";
  setCachedDomain(domain, state);
  return state;
}

export async function verifyEmailList(emails: string[], timeoutMs = 3000): Promise<VerifyResult[]> {
  const domainOf = (email: string) => email.toLowerCase().split("@")[1] ?? "";

  // Only run DNS queries for syntactically valid, non-blocked, non-cached domains
  const todo = [
    ...new Set(
      emails
        .filter((e) => isValidEmailSyntax(e) && !isBlockedProvider(e))
        .map(domainOf)
        .filter((d) => Boolean(d) && !DISPOSABLE.has(d)),
    ),
  ];

  const states = new Map<string, DomainState>();
  const uncached: string[] = [];

  for (const domain of todo) {
    const cached = getCachedDomain(domain);
    if (cached) {
      states.set(domain, cached);
    } else {
      uncached.push(domain);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(DNS_CONCURRENCY, uncached.length) }, async () => {
      for (let domain = uncached.pop(); domain; domain = uncached.pop()) {
        states.set(domain, await checkDomain(domain, timeoutMs));
      }
    }),
  );

  return emails.map((email): VerifyResult => {
    if (!isValidEmailSyntax(email)) {
      return { email, status: "invalid", reason: "Not a valid email format" };
    }

    // Remove Outlook, Office 365 / 465, and Gmail directly by domain
    if (isBlockedProvider(email)) {
      return {
        email,
        status: "invalid",
        reason: "Excluded provider (Outlook, Office 365/465, Gmail removed)",
      };
    }

    const domain = domainOf(email);
    const local = email.toLowerCase().split("@")[0] ?? "";
    if (DISPOSABLE.has(domain)) {
      return { email, status: "risky", reason: "Temporary, throwaway address" };
    }

    const state = states.get(domain) ?? "error";
    switch (state) {
      case "blocked-provider":
        return {
          email,
          status: "invalid",
          reason: "Excluded provider (Mail server is hosted on Outlook / Office 365 / Google)",
        };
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
          reason: SHARED.has(local)
            ? "Domain accepts email · shared inbox"
            : "Domain accepts email",
        };
    }
  });
}
