import { useMemo, useState } from "react";
import { emailsFromCsv } from "@/lib/emails";

type ProviderFilter = "all" | "cpanel" | "microsoft365" | "business" | "unknown";
type DnsProvider = "microsoft365" | "cpanel" | "business" | "unknown";
type DnsResult = { provider: DnsProvider; mx: string[]; checkedAt: number };

const MICROSOFT_MX = ["mail.protection.outlook.com"];
const CPANEL_MX = ["cpanel", "web-hosting.com"];

function isCpanelMx(host: string, domain: string): boolean {
  // cPanel commonly uses mail.<domain>; server names may also explicitly contain cPanel.
  // This is a best-effort DNS heuristic, not definitive proof of the hosting control panel.
  return (
    host === `mail.${domain}` ||
    host.includes("cpanel") ||
    CPANEL_MX.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))
  );
}

function emailDomain(email: string): string {
  return email.split("@")[1]?.toLowerCase().replace(/\.$/, "") ?? "";
}

function providerOf(email: string): Exclude<ProviderFilter, "all" | "unknown"> {
  const domain = emailDomain(email);
  if (
    domain === "onmicrosoft.com" ||
    domain.endsWith(".onmicrosoft.com") ||
    domain === "office365.com" ||
    domain.endsWith(".office365.com") ||
    domain === "office.com" ||
    domain.endsWith(".office.com") ||
    domain === "microsoft365.com"
  ) {
    return "microsoft365";
  }
  return "business";
}

function normalizeMx(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^\d+\s+/, "")
    .replace(/\.$/, "");
}

function classifyMx(mxHosts: string[], domain: string): DnsProvider {
  if (
    mxHosts.some((host) =>
      MICROSOFT_MX.some((suffix) => host === suffix || host.endsWith(`.${suffix}`)),
    )
  ) {
    return "microsoft365";
  }
  if (mxHosts.some((host) => isCpanelMx(host, domain))) {
    return "cpanel";
  }
  return mxHosts.length > 0 ? "business" : "unknown";
}

async function lookupMx(domain: string): Promise<DnsResult> {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 8000);
  try {
    const url = new URL("https://cloudflare-dns.com/dns-query");
    url.searchParams.set("name", domain);
    url.searchParams.set("type", "MX");
    const response = await fetch(url, {
      headers: { accept: "application/dns-json" },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`DNS lookup failed (${response.status})`);
    const data = (await response.json()) as {
      Status?: number;
      Answer?: Array<{ type?: number; data?: string }>;
    };
    if (data.Status !== 0) {
      return { provider: "unknown", mx: [], checkedAt: Date.now() };
    }
    const mx = (data.Answer ?? [])
      .filter((answer) => answer.type === 15 && typeof answer.data === "string")
      .map((answer) => normalizeMx(answer.data!));
    return { provider: classifyMx(mx, domain), mx, checkedAt: Date.now() };
  } finally {
    window.clearTimeout(timeout);
  }
}

export function ContactListFilter() {
  const [sourceText, setSourceText] = useState("");
  const [filter, setFilter] = useState<ProviderFilter>("all");
  const [dnsResults, setDnsResults] = useState<Record<string, DnsResult>>({});
  const [isClassifying, setIsClassifying] = useState(false);
  const [dnsProgress, setDnsProgress] = useState({ done: 0, total: 0 });
  const [dnsError, setDnsError] = useState("");

  const importedEmails = useMemo(() => emailsFromCsv(sourceText), [sourceText]);
  const domainsToCheck = useMemo(
    () => [...new Set(importedEmails.map(emailDomain).filter(Boolean))],
    [importedEmails],
  );

  const filteredEmails = useMemo(
    () =>
      importedEmails.filter((email) => {
        if (filter === "all") return true;
        const knownProvider = providerOf(email);
        const dnsProvider = dnsResults[emailDomain(email)]?.provider;
        if (filter === "unknown") return dnsProvider === "unknown";
        if (filter === "microsoft365")
          return knownProvider === "microsoft365" || dnsProvider === "microsoft365";
        if (filter === "cpanel") return dnsProvider === "cpanel";
        return knownProvider === "business" && (!dnsProvider || dnsProvider === "business");
      }),
    [dnsResults, filter, importedEmails],
  );

  const handleFile = async (file?: File) => {
    if (!file) return;
    setSourceText(await file.text());
    setDnsResults({});
    setDnsError("");
  };

  const classifyDomains = async () => {
    if (domainsToCheck.length === 0 || isClassifying) return;
    setIsClassifying(true);
    setDnsError("");
    const pending = domainsToCheck.filter((domain) => !dnsResults[domain]);
    setDnsProgress({ done: 0, total: pending.length });
    let done = 0;
    const nextResults: Record<string, DnsResult> = {};

    // Limit concurrent public DNS requests to avoid flooding the resolver.
    for (let index = 0; index < pending.length; index += 4) {
      const batch = pending.slice(index, index + 4);
      const results = await Promise.all(
        batch.map(async (domain) => {
          try {
            return [domain, await lookupMx(domain)] as const;
          } catch {
            return [
              domain,
              { provider: "unknown", mx: [], checkedAt: Date.now() } as DnsResult,
            ] as const;
          }
        }),
      );
      for (const [domain, result] of results) {
        nextResults[domain] = result;
        done += 1;
      }
      setDnsProgress({ done, total: pending.length });
    }

    setDnsResults((current) => ({ ...current, ...nextResults }));
    if (Object.values(nextResults).some((result) => result.provider === "unknown")) {
      setDnsError(
        "Some domains returned no MX record or could not be checked. They remain unclassified.",
      );
    }
    setIsClassifying(false);
  };

  const handleSourceChange = (value: string) => {
    setSourceText(value);
    setDnsResults({});
    setDnsError("");
  };

  const downloadCsv = () => {
    const csv = ["email", ...filteredEmails]
      .map((value) => `"${value.replace(/"/g, '""')}"`)
      .join("\n");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `filtered-contacts-${filter}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  const checkedCount = domainsToCheck.filter((domain) => dnsResults[domain]).length;

  return (
    <section
      className="mt-10 border-2 border-foreground bg-card p-4 shadow-hard sm:p-6"
      aria-labelledby="contact-filter-heading"
    >
      <div className="max-w-3xl">
        <p className="font-mono text-xs font-semibold uppercase tracking-widest text-brand">
          Existing contacts
        </p>
        <h2 id="contact-filter-heading" className="mt-2 font-display text-2xl font-bold">
          Filter an authorized contact list
        </h2>
        <p className="mt-2 text-sm text-muted-foreground">
          Paste contacts you already have permission to use, or import a CSV/TXT file. This tool
          classifies only the supplied list; it does not search websites for provider-specific
          addresses.
        </p>
      </div>

      <div className="mt-5 grid gap-4 md:grid-cols-2">
        <div>
          <label htmlFor="contact-list" className="mb-1.5 block text-sm font-semibold">
            Paste email addresses or CSV contents
          </label>
          <textarea
            id="contact-list"
            value={sourceText}
            onChange={(event) => handleSourceChange(event.target.value)}
            rows={6}
            placeholder="name@example.com, another@example.com"
            className="w-full border-2 border-foreground bg-background p-3 text-sm outline-hidden focus-visible:ring-3 focus-visible:ring-ring"
          />
        </div>
        <div className="flex flex-col gap-4">
          <div>
            <label htmlFor="contact-file" className="mb-1.5 block text-sm font-semibold">
              Or import a CSV/TXT file
            </label>
            <input
              id="contact-file"
              type="file"
              accept=".csv,.txt,text/csv,text/plain"
              onChange={(event) => void handleFile(event.target.files?.[0])}
              className="block w-full text-sm file:mr-3 file:border-2 file:border-foreground file:bg-card file:px-3 file:py-2 file:font-semibold"
            />
          </div>
          <div>
            <label htmlFor="provider-filter" className="mb-1.5 block text-sm font-semibold">
              Show contacts
            </label>
            <select
              id="provider-filter"
              value={filter}
              onChange={(event) => setFilter(event.target.value as ProviderFilter)}
              className="h-11 w-full border-2 border-foreground bg-background px-3 text-sm"
            >
              <option value="all">All email addresses</option>
              <option value="cpanel">cPanel Webmail addresses</option>
              <option value="microsoft365">Microsoft 365-hosted addresses</option>
              <option value="business">Other business mail providers</option>
              <option value="unknown">Unknown / no MX result</option>
            </select>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-muted-foreground" aria-live="polite">
              Showing <strong>{filteredEmails.length}</strong> of {importedEmails.length} recognized
              addresses
            </p>
            <button
              type="button"
              onClick={downloadCsv}
              disabled={filteredEmails.length === 0}
              className="h-10 border-2 border-foreground bg-brand px-4 text-sm font-semibold text-brand-foreground shadow-hard-sm disabled:cursor-not-allowed disabled:opacity-50"
            >
              Export filtered CSV
            </button>
          </div>
        </div>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => void classifyDomains()}
          disabled={isClassifying || domainsToCheck.length === 0}
          className="h-10 border-2 border-foreground bg-secondary px-4 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-50"
        >
          {isClassifying
            ? `Checking MX records… ${dnsProgress.done}/${dnsProgress.total}`
            : "Classify domains using DNS"}
        </button>
        <p className="text-xs text-muted-foreground" aria-live="polite">
          {checkedCount} of {domainsToCheck.length} domains checked
        </p>
      </div>
      <p className="mt-2 text-xs text-muted-foreground">
        Uses public DNS MX records to estimate the mail provider. cPanel Webmail is identified using
        common cPanel/shared-hosting MX patterns such as mail.domain.com or hostnames containing
        “cpanel”; this is a best-effort estimate because MX records alone cannot prove that a server
        runs cPanel. Microsoft 365 is identified by MX hosts ending in mail.protection.outlook.com.
        DNS does not confirm that an individual mailbox exists.
      </p>
      {dnsError && (
        <p className="mt-2 text-xs text-amber-700" role="status">
          {dnsError}
        </p>
      )}

      {filteredEmails.length > 0 && (
        <div className="mt-4 max-h-56 overflow-auto border border-border bg-background p-3">
          <ul className="space-y-1 font-mono text-xs">
            {filteredEmails.slice(0, 100).map((email) => (
              <li key={email}>{email}</li>
            ))}
          </ul>
          {filteredEmails.length > 100 && (
            <p className="mt-2 text-xs text-muted-foreground">
              Preview limited to 100 addresses. Export includes all {filteredEmails.length}.
            </p>
          )}
        </div>
      )}
    </section>
  );
}
