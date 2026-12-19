/**
 * Addresses that are a site's search — read only the way a person searches it.
 *
 * google.com/search?q=… is what a person reaches by opening Google and typing into its box.
 * Fetched from this server (a data centre) or by a cookieless request from the user's browser,
 * it is what a robot does, and it is the user's own browser and address that get marked for it.
 * So such an address is never fetched plainly: it goes to the user's browser as a rendered tab,
 * where the extension (extension/site-steps.js) takes the site's own steps — home page, box,
 * typing, Enter — when the user has switched that on, and otherwise opens it in a tab as it is.
 * With no browser connected it is not read at all.
 *
 * The steps live in the extension, not here: this list only says which addresses they are for.
 * Keep the two lists the same.
 */
export interface SiteSearch {
  site: string
  name: string
  words: string
}

const SITES: { site: string; name: string; takes: (u: URL) => boolean; words: (u: URL) => string }[] = [
  {
    site: 'google',
    name: 'Google',
    takes: (u) => /^(www\.)?google\.[a-z]{2,3}(\.[a-z]{2})?$/.test(u.hostname) && u.pathname === '/search' && !!(u.searchParams.get('q') || '').trim(),
    words: (u) => u.searchParams.get('q') || '',
  },
]

/** The site search an address is, or null. */
export function siteSearchOf(url: string): SiteSearch | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
  const s = SITES.find((x) => x.takes(u))
  return s ? { site: s.site, name: s.name, words: s.words(u).trim() } : null
}
