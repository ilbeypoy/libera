/**
 * A group chat as a table that works.
 *
 * One rhythm carries everything. A line is said — by the user, or by an agent — and everyone at
 * the table who is free REACTS to it at the same moment, quickly and without tools: they say a
 * line, they take a piece of work, or they pass. Nobody took anything: it was talk, and it is over.
 * Somebody did: it is a JOB.
 *
 * A job is written on the BOARD before it is worked: why the user wants it, what "done" means,
 * who leads it, and its parts — each with one owner and the parts it needs first. Parts whose
 * needs are met are worked at the same time, each OUT OF SIGHT; the board shows only who is on
 * what. A result is said at the table when it is ready. When every part is in, the lead puts the
 * answer together, someone who did not write it reads it against "done", and it goes to the user
 * as one message.
 *
 * The user can speak at any moment: those at work get the line at their next step, those who are
 * free react to it. "Stop" stops one agent or all of them at once. There is no limit on how long
 * a job may take — it runs until it is done; what the table watches for is a job that cannot
 * move, and then its lead re-plans it or says plainly what is in the way.
 *
 * This module is the table's logic only. Who the agents are and how they think is handed in
 * (`TableDeps`), so the whole of it can be run with scripted agents.
 */

export interface Seat {
  id: string
  name: string
}
export interface Line {
  /** Who said it; null = the user. */
  by: string | null
  text: string
  /** When it was said (known for lines read back from the conversation). */
  at?: number
}

/* ── what is said ───────────────────────────────────────────────────── */

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const EVERYONE = /(^|[^\p{L}\p{N}_])@(everyone|all|herkes|hepiniz)(?![\p{L}\p{N}_])/iu

/** Silence: nothing, or a single dash. */
export const isSilence = (text: string | null | undefined) => !text || /^[\s—–-]*$/.test(text)

/** The seats a line speaks to with @Name or @everyone — never the one who said it. */
export function addressed<T extends Seat>(text: string, table: T[], by: T | null): T[] {
  if (EVERYONE.test(text)) return table.filter((s) => s.id !== by?.id)
  return table.filter((s) => s.id !== by?.id && new RegExp(`(^|[^\\p{L}\\p{N}_])@${esc(s.name)}(?![\\p{L}\\p{N}_])`, 'iu').test(text))
}

const low = (s: string) => s.toLocaleLowerCase('tr').normalize('NFC')
const STOP_WORDS = new Set(['dur', 'durun', 'durdur', 'durdurun', 'dursun', 'dursunlar', 'bekle', 'bekleyin', 'beklesin', 'kes', 'kesin', 'stop', 'halt', 'wait', 'cancel', 'iptal', 'abort', 'pause'])
const ALL_WORDS = new Set(['herkes', 'hepiniz', 'hepsi', 'everyone', 'everybody', 'all', 'beyler', 'arkadaşlar', 'millet'])
const FILLER = new Set(['lütfen', 'please', 'bir', 'hemen', 'şimdi', 'artık', 'tamam', 'ok', 'okay', 'now', 'bi', 'ya', 'hey', 'sen', 'siz', 'de', 'da', 've', 'and', 'you', 'it', 'that', 'bunu', 'şunu', 'onu', 'işi', 'the', 'job', 'work', 'çalışmayı', 'biraz', 'dakika', 'saniye', 'a', 'moment', 'second'])

/**
 * Is this line nothing but an order to stop? Then who: 'all', or the seats it names. A line that says
 * anything more ("stop, and look at X instead") is not one — the agents read that themselves.
 */
export function stopOrder<T extends Seat>(text: string, table: T[]): 'all' | T[] | null {
  const words = low(text).replace(/@/g, ' ').split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  if (!words.length || words.length > 8) return null
  const byName = new Map(table.map((s) => [low(s.name), s]))
  const named: T[] = []
  let stop = false
  let all = false
  for (const w of words) {
    // (a name may carry a Turkish case ending: "Ahmet'i durdur" arrives as "ahmet", "i")
    const seat = byName.get(w)
    if (seat) named.push(seat)
    else if (STOP_WORDS.has(w)) stop = true
    else if (ALL_WORDS.has(w)) all = true
    else if (!FILLER.has(w) && !/^[ıiuüaeyn]{1,3}$/.test(w)) return null
  }
  if (!stop) return null
  return named.length && !all ? [...new Set(named)] : 'all'
}

/* ── the board ──────────────────────────────────────────────────────── */

export type PartState = 'open' | 'working' | 'blocked' | 'done' | 'stopped'
export interface Part {
  id: string
  /** Its number on the board, from 1. */
  n: number
  /** The result wanted. */
  title: string
  /** Seat id of its one owner. */
  owner: string
  /** Ids of the parts whose results it must have before it starts. */
  needs: string[]
  state: PartState
  /** What its owner is on right now (shown while it works). */
  doing?: string
  result?: string
  files?: string[]
  /** What it waits for, and from whom: 'user' or a seat id. */
  waits?: { why: string; on: string }
  /** Why it is with its owner again: sent back, answered, or resumed. */
  back?: string
  /** How many times it was sent back. */
  returns: number
  /** What was reached when its owner ran out of steps — handed back so the work goes on from there. */
  soFar?: string
  runs: number
  fails: number
  startedAt?: number
  updatedAt: number
}
export type JobState = 'briefing' | 'working' | 'talking' | 'closing' | 'checking' | 'waiting' | 'done' | 'stopped'
export interface Job {
  id: string
  state: JobState
  title: string
  /** What the user wants it for. */
  why: string
  /** What must be true for it to be finished. */
  done: string
  limits: string
  /** Seat id of the one who lays it out and closes it. */
  lead: string
  /** Whose word is final ("the user" unless they named someone). */
  decides: string
  /** Seat id of the one who reads the answer before it goes out. */
  checker: string | null
  /** Its lead laid it out. */
  briefed: boolean
  /** What is brought is talked over by everyone before the next step (a discussion always is). */
  talks?: boolean
  /** The rules every candidate or answer is judged by, set before the work began (a selection job). */
  criteria?: string
  /** What its lead said comes next, on its way to being laid out. */
  next?: string
  /**
   * How it ends. 'answer': one finished piece of work, written once when the parts are in. 'discussion': the
   * table thinks it through together — what is brought is talked over by everyone, it goes round while something
   * new is said, then each gives its position; nobody writes a summary.
   */
  ends?: 'answer' | 'discussion'
  /** Seat id of the one who writes the answer (the lead, unless the user named someone else — then the lead reads it). */
  writer?: string
  /** Rounds the table has talked since the user last spoke. */
  rounds?: number
  parts: Part[]
  /** What the lead asked the user before it could go on. */
  question?: string
  /** What the checker found in the answer. */
  points?: string
  checks: number
  /** Re-plans that changed nothing, in a row. */
  stuck: number
  /** Re-plans since a part was last finished (a plan that keeps changing and finishes nothing is closed as it stands). */
  replans: number
  /** Closings that came back empty. */
  fails: number
  /** Lines the table said to each other since the board last changed (a talk that leads nowhere is not followed). */
  talk: number
  /** The lead closes it as it stands, saying what could not be done. */
  asIs?: boolean
  /** How many times it was taken up again after the server went down in the middle of it. */
  resumed?: number
  /** The user's words it answers: the line that opened it and what they added. */
  asked: string[]
  createdAt: number
  updatedAt: number
  closedAt?: number
}
export const openJob = (j: Job | null | undefined): j is Job => !!j && j.state !== 'done'

/* ── what the agents are asked ──────────────────────────────────────── */

export type Reaction = { do: 'pass' } | { do: 'say'; text: string } | { do: 'take'; what: string; lead?: boolean }
/** A reaction, and — from the one who keeps them — the table's standing rules as they now stand. */
export type Reacted = Reaction & { rules?: string }

export interface PartPlan {
  title: string
  /** A name at the table. */
  owner: string
  /** Numbers (from 1) of the parts it needs first. */
  needs?: number[]
}
export interface Brief {
  title?: string
  why?: string
  done?: string
  limits?: string
  parts: PartPlan[]
  decides?: string
  checker?: string
  /** The one thing that must be known first; the job waits for the user's answer. */
  question?: string
  /** What the lead says at the table as it hands the parts out. */
  say?: string
  ends?: 'answer' | 'discussion'
  /** A name at the table: who writes the answer, when it is not the lead. */
  writer?: string
  /** Whether what is brought is talked over by everyone before the next step. */
  talks?: boolean
  /** The rules every candidate or answer is judged by, decided before any work. */
  criteria?: string
}

/** Why a seat is asked to react. */
export type Trigger =
  | { kind: 'line'; by: Seat | null; text: string }
  /** Every part of a job nobody laid out is in: does it need one answer made of them? */
  /** Nothing is left on the board: whoever follows the job says whether the user's request is finished, or what is next. */
  | { kind: 'next' }
  /** The table is talking a question through: what was said since this seat last spoke is in front of it. */
  | { kind: 'round'; n: number }
  /** The talk has run its course: each gives its position in one line. */
  | { kind: 'stance' }

export type Task =
  | { kind: 'part'; part: Part; inputs: Part[] }
  | { kind: 'close'; points?: string; last?: boolean; asIs?: boolean }
  | { kind: 'replan'; reason: string }

/** What a working agent can do to the table while it works. Each answers with a sentence it can act on. */
export interface Turn {
  signal: AbortSignal
  /** Lines said at the table since it last looked (taken once). */
  heard: () => string[]
  /** What it is on right now, for the board. */
  doing: (what: string) => void
  /** Say a line at the table now. */
  tell: (text: string) => string
  /** It cannot go on: what it needs and from whom (a name at the table, or "user"). */
  blocked: (why: string, on: string) => string
  /** The lead's own: change the job. */
  addPart: (title: string, owner: string, needs?: number[]) => string
  returnPart: (n: number, why: string) => string
  reassign: (n: number, owner: string) => string
  dropPart: (n: number) => string
  revise: (p: { why?: string; done?: string; limits?: string; criteria?: string }) => string
}

export interface WorkResult<M> {
  text: string
  /** The answer as it is kept and shown (the caller's own message type). */
  kept?: M
  /** It ran out of steps before it finished. */
  exhausted?: boolean
  files?: string[]
}

export interface Situation<S extends Seat> {
  seats: S[]
  me: S
  /** Who leads when the user has not said. */
  lead: S
  rules: string
  notes: string[]
  job: Job | null
  /** The last lines said at the table. */
  lately: Line[]
  /** Everything said since the job on the board was asked for, in order and in full. */
  talk: Line[]
  /** What the user holds, read from their accounts when the table sat down (a few lines). */
  portfolio?: string
}

export interface TableView {
  working: { id: string; name: string; kind: Running['kind']; doing?: string; since: number; part?: number }[]
  job: Job | null
}

export interface TableStore {
  job(): Promise<Job | null>
  save(job: Job): Promise<void>
  rules(): Promise<string>
  setRules(text: string): Promise<void>
  notes(): Promise<string[]>
  addNote(text: string): Promise<void>
}

export interface TableDeps<S extends Seat, M> {
  /** Everyone at the table; the first one leads when the user has not said who does. */
  seats: S[]
  store: TableStore
  /** The first reaction to a line: quick, no tools. Null = nothing (it could not answer). */
  react(who: S, sit: Situation<S>, why: Trigger, signal: AbortSignal): Promise<Reacted | null>
  /** The lead lays a job out. */
  brief(lead: S, sit: Situation<S>, offers: { who: S; what: string }[], signal: AbortSignal): Promise<Brief | null>
  /** A turn of real work, out of sight: a part, the closing answer, or a re-plan. */
  work(who: S, task: Task, sit: Situation<S>, turn: Turn): Promise<WorkResult<M> | null>
  /** Read the answer against the job before it goes out. */
  check(who: S, sit: Situation<S>, draft: string, signal: AbortSignal): Promise<{ ok: boolean; points?: string }>
  /** What the table should do the same or differently next time (kept with the group). */
  debrief?(lead: S, sit: Situation<S>, signal: AbortSignal): Promise<string | null>
  /** A line is said at the table: kept, and shown. `part`: the part it is the result of. */
  say(who: S, text: string, kept: M | undefined, as: 'line' | 'part' | 'close', part?: { n: number; title: string }): Promise<void>
  /** Who is at work on what, and the board — for the screen. */
  show(view: TableView): void
  now?: () => number
  /** How long the others' first reactions are waited for once someone has taken something (ms). */
  graceMs?: number
  id?: () => string
  log?: (line: string) => void
  /** What the table decided at a junction, for the journal (not a fault). */
  info?: (line: string) => void
  /** What the user holds, in a few lines — so that nobody at the table asks them what is already known. */
  portfolio?: string
}

interface Running {
  kind: 'react' | 'brief' | 'work' | 'close' | 'replan' | 'check' | 'debrief'
  ctl: AbortController
  heard: string[]
  doing?: string
  since: number
  part?: Part
  stopped?: boolean
  waits?: { why: string; on: string }
}
interface Wave<S extends Seat> {
  left: number
  round: number
  takes: { seat: S; what: string; lead: boolean; trig: Trigger }[]
  said: { seat: S; text: string }[]
  /** The one who follows the job is deciding what comes next. */
  next?: Job
  /** A round of a discussion, or the giving of positions that ends it. */
  talk?: { job: Job; stance?: boolean }
  /** Nobody is waited for any longer: what comes now comes late. */
  settled?: boolean
  timer?: ReturnType<typeof setTimeout>
}

/** How many times a talk with no job in it may answer itself before the table waits for the user. */
export const TALK_ROUNDS = 4
/** Rounds a discussion may go without the user saying anything before each is asked for its position (the talk is not cut: it is brought to a close). */
export const DISCUSS_ROUNDS = 8
/** Once someone has taken something, how long the others' first reactions are still waited for before work starts. */
const GRACE_MS = 5000
/** Lines the table may say to each other about a job while its board stands still, before they stop being followed. */
const JOB_TALK = 10
const REACT_MS = 45_000
/** Work that is talked over between its steps is criticised, not argued out: after this many rounds its lead reads what was said and decides. */
export const WORK_ROUNDS = 3
/** A round of a discussion is thought through, not shot from the hip: it may take its time. */
const TALK_MS = 300_000
/** Two titles that ask for the same thing: most of their words are shared. */
export function alike(a: string, b: string): boolean {
  const words = (t: string) => new Set(t.toLocaleLowerCase('tr').replace(/[^\p{L}\p{N}$%.]+/gu, ' ').split(' ').filter((w) => w.length > 2))
  const x = words(a)
  const y = words(b)
  if (!x.size || !y.size) return false
  let both = 0
  for (const w of x) if (y.has(w)) both++
  return both / Math.min(x.size, y.size) >= 0.6
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s)

export class Table<S extends Seat, M> {
  private job: Job | null = null
  private rules = ''
  private notes: string[] = []
  private readonly busy = new Map<string, Running>()
  /** A line a seat has not reacted to yet, because it was in the middle of something short. */
  private readonly owed = new Map<string, Trigger>()
  private readonly lately: Line[] = []
  /** The job whose follower is being asked what comes next (so that the empty board is not read as "finished" meanwhile). */
  private asking: Job | null = null
  /** Everything said, in full (the newest few hundred lines); `heard` counts all of them, `jobFrom` is where the open job's talk begins. */
  private readonly log: Line[] = []
  private heard = 0
  private userAt = 0
  private jobFrom = 0
  private lastUser = ''
  private chain: Promise<void> = Promise.resolve()
  private pending = 0
  /** A round of talk was due while someone was still busy. */
  private talkOwed = false
  private running = false
  private closed = false
  private quiet!: () => void
  private readonly whenQuiet = new Promise<void>((r) => (this.quiet = r))
  private saving: Promise<void> = Promise.resolve()

  constructor(
    private readonly d: TableDeps<S, M>,
    /** Aborts everything at the table (the whole conversation was stopped). */
    private readonly signal?: AbortSignal,
  ) {
    signal?.addEventListener('abort', () => this.stop(), { once: true })
  }

  private now = () => this.d.now?.() ?? Date.now()
  private newId = () => this.d.id?.() ?? Math.random().toString(36).slice(2, 10)
  private seat = (id: string) => this.d.seats.find((s) => s.id === id)
  private named = (name: string) => {
    const want = low(name.replace(/^@/, '').trim())
    return this.d.seats.find((s) => low(s.name) === want) ?? (want.length >= 2 ? this.d.seats.find((s) => low(s.name).startsWith(want)) : undefined)
  }
  private idle = (s: Seat) => !this.busy.has(s.id)
  private get lead(): S {
    return this.d.seats[0]
  }

  /**
   * Read what the table had on its board, its rules and its notes; and what was said lately. Whatever is
   * heard meanwhile waits behind this, so no line is ever reacted to without the board in hand.
   */
  open(lately: Line[] = []): Promise<Job | null> {
    return new Promise((done) =>
      this.post(async () => {
        try {
          const job = await this.d.store.job()
          this.job = openJob(job) ? job : null
          this.rules = await this.d.store.rules()
          this.notes = await this.d.store.notes()
        } catch (e) {
          this.d.log?.(`[table] open: ${e instanceof Error ? e.message : String(e)}`)
        }
        this.lately.push(...lately.slice(-12).map((l) => ({ by: l.by, text: clip(l.text, 700) })))
        // A job still on the board is taken up with its whole talk: from the user's line that asked for it.
        if (this.job) {
          const made = this.job.createdAt
          let from = lately.findIndex((l) => (l.at ?? 0) >= made)
          if (from < 0) from = lately.length
          for (let i = Math.min(from, lately.length - 1); i >= 0; i--)
            if (lately[i].by == null) {
              from = i
              break
            }
          this.log.push(...lately.slice(from).map((l) => ({ by: l.by, text: clip(l.text, 8000) })))
        }
        this.heard = this.log.length
        for (const l of lately) if (l.by == null) this.lastUser = l.text
        done(this.job)
      }),
    )
  }

  /** The user said something. False when the table has already fallen quiet (start it again). */
  hear(text: string, named: S[] = []): boolean {
    if (this.closed) return false
    const order = stopOrder(text, this.d.seats)
    if (order && (this.busy.size || openJob(this.job))) {
      this.note({ by: null, text })
      this.stop(order === 'all' ? undefined : order.map((s) => s.id))
      return true
    }
    this.post(() => this.onLine(null, text, named, 0))
    return true
  }

  /** Stop everyone, or these seats. What was done stays on the board. */
  stop(ids?: string[]): void {
    const job = this.job
    for (const [id, r] of this.busy) {
      if (ids && !ids.includes(id)) continue
      r.stopped = true
      r.ctl.abort()
    }
    if (openJob(job)) {
      for (const p of job.parts) {
        if (ids && !ids.includes(p.owner)) continue
        if (p.state === 'working' || p.state === 'open') this.set(p, 'stopped')
      }
      if (!ids) job.state = 'stopped'
      this.save()
    }
    if (!ids) this.owed.clear()
    else for (const id of ids) this.owed.delete(id)
    this.show()
    this.post(() => this.schedule())
  }

  /** Take up a job that was being worked when the server went down. */
  resume(): boolean {
    if (this.closed) return false
    this.post(() => {
      const job = this.job
      if (!openJob(job)) return
      // A server that keeps going down in the middle of the same job does not keep paying for it: it waits for the user.
      job.resumed = (job.resumed ?? 0) + 1
      for (const p of job.parts) if (p.state === 'working') this.set(p, job.resumed > 3 ? 'stopped' : 'open')
      if (job.resumed > 3) {
        job.state = 'stopped'
        this.save()
        return this.show()
      }
      this.save()
      if (job.state === 'closing' || job.state === 'checking') return this.closing(job)
      if (job.state === 'briefing' && !job.question) return this.briefNow(job, [])
      // (a talk that was cut off goes on: everyone has what was said in front of them again)
      if (job.state === 'talking') return this.talk(job)
      if (job.state === 'working') this.schedule()
    })
    return true
  }

  /** Runs until the table has fallen quiet: nobody at work, nothing left to react to. */
  async run(): Promise<void> {
    this.running = true
    this.post(() => undefined)
    await this.whenQuiet
    await this.saving
  }

  /* ── plumbing ─────────────────────────────────────────────────────── */

  private post(fn: () => void | Promise<void>): void {
    if (this.closed) return
    this.pending++
    this.chain = this.chain
      .then(fn)
      .catch((e) => this.d.log?.(`[table] ${e instanceof Error ? e.stack ?? e.message : String(e)}`))
      .then(() => {
        this.pending--
        if (this.running && !this.pending && !this.busy.size && !this.closed) {
          this.closed = true
          this.quiet()
        }
      })
  }

  /**
   * A seat starts something. What it hands back is what happens next — run once the seat is free again,
   * so whatever follows may give that same seat its next thing to do.
   */
  private start(seat: S, kind: Running['kind'], run: (r: Running) => Promise<(() => void | Promise<void>) | void>, part?: Part): void {
    const ctl = new AbortController()
    const r: Running = { kind, ctl, heard: [], since: this.now(), part }
    this.busy.set(seat.id, r)
    this.show()
    // Freeing the seat and handling what it brought back are one step: nothing in between may find the
    // seat free while its result is still unknown.
    const free = (next?: (() => void | Promise<void>) | void) =>
      this.post(async () => {
        if (this.busy.get(seat.id) === r) this.busy.delete(seat.id)
        this.show()
        if (next) await next()
        this.afterIdle(seat)
      })
    void run(r).then(free, (e) => {
      this.d.log?.(`[table] ${seat.name} (${kind}): ${e instanceof Error ? e.message : String(e)}`)
      free()
    })
  }

  private save(): void {
    const job = this.job
    if (!job) return
    job.updatedAt = this.now()
    const copy = structuredClone(job)
    this.saving = this.saving.then(() => this.d.store.save(copy)).catch((e) => this.d.log?.(`[table] save: ${e instanceof Error ? e.message : String(e)}`))
  }
  private set(p: Part, state: PartState): void {
    p.state = state
    p.updatedAt = this.now()
    if (state !== 'working') p.doing = undefined
    if (this.job) this.job.talk = 0
  }
  private show(): void {
    const job = this.job
    this.d.show({
      working: [...this.busy].map(([id, r]) => ({ id, name: this.seat(id)?.name ?? id, kind: r.kind, doing: r.doing, since: r.since, ...(r.part ? { part: r.part.n } : {}) })),
      job: job && job.state !== 'done' ? structuredClone(job) : null,
    })
  }
  private note(l: Line): void {
    this.lately.push({ by: l.by, text: clip(l.text, 700) })
    if (this.lately.length > 16) this.lately.shift()
    this.log.push({ by: l.by, text: clip(l.text, 8000) })
    if (this.log.length > 400) this.log.shift()
    if (l.by == null) (this.lastUser = l.text), (this.userAt = this.heard)
    this.heard++
  }
  private sit(me: S): Situation<S> {
    const from = Math.max(0, this.jobFrom - (this.heard - this.log.length))
    return { seats: this.d.seats, me, lead: this.lead, rules: this.rules, notes: this.notes, job: this.job ? structuredClone(this.job) : null, lately: this.lately.slice(), talk: this.job ? this.log.slice(from) : [], ...(this.d.portfolio ? { portfolio: this.d.portfolio } : {}) }
  }
  private async say(who: S, text: string, kept: M | undefined, as: 'line' | 'part' | 'close', part?: Part): Promise<void> {
    this.note({ by: who.name, text })
    await this.d.say(who, text, kept, as, part ? { n: part.n, title: part.title } : undefined)
  }
  /** Those in the middle of real work hear a line at their next step. */
  private toWorkers(line: string, but?: string): void {
    for (const [id, r] of this.busy) if (id !== but && (r.kind === 'work' || r.kind === 'close' || r.kind === 'replan')) r.heard.push(line)
  }

  /* ── a line, and the reactions to it ──────────────────────────────── */

  private onLine(by: S | null, text: string, named: S[], round: number): void {
    const trig: Trigger = { kind: 'line', by, text }
    if (!by) {
      this.note({ by: null, text })
      const job = this.job
      if (openJob(job)) (job.asked.push(clip(text, 2000)), (job.rounds = 0))
      this.toWorkers(`The user: ${text}`)
      // someone in the middle of something short reacts to it as soon as that is over
      for (const [id, r] of this.busy) if (r.kind !== 'work' && r.kind !== 'close' && r.kind !== 'replan') this.owed.set(id, trig)
    }
    const who = (named.length ? named : this.d.seats).filter((s) => this.idle(s) && s.id !== by?.id)
    this.wave(who.map((seat) => ({ seat, trig })), round)
  }

  private wave(who: { seat: S; trig: Trigger }[], round: number, next?: Job, talk?: Wave<S>['talk']): void {
    if (!who.length) return
    const w: Wave<S> = { left: who.length, round, takes: [], said: [], next, talk }
    for (const { seat, trig } of who)
      this.start(seat, 'react', async (r) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        const got = await Promise.race([
          this.d.react(seat, this.sit(seat), trig, r.ctl.signal).catch(() => null),
          new Promise<null>((res) => (timer = setTimeout(() => res(null), talk || next ? TALK_MS : REACT_MS))),
        ])
        clearTimeout(timer)
        return () => this.onReacted(w, seat, trig, r.stopped ? null : got)
      })
  }

  private async onReacted(w: Wave<S>, seat: S, trig: Trigger, got: Reacted | null): Promise<void> {
    if (got?.rules?.trim() && seat.id === this.lead.id) {
      this.rules = got.rules.trim().slice(0, 4000)
      await this.d.store.setRules(this.rules).catch(() => undefined)
    }
    const take = got?.do === 'take' && got.what?.trim() ? { seat, what: got.what.trim().slice(0, 400), lead: !!got.lead, trig } : null
    if (got?.do === 'say' && !isSilence(got.text)) {
      await this.say(seat, got.text.trim(), undefined, 'line')
      w.said.push({ seat, text: got.text })
      this.toWorkers(`${seat.name}: ${got.text.trim()}`, seat.id)
      this.answered(seat, got.text.trim())
    }
    w.left--
    if (w.settled) return this.late(take)
    if (take) w.takes.push(take)
    if (w.left > 0) {
      // Someone has taken something: the others' first reactions are waited for a moment longer, not for ever.
      if (take && !w.timer && !w.next && !w.talk) w.timer = setTimeout(() => this.post(() => this.settle(w)), this.d.graceMs ?? GRACE_MS)
      return
    }
    return this.settle(w)
  }

  /** Everyone asked has reacted — or those who took something have, and the rest were waited for long enough. */
  private settle(w: Wave<S>): void {
    if (w.settled) return
    w.settled = true
    if (w.timer) clearTimeout(w.timer)
    if (w.next) {
      const job = w.next
      if (this.asking === job) this.asking = null
      if (job !== this.job || !openJob(job) || job.state === 'stopped') return
      const more = w.takes[0]
      this.d.info?.(`[table] follow-up${more ? ` by ${more.seat.name}: next — ${more.what}` : ': done'} (${job.parts.length} part(s), ${job.ends ?? 'answer'}${job.talks ? ', talked over' : ''})`)
      // Not finished: the one who follows it leads it from here, and lays the next step out.
      if (more) {
        job.lead = more.seat.id
        job.briefed = true
        job.next = more.what
        return this.briefNow(job, [])
      }
      return this.finish(job)
    }
    if (w.talk) return this.afterRound(w)
    this.take(w)
    const job = this.job
    // A discussion: what was just said is heard by everyone, and the table goes on talking.
    if (openJob(job) && (job.ends === 'discussion' || job.talks) && job.state === 'talking') {
      if (w.said.length) this.talk(job)
      return this.schedule()
    }
    // Otherwise a line said to someone by name is theirs to react to — when it asks them something, or when they have
    // no part of their own waiting (then they read it when they start) and did not just speak themselves.
    const next = new Map<string, { seat: S; trig: Trigger }>()
    for (const s of w.said)
      for (const t of addressed(s.text, this.d.seats, s.seat))
        if (this.idle(t) && this.owesReply(t, s.seat, s.text, w.said.some((x) => x.seat.id === t.id))) next.set(t.id, { seat: t, trig: { kind: 'line', by: s.seat, text: s.text } })
    if (next.size && this.follow(w.round)) this.wave([...next.values()], w.round + 1)
    this.schedule()
  }

  /** Does a line said to `t` by name call for `t` to react? A question does. Information does not when `t` has work waiting, or has just spoken. */
  private owesReply(t: S, by: S, text: string, spoke: boolean): boolean {
    if (/[?？]/.test(text)) return true
    if (spoke) return false
    const job = this.job
    if (!openJob(job)) return true
    if (job.briefed && by.id === job.lead) return false // the lead handing out or informing: the board is the assignment
    return !job.parts.some((p) => p.owner === t.id && p.state !== 'done')
  }

  /**
   * A reaction that came after the table had moved on. The table only moves on early when someone HAS taken the
   * line up, so an offer that comes this late is for something already in hand: it changes nothing (the board is
   * the assignment). What was said late was said.
   */
  private late(_take: Wave<S>['takes'][number] | null): void {
    this.schedule()
  }

  /** May one more round of the table answering itself be started? */
  private follow(round: number): boolean {
    const job = this.job
    if (openJob(job) && job.state !== 'stopped') return ++job.talk <= JOB_TALK
    return round < TALK_ROUNDS
  }

  /** A part that waited for this seat's word has it now. */
  private answered(seat: S, text: string): void {
    const job = this.job
    if (!openJob(job)) return
    for (const p of job.parts)
      if (p.state === 'blocked' && p.waits?.on === seat.id && p.owner !== seat.id) {
        p.back = `${seat.name} answered what you asked: "${clip(text, 1200)}"`
        p.waits = undefined
        this.set(p, 'open')
        this.save()
      }
  }

  private take(w: Wave<S>): void {
    const takes = w.takes
    if (!takes.length) return
    let job = this.job
    // A stopped job nobody goes back to is put away: what comes now is new.
    if (job && job.state === 'stopped' && !takes.some((x) => job!.parts.some((p) => p.owner === x.seat.id && p.state === 'stopped') || (x.seat.id === job!.lead && x.lead))) {
      job.state = 'done'
      job.closedAt = this.now()
      this.save()
      job = this.job = null
    }
    if (openJob(job)) {
      for (const x of takes) {
        const mine = job.parts.filter((p) => p.owner === x.seat.id && (p.state === 'blocked' || p.state === 'stopped'))
        if (x.seat.id === job.lead && (job.state === 'briefing' || job.question || (job.briefed && !job.parts.length))) {
          // The lead had asked the user something (or was stopped before the job was laid out): it goes on from there.
          const q = job.question
          job.question = undefined
          if (job.state === 'briefing' || !job.parts.length) this.briefNow(job, [])
          else if (job.parts.every((p) => p.state === 'done')) job.state = 'working' // the answer is written next
          else this.replan(job, `You asked the user: "${q}". Their answer is in the conversation.`)
          continue
        }
        if (mine.length) {
          for (const p of mine) {
            p.back = p.state === 'stopped' ? 'It was stopped; you are asked to go on with it.' : `You were waiting (${p.waits?.why ?? 'for an answer'}). What was said since is in the conversation.`
            p.waits = undefined
            this.set(p, 'open')
          }
          continue
        }
        if (x.seat.id === job.lead && x.lead && job.briefed) {
          // In the talk, the lead naming the next step is the follow-up itself: it is laid out by the same rules
          // (a report is the close, not a part). Only a line from someone changes the plan by a re-plan.
          if (x.trig.kind === 'round') {
            job.next = x.what
            this.briefNow(job, [])
            return
          }
          this.replan(job, x.trig.kind === 'line' ? `${x.trig.by?.name ?? 'The user'} said: "${clip(x.trig.text, 1200)}"` : 'The table asks you to look at the plan again.')
          continue
        }
        // The same check is not on the board twice: offered by another while one is open or at work, it is theirs.
        if (job.parts.some((p) => p.state !== 'done' && alike(p.title, x.what))) continue
        // Whoever still has work of its own on the board is not given a second piece for saying "I will".
        if (job.parts.some((p) => p.owner === x.seat.id && p.state !== 'done')) continue
        // In a job its lead laid out, the board is the only assignment: an offer made in answer to another AGENT's
        // line is not a part — unless a part is waiting for this very agent, or the table is talking the matter
        // through and someone goes to check something.
        const waited = job.parts.some((p) => p.state === 'blocked' && p.waits?.on === x.seat.id)
        if (job.briefed && job.ends !== 'discussion' && !job.talks && x.trig.kind === 'line' && x.trig.by && !waited) continue
        // A new piece of work joins the job; what waited for this agent now waits for that piece.
        const added = this.addPart(job, x.what, x.seat.id, [])
        for (const p of job.parts)
          if (p.state === 'blocked' && p.waits?.on === x.seat.id) {
            p.needs.push(added.id)
            p.back = `You asked ${x.seat.name}: the answer is the result of part ${added.n}.`
            p.waits = undefined
            this.set(p, 'open')
          }
      }
      if (job.state === 'waiting' || job.state === 'stopped' || (job.state === 'talking' && job.parts.some((p) => p.state === 'open'))) job.state = 'working'
      this.save()
      return
    }
    // Nothing on the board: a job opens.
    const leads = takes.filter((x) => x.lead)
    const first = (list: typeof takes) => {
      const said = low(this.lastUser)
      // the one the user named; else the one who leads here; else whoever sits first
      return list.find((x) => new RegExp(`(^|[^\\p{L}\\p{N}_])${esc(low(x.seat.name))}(?![\\p{L}\\p{N}_])`, 'u').test(said)) ?? list.find((x) => x.seat.id === this.lead.id) ?? [...list].sort((a, b) => this.d.seats.indexOf(a.seat) - this.d.seats.indexOf(b.seat))[0]
    }
    const head = first(leads.length ? leads : takes)
    const t = this.now()
    this.jobFrom = this.userAt // (the talk of a job begins with the user's line that asked for it)
    job = this.job = {
      id: this.newId(),
      state: leads.length ? 'briefing' : 'working',
      title: clip(leads.length || takes.length === 1 ? head.what : this.lastUser.split('\n')[0] || head.what, 160),
      why: '',
      done: '',
      limits: '',
      lead: head.seat.id,
      decides: 'the user',
      checker: null,
      briefed: leads.length > 0,
      parts: [],
      checks: 0,
      stuck: 0,
      replans: 0,
      fails: 0,
      talk: 0,
      asked: this.lastUser ? [clip(this.lastUser, 2000)] : [],
      createdAt: t,
      updatedAt: t,
    }
    if (leads.length) this.briefNow(job, takes.filter((x) => x !== head).map((x) => ({ who: x.seat, what: x.what })))
    else for (const x of takes) this.addPart(job, x.what, x.seat.id, [])
    this.save()
  }

  private addPart(job: Job, title: string, owner: string, needs: string[]): Part {
    const p: Part = { id: this.newId(), n: job.parts.reduce((m, q) => Math.max(m, q.n), 0) + 1, title: clip(title.trim(), 300), owner, needs, state: 'open', returns: 0, runs: 0, fails: 0, updatedAt: this.now() }
    job.parts.push(p)
    job.talk = 0
    return p
  }

  /* ── laying a job out ─────────────────────────────────────────────── */

  private briefNow(job: Job, offers: { who: S; what: string }[]): void {
    const lead = this.seat(job.lead) ?? this.lead
    job.state = 'briefing'
    this.start(lead, 'brief', async (r) => {
      const b = await this.d.brief(lead, this.sit(lead), offers, r.ctl.signal).catch(() => null)
      return () => this.onBrief(job, lead, b, offers, r)
    })
  }

  private async onBrief(job: Job, lead: S, b: Brief | null, offers: { who: S; what: string }[], r: Running): Promise<void> {
    if (job !== this.job || r.stopped || job.state !== 'briefing') return
    if (b?.question?.trim() && !b.parts?.length) {
      // One thing must be known first: the job waits for the user's answer.
      job.question = b.question.trim()
      await this.say(lead, job.question, undefined, 'line')
      this.save()
      return
    }
    let plan = (b?.parts ?? []).filter((p) => p?.title?.trim())
    // A job that is under way is laid out FURTHER: what is done stays, and what comes back is the next step only.
    const further = job.parts.length > 0
    if (further) this.d.info?.(`[table] next step laid out by ${lead.name}: ${b ? `${plan.length} part(s)${plan.length ? ` — ${plan.map((p) => `${p.owner}: ${clip(p.title, 60)}`).join(' | ')}` : ''}` : 'no lay-out came back'}`)
    job.next = undefined
    if (further) {
      if (b?.title?.trim()) job.title = clip(b.title.trim(), 160)
      if (b?.why?.trim()) job.why = clip(b.why.trim(), 600)
      if (b?.done?.trim()) job.done = clip(b.done.trim(), 800)
      if (b?.limits?.trim()) job.limits = clip(b.limits.trim(), 600)
      if (b?.criteria?.trim() && b.criteria.trim() !== job.criteria) job.criteria = clip(`${b.criteria.trim()} (changed: every name is judged again by these)`, 1600)
      if (b?.ends) job.ends = b.ends === 'discussion' ? 'discussion' : 'answer'
      if (b?.talks != null) job.talks = !!b.talks
      const w = b?.writer ? this.named(b.writer) : undefined
      if (w) job.writer = w.id !== lead.id ? w.id : undefined
      if (b?.say && !isSilence(b.say)) await this.say(lead, b.say.trim(), undefined, 'line')
      // (a step that only repeats, word for word, what its owner has already done is not a step: it would go round for ever)
      const same = (t: string) => t.trim().toLowerCase().replace(/\s+/g, ' ')
      plan = plan.filter((p) => !job.parts.some((q) => q.state === 'done' && q.owner === (this.named(p.owner ?? '') ?? lead).id && same(q.title) === same(p.title)))
      // Nothing more to do: it ends the way it ends — the one answer is written, or each gives its position.
      if (!plan.length) {
        job.state = job.ends === 'discussion' ? 'talking' : 'working'
        this.save()
        return this.finish(job, true)
      }
    } else {
      // No layout came back: the job is still done — everyone takes what they offered (the lead closes it); with no offers, the lead does it.
      // (a discussion needs no parts at all: there may be nothing to look up before talking)
      if (!plan.length && b?.ends !== 'discussion') plan = offers.length ? offers.map((o) => ({ title: o.what, owner: o.who.name })) : [{ title: job.title, owner: lead.name }]
      if (b?.title?.trim()) job.title = clip(b.title.trim(), 160)
      job.why = clip(b?.why?.trim() ?? '', 600)
      job.done = clip(b?.done?.trim() ?? '', 800)
      job.limits = clip(b?.limits?.trim() ?? '', 600)
      if (b?.criteria?.trim()) job.criteria = clip(b.criteria.trim(), 1600)
      job.decides = b?.decides?.trim() || 'the user'
      const checker = b?.checker ? this.named(b.checker) : undefined
      job.checker = checker && checker.id !== lead.id ? checker.id : null
      job.ends = b?.ends === 'discussion' ? 'discussion' : 'answer'
      job.talks = !!b?.talks
      const writer = b?.writer ? this.named(b.writer) : undefined
      job.writer = writer && writer.id !== lead.id ? writer.id : undefined
    }
    job.rounds = 0
    const made = plan.map((p) => this.addPart(job, p.title, (this.named(p.owner ?? '') ?? lead).id, []))
    plan.forEach((p, i) => {
      made[i].needs = [...new Set((p.needs ?? []).map((n) => made[Number(n) - 1]).filter((q) => q && q !== made[i]).map((q) => q.id))]
    })
    untangle(made)
    job.state = 'working'
    if (!further && b?.say && !isSilence(b.say)) await this.say(lead, b.say.trim(), undefined, 'line')
    this.save()
    this.schedule()
  }

  /* ── the work ─────────────────────────────────────────────────────── */

  private schedule(): void {
    const job = this.job
    // (a talk that was waiting for someone to land goes on)
    if (job && job.state === 'talking' && !this.busy.size && (job.ends === 'discussion' || job.talks) && this.talkOwed) {
      this.talkOwed = false
      return this.talk(job)
    }
    if (!job || job.state !== 'working') return this.show()
    const by = (id: string) => job.parts.find((p) => p.id === id)
    const ready = (p: Part) => p.state === 'open' && p.needs.every((id) => !by(id) || by(id)!.state === 'done')
    for (const p of job.parts) {
      if (!ready(p)) continue
      let seat = this.seat(p.owner)
      if (!seat) (seat = this.seat(job.lead) ?? this.lead), (p.owner = seat.id)
      if (this.idle(seat)) this.workPart(job, p, seat)
    }
    this.show()
    // Work is moving: this runs again when it lands. (Someone still reacting to a line is not work on the job — a slow
    // reaction must not hold a finished job back.)
    if ([...this.busy.values()].some((r) => r.kind !== 'react' && r.kind !== 'debrief')) return
    if (!job.parts.length || job.parts.every((p) => p.state === 'done')) return this.partsIn(job)
    if (job.parts.some(ready)) return
    // Nothing can start. Waiting for the user, or stopped by them: the table falls quiet until they speak.
    const onUser = job.parts.some((p) => p.state === 'blocked' && p.waits?.on === 'user')
    if (onUser || job.parts.some((p) => p.state === 'stopped')) {
      job.state = onUser ? 'waiting' : 'stopped'
      this.save()
      return this.show()
    }
    // It cannot move by itself: its lead re-plans it.
    const why = job.parts
      .filter((p) => p.state === 'blocked')
      .map((p) => `part ${p.n} (${this.seat(p.owner)?.name ?? '?'}) is blocked: ${p.waits?.why ?? 'no reason given'}`)
      .join('; ')
    this.replan(job, why || 'no part can start: each waits for another that is not done')
  }

  private turn(job: Job, seat: S, r: Running): Turn {
    const isLead = seat.id === job.lead
    const part = (n: number) => job.parts.find((p) => p.n === Number(n))
    const onlyLead = () => `Only the lead of this job (${this.seat(job.lead)?.name ?? '?'}) changes its plan. Say what you see with tell_table instead.`
    const live = () => job === this.job && openJob(job)
    return {
      signal: r.ctl.signal,
      heard: () => r.heard.splice(0),
      doing: (what) => {
        r.doing = clip(what, 80)
        if (r.part) r.part.doing = r.doing
        this.show()
      },
      tell: (text) => {
        if (isSilence(text)) return 'Nothing was said.'
        this.post(() => this.onTold(seat, text.trim()))
        return 'Said at the table.'
      },
      blocked: (why, on) => {
        const who = /^(the )?user$|^kullan[ıi]c[ıi]$|^patron$/i.test(on.trim()) ? 'user' : this.named(on)?.id
        if (!who) return `There is nobody called "${on}" at the table. Name one of: ${this.d.seats.map((s) => s.name).join(', ')} — or "user".`
        if (who === seat.id) return 'You cannot wait for yourself.'
        r.waits = { why: clip(why.trim() || 'needs an answer', 400), on: who }
        return 'Noted. End your turn now with the one question as your final message; you are called again when it is answered.'
      },
      addPart: (title, owner, needs) => {
        if (!isLead) return onlyLead()
        if (!live()) return 'This job is closed.'
        const o = this.named(owner)
        if (!o) return `There is nobody called "${owner}" at the table.`
        const p = this.addPart(job, title, o.id, (needs ?? []).map((n) => part(n)?.id).filter((x): x is string => !!x))
        job.rounds = 0 // (a step its lead put on the board: the talk over what it brings starts afresh)
        this.save()
        this.post(() => this.schedule())
        return `Part ${p.n} is on the board for ${o.name}.`
      },
      returnPart: (n, why) => {
        if (!isLead) return onlyLead()
        const p = part(n)
        if (!p) return `There is no part ${n}.`
        if (p.state !== 'done') return `Part ${n} is not finished yet (${p.state}).`
        if (p.returns >= 2) return `Part ${n} has been sent back twice already. Decide with what there is, and say what stays open in your answer.`
        p.returns++
        p.back = `It was sent back to you: ${clip(why.trim(), 1200)}`
        this.set(p, 'open')
        job.rounds = 0
        this.save()
        this.post(() => this.schedule())
        return `Part ${n} went back to ${this.seat(p.owner)?.name ?? 'its owner'}.`
      },
      reassign: (n, owner) => {
        if (!isLead) return onlyLead()
        const p = part(n)
        const o = this.named(owner)
        if (!p) return `There is no part ${n}.`
        if (!o) return `There is nobody called "${owner}" at the table.`
        if (p.state === 'done') return `Part ${n} is done; send it back with return_part if it is wrong.`
        const was = this.busy.get(p.owner)
        if (was?.part === p) (was.stopped = true), was.ctl.abort()
        const before = this.seat(p.owner)?.name ?? 'someone else'
        p.owner = o.id
        p.waits = undefined
        p.fails = 0
        p.runs = 0
        p.back = `This part is yours now (it was ${before}'s before).`
        this.set(p, 'open')
        this.save()
        this.post(() => this.schedule())
        return `Part ${n} is ${o.name}'s now.`
      },
      dropPart: (n) => {
        if (!isLead) return onlyLead()
        const p = part(n)
        if (!p) return `There is no part ${n}.`
        const was = this.busy.get(p.owner)
        if (was?.part === p) (was.stopped = true), was.ctl.abort()
        job.parts = job.parts.filter((q) => q !== p)
        for (const q of job.parts) q.needs = q.needs.filter((id) => id !== p.id)
        job.talk = 0
        this.save()
        this.post(() => this.schedule())
        return `Part ${n} is off the board.`
      },
      revise: (x) => {
        if (!isLead) return onlyLead()
        if (x.why?.trim()) job.why = clip(x.why.trim(), 600)
        if (x.done?.trim()) job.done = clip(x.done.trim(), 800)
        if (x.limits?.trim()) job.limits = clip(x.limits.trim(), 600)
        if (x.criteria?.trim()) job.criteria = clip(`${x.criteria.trim()} (changed by ${seat.name}: every name is judged again by these)`, 1600)
        job.talk = 0
        this.save()
        this.show()
        return 'The job on the board is changed. Those at work see it at their next step.'
      },
    }
  }

  private workPart(job: Job, p: Part, seat: S): void {
    this.set(p, 'working')
    p.startedAt ??= this.now()
    this.save()
    const inputs = p.needs.map((id) => job.parts.find((q) => q.id === id)).filter((q): q is Part => !!q)
    this.start(
      seat,
      'work',
      async (r) => {
        let res: WorkResult<M> | null = null
        let err = ''
        try {
          res = await this.d.work(seat, { kind: 'part', part: structuredClone(p), inputs: structuredClone(inputs) }, this.sit(seat), this.turn(job, seat, r))
        } catch (e) {
          err = e instanceof Error ? e.message : String(e)
        }
        return () => this.onWorked(job, p, seat, res, err, r)
      },
      p,
    )
  }

  private async onWorked(job: Job, p: Part, seat: S, res: WorkResult<M> | null, err: string, r: Running): Promise<void> {
    if (job !== this.job || !job.parts.includes(p)) return
    if (r.stopped) {
      // stopped by the user — or taken off its owner by the lead (then it is already open for the new one)
      if (p.state === 'working') this.set(p, 'stopped')
      this.save()
      return this.schedule()
    }
    if (p.owner !== seat.id || p.state !== 'working') return this.schedule()
    if (r.waits) {
      p.waits = r.waits
      this.set(p, 'blocked')
      const q = isSilence(res?.text) ? r.waits.why : res!.text.trim()
      const asked = r.waits.on === 'user' ? null : this.seat(r.waits.on)
      await this.say(seat, q, res?.kept, 'line')
      this.save()
      // the one it waits for is asked at once (the user reads it and answers when they will)
      if (asked && this.idle(asked)) this.wave([{ seat: asked, trig: { kind: 'line', by: seat, text: q } }], 0)
      return this.schedule()
    }
    if (!res || isSilence(res.text)) {
      p.fails++
      if (p.fails < 2) this.set(p, 'open')
      else {
        p.waits = { why: err ? `it failed twice: ${clip(err, 300)}` : 'its owner gave no result, twice', on: job.lead }
        this.set(p, 'blocked')
      }
      this.save()
      return this.schedule()
    }
    if (res.exhausted) {
      // Out of steps, not out of time: the work goes on from where it stands.
      p.runs++
      p.soFar = clip(res.text.trim(), 6000)
      if (p.runs >= 3) {
        p.waits = { why: 'its owner ran out of steps three times without finishing it — it is too big as one part', on: job.lead }
        this.set(p, 'blocked')
      } else this.set(p, 'open')
      this.save()
      return this.schedule()
    }
    p.result = clip(res.text.trim(), 6000)
    job.replans = 0
    p.files = res.files?.length ? res.files : undefined
    p.runs = 0
    p.fails = 0
    p.back = undefined
    p.soFar = undefined
    this.set(p, 'done')
    this.save()
    await this.say(seat, res.text.trim(), res.kept, 'part', p)
    this.toWorkers(`${seat.name} finished part ${p.n} (${p.title}): ${clip(res.text.trim(), 1500)}`, seat.id)
    this.schedule()
  }

  private async onTold(seat: S, text: string): Promise<void> {
    await this.say(seat, text, undefined, 'line')
    this.toWorkers(`${seat.name}: ${text}`, seat.id)
    this.answered(seat, text)
    const next = addressed(text, this.d.seats, seat).filter((s) => this.idle(s) && this.owesReply(s, seat, text, false))
    if (next.length && this.follow(0)) this.wave(next.map((s) => ({ seat: s, trig: { kind: 'line' as const, by: seat, text } })), 1)
    this.schedule()
  }

  private afterIdle(seat: S): void {
    const o = this.owed.get(seat.id)
    if (o && this.idle(seat)) {
      this.owed.delete(seat.id)
      this.wave([{ seat, trig: o }], 0)
    }
    this.schedule()
  }

  /* ── closing ──────────────────────────────────────────────────────── */

  private partsIn(job: Job): void {
    if (job.asIs) return job.parts.length <= 1 ? this.closeJob(job) : this.closing(job)
    // The table thinks it through together: what was brought is talked over by everyone before anything else happens.
    if (job.ends === 'discussion' || job.talks) return this.talk(job)
    // Whether that was all the user asked for is not for the board to assume — and not left to a turn in which the lead
    // could say "I will set up the next step" and stop: it is asked outright, and answers with the next step or with "done".
    this.followUp(job)
  }

  /**
   * Nothing is left on the board. The one who follows the job — its lead, else whoever leads at this table — says whether
   * what the user asked for is finished, or what comes next (and then lays that out). A job is never left standing
   * half-done because its parts happened to be done.
   */
  private followUp(job: Job): void {
    if (job !== this.job || !openJob(job)) return
    const who = (job.briefed ? this.seat(job.lead) : undefined) ?? this.lead
    if (this.asking === job) return // (it is being asked right now)
    if (!this.idle(who)) return this.finish(job)
    this.asking = job
    this.save()
    this.wave([{ seat: who, trig: { kind: 'next' } }], 0, job)
  }

  /** The job ends the way it ends: a discussion with each one's position, an answer written once (`write`: its lead said so). */
  private finish(job: Job, write = false): void {
    if (job !== this.job || !openJob(job)) return
    if (job.ends === 'discussion') return (job.rounds ?? 0) > 1 || job.parts.length ? this.stances(job) : this.closeJob(job)
    // (its lead said the answer is to be written now: then it is written, however few parts there are)
    if (write || (job.parts.length > 1 && (job.writer || job.briefed))) return this.closing(job)
    return this.closeJob(job)
  }

  /* ── talking it through ───────────────────────────────────────────── */

  /** One more round: everyone who is free hears what was said and may answer it. */
  private talk(job: Job): void {
    if (job !== this.job || !openJob(job)) return
    if (this.busy.size) {
      // someone is still reacting or working: the round starts when they have landed
      job.state = 'talking'
      this.talkOwed = true
      return
    }
    job.state = 'talking'
    const n = (job.rounds ?? 0) + 1
    // It has gone round long enough: a discussion is brought to a close with each one's position; in work that has an answer
    // the talk is criticism for its lead to act on — the lead now reads it and decides (more work, or the answer).
    if (job.ends !== 'discussion' && n > WORK_ROUNDS) return this.followUp(job)
    if (n > DISCUSS_ROUNDS) return this.stances(job)
    job.rounds = n
    this.save()
    this.wave(this.d.seats.filter((s) => this.idle(s)).map((seat) => ({ seat, trig: { kind: 'round' as const, n } })), 0, undefined, { job })
  }

  private afterRound(w: Wave<S>): void {
    const job = w.talk!.job
    if (job !== this.job || !openJob(job) || job.state === 'stopped') return
    if (w.talk!.stance) return this.closeJob(job)
    // Someone goes to check something: that is a piece of work, and the talk goes on when it is brought back.
    const before = job.parts.length
    this.take(w)
    if (job.parts.length > before || job.parts.some((p) => p.state === 'open')) {
      job.state = 'working'
      this.save()
      return this.schedule()
    }
    if (w.said.length) return this.talk(job)
    // A round in which nobody had anything new: the talk is over. In a job with an answer its lead now reads what there is
    // (and may put more work on the board); in a discussion whoever follows it says whether there is a next step.
    if (job.ends !== 'discussion') return this.followUp(job)
    return job.parts.length || (job.rounds ?? 0) > 1 ? this.followUp(job) : this.closeJob(job)
  }

  private stances(job: Job): void {
    job.state = 'talking'
    this.save()
    this.wave(this.d.seats.filter((s) => this.idle(s)).map((seat) => ({ seat, trig: { kind: 'stance' as const } })), 0, undefined, { job, stance: true })
  }

  private closing(job: Job): void {
    const lead = this.seat(job.writer ?? job.lead) ?? this.seat(job.lead) ?? this.lead
    if (!this.idle(lead)) return
    job.state = 'closing'
    this.save()
    this.start(lead, 'close', async (r) => {
      let res: WorkResult<M> | null = null
      try {
        res = await this.d.work(lead, { kind: 'close', points: job.points, last: job.checks >= 2, asIs: job.asIs }, this.sit(lead), this.turn(job, lead, r))
      } catch (e) {
        this.d.log?.(`[table] closing: ${e instanceof Error ? e.message : String(e)}`)
      }
      return () => this.onClosed(job, lead, res, r)
    })
  }

  private async onClosed(job: Job, lead: S, res: WorkResult<M> | null, r: Running): Promise<void> {
    if (job !== this.job || job.state !== 'closing') return
    if (r.stopped) {
      job.state = 'stopped'
      this.save()
      return this.show()
    }
    // The lead sent a part back, or added one: the job is being worked again.
    if (!job.asIs && job.parts.some((p) => p.state !== 'done')) {
      job.state = 'working'
      this.save()
      return this.schedule()
    }
    if (r.waits?.on === 'user') {
      // The lead needs the user's word before it can close.
      job.question = res && !isSilence(res.text) ? res.text.trim() : r.waits.why
      job.state = 'waiting'
      await this.say(lead, job.question, res?.kept, 'line')
      this.save()
      return this.show()
    }
    if (!res || isSilence(res.text)) {
      job.fails++
      if (job.fails >= 3) {
        job.state = 'stopped'
        await this.say(lead, 'I could not write the answer for this job. Tell me to go on and I will try again.', undefined, 'line')
        this.save()
        return this.show()
      }
      job.state = 'working'
      return this.closing(job)
    }
    const draft = res.text.trim()
    job.fails = 0
    const reader = job.asIs || job.parts.length < 2 || job.checks >= 2 ? undefined : this.reader(job)
    if (!reader) return this.deliver(job, lead, draft, res.kept)
    job.state = 'checking'
    this.save()
    this.start(reader, 'check', async (c) => {
      const v = await this.d.check(reader, this.sit(reader), draft, c.ctl.signal).catch(() => ({ ok: true }) as { ok: boolean; points?: string })
      return async () => {
        if (job !== this.job || job.state !== 'checking') return
        if (c.stopped) {
          job.state = 'stopped'
          this.save()
          return this.show()
        }
        if (v.ok || !v.points?.trim()) return this.deliver(job, lead, draft, res.kept)
        job.checks++
        job.points = clip(v.points.trim(), 3000)
        job.state = 'working'
        this.closing(job)
      }
    })
  }

  /** Who reads the answer before it goes out: the one named for it, else someone who worked a part and did not write the answer. */
  private reader(job: Job): S | undefined {
    const wrote = job.writer ?? job.lead
    // Someone else than the lead wrote it: the lead reads it (its word is the last before the user's).
    if (wrote !== job.lead) {
      const lead = this.seat(job.lead)
      return lead && this.idle(lead) ? lead : undefined
    }
    const named = job.checker ? this.seat(job.checker) : undefined
    if (named && named.id !== wrote && this.idle(named)) return named
    return this.d.seats.find((s) => s.id !== wrote && this.idle(s) && job.parts.some((p) => p.owner === s.id))
  }

  private async deliver(job: Job, lead: S, draft: string, kept: M | undefined): Promise<void> {
    await this.say(lead, draft, kept, 'close')
    this.closeJob(job)
  }

  private closeJob(job: Job): void {
    job.state = 'done'
    job.closedAt = this.now()
    this.save()
    const lead = this.seat(job.lead) ?? this.lead
    const learn = job.briefed && job.parts.length >= 2 && this.d.debrief
    if (learn) {
      const sit = this.sit(lead)
      this.start(lead, 'debrief', async (r) => {
        const note = await this.d.debrief!(lead, sit, r.ctl.signal).catch(() => null)
        if (note && !isSilence(note) && !r.stopped) {
          this.notes = [...this.notes, clip(note.trim(), 500)].slice(-8)
          await this.d.store.addNote(clip(note.trim(), 500)).catch(() => undefined)
        }
      })
    }
    this.job = null
    this.show()
  }

  /* ── a job that cannot move ───────────────────────────────────────── */

  private replan(job: Job, reason: string): void {
    const lead = this.seat(job.lead) ?? this.lead
    if (!this.idle(lead)) return
    const stamp = () => JSON.stringify([job.why, job.done, job.limits, job.parts.map((p) => [p.id, p.owner, p.state, p.needs, p.returns])])
    const before = stamp()
    if (job.state === 'waiting' || job.state === 'stopped') job.state = 'working'
    // A plan that keeps being changed while nothing gets finished is closed as it stands.
    if (++job.replans > 4) {
      job.asIs = true
      this.save()
      return this.closing(job)
    }
    this.start(lead, 'replan', async (r) => {
      let res: WorkResult<M> | null = null
      try {
        res = await this.d.work(lead, { kind: 'replan', reason }, this.sit(lead), this.turn(job, lead, r))
      } catch (e) {
        this.d.log?.(`[table] re-plan: ${e instanceof Error ? e.message : String(e)}`)
      }
      return async () => {
        if (job !== this.job || !openJob(job)) return
        if (r.stopped) return this.schedule()
        const said = res && !isSilence(res.text) ? res.text.trim() : ''
        if (r.waits?.on === 'user') {
          // The lead needs the user's word to go on.
          job.question = said || r.waits.why
          job.state = 'waiting'
          await this.say(lead, job.question, res?.kept, 'line')
          this.save()
          return this.show()
        }
        if (stamp() === before) {
          // Nothing changed. Twice, and the job is closed as it stands — said plainly, not left hanging.
          if (++job.stuck >= 2) {
            job.asIs = true
            job.state = 'working'
            this.save()
            return this.closing(job)
          }
        } else job.stuck = 0
        if (said) await this.say(lead, said, res?.kept, 'line')
        this.save()
        this.schedule()
      }
    })
  }
}

/** Parts must not wait for each other in a circle: where they do, the circle is cut. */
function untangle(parts: Part[]): void {
  const by = new Map(parts.map((p) => [p.id, p]))
  const state = new Map<string, 1 | 2>()
  const visit = (p: Part): void => {
    state.set(p.id, 1)
    p.needs = p.needs.filter((id) => {
      const q = by.get(id)
      if (!q) return false
      if (state.get(id) === 1) return false // it would wait for itself through others
      if (!state.has(id)) visit(q)
      return true
    })
    state.set(p.id, 2)
  }
  for (const p of parts) if (!state.has(p.id)) visit(p)
}

/* ── the table in words, as every agent is told it ──────────────────── */

const STATE: Record<PartState, string> = { open: 'not started', working: 'being worked', blocked: 'waiting', done: 'done', stopped: 'stopped by the user' }

/** The board as text. `full` gives the whole of each result (the lead, closing); else its first lines. */
export function boardText<S extends Seat>(job: Job, seats: S[], me: S, full = false): string {
  const name = (id: string) => (id === me.id ? `you (${me.name})` : (seats.find((s) => s.id === id)?.name ?? '?'))
  const num = (id: string) => job.parts.find((p) => p.id === id)?.n
  const lines = job.parts.map((p) => {
    const needs = p.needs.map(num).filter((n) => n != null)
    let s = `${p.n}. [${STATE[p.state]}] ${p.title} — ${name(p.owner)}${needs.length ? ` (after ${needs.join(', ')})` : ''}`
    if (p.state === 'blocked' && p.waits) s += `\n   waits for ${p.waits.on === 'user' ? 'the user' : name(p.waits.on)}: ${p.waits.why}`
    if (p.state === 'working' && p.doing) s += `\n   now: ${p.doing}`
    if (p.state === 'done' && p.result) s += `\n   result: ${(full ? p.result : clip(p.result, 500)).replace(/\n/g, '\n   ')}${p.files?.length ? `\n   files: ${p.files.join(', ')}` : ''}`
    return s
  })
  return (
    `Job: ${job.title} — led by ${name(job.lead)}; the final word is ${job.decides}'s` +
    (job.why ? `\nWhy the user wants it: ${job.why}` : '') +
    (job.done ? `\nDone means: ${job.done}` : '') +
    (job.limits ? `\nLimits: ${job.limits}` : '') +
    (job.criteria ? `\nJudged by (set before the work; a rule not here is someone's own assumption and is said to be one): ${job.criteria}` : '') +
    (job.asked.length ? `\nThe user's own words: ${job.asked.map((a) => `"${clip(a, 600)}"`).join(' · then: ')}` : '') +
    (job.question ? `\nThe lead asked the user: ${job.question}` : '') +
    (lines.length ? `\nParts:\n${lines.join('\n')}` : '\nParts: not laid out yet.')
  )
}

/** Where the table stands, for one seat: who sits at it, its rules, what it learned, the job on the board. */
export function situationText<S extends Seat & { label?: string; description?: string }>(sit: Situation<S>, opts: { full?: boolean; lately?: boolean; talk?: boolean } = {}): string {
  const who = sit.seats.map((s) => `- ${s.name}${s.id === sit.me.id ? ' (you)' : ''}${s.label ? ` — ${s.label}` : ''}${s.description?.trim() ? `: ${clip(s.description.trim().replace(/\s+/g, ' '), 180)}` : ''}`).join('\n')
  const line = (l: Line) => `${l.by == null ? 'The user' : l.by === sit.me.name ? `You (${l.by})` : l.by}: ${l.text}`
  const said = sit.lately.map(line).join('\n')
  const talk = sit.talk.map(line).join('\n')
  return (
    `[The table now — worked out by the system; trust it over your memory of the conversation]\n` +
    `At the table:\n${who}\n` +
    `Who leads when the user has not said: ${sit.lead.id === sit.me.id ? 'you' : sit.lead.name}.\n` +
    `Standing rules, in the user's words: ${sit.rules.trim() || 'none set.'}` +
    (sit.notes.length ? `\nWhat this table learned from earlier jobs:\n${sit.notes.map((n) => `- ${n}`).join('\n')}` : '') +
    (sit.portfolio ? `\n\n[The user's portfolio — read live from their accounts; whoever works reads it in full with the portfolio tools. Never ask the user what they hold]\n${sit.portfolio}` : '') +
    `\n\n${sit.job && sit.job.state !== 'done' ? `[On the board — ${sit.job.state}]\n${boardText(sit.job, sit.seats, sit.me, opts.full)}` : '[On the board]\nNothing: no job is open.'}` +
    (opts.talk && talk ? `\n\n[The talk on this so far — everything said, in order]\n${talk}` : opts.lately && said ? `\n\n[Said at the table lately]\n${said}` : '')
  )
}
