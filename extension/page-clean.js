// page-clean.js — decides what leaves this browser. Runs in the render tab just before
// render-extract.js and gives it one function, window.__liberaPageHtml().
//
// A rendered tab is an ordinary tab of this browser: it is signed in wherever its owner is
// signed in. The page a reader sees is what an agent is meant to read. What a reader does
// NOT see must not travel: the data a site keeps in its scripts (session and access tokens,
// account details), hidden form fields, tokens carried in addresses, and text that is on the
// page but invisible (a common way to slip instructions to an AI that reads the page).
//
// So the document handed back is a COPY of the page with those taken out. The page itself is
// not touched.
(function () {
  'use strict'

  // Query parameters that carry a credential, by name.
  const SECRET_NAME =
    /^(access[_-]?token|id[_-]?token|refresh[_-]?token|auth[_-]?token|token|auth|authorization|api[_-]?key|apikey|secret|client[_-]?secret|password|passwd|pwd|signature|sig|session([_-]?id)?|sid|phpsessid|jsessionid|jwt|csrf([_-]?token)?|xsrf([_-]?token)?|otp|ticket|credential|private[_-]?token|hmac|x-amz-(signature|credential|security-token)|x-goog-(signature|credential))$/i
  // …and by the look of their value: a signed token (three dot-joined base64 parts), a long
  // run of hex, or a long random-looking string. Words are not random: a value with a long run
  // of small letters in it (a title, a search) is left alone.
  const JWT = /^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*$/
  const HEX = /^[a-f0-9]{32,}$/i
  const looksOpaque = (v) =>
    v.length >= 40 && /^[A-Za-z0-9_+/=.~-]+$/.test(v) && /[A-Z]/.test(v) && /[a-z]/.test(v) && /\d/.test(v) && !/[a-z]{8,}/.test(v)
  // Attributes that hold an address.
  const URL_ATTRS = ['href', 'src', 'srcset', 'poster', 'action', 'data-src', 'data-srcset', 'data-original', 'data-lazy-src']
  // data-* that are kept: where a picture really is, when a page loads it late.
  const KEEP_DATA = new Set(['data-src', 'data-srcset', 'data-original', 'data-lazy-src'])
  const MAX_STYLED = 25000 // beyond this many elements the visibility pass is skipped (the rest still applies)

  /** An address without the parts that carry a credential. */
  function cleanUrl(raw) {
    if (!raw || /^(data|blob|javascript|about|mailto|tel):/i.test(raw.trim())) return /^javascript:/i.test(raw.trim()) ? '' : raw
    let u
    try {
      u = new URL(raw, location.href)
    } catch (_) {
      return raw
    }
    if (u.username || u.password) {
      u.username = ''
      u.password = ''
    }
    const strip = (params) => {
      let changed = false
      for (const [name, value] of Array.from(params.entries())) {
        if (SECRET_NAME.test(name) || JWT.test(value) || HEX.test(value) || looksOpaque(value)) {
          params.delete(name)
          changed = true
        }
      }
      return changed
    }
    strip(u.searchParams)
    // a fragment in the shape of a query (#access_token=…&…)
    if (u.hash.includes('=')) {
      const frag = new URLSearchParams(u.hash.slice(1))
      if (strip(frag)) u.hash = frag.toString()
    }
    return u.href
  }

  function cleanSrcset(value) {
    return value
      .split(',')
      .map((part) => {
        const bits = part.trim().split(/\s+/)
        if (!bits[0]) return ''
        bits[0] = cleanUrl(bits[0])
        return bits.join(' ')
      })
      .filter(Boolean)
      .join(', ')
  }

  /** Is this element (of the live page) something a reader cannot see? */
  function unseen(el) {
    if (el.hidden) return true
    const cs = getComputedStyle(el)
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return true
    if (parseFloat(cs.fontSize) < 2) return true
    if (cs.position === 'absolute' || cs.position === 'fixed') {
      const r = el.getBoundingClientRect()
      // parked off the page, or clipped down to a dot (the usual ways to keep text out of sight)
      if (r.right < -200 || r.bottom < -200) return true
      if (r.width <= 2 && r.height <= 2 && cs.overflow !== 'visible') return true
    }
    return false
  }

  /** The clone's elements whose live twin cannot be seen. The two trees are walked side by side. */
  function unseenInClone(live, clone, out, budget) {
    const a = live.children
    const b = clone.children
    for (let i = 0; i < a.length && i < b.length; i++) {
      if (budget.left-- <= 0) return
      const tag = a[i].tagName
      if (tag === 'HEAD' || tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEMPLATE') continue
      if (tag !== 'BODY' && tag !== 'HTML' && unseen(a[i])) out.push(b[i])
      else unseenInClone(a[i], b[i], out, budget)
    }
  }

  window.__liberaPageHtml = function () {
    const root = document.documentElement
    const copy = root.cloneNode(true)

    // 1. what cannot be seen
    const gone = []
    try {
      unseenInClone(root, copy, gone, { left: MAX_STYLED })
    } catch (_) {}
    for (const el of gone) el.remove()

    // 2. scripts and what they carry (structured data about the article stays: it holds no session)
    for (const el of copy.querySelectorAll('script')) {
      if ((el.getAttribute('type') || '').toLowerCase() !== 'application/ld+json') el.remove()
    }
    for (const el of copy.querySelectorAll('template, noscript, object, embed, link[rel="preload"], link[rel="prefetch"], link[rel="modulepreload"]')) el.remove()
    // (weight that nobody reads: the stylesheets, and pictures written into the page itself)
    for (const el of copy.querySelectorAll('style')) el.remove()
    for (const el of copy.querySelectorAll('img[src^="data:"], source[srcset^="data:"]')) {
      el.removeAttribute('src')
      el.removeAttribute('srcset')
    }

    // 3. form fields: the hidden ones go, the rest lose what is typed or prefilled in them
    for (const el of copy.querySelectorAll('input[type="hidden"], input[type="password"]')) el.remove()
    for (const el of copy.querySelectorAll('input, textarea')) {
      el.removeAttribute('value')
      if (el.tagName === 'TEXTAREA') el.textContent = ''
    }

    // 4. tokens kept in the page's head
    for (const el of copy.querySelectorAll('meta')) {
      const name = (el.getAttribute('name') || el.getAttribute('property') || el.getAttribute('http-equiv') || '').toLowerCase()
      if (/csrf|xsrf|token|nonce|session|secret|api-?key|authorization|user-?id|account/.test(name)) el.remove()
    }

    // 5. comments (never shown to a reader)
    const walker = document.createTreeWalker(copy, NodeFilter.SHOW_COMMENT)
    const comments = []
    while (walker.nextNode()) comments.push(walker.currentNode)
    for (const c of comments) c.remove()

    // 6. attributes: handlers, one-time values, page state, and addresses with a credential in them
    for (const el of copy.querySelectorAll('*')) {
      for (const attr of Array.from(el.attributes)) {
        const n = attr.name.toLowerCase()
        if (n.startsWith('on') || n === 'nonce' || n === 'integrity' || n === 'crossorigin') el.removeAttribute(attr.name)
        else if (n.startsWith('data-') && !KEEP_DATA.has(n)) el.removeAttribute(attr.name)
        else if (n === 'srcset' || n === 'data-srcset') el.setAttribute(attr.name, cleanSrcset(attr.value))
        else if (URL_ATTRS.includes(n)) {
          const cleaned = cleanUrl(attr.value)
          if (cleaned) el.setAttribute(attr.name, cleaned)
          else el.removeAttribute(attr.name)
        }
      }
    }
    return '<!DOCTYPE html>\n' + copy.outerHTML
  }

  /** The address the page ended on, without a credential in it. */
  window.__liberaPageUrl = function () {
    return cleanUrl(location.href)
  }
})()
