// Client-safe rules for the verifier's list: how many it takes and how extracted emails join it.
import { isBlockedProvider, parseEmailList } from "./emails";

export const VERIFIER_LIMIT = 100_000;
const STORAGE_KEY = "email-shop-verifier-list";

/** Strips Outlook, Office 365 / 465, and Gmail addresses from text. */
export function stripBlockedProviders(text: string): { cleaned: string; removed: number } {
  const parts = parseEmailList(text);
  const allowed = parts.filter((e) => !isBlockedProvider(e));
  return {
    cleaned: allowed.join("\n"),
    removed: parts.length - allowed.length,
  };
}

/** Adds emails that aren't in the list yet, leaving out blocked providers and repeats. */
export function addToListText(text: string, emails: string[]): string {
  const have = new Set(parseEmailList(text));
  const fresh: string[] = [];
  for (const email of parseEmailList(emails.join("\n"))) {
    if (have.has(email) || isBlockedProvider(email)) continue;
    have.add(email);
    fresh.push(email);
  }
  if (fresh.length === 0) return text;
  const base = text.trimEnd();
  return (base ? `${base}\n` : "") + fresh.join("\n");
}

/** The verifier checks at most VERIFIER_LIMIT addresses in one go. */
export function emailsToCheck(text: string): string[] {
  return parseEmailList(text)
    .filter((e) => !isBlockedProvider(e))
    .slice(0, VERIFIER_LIMIT);
}

/** Browser-only: call from an effect or an event handler. */
export function readVerifierText(): string {
  try {
    return window.localStorage.getItem(STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

/** Browser-only. */
export function writeVerifierText(text: string): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, text);
  } catch {
    // storage full or unavailable
  }
}

/** Browser-only: extracted emails join the verifier's list as soon as they are seen. */
export function addToVerifierList(emails: string[]): void {
  const current = readVerifierText();
  const next = addToListText(current, emails);
  if (next !== current) writeVerifierText(next);
}
