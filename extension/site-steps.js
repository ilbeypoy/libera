/*
 * Libera Bridge — sites that are searched the way a person searches them.
 *
 * Some addresses are a search: google.com/search?q=… is what a person reaches by opening
 * Google, typing into the box and pressing Enter — and the address alone, opened straight,
 * is what a robot does. For a site listed here the address is NOT opened. Its own steps are
 * taken instead, in a tab of this browser: its home page is opened, the pointer goes to the
 * box, the words are typed at a person's pace, Enter, and the results page is read the way
 * any page is read (reading-pace.js, page-clean.js, render-extract.js).
 *
 * The server never says what to click or type. It sends an address, as it always did; the
 * steps for that address live here, in the extension, and the only thing taken from the
 * address is the words to search for (one line, cleaned, capped). A server that was taken
 * over could make this browser search a listed site for some words — nothing else, on no
 * other site. A new site is a new entry here, in a new version of the extension.
 *
 * An entry:
 *   id, name    — what it is called (in the popup, and in what goes back to the server)
 *   takes(u)    — does this address (a URL) belong to the site's search?
 *   words(u)    — the words a person would type, from the address
 *   home(u)     — the page a person starts from
 *   box         — where the search box is (the first visible match is used)
 *   landed(u)   — is this tab now on the site's results?
 *   kept        — parts of the address a person's search sets too (the rest — language,
 *                 country, number of results — is the person's own setting on that site)
 */

var LiberaSites = (function () {
  'use strict'

  const SITES = [
    {
      id: 'google',
      name: 'Google',
      takes: (u) => /^(www\.)?google\.[a-z]{2,3}(\.[a-z]{2})?$/.test(u.hostname) && u.pathname === '/search' && !!(u.searchParams.get('q') || '').trim(),
      words: (u) => u.searchParams.get('q') || '',
      home: (u) => u.origin + '/',
      box: ['textarea[name="q"]', 'input[name="q"]'],
      landed: (u) => /^(www\.)?google\./.test(u.hostname) && u.pathname === '/search' && u.searchParams.has('q'),
      kept: ['q'],
    },
  ]

  /** The words, as a person types them: one line, no control characters, at most 300 characters. */
  function cleanWords(s) {
    const w = String(s || '')
      .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    return w.length ? w.slice(0, 300) : null
  }

  /** The site whose steps an address calls for, with the words to type — or null (the address is read as it is). */
  function stepsFor(url) {
    let u
    try {
      u = new URL(url)
    } catch {
      return null
    }
    if (u.protocol !== 'https:') return null
    const site = SITES.find((s) => s.takes(u))
    if (!site) return null
    const words = cleanWords(site.words(u))
    if (!words) return null
    return { site, words, home: site.home(u), left: [...u.searchParams.keys()].filter((k) => !site.kept.includes(k)) }
  }

  return { SITES, stepsFor, cleanWords }
})()
