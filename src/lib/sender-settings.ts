// Browser-only storage for the email draft.
// SMTP credentials are no longer stored.

import { parseEmailList } from "./emails";
import { SENDER_LIMIT } from "./mail";
import { addToListText } from "./verifier-list";

const SMTP_KEY = "email-shop-smtp";
const DRAFT_KEY = "email-shop-letter";

export type Draft = {
  subject: string;
  html: string;
  recipients: string;
  emailUrl?: string;
  text?: string;
};

export function readDraft(): Draft | null {
  try {
    const raw = window.localStorage.getItem(
      DRAFT_KEY,
    );

    return raw
      ? (JSON.parse(raw) as Draft)
      : null;
  } catch {
    return null;
  }
}

export function writeDraft(draft: Draft): void {
  try {
    window.localStorage.setItem(
      DRAFT_KEY,
      JSON.stringify(draft),
    );

    // Remove any previously saved SMTP credentials.
    window.localStorage.removeItem(SMTP_KEY);
  } catch {
    // Storage may be unavailable.
  }
}

export function addRecipientsToSender(
  emails: string[],
): void {
  const current = readDraft();

  const updated = addToListText(
    current?.recipients ?? "",
    emails,
  );

  const capped = parseEmailList(updated)
    .slice(0, SENDER_LIMIT)
    .join("\\n");

  writeDraft({
    subject: current?.subject ?? "",
    html: current?.html ?? "",
    recipients: capped,
    emailUrl: current?.emailUrl ?? "",
    text: current?.text ?? "",
  });
}
