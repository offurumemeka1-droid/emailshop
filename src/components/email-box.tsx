import { useEffect } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { downloadText } from "@/lib/download";
import { deleteExtraction, getAllExtractedEmails, stopExtraction } from "@/lib/jobs.functions";
import { runCsv, runsRemovedAfterDownload, statusLabel } from "@/lib/runs";
import { addToVerifierList } from "@/lib/verifier-list";

export type Run = {
  id: string;
  keyword: string;
  placeLabel: string;
  status: string;
  createdAt: string;
  countriesTotal: number;
  countriesDone: number;
  sitesFound: number;
  pagesLeft: number;
  emailsFound: number;
  skipped: number;
  note: string | null;
  autoVerify: boolean;
  validCount: number;
  riskyCount: number;
  invalidCount: number;
};

const CHECK_BADGE: Record<string, string> = {
  valid: "bg-success text-background",
  risky: "bg-secondary text-foreground",
  invalid: "bg-destructive text-background",
};

const STATUS: Record<string, { label: string; className: string }> = {
  running: { label: "Running", className: "bg-brand text-brand-foreground" },
  done: { label: "Finished", className: "bg-success text-background" },
  stopped: { label: "Stopped", className: "bg-secondary text-foreground" },
};

const PREVIEW_ROWS = 500;

/** One box for everything: every search adds its emails to the same list. */
export function EmailBox({ runs, ownerKey }: { runs: Run[]; ownerKey: string }) {
  const queryClient = useQueryClient();
  const fetchEmails = useServerFn(getAllExtractedEmails);
  const stop = useServerFn(stopExtraction);
  const remove = useServerFn(deleteExtraction);
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["runs"] });

  const found = runs.reduce((sum, r) => sum + r.emailsFound, 0);
  const skipped = runs.reduce((sum, r) => sum + r.skipped, 0);
  const sites = runs.reduce((sum, r) => sum + r.sitesFound, 0);
  const anyRunning = runs.some((r) => r.status === "running");

  const emails = useQuery({
    queryKey: ["all-emails", ownerKey, runs.map((r) => r.id).join(","), found],
    queryFn: () => fetchEmails({ data: { ownerKey } }),
    enabled: found > 0,
    placeholderData: (previous) => previous,
  });
  const rows = found > 0 ? (emails.data ?? []) : [];
  const count = (status: string) => rows.filter((r) => r.status === status).length;

  // Everything that lands here also joins the verifier's list.
  useEffect(() => {
    if (emails.data && emails.data.length > 0) addToVerifierList(emails.data.map((r) => r.email));
  }, [emails.data]);

  const stopRun = useMutation({
    mutationFn: (jobId: string) => stop({ data: { ownerKey, jobId } }),
    onSuccess: refresh,
  });
  const removeRun = useMutation({
    mutationFn: (jobId: string) => remove({ data: { ownerKey, jobId } }),
    onSuccess: refresh,
  });
  const exportAll = useMutation({
    mutationFn: async (kind: "csv" | "copy") => {
      // Decide which searches go before fetching, so nothing found later is lost.
      const finished = runsRemovedAfterDownload(runs);
      const all = await fetchEmails({ data: { ownerKey } });
      if (all.length === 0) throw new Error("Nothing to download");
      addToVerifierList(all.map((r) => r.email));
      if (kind === "copy") {
        await navigator.clipboard.writeText(all.map((r) => r.email).join("\n"));
        toast.success(`Copied ${all.length} emails`);
        return;
      }
      downloadText("email-shop-emails.csv", runCsv(all));
      await Promise.all(finished.map((jobId) => remove({ data: { ownerKey, jobId } })));
      await refresh();
      toast.success(
        finished.length === runs.length
          ? `Downloaded ${all.length} emails. The box was cleared.`
          : `Downloaded ${all.length} emails so far. Searches still going stay in the box.`,
      );
    },
    onError: () => toast.error("That didn't work. Please try again."),
  });

  return (
    <div className="mt-4 border-2 border-foreground bg-card shadow-hard" data-testid="email-box">
      <div className="p-4 sm:p-5">
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Stat label="Emails found" value={found > 0 && emails.data ? rows.length : found} strong />
          <Stat label="Searches" value={runs.length} />
          <Stat label="Websites found" value={sites} />
          <Stat label="Gmail / Outlook left out" value={skipped} />
        </dl>
        {rows.length > 0 && (
          <dl className="mt-3 grid grid-cols-3 gap-3 border-t border-border pt-3" data-testid="check-counts">
            <Stat label="Valid" value={count("valid")} />
            <Stat label="Risky" value={count("risky")} />
            <Stat label="Invalid" value={count("invalid")} />
          </dl>
        )}

        <ul className="mt-4 divide-y divide-border border-y border-border" aria-label="Searches">
          {runs.map((run) => {
            const status = STATUS[run.status] ?? { label: run.status, className: "bg-secondary" };
            return (
              <li key={run.id} className="py-2" data-testid="search-row">
                <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-semibold">
                      {run.keyword} <span className="font-normal text-muted-foreground">· {run.placeLabel}</span>
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {run.emailsFound} emails · {run.countriesDone} / {run.countriesTotal} countries
                      {run.status === "running" && run.pagesLeft > 0 ? ` · ${run.pagesLeft} pages still to read` : ""}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <span className={`border border-foreground px-2 py-0.5 font-mono text-[11px] font-semibold uppercase ${status.className}`}>
                      {status.label}
                    </span>
                    {run.status === "running" ? (
                      <Button size="sm" variant="outline" disabled={stopRun.isPending} onClick={() => stopRun.mutate(run.id)}>
                        Stop
                      </Button>
                    ) : (
                      <Button size="sm" variant="ghost" disabled={removeRun.isPending} onClick={() => removeRun.mutate(run.id)}>
                        Remove
                      </Button>
                    )}
                  </div>
                </div>
                {run.note && <p className="mt-1 text-sm font-medium text-destructive">{run.note}</p>}
              </li>
            );
          })}
        </ul>

        {anyRunning && (
          <p className="mt-3 text-sm text-muted-foreground">
            You can close this page — searches carry on and the emails wait for you here.
          </p>
        )}

        <div className="mt-4 flex flex-wrap gap-2">
          <Button size="sm" disabled={found === 0 || exportAll.isPending} onClick={() => exportAll.mutate("csv")}>
            Download CSV
          </Button>
          <Button size="sm" variant="outline" disabled={found === 0 || exportAll.isPending} onClick={() => exportAll.mutate("copy")}>
            Copy emails
          </Button>
          <Button size="sm" variant="outline" asChild>
            <Link to="/verify">Open verifier list</Link>
          </Button>
        </div>
        <p className="mt-2 text-xs text-muted-foreground">
          Every email here is added to the verifier list automatically. Downloading the CSV clears finished
          searches from this box.
        </p>
      </div>

      {found > 0 && (
        <div className="border-t-2 border-foreground">
          {!emails.data ? (
            <p className="p-4 text-sm text-muted-foreground">Loading emails…</p>
          ) : (
            <div className="max-h-[32rem] overflow-auto">
              <table className="w-full text-left text-sm">
                <thead className="sticky top-0 bg-secondary font-mono text-xs uppercase">
                  <tr>
                    <th className="px-4 py-2">Email</th>
                    <th className="px-4 py-2">Check</th>
                    <th className="px-4 py-2">Country</th>
                    <th className="hidden px-4 py-2 sm:table-cell">Found on</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.slice(0, PREVIEW_ROWS).map((r) => (
                    <tr key={r.email} className="border-t border-border">
                      <td className="px-4 py-1.5 font-mono text-[13px] break-all">{r.email}</td>
                      <td className="px-4 py-1.5">
                        <span
                          title={r.reason}
                          className={`border border-foreground px-1.5 py-0.5 font-mono text-[11px] font-semibold uppercase whitespace-nowrap ${CHECK_BADGE[r.status] ?? "bg-card text-muted-foreground"}`}
                        >
                          {statusLabel(r.status)}
                        </span>
                        {r.reason && <span className="mt-0.5 block text-xs text-muted-foreground">{r.reason}</span>}
                      </td>
                      <td className="px-4 py-1.5">{r.country}</td>
                      <td className="hidden max-w-xs truncate px-4 py-1.5 text-muted-foreground sm:table-cell">
                        {r.source}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {rows.length > PREVIEW_ROWS && (
                <p className="p-3 text-xs text-muted-foreground">
                  Showing the first {PREVIEW_ROWS} of {rows.length}. Download the CSV for all of them.
                </p>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function Stat({ label, value, strong }: { label: string; value: string | number; strong?: boolean }) {
  return (
    <div>
      <dt className="font-mono text-[11px] uppercase text-muted-foreground">{label}</dt>
      <dd className={`font-display font-bold ${strong ? "text-3xl text-brand" : "text-xl"}`}>{value}</dd>
    </div>
  );
}
