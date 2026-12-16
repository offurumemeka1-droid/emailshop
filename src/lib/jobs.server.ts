import { syncWorkerSchedule } from "./worker-schedule.server";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { scanPageForEmails } from "./extract.server";
import { isBlockedProvider } from "./emails";
import { searchBrave, BraveKeyMissingError, BraveQuotaError } from "./brave-search.server";
import { countryName, expandPlaces, placeLabel } from "./places";
import { mergeRunEmails, type RunEmail } from "./runs";
import { verifyEmailList } from "./verify.server";

const FIRECRAWL = "https://connector-gateway.lovable.dev/firecrawl/v2";
// The owner's own web-search connection (the fallback), so searches don't draw on workspace credits.
const SEARCH_KEY_ENV = "FIRECRAWL_API_KEY_1";
const MAX_RUNNING_PER_VISITOR = 3;

// Big platforms never list a business's own contact address, so don't spend scans on them.
const SKIP_HOSTS =
  /(^|\.)(facebook|instagram|linkedin|twitter|x|youtube|tiktok|pinterest|wikipedia|reddit|yelp|tripadvisor|amazon|google|apple|quora|medium)\.[a-z.]+$/;

class SearchCreditError extends Error {}

async function searchFirecrawl(keyword: string, country: string, limit: number): Promise<string[]> {
  const lovableKey = process.env["LOVABLE_API_KEY"];
  const connectionKey = process.env[SEARCH_KEY_ENV];
  if (!lovableKey || !connectionKey) throw new Error("Web search is not connected");

  const call = (withCountry: boolean) =>
    fetch(`${FIRECRAWL}/search`, {
      method: "POST",
      signal: AbortSignal.timeout(20_000),
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${lovableKey}`,
        "X-Connection-Api-Key": connectionKey,
      },
      body: JSON.stringify({
        query: `${keyword} ${countryName(country)}`,
        limit,
        ...(withCountry ? { country } : {}),
      }),
    });

  let res = await call(true);
  // Some countries aren't accepted as a search region; the country name in the query still steers it.
  if (res.status === 400 || res.status === 422) res = await call(false);
  if (!res.ok) {
    const body = await res.text();
    console.error(`Search failed [${res.status}]: ${body}`);
    if (res.status === 402 || (res.status === 403 && /credit/i.test(body))) {
      throw new SearchCreditError("credits");
    }
    throw new Error(`Search failed [${res.status}]`);
  }
  const json = (await res.json()) as { data?: { web?: { url?: string }[] } };
  return (json.data?.web ?? []).map((item) => item.url ?? "");
}

async function searchSites(keyword: string, country: string, limit: number) {
  let links: string[] = [];

  try {
    // 1. Primary search: Brave Search API using your key
    links = await searchBrave(keyword, country, limit);
  } catch (error) {
    if (error instanceof BraveQuotaError || error instanceof BraveKeyMissingError) {
      console.warn("Brave Search unavailable, falling back to Firecrawl:", error.message);
      // 2. Fallback: Firecrawl
      links = await searchFirecrawl(keyword, country, limit);
    } else {
      throw error;
    }
  }

  const urls: string[] = [];
  const hosts: string[] = [];
  for (const link of links) {
    if (urls.length >= limit) break;
    try {
      const url = new URL(link);
      const host = url.hostname.replace(/^www\./, "");
      if (!/^https?:$/.test(url.protocol) || SKIP_HOSTS.test(host) || hosts.includes(host)) continue;
      url.hash = "";
      urls.push(url.toString());
      hosts.push(host);
    } catch {
      // not a usable link
    }
  }
  return { urls, hosts };
}

async function runSearch(): Promise<boolean> {
  const { data } = await supabaseAdmin.rpc("claim_extraction_search");
  const claim = data?.[0];
  if (!claim) return false;
  try {
    const { urls, hosts } = await searchSites(claim.keyword, claim.country, claim.per_country);
    await supabaseAdmin.rpc("record_extraction_sites", {
      p_job: claim.job_id,
      p_country: claim.country,
      p_urls: urls,
      p_hosts: hosts,
      p_note: null as unknown as string,
    });
  } catch (error) {
    if (error instanceof SearchCreditError) {
      await supabaseAdmin
        .from("extraction_jobs")
        .update({
          status: "stopped",
          finished_at: new Date().toISOString(),
          note: "Stopped early: the web search ran out of credits.",
        })
        .eq("id", claim.job_id);
    } else {
      console.error(error);
      await supabaseAdmin
        .from("extraction_jobs")
        .update({ note: "Search didn't work for some countries, so they were skipped." })
        .eq("id", claim.job_id);
    }
  }
  return true;
}

async function runPages(batch: number, pageTimeoutMs: number): Promise<boolean> {
  const { data: pages } = await supabaseAdmin.rpc("claim_extraction_pages", { p_limit: batch });
  if (!pages || pages.length === 0) return false;
  const { data: jobs } = await supabaseAdmin
    .from("extraction_jobs")
    .select("id, auto_verify")
    .in("id", [...new Set(pages.map((p) => p.job_id))]);
  const verifyJobs = new Set((jobs ?? []).filter((j) => j.auto_verify).map((j) => j.id));

  await Promise.all(
    pages.map(async (page) => {
      const scan = await scanPageForEmails(page.url, page.depth === 0, pageTimeoutMs);
      
      // Check addresses found so we can identify hosted Google Workspace / Office 365 / Outlook MX
      const checks =
        scan.emails.length > 0
          ? await verifyEmailList(scan.emails, pageTimeoutMs).catch(() => [])
          : [];

      // Filter out any address that belongs to an excluded provider (direct domain or hosted on Google / Office 365 / Outlook)
      const allowedEmails: string[] = [];
      const allowedStatuses: string[] = [];
      const allowedReasons: string[] = [];
      let extraBlocked = 0;

      for (let i = 0; i < scan.emails.length; i++) {
        const email = scan.emails[i]!;
        const check = checks[i];
        const isBlocked =
          isBlockedProvider(email) ||
          check?.reason?.includes("Excluded provider") ||
          check?.reason?.includes("Google Workspace") ||
          check?.reason?.includes("Office 365") ||
          check?.reason?.includes("Outlook");

        if (isBlocked) {
          extraBlocked++;
        } else {
          allowedEmails.push(email);
          allowedStatuses.push(verifyJobs.has(page.job_id) ? (check?.status ?? "unknown") : "unknown");
          allowedReasons.push(verifyJobs.has(page.job_id) ? (check?.reason ?? "") : "");
        }
      }

      await supabaseAdmin.rpc("record_extraction_page", {
        p_page_id: page.id,
        p_ok: scan.ok,
        p_emails: allowedEmails,
        p_blocked: scan.blocked + extraBlocked,
        p_links: scan.links,
        p_statuses: allowedStatuses,
        p_reasons: allowedReasons,
      });
    }),
  );
  return true;
}

/**
 * Moves every waiting run forward a little. Safe to call from several places at once:
 * work is claimed in the database, so nothing is scanned twice.
 */
export async function runExtractionStep(opts: {
  budgetMs: number;
  pageTimeoutMs: number;
  batch: number;
}): Promise<{ running: number }> {
  const deadline = Date.now() + opts.budgetMs;
  let worked: boolean;
  do {
    worked = await runPages(opts.batch, opts.pageTimeoutMs);
    // With no time budget (the scheduled nudge), do one thing only.
    if (!worked || Date.now() < deadline) worked = (await runSearch()) || worked;
  } while (worked && Date.now() < deadline);

  const { data: running } = await supabaseAdmin.rpc("finish_extraction_jobs");
  await syncWorkerSchedule();
  return { running: running ?? 0 };
}

export async function createJob(input: {
  ownerKey: string;
  keyword: string;
  places: string[];
  perCountry: number;
  autoVerify: boolean;
}): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const countries = expandPlaces(input.places);
  if (countries.length === 0) return { ok: false, error: "Pick at least one country or continent." };

  const { count } = await supabaseAdmin
    .from("extraction_jobs")
    .select("id", { count: "exact", head: true })
    .eq("owner_key", input.ownerKey)
    .eq("status", "running");
  if ((count ?? 0) >= MAX_RUNNING_PER_VISITOR) {
    return { ok: false, error: "You already have 3 runs going. Wait for one to finish or stop it." };
  }

  const { data, error } = await supabaseAdmin
    .from("extraction_jobs")
    .insert({
      owner_key: input.ownerKey,
      keyword: input.keyword,
      place_label: placeLabel(input.places),
      countries,
      sites_per_country: input.perCountry,
      auto_verify: input.autoVerify,
    })
    .select("id")
    .single();
  if (error || !data) {
    console.error(error);
    return { ok: false, error: "Couldn't start the run. Please try again." };
  }
  // Wake the background worker; it switches itself off again once nothing is waiting.
  await supabaseAdmin.rpc("set_extraction_worker", { p_active: true });
  return { ok: true, id: data.id };
}

export async function listJobs(ownerKey: string) {
  const { data, error } = await supabaseAdmin.rpc("extraction_job_summaries", { p_owner: ownerKey });
  if (error) throw new Error("Couldn't load runs");
  return (data ?? []).map((j) => ({
    id: j.id,
    keyword: j.keyword,
    placeLabel: j.place_label,
    status: j.status,
    createdAt: j.created_at,
    countriesTotal: j.countries_total,
    countriesDone: j.countries_done,
    sitesFound: Number(j.sites_found),
    pagesLeft: Number(j.pages_left),
    emailsFound: Number(j.emails_found),
    skipped: j.skipped,
    note: j.note,
    autoVerify: j.auto_verify,
    validCount: Number(j.valid_count),
    riskyCount: Number(j.risky_count),
    invalidCount: Number(j.invalid_count),
  }));
}

export async function listJobEmails(ownerKey: string, jobId: string) {
  const { data: job } = await supabaseAdmin
    .from("extraction_jobs")
    .select("id")
    .eq("id", jobId)
    .eq("owner_key", ownerKey)
    .maybeSingle();
  if (!job) return [];

  const rows: RunEmail[] = [];
  for (let from = 0; from < 10_000; from += 1000) {
    const { data } = await supabaseAdmin
      .from("extraction_emails")
      .select("email, source_url, country, status, reason")
      .eq("job_id", jobId)
      .order("id")
      .range(from, from + 999);
    for (const r of data ?? []) {
      rows.push({
        email: r.email,
        status: r.status,
        reason: r.reason,
        country: countryName(r.country),
        source: r.source_url,
      });
    }
    if (!data || data.length < 1000) break;
  }
  return rows;
}

/** Every email this visitor's searches have found, oldest first. */
export async function listOwnerEmails(ownerKey: string) {
  const { data: jobs } = await supabaseAdmin
    .from("extraction_jobs")
    .select("id")
    .eq("owner_key", ownerKey);
  const ids = (jobs ?? []).map((j) => j.id);
  if (ids.length === 0) return [];

  const rows: RunEmail[] = [];
  for (let from = 0; from < 20_000; from += 1000) {
    const { data } = await supabaseAdmin
      .from("extraction_emails")
      .select("email, source_url, country, status, reason")
      .in("job_id", ids)
      .order("id")
      .range(from, from + 999);
    for (const r of data ?? []) {
      rows.push({
        email: r.email,
        status: r.status,
        reason: r.reason,
        country: countryName(r.country),
        source: r.source_url,
      });
    }
    if (!data || data.length < 1000) break;
  }
  return mergeRunEmails(rows);
}

export async function stopJob(ownerKey: string, jobId: string) {
  await supabaseAdmin
    .from("extraction_jobs")
    .update({ status: "stopped", finished_at: new Date().toISOString() })
    .eq("id", jobId)
    .eq("owner_key", ownerKey)
    .eq("status", "running");
}

export async function deleteJob(ownerKey: string, jobId: string) {
  // Soft dismiss: hides the search row from the page while keeping all extracted emails intact in the database
  await supabaseAdmin
    .from("extraction_jobs")
    .update({ dismissed: true })
    .eq("id", jobId)
    .eq("owner_key", ownerKey);
}

export async function advanceForVisitor(ownerKey: string) {
  const { count } = await supabaseAdmin
    .from("extraction_jobs")
    .select("id", { count: "exact", head: true })
    .eq("owner_key", ownerKey)
    .eq("status", "running");
  if (!count) return { running: 0 };
  return runExtractionStep({ budgetMs: 12_000, pageTimeoutMs: 7000, batch: 5 });
}
