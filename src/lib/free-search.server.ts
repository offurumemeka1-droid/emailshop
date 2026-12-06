import { parseDuckDuckGoPage, type DuckDuckGoPage } from "./ddg";

const DUCKDUCKGO = "https://html.duckduckgo.com/html/";
const MAX_PAGES = 5;
const BUDGET_MS = 15_000;

/** DuckDuckGo refused the search (rate limit or robot check). */
export class SearchBlockedError extends Error {}

/** Free website search: no account or key, but DuckDuckGo may refuse busy servers for a while. */
export async function searchDuckDuckGo(query: string, limit: number): Promise<string[]> {
  const deadline = Date.now() + BUDGET_MS;
  const urls: string[] = [];
  let fields: Record<string, string> | null = { q: query, kl: "wt-wt" };

  for (let page = 0; page < MAX_PAGES && fields && urls.length < limit; page++) {
    if (page > 0) await new Promise((resolve) => setTimeout(resolve, 800));
    const left = deadline - Date.now();
    if (left < 1500) break;

    let html: string | null = null;
    try {
      const res: Response = await fetch(DUCKDUCKGO, {
        method: "POST",
        signal: AbortSignal.timeout(Math.min(left, 8000)),
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
          Accept: "text/html,application/xhtml+xml",
          "Accept-Language": "en-US,en;q=0.9",
          Referer: "https://html.duckduckgo.com/",
        },
        body: new URLSearchParams(fields).toString(),
      });
      // A refusal comes back as 202 (robot check) or 403/429.
      if (res.status === 200) html = await res.text();
      else console.error(`DuckDuckGo search refused [${res.status}]`);
    } catch (error) {
      console.error(error);
    }

    const parsed: DuckDuckGoPage | null = html ? parseDuckDuckGoPage(html) : null;
    if (!parsed || parsed.blocked) {
      if (urls.length === 0) throw new SearchBlockedError("DuckDuckGo refused the search");
      break;
    }
    urls.push(...parsed.urls);
    fields = parsed.next;
  }
  return urls;
}
