// Client-safe rules for the verifier's list: how many it takes and how extracted emails join it.
import { parseEmailList } from "./emails";

export const VERIFIER_LIMIT = 100_000;
const STORAGE_KEY = "email-shop-verifier-list";

/** Adds emails that aren't in the list yet, keeping what is already there and its order. */
export function addToListText(text: string, emails: string[]): string {
  const have = new Set(parseEmailList(text));
  const fresh: string[] = [];
  for (const email of parseEmailList(emails.join("\n"))) {
    if (have.has(email)) continue;
    have.add(email);
    fresh.push(email);
  }
  if (fresh.length === 0) return text;
  const base = text.trimEnd();
  return (base ? `${base}\n` : "") + fresh.join("\n");
}

/** The verifier checks at most VERIFIER_LIMIT addresses in one go. */
export function emailsToCheck(text: string): string[] {
  return parseEmailList(text).slice(0, VERIFIER_LIMIT);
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
    // storage full or unavailable: the list still works for this visit
  }
}

/** Browser-only: extracted emails join the verifier's list as soon as they are seen. */
export function addToVerifierList(emails: string[]): void {
  const current = readVerifierText();
  const next = addToListText(current, emails);
  if (next !== current) writeVerifierText(next);
}
