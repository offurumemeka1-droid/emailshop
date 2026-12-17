import { useMemo, useState } from "react";
import { emailsFromCsv } from "@/lib/emails";

type ProviderFilter = "all" | "webmail" | "microsoft365" | "business";

const WEBMAIL_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "yahoo.co.uk", "yahoo.ca",
  "outlook.com", "hotmail.com", "live.com", "msn.com", "icloud.com",
  "me.com", "mac.com", "aol.com", "proton.me", "protonmail.com",
  "zoho.com", "gmx.com", "gmx.net", "yandex.com", "mail.com",
  "fastmail.com", "hey.com",
]);

function providerOf(email: string): Exclude<ProviderFilter, "all"> {
  const domain = email.split("@")[1]?.toLowerCase() ?? "";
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
  if (WEBMAIL_DOMAINS.has(domain)) return "webmail";
  return "business";
}

export function ContactListFilter() {
  const [sourceText, setSourceText] = useState("");
  const [filter, setFilter] = useState<ProviderFilter>("all");

  const importedEmails = useMemo(() => emailsFromCsv(sourceText), [sourceText]);
  const filteredEmails = useMemo(
    () =>
      importedEmails.filter((email) => {
        if (filter === "all") return true;
        return providerOf(email) === filter;
      }),
    [filter, importedEmails],
  );

  const handleFile = async (file?: File) => {
    if (!file) return;
    setSourceText(await file.text());
  };

  const downloadCsv = () => {
    const csv = ["email", ...filteredEmails].map((value) => `"${value.replace(/"/g, '""')}"`).join("\n");
    const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = `filtered-contacts-${filter}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <section className="mt-10 border-2 border-foreground bg-card p-4 shadow-hard sm:p-6" aria-labelledby="contact-filter-heading">
      <div className="max-w-3xl">
        <p className="font-mono text-xs font-semibold uppercase tracking-widest text-brand">Existing contacts</p>
        <h2 id="contact-filter-heading" className="mt-2 font-display text-2xl font-bold">
          Filter an authorized contact list
        </h2>
        <p className="mt-2 text-sm text-muted-foreground">
          Paste contacts you already have permission to use, or import a CSV/TXT file. This tool filters that supplied list; it does not search websites for provider-specific addresses.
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
            onChange={(event) => setSourceText(event.target.value)}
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
              <option value="webmail">Webmail addresses only</option>
              <option value="microsoft365">Recognized Microsoft 365 addresses only</option>
              <option value="business">Other business-domain addresses</option>
            </select>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-muted-foreground" aria-live="polite">
              Showing <strong>{filteredEmails.length}</strong> of {importedEmails.length} recognized addresses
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

      {filter === "microsoft365" && (
        <p className="mt-3 text-xs text-muted-foreground">
          Note: email addresses alone cannot reliably reveal Microsoft 365 hosting when a company uses its own domain. This filter identifies recognizable Microsoft 365 domains such as onmicrosoft.com and office365.com.
        </p>
      )}
      {filteredEmails.length > 0 && (
        <div className="mt-4 max-h-56 overflow-auto border border-border bg-background p-3">
          <ul className="space-y-1 font-mono text-xs">
            {filteredEmails.slice(0, 100).map((email) => <li key={email}>{email}</li>)}
          </ul>
          {filteredEmails.length > 100 && (
            <p className="mt-2 text-xs text-muted-foreground">Preview limited to 100 addresses. Export includes all {filteredEmails.length}.</p>
          )}
        </div>
      )}
    </section>
  );
}
