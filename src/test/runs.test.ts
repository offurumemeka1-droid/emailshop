import { describe, expect, it } from "vitest";

import {
  mergeRunEmails,
  removesRunAfterDownload,
  runCsv,
  runsRemovedAfterDownload,
} from "@/lib/runs";
import { addToListText, emailsToCheck, VERIFIER_LIMIT } from "@/lib/verifier-list";

describe("download rule: a completed run is removed after download", () => {
  it("removes finished and stopped runs, keeps a run that is still going", () => {
    expect(removesRunAfterDownload("done")).toBe(true);
    expect(removesRunAfterDownload("stopped")).toBe(true);
    expect(removesRunAfterDownload("running")).toBe(false);
  });
});

describe("download rule: every email carries its verification result", () => {
  it("labels each row Valid, Risky or Invalid with the reason", () => {
    const csv = runCsv([
      {
        email: "a@acme.io",
        status: "valid",
        reason: "Domain accepts email",
        country: "Kenya",
        source: "https://acme.io",
      },
      {
        email: "b@nope.zz",
        status: "invalid",
        reason: "Domain doesn't exist",
        country: "Kenya",
        source: "https://x.io",
      },
    ]);

    expect(csv.split("\n")).toEqual([
      '"Email","Status","Reason","Country","Found on"',
      '"a@acme.io","Valid","Domain accepts email","Kenya","https://acme.io"',
      '"b@nope.zz","Invalid","Domain doesn\'t exist","Kenya","https://x.io"',
    ]);
  });
});

describe("one box: emails from every search share one list", () => {
  const row = (email: string, country: string) => ({
    email,
    status: "valid",
    reason: "",
    country,
    source: "",
  });

  it("shows an address once even when two searches found it", () => {
    const merged = mergeRunEmails([
      row("a@acme.io", "Kenya"),
      row("b@acme.io", "Kenya"),
      row("A@acme.io", "Ghana"),
    ]);
    expect(merged.map((r) => r.email)).toEqual(["a@acme.io", "b@acme.io"]);
  });

  it("a download removes the finished searches and keeps the ones still going", () => {
    const runs = [
      { id: "1", status: "done" },
      { id: "2", status: "running" },
      { id: "3", status: "stopped" },
    ];
    expect(runsRemovedAfterDownload(runs)).toEqual(["1", "3"]);
  });
});

describe("verifier list", () => {
  it("adds extracted emails that are not in the list yet", () => {
    expect(addToListText("me@mine.org\n", ["a@acme.io", "ME@mine.org", "b@acme.io"])).toBe(
      "me@mine.org\na@acme.io\nb@acme.io",
    );
    expect(addToListText("a@acme.io", ["a@acme.io"])).toBe("a@acme.io");
  });

  it("checks up to 100,000 emails at a time", () => {
    expect(VERIFIER_LIMIT).toBe(100_000);
    const many = Array.from({ length: 100_050 }, (_, i) => `p${i}@acme.io`).join("\n");
    expect(emailsToCheck(many)).toHaveLength(100_000);
  });
});
