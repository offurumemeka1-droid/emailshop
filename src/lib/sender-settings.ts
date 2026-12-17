// Browser-only storage for the Sender: mail server settings (only when the visitor asks) and the letter draft.
import { isValidEmailSyntax, parseEmailList } from "./emails";
import { z } from "zod";
import { EMPTY_SMTP, SENDER_LIMIT, smtpSchema, type SmtpSettings } from "./mail";
import { addToListText } from "./verifier-list";

const SMTP_KEY = "email-shop-smtp";
const DRAFT_KEY = "email-shop-letter";
const VERIFIED_KEY = "email-shop-sender-verified";

export type Draft = {
  subject: string;
  html: string;
  recipients: string;
  emailUrl?: string;
  text?: string;
};

const savedSmtpSchema = smtpSchema.extend({
  host: z.string().max(253),
  port: z.number().int().min(0).max(65535),
  fromEmail: z.string().max(320),
  replyTo: z.string().max(320),
});
const draftSchema = z.object({
  subject: z.string(),
  html: z.string(),
  recipients: z.string(),
  emailUrl: z.string().optional(),
  text: z.string().optional(),
});

export function readSmtp(): SmtpSettings | null {
  try {
    const raw = window.localStorage.getItem(SMTP_KEY);
    if (!raw) return null;
    const result = savedSmtpSchema.safeParse({
      ...EMPTY_SMTP,
      ...JSON.parse(raw),
      authMethod: "plain",
    });
    return result.success ? result.data : null;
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
    if (!raw) return null;
    const result = draftSchema.safeParse(JSON.parse(raw));
    return result.success
      ? { ...result.data, emailUrl: result.data.emailUrl ?? "", text: result.data.text ?? "" }
      : null;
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
  const valid = emails.filter(isValidEmailSyntax);
  try {
    const merged = addToListText(readVerifiedRecipients().join("\n"), valid);
    window.localStorage.setItem(
      VERIFIED_KEY,
      parseEmailList(merged).slice(0, SENDER_LIMIT).join("\n"),
    );
  } catch {
    // The draft can still receive the list when separate storage is unavailable.
  }
  const current = readDraft();
  const existing = current?.recipients ?? "";
  const updated = addToListText(existing, valid);
  const capped = parseEmailList(updated)
    .filter(isValidEmailSyntax)
    .slice(0, SENDER_LIMIT)
    .join("\n");
  writeDraft({
    subject: current?.subject ?? "",
    html: current?.html ?? "",
    recipients: capped,
    emailUrl: current?.emailUrl ?? "",
    text: current?.text ?? "",
  });
}

/** Only addresses passed from completed Valid verification results, never the raw verifier input. */
export function readVerifiedRecipients(): string[] {
  try {
    return parseEmailList(window.localStorage.getItem(VERIFIED_KEY) ?? "")
      .filter(isValidEmailSyntax)
      .slice(0, SENDER_LIMIT);
  } catch {
    return [];
  }
}
