// Client-safe rules for the Sender: settings shape, placeholders, plain-text fallback and the MIME message.
import { z } from "zod";

export const SENDER_LIMIT = 100_000;
/** Recipients sent over one SMTP connection per server call (50 emails per batch). */
export const SEND_BATCH = 50;

/** Minimum pause after each 50-recipient batch. */
export const DEFAULT_BATCH_COOLDOWN_SECONDS = 60;

export const BATCH_COOLDOWN_CHOICES = [
  { value: 60, label: "1 minute" },
  { value: 120, label: "2 minutes" },
  { value: 180, label: "3 minutes" },
  { value: 300, label: "5 minutes" },
] as const;

export const PAUSE_CHOICES = [0, 0.5, 1, 3, 5] as const;

const noBreaks = (s: string) => !/[\r\n]/.test(s);

export const smtpSchema = z.object({
  host: z.string().trim().min(3).max(253).refine(noBreaks),
  port: z.number().int().min(1).max(65535),
  security: z.enum(["ssl", "starttls", "none"]),
  authMethod: z.enum(["plain", "login"]).default("plain"),
  username: z.string().max(320).refine(noBreaks),
  password: z.string().max(1024).refine(noBreaks),
  fromName: z.string().trim().max(120).refine(noBreaks),
  fromEmail: z.email().trim().max(254),
  replyTo: z.union([z.email().trim().max(254), z.literal("")]),
});
export type SmtpSettings = z.infer<typeof smtpSchema>;

export const letterSchema = z
  .object({
    subject: z.string().trim().min(1).max(300).refine(noBreaks),
    /** The HTML letter; may be empty when a plain-text letter is written instead. */
    html: z.string().max(200_000).default(""),
    /** The sender's own plain-text letter; when empty, the plain-text copy is made from the HTML. */
    text: z.string().max(200_000).default(""),
    /** What [[-Email-URL-]] turns into; may itself hold [[-Email-]] or [[-Domain-]]. */
    emailUrl: z.string().trim().max(2000).refine(noBreaks).default(""),
  })
  .refine((l) => l.html.trim() !== "" || l.text.trim() !== "", { path: ["html"] });
export type Letter = z.infer<typeof letterSchema>;

export const EMPTY_SMTP: SmtpSettings = {
  host: "",
  port: 587,
  security: "starttls",
  authMethod: "plain",
  username: "",
  password: "",
  fromName: "",
  fromEmail: "",
  replyTo: "",
};

/** The usual port for each kind of connection. */
export const PORT_FOR: Record<SmtpSettings["security"], number> = {
  ssl: 465,
  starttls: 587,
  none: 2525,
};

/** The replacements shown on the Sender, in the order they are listed there. */
export const REPLACEMENTS = [
  { tag: "[[-Email-]]", meaning: "Recipient's email address" },
  { tag: "[[-Domain-]]", meaning: "Recipient's domain name" },
  { tag: "[[-Email-URL-]]", meaning: "The link or identifier you set below" },
] as const;

/**
 * Values a letter can drop in per recipient: [[-Email-]], [[-Domain-]], [[-Email-URL-]]
 * (also written {{email}}, {{domain}}, {{company}}). `emailUrl` is the sender's own link or
 * identifier and may itself hold [[-Email-]] or [[-Domain-]].
 */
export function recipientValues(email: string, emailUrl = ""): Record<string, string> {
  const domain = email.split("@")[1] ?? "";
  const first = domain.split(".")[0] ?? "";
  const company = first ? first.charAt(0).toUpperCase() + first.slice(1) : "";
  const base = { email, domain, company };
  return { ...base, "email-url": fillPlaceholders(emailUrl, base, false) };
}

/** Fills [[-Name-]] and {{name}} placeholders; names are not case-sensitive, unknown ones are left as written. */
export function fillPlaceholders(
  text: string,
  values: Record<string, string>,
  escape: boolean,
): string {
  return text.replace(
    /\[\[-\s*([\w-]+?)\s*-\]\]|\{\{\s*([\w-]+)\s*\}\}/g,
    (match, a?: string, b?: string) => {
      const value = values[(a ?? b ?? "").toLowerCase()];
      if (value === undefined) return match;
      return escape ? escapeHtml(value) : value;
    },
  );
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Readable plain-text version of an HTML letter, sent alongside it for mail apps that don't show HTML. */
export function htmlToText(html: string): string {
  return html
    .replace(/<!--[\\s\\S]*?-->/g, "")
    .replace(/<!doctype[^>]*>/gi, "")
    .replace(/<(script|style|head)[\\s\\S]*?<\\/\\1>/gi, "")
    .replace(
      /<a\\s[^>]*href=["']([^"']+)["'][^>]*>([\\s\\S]*?)<\\/a>/gi,
      (_, href: string, label: string) => {
        const text = label.replace(/<[^>]+>/g, "").trim();
        return text && text !== href ? `${text} (${href})` : href;
      },
    )
    .replace(/<br\\s*\\/?>/gi, "\\n")
    .replace(/<\\/(p|div|h[1-6]|li|tr|table|blockquote)>/gi, "\\n\\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([\\da-f]+);/gi, (_, code: string) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/[ \\t]+\\n/g, "\\n")
    .replace(/\\n{3,}/g, "\\n\\n")
    .trim();
}

function base64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/** RFC 2045 standard quoted-printable encoding for email message bodies. */
export function encodeQuotedPrintable(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const encodedLines: string[] = [];

  for (const line of lines) {
    const bytes = new TextEncoder().encode(line);
    let currentLine = "";

    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i]!;
      const isLast = i === bytes.length - 1;
      let charStr = "";

      if (b >= 33 && b <= 126 && b !== 61) {
        charStr = String.fromCharCode(b);
      } else if ((b === 32 || b === 9) && !isLast) {
        charStr = String.fromCharCode(b);
      } else {
        charStr = `=${b.toString(16).toUpperCase().padStart(2, "0")}`;
      }

      if (currentLine.length + charStr.length > 75) {
        encodedLines.push(`${currentLine}=`);
        currentLine = charStr;
      } else {
        currentLine += charStr;
      }
    }
    encodedLines.push(currentLine);
  }

  return encodedLines.join("\r\n");
}

/** Formats dates with numeric timezone offsets per RFC 5322 section 3.3. */
export function formatRfc5322Date(date: Date): string {
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];

  const dayName = days[date.getUTCDay()] ?? "Sun";
  const day = String(date.getUTCDate()).padStart(2, "0");
  const month = months[date.getUTCMonth()] ?? "Jan";
  const year = date.getUTCFullYear();
  const hours = String(date.getUTCHours()).padStart(2, "0");
  const minutes = String(date.getUTCMinutes()).padStart(2, "0");
  const seconds = String(date.getUTCSeconds()).padStart(2, "0");

  return `${dayName}, ${day} ${month} ${year} ${hours}:${minutes}:${seconds} +0000`;
}

/** A header value, encoded only when it holds non-ASCII characters. */
export function encodeHeader(value: string): string {
  const clean = value.replace(/[\r\n]+/g, " ");
  return /^[\x20-\x7e]*$/.test(clean) ? clean : `=?UTF-8?B?${base64Utf8(clean)}?=`;
}

function address(email: string, name?: string): string {
  if (!name) return `<${email}>`;
  const encoded = encodeHeader(name);
  return encoded === name
    ? `"${name.replace(/["\\]/g, "\\$&")}" <${email}>`
    : `${encoded} <${email}>`;
}

export type MimeInput = {
  fromEmail: string;
  fromName: string;
  to: string;
  replyTo: string;
  subject: string;
  html: string;
  text?: string;
  messageId: string;
  boundary: string;
  date: Date;
};

/**
 * The full message with SMTP dot-stuffing applied: HTML and plain-text parts, or plain text alone
 * when there is no HTML letter. Encodes message bodies with quoted-printable to prevent spam penalties.
 */
export function buildMime(m: MimeInput): string {
  const hasHtml = m.html.trim() !== "";
  const suppliedText = (m.text ?? "").trim();
  // Some editors save the HTML source in the plain-text field. Never expose that source
  // as the text/plain MIME alternative, because webmail clients quote that part on Reply.
  const textLooksLikeHtml =
    /<!doctype\\s+html|<html(?:\\s|>)|<head(?:\\s|>)|<body(?:\\s|>)|<(?:table|div|p|section|style|script)(?:\\s|>)/i.test(
      suppliedText,
    );
  const text = suppliedText
    ? textLooksLikeHtml
      ? htmlToText(suppliedText)
      : suppliedText
    : htmlToText(m.html);
  const headers = [
    `From: ${address(m.fromEmail, m.fromName)}`,
    `To: <${m.to}>`,
    ...(m.replyTo ? [`Reply-To: <${m.replyTo}>`] : []),
    `Subject: ${encodeHeader(m.subject)}`,
    `Date: ${formatRfc5322Date(m.date)}`,
    `Message-ID: <${m.messageId}>`,
    "MIME-Version: 1.0",
    "Auto-Submitted: auto-generated",
    "X-Mailer: EmailShop-Sender/1.0",
  ];

  if (!hasHtml) {
    const plain = [
      [
        ...headers,
        "Content-Type: text/plain; charset=UTF-8",
        "Content-Transfer-Encoding: quoted-printable",
      ].join("\r\n"),
      "",
      encodeQuotedPrintable(text),
      "",
    ].join("\r\n");
    return plain.replace(/^\./gm, "..");
  }

  headers.push(`Content-Type: multipart/alternative; boundary="${m.boundary}"`);
  const part = (type: string, body: string) =>
    [
      `--${m.boundary}`,
      `Content-Type: ${type}; charset=UTF-8`,
      "Content-Transfer-Encoding: quoted-printable",
      "",
      encodeQuotedPrintable(body),
    ].join("\r\n");

  const message = [
    headers.join("\r\n"),
    "",
    part("text/plain", text),
    part("text/html", m.html),
    `--${m.boundary}--`,
    "",
  ].join("\r\n");
  return message.replace(/^\./gm, "..");
}
