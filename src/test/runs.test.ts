import { describe, expect, it } from "vitest";

import { removesRunAfterDownload, runCsv } from "@/lib/runs";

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
      { email: "a@acme.io", status: "valid", reason: "Domain accepts email", country: "Kenya", source: "https://acme.io" },
      { email: "b@nope.zz", status: "invalid", reason: "Domain doesn't exist", country: "Kenya", source: "https://x.io" },
    ]);

    expect(csv.split("\n")).toEqual([
      '"Email","Status","Reason","Country","Found on"',
      '"a@acme.io","Valid","Domain accepts email","Kenya","https://acme.io"',
      '"b@nope.zz","Invalid","Domain doesn\'t exist","Kenya","https://x.io"',
    ]);
  });
});
