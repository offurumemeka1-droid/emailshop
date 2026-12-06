import { describe, expect, it } from "vitest";

import { parseDuckDuckGoPage } from "@/lib/ddg";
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

describe("parseDuckDuckGoPage", () => {
  it("reads the real addresses, skips adverts and finds the next page", () => {
    const html = `
      <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fsmile.co.ke%2Fcontact&amp;rut=abc">Smile</a>
      <a rel="nofollow" class="result__a" href="https://duckduckgo.com/y.js?ad_domain=x.com">Ad</a>
      <a rel="nofollow" class="result__a" href="https://teeth.example/">Teeth</a>
      <div class="nav-link"><form action="/html/" method="post">
        <input type="submit" class='btn btn--alt' value="Next" />
        <input type="hidden" name="q" value="dental clinic Kenya" />
        <input type="hidden" name="s" value="10" />
        <input type="hidden" name="vqd" value="4-123" />
      </form></div>`;
    const page = parseDuckDuckGoPage(html);
    expect(page.urls).toEqual(["https://smile.co.ke/contact", "https://teeth.example/"]);
    expect(page.next).toEqual({ q: "dental clinic Kenya", s: "10", vqd: "4-123" });
    expect(page.blocked).toBe(false);
  });

  it("recognises the robot-check page", () => {
    const page = parseDuckDuckGoPage('<div class="anomaly-modal__title">Unfortunately, bots use DuckDuckGo too.</div>');
    expect(page).toEqual({ urls: [], next: null, blocked: true });
  });
});
