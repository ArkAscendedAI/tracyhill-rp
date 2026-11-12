import { WIZARD_LOOKUP_RESULTS, type WizardLookupResult } from "@tracyhill-rp/contracts";

/**
 * The campaign wizard's lookups on the web: a query the interview asks for runs as a Brave Search web search
 * (`GET https://api.search.brave.com/res/v1/web/search`) with the server's Brave Search API key (Admin: Server
 * settings), read when the search is made and sent only in the `X-Subscription-Token` header; it never reaches a log,
 * an error or the document. A search asks for at most WIZARD_LOOKUP_RESULTS results, in English, with Brave's own safe
 * search. Searches in this process start at least a second apart. A failure answers a sentence the document shows,
 * and the interview goes on without the web.
 */
export const BRAVE_WEB_URL = "https://api.search.brave.com/res/v1/web/search";
/** The least time between the starts of two searches in this process. */
export const LOOKUP_SPACING_MS = 1000;
const CALL_TIMEOUT_MS = 15_000;
/** The longest snippet a result keeps. */
export const LOOKUP_SNIPPET_MAX_CHARS = 300;

export const LOOKUP_UNSET = "Web lookups are not set up on this server.";
export const LOOKUP_REFUSED = "Brave Search refused this server's key.";
export const LOOKUP_LIMITED = "Brave Search is busy, or this server's searches for the month are used up.";
export const LOOKUP_BUSY = "Brave Search is busy; the lookup can be asked for again.";
export const LOOKUP_UNREACHABLE = "Brave Search could not be reached.";

export interface WizardLookupOutcome {
  results: WizardLookupResult[];
  /** Why there are no results, as the document says it; null when the search ran. */
  error: string | null;
}

export interface WizardLookupClient {
  /** Whether the server has a key to search with. */
  available(): boolean;
  search(query: string, signal?: AbortSignal): Promise<WizardLookupOutcome>;
}

/** A result's text without the markup Brave puts in it, its entities read, and its spaces collapsed. */
export function plainSnippet(text: string): string {
  const plain = text
    .replace(/<[^>]*>/g, "")
    .replace(/&quot;/g, "\"").replace(/&#39;|&#x27;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > LOOKUP_SNIPPET_MAX_CHARS ? `${plain.slice(0, LOOKUP_SNIPPET_MAX_CHARS - 1).trimEnd()}…` : plain;
}

/** The results of a web search answer: those with a title and an http(s) address, at most WIZARD_LOOKUP_RESULTS. */
export function readWebResults(answer: unknown): WizardLookupResult[] {
  const results = (answer as { web?: { results?: unknown } } | null)?.web?.results;
  if (!Array.isArray(results)) return [];
  const out: WizardLookupResult[] = [];
  for (const raw of results) {
    const item = raw as { title?: unknown; url?: unknown; description?: unknown };
    const url = typeof item.url === "string" ? item.url : "";
    const title = typeof item.title === "string" ? plainSnippet(item.title) : "";
    if (!title || !/^https?:\/\//i.test(url)) continue;
    out.push({ title, url, snippet: typeof item.description === "string" ? plainSnippet(item.description) : "" });
    if (out.length >= WIZARD_LOOKUP_RESULTS) break;
  }
  return out;
}

/** The sentence a failed search answers with, by its HTTP status. */
export function lookupFailure(status: number): string {
  if (status === 401 || status === 403) return LOOKUP_REFUSED;
  if (status === 429) return LOOKUP_LIMITED;
  return LOOKUP_BUSY;
}

/** The client. `key` reads the server's Brave Search key each time, so a key set or cleared in Server settings applies at once. */
export function createWizardLookupClient(key: () => string | null, fetchImpl: typeof fetch = fetch, now: () => number = Date.now): WizardLookupClient {
  let chain: Promise<unknown> = Promise.resolve();
  let lastStartAt = 0;
  const spaced = <T>(work: () => Promise<T>): Promise<T> => {
    const run = chain.then(async () => {
      const wait = lastStartAt + LOOKUP_SPACING_MS - now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      lastStartAt = now();
      return work();
    });
    chain = run.catch(() => undefined);
    return run;
  };
  return {
    available: () => Boolean(key()),
    search: (query, signal) => {
      const token = key();
      if (!token) return Promise.resolve({ results: [], error: LOOKUP_UNSET });
      return spaced(async (): Promise<WizardLookupOutcome> => {
        const url = new URL(BRAVE_WEB_URL);
        url.searchParams.set("q", query);
        url.searchParams.set("count", String(WIZARD_LOOKUP_RESULTS));
        url.searchParams.set("search_lang", "en");
        try {
          const response = await fetchImpl(url, {
            headers: { Accept: "application/json", "X-Subscription-Token": token },
            signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(CALL_TIMEOUT_MS)]) : AbortSignal.timeout(CALL_TIMEOUT_MS),
          });
          if (!response.ok) return { results: [], error: lookupFailure(response.status) };
          return { results: readWebResults(await response.json()), error: null };
        } catch {
          return { results: [], error: LOOKUP_UNREACHABLE };
        }
      });
    },
  };
}
