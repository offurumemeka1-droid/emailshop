// Browser-only storage for the Sender: mail server settings (only when the visitor asks) and the letter draft.
import { parseEmailList } from "./emails";
import { EMPTY_SMTP, SENDER_LIMIT, type SmtpSettings } from "./mail";
import { addToListText } from "./verifier-list";

const SMTP_KEY = "email-shop-smtp";
const DRAFT_KEY = "email-shop-letter";

export type Draft = { subject: string; html: string; recipients: string; emailUrl?: string; text?: string };

export function readSmtp(): SmtpSettings | null {
  try {
    const raw = window.localStorage.getItem(SMTP_KEY);
    return raw ? { ...EMPTY_SMTP, ...(JSON.parse(raw) as Partial<SmtpSettings>) } : null;
  } catch {
    return null;
  }
}

export function writeSmtp(s: SmtpSettings | null): void {
  try {
    if (s) window.localStorage.setItem(SMTP_KEY, JSON.stringify(s));
    else window.localStorage.removeItem(SMTP_KEY);
  } catch {
    // storage unavailable: settings last for this visit
  }
}

export function readDraft(): Draft | null {
  try {
    const raw = window.localStorage.getItem(DRAFT_KEY);
    return raw ? (JSON.parse(raw) as Draft) : null;
  } catch {
    return null;
  }
}

export function writeDraft(d: Draft): void {
  try {
    window.localStorage.setItem(DRAFT_KEY, JSON.stringify(d));
  } catch {
    // storage full or unavailable
  }
}

/** Browser-only: automatically adds verified emails to the Sender draft recipients. */
export function addRecipientsToSender(emails: string[]): void {
  const current = readDraft();
  const existing = current?.recipients ?? "";
  const updated = addToListText(existing, emails);
  const capped = parseEmailList(updated).slice(0, SENDER_LIMIT).join("\n");
  writeDraft({
    subject: current?.subject ?? "",
    html: current?.html ?? "",
    recipients: capped,
    emailUrl: current?.emailUrl ?? "",
    text: current?.text ?? "",
  });
}
