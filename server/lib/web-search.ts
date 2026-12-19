/**
 * Web search through the Brave Search API: structured results from an API made for it, with a key
 * of the installation's own (Settings → This server). Only used when the second web search is switched
 * on; otherwise agents search with Grok's built-in web search.
 */

export interface SearchResultItem {
  title: string
  url: string
  snippet: string
}

const stripTags = (s: string): string => s.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim()

/**
 * Brave Search API — structured JSON, reliable (server-side; the key
 * never leaves the server). This is the best-quality path when a key is configured.
 */
export async function braveSearch(
  query: string,
  count: number,
  apiKey: string,
  signal?: AbortSignal,
): Promise<SearchResultItem[]> {
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${Math.min(count, 20)}`
  const res = await fetch(url, {
    headers: { Accept: 'application/json', 'X-Subscription-Token': apiKey },
    signal,
  })
  if (!res.ok) throw new Error(`brave ${res.status}`)
  const data = (await res.json()) as { web?: { results?: { title?: string; url?: string; description?: string }[] } }
  const items = (data.web?.results ?? []).map((r) => ({
    title: stripTags(r.title ?? ''),
    url: r.url ?? '',
    snippet: stripTags(r.description ?? ''),
  }))
  return dedupe(items.filter((r) => r.title && r.url.startsWith('http')))
}

function dedupe(items: SearchResultItem[]): SearchResultItem[] {
  const seen = new Set<string>()
  const out: SearchResultItem[] = []
  for (const it of items) {
    if (!it.title || !it.url || seen.has(it.url)) continue
    seen.add(it.url)
    out.push(it)
  }
  return out
}
