/* The popup of Libera Bridge. It talks to the background worker only. */
const $ = (id) => document.getElementById(id)
const ask = (msg) => new Promise((resolve) => chrome.runtime.sendMessage(msg, (r) => resolve(chrome.runtime.lastError ? null : r)))

function ago(t) {
  const s = Math.max(0, Math.round((Date.now() - t) / 1000))
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  return `${Math.floor(s / 3600)} h ago`
}
const hostOf = (url) => {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

/** Is the form on show because the user asked to change the pairing? */
let changing = false
let last = null // the latest status (the site switch reads it at once, while the click still counts)

function render(st) {
  const paired = st.configured && !changing
  $('setup').classList.toggle('hidden', paired)
  $('paired').classList.toggle('hidden', !paired)
  $('cancel').classList.toggle('hidden', !st.configured)

  const dot = $('dot')
  const state = $('state')
  dot.className = 'dot'
  if (!st.configured) state.textContent = 'Not set up'
  else if (st.paused) (dot.classList.add('wait'), (state.textContent = 'Paused'))
  else if (st.connected) (dot.classList.add('on'), (state.textContent = 'Connected'))
  else (dot.classList.add('down'), (state.textContent = 'Not connected'))

  if (st.serverUrl && !$('server').value && document.activeElement !== $('server')) $('server').value = st.serverUrl
  $('where').textContent = st.serverUrl ? hostOf(st.serverUrl) : '—'
  $('whereSub').textContent = st.connected ? 'Your Libera · linked' : st.paused ? 'Your Libera · paused here' : 'Your Libera · cannot be reached right now: it is tried again by itself'
  $('pause').setAttribute('aria-checked', String(!st.paused))
  $('pauseSub').textContent = st.paused ? 'Off: nothing is read through this browser' : 'On: your agents can read pages through this browser'
  $('renderActive').setAttribute('aria-checked', String(st.renderActive === true))
  last = st
  // (a browser without an input channel for extensions — Firefox — cannot type into a site's box: the row says so)
  const sites = (st.sites || []).join(', ') || 'none'
  $('siteSteps').setAttribute('aria-checked', String(st.siteSteps === true && st.siteStepsPossible === true && st.siteStepsAllowed !== false))
  $('siteSteps').disabled = st.siteStepsPossible !== true
  $('siteSub').textContent =
    st.siteStepsPossible !== true
      ? 'Not in this browser: a search address is opened in a tab as it is'
      : st.siteSteps && st.siteStepsAllowed === false
        ? 'Off: the browser’s permission for it was taken back — switch it on again to allow it'
        : st.siteSteps
          ? `On: ${sites} is searched by typing into its own box, one search at a time. Chrome shows a “started debugging” bar for those seconds`
          : `Off: a search address of ${sites} is opened in a tab as it is`
  $('count').textContent = st.totalToday ? `${st.totalToday} today` : ''
  $('version').textContent = st.version ? `v${st.version}` : ''

  // (built node by node: nothing that came from a page is ever put in as markup)
  const box = $('recent')
  box.replaceChildren()
  if (!st.recent || !st.recent.length) {
    const none = document.createElement('div')
    none.className = 'empty'
    none.textContent = 'Nothing yet.'
    box.append(none)
  } else {
    for (const r of st.recent) {
      const item = document.createElement('div')
      item.className = 'item'
      const host = document.createElement('span')
      host.className = 'host'
      host.textContent = r.host || '—'
      const how = document.createElement('span')
      how.className = r.ok ? 'how' : 'how bad'
      how.textContent = `${r.ok ? 'read' : r.status ? `refused (${r.status})` : 'failed'} · ${ago(r.t)}`
      item.append(host, how)
      box.append(item)
    }
  }
}

const refresh = () => ask({ type: 'status' }).then((st) => st && render(st))

$('save').onclick = async () => {
  const hint = $('hint')
  let url = $('server').value.trim().replace(/\/+$/, '')
  const token = $('token').value.trim()
  if (url && !/^https?:\/\//i.test(url)) url = `https://${url}`
  let good = false
  try {
    good = /^https?:$/.test(new URL(url).protocol)
  } catch {
    good = false
  }
  if (!good) {
    hint.textContent = 'Enter the address you open Libera at, for example https://libera.example.com'
    hint.className = 'problem'
    return
  }
  if (!token) {
    hint.textContent = 'Enter the pairing code from Libera: Apps → Chrome → Pair a browser.'
    hint.className = 'problem'
    return
  }
  hint.className = ''
  hint.textContent = 'Connecting…'
  await ask({ type: 'save', serverUrl: url, token })
  $('token').value = ''
  changing = false
  // The socket needs a moment: say plainly whether it got through.
  for (let i = 0; i < 12; i++) {
    await new Promise((r) => setTimeout(r, 500))
    const st = await ask({ type: 'status' })
    if (st?.connected) return render(st)
  }
  changing = true
  const st = await ask({ type: 'status' })
  if (st) render(st)
  hint.textContent = 'It did not connect. Check the address and the code (a code is for one browser, and can be taken back in Libera).'
  hint.className = 'problem'
}
$('cancel').onclick = () => {
  changing = false
  refresh()
}
$('change').onclick = () => {
  changing = true
  refresh()
}
$('pause').onclick = async () => {
  const st = await ask({ type: 'status' })
  await ask({ type: 'pause', paused: !st?.paused })
  setTimeout(refresh, 200)
}
$('renderActive').onclick = async () => {
  const st = await ask({ type: 'status' })
  await ask({ type: 'renderMode', active: !(st?.renderActive === true) })
  refresh()
}
// Turning it on asks Chrome for the permission to use the input channel — here, while the user's click still counts.
$('siteSteps').onclick = async () => {
  const on = !(last?.siteSteps === true)
  if (on) {
    let granted = false
    try {
      granted = await chrome.permissions.request({ permissions: ['debugger'] })
    } catch {}
    if (!granted) return refresh()
  } else {
    try {
      await chrome.permissions.remove({ permissions: ['debugger'] })
    } catch {}
  }
  await ask({ type: 'siteSteps', on })
  refresh()
}
$('clear').onclick = async () => {
  await ask({ type: 'clear' })
  changing = false
  setTimeout(refresh, 200)
}

refresh()
setInterval(refresh, 2000)
