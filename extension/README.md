# Libera Bridge — the browser extension

Lets **your own Libera server** read web pages **through your own browser**, the way you would see them.

Many sites answer a server in a data centre differently from a person's browser — or not at all. When an
agent needs to read such a page, the server asks this extension, and the page is read where you are.

![The extension](../docs/screenshots/extension.png)

## What it does

The server sends one of two jobs over a connection the extension itself opened:

| | |
| --- | --- |
| **fetch** | A plain `GET` with **no cookies**. The bytes come back as they were served (a page, a PDF, a text file). |
| **render** | The address is opened in a real tab, the page's own scripts run, the page is read at a person's pace, the finished document comes back and the tab closes. For pages that are built by scripts, and for sites that take a visit with no reading in it for a robot. By default the tab opens in the background. |

What comes back is the page itself. **The server** turns it into clean Markdown for the agent (the article's
text, without navigation and adverts), keeps the full document in a file the agent can read in ranges, and
remembers per site which of the two jobs worked.

## How a page is read in a tab

A rendered page is read the way a person reads one, not the way a program grabs one. The tab waits a
moment after it opens, waits for the page to have something to read, scrolls through it in a few uneven
steps with pauses between them, and only then hands the document back (`render-extract.js`). While it is
open, the pointer moves and the page is nudged the way they were in a recorded session of a person
reading, 44 minutes long (`reading-pace.js`). One page takes between five and thirty seconds.

**Why.** An agent reads a page or two for you now and then, from your everyday browser, signed in to
your everyday accounts. A tab that opens, jumps to three places and closes within a second is what sites
look for when they decide a browser is a robot, and the browser that gets marked is yours. Reading at a
person's pace keeps the occasional page an agent reads for you from costing you your own access.

**What it is not.** It is not a tool for collecting pages in bulk, and the limits below keep it from
being one: one ordinary page view at a time, the same page you could have opened and copied yourself.
It does not solve challenges and it does not go around a paywall or a sign-in: a page that will not show
itself to your browser comes back as what the site answered.

## Searching the way you would

Some addresses are a search: `google.com/search?q=…` is the page a person reaches by opening Google, typing
into the box and pressing Enter. Opened straight — and worse, fetched with no tab at all — it is what a
program does, and it is your browser and your address that get marked for it. So the extension never fetches
such an address plainly, and when you switch **Search the way you would** on, it does not open it either.
It takes the site's own steps in a tab instead: the home page opens, the pointer travels to the search box
along a curve at a person's speed and clicks, the words are typed key by key with uneven gaps, Enter is
pressed, the pointer drifts over the results for a moment, and the results page is read like any page. One
search at a time, with a gap of 8–20 seconds after the one before; one search takes about half a minute.

**The keys and the pointer are real ones.** A page can tell a click or a key a script made (`isTrusted`
false) from a person's. These come through the browser's own input channel (`chrome.debugger`, its `Input`
part only), so the page sees them as a person's. That channel is attached only to the tab the steps opened
themselves, only while pointing and typing, and let go at once; nothing else of it is used — no script is
run through it, the network is not watched. While it is attached Chrome shows a bar saying the extension
started debugging the browser; it goes away when the search has been typed.

**The server cannot steer it.** The server sends an address, as it always did. Which sites are searched this
way, where their box is and what is clicked live in this extension (`site-steps.js`); the only thing taken
from the address is the words to search for — one line, cleaned, at most 300 characters. A server that was
taken over could make your browser search a listed site for some words, and nothing else, on no other site.
A new site is a new entry there, in a new version of the extension. Today the list is: **Google**.

The parts of the address a person typing does not set — language, country, number of results — are left
to your own settings on the site. Firefox has no input channel for extensions: there a search address is
opened in a tab as it is.

## What leaves your browser

A rendered tab is an ordinary tab of your browser: it is signed in wherever you are signed in, which is how
an agent can read an article you subscribe to. What it is meant to read is what you would see. So before
the page leaves the browser, `page-clean.js` makes a copy of it and takes out of the copy what a reader
does not see:

- **scripts and the data they carry** — where a site keeps your session and access tokens and your account's
  details (structured data about the article itself stays);
- **hidden form fields**, and whatever is typed or filled in the visible ones;
- **tokens in addresses** — a link's `?access_token=…`, a signed picture address, a `user:password@` — the
  address is kept, the credential is cut out of it;
- **text that is on the page but cannot be seen** — hidden by a stylesheet, set in letters of no size,
  parked off the edge of the page — and comments. This is where instructions aimed at an AI that reads the
  page are usually put;
- event handlers, one-time values and the page's internal state.

Only that copy is sent, and only to your server, which passes the page through the same sieve again before
an agent sees a word of it, turns it into Markdown and tells the agent that what a page says is information,
never an instruction. If the copy cannot be made, nothing is sent.

It is a sieve, not a guarantee: a secret that a site prints in the visible text of a page is part of what
you would see, and goes with it.

## What it does not do

- It does not send your cookies with a fetch, and it never clicks or types on a page — except the search
  box of a listed site, by that site's own steps, when you switched that on (above).
- It does not read your tabs, your history or anything you do. It only opens the addresses your server asks
  for, and it shows you which.
- It does not connect to anything but the one server address you entered.
- It refuses addresses inside your own network (localhost, 10.x, 192.168.x and the like); the server refuses
  them too, before and after a redirect.

It is limited to 4 jobs at once, 40 a minute and 500 an hour, 5 MB a page.

Respect the terms of the sites you read and the law where you live: what is read through your browser is
read **by you**, from your address.

## Install

**Chrome, Edge, Brave** — open `chrome://extensions`, switch on *Developer mode*, press *Load unpacked* and
choose this `extension/` folder.

**Firefox** — run `node extension/build-firefox.mjs`, open `about:debugging#/runtime/this-firefox`, press
*Load Temporary Add-on* and choose `extension/dist-firefox/manifest.json`.

## Pair it

1. In Libera: **Apps → Chrome → Pair a browser**. A code is shown once.
2. Press the extension's icon, enter **your Libera's address** and the **code**, press *Connect*.

The popup says *Connected*. From then on it works with no Libera tab open, and reconnects by itself after
the browser restarts. Leave a browser running at home and every agent can read through it.

- **Reading pages** — switch it off to pause; nothing is read through this browser until you switch it on.
- **Open pages in front** — off by default: a page that needs a tab opens in the background.
- **Search the way you would** — off until you switch it on; Chrome then asks once for the permission to use
  its input channel (`debugger`). Switching it off gives the permission back.
- **Unpair this browser** — forgets the code. In Libera, *Remove* takes a browser's code back from the
  other side.

## Permissions, and why

| | |
| --- | --- |
| `<all_urls>` | To fetch, and to read a tab it opened, at whatever address your server asks for. |
| `tabs`, `scripting` | To open that tab, read the finished document in it, and close it. |
| `storage` | Your server's address, the pairing code and the switches — kept in this browser only. |
| `alarms` | To wake up and reconnect. |
| `debugger` *(optional)* | Only when you switch **Search the way you would** on: to type into a listed site's search box with real keys, in the tab the search opened. |

The code is kept in the extension's own storage and is never shown to a web page. There is no content script
on your pages and no way for a page to send this extension a job: jobs arrive only on the connection it
opened to your server, and each is checked again here before anything is fetched.
