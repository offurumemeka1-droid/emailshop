import { describe, expect, it } from "vitest";

import { parseDuckDuckGoPage } from "@/lib/ddg";
import { emailsFromCsv, extractEmails, isBlockedProvider } from "@/lib/emails";

describe("extraction & verification rule: no Gmail, Outlook, Google Workspace, or Office 365/465 addresses", () => {
  it("leaves Gmail, Outlook, Google Workspace, and Office 365/465 addresses out and keeps business addresses", () => {
    const text =
      "Write to sales@acme.io, jane@gmail.com, Bob@Outlook.com, sam@hotmail.co.uk, alex@office365.com, mark@office465.com, corp@tenant.onmicrosoft.com, team@google.com, docs@docs.google.com, or team@studio.dev";

    const { emails, blocked } = extractEmails(text);

    expect(emails).toEqual(["sales@acme.io", "team@studio.dev"]);
    expect(blocked).toBe(8);
  });

  it("blocks Gmail, Outlook, Google Workspace, and Office 365/465 domains correctly", () => {
    expect(isBlockedProvider("me@gmail.com")).toBe(true);
    expect(isBlockedProvider("me@googlemail.com")).toBe(true);
    expect(isBlockedProvider("user@google.com")).toBe(true);
    expect(isBlockedProvider("docs@docs.google.com")).toBe(true);
    expect(isBlockedProvider("cal@group.calendar.google.com")).toBe(true);
    expect(isBlockedProvider("admin@googleworkspace.com")).toBe(true);
    expect(isBlockedProvider("me@outlook.fr")).toBe(true);
    expect(isBlockedProvider("me@hotmail.com")).toBe(true);
    expect(isBlockedProvider("me@live.nl")).toBe(true);
    expect(isBlockedProvider("me@msn.com")).toBe(true);
    expect(isBlockedProvider("me@office365.com")).toBe(true);
    expect(isBlockedProvider("me@office465.com")).toBe(true);
    expect(isBlockedProvider("me@o365.com")).toBe(true);
    expect(isBlockedProvider("me@microsoft365.com")).toBe(true);
    expect(isBlockedProvider("me@corp.onmicrosoft.com")).toBe(true);
    expect(isBlockedProvider("support@office.com")).toBe(true);
  });

  it("does not block regular company domains that share a substring", () => {
    expect(isBlockedProvider("me@gmail-tools.com")).toBe(false);
    expect(isBlockedProvider("me@outlookdesign.com")).toBe(false);
    expect(isBlockedProvider("me@office365consulting.org")).toBe(false);
    expect(isBlockedProvider("me@googlecloudpartner.io")).toBe(false);
  });
});
