import { beforeEach, describe, expect, it } from "vitest";
import {
  addRecipientsToSender,
  readDraft,
  readSmtp,
  readVerifiedRecipients,
  writeDraft,
  writeSmtp,
} from "@/lib/sender-settings";
import { EMPTY_SMTP } from "@/lib/mail";

beforeEach(() => window.localStorage.clear());

describe("Sender saved settings", () => {
  it("ignores corrupted drafts rather than crashing the Sender", () => {
    localStorage.setItem("email-shop-letter", JSON.stringify({ subject: 42, recipients: null }));
    expect(readDraft()).toBeNull();
  });
  it("preserves an intentionally empty HTML letter", () => {
    writeDraft({ subject: "Plain", html: "", text: "Just text", recipients: "" });
    expect(readDraft()?.html).toBe("");
    expect(readDraft()?.text).toBe("Just text");
  });
  it("keeps a cleared port and incomplete settings editable", () => {
    writeSmtp({ ...EMPTY_SMTP, port: 0 });
    expect(readSmtp()?.port).toBe(0);
  });
  it("rejects invalid stored SMTP types", () => {
    localStorage.setItem("email-shop-smtp", JSON.stringify({ ...EMPTY_SMTP, port: "bad" }));
    expect(readSmtp()).toBeNull();
  });
  it("adds verified recipients without importing the raw verifier list", () => {
    localStorage.setItem("email-shop-verifier-list", "unchecked@acme.io");
    writeDraft({
      subject: "Letter",
      html: "",
      text: "Text",
      recipients: "manual@acme.io",
      emailUrl: "ID-77",
    });
    addRecipientsToSender(["valid@acme.io", "valid@acme.io"]);
    expect(readVerifiedRecipients()).toEqual(["valid@acme.io"]);
    expect(readDraft()?.recipients).toBe("manual@acme.io\nvalid@acme.io");
    expect(readDraft()?.emailUrl).toBe("ID-77");
    expect(readDraft()?.text).toBe("Text");
  });
});
