import { describe, expect, it } from "vitest";

import { emailsFromCsv, extractEmails, isBlockedProvider } from "@/lib/emails";

describe("extraction rule: no Gmail or Outlook addresses", () => {
  it("leaves Gmail and Outlook addresses out and keeps the rest", () => {
    const text =
      "Write to sales@acme.io, jane@gmail.com, Bob@Outlook.com, sam@hotmail.co.uk or team@studio.dev";

    const { emails, blocked } = extractEmails(text);

    expect(emails).toEqual(["sales@acme.io", "team@studio.dev"]);
    expect(blocked).toBe(3);
  });

  it("does not block lookalike company domains", () => {
    expect(isBlockedProvider("me@gmail.com")).toBe(true);
    expect(isBlockedProvider("me@outlook.fr")).toBe(true);
    expect(isBlockedProvider("me@gmail-tools.com")).toBe(false);
    expect(isBlockedProvider("me@outlookdesign.com")).toBe(false);
  });

  it("finds hidden addresses and ignores image file names", () => {
    const html = '<a href="mailto:info&#64;shop.co">x</a> logo@2x.png hi [at] farm [dot] org';

    expect(extractEmails(html).emails).toEqual(["info@shop.co", "hi@farm.org"]);
  });
});

describe("sender rule: importing a CSV file adds its email addresses", () => {
  it("takes the addresses from any column and skips headers, other cells and repeats", () => {
    const csv = [
      "Email,Check,Country",
      '"Sales@Acme.io","Valid","Kenya"',
      "team@studio.dev;Risky;Ghana",
      "Kenya,not-an-email,sales@acme.io",
      "Jane <mailto:jane@farm.org>",
    ].join("\r\n");

    expect(emailsFromCsv(csv)).toEqual(["sales@acme.io", "team@studio.dev", "jane@farm.org"]);
  });
});
