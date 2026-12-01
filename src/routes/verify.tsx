import { useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useMutation } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { downloadText } from "@/lib/download";
import { parseEmailList, toCsv, type VerifyResult, type VerifyStatus } from "@/lib/emails";
import { verifyEmails } from "@/lib/verify.functions";

const TITLE = "Email verifier — Email Shop";
const DESCRIPTION =
  "Paste a list of email addresses and see which are valid, risky or invalid. Free, no sign-up.";

export const Route = createFileRoute("/verify")({
  head: () => ({
    meta: [
      { title: TITLE },
      { name: "description", content: DESCRIPTION },
      { property: "og:title", content: TITLE },
      { property: "og:description", content: DESCRIPTION },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary" },
    ],
  }),
  component: Verify,
});

const MAX_EMAILS = 500;
const BATCH = 25;

const STATUS: Record<VerifyStatus, { label: string; className: string }> = {
  valid: { label: "Valid", className: "bg-success text-background" },
  risky: { label: "Risky", className: "bg-warning text-background" },
  invalid: { label: "Invalid", className: "bg-destructive text-destructive-foreground" },
  unknown: { label: "Unknown", className: "bg-secondary text-foreground" },
};
const ORDER: VerifyStatus[] = ["valid", "risky", "invalid", "unknown"];

function Verify() {
  const verify = useServerFn(verifyEmails);
  const [text, setText] = useState("");
  const [results, setResults] = useState<VerifyResult[]>([]);
  const [total, setTotal] = useState(0);

  const list = parseEmailList(text);

  const run = useMutation({
    mutationFn: async () => {
      const emails = list.slice(0, MAX_EMAILS);
      setResults([]);
      setTotal(emails.length);
      for (let i = 0; i < emails.length; i += BATCH) {
        const batch = await verify({ data: { emails: emails.slice(i, i + BATCH) } });
        setResults((prev) => [...prev, ...batch]);
      }
    },
    onError: () => toast.error("Checking stopped partway. Please try again."),
  });

  const counts = (status: VerifyStatus) => results.filter((r) => r.status === status).length;

  return (
    <main className="mx-auto max-w-5xl px-4 py-10">
      <section className="max-w-3xl">
        <p className="font-mono text-xs font-semibold uppercase tracking-widest text-brand">Email verifier</p>
        <h1 className="mt-2 font-display text-4xl leading-[1.05] font-extrabold tracking-tight sm:text-6xl">
          Check a list before you send.
        </h1>
        <p className="mt-4 text-lg text-muted-foreground">
          Paste addresses and Email Shop checks the format, whether the domain exists and whether it
          can receive email.
        </p>
      </section>

      <form
        className="mt-8 border-2 border-foreground bg-card p-4 shadow-hard sm:p-6"
        onSubmit={(e) => {
          e.preventDefault();
          if (list.length > 0 && !run.isPending) run.mutate();
        }}
      >
        <label htmlFor="emails" className="mb-1.5 block text-sm font-semibold">
          Email addresses
        </label>
        <textarea
          id="emails"
          rows={8}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={"one@company.com\ntwo@another.org"}
          className="w-full border-2 border-foreground bg-card p-3 font-mono text-sm outline-hidden placeholder:text-muted-foreground focus-visible:ring-3 focus-visible:ring-ring"
        />
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-muted-foreground">
            {list.length === 0
              ? `One per line, or separated by commas. Up to ${MAX_EMAILS} at a time.`
              : list.length > MAX_EMAILS
                ? `${list.length} addresses pasted — only the first ${MAX_EMAILS} will be checked.`
                : `${list.length} ${list.length === 1 ? "address" : "addresses"} ready.`}
          </p>
          <Button
            type="submit"
            size="lg"
            disabled={list.length === 0 || run.isPending}
            className="border-2 border-foreground bg-brand text-brand-foreground shadow-hard-sm hover:bg-brand/90"
          >
            {run.isPending ? `Checking ${results.length} / ${total}…` : "Verify emails"}
          </Button>
        </div>
      </form>

      {results.length > 0 && (
        <section className="mt-10" aria-labelledby="results-heading">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <h2 id="results-heading" className="font-display text-2xl font-bold">
              Results
            </h2>
            <Button
              size="sm"
              variant="outline"
              disabled={counts("valid") === 0}
              onClick={() =>
                downloadText(
                  "email-shop-valid.csv",
                  toCsv([["Email"], ...results.filter((r) => r.status === "valid").map((r) => [r.email])]),
                )
              }
            >
              Download valid emails
            </Button>
          </div>
          <dl className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
            {ORDER.map((status) => (
              <div key={status} className="border-2 border-foreground bg-card p-3">
                <dt className="font-mono text-[11px] uppercase text-muted-foreground">{STATUS[status].label}</dt>
                <dd className="font-display text-3xl font-bold">{counts(status)}</dd>
              </div>
            ))}
          </dl>
          <div className="mt-5 overflow-x-auto border-2 border-foreground bg-card shadow-hard">
            <table className="w-full text-left text-sm">
              <thead className="bg-secondary font-mono text-xs uppercase">
                <tr>
                  <th className="px-4 py-2">Email</th>
                  <th className="px-4 py-2">Result</th>
                  <th className="px-4 py-2">Why</th>
                </tr>
              </thead>
              <tbody>
                {results.map((r) => (
                  <tr key={r.email} className="border-t border-border">
                    <td className="px-4 py-2 font-mono text-[13px] break-all">{r.email}</td>
                    <td className="px-4 py-2">
                      <span className={`border border-foreground px-2 py-0.5 font-mono text-xs font-semibold uppercase ${STATUS[r.status].className}`}>
                        {STATUS[r.status].label}
                      </span>
                    </td>
                    <td className="px-4 py-2 text-muted-foreground">{r.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </main>
  );
}
