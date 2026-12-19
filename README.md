# Libera

> [!CAUTION]
> **Read this before you use it.** Libera is an **unfinished, experimental personal hobby project**,
> published for **educational, research and personal use**. It is **not a bank, a broker, an investment
> adviser or a financial service**, and **nothing it or its agents say is investment advice**.
>
> - It can place **real orders in a real brokerage account**. It has bugs, and it comes with **no warranty**.
> - **All risk is yours** — every order, every gain and every loss. Its authors accept **no liability**.
> - **Nobody may be paid** for being copied, for copying, or for trade ideas.
> - The sites it reads through your browser and the AI account you connect have **terms of their own**: a
>   site or a provider can block or close your account.
> - On **somebody else's installation**, your broker connection and your data are in their hands.
> - **It may have security holes.** It has not been audited. Test it first in a closed, isolated
>   environment, and make your own changes before you trust it with real accounts. Securing an installation
>   is entirely your job: its authors accept **no responsibility for its security**.
>
> Read the [disclaimer](DISCLAIMER.md) and the [notice](NOTICE) before you connect anything. If you do not
> accept them, do not use it.
>
> **Türkçe:** Libera bir banka değildir ve yatırım tavsiyesi vermez; kişisel bir hobi projesidir. Tüm
> kararlar, kazançlar ve zararlar kullanıcıya aittir. Güvenlik açıkları içerebilir: gerçek hesaplar
> bağlanmadan önce kapalı ve güvenli bir ortamda test edilmeli, gerekirse kendi geliştirmelerinizi
> yapmalısınız; güvenlikten doğan hiçbir sorumluluk kabul edilmez. Ayrıntı: [Türkçe not](DISCLAIMER.md#türkçe).

Self-hosted AI agents for your own investing: research, a live view of your brokerage accounts, an order
ticket, plans that run by themselves, and private copy trading between people who each keep their own
account. You install it on your own machine, connect your own accounts, and every decision stays yours.

![An agent answering a question about the portfolio](docs/screenshots/agent-answer.png)

*Libera* is the Latin and Italian word for "free".

---

## Contents

- [What it does](#what-it-does)
  - [Agents](#agents) · [What an agent can use](#what-an-agent-can-use) · [Portfolio](#portfolio) ·
    [A stock's page](#a-stocks-page) · [The order ticket](#the-order-ticket) · [Workers](#workers) ·
    [Copy trading](#copy-trading) · [Apps and settings](#apps-and-settings) ·
    [The browser extension](#the-browser-extension) · [More than one person](#more-than-one-person)
- [How it stays in your hands](#how-it-stays-in-your-hands)
- [Security](#security)
- [Install](#install)
- [Configuration](#configuration)
- [How it is built](#how-it-is-built)
- [Tests](#tests)
- [Limits and known gaps](#limits-and-known-gaps)
- [Disclaimer and licence](#disclaimer-and-licence)

---

## What it does

### Agents

Your work is done by named agents. One is there from the start; you make others for the jobs you have — a
researcher, someone who watches earnings, someone who keeps the books — each with its own name, label,
description, language, memory and conversations.

![The agents page](docs/screenshots/agents-home.png)

- **Conversations.** Each agent keeps its own. A long conversation is loaded in pieces and summarised when it
  nears the model's limit, so it does not slow down or lose its thread.
- **What was looked up stays with the answer.** Each answer keeps what its agent looked up for it — quotes,
  pages, the output of its code — with the time each item was fetched. A follow-up question builds on it, and
  only what has gone stale is fetched again.
- **A team.** An agent can write to another agent and get its answer back — *"ask the researcher what moved
  NVDA"*. The talk between them is a conversation you can open and read. Data is handed over **as files**,
  not pasted text: files travel into the other agent's sandbox and what it writes comes back.
- **Folders and group chats.** Agents can be put in folders. A group chat puts several agents in one
  conversation.
- **Temporary chats.** A conversation that keeps nothing: no memory is written, nothing leaves it, and it is
  deleted after a day.
- **Memory.** What you tell an agent to remember is kept — shared facts for all agents, and each agent's own.
  You can read, edit and switch off every entry. Trades and positions are never written to memory; they are
  read live. A view on a stock — *"we hold this one for the long run"* — is kept as a note on that stock: it
  travels with your portfolio and ends by itself when the position is closed, when its date passes, or when a
  newer view replaces it.
- **Routines.** An agent can do a job on a schedule — every morning, every Friday, once on a date — and tells
  you the result. A routine belongs to the agent that runs it; one agent can ask another to set one up, and a
  routine whose job is over ends itself.
- **Skills and connectors.** A skill is a set of instructions an agent loads when it needs them. A connector
  is any MCP server you add by its address; its tools become your agents' tools.
- **An agent can set up the team.** Tell your main agent to create an agent, or to change another's name,
  label or job, and it does.
- **Voice.** Speak instead of typing.

### What an agent can use

| | |
| --- | --- |
| **Market data** | Quotes, candles, fundamentals, news, the earnings and macro calendar (EODHD — optional; without it, prices and candles come from your broker). |
| **The web and X** | Live web search and X search; reading a page in full, with ads stripped — through your own browser when a site blocks robots. |
| **A code sandbox** | An isolated Linux container per conversation: Python with pandas, a shell, compilers, LaTeX, LibreOffice. Data is fetched into files and worked on with code, so large tables never have to pass through the model. No network except a short allow-list. |
| **Its own folder** | Every agent has a folder that stays (`/mnt/agent`) and can read the files of its earlier conversations. |
| **Documents** | Reads whatever you hand it — Word, Excel, PowerPoint, PDF, scans and photographs (text in images is read in twelve script groups, on the machine, with nothing sent anywhere), e-books, archives. Writes reports as PDF in one house look, Word documents with tracked changes and comments, workbooks with live formulas that it calculates and checks, presentations built from an outline and measured for overflow; fills in PDF forms, also scanned ones. What it builds is handed to you as a download. |
| **Charts and arithmetic** | Draws charts in the answer; computes with an exact calculator instead of guessing. |
| **Your accounts** | Reads your positions, orders and buying power live. It can **draft** an order or a plan — it cannot send one (see [below](#how-it-stays-in-your-hands)) — and drafts one only when you asked for it, in your own words. Its trading tools are at hand when you ask, or when you switch **Trading** on for the conversation (the composer's **+**). |

Every real question is thought through at the model's deep reasoning setting. A greeting, or a small piece of
housekeeping — setting an alarm, keeping a note, showing a list — is recognised as the turn starts and
answered at once at a light one.

### Portfolio

One live view of every brokerage account you connected: value, today's change, what is held where, open
orders, activity. Accounts sit side by side; press one to narrow the page to it. Shares that belong to a
copy or to a worker are told apart from your own.

![The portfolio](docs/screenshots/portfolio.png)

### A stock's page

Candles from one minute to one month, volume, RSI, moving averages, your own lines on the chart (where you
bought, your stops and targets, orders resting at the broker), an indicator summary, the company — and the
order ticket beside it.

![A stock's page with an order being reviewed](docs/screenshots/ticket-review.png)

### The order ticket

Which account, which stock, buy or sell, nine order types (market, limit, stop, stop limit, trailing stop,
trailing stop limit, market/limit if touched, market on close), four ways to size it (shares, dollars, a
share of your cash, the dollars you are willing to risk), how long it lasts, extended hours, targets and
stops, rules, notes.

**The ticket only drafts.** What you filled in is compiled by the server into a card that shows the exact
orders, the value, the most it can lose, the commission and every check that stands in the way. Nothing is
sent until you press **Approve** on that card — and what is sent is exactly what the card showed.

![The ticket](docs/screenshots/ticket.png)

### Workers

A worker is a plan that runs by itself after you approved it: it buys, places the stops and targets, and
minds them.

![A plan drawn for approval](docs/screenshots/worker-plan.png)

- **Ladders.** Several targets, each for a part of the shares; several stops; a stop that follows the price.
- **Rules.** *When* a target fills / the price reaches a level / so many sessions passed / before the next
  earnings / at a time — *then* move the stops to break-even, trail them, sell a part, close, cancel what was
  not bought, or tell you.
- **Protection first.** A stop moves to break-even (fees included) once the price has covered most of the way
  to a target, so that a trade that nearly got there does not turn into a loss.
- **Buy zones.** A worker can wait for a price range, and gives up — with the reason — when the price leaves
  through the level that made the idea wrong.
- **Shares you already hold** can be handed to a worker to manage.
- **Groups, watchers, scans, a journal.** Workers can be tied together (the first to buy cancels the others,
  or one starts when another is done); a watcher wakes an
  agent when a condition is met; a scan looks through the market on a schedule; the journal keeps what each
  trade was and how it ended.

![The workers page](docs/screenshots/workers.png)

A worker is created only on your explicit command and starts only after you approved its plan. Every running
worker can be changed, paused or stopped.

### Copy trading

One person's own account can mirror the trades of another person **who invited them** — with the follower's
own money, in the follower's own brokerage account, by limits the follower sets. It is free, private and
between people who know each other; **nobody may be paid for being copied** (see the [disclaimer](DISCLAIMER.md)).

![A copy's own page](docs/screenshots/copy-page.png)

**How it works**

- The one to be copied invites the other. The one who copies starts it, with an amount (at least $100) set
  aside for it. That money is a sub-account of its own inside their brokerage account: its own cash, its own
  shares, its own averages — never mixed with what they hold themselves of the same stock.
- A **buy** takes the same share of the copy's money as it took of the copied person's account. A **sale**
  sells the same fraction of what the copy holds of that stock — never more than it holds, and nothing it
  does not hold. Trades made before the copy started are not copied.
- **Limits are the follower's own** and each can be switched off: never chase a price (a buy is skipped when
  the follower's price is more than 0.5% above what the other paid), a cap on a single stock, a loss at which
  the copy stops by itself.
- The follower can **sell a stock out of the copy** from the ticket ("Order to: Copy · name") without touching
  their own shares; that stock is then left alone until the copied person is out of it too.
- It starts in **rehearsal**: every copied trade is worked out and written down, and nothing is sent, until
  whoever runs the server switches it live.

**Two servers**

Two people who each run their own Libera can link the two. Nobody gives their broker to anyone else's
server.

![Linking to a person on another server](docs/screenshots/copy-link-enter.png)

- The copied person makes a **one-time code** on their server and gives it to the other by any means. It
  holds the server's address, a token and the fingerprint of a key — nothing about an account.
- The other enters it on **their own** server, which dials out. Only the copied side needs an address others
  can reach (a domain with a certificate); the copying side can sit on a home computer.
- One signal per order crosses: the stock, the direction, the time, the price and the *share* of the account
  it took (or the fraction sold). Never a balance, an account number or another holding. Nothing about the
  follower's money goes back.
- Every signal is encrypted for that one peer (X25519, HKDF, AES-256-GCM) and signed (Ed25519), on top of
  TLS; every request of the copying server is signed with its own key.
- The delay is shown: the link's round trip, and for every trade how long after the fill it was known.

**What happens when…**

| | |
| --- | --- |
| …the other server cannot be reached | The copying server keeps dialling. After two minutes the follower is told that nothing reaches the copy — sales included. The copy keeps what it holds; its own stop still works. |
| …it comes back | Signals are numbered and kept for two weeks: what was missed arrives. Sales are applied at the prices there are; buys that are too old by then are skipped. The follower is told. |
| …a sale never became a signal (the copied person's server was off, or they sold elsewhere) | Their server tells the link which of the copied stocks they no longer hold; the copy sells those to match. An account that is not connected is never read as "holds nothing". |
| …the copied person takes the link back | Their new buys stop reaching the follower; their sales still do, so that nobody is left holding what was sold. |
| …they remove it | The follower is told that the copy is on its own from then on. |
| …the follower's server was off | When it is back it asks for everything since the last signal it applied. |

![The copied person's side](docs/screenshots/copy-trading-leader.png)

### Apps and settings

![Apps](docs/screenshots/apps.png)

- **Grok** — the AI account. Sign in with a Grok plan (SuperGrok or X Premium+), **or** add an xAI API key of
  your own and pay by use. With both, the plan is used first.
- **The model** is not written into a file: the server asks xAI which models the account offers and reads
  each one's context window, reasoning efforts and prices from xAI's own pages. The newest is the default;
  Settings offers "Always the newest" or one of the list; a model that is withdrawn falls back to the newest.
- **Brokers** — Robinhood (an Agentic account, signed in on Robinhood's own site), and Interactive Brokers
  through its gateway (for whoever runs the server).
- **Market data** — an EODHD key, entered in the app. Optional: without it prices, candles and the indicator
  summary come from your broker; profiles, news, the calendar, scans and watchers need the key.
- **Telegram** — agents and workers reach you there.
- **Chrome** — the [browser extension](#the-browser-extension) that lets an agent read a page through your own browser.
- **Custom connectors** — any MCP server.
- **Settings** — what agents call you, their language, time zones, usage and allowances, memory,
  notifications, trading limits and fees, copy trading, people, and the server's own options.

![Settings](docs/screenshots/settings.png)

Keys are checked with their provider, sealed with a key that never leaves the machine, and never sent back
to a browser.

### The browser extension

Many sites answer a server in a data centre differently from a person's browser. **Libera Bridge** is a small
extension (Chrome, Edge, Brave, Firefox) that lets your own server read a page **through your own browser**,
the way you would see it.

<img src="docs/screenshots/extension.png" alt="The extension's popup" width="340" />

- You pair it once (Apps → Chrome → *Pair a browser*); it then works with no Libera tab open.
- The server asks for a **plain fetch** (a `GET` with no cookies) or, for pages built by scripts, for the
  address to be **opened in a tab** — in the background — and read there at a person's pace: a wait, a few
  uneven scrolls with pauses, then the document.
- What comes back is the page itself. The server turns it into **clean Markdown** for the agent (the text
  without navigation and adverts), keeps the full document in a file the agent can read in ranges, and
  remembers per site which way worked.
- **Searching the way you would** (off until you switch it on): a search on a listed site — today Google — is
  typed into that site's own search box in a tab, one search at a time, instead of its results address being
  opened. Which sites, and the steps, live in the extension; the server only sends the address. Read
  [section 8 of the disclaimer](DISCLAIMER.md#8-websites-and-the-browser-extension) before you switch it on.
- It connects only to the server you entered, never clicks or types on a page (except that search box, when
  you switched it on), refuses addresses inside your network, is rate-limited, and can be paused. It is for the page or two an agent reads for you now and then
  — read slowly, so that your everyday browser and accounts are not taken for a robot — and **not a tool for
  collecting pages in bulk**. It does not solve challenges or go around a paywall: a page that will not show
  itself to your browser comes back as what the site answered.

How to install it and what each permission is for: [extension/README.md](extension/README.md).

### More than one person

Nobody signs up by themselves. Whoever runs an installation invites people by a link; each gets an account
of their own, connects their own AI account and their own broker, and sees only their own things.

**Using somebody else's server is risky**: the connection to your broker and everything you keep there live
on their machine. The arrangement with the least exposure is one installation per person — and two
installations can be linked for copy trading without sharing anything else. See the
[disclaimer](DISCLAIMER.md#6-somebody-elses-server).

---

## How it stays in your hands

- **Nothing is sent to a broker because an agent said so.** An agent drafts; the server compiles the draft
  into a card; you approve the card. The server refuses an approval if the plan or the position changed
  since you saw it.
- **Automation is something you switch on.** A worker, a routine, a watcher, a copy: each exists because you
  created or approved it, runs inside limits you set, and can be stopped at any time. Once on, it acts
  without asking again — that is what it is for.
- **Limits.** The most one trade may risk, the most all workers may risk together, caps for plans without a
  stop, a daily budget for what agents do by themselves.
- **Your own account.** Orders are placed in your own brokerage account, through your own sign-in.
- **Rehearsal.** Copy trading sends nothing until it is switched live; a paper account is never mirrored
  into a real one.
- **Secrets stay put.** Keys and sign-ins are sealed on the server; the code sandbox has no access to them,
  to the database or to other conversations.

None of this makes it safe. Watch your account in your broker's own app.

---

## Security

**Libera has not been audited for security, and it may have vulnerabilities** — in its own code, in what it
depends on, and in how an installation is set up. It holds connections that can place real trades, keys to
paid services and your conversations.

- **Test it first in a closed, isolated environment** — a machine and a network of your own, with paper or
  empty accounts — before you connect a real brokerage account or real keys.
- **Securing an installation is the job of whoever runs it**: the machine, the network and firewall, TLS,
  the database and its backups, the Docker host the code sandbox runs on, the browser the extension lives
  in, every key and password, and who has access to any of them. If you need more protection than the
  software gives, **add it yourself** — with your own review and your own changes — or do not use it.
- Do not open an installation to the public internet unless you have secured it for that. Watch your
  broker's own app for orders you did not place.
- Found a vulnerability? See [SECURITY.md](SECURITY.md).

**Its authors give no assurance that it is secure and accept no responsibility for any breach, unauthorised
access, unauthorised order, or loss or disclosure of data** — see [section 11 of the
disclaimer](DISCLAIMER.md#11-security).

---

## Install

### On a server of your own (Ubuntu 22.04+ or Debian 12+)

```bash
curl -fsSLO https://raw.githubusercontent.com/ilbeypoy/libera/main/install.sh
less install.sh            # read it before you run it
sudo bash install.sh
```

It asks before it starts, then: installs what is missing (git, Node.js 22 from nodejs.org with its checksum
checked, pnpm, Docker, the PostgreSQL client); makes a system user `libera` and puts the code in `/opt/libera`;
starts PostgreSQL in Docker with a random password; builds the app and the code sandbox; runs it as the
systemd service `libera`, **listening on 127.0.0.1 only**; and prints the **setup code** the first account is
made with. `bash install.sh --help` lists the options (`--database-url` for a database you already have,
`--port`, `--no-sandbox`, `--dir`, `--ref`).

The user `libera` is put in the `docker` group to start sandboxes — on that machine, that is as much as
root. Try it on a machine of its own first (see [Security](#security)).

### The `libera` command

Run `libera` for a menu, or a command directly:

| | |
| --- | --- |
| `libera status` · `libera doctor` | Is it running — and a check of everything: the service, the database, Docker and the sandbox, disk, memory, the permissions of `.env` and the vault key, the certificate. |
| `libera start` · `stop` · `restart` · `logs` | The service, and its log (`logs --errors`: the last day's problems). |
| `libera users` · `password <user>` · `signout <user>` | The accounts; a new password (asked twice, or `--generate`), which signs that person out everywhere. |
| `libera setup-code` | The first-run code, while no account exists. |
| `libera online <domain>` · `libera local` | Put it on the internet with HTTPS — Caddy, with a certificate it gets and renews itself, ports 80 and 443 opened in ufw — and take it back to this machine only. The domain's DNS must point at the server. |
| `libera tunnel` | The `ssh -L …` command that reaches a local-only server from your own computer: nothing is opened on the server. |
| `libera port <n>` | Listen on another port. |
| `libera update` | New code: a backup first, then install, build and restart — and back to the version before if it does not come up. |
| `libera backup` · `restore <file>` | The database, the data folder (with the vault key) and `.env` in one archive, readable by root only (`--with-files`: the agents' files too). |
| `libera sandbox` | (Re)build the code sandbox's image. |

It never prints a key, a token or the database password.

### By hand, or for development

You need **Node.js 20.10 or newer**, **pnpm** (11 or newer), **PostgreSQL 16**, and — for the code sandbox —
**Docker**.

```bash
git clone https://github.com/ilbeypoy/libera.git
cd libera
pnpm install

# a database (or use one you already have)
docker run -d --name libera-postgres -p 127.0.0.1:5434:5432 \
  -e POSTGRES_USER=libera -e POSTGRES_PASSWORD=change-me \
  -e POSTGRES_DB=libera -v libera_pgdata:/var/lib/postgresql/data postgres:16-alpine

cp .env.example .env        # then set DATABASE_URL (and the password you chose)

pnpm build                  # the app's pages
pnpm sandbox:build          # optional: the image agents run code in (needs Docker)
pnpm start                  # http://localhost:8787
```

The tables are created at the first start. The server then prints a **setup code** (also kept in
`data/secrets/setup-code`, readable by the server's user only): the first account — the one that runs the
installation — is made with it, so a new server does not belong to whoever finds it first.

Then, inside the app:

1. **Apps → Grok** — sign in with your Grok account, or add an xAI API key. Without one of them agents
   cannot answer.
2. **Apps → Robinhood** (or Interactive Brokers) — optional. Without a broker the agents still research,
   and you can keep a record of what you hold by hand.
3. **Apps → Market data** — optional (an EODHD key).
4. **Apps → Telegram / Chrome** — optional.

For development, `pnpm dev` runs the pages with live reload on port 5173 and the server on 8787.

**On a server by hand.** Put it behind a reverse proxy that terminates TLS, keep `HOST=127.0.0.1`, set
`PUBLIC_APP_URL` to the public address, and keep `data/` (uploads, sandbox files, and
`data/secrets/vault.key`, the key that seals every stored secret) on a disk that is backed up. Without that
key, stored keys and sign-ins cannot be read again. Being copied from another server needs a public https
address; copying someone else does not.

---

## Configuration

Only what the process needs to start is in `.env`:

| | |
| --- | --- |
| `DATABASE_URL` | The PostgreSQL connection. |
| `PORT`, `HOST` | Where the server listens (8787, on 127.0.0.1 — this machine only — by default). |
| `PUBLIC_APP_URL` | The address people — and other Libera servers — reach it at. |

Everything else is set in the app and kept in the database: AI accounts and keys, the market-data key, the
model, each person's settings, and the server's own options (Settings → General → *This server*). Keys given
in the environment (`XAI_API_KEY`, `EODHD_API_KEY`) still work for an existing installation.

---

## How it is built

- **Pages:** React 19, Vite, Tailwind 4, zustand. No framework on top; one page.
- **Server:** Hono on Node, run with tsx. PostgreSQL through `pg`.
- **AI:** xAI's Responses API, with an agent loop of its own (tools, sub-agents, compaction, a guard that
  keeps large tool output in files).
- **Brokers:** Robinhood through its MCP server; Interactive Brokers through IB Gateway. One interface over
  both, one book per person.
- **Sandbox:** a hardened Docker container per run — read-only root, no capabilities, an unprivileged user,
  memory/CPU/process caps, and either no network or an allow-list proxy.

```
server/        the API, the agent loop (ai/), the engines (lib/workers, lib/copy, lib/orders), the brokers
shared/        types and rules the server and the pages both use
src/app/       the pages
src/components the Markdown renderer and other shared pieces
sandbox/       the image agents run code in, and extract-text, the program that reads documents in it
tools/         the document skills built into that image: a guide and its scripts for each kind of file
extension/     Libera Bridge: the browser extension that reads pages for an agent
scripts/       the tests
docs/          screenshots
```

---

## Tests

The engines are tested against stand-in brokers: no network, no real account.

```bash
pnpm typecheck
pnpm copy:test         # copy trading, including two linked installations
pnpm workers:test:engine
pnpm orders:test
pnpm agents:test
pnpm portfolio:test
pnpm xai:test
```

They use the database in `DATABASE_URL` and clean up after themselves. Do not run them while a server is
running on the same database: its engines would pick up the tests' data.

---

## Limits and known gaps

It is unfinished. Among the things you should know:

- **It has only been used by a few people.** Most of the trading paths were exercised against stand-in
  brokers; real-money paths have seen little use. Expect errors.
- **Copy trading has no resting stop at the follower's broker.** Exits are mirrored from the copied person's
  fills, plus the copy's own stop. If nothing runs, nothing protects it.
- **A sub-account is a ledger.** The broker does not ring-fence a copy's cash or shares.
- **Stock splits and other corporate actions are not handled** in a copy's or a worker's books.
- **A trade made directly at the broker**, outside Libera, is seen by polling — later than one made inside.
- **US stocks only**, regular and extended hours; no options, no futures, no crypto.
- **Market data and AI output can be wrong.** Check what matters.
- **Security has not been audited** (see [Security](#security)). It holds credentials that can place real
  trades: test it in an isolated environment first, then run it on a machine you control, behind TLS, for
  people you trust.
- **The pages are in English.** Agents answer in the language you write to them in.

---

## Disclaimer and licence

Libera is free software under the [Apache License 2.0](LICENSE). It is provided **"as is", without warranty
of any kind**; its authors and contributors are **not liable** for anything that follows from using it. It
is **not a bank, a broker or an adviser**, and nothing it produces is investment advice. **All decisions,
and all gains and losses, are the user's own.** Nobody may be paid for being copied.

The full text is in [DISCLAIMER.md](DISCLAIMER.md) and [NOTICE](NOTICE). They are part of the terms on
which this software is offered.

Libera is not affiliated with Robinhood, Interactive Brokers, xAI, EODHD, Telegram or Google.
