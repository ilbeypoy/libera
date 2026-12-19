/*
 * Libera Bridge — a person's pointer and keys, for a site's own search box (see site-steps.js).
 *
 * A page can tell keys and clicks a script made (`isTrusted` false) from the ones a person
 * makes. These are made the way the browser makes a person's: through the browser's input
 * channel (chrome.debugger, the "Input" domain only). Nothing else of that channel is used:
 * no script is run through it, the network is not watched, and it is attached to the one
 * tab a site's steps opened themselves, for the few seconds of pointing and typing, then let
 * go. Firefox has no such channel: there these are not available and a site's steps are not
 * taken (the page is read the way it always was).
 *
 * The pace comes from the same 44-minute recording of a person reading that reading-pace.js
 * uses: pointer speed around 1 750 px/s, curved paths with a little tremor, uneven keys.
 */

/* global chrome */
var LiberaInput = (function () {
  'use strict'

  const rand = (a, b) => a + Math.random() * (b - a)
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  function gauss() {
    let u = 0
    let v = 0
    while (u === 0) u = Math.random()
    while (v === 0) v = Math.random()
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
  }
  // (reading-pace.js: speed min 200, median 1 750, avg 2 508, max 5 000 px/s; tremor 2.5 px)
  const SPEED = { min: 200, median: 1750, avg: 2508, max: 5000 }
  const TREMOR = 2.5

  const available = () => typeof chrome !== 'undefined' && !!chrome.debugger && typeof chrome.debugger.attach === 'function'

  /** Hold the input channel of one tab for the length of `work`, and always let it go after. */
  async function withTab(tabId, work) {
    if (!available()) throw new Error('this browser has no input channel for an extension')
    await chrome.debugger.attach({ tabId }, '1.3')
    const send = (method, params) => {
      // Only the Input domain is ever sent — never Runtime, Page, Network or anything that runs code.
      if (!/^Input\./.test(method)) throw new Error('not an input command: ' + method)
      return chrome.debugger.sendCommand({ tabId }, method, params)
    }
    const pointer = { x: 0, y: 0, placed: false }
    try {
      return await work(makeHands(send, pointer))
    } finally {
      await chrome.debugger.detach({ tabId }).catch(() => {})
    }
  }

  function makeHands(send, pointer) {
    /** The pointer goes to (x, y) along a curve, at a person's speed, with a little tremor. */
    async function moveTo(x, y, view) {
      if (!pointer.placed) {
        // (it comes in from somewhere on the page, not from the corner)
        pointer.x = rand(view.w * 0.25, view.w * 0.75)
        pointer.y = rand(view.h * 0.45, view.h * 0.85)
        pointer.placed = true
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pointer.x, y: pointer.y })
        await sleep(rand(120, 400))
      }
      const from = { x: pointer.x, y: pointer.y }
      const dist = Math.hypot(x - from.x, y - from.y)
      const speed = Math.max(SPEED.min, Math.min(SPEED.max, SPEED.median + gauss() * (SPEED.avg - SPEED.min) * 0.4))
      const ms = Math.max(180, (dist / speed) * 1000)
      const steps = Math.max(8, Math.min(80, Math.round(ms / 16)))
      // one bend, to one side, somewhere along the way
      const bend = { x: (from.x + x) / 2 + gauss() * dist * 0.12, y: (from.y + y) / 2 + gauss() * dist * 0.12 }
      for (let i = 1; i <= steps; i++) {
        const t = i / steps
        const e = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2 // slow start, slow finish
        const px = (1 - e) * (1 - e) * from.x + 2 * (1 - e) * e * bend.x + e * e * x
        const py = (1 - e) * (1 - e) * from.y + 2 * (1 - e) * e * bend.y + e * e * y
        const near = i === steps
        pointer.x = near ? x : px + gauss() * TREMOR * (1 - t)
        pointer.y = near ? y : py + gauss() * TREMOR * (1 - t)
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pointer.x, y: pointer.y })
        await sleep(ms / steps + rand(-3, 3))
      }
    }

    /** Press and let go where the pointer is. */
    async function click() {
      await sleep(rand(90, 320))
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pointer.x, y: pointer.y, button: 'left', buttons: 1, clickCount: 1 })
      await sleep(rand(55, 140))
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pointer.x, y: pointer.y, button: 'left', buttons: 0, clickCount: 1 })
    }

    /** A key as a keyboard sends it: down (with the character it writes) and up. */
    async function key(ch) {
      const k = keyOf(ch)
      if (!k) {
        // (a character no key writes on its own — an emoji, another script: it is put in as text)
        await send('Input.insertText', { text: ch })
        return
      }
      await send('Input.dispatchKeyEvent', { type: 'keyDown', key: ch, code: k.code, text: ch, unmodifiedText: k.plain, windowsVirtualKeyCode: k.vk, modifiers: k.shift ? 8 : 0 })
      await sleep(rand(25, 90))
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch, code: k.code, windowsVirtualKeyCode: k.vk, modifiers: k.shift ? 8 : 0 })
    }

    /** Type `text` at a person's pace: uneven keys, a longer breath after a word, now and then a pause. */
    async function type(text) {
      for (const ch of Array.from(text)) {
        await key(ch)
        let gap = Math.max(45, 135 + gauss() * 55)
        if (ch === ' ') gap *= rand(1.3, 2.2)
        if (Math.random() < 0.04) gap += rand(250, 700)
        await sleep(gap)
      }
    }

    async function press(name) {
      const k = NAMED[name]
      await sleep(rand(250, 700))
      await send('Input.dispatchKeyEvent', { type: k.text ? 'keyDown' : 'rawKeyDown', key: k.key, code: k.code, text: k.text, windowsVirtualKeyCode: k.vk })
      await sleep(rand(40, 110))
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: k.key, code: k.code, windowsVirtualKeyCode: k.vk })
    }

    /** A look over the page: the pointer drifts to one, two or three places in it, with a pause at each. */
    async function glance(view) {
      const n = 1 + Math.floor(Math.random() * 3)
      for (let i = 0; i < n; i++) {
        await moveTo(rand(view.w * 0.1, view.w * 0.7), rand(view.h * 0.2, view.h * 0.85), view)
        await sleep(rand(400, 1600))
      }
    }

    return { moveTo, click, type, press, glance }
  }

  const NAMED = {
    Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  }

  /** Which key writes `ch` (enough for what a person types into a search box). */
  function keyOf(ch) {
    if (/^[a-z]$/.test(ch)) return { code: 'Key' + ch.toUpperCase(), vk: ch.toUpperCase().charCodeAt(0), plain: ch, shift: false }
    if (/^[A-Z]$/.test(ch)) return { code: 'Key' + ch, vk: ch.charCodeAt(0), plain: ch.toLowerCase(), shift: true }
    if (/^[0-9]$/.test(ch)) return { code: 'Digit' + ch, vk: ch.charCodeAt(0), plain: ch, shift: false }
    if (ch === ' ') return { code: 'Space', vk: 32, plain: ' ', shift: false }
    // Turkish letters are keys of their own on a Turkish keyboard (no code is sent: the layout is the person's).
    const tr = { ç: 0, ğ: 0, ı: 0, ö: 0, ş: 0, ü: 0, Ç: 1, Ğ: 1, İ: 1, Ö: 1, Ş: 1, Ü: 1 }
    if (ch in tr) return { code: '', vk: 0, plain: tr[ch] ? ch.toLocaleLowerCase('tr') : ch, shift: !!tr[ch] }
    const punct = { '.': [190, 'Period'], ',': [188, 'Comma'], '-': [189, 'Minus'], "'": [222, 'Quote'], '/': [191, 'Slash'], ':': [186, 'Semicolon'], '?': [191, 'Slash'], '&': [55, 'Digit7'], '$': [52, 'Digit4'], '%': [53, 'Digit5'], '"': [222, 'Quote'], '(': [57, 'Digit9'], ')': [48, 'Digit0'], '+': [187, 'Equal'] }
    if (ch in punct) return { code: punct[ch][1], vk: punct[ch][0], plain: ch, shift: /[?:&$%"()+]/.test(ch) }
    return null
  }

  return { available, withTab, keyOf }
})()
