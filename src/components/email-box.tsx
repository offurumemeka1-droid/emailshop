import { useEffect } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { downloadText } from "@/lib/download";
import { deleteExtraction, getAllExtractedEmails, stopExtraction } from "@/lib/jobs.functions";
import { runCsv, runsRemovedAfterDownload } from "@/lib/runs";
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

const STATUS: Record<string, { label: string; className: string }> = {
  running: { label: "Running", className: "bg-brand text-brand-foreground" },
  done: { label: "Finished", className: "bg-success text-background" },
  stopped: { label: "Stopped", className: "bg-secondary text-foreground" },
};

/** One box for everything: search stats and controls live here, while the email list is viewed on the Verifier page. */
export function EmailBox({ runs, ownerKey }: { runs: Run[]; ownerKey: string }) {
  const queryClient = useQueryClient();
  const fetchEmails = useServerFn(getAllExtractedEmails);
  const stop = useServerFn(stopExtraction);
  const remove = useServerFn(deleteExtraction);
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["runs"] });

  const skipped = runs.reduce((sum, r) => sum + r.skipped, 0);
  const sites = runs.reduce((sum, r) => sum + r.sitesFound, 0);
  const anyRunning = runs.some((r) => r.status === "running");

  const emails = useQuery({
    queryKey: ["all-emails", ownerKey, runs.map((r) => r.id).join(",")],
    queryFn: () => fetchEmails({ data: { ownerKey } }),
    placeholderData: (previous) => previous,
  });
  const rows = emails.data ?? [];
  const found = rows.length;
  const count = (status: string) => rows.filter((r) => r.status === status).length;

  // All extracted emails join the verifier's list automatically
  useEffect(() => {
    if (emails.data && emails.data.length > 0) {
      addToVerifierList(emails.data.map((r) => r.email));
    }
  }, [emails.data]);

  const stopRun = useMutation({
    mutationFn: (jobId: string) => stop({ data: { ownerKey, jobId } }),
    onSuccess: refresh,
  });

  const removeRun = useMutation({
    mutationFn: (jobId: string) => remove({ data: { ownerKey, jobId } }),
    onSuccess: () => {
      refresh();
      queryClient.invalidateQueries({ queryKey: ["all-emails"] });
    },
  });

  const exportAll = useMutation({
    mutationFn: async (kind: "csv" | "copy") => {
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
      toast.success(`Downloaded ${all.length} emails.`);
    },
    onError: () => toast.error("That didn't work. Please try again."),
  });

  return (
    <div className="mt-4 border-2 border-foreground bg-card shadow-hard" data-testid="email-box">
      <div className="p-4 sm:p-5">
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Stat label="Emails found" value={found} strong />
          <Stat label="Active searches" value={runs.length} />
          <Stat label="Websites found" value={sites} />
          <Stat label="Gmail / Outlook left out" value={skipped} />
        </dl>
        {rows.length > 0 && (
          <dl
            className="mt-3 grid grid-cols-3 gap-3 border-t border-border pt-3"
            data-testid="check-counts"
          >
            <Stat label="Valid" value={count("valid")} />
            <Stat label="Risky" value={count("risky")} />
            <Stat label="Invalid" value={count("invalid")} />
          </dl>
        )}

        {runs.length > 0 && (
          <ul className="mt-4 divide-y divide-border border-y border-border" aria-label="Searches">
            {runs.map((run) => {
              const status = STATUS[run.status] ?? { label: run.status, className: "bg-secondary" };
              return (
                <li key={run.id} className="py-2" data-testid="search-row">
                  <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-semibold">
                        {run.keyword}{" "}
                        <span className="font-normal text-muted-foreground">
                          · {run.placeLabel}
                        </span>
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {run.emailsFound} emails · {run.countriesDone} / {run.countriesTotal}{" "}
                        countries
                        {run.status === "running" && run.pagesLeft > 0
                          ? ` · ${run.pagesLeft} pages still to read`
                          : ""}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <span
                        className={`border border-foreground px-2 py-0.5 font-mono text-[11px] font-semibold uppercase ${status.className}`}
                      >
                        {status.label}
                      </span>
                      {run.status === "running" ? (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={stopRun.isPending}
                          onClick={() => stopRun.mutate(run.id)}
                        >
                          Stop
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={removeRun.isPending}
                          onClick={() => removeRun.mutate(run.id)}
                        >
                          Remove
                        </Button>
                      )}
                    </div>
                  </div>
                  {run.note &&
                    run.note !== "Search didn't work for some countries, so they were skipped." && (
                      <p className="mt-1 text-sm font-medium text-destructive">{run.note}</p>
                    )}
                </li>
              );
            })}
          </ul>
        )}

        {anyRunning && (
          <p className="mt-3 text-sm text-muted-foreground">
            You can close this page — searches carry on and the emails wait for you here.
          </p>
        )}

        <div className="mt-4 flex flex-wrap gap-2">
          <Button
            size="sm"
            disabled={found === 0 || exportAll.isPending}
            onClick={() => exportAll.mutate("csv")}
          >
            Download CSV
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={found === 0 || exportAll.isPending}
            onClick={() => exportAll.mutate("copy")}
          >
            Copy emails
          </Button>
          <Button size="sm" variant="outline" asChild>
            <Link to="/verify">Open verifier list</Link>
          </Button>
        </div>
        <p className="mt-2 text-xs text-muted-foreground">
          Every email here is added to the verifier list automatically.
        </p>
      </div>
    </div>
  );
}

function Stat({
  label,
  value,
  strong,
}: {
  label: string;
  value: string | number;
  strong?: boolean;
}) {
  return (
    <div>
      <dt className="font-mono text-[11px] uppercase text-muted-foreground">{label}</dt>
      <dd className={`font-display font-bold ${strong ? "text-3xl text-brand" : "text-xl"}`}>
        {value}
      </dd>
    </div>
  );
}
