/**
 * Server-side web_fetch pipeline (the fallback / source-of-truth path).
 *
 *   guard URL (SSRF) → fetch the page → take out what a reader does not see → strip
 *   ads with uBlock Origin's own filter lists (@ghostery/adblocker) →
 *   @mozilla/readability extracts the article → turndown → clean Markdown.
 *
 * Ad-blocking is toggleable: `blockAds:true` (default) removes ad/tracker DOM using
 * uBlock's cosmetic filters; if a site shows an anti-adblock wall, the caller can
 * retry with `blockAds:false`. (A raw server fetch runs no JS, so anti-adblock
 * walls mostly bite the rendered/browser path — the toggle is plumbed for both.)
 */
import { gotScraping } from 'got-scraping'
import { JSDOM } from 'jsdom'
import { Readability } from '@mozilla/readability'
import TurndownService from 'turndown'
import { FiltersEngine } from '@ghostery/adblocker'
import { guardFetchUrl, guardedLookup, isPrivateIp } from './url-guard'

export interface WebFetchResult {
  ok: boolean
  url: string
  finalUrl: string
  title: string | null
  siteName: string | null
  byline: string | null
  markdown: string
  textLength: number
  blockedAds: boolean
  /** The page looks like an "disable your ad blocker" wall — retry with blockAds:false. */
  antiAdblockSuspected: boolean
  truncated: boolean
  status: number
  error?: string
  /** What the Markdown is of: the page's main text ('article'), or everything in its body ('page': listings, search results). */
  view?: 'article' | 'page'
  /** The links of the page's menus, header and footer (not part of the Markdown). */
  navigation?: PageLink[]
  /** The pictures on the page, with where each really is. */
  images?: PageImage[]
  /** The cleaned document itself, only when asked for. */
  html?: string
}
export interface PageLink {
  text: string
  url: string
}
export interface PageImage {
  alt: string
  url: string
}

const MAX_BYTES = 5_000_000
const MAX_MARKDOWN = 100_000
const TIMEOUT_MS = 20_000

/* ── uBlock Origin filter engine (lazy, memoized, fail-soft) ─────────── */
let enginePromise: Promise<FiltersEngine | null> | null = null
let readyEngine: FiltersEngine | null = null // sync handle for extractHtml once warmed
function adblockEngine(): Promise<FiltersEngine | null> {
  if (!enginePromise) {
    enginePromise = FiltersEngine.fromPrebuiltAdsAndTracking(fetch as typeof globalThis.fetch)
      .then((e) => {
        readyEngine = e
        return e
      })
      .catch((e) => {
        console.error('[web-fetch] adblock list load failed, continuing without cosmetic filtering:', e instanceof Error ? e.message : e)
        return null
      })
  }
  return enginePromise
}

const ANTI_ADBLOCK_RE =
  /(disable|turn off|pause|whitelist|allow).{0,30}(ad ?blocker|adblock)|ad ?block(er)? (detected|is on)|reklam engelleyici|using an ad ?blocker/i

function stripCosmetic(dom: JSDOM, engine: FiltersEngine, url: string, hostname: string): boolean {
  let removed = false
  try {
    const domain = hostname.split('.').slice(-2).join('.')
    const { styles } = engine.getCosmeticsFilters({ url, hostname, domain })
    if (!styles) return false
    // uBlock cosmetic output is CSS: "sel1, sel2 { display:none!important }". Pull
    // the selector lists and actually REMOVE the matched nodes (hiding isn't enough
    // for Readability, which reads the DOM regardless of display).
    for (const block of styles.split('}')) {
      const sel = block.split('{')[0]?.trim()
      if (!sel || sel.startsWith('@')) continue
      try {
        dom.window.document.querySelectorAll(sel).forEach((n) => {
          n.remove()
          removed = true
        })
      } catch {
        /* jsdom can't parse procedural selectors (:has/:xpath) — skip them */
      }
    }
  } catch {
    /* engine quirk — proceed without cosmetic removal */
  }
  return removed
}

/* ── what may reach an agent ─────────────────────────────────────────────
 * A page is read for its text. What a reader does not see is taken out before anything is
 * made of it: the data a site keeps in its scripts (session and access tokens, account
 * details), hidden form fields, tokens carried in addresses, comments, and text that is in the
 * page but hidden. The extension does the same inside the browser, where it can also see what
 * a stylesheet hides; this is the second pass, and the only one for a page fetched without it.
 */
const SECRET_NAME =
  /^(access[_-]?token|id[_-]?token|refresh[_-]?token|auth[_-]?token|token|auth|authorization|api[_-]?key|apikey|secret|client[_-]?secret|password|passwd|pwd|signature|sig|session([_-]?id)?|sid|phpsessid|jsessionid|jwt|csrf([_-]?token)?|xsrf([_-]?token)?|otp|ticket|credential|private[_-]?token|hmac|x-amz-(signature|credential|security-token)|x-goog-(signature|credential))$/i
const JWT = /^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*$/
const HEX = /^[a-f0-9]{32,}$/i
// (words are not random: a value with a long run of small letters in it — a title, a search — is left alone)
const looksOpaque = (v: string) =>
  v.length >= 40 && /^[A-Za-z0-9_+/=.~-]+$/.test(v) && /[A-Z]/.test(v) && /[a-z]/.test(v) && /\d/.test(v) && !/[a-z]{8,}/.test(v)

/** An address made absolute, without the parts that carry a credential, and without a search engine's detour. '' when it is not an address to follow. */
export function cleanUrl(raw: string | null | undefined, base: string): string {
  const v = (raw ?? '').trim()
  if (!v || /^(javascript|data|blob|about):/i.test(v)) return ''
  if (/^(mailto|tel):/i.test(v)) return v
  let u: URL
  try {
    u = new URL(v, base)
  } catch {
    return ''
  }
  // a results page links through itself (/url?q=<the real address>): give the real address
  if (/(^|\.)google\.[a-z.]+$/i.test(u.hostname) && u.pathname === '/url') {
    const real = u.searchParams.get('q') || u.searchParams.get('url')
    if (real && /^https?:\/\//i.test(real)) return cleanUrl(real, base)
  }
  u.username = ''
  u.password = ''
  const strip = (params: URLSearchParams): boolean => {
    let changed = false
    for (const [name, value] of [...params.entries()]) {
      if (SECRET_NAME.test(name) || JWT.test(value) || HEX.test(value) || looksOpaque(value)) {
        params.delete(name)
        changed = true
      }
    }
    return changed
  }
  strip(u.searchParams)
  // how the reader came to the link is nobody's business downstream, and makes two links to one page look different
  for (const name of [...u.searchParams.keys()]) if (TRACKING.test(name)) u.searchParams.delete(name)
  // a search engine's own link to another of its pages: what was asked and which page, not how the reader got there
  if (/(^|\.)google\.[a-z.]+$/i.test(u.hostname) && u.pathname === '/search') {
    for (const name of [...u.searchParams.keys()]) if (!SEARCH_KEEP.has(name)) u.searchParams.delete(name)
  }
  // "#:~:text=…" only tells a browser which words to highlight
  if (u.hash.startsWith('#:~:')) u.hash = ''
  else if (u.hash.includes('=')) {
    const frag = new URLSearchParams(u.hash.slice(1))
    if (strip(frag)) u.hash = frag.toString()
  }
  return u.href
}
const SEARCH_KEEP = new Set(['q', 'tbm', 'udm', 'start', 'num', 'hl', 'gl', 'lr', 'tbs'])
const TRACKING = /^(utm_[a-z0-9_]+|fbclid|gclid|dclid|msclkid|igshid|mc_cid|mc_eid|ref_src|ref_url|srsltid)$/i

const HIDDEN_STYLE = /(^|;)\s*(display\s*:\s*none|visibility\s*:\s*(hidden|collapse)|font-size\s*:\s*0(\.0+)?(px|em|rem|pt|%)?\s*(;|$)|(left|top|text-indent)\s*:\s*-\d{4,}px)/i
const SECRET_META = /csrf|xsrf|token|nonce|session|secret|api-?key|authorization|user-?id|account/
const KEEP_DATA = new Set(['data-src', 'data-srcset', 'data-original', 'data-lazy-src'])
const URL_ATTRS = new Set(['href', 'src', 'poster', 'action', 'data-src', 'data-original', 'data-lazy-src'])

/** Take out of the document, in place, everything a reader does not see. */
export function cleanDocument(doc: Document, base: string): void {
  for (const el of [...doc.querySelectorAll('script')]) {
    if ((el.getAttribute('type') || '').toLowerCase() !== 'application/ld+json') el.remove()
  }
  for (const el of [...doc.querySelectorAll('template, noscript, object, embed, link[rel="preload"], link[rel="prefetch"], link[rel="modulepreload"]')]) el.remove()
  for (const el of [...doc.querySelectorAll('[hidden], input[type="hidden"], input[type="password"]')]) el.remove()
  for (const el of [...doc.querySelectorAll('[style]')]) {
    if (HIDDEN_STYLE.test(el.getAttribute('style') || '')) el.remove()
  }
  for (const el of [...doc.querySelectorAll('input, textarea')]) {
    el.removeAttribute('value')
    if (el.tagName === 'TEXTAREA') el.textContent = ''
  }
  for (const el of [...doc.querySelectorAll('meta')]) {
    const name = (el.getAttribute('name') || el.getAttribute('property') || el.getAttribute('http-equiv') || '').toLowerCase()
    if (SECRET_META.test(name)) el.remove()
  }
  const walker = doc.createTreeWalker(doc, 128 /* NodeFilter.SHOW_COMMENT */)
  const comments: Node[] = []
  while (walker.nextNode()) comments.push(walker.currentNode)
  for (const c of comments) c.parentNode?.removeChild(c)
  const cleanSrcset = (value: string) =>
    value
      .split(',')
      .map((part) => {
        const bits = part.trim().split(/\s+/)
        const u = bits[0] ? cleanUrl(bits[0], base) : ''
        return u ? [u, ...bits.slice(1)].join(' ') : ''
      })
      .filter(Boolean)
      .join(', ')
  for (const el of [...doc.querySelectorAll('*')]) {
    for (const attr of [...el.attributes]) {
      const n = attr.name.toLowerCase()
      if (n.startsWith('on') || n === 'nonce' || n === 'integrity' || n === 'crossorigin') el.removeAttribute(attr.name)
      else if (n.startsWith('data-') && !KEEP_DATA.has(n)) el.removeAttribute(attr.name)
      else if (n === 'srcset' || n === 'data-srcset') el.setAttribute(attr.name, cleanSrcset(attr.value))
      else if (URL_ATTRS.has(n)) {
        // (a picture kept inside the page itself stays where it is: it is dropped when the Markdown is made)
        if (/^data:/i.test(attr.value.trim())) continue
        const cleaned = cleanUrl(attr.value, base)
        if (cleaned) el.setAttribute(attr.name, cleaned)
        else el.removeAttribute(attr.name)
      }
    }
  }
}

/** Characters that take no room on the screen: used to hide text from a reader, or to slip some past one. */
const INVISIBLE = /[​-‏‪-‮⁠-⁤⁦-⁯﻿­]|\uDB40[\uDC00-\uDC7F]/g

const oneLine = (t: string) => t.replace(/\s+/g, ' ').trim()

const td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' })
;(td.remove as (tags: string[]) => void)(['script', 'style', 'noscript', 'svg', 'form', 'template', 'button', 'select'])
// A page inside the page (a law's text, a filing's viewer) is somewhere else: say where, so it can be read.
// Only the site's own: an advert's frame is not part of the page.
td.addRule('frame', {
  filter: 'iframe',
  replacement: (_content, node) => {
    const f = node as HTMLIFrameElement
    const url = f.getAttribute('src') || ''
    if (!/^https?:\/\//i.test(url) || !sameSite(url, f.ownerDocument?.location?.href || '')) return ''
    return `\n\n[Embedded page${f.getAttribute('title') ? ': ' + oneLine(f.getAttribute('title') || '').replace(/[[\]]/g, '') : ''}](${url})\n\n`
  },
})
// A link is one line with its real address: `[text](https://…)`. A link wrapped round a heading
// (a search result, a card in a listing) becomes a heading that is the link, then the rest of it.
td.addRule('link', {
  filter: (node) => node.nodeName === 'A' && !!(node as HTMLAnchorElement).getAttribute('href'),
  replacement: (content, node) => {
    const a = node as HTMLAnchorElement
    const url = a.getAttribute('href') || ''
    if (!url || url.startsWith('#')) return content
    const heading = a.querySelector('h1, h2, h3, h4, h5, h6')
    if (heading) {
      const title = oneLine(heading.textContent || '')
      if (!title) return content
      // what else the link holds (the site's name, the path shown under the title), each piece apart
      const rest = [...new Set(content.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && l !== title))].join(' · ')
      return `\n\n### [${title.replace(/[[\]]/g, '')}](${url})\n\n${rest ? rest + '\n\n' : ''}`
    }
    const text = oneLine(content)
    if (!text) return ''
    // (a space each side: links set side by side in a grid would otherwise run into each other)
    return ` [${text}](${url}) `
  },
})
// A picture is its description and where it really is. One kept inside the page (data:) is not an address: it is left out.
td.addRule('image', {
  filter: 'img',
  replacement: (_content, node) => {
    const img = node as HTMLImageElement
    const url = imageUrl(img)
    if (!url) return ''
    return `![${oneLine(img.getAttribute('alt') || '').replace(/[[\]]/g, '')}](${url})`
  },
})

/** Do two addresses belong to the same site (the same last two labels of the host, or three under a country's .gov/.com/.org)? */
function sameSite(a: string, b: string): boolean {
  const site = (u: string) => {
    try {
      const parts = new URL(u).hostname.toLowerCase().split('.')
      const n = parts.length >= 3 && /^(com|org|net|gov|edu|co|ac|k12|bel|pol|tsk|av|bbs|gen|web|info|biz|name|tv|dr)$/.test(parts[parts.length - 2]) ? 3 : 2
      return parts.slice(-n).join('.')
    } catch {
      return ''
    }
  }
  return !!site(a) && site(a) === site(b)
}

function imageUrl(img: Element): string {
  for (const name of ['data-src', 'data-original', 'data-lazy-src', 'src']) {
    const v = (img.getAttribute(name) || '').trim()
    if (v && /^https?:\/\//i.test(v)) return v
  }
  const set = (img.getAttribute('srcset') || img.getAttribute('data-srcset') || '').split(',')[0]?.trim().split(/\s+/)[0]
  return set && /^https?:\/\//i.test(set) ? set : ''
}

const CHROME = 'nav, header, footer, aside, [role="navigation"], [role="banner"], [role="contentinfo"], [role="search"], [role="complementary"]'

/** The links of the page's menus, header and footer. */
function navigationOf(doc: Document): PageLink[] {
  const out: PageLink[] = []
  const seen = new Set<string>()
  for (const a of doc.querySelectorAll(CHROME.split(', ').map((sel) => `${sel} a[href]`).join(', '))) {
    const url = a.getAttribute('href') || ''
    const text = oneLine(a.textContent || '').slice(0, 80)
    if (!text || !/^https?:\/\//i.test(url) || seen.has(url)) continue
    seen.add(url)
    out.push({ text, url })
    if (out.length >= 80) break
  }
  return out
}

/** The pictures of the page (tracking dots and pictures kept inside the page are left out). */
function imagesOf(doc: Document): PageImage[] {
  const out: PageImage[] = []
  const seen = new Set<string>()
  for (const img of doc.querySelectorAll('img')) {
    const url = imageUrl(img)
    const w = Number(img.getAttribute('width') || 0)
    const h = Number(img.getAttribute('height') || 0)
    if (!url || seen.has(url) || (w && w <= 2) || (h && h <= 2)) continue
    seen.add(url)
    out.push({ alt: oneLine(img.getAttribute('alt') || '').slice(0, 160), url })
    if (out.length >= 60) break
  }
  return out
}

/* ── a page of search results, set out the way a person reads one ─────────
 * What the search engine put above the results (its own answer when it gives one, the day's
 * stories) comes first, as the page has it. Then every result of the page in one fixed shape —
 * the site's name, the address, the page's title, the few lines shown under it — and last the
 * questions people also ask, as questions. Told by structure (a link round a heading), not by
 * class names, which change.
 */
const isResultsPage = (url: string) => {
  try {
    const u = new URL(url)
    return /(^|\.)google\.[a-z.]+$/i.test(u.hostname) && u.pathname === '/search'
  } catch {
    return false
  }
}

function searchResultsView(main: HTMLElement, finalUrl: string): string | null {
  const doc = main.ownerDocument
  const isResult = (a: Element) => {
    const href = a.getAttribute('href') || ''
    return /^https?:\/\//i.test(href) && !isResultsPage(href) && !/(^|\.)google\.[a-z.]+$/i.test(new URL(href).hostname) && !!a.querySelector('h3')
  }
  const anchors = [...main.querySelectorAll('a[href]')].filter(isResult)
  if (anchors.length < 3) return null

  interface Hit { site: string; url: string; title: string; snippet: string }
  const hits: Hit[] = []
  const seen = new Set<string>()
  const boxes: Element[] = []
  for (const a of anchors) {
    const url = a.getAttribute('href') || ''
    // the result's own box: as far up as the link is still the only result inside
    let box: Element = a
    while (box.parentElement && box.parentElement !== main && [...box.parentElement.querySelectorAll('a[href]')].filter(isResult).every((x) => x === a || x.getAttribute('href') === url)) {
      box = box.parentElement
    }
    boxes.push(box)
    if (seen.has(url)) continue
    seen.add(url)
    const title = oneLine(a.querySelector('h3')?.textContent || '')
    // inside the link, beside the title: the site's name, then the path shown under it
    const inLink = a.cloneNode(true) as Element
    inLink.querySelector('h3')?.remove()
    for (const c of [...inLink.querySelectorAll('cite')]) c.remove()
    const pieces = td.turndown(inLink.innerHTML).split('\n').map((l) => oneLine(l)).filter((l) => l && !/^!\[/.test(l) && !/^https?:\/\//i.test(l) && !l.includes(' › '))
    let host = ''
    try {
      host = new URL(url).hostname.replace(/^www\./, '')
    } catch {
      /* keep empty */
    }
    const site = pieces[0] || host
    // under the link: the few lines the engine shows of the page
    const rest = box.cloneNode(true) as Element
    for (const x of [...rest.querySelectorAll('a[href]')].filter(isResult)) x.remove()
    for (const c of [...rest.querySelectorAll('cite, h3')]) c.remove()
    const lines = [...new Set(td.turndown(rest.innerHTML).split('\n').map((l) => oneLine(l)))].filter((l) => l && l !== site && l !== title && !/^https?:\/\/\S+( › .*)?$/i.test(l) && !l.includes(' › '))
    const snippet = oneLine(
      lines
        .join(' ')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '') // a thumbnail is not part of what the page says
        .replace(/\[([^\]]*)\]\(([^)]*)\)/g, (all, _text: string, to: string) => (to.split('#')[0] === url.split('#')[0] ? '' : all)), // "read more" leads to the page already named
    ).slice(0, 500)
    hits.push({ site, url, title, snippet })
  }

  // what is left of the page once the results are lifted out, with a mark where they stood
  const mark = doc.createElement('p')
  mark.textContent = '@@RESULTS@@'
  boxes[0].replaceWith(mark)
  for (const b of boxes.slice(1)) b.remove()
  // Pictures here are thumbnails and site icons: nothing to read.
  for (const img of [...main.querySelectorAll('img, picture, svg')]) img.remove()
  // A link that holds several lines — a story in "Top stories", a post — is a card: who, when, where, what.
  const WHEN = /^(\d+\s+(min(ute)?s?|hours?|days?|weeks?|months?|years?)\s+ago|yesterday|today|\d+\s+(dakika|saat|gün|hafta|ay|yıl)\s+önce|dün|[A-Z][a-z]{2}\s+\d{1,2},\s+\d{4}|\d{1,2}\s+\S+\s+\d{4})$/i
  const cards: string[] = []
  for (const a of [...main.querySelectorAll('a[href]')]) {
    const url = a.getAttribute('href') || ''
    if (!/^https?:\/\//i.test(url) || isResultsPage(url)) continue
    const lines = [...new Set(td.turndown(a.innerHTML).split('\n').map((l) => oneLine(l)).filter(Boolean))]
    if (lines.length < 2) continue
    const when = lines.find((l) => WHEN.test(l)) || ''
    const rest = lines.filter((l) => l !== when)
    const title = rest.reduce((x, y) => (y.length > x.length ? y : x), '')
    let host = ''
    try {
      host = new URL(url).hostname.replace(/^www\./, '')
    } catch {
      /* keep empty */
    }
    const who = rest.find((l) => l !== title && l.length <= 60) || host
    cards.push([`- ${who}${when ? ' · ' + when : ''}`, `  ${url}`, `  **${title.slice(0, 300)}**`].join('\n'))
    const hold = doc.createElement('p')
    hold.textContent = `@@CARD${cards.length - 1}@@`
    a.replaceWith(hold)
  }
  const around = td
    .turndown(main.innerHTML)
    .replace(INVISIBLE, '')
    .replace(/@@CARD(\d+)@@/g, (_all, i: string) => cards[Number(i)] ?? '')
  const [beforeRaw, afterRaw = ''] = around.split('@@RESULTS@@')

  // "People also ask": a run of lines that are questions. Their titles are enough, and they go last.
  const questions: string[] = []
  const withoutQuestions = (text: string) => {
    const blocks = text.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean)
    const kept: string[] = []
    for (let i = 0; i < blocks.length; i++) {
      let j = i
      while (j < blocks.length && /\?$/.test(blocks[j]) && blocks[j].length < 200 && !blocks[j].includes('](')) j++
      if (j - i >= 2) {
        questions.push(...blocks.slice(i, j))
        // (the heading that stood over them goes with them)
        if (kept.length && kept[kept.length - 1].length < 40 && !kept[kept.length - 1].includes('](')) kept.pop()
        i = j - 1
      } else kept.push(blocks[i])
    }
    return kept.join('\n\n')
  }
  // Under the engine's own answer its sources are listed as cards with no address in them (a
  // name, then a line or two cut short): nothing to follow, nothing to read. In Markdown such a
  // card is a list item with paragraphs of its own. And the labels of buttons.
  const withoutStubs = (text: string) => {
    const blocks = text.replace(/^[ \t]+$/gm, '').split(/\n{2,}/)
    const inside = (b: string | undefined) => !!b && /^ {2,}\S/.test(b) && !/^ +[-*\d]/.test(b)
    const kept: string[] = []
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]
      if (/^-\s+/.test(b) && inside(blocks[i + 1])) {
        // (a list set tight is one block: only its last item owns the paragraphs that follow)
        const lines = b.split('\n')
        let last = lines.length - 1
        while (last > 0 && !/^-\s+/.test(lines[last])) last--
        if (!lines.slice(last).join(' ').includes('](')) {
          if (last > 0) kept.push(lines.slice(0, last).join('\n'))
          while (inside(blocks[i + 1])) i++
          continue
        }
      }
      if (/^(Show all|Show more|Customize|Feedback|See more)$/i.test(b.trim()) || /\b[A-Z]{4,}(_[A-Z]{3,})+\b/.test(b)) continue
      kept.push(b)
    }
    return kept.join('\n\n')
  }
  const before = withoutQuestions(withoutRepeats(withoutStubs(beforeRaw)))
  const after = withoutQuestions(withoutRepeats(withoutStubs(afterRaw)))

  const out: string[] = []
  if (before.trim()) out.push(before.trim())
  out.push('## Results')
  out.push(hits.map((h, i) => [`${i + 1}. ${h.site}`, `   ${h.url}`, `   **${h.title}**`, ...(h.snippet ? [`   ${h.snippet}`] : [])].join('\n')).join('\n\n'))
  if (questions.length) out.push('## People also ask\n\n' + [...new Set(questions)].map((q) => `- ${q}`).join('\n'))
  if (after.trim()) out.push('## Further down the page\n\n' + after.trim())
  return out.join('\n\n')
}

/** The same block twice in a row (a page often carries a second copy for another layout): keep one. */
function withoutRepeats(markdown: string): string {
  const blocks = markdown.split(/\n{2,}/)
  const kept: string[] = []
  for (const block of blocks) {
    const b = block.trim()
    if (!b) continue
    if (b.length > 3 && kept.slice(-4).some((k) => k === b)) continue
    kept.push(b)
  }
  return kept.join('\n\n')
}

/* ── raw fetch (buffer) — shared by the HTML and PDF/Office paths ─────── */
export type DocKind = 'html' | 'pdf' | 'docx' | 'pptx' | 'xlsx' | 'text' | 'other'

export interface RawFetch {
  ok: boolean
  finalUrl: string
  status: number
  contentType: string
  buffer: Buffer
  truncated: boolean
  error?: string
}

/** Classify the fetched resource so the caller routes HTML vs binary docs. */
export function classifyDoc(contentType: string, url: string): { kind: DocKind; ext: string } {
  const ct = contentType.toLowerCase()
  let path = url.toLowerCase()
  try {
    path = new URL(url).pathname.toLowerCase()
  } catch {
    /* keep raw */
  }
  // What the server SAYS it sent wins over how the address ends: a site that answers a request for
  // a .pdf with a web page (a sign-in, a verification page) sent a web page.
  if (ct.includes('html')) return { kind: 'html', ext: '.html' }
  if (ct.includes('application/pdf') || path.endsWith('.pdf')) return { kind: 'pdf', ext: '.pdf' }
  if (ct.includes('wordprocessingml') || path.endsWith('.docx')) return { kind: 'docx', ext: '.docx' }
  if (ct.includes('presentationml') || path.endsWith('.pptx')) return { kind: 'pptx', ext: '.pptx' }
  if (ct.includes('spreadsheetml') || path.endsWith('.xlsx')) return { kind: 'xlsx', ext: '.xlsx' }
  // Structured/plain text (APIs, feeds, CSVs) → returned raw, no Readability.
  if (ct.includes('json') || ct.includes('csv') || ct.includes('tab-separated') || ct.startsWith('text/plain') || path.endsWith('.json') || path.endsWith('.csv') || path.endsWith('.txt')) {
    return { kind: 'text', ext: '.txt' }
  }
  if (ct.includes('html') || ct.includes('xml') || ct.startsWith('text/') || ct === '') return { kind: 'html', ext: '.html' }
  return { kind: 'other', ext: '' }
}

/** SSRF-guarded browser-grade fetch returning raw bytes (+ content-type). */
export async function fetchRaw(rawUrl: string, opts: { signal?: AbortSignal } = {}): Promise<RawFetch> {
  const fail = (error: string, status = 0): RawFetch => ({
    ok: false, finalUrl: rawUrl, status, contentType: '', buffer: Buffer.alloc(0), truncated: false, error,
  })
  let guarded
  try {
    guarded = await guardFetchUrl(rawUrl)
  } catch (e) {
    return fail(e instanceof Error ? e.message : 'blocked URL')
  }
  try {
    const res = await gotScraping({
      url: guarded.url,
      responseType: 'buffer',
      followRedirect: true,
      maxRedirects: 5,
      // the address connected to is checked as well, not only the one the guard saw (DNS rebinding)
      dnsLookup: guardedLookup,
      // got-scraping leaves certificates unchecked by default: a page whose certificate does not hold is not read
      // (it could be anyone's in between — or, through a name that changed its answer, a service inside the network)
      https: { rejectUnauthorized: true },
      timeout: { request: TIMEOUT_MS },
      throwHttpErrors: false,
      retry: { limit: 1 },
      signal: opts.signal,
      hooks: {
        // Re-run the SSRF guard on EVERY redirect target so a public URL can't
        // 302 into the LAN / metadata endpoint. Throwing aborts the request.
        beforeRedirect: [
          async (_options, response) => {
            const next = (response.headers.location as string) || ''
            if (next) await guardFetchUrl(new URL(next, response.url).toString())
          },
        ],
      },
    })
    // The HTTP/2 path looks the name up on its own: whatever the connection ended at, an answer that came from a
    // private or reserved address is never handed over.
    if (res.ip && isPrivateIp(res.ip)) return fail('refused: the address connected to is private/reserved')
    const status = res.statusCode
    const finalUrl = res.url || guarded.url
    const contentType = String(res.headers['content-type'] ?? '')
    const len = Number(res.headers['content-length'] ?? 0)
    if (len && len > MAX_BYTES) return fail(`response too large (${len} bytes)`, status)
    let buffer = Buffer.isBuffer(res.body) ? res.body : Buffer.from(String(res.body ?? ''))
    let truncated = false
    if (buffer.length > MAX_BYTES) {
      buffer = buffer.subarray(0, MAX_BYTES)
      truncated = true
    }
    return { ok: true, finalUrl, status, contentType, buffer, truncated }
  } catch (e) {
    return fail(e instanceof Error ? e.message : 'fetch failed')
  }
}

/* ── HTML → clean Markdown (uBlock + the cleaning above + Readability + Turndown) ─────── */
export function extractHtml(
  html: string,
  finalUrl: string,
  opts: { blockAds?: boolean; status?: number; view?: 'auto' | 'article' | 'page'; keepHtml?: boolean } = {},
): WebFetchResult {
  const blockAds = opts.blockAds !== false
  const status = opts.status ?? 200
  const base = (extra: Partial<WebFetchResult>): WebFetchResult => ({
    ok: false, url: finalUrl, finalUrl, title: null, siteName: null, byline: null,
    markdown: '', textLength: 0, blockedAds: false, antiAdblockSuspected: false, truncated: false, status, ...extra,
  })
  let host = ''
  try {
    host = new URL(finalUrl).hostname
  } catch {
    /* ignore */
  }
  const shownUrl = cleanUrl(finalUrl, finalUrl) || finalUrl

  let blockedAds = false
  let title: string | null = null
  let siteName: string | null = null
  let byline: string | null = null
  let markdown = ''
  let view: 'article' | 'page' = 'article'
  let navigation: PageLink[] = []
  let images: PageImage[] = []
  let cleaned: string | undefined
  try {
    const dom = new JSDOM(html, { url: finalUrl })
    if (blockAds) {
      // adblockEngine() is async-loaded; if not ready yet we skip cosmetic removal
      // (Readability already strips most boilerplate). It warms after first use.
      const eng = readyEngine
      if (eng) blockedAds = stripCosmetic(dom, eng, finalUrl, host)
    }
    const doc = dom.window.document
    cleanDocument(doc, finalUrl)
    title = doc.title || null
    navigation = navigationOf(doc)
    images = imagesOf(doc)
    if (opts.keepHtml) cleaned = dom.serialize()

    // Everything in the body that is not the page's own furniture: what a 'page' view is made of,
    // and the measure of how much of the page an 'article' view covers.
    const whole = doc.body ? (doc.body.cloneNode(true) as HTMLElement) : null
    if (whole) for (const el of [...whole.querySelectorAll(CHROME + ', style')]) el.remove()
    const wholeText = oneLine(whole?.textContent || '').length

    // (Readability rearranges the document it is given: it gets a copy)
    const article = new Readability(doc.cloneNode(true) as Document).parse()
    const articleText = oneLine(article?.textContent || '').length
    // An article is most of its page. When what was picked out as "the article" is a small part of
    // a long page, the page is a listing (search results, an index, a feed): give all of it.
    const listing = wholeText >= 1500 && articleText < wholeText * 0.3
    const want = opts.view ?? 'auto'
    view = want === 'page' || !article || (want === 'auto' && listing) ? 'page' : 'article'
    if (article) {
      title = article.title || title
      siteName = article.siteName || null
      byline = article.byline || null
    }
    // A search engine's results page has a shape of its own (unless its main text alone was asked for).
    const results = want !== 'article' && whole && isResultsPage(finalUrl) ? searchResultsView(whole.cloneNode(true) as HTMLElement, finalUrl) : null
    if (results) view = 'page'
    markdown = results ?? (view === 'article' ? td.turndown(article!.content || '') : td.turndown(whole?.innerHTML || doc.body?.innerHTML || ''))
    // (picking out the article leaves a page's frames behind: a page that is little more than a frame says where it leads)
    if (view === 'article' && markdown.length < 1500) {
      const frames = [...doc.querySelectorAll('iframe[src]')].map((f) => f.getAttribute('src') || '').filter((u) => /^https?:\/\//i.test(u) && sameSite(u, finalUrl))
      if (frames.length) markdown += '\n\n' + [...new Set(frames)].map((u) => `[Embedded page](${u})`).join('\n\n')
    }
  } catch (e) {
    return base({ error: `parse failed: ${e instanceof Error ? e.message : e}` })
  }

  markdown = withoutRepeats(markdown.replace(INVISIBLE, ''))
    .replace(/[ \t]{2,}(?=\[)/g, ' ') // the room made round a link, back to one space
    .replace(/\) {2,}/g, ') ')
    .replace(/^ +(?=\[)/gm, '')
    .replace(/\) +([.,;:!?)\]])/g, ')$1')
    .replace(/([(\[]) +\[/g, '$1[')
    .replace(/ +$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  const mdTruncated = markdown.length > MAX_MARKDOWN
  if (mdTruncated) markdown = markdown.slice(0, MAX_MARKDOWN) + '\n\n…[truncated]'
  const antiAdblockSuspected = markdown.length < 600 && ANTI_ADBLOCK_RE.test(html)

  return {
    ok: true, url: shownUrl, finalUrl: shownUrl, title, siteName, byline, markdown,
    textLength: markdown.length, blockedAds, antiAdblockSuspected, truncated: mdTruncated, status,
    view, navigation, images, ...(cleaned !== undefined ? { html: cleaned } : {}),
  }
}

/**
 * Convenience HTML path: fetch a URL and extract ad-stripped Markdown. Warms the
 * uBlock engine first so cosmetic filtering is available. (Binary docs are handled
 * by the web_fetch tool via the sandbox + MarkItDown; this stays HTML-only.)
 */
export async function fetchAndExtract(
  rawUrl: string,
  opts: { blockAds?: boolean; signal?: AbortSignal } = {},
): Promise<WebFetchResult> {
  await adblockEngine() // ensure cosmetic filters are loaded for extractHtml
  const raw = await fetchRaw(rawUrl, { signal: opts.signal })
  if (!raw.ok) {
    return {
      ok: false, url: rawUrl, finalUrl: raw.finalUrl, title: null, siteName: null, byline: null,
      markdown: '', textLength: 0, blockedAds: false, antiAdblockSuspected: false, truncated: false,
      status: raw.status, error: raw.error,
    }
  }
  return extractHtml(raw.buffer.toString('utf8'), raw.finalUrl, { blockAds: opts.blockAds, status: raw.status })
}
