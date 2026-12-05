// Client-safe email helpers shared by the extractor and the verifier.

const EMAIL_RE =
  /[a-z0-9][a-z0-9._%+-]{0,63}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}/gi;

const STRICT_RE =
  /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/i;

const FILE_ENDINGS = new Set([
  "png", "jpg", "jpeg", "gif", "svg", "webp", "avif", "ico", "bmp",
  "css", "js", "json", "map", "woff", "ttf", "otf", "eot", "mp", "pdf", "html", "php",
]);

const JUNK_DOMAINS = new Set([
  "example.com", "example.org", "example.net", "domain.com", "yourdomain.com",
  "email.com", "sentry.io", "wixpress.com", "sentry.wixpress.com", "sentry-next.wixpress.com",
]);

/** Gmail and Outlook mailboxes (Outlook includes its Hotmail, Live and MSN addresses). */
export function isBlockedProvider(email: string): boolean {
  const domain = email.toLowerCase().split("@")[1] ?? "";
  if (domain === "gmail.com" || domain === "googlemail.com" || domain === "msn.com") return true;
  return /^(outlook|hotmail|live)\.[a-z]{2,3}(\.[a-z]{2})?$/.test(domain);
}

export function isValidEmailSyntax(email: string): boolean {
  if (email.length > 254) return false;
  const local = email.split("@")[0] ?? "";
  return local.length <= 64 && STRICT_RE.test(email);
}

/** Undo the common ways pages hide or encode addresses. */
function normalize(text: string): string {
  return text
    .replace(/\\u([0-9a-f]{4})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#x([0-9a-f]{1,4});/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&#(\d{1,5});/g, (_, d: string) => String.fromCharCode(Number(d)))
    .replace(/&commat;/gi, "@")
    .replace(/&period;/gi, ".")
    .replace(/%([0-7][0-9a-f])/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\s*[[(]\s*at\s*[\])]\s*/gi, "@")
    .replace(/\s*[[(]\s*dot\s*[\])]\s*/gi, ".");
}

export type ExtractResult = { emails: string[]; blocked: number };

/** Finds unique addresses in any text, leaving out Gmail and Outlook ones. */
export function extractEmails(text: string): ExtractResult {
  const found = new Set<string>();
  const blocked = new Set<string>();
  for (const raw of normalize(text).match(EMAIL_RE) ?? []) {
    const email = raw.toLowerCase().replace(/\.+$/, "");
    const [local = "", domain = ""] = email.split("@");
    const ending = domain.split(".").pop() ?? "";
    if (FILE_ENDINGS.has(ending) || JUNK_DOMAINS.has(domain)) continue;
    if (/^[0-9a-f]{24,}$/.test(local) || local.includes("..")) continue;
    if (!isValidEmailSyntax(email)) continue;
    if (isBlockedProvider(email)) blocked.add(email);
    else found.add(email);
  }
  return { emails: [...found], blocked: blocked.size };
}

/** Splits a pasted list into unique lowercase entries, keeping malformed ones for the verifier to flag. */
export function parseEmailList(text: string): string[] {
  const out = new Set<string>();
  for (const part of text.split(/[\s,;<>"]+/)) {
    const value = part.trim().toLowerCase();
    if (value) out.add(value);
  }
  return [...out];
}

/** Picks the valid addresses out of a CSV (or any text) file, whatever its columns, header or separator. */
export function emailsFromCsv(text: string): string[] {
  const out = new Set<string>();
  for (const part of text.split(/[\s,;|<>"'()]+/)) {
    const value = part.trim().toLowerCase().replace(/^mailto:/, "").replace(/\.+$/, "");
    if (value.includes("@") && isValidEmailSyntax(value)) out.add(value);
  }
  return [...out];
}

export function toCsv(rows: string[][]): string {
  return rows.map((r) => r.map((c) => `"${c.replace(/"/g, '""')}"`).join(",")).join("\n");
}

export type VerifyStatus = "valid" | "risky" | "invalid" | "unknown";
export type VerifyResult = { email: string; status: VerifyStatus; reason: string };
