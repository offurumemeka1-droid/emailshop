import { extractEmails } from "./emails";

const MAX_BYTES = 1_500_000;
const LINK_WORDS =
  /contact|kontakt|about|team|impressum|imprint|support|legal|staff|people|company|reach|help/i;

export type PageScan = { ok: boolean; emails: string[]; blocked: number; links: string[] };

/** Only public web hosts: no local names, no raw IP addresses. */
function isPublicHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (!host.includes(".") || host.includes(":")) return false;
  if (/^[\d.]+$/.test(host)) return false;
  return !/(^|\.)(localhost|local|internal|lan|home|corp)$/.test(host);
}

async function fetchHtml(
  start: string,
  timeoutMs: number,
): Promise<{ html: string; finalUrl: string } | null> {
  let current = start;
  const signal = AbortSignal.timeout(timeoutMs);
  for (let hop = 0; hop < 4; hop++) {
    const url = new URL(current);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || !isPublicHost(url.hostname)) {
      return null;
    }
    const res = await fetch(url, {
      redirect: "manual",
      signal,
      headers: {
        "user-agent": "Mozilla/5.0 (compatible; EmailShopBot/1.0)",
        accept: "text/html,application/xhtml+xml,text/plain;q=0.8",
      },
    });
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      await res.body?.cancel();
      current = new URL(location, url).toString();
      continue;
    }
    const type = res.headers.get("content-type") ?? "";
    if (!res.ok || !res.body || !/text|html|xml|json/i.test(type)) {
      await res.body?.cancel();
      return null;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let html = "";
    let bytes = 0;
    while (bytes < MAX_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      html += decoder.decode(value, { stream: true });
    }
    await reader.cancel().catch(() => undefined);
    return { html, finalUrl: url.toString() };
  }
  return null;
}

function contactLinks(html: string, base: string): string[] {
  const baseUrl = new URL(base);
  const site = baseUrl.hostname.replace(/^www\./, "");
  const out = new Set<string>();
  for (const match of html.matchAll(
    /<a\b[^>]*?href\s*=\s*["']([^"'#]+)["'][^>]*>([\s\S]{0,120}?)<\/a>/gi,
  )) {
    const href = match[1] ?? "";
    const label = match[2] ?? "";
    if (/^(mailto|tel|javascript):/i.test(href)) continue;
    if (!LINK_WORDS.test(href) && !LINK_WORDS.test(label)) continue;
    try {
      const url = new URL(href, baseUrl);
      url.hash = "";
      if (!/^https?:$/.test(url.protocol)) continue;
      if (url.hostname.replace(/^www\./, "") !== site) continue;
      if (/\.(pdf|jpe?g|png|gif|zip|docx?)$/i.test(url.pathname)) continue;
      if (url.toString() !== baseUrl.toString()) out.add(url.toString());
    } catch {
      // unusable link
    }
    if (out.size >= 4) break;
  }
  return [...out];
}

export async function scanPageForEmails(
  url: string,
  wantLinks: boolean,
  timeoutMs: number,
): Promise<PageScan> {
  try {
    const page = await fetchHtml(url, timeoutMs);
    if (!page) return { ok: false, emails: [], blocked: 0, links: [] };
    const { emails, blocked } = extractEmails(page.html);
    return {
      ok: true,
      emails: emails.slice(0, 200),
      blocked,
      links: wantLinks ? contactLinks(page.html, page.finalUrl) : [],
    };
  } catch {
    return { ok: false, emails: [], blocked: 0, links: [] };
  }
}
