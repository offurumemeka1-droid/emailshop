// Client-safe rules for what a run's download contains and what happens to the run afterwards.
import { toCsv } from "./emails";

export type RunEmail = {
  email: string;
  status: string;
  reason: string;
  country: string;
  source: string;
};

const STATUS_LABELS: Record<string, string> = {
  valid: "Valid",
  risky: "Risky",
  invalid: "Invalid",
  unknown: "Not checked",
};

export function statusLabel(status: string): string {
  return STATUS_LABELS[status] ?? "Not checked";
}

/** A run is removed once its emails are downloaded, unless it is still collecting. */
export function removesRunAfterDownload(runStatus: string): boolean {
  return runStatus !== "running";
}

export function runCsv(rows: RunEmail[]): string {
  return toCsv([
    ["Email", "Status", "Reason", "Country", "Found on"],
    ...rows.map((r) => [r.email, statusLabel(r.status), r.reason, r.country, r.source]),
  ]);
}

/** All searches feed one list: an address found by several searches appears once. */
export function mergeRunEmails(rows: RunEmail[]): RunEmail[] {
  const seen = new Set<string>();
  return rows.filter((r) => {
    const key = r.email.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Which searches a download removes: every one that has finished collecting. */
export function runsRemovedAfterDownload(runs: { id: string; status: string }[]): string[] {
  return runs.filter((r) => removesRunAfterDownload(r.status)).map((r) => r.id);
}
