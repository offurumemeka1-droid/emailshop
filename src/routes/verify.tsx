import { useEffect, useMemo, useRef, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
  readVerifierText,
  stripBlockedProviders,
  VERIFIER_LIMIT,
  writeVerifierText,
} from "@/lib/verifier-list";
import {
  clearVerifierJob,
  getActiveVerifierJob,
  nudgeVerifierProcessor,
  startVerifierJob,
  stopVerifierJob,
} from "@/lib/verify.functions";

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
const SHOWN_ROWS = 1000;

type MailHostCategory =
  | "cpanel"
  | "likely-cpanel"
  | "namecheap-webmail"
  | "namecheap-private-email"
  | "microsoft365"
  | "likely-microsoft365"
  | "other"
  | "unknown";
type ContactFilter = "all" | "cpanel" | "microsoft365" | "other" | "unknown";

type MailHostResult = { category: MailHostCategory; mx: string[]; signals: string[] };

function getEmailDomain(email: string): string {
  return email.split("@")[1]?.trim().toLowerCase().replace(/\.$/, "") ?? "";
}

function normalizeMxHost(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^\d+\s+/, "")
    .replace(/\.$/, "");
}

function isHostOrSubdomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith("." + domain);
}

function classifyMailHost(
  mx: string[],
  signals: string[],
  matchingServiceIps: boolean,
  matchingCpanelServiceIps: boolean,
  domain: string,
): MailHostCategory {
  // Namecheap Private Email is a hosted mail product, not cPanel, but it is
  // included in the combined cPanel/Namecheap filter requested in the UI.
  if (mx.some((host) => isHostOrSubdomain(host, "privateemail.com")))
    return "namecheap-private-email";

  // Namecheap shared-hosting mail uses web-hosting.com MX infrastructure.
  if (mx.some((host) => isHostOrSubdomain(host, "web-hosting.com"))) {
    return "namecheap-webmail";
  }

  // Exchange Online is identified before generic hosting signals.
  if (
    mx.some(
      (host) =>
        isHostOrSubdomain(host, "mail.protection.outlook.com") ||
        isHostOrSubdomain(host, "mail.eo.outlook.com"),
    )
  )
    return "microsoft365";

  // Microsoft 365 may retain a custom-domain MX during staged migrations.
  // Autodiscover is a strong supporting signal; SPF alone is not proof.
  if (
    signals.includes("Microsoft 365 autodiscover CNAME") ||
    signals.includes("Microsoft 365 autodiscover SRV")
  )
    return "likely-microsoft365";

  // An SRV record pointing to cPanel's official discovery endpoint is a
  // strong cPanel signal, including domains whose MX hostname is generic.
  if (signals.includes("cPanel autodiscover SRV")) return "cpanel";

  const cpanelSignals = [
    "cpanel.net",
    "web-hosting.com",
    "jellyfish.systems",
    "websitewelcome.com",
    "hostgator.com",
    "bluehost.com",
    "siteground.biz",
    "dreamhost.com",
    "hostinger.com",
    "a2hosting.com",
    "inmotionhosting.com",
    "liquidweb.com",
    "knownhost.com",
    "hostwinds.com",
    "greengeeks.net",
  ];
  if (
    mx.some(
      (host) =>
        host.includes("cpanel") || cpanelSignals.some((domain) => isHostOrSubdomain(host, domain)),
    )
  )
    return "cpanel";

  // Generic mail.<domain> MX records are common across many providers and
  // are not enough by themselves. A shared IP with cPanel-specific service
  // names (webmail/cpanel/whm/cpcontacts/cpcalendars) is stronger evidence.
  const usesDomainMailMx = mx.some((host) => host === `mail.${domain}`);
  if (usesDomainMailMx && matchingCpanelServiceIps) return "likely-cpanel";
  if (
    usesDomainMailMx &&
    matchingServiceIps &&
    signals.includes("Autoconfig/autodiscover shares mail-server IP")
  ) {
    return "likely-cpanel";
  }

  return mx.length > 0 ? "other" : "unknown";
}

async function queryDns(
  domain: string,
  type: "MX" | "SRV" | "A" | "AAAA" | "CNAME" | "TXT",
): Promise<string[]> {
  const url = new URL("https://cloudflare-dns.com/dns-query");
  url.searchParams.set("name", domain);
  url.searchParams.set("type", type);
  const response = await fetch(url, {
    headers: { accept: "application/dns-json" },
    signal: AbortSignal.timeout(7000),
  });
  if (!response.ok) throw new Error("DNS lookup failed");
  const data = (await response.json()) as {
    Status?: number;
    Answer?: Array<{ type?: number; data?: string }>;
  };
  if (data.Status !== 0) return [];
  return (data.Answer ?? [])
    .filter((answer) => typeof answer.data === "string")
    .map((answer) => answer.data!.trim().toLowerCase().replace(/\.$/, ""));
}

async function lookupMailHost(domain: string): Promise<MailHostResult> {
  const serviceNames = ["webmail", "cpanel", "whm", "cpcontacts", "cpcalendars"];
  const [
    mxRaw,
    srvRaw,
    autoDiscoverCname,
    rootTxt,
    mailA,
    mailAAAA,
    autoConfigA,
    autoConfigAAAA,
    autoDiscoverA,
    autoDiscoverAAAA,
    ...cpanelServiceRecords
  ] = await Promise.all([
    queryDns(domain, "MX"),
    queryDns(`_autodiscover._tcp.${domain}`, "SRV").catch(() => []),
    queryDns(`autodiscover.${domain}`, "CNAME").catch(() => []),
    queryDns(domain, "TXT").catch(() => []),
    queryDns(`mail.${domain}`, "A").catch(() => []),
    queryDns(`mail.${domain}`, "AAAA").catch(() => []),
    queryDns(`autoconfig.${domain}`, "A").catch(() => []),
    queryDns(`autoconfig.${domain}`, "AAAA").catch(() => []),
    queryDns(`autodiscover.${domain}`, "A").catch(() => []),
    queryDns(`autodiscover.${domain}`, "AAAA").catch(() => []),
    ...serviceNames.flatMap((name) => [
      queryDns(`${name}.${domain}`, "A").catch(() => []),
      queryDns(`${name}.${domain}`, "AAAA").catch(() => []),
    ]),
  ]);

  const mx = mxRaw
    .filter((record) => /^\d+\s+/.test(record))
    .map((record) => normalizeMxHost(record));
  const srvTargets = srvRaw.map((record) => record.split(/\s+/).at(-1) ?? "");
  const signals: string[] = [];
  if (
    autoDiscoverCname.some(
      (target) =>
        target === "autodiscover.outlook.com" || target.endsWith(".autodiscover.outlook.com"),
    )
  ) {
    signals.push("Microsoft 365 autodiscover CNAME");
  }
  if (srvTargets.some((target) => target === "autodiscover.outlook.com")) {
    signals.push("Microsoft 365 autodiscover SRV");
  }
  if (rootTxt.some((record) => record.includes("include:spf.protection.outlook.com"))) {
    signals.push("Microsoft 365 SPF");
  }
  if (srvTargets.some((target) => target === "cpanelemaildiscovery.cpanel.net")) {
    signals.push("cPanel autodiscover SRV");
  }

  const serviceIps = new Set([
    ...autoConfigA,
    ...autoConfigAAAA,
    ...autoDiscoverA,
    ...autoDiscoverAAAA,
  ]);
  const mailIps = new Set([...mailA, ...mailAAAA]);
  const matchingServiceIps = [...mailIps].some((ip) => serviceIps.has(ip));
  if (matchingServiceIps) signals.push("Autoconfig/autodiscover shares mail-server IP");

  const cpanelServiceIps = new Set(cpanelServiceRecords.flat());
  const matchingCpanelServiceIps = [...mailIps].some((ip) => cpanelServiceIps.has(ip));
  if (matchingCpanelServiceIps) signals.push("cPanel service hostname shares mail-server IP");

  return {
    category: classifyMailHost(mx, signals, matchingServiceIps, matchingCpanelServiceIps, domain),
    mx,
    signals,
  };
}

const STATUS: Record<VerifyStatus, { label: string; className: string }> = {
  valid: { label: "Valid", className: "bg-success text-background" },
  risky: { label: "Risky", className: "bg-warning text-background" },
  invalid: { label: "Invalid", className: "bg-destructive text-destructive-foreground" },
  unknown: { label: "Unknown", className: "bg-secondary text-foreground" },
};

function Verify() {
  const queryClient = useQueryClient();
  const ownerKey = useOwnerKey();
  const [text, setText] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [mailHostResults, setMailHostResults] = useState<Record<string, MailHostResult>>({});
  const [isClassifyingHosts, setIsClassifyingHosts] = useState(false);
  const [hostProgress, setHostProgress] = useState({ done: 0, total: 0 });
  const [hostLookupMessage, setHostLookupMessage] = useState("");
  const [contactFilter, setContactFilter] = useState<ContactFilter>("all");
  const fileRef = useRef<HTMLInputElement>(null);

  const fetchExtracted = useServerFn(getAllExtractedEmails);
  const getActiveJob = useServerFn(getActiveVerifierJob);
  const startJob = useServerFn(startVerifierJob);
  const nudgeJob = useServerFn(nudgeVerifierProcessor);
  const stopJob = useServerFn(stopVerifierJob);
  const clearJob = useServerFn(clearVerifierJob);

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
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [ownerKey, fetchExtracted]);

  useEffect(() => {
    if (loaded) writeVerifierText(text);
  }, [loaded, text]);

  // Query the current active background job
  const { data: activeJob } = useQuery({
    queryKey: ["verifier-job", ownerKey],
    queryFn: () => (ownerKey ? getActiveJob({ data: { ownerKey } }) : null),
    enabled: Boolean(ownerKey),
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      return status === "queued" || status === "running" ? 1500 : false;
    },
  });

  const isRunning = activeJob?.status === "queued" || activeJob?.status === "running";

  // Nudge the processor periodically while viewing the page
  useEffect(() => {
    if (!isRunning || !ownerKey) return;
    let cancelled = false;

    const tick = async () => {
      if (cancelled) return;
      try {
        await nudgeJob({ data: { ownerKey } });
        queryClient.invalidateQueries({ queryKey: ["verifier-job", ownerKey] });
      } catch (error) {
        console.warn("Verifier processor nudge failed:", error);
      }
            if (!cancelled) {
        timer = setTimeout(tick, 300);
      }
    };

    let timer = setTimeout(tick, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isRunning, ownerKey, nudgeJob, queryClient]);

  // Sync valid emails to sender on job completion
  const syncedRef = useRef<string | null>(null);
  useEffect(() => {
    if (activeJob?.status === "finished" && activeJob.id !== syncedRef.current) {
      syncedRef.current = activeJob.id;
      const valid = (activeJob.results || [])
        .filter((r) => r.status === "valid" && !isBlockedProvider(r.email))
        .map((r) => r.email);

      if (valid.length > 0) {
        addRecipientsToSender(valid);
        toast.success(`${valid.length} valid emails automatically added to Sender.`);
      }
    }
  }, [activeJob]);

  const list = useMemo(() => parseEmailList(text), [text]);
  const uniqueDomains = useMemo(
    () => [...new Set(list.map(getEmailDomain).filter(Boolean))],
    [list],
  );

  const classifyInputDomains = async () => {
    if (isClassifyingHosts || uniqueDomains.length === 0) return;
    setIsClassifyingHosts(true);
    setHostLookupMessage("");
    const pending = uniqueDomains.filter((domain) => !mailHostResults[domain]);
    setHostProgress({ done: 0, total: pending.length });
    const next: Record<string, MailHostResult> = {};
    let done = 0;
    try {
      for (let index = 0; index < pending.length; index += 4) {
        const batch = pending.slice(index, index + 4);
        const checked = await Promise.all(
          batch.map(async (domain) => {
            try {
              return [domain, await lookupMailHost(domain)] as const;
            } catch {
              return [
                domain,
                { category: "unknown", mx: [], signals: [] } as MailHostResult,
              ] as const;
            }
          }),
        );
        for (const [domain, result] of checked) {
          next[domain] = result;
          done += 1;
        }
        setHostProgress({ done, total: pending.length });
      }
      setMailHostResults((current) => ({ ...current, ...next }));
      setHostLookupMessage(
        Object.values(next).some((r) => r.category === "unknown")
          ? "Some domains had no MX record or could not be checked; those are marked unknown."
          : "Domain mail-host classification completed.",
      );
    } finally {
      setIsClassifyingHosts(false);
    }
  };

  const hostCategoryFor = (email: string) => mailHostResults[getEmailDomain(email)]?.category;
  const hostCategoryCounts = useMemo(() => {
    const counts: Record<MailHostCategory, number> = {
      cpanel: 0,
      "likely-cpanel": 0,
      "namecheap-webmail": 0,
      "namecheap-private-email": 0,
      microsoft365: 0,
      "likely-microsoft365": 0,
      other: 0,
      unknown: 0,
    };
    for (const result of Object.values(mailHostResults)) counts[result.category] += 1;
    return counts;
  }, [mailHostResults]);

  const cpanelWebmailCount =
    hostCategoryCounts.cpanel +
    hostCategoryCounts["likely-cpanel"] +
    hostCategoryCounts["namecheap-webmail"] +
    hostCategoryCounts["namecheap-private-email"];

  const filteredContacts = useMemo(
    () =>
      list.filter((email) => {
        if (contactFilter === "all") return true;
        const category = hostCategoryFor(email);
        if (contactFilter === "cpanel")
          return (
            category === "cpanel" ||
            category === "likely-cpanel" ||
            category === "namecheap-webmail" ||
            category === "namecheap-private-email"
          );
        if (contactFilter === "microsoft365")
          return category === "microsoft365" || category === "likely-microsoft365";
        if (contactFilter === "unknown") return category === "unknown";
        return category === "other";
      }),
    [list, contactFilter, mailHostResults],
  );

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
      const allowed = found.filter((e) => !isBlockedProvider(e));
      const blockedCount = found.length - allowed.length;
      const fresh = allowed.filter((e) => !before.has(e));
      const spaceLeft = Math.max(0, MAX_EMAILS - before.size);
      const accepted = fresh.slice(0, spaceLeft);
      const added = accepted.length;

      setText((prev) => addToListText(prev, accepted));
      setMailHostResults({});
      setHostLookupMessage("");

      if (accepted.length < fresh.length) {
        toast.warning(
          `The list has reached its ${MAX_EMAILS.toLocaleString("en-US")}-address limit; extra addresses were not added.`,
        );
      }

      if (blockedCount > 0) {
        toast.info(
          `Filtered out ${blockedCount.toLocaleString("en-US")} Outlook, Office 365/465, or Gmail addresses.`,
        );
      }

      toast.success(`Added ${added.toLocaleString("en-US")} addresses from ${file.name}.`);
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
      toast.success(`Removed ${removed.toLocaleString("en-US")} excluded addresses.`);
    }
  };

  const startMutation = useMutation({
    mutationFn: async () => {
      if (!ownerKey) return;
      const emails = parseEmailList(text)
        .filter((e) => !isBlockedProvider(e))
        .slice(0, MAX_EMAILS);

      if (emails.length === 0) {
        toast.error("Please add at least one email address to check.");
        return;
      }

      await startJob({ data: { ownerKey, emails } });
      queryClient.invalidateQueries({ queryKey: ["verifier-job", ownerKey] });
      toast.success("Background verification started. You can leave or close this page.");
    },
    onError: () => toast.error("Could not start background verification."),
  });

  const stopMutation = useMutation({
    mutationFn: async () => {
      if (!ownerKey || !activeJob?.id) return;
      await stopJob({ data: { ownerKey, jobId: activeJob.id } });
      queryClient.invalidateQueries({ queryKey: ["verifier-job", ownerKey] });
      toast.info("Verification stopped.");
    },
  });

  const clearMutation = useMutation({
    mutationFn: async () => {
      if (!ownerKey || !activeJob?.id) return;
      await clearJob({ data: { ownerKey, jobId: activeJob.id } });
      queryClient.invalidateQueries({ queryKey: ["verifier-job", ownerKey] });
    },
  });

  const results = activeJob?.results ?? [];
  const processedCount = results.length;
  const totalCount = activeJob?.total_emails ?? 0;
  const percent =
    totalCount > 0 ? Math.min(100, Math.round((processedCount / totalCount) * 100)) : 0;

  // Filter valid results (also guards against blocked providers)
  const validResults = useMemo(
    () => results.filter((r) => r.status === "valid" && !isBlockedProvider(r.email)),
    [results],
  );

  const downloadCsv = () => {
    if (results.length === 0) return;
    const header = ["Email", "Status", "Reason"];
    const rows = results.map((r) => [r.email, r.status, r.reason || ""]);
    const csv = toCsv([header, ...rows]);
    downloadText(`email-verification-${new Date().toISOString().slice(0, 10)}.csv`, csv);
  };

  const downloadValidCsv = () => {
    if (validResults.length === 0) {
      toast.info("No valid emails found to download.");
      return;
    }
    const header = ["Email", "Status", "Reason"];
    const rows = validResults.map((r) => [r.email, r.status, r.reason || ""]);
    const csv = toCsv([header, ...rows]);
    downloadText(`valid-emails-${new Date().toISOString().slice(0, 10)}.csv`, csv);
  };

  const downloadValidTxt = () => {
    if (validResults.length === 0) {
      toast.info("No valid emails found to download.");
      return;
    }
    const textData = validResults.map((r) => r.email).join("\n");
    downloadText(`valid-emails-${new Date().toISOString().slice(0, 10)}.txt`, textData);
  };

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
          Paste addresses or import a file. Email Shop verifies your list in the background on the
          server, so checking continues even if you close the site.
        </p>
      </section>

      {/* Active background status card */}
      {activeJob && (
        <section className="mt-8 rounded-2xl border border-border/80 bg-card p-6 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <div className="flex items-center gap-2">
                <span
                  className={`inline-block h-2.5 w-2.5 rounded-full ${
                    isRunning ? "animate-pulse bg-brand" : "bg-muted-foreground"
                  }`}
                />
                <h2 className="font-display text-lg font-bold capitalize">
                  {isRunning ? "Verifying in background..." : `Verification ${activeJob.status}`}
                </h2>
              </div>
              <p className="mt-1 text-sm text-muted-foreground">
                {processedCount.toLocaleString("en-US")} of {totalCount.toLocaleString("en-US")}{" "}
                emails checked ({percent}%)
                {isRunning && " · You can safely close or leave this page"}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {isRunning ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => stopMutation.mutate()}
                  disabled={stopMutation.isPending}
                >
                  Stop
                </Button>
              ) : (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => clearMutation.mutate()}
                  disabled={clearMutation.isPending}
                >
                  Clear results
                </Button>
              )}
              {results.length > 0 && (
                <>
                  <Button
                    type="button"
                    className="bg-success text-background hover:bg-success/90"
                    onClick={downloadValidCsv}
                    disabled={validResults.length === 0}
                  >
                    Download valid ({validResults.length.toLocaleString("en-US")})
                  </Button>
                  <Button type="button" variant="outline" onClick={downloadCsv}>
                    Download all (CSV)
                  </Button>
                </>
              )}
            </div>
          </div>

          <div className="mt-4 h-2 w-full overflow-hidden rounded-full bg-muted">
            <div
              className="h-full bg-brand transition-all duration-300"
              style={{ width: `${percent}%` }}
            />
          </div>

          <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-xl border border-border/60 bg-muted/30 p-3">
              <span className="text-xs font-semibold text-muted-foreground">Valid</span>
              <p className="font-mono text-xl font-bold text-success">
                {(activeJob.valid_count ?? 0).toLocaleString("en-US")}
              </p>
            </div>
            <div className="rounded-xl border border-border/60 bg-muted/30 p-3">
              <span className="text-xs font-semibold text-muted-foreground">Risky</span>
              <p className="font-mono text-xl font-bold text-warning">
                {(activeJob.risky_count ?? 0).toLocaleString("en-US")}
              </p>
            </div>
            <div className="rounded-xl border border-border/60 bg-muted/30 p-3">
              <span className="text-xs font-semibold text-muted-foreground">Invalid</span>
              <p className="font-mono text-xl font-bold text-destructive">
                {(activeJob.invalid_count ?? 0).toLocaleString("en-US")}
              </p>
            </div>
            <div className="rounded-xl border border-border/60 bg-muted/30 p-3">
              <span className="text-xs font-semibold text-muted-foreground">Unknown</span>
              <p className="font-mono text-xl font-bold text-muted-foreground">
                {(activeJob.unknown_count ?? 0).toLocaleString("en-US")}
              </p>
            </div>
          </div>
        </section>
      )}

      {/* Editor & Actions */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          startMutation.mutate();
        }}
        className="mt-8 rounded-2xl border border-border/80 bg-card p-6 shadow-sm"
      >
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <label htmlFor="verifier-input" className="text-sm font-semibold">
            Email addresses (one per line, up to {MAX_EMAILS.toLocaleString("en-US")})
          </label>
          <span className="font-mono text-xs text-muted-foreground">
            {list.length.toLocaleString("en-US")} in list
          </span>
        </div>

        <div className="mt-4 rounded-xl border border-border/70 bg-muted/20 p-4">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="min-w-0 flex-1">
              <label
                htmlFor="verifier-show-contacts"
                className="mb-1.5 block text-sm font-semibold"
              >
                Show contacts
              </label>
              <select
                id="verifier-show-contacts"
                value={contactFilter}
                onChange={(e) => setContactFilter(e.target.value as ContactFilter)}
                className="h-11 w-full rounded-lg border border-input bg-background px-3 text-sm"
              >
                <option value="all">All email addresses</option>
                <option value="cpanel">cPanel + Namecheap Webmail / Private Email</option>
                <option value="microsoft365">Microsoft 365 (confirmed + likely)</option>
                <option value="other">Other confirmed mail hosts</option>
                <option value="unknown">Unconfirmed / DNS unavailable</option>
              </select>
            </div>
            <Button
              type="button"
              variant="outline"
              disabled={isClassifyingHosts || uniqueDomains.length === 0}
              onClick={() => void classifyInputDomains()}
            >
              {isClassifyingHosts
                ? `Classifying… ${hostProgress.done}/${hostProgress.total}`
                : "Classify domains"}
            </Button>
          </div>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-muted-foreground" aria-live="polite">
              Showing <strong>{filteredContacts.length.toLocaleString("en-US")}</strong> of{" "}
              {list.length.toLocaleString("en-US")} contacts
            </p>
            <Button
              type="button"
              variant="outline"
              disabled={filteredContacts.length === 0}
              onClick={() => {
                const csv = toCsv([["Email"], ...filteredContacts.map((email) => [email])]);
                downloadText(`verifier-contacts-${contactFilter}.csv`, csv);
              }}
            >
              Export filtered CSV
            </Button>
          </div>
          {hostLookupMessage && (
            <p className="mt-2 text-xs text-muted-foreground" role="status">
              {hostLookupMessage}
            </p>
          )}
          {Object.keys(mailHostResults).length > 0 && (
            <p className="mt-2 text-xs text-muted-foreground">
              Checked {Object.keys(mailHostResults).length.toLocaleString("en-US")} domains: cPanel
              Webmail (including likely cPanel, Namecheap Webmail and Private Email){" "}
              {cpanelWebmailCount.toLocaleString("en-US")}, likely cPanel{" "}
              {hostCategoryCounts["likely-cpanel"]}, Namecheap Webmail{" "}
              {hostCategoryCounts["namecheap-webmail"]}, Microsoft 365{" "}
              {hostCategoryCounts.microsoft365}, likely Microsoft 365{" "}
              {hostCategoryCounts["likely-microsoft365"]}, other {hostCategoryCounts.other}, unknown{" "}
              {hostCategoryCounts.unknown}.
            </p>
          )}
          <p className="mt-2 text-xs text-muted-foreground">
            The combined cPanel/Namecheap filter includes confirmed/likely cPanel, Namecheap
            shared-hosting Webmail (web-hosting.com MX), and Namecheap Private Email
            (privateemail.com MX). Namecheap Private Email is included in the cPanel Webmail count
            for filtering and reporting, although its underlying mail service is technically
            separate from cPanel. cPanel detection also checks known hosting MX fingerprints,
            cPanel’s official autodiscover SRV record, and whether mail.&lt;domain&gt; shares an IP
            with cPanel service hostnames such as webmail, cpanel, WHM, cpcontacts or cpcalendars. A
            shared IP is marked likely cPanel, not confirmed. Microsoft 365 detection checks
            Exchange Online MX and official autodiscover records. DNS cannot prove that an
            individual mailbox exists. This classification does not change verification status.
          </p>
          {filteredContacts.length > 0 && (
            <div className="mt-4 max-h-56 overflow-auto rounded-lg border border-border bg-background p-3">
              <ul className="space-y-1 font-mono text-xs">
                {filteredContacts.slice(0, 100).map((email) => (
                  <li key={email}>{email}</li>
                ))}
              </ul>
              {filteredContacts.length > 100 && (
                <p className="mt-2 text-xs text-muted-foreground">
                  Preview limited to 100 addresses. Export includes all{" "}
                  {filteredContacts.length.toLocaleString("en-US")}.
                </p>
              )}
            </div>
          )}
        </div>

        <textarea
          id="verifier-input"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setMailHostResults({});
            setHostLookupMessage("");
          }}
          rows={10}
          disabled={isRunning}
          placeholder="sales@company.com&#10;contact@agency.org&#10;info@domain.co.uk"
          className="mt-2 w-full rounded-xl border border-input bg-background p-3 font-mono text-sm shadow-inner focus:border-brand focus:outline-none focus:ring-2 focus:ring-brand/20 disabled:opacity-60"
        />

        <input
          ref={fileRef}
          type="file"
          accept=".csv,.txt,text/csv,text/plain"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) importFile(file);
            e.target.value = "";
          }}
        />

        <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={isRunning}
              onClick={() => fileRef.current?.click()}
            >
              Import file (.csv, .txt)
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={isRunning || list.length === 0}
              onClick={handleCleanBlocked}
            >
              Remove Gmail & Outlook
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={isRunning || list.length === 0}
              onClick={() => setText("")}
            >
              Clear list
            </Button>
          </div>

          <Button
            type="submit"
            className="bg-brand text-brand-foreground hover:bg-brand/90"
            disabled={isRunning || list.length === 0 || startMutation.isPending}
          >
            {isRunning ? "Verifying in background..." : "Verify emails in background"}
          </Button>
        </div>
      </form>

      {/* Results table */}
      {results.length > 0 && (
        <section className="mt-8 rounded-2xl border border-border/80 bg-card p-6 shadow-sm">
          <h2 className="font-display text-lg font-bold">Verification Results</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Showing first {Math.min(results.length, SHOWN_ROWS).toLocaleString("en-US")} results.
            Download CSV for the full report.
          </p>

          <div className="mt-4 max-h-96 overflow-y-auto rounded-xl border border-border/60">
            <table className="w-full text-left text-sm">
              <thead className="sticky top-0 border-b border-border/60 bg-muted/60 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                <tr>
                  <th className="px-4 py-2">Email</th>
                  <th className="px-4 py-2">Status</th>
                  <th className="px-4 py-2">Reason</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/40 font-mono text-xs">
                {results.slice(0, SHOWN_ROWS).map((r, i) => (
                  <tr key={i} className="hover:bg-muted/20">
                    <td className="px-4 py-2 font-medium">{r.email}</td>
                    <td className="px-4 py-2">
                      <span
                        className={`inline-block rounded px-2 py-0.5 text-[11px] font-semibold ${STATUS[r.status].className}`}
                      >
                        {STATUS[r.status].label}
                      </span>
                    </td>
                    <td className="px-4 py-2 text-muted-foreground">{r.reason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <Link to="/send" className="text-sm font-semibold text-brand hover:underline">
              Open in Sender &rarr;
            </Link>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={downloadValidTxt}
                disabled={validResults.length === 0}
              >
                Download valid (.txt)
              </Button>
              <Button
                type="button"
                size="sm"
                className="bg-success text-background hover:bg-success/90"
                onClick={downloadValidCsv}
                disabled={validResults.length === 0}
              >
                Download valid ({validResults.length.toLocaleString("en-US")} CSV)
              </Button>
              <Button type="button" variant="outline" size="sm" onClick={downloadCsv}>
                Download all (CSV)
              </Button>
            </div>
          </div>
        </section>
      )}
    </main>
  );
}
