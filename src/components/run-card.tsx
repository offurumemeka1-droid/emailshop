import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { downloadText } from "@/lib/download";
import { deleteExtraction, getExtractionEmails, stopExtraction } from "@/lib/jobs.functions";
import { removesRunAfterDownload, runCsv, statusLabel } from "@/lib/runs";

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

const PREVIEW_ROWS = 200;

export function RunCard({ run, ownerKey }: { run: Run; ownerKey: string }) {
  // Found emails stay on the page until they are downloaded.
  const [open, setOpen] = useState(true);
  const queryClient = useQueryClient();
  const fetchEmails = useServerFn(getExtractionEmails);
  const stop = useServerFn(stopExtraction);
  const remove = useServerFn(deleteExtraction);
  const input = { data: { ownerKey, jobId: run.id } };
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["runs"] });

  const emails = useQuery({
    queryKey: ["run-emails", run.id, run.emailsFound],
    queryFn: () => fetchEmails(input),
    enabled: open && run.emailsFound > 0,
    placeholderData: (previous) => previous,
  });
  const stopRun = useMutation({ mutationFn: () => stop(input), onSuccess: refresh });
  const removeRun = useMutation({ mutationFn: () => remove(input), onSuccess: refresh });
  const exportRun = useMutation({
    mutationFn: async (kind: "csv" | "copy") => {
      const rows = await fetchEmails(input);
      if (kind === "csv") {
        if (rows.length === 0) throw new Error("Nothing to download");
        downloadText(
          `email-shop-${run.keyword.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}.csv`,
          runCsv(rows),
        );
        if (removesRunAfterDownload(run.status)) {
          await remove(input);
          await refresh();
          toast.success(`Downloaded ${rows.length} emails. The run was removed from this page.`);
        } else {
          toast.success(`Downloaded ${rows.length} emails so far. The run is still going.`);
        }
      } else {
        await navigator.clipboard.writeText(rows.map((r) => r.email).join("\n"));
        toast.success(`Copied ${rows.length} emails`);
      }
    },
    onError: () => toast.error("That didn't work. Please try again."),
  });

  const status = STATUS[run.status] ?? { label: run.status, className: "bg-secondary" };
  const percent = run.countriesTotal ? Math.round((run.countriesDone / run.countriesTotal) * 100) : 0;
  const rows = emails.data ?? [];

  return (
    <li className="border-2 border-foreground bg-card shadow-hard" data-testid="run-card">
      <div className="p-4 sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="truncate font-display text-lg font-bold">{run.keyword}</h3>
            <p className="text-sm text-muted-foreground">
              {run.placeLabel} · started {new Date(run.createdAt).toLocaleString()}
            </p>
          </div>
          <span className={`border border-foreground px-2 py-0.5 font-mono text-xs font-semibold uppercase ${status.className}`}>
            {status.label}
          </span>
        </div>

        <div className="mt-4 h-2 border border-foreground bg-secondary" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100} aria-label="Countries searched">
          <div className="h-full bg-brand transition-all" style={{ width: `${percent}%` }} />
        </div>

        <dl className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Stat label="Emails found" value={run.emailsFound} strong />
          <Stat label="Countries searched" value={`${run.countriesDone} / ${run.countriesTotal}`} />
          <Stat label="Websites found" value={run.sitesFound} />
          <Stat label="Gmail / Outlook left out" value={run.skipped} />
        </dl>
        {run.autoVerify && run.emailsFound > 0 && (
          <dl className="mt-3 grid grid-cols-3 gap-3 border-t border-border pt-3" data-testid="check-counts">
            <Stat label="Valid" value={run.validCount} />
            <Stat label="Risky" value={run.riskyCount} />
            <Stat label="Invalid" value={run.invalidCount} />
          </dl>
        )}

        {run.status === "running" && (
          <p className="mt-3 text-sm text-muted-foreground">
            {run.pagesLeft > 0 ? `${run.pagesLeft} pages still to read. ` : ""}
            You can close this page — the run carries on and waits for you here.
          </p>
        )}
        {run.note && <p className="mt-3 text-sm font-medium text-destructive">{run.note}</p>}

        <div className="mt-4 flex flex-wrap gap-2">
          <Button size="sm" onClick={() => setOpen((v) => !v)} disabled={run.emailsFound === 0}>
            {open ? "Hide emails" : "Show emails"}
          </Button>
          <Button size="sm" variant="outline" disabled={run.emailsFound === 0 || exportRun.isPending} onClick={() => exportRun.mutate("csv")}>
            Download CSV
          </Button>
          <Button size="sm" variant="outline" disabled={run.emailsFound === 0 || exportRun.isPending} onClick={() => exportRun.mutate("copy")}>
            Copy emails
          </Button>
          {run.status === "running" ? (
            <Button size="sm" variant="outline" disabled={stopRun.isPending} onClick={() => stopRun.mutate()}>
              Stop
            </Button>
          ) : (
            <Button size="sm" variant="ghost" disabled={removeRun.isPending} onClick={() => removeRun.mutate()}>
              Delete
            </Button>
          )}
        </div>
        {run.status !== "running" && run.emailsFound > 0 && (
          <p className="mt-2 text-xs text-muted-foreground">
            Downloading the CSV removes this run from the page.
          </p>
        )}
      </div>

      {open && run.emailsFound > 0 && (
        <div className="border-t-2 border-foreground">
          {emails.isPending ? (
            <p className="p-4 text-sm text-muted-foreground">Loading emails…</p>
          ) : (
            <div className="max-h-96 overflow-auto">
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
                    <tr key={`${r.email}-${r.country}`} className="border-t border-border">
                      <td className="px-4 py-1.5 font-mono text-[13px] break-all">{r.email}</td>
                      <td className="px-4 py-1.5">
                        <span
                          title={r.reason}
                          className={`border border-foreground px-1.5 py-0.5 font-mono text-[11px] font-semibold uppercase whitespace-nowrap ${CHECK_BADGE[r.status] ?? "bg-card text-muted-foreground"}`}
                        >
                          {statusLabel(r.status)}
                        </span>
                        {r.reason && (
                          <span className="mt-0.5 block text-xs text-muted-foreground">{r.reason}</span>
                        )}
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
    </li>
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
