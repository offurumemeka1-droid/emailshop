import { useEffect, useMemo, useRef, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { downloadText } from "@/lib/download";
import {
  emailsFromCsv,
  isBlockedProvider,
  parseEmailList,
  toCsv,
  type VerifyResult,
  type VerifyStatus,
} from "@/lib/emails";
import { useOwnerKey } from "@/hooks/use-owner-key";
import { getAllExtractedEmails } from "@/lib/jobs.functions";
import { addRecipientsToSender } from "@/lib/sender-settings";
import {
  addToListText,
  parseEmailList as parseVerifierList,
  readVerifierText,
  stripBlockedProviders,
  VERIFIER_LIMIT,
  writeVerifierText,
} from "@/lib/verifier-list";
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

const MAX_EMAILS = VERIFIER_LIMIT;
const MAX_IMPORT_BYTES = 10 * 1024 * 1024; // 10 MB
const BATCH = 25;
const PARALLEL = 4;
const SHOWN_ROWS = 1000;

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

  const ownerKey = useOwnerKey();
  const fetchExtracted = useServerFn(getAllExtractedEmails);
  const [loaded, setLoaded] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setText(readVerifierText());
    setLoaded(true);
  }, []);

  useEffect(() => {
    if (!ownerKey) return;
    let cancelled = false;
    fetchExtracted({ data: { ownerKey } })
      .then((rows) => {
        if (!cancelled && rows.length > 0)
          setText((prev) =>
            addToListText(
              prev,
              rows.map((r) => r.email),
            ),
          );
      })
      .catch(() => {
        // list saved on device still works
      });
    return () => {
      cancelled = true;
    };
  }, [ownerKey, fetchExtracted]);

  useEffect(() => {
    if (loaded) writeVerifierText(text);
  }, [loaded, text]);

  const list = useMemo(() => parseEmailList(text), [text]);

  /** Reads a CSV or TXT file and appends valid non-blocked addresses to the verifier list */
  const importFile = async (file: File) => {
    if (file.size > MAX_IMPORT_BYTES) {
      toast.error("That file is too big. Please use a file under 10 MB.");
      return;
    }
    try {
      const found = emailsFromCsv(await file.text());
      if (found.length === 0) {
        toast.error("No email addresses were found in that file.");
        return;
      }
      const before = new Set(parseEmailList(text));
      // Exclude repeats and blocked providers (Gmail, Outlook, Office 365/465)
      const allowed = found.filter((e) => !isBlockedProvider(e));
      const blockedCount = found.length - allowed.length;
      const fresh = allowed.filter((e) => !before.has(e));
      const spaceLeft = Math.max(0, MAX_EMAILS - before.size);
      const accepted = fresh.slice(0, spaceLeft);
      const added = accepted.length;

      setText((prev) => addToListText(prev, accepted));

      if (accepted.length < fresh.length) {
        toast.warning(
          `The list has reached its ${MAX_EMAILS.toLocaleString("en-US")}-address limit; extra addresses were not added.`,
        );
      }

      if (blockedCount > 0) {
        toast.info(
          `Filtered out ${blockedCount.toLocaleString("en-US")} Outlook, Office 365/465, or Gmail ${blockedCount === 1 ? "address" : "addresses"}.`,
        );
      }

      toast.success(
        added === 0
          ? "Every valid address in that file is already in the list."
          : `Added ${added.toLocaleString("en-US")} ${added === 1 ? "address" : "addresses"} from ${file.name}.`,
      );
    } catch {
      toast.error("That file could not be read. Please try another one.");
    }
  };

  const handleCleanBlocked = () => {
    const { cleaned, removed } = stripBlockedProviders(text);
    if (removed === 0) {
      toast.info("No Outlook, Office 365/465, or Gmail addresses found in the list.");
    } else {
      setText(cleaned);
      toast.success(
        `Removed ${removed.toLocaleString("en-US")} Outlook, Office 365/465, or Gmail ${removed === 1 ? "address" : "addresses"} from the list.`,
      );
    }
  };

  const run = useMutation({
    mutationFn: async () => {
      // Split into unique addresses and cap at MAX_EMAILS
      const emails = parseEmailList(text).slice(0, MAX_EMAILS);
      setResults([]);
      setTotal(emails.length);

      let next = 0;
      const all: VerifyResult[] = [];
      await Promise.all(
        Array.from({ length: PARALLEL }, async () => {
          while (next < emails.length) {
            const start = next;
            next += BATCH;
            const batch = await verify({ data: { emails: emails.slice(start, start + BATCH) } });
            all.push(...batch);
            setResults(all.slice());
          }
        }),
      );

      // Automatically sync valid non-blocked emails only to the Sender
      const validEmails = all
        .filter((r) => r.status === "valid" && !isBlockedProvider(r.email))
        .map((r) => r.email);

      if (validEmails.length > 0) {
        addRecipientsToSender(validEmails);
        toast.success(
          `${validEmails.length} valid ${validEmails.length === 1 ? "email" : "emails"} added to Sender.`,
        );
      }
    },
    onError: () => toast.error("Checking stopped partway. Please try again."),
  });

  const tally = useMemo(() => {
    const t: Record<VerifyStatus, number> = { valid: 0, risky: 0, invalid: 0, unknown: 0 };
    for (const r of results) t[r.status] += 1;
    return t;
  }, [results]);

  const counts = (status: VerifyStatus) => tally[status];

  return (
    <main className="mx-auto max-w-5xl px-4 py-10">
      <section className="max-w-3xl">
        <p className="font-mono text-xs font-semibold uppercase tracking-widest text-brand">
          Email verifier
        </p>
        <h1 className="mt-2 font-display text-4xl leading-[1.05] font-extrabold tracking-tight sm:text-6xl">
          Check a list before you send.
        </h1>
        <p className="mt-4 text-lg text-muted-foreground">
          Paste addresses or import a file and Email Shop checks the format, whether the domain
          exists and whether it can receive email. Outlook, Office 365/465, and Gmail are automatically removed.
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
              ? `One per line, or separated by commas. Up to ${MAX_EMAILS.toLocaleString("en-US")} at a time. Extracted emails are added here automatically.`
              : list.length > MAX_EMAILS
                ? `${list.length.toLocaleString("en-US")} addresses pasted — only the first ${MAX_EMAILS.toLocaleString("en-US")} will be checked.`
                : `${list.length.toLocaleString("en-US")} ${list.length === 1 ? "address" : "addresses"} ready.`}
          </p>
          <div className="flex flex-wrap gap-2">
            <input
              ref={fileRef}
              type="file"
              accept=".csv,.txt,text/csv,text/plain"
              aria-label="File to import (.csv, .txt)"
              className="sr-only"
              tabIndex={-1}
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = "";
                if (file) void importFile(file);
              }}
            />
            <Button
              type="button"
              size="lg"
              variant="outline"
              disabled={run.isPending}
              onClick={() => fileRef.current?.click()}
            >
              Import file (.csv, .txt)
            </Button>
            {list.length > 0 && (
              <>
                <Button
                  type="button"
                  size="lg"
                  variant="outline"
                  disabled={run.isPending}
                  onClick={handleCleanBlocked}
                >
                  Remove Gmail &amp; Outlook
                </Button>
                <Button
                  type="button"
                  size="lg"
                  variant="outline"
                  disabled={run.isPending}
                  onClick={() => setText("")}
                >
                  Clear list
                </Button>
              </>
            )}
            <Button
              type="submit"
              size="lg"
              disabled={list.length === 0 || run.isPending}
              className="border-2 border-foreground bg-brand text-brand-foreground shadow-hard-sm hover:bg-brand/90"
            >
              {run.isPending ? `Checking ${results.length} / ${total}…` : "Verify emails"}
            </Button>
          </div>
        </div>
      </form>

      {results.length > 0 && (
        <section className="mt-10" aria-labelledby="results-heading">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <h2 id="results-heading" className="font-display text-2xl font-bold">
              Results
            </h2>
            <div className="flex flex-wrap items-center gap-2">
              {counts("valid") > 0 && (
                <Link to="/send">
                  <Button
                    size="sm"
                    className="border-2 border-foreground bg-brand text-brand-foreground shadow-hard-sm hover:bg-brand/90"
                  >
                    Open in Sender ({counts("valid")})
                  </Button>
                </Link>
              )}
              <Button
                size="sm"
                variant="outline"
                disabled={counts("valid") === 0}
                onClick={() =>
                  downloadText(
                    "email-shop-valid.csv",
                    toCsv([
                      ["Email"],
                      ...results
                        .filter((r) => r.status === "valid" && !isBlockedProvider(r.email))
                        .map((r) => [r.email]),
                    ]),
                  )
                }
              >
                Download valid emails
              </Button>
            </div>
          </div>
          <dl className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
            {ORDER.map((status) => (
              <div key={status} className="border-2 border-foreground bg-card p-3">
                <dt className="font-mono text-[11px] uppercase text-muted-foreground">
                  {STATUS[status].label}
                </dt>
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
                {results.slice(0, SHOWN_ROWS).map((r) => (
                  <tr key={r.email} className="border-t border-border">
                    <td className="px-4 py-2 font-mono text-[13px] break-all">{r.email}</td>
                    <td className="px-4 py-2">
                      <span
                        className={`border border-foreground px-2 py-0.5 font-mono text-xs font-semibold uppercase ${STATUS[r.status].className}`}
                      >
                        {STATUS[r.status].label}
                      </span>
                    </td>
                    <td className="px-4 py-2 text-muted-foreground">{r.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {results.length > SHOWN_ROWS && (
              <p className="p-3 text-xs text-muted-foreground">
                Showing the first {SHOWN_ROWS.toLocaleString("en-US")} of{" "}
                {results.length.toLocaleString("en-US")} results. The counts and the download cover
                all of them.
              </p>
            )}
          </div>
        </section>
      )}
    </main>
  );
}
