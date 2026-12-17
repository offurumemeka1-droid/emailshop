import { describe, expect, it } from "vitest";

import {
  buildMime,
  fillPlaceholders,
  htmlToText,
  letterSchema,
  recipientValues,
  smtpSchema,
  EMPTY_SMTP,
} from "@/lib/mail";

const decodeQuotedPrintable = (input: string) => {
  const normalized = input.replace(/\r\n/g, "\n").replace(/=\n/g, "").replace(/\n$/, "");
  const bytes: number[] = [];
  for (let i = 0; i < normalized.length; i++) {
    if (normalized[i] === "=" && /^[\da-f]{2}$/i.test(normalized.slice(i + 1, i + 3))) {
      bytes.push(parseInt(normalized.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(normalized.charCodeAt(i));
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
};

describe("sender: HTML letter with a plain-text copy", () => {
  const mime = buildMime({
    fromEmail: "hello@bidex.com",
    fromName: "Bidex Global",
    to: "info@acme.io",
    replyTo: "",
    subject: "Café offer",
    html: "<p>Hi <b>Acme</b></p>",
    messageId: "1@bidex.com",
    boundary: "b1",
    date: new Date("2026-12-03T00:00:00Z"),
  });

  it("sends both an HTML and a plain-text part", () => {
    expect(mime).toContain('Content-Type: multipart/alternative; boundary="b1"');
    const parts = mime.split("--b1");
    const html = parts.find((p) => p.includes("text/html"))!;
    const text = parts.find((p) => p.includes("text/plain"))!;
    expect(decodeQuotedPrintable(html.split("\r\n\r\n")[1]!)).toBe("<p>Hi <b>Acme</b></p>");
    expect(decodeQuotedPrintable(text.split("\r\n\r\n")[1]!)).toBe("Hi Acme");
  });

  it("encodes a non-English subject and names the sender", () => {
    expect(mime).toContain("Subject: =?UTF-8?B?");
    expect(mime).toContain('From: "Bidex Global" <hello@bidex.com>');
  });
});

describe("sender: plain text letter", () => {
  const base = {
    fromEmail: "hello@bidex.com",
    fromName: "Bidex Global",
    to: "info@acme.io",
    replyTo: "",
    subject: "Offer",
    messageId: "1@bidex.com",
    boundary: "b1",
    date: new Date("2026-12-03T00:00:00Z"),
  };

  it("uses the written plain text instead of a copy of the HTML", () => {
    const mime = buildMime({
      ...base,
      html: "<p>Hi <b>Acme</b></p>",
      text: "Hello Acme,\nplain version",
    });
    const parts = mime.split("--b1");
    expect(
      decodeQuotedPrintable(parts.find((p) => p.includes("text/plain"))!.split("\r\n\r\n")[1]!),
    ).toBe("Hello Acme,\nplain version");
    expect(
      decodeQuotedPrintable(parts.find((p) => p.includes("text/html"))!.split("\r\n\r\n")[1]!),
    ).toBe("<p>Hi <b>Acme</b></p>");
  });

  it("sends plain text only when there is no HTML letter", () => {
    const mime = buildMime({ ...base, html: "", text: "Just text" });
    expect(mime).toContain("Content-Type: text/plain; charset=UTF-8");
    expect(mime).not.toContain("multipart/alternative");
    expect(mime).not.toContain("text/html");
    expect(decodeQuotedPrintable(mime.split("\r\n\r\n")[1]!)).toBe("Just text");
  });

  it("needs an HTML letter or a plain text letter", () => {
    expect(letterSchema.safeParse({ subject: "Hi", html: "", text: "" }).success).toBe(false);
    expect(letterSchema.safeParse({ subject: "Hi", html: "", text: "Just text" }).success).toBe(
      true,
    );
    expect(letterSchema.safeParse({ subject: "Hi", html: "<p>x</p>" }).success).toBe(true);
  });
});

describe("sender: personalisation", () => {
  it("fills company, domain and email per recipient, escaping in HTML", () => {
    const values = recipientValues("sales@acme.io");
    expect(
      fillPlaceholders("Hi {{company}} at {{ domain }} ({{email}}) {{other}}", values, false),
    ).toBe("Hi Acme at acme.io (sales@acme.io) {{other}}");
    expect(fillPlaceholders("{{x}}", { x: "<b>" }, true)).toBe("&lt;b&gt;");
  });

  it("replaces [[-Email-]], [[-Domain-]] and [[-Email-URL-]] for each recipient", () => {
    const values = recipientValues("john@example.com", "https://app.io/open?u=[[-Email-]]");
    expect(fillPlaceholders("Dear [[-Email-]],\nDomain Name: [[-Domain-]]", values, false)).toBe(
      "Dear john@example.com,\nDomain Name: example.com",
    );
    expect(fillPlaceholders('<a href="[[-Email-URL-]]">Open</a>', values, true)).toBe(
      '<a href="https://app.io/open?u=john@example.com">Open</a>',
    );
    expect(
      fillPlaceholders("[[-email-url-]]", recipientValues("john@example.com", "ID-77"), false),
    ).toBe("ID-77");
  });

  it("keeps link addresses in the plain-text copy", () => {
    expect(htmlToText('<p>Go <a href="https://x.io">here</a></p>')).toBe("Go here (https://x.io)");
  });
});

describe("sender: settings can't inject extra mail headers", () => {
  it("rejects line breaks in the sender name", () => {
    const bad = {
      ...EMPTY_SMTP,
      host: "smtp.x.io",
      fromEmail: "a@x.io",
      fromName: "A\r\nBcc: v@y.io",
    };
    expect(smtpSchema.safeParse(bad).success).toBe(false);
    expect(smtpSchema.safeParse({ ...bad, fromName: "A" }).success).toBe(true);
  });
});
