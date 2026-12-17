// Reads a DuckDuckGo results page (the plain HTML version). Client-safe and pure, so it can be tested.

export type DuckDuckGoPage = {
  urls: string[];
  /** Form fields that ask for the next page, or null when there is none. */
  next: Record<string, string> | null;
  /** True when DuckDuckGo answered with its "are you a robot" page instead of results. */
  blocked: boolean;
};

const decodeEntities = (s: string) =>
  s
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'");

export function parseDuckDuckGoPage(html: string): DuckDuckGoPage {
  const urls: string[] = [];
  for (const match of html.matchAll(/class="result__a"[^>]*href="([^"]+)"/g)) {
    const href = decodeEntities(match[1] ?? "");
    try {
      const link = new URL(href.startsWith("//") ? `https:${href}` : href);
      // Results are wrapped in a redirect whose "uddg" value is the real address.
      const target = link.searchParams.get("uddg") ?? link.toString();
      const url = new URL(target);
      // Adverts point back at DuckDuckGo itself.
      if (/(^|\.)duckduckgo\.com$/.test(url.hostname)) continue;
      urls.push(url.toString());
    } catch {
      // not a usable link
    }
  }

  let next: Record<string, string> | null = null;
  for (const form of html.matchAll(/<form[^>]*action="\/html\/"[^>]*>([\s\S]*?)<\/form>/g)) {
    const body = form[1] ?? "";
    if (!/value="Next"/.test(body)) continue;
    const fields: Record<string, string> = {};
    for (const input of body.matchAll(/name="([^"]+)"\s+value="([^"]*)"/g)) {
      const name = input[1];
      if (name) fields[name] = decodeEntities(input[2] ?? "");
    }
    if (fields["q"]) next = fields;
  }

  return { urls, next, blocked: urls.length === 0 && /anomaly|challenge-form/i.test(html) };
}
