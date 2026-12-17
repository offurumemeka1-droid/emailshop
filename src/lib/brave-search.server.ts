import { countryName } from "./places";

const BRAVE_SEARCH_URL = "https://api.search.brave.com/res/v1/web/search";

export class BraveKeyMissingError extends Error {
  constructor() {
    super("BRAVE_SEARCH_API_KEY is not configured in project secrets.");
  }
}

export class BraveQuotaError extends Error {
  constructor(message: string) {
    super(message);
  }
}

interface BraveWebResult {
  url: string;
  title?: string;
  description?: string;
}

interface BraveSearchResponse {
  web?: {
    results?: BraveWebResult[];
  };
}

/**
 * Searches the web via Brave Search API.
 * Free plan: 2,000 requests/month, up to 20 results per request.
 */
export async function searchBrave(
  keyword: string,
  countryCode: string,
  limit: number,
): Promise<string[]> {
  const apiKey = process.env["BRAVE_SEARCH_API_KEY"];
  if (!apiKey) {
    throw new BraveKeyMissingError();
  }

  const query = `${keyword} ${countryName(countryCode)}`;
  const urls: string[] = [];

  // Brave API allows up to 20 results per call (offset 0 to 9)
  const pageSize = Math.min(20, Math.max(1, limit));
  const maxPages = Math.min(9, Math.ceil(limit / pageSize));

  for (let page = 0; page < maxPages && urls.length < limit; page++) {
    const params = new URLSearchParams({
      q: query,
      count: pageSize.toString(),
      offset: page.toString(),
      text_decorations: "false",
      spellcheck: "false",
    });

    if (countryCode && countryCode.length === 2) {
      params.set("country", countryCode.toLowerCase());
    }

    const res = await fetch(`${BRAVE_SEARCH_URL}?${params.toString()}`, {
      headers: {
        Accept: "application/json",
        "Accept-Encoding": "gzip",
        "X-Subscription-Token": apiKey,
      },
      signal: AbortSignal.timeout(15_000),
    });

    if (res.status === 401 || res.status === 403) {
      throw new Error(
        `Brave Search authentication failed [${res.status}]. Please check your BRAVE_SEARCH_API_KEY.`,
      );
    }

    if (res.status === 429) {
      throw new BraveQuotaError("Brave Search rate limit or quota exceeded.");
    }

    if (!res.ok) {
      const errorText = await res.text();
      console.error(`Brave Search error [${res.status}]: ${errorText}`);
      throw new Error(`Brave Search failed with status ${res.status}`);
    }

    const data = (await res.json()) as BraveSearchResponse;
    const results = data.web?.results ?? [];

    if (results.length === 0) break;

    for (const item of results) {
      if (item.url && !urls.includes(item.url)) {
        urls.push(item.url);
      }
    }
  }

  return urls;
}
