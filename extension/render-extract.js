// Runs as a document_idle content script in the render tab. Waits for content, reads the
// page at a person's pace (the waits and scrolls below), then posts the fully-rendered DOM
// back to the background worker (which correlates it to the pending render job by
// sender.tab.id). NO 30s full-load gate — document_idle fires right after the DOM is
// interactive, so this does not wait for trackers/ads to finish loading.
(async function () {
  'use strict'

  const rand = (a, b) => a + Math.random() * (b - a)
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const hasContent = () => ((document.body && document.body.innerText) || '').trim().length > 400

  function waitForContent(timeoutMs) {
    return new Promise((resolve) => {
      if (hasContent()) return resolve()
      let elapsed = 0
      const interval = 800
      const timer = setInterval(() => {
        elapsed += interval
        if (hasContent() || elapsed >= timeoutMs) {
          clearInterval(timer)
          resolve()
        }
      }, interval)
    })
  }

  // A reader's rhythm: a few uneven scrolls with a pause after each, now and then back to the top.
  async function simulateReading() {
    const scrolls = Math.floor(rand(3, 7))
    for (let i = 0; i < scrolls; i++) {
      const r = Math.random()
      if (r < 0.5) window.scrollBy({ top: rand(200, 500), behavior: 'smooth' })
      else if (r < 0.8) window.scrollBy({ top: rand(400, 800), behavior: 'smooth' })
      else window.scrollBy({ top: -rand(50, 200), behavior: 'smooth' })
      await sleep(rand(800, 3500))
    }
    if (Math.random() < 0.3) {
      window.scrollTo({ top: 0, behavior: 'smooth' })
      await sleep(rand(300, 800))
    }
  }

  try {
    await sleep(rand(1000, 3000)) // page just opened — wait a moment, as a reader does
    await waitForContent(12000) // resolves EARLY when content appears (not the full timeout)
    await simulateReading()
    // What leaves the browser is the copy page-clean.js makes: the page without its scripts'
    // data, hidden fields, tokens in addresses and invisible text. Without it, nothing leaves.
    if (typeof window.__liberaPageHtml !== 'function') throw new Error('the page could not be cleaned before sending')
    chrome.runtime.sendMessage({
      type: 'RENDER_RESULT',
      html: window.__liberaPageHtml(),
      finalUrl: window.__liberaPageUrl(),
      title: document.title,
      status: 200,
    })
  } catch (e) {
    chrome.runtime.sendMessage({ type: 'RENDER_RESULT', error: String((e && e.message) || e) })
  }
})()
