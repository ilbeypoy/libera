/**
 * The table and the open composer, end to end on the real database and the real chat route — with the
 * model's answers scripted, so nothing leaves the machine and nothing is paid for.
 *
 * What is proven here is the wiring: a line goes in over HTTP, the agents' reactions, lay-out, work,
 * closing and reading run through the same code the app runs, and what comes out is read back from the
 * database and from the event stream.
 *   pnpm exec tsx scripts/test-table-live.ts
 */
process.env.XAI_API_KEY ||= 'scripted-in-tests'

import assert from 'node:assert/strict'
import { Hono } from 'hono'
import type { ChatMessage, ChatStreamEvent } from '../shared/types'

const db = await import('../server/db')
const { pool } = await import('../server/lib/pg')
const { createAgent, createGroup, initAgentsDb, listWorkspaces, mainAgent, setChatPlace, chatPlace } = await import('../server/lib/agents/db')
const { initTableDb, lastJob, saveJob } = await import('../server/lib/agents/table-db')
const { chat: chatRoute } = await import('../server/routes/chat')
const { __setGrokScript } = await import('../server/ai/xai')
const { __setXaiAdmins } = await import('../server/ai/xai-auth')
const { resumeTables } = await import('../server/ai/table-run')
const { getGeneration } = await import('../server/lib/generation')
type GrokTurnRequest = import('../server/ai/xai').GrokTurnRequest
type GrokTurnResult = import('../server/ai/xai').GrokTurnResult

const U = 'tb-test-user'
let passed = 0
const test = async (name: string, fn: () => Promise<void>) => {
  try {
    await fn()
    passed++
    console.log(`  ✓ ${name}`)
  } catch (e) {
    console.error(`  ✗ ${name}`)
    throw e
  }
}
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms))
const until = async (ok: () => boolean | Promise<boolean>, what: string, ms = 8000) => {
  for (const end = Date.now() + ms; Date.now() < end; ) {
    if (await ok()) return
    await tick(15)
  }
  assert.fail(`never happened: ${what}`)
}
const gate = () => {
  let open!: () => void
  const wait = new Promise<void>((r) => (open = r))
  return { wait, open }
}

async function wipe() {
  const chats = await pool.query(`SELECT id FROM chats WHERE user_id = $1`, [U])
  for (const c of chats.rows) await pool.query(`DELETE FROM messages WHERE chat_id = $1`, [c.id])
  for (const t of ['chats', 'projects', 'memory', 'workspaces', 'agent_folders', 'agent_groups', 'tasks', 'table_jobs', 'usage_log']) await pool.query(`DELETE FROM ${t} WHERE user_id = $1`, [U])
}

/* ── the scripted model ─────────────────────────────────────────────── */

type Kind = 'react' | 'brief' | 'check' | 'debrief' | 'work' | 'nested' | 'answer'
interface Asked {
  who: string
  kind: Kind
  /** The last thing it was told (the newest user message of the request). */
  told: string
  /** At a table: the turn of work it was given (the newest "[The table — …" it was told). */
  task: string
  /** Everything it was sent, as text. */
  all: string
  /** Its instructions. */
  ins: string
  /** The cache lane the request travelled in, and the names of the tools it carried. */
  key: string
  tools: string[]
  /** The effort level the request was sent at. */
  effort: string
  /** The first item of what it was sent: its role and its text. */
  opens: { role: string; text: string }
  /** How many requests of this kind this agent has had in this test. */
  n: number
  signal?: AbortSignal
}
type Reply = string | { text?: string; call?: { name: string; args: Record<string, unknown> } }
let model: (a: Asked) => Reply | Promise<Reply> = () => 'PASS'
const asked: Asked[] = []
const counts = new Map<string, number>()
let callSeq = 0

const textOf = (item: unknown): string => {
  const it = item as { content?: unknown; output?: unknown }
  if (typeof it?.content === 'string') return it.content
  if (Array.isArray(it?.content)) return it.content.map((c: { text?: string }) => c?.text ?? '').join('')
  return typeof it?.output === 'string' ? it.output : ''
}
__setGrokScript(async (req: GrokTurnRequest, handlers): Promise<GrokTurnResult> => {
  // Auto asks first how deep a typed request goes (server/ai/depth): here every request thinks, as before that was asked.
  if (req.instructions.startsWith('You decide how much thought'))
    return { text: 'DEEP: scripted', functionCalls: [], serverToolCalls: [], citations: [], usage: { input: 10, output: 2, cached: 0, costUsd: 0 }, output: [], via: 'api' }
  // (who it is stands in the instructions — or, layered, in the standing context that opens the conversation)
  const who = /You are \*\*([^*]+)\*\*/.exec(req.instructions)?.[1] ?? /You are \*\*([^*]+)\*\*/.exec(textOf(req.input[0]))?.[1] ?? '?'
  const users = req.input.filter((i) => (i as { type?: string; role?: string }).role === 'user')
  const told = textOf(users[users.length - 1])
  const tools = req.tools.map((t) => (t as { name?: string }).name)
  const kind: Kind = req.instructions.includes('# Your reaction')
    ? 'react'
    : tools.includes('lay_out_job') && tools.length === 1
      ? 'brief'
      : req.instructions.includes('# You read an answer')
        ? 'check'
        : req.instructions.includes('# The job is closed')
          ? 'debrief'
          : req.instructions.includes('## Another agent wrote to you')
            ? 'nested'
            : users.some((u) => textOf(u).startsWith('[The table —'))
              ? 'work'
              : 'answer'
  const key = `${who}:${kind}`
  counts.set(key, (counts.get(key) ?? 0) + 1)
  const task = users.map(textOf).filter((t) => t.startsWith('[The table —')).pop() ?? ''
  const a: Asked = { who, kind, told, task, all: req.input.map(textOf).join('\n'), ins: req.instructions, key: req.cacheKey ?? '', tools: tools.filter((t): t is string => !!t), effort: req.reasoningEffort ?? '', opens: { role: String((req.input[0] as { role?: string })?.role ?? ''), text: textOf(req.input[0]) }, n: counts.get(key)!, signal: handlers.signal }
  asked.push(a)
  const r = await model(a)
  if (handlers.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
  const text = typeof r === 'string' ? r : (r.text ?? '')
  const call = typeof r === 'string' ? undefined : r.call
  const fc = call ? [{ call_id: `call_${++callSeq}`, name: call.name, arguments: JSON.stringify(call.args) }] : []
  if (text) handlers.onText?.(text)
  return {
    text,
    functionCalls: fc,
    serverToolCalls: [],
    citations: [],
    usage: { input: 100, output: 20, cached: 0, costUsd: 0.0001 },
    output: [...fc.map((f) => ({ type: 'function_call', ...f })), ...(text ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] : [])],
    via: 'api',
  }
})
const fresh = (m: typeof model) => {
  model = m
  asked.length = 0
  counts.clear()
}

/* ── the routes, as the signed-in user ──────────────────────────────── */

const app = new Hono()
app.use('*', async (c, next) => {
  c.set('user' as never, { id: U, username: U, name: U, role: 'admin', maxFiles: 10 } as never)
  await next()
})
app.route('/chat', chatRoute)

/** Send a line; the events arrive as the stream is read. `done` resolves when the conversation has fallen quiet. */
function send(body: Record<string, unknown>) {
  const events: ChatStreamEvent[] = []
  const done = (async () => {
    const res = await app.request('/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    assert.equal(res.status, 200)
    const reader = res.body!.getReader()
    const dec = new TextDecoder()
    let buf = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buf += dec.decode(value, { stream: true })
      let i: number
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const line = buf.slice(0, i)
        buf = buf.slice(i + 2)
        for (const l of line.split('\n')) if (l.startsWith('data:')) events.push(JSON.parse(l.slice(5).trim()) as ChatStreamEvent)
      }
    }
    const failed = events.find((e) => e.type === 'error')
    if (failed?.type === 'error') assert.fail(`the conversation answered with an error: ${failed.message}`)
    return events
  })()
  return { events, done }
}
const json = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(path, { method, headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined })
  return (await res.json()) as any // eslint-disable-line @typescript-eslint/no-explicit-any
}
const lines = async (chatId: string) => (await db.listMessages(chatId)).map((m: ChatMessage) => `${m.role === 'user' ? 'USER' : (m.meta?.agent?.name ?? 'Agent')}${m.meta?.table ? `[${m.meta.table.as}${m.meta.table.part ? ` ${m.meta.table.part}` : ''}]` : ''}: ${m.content}`)

await db.initDb()
await initAgentsDb()
await initTableDb()
await wipe()
__setXaiAdmins([U])

const ws = (await listWorkspaces(U))[0]
const main = (await mainAgent(U))!
const ahmet = await createAgent(U, ws.id, { name: 'Ahmet', label: 'Lead', description: 'Splits the work and decides.', palette: 'aether' })
const bmele = await createAgent(U, ws.id, { name: 'Bmele', label: 'Research', description: 'Reads filings and news.', palette: 'mint' })
const cmele = await createAgent(U, ws.id, { name: 'Cmele', label: 'Numbers', description: 'Works the numbers.', palette: 'amber' })
const group = await createGroup(U, ws.id, 'Masa', [ahmet.id, bmele.id, cmele.id])
const tableChat = async () => {
  const c = await db.createChat('Table test', null, null, U)
  await setChatPlace(c.id, { groupId: group.id, workspaceId: ws.id })
  return c.id
}

console.log('\n── a table, over the real route ──')

await test('a greeting: three lines land, said by three agents, and nothing is put on the board', async () => {
  const chatId = await tableChat()
  fresh((a) => (a.kind === 'react' ? `SAY: Selam, ${a.who} burada.` : assert.fail(`unexpected ${a.kind} for ${a.who}`)))
  const { done } = send({ chatId, message: 'selam beyler' })
  const events = await done
  assert.deepEqual((await lines(chatId)).sort(), ['Ahmet: Selam, Ahmet burada.', 'Bmele: Selam, Bmele burada.', 'Cmele: Selam, Cmele burada.', 'USER: selam beyler'])
  assert.equal(asked.filter((a) => a.kind === 'react').length, 3)
  assert.ok(asked[0].told.includes('[Just said — react to this]\nThe user: selam beyler'))
  assert.ok(asked[0].told.includes('- Bmele — Research: Reads filings and news.'), 'each is told who sits at the table and what they are for')
  assert.ok(asked[0].told.includes("[The user's portfolio — read live from their accounts") && asked[0].told.includes('Never ask the user what they hold'), 'and what the user holds, so that nobody asks them')
  assert.equal(await lastJob(chatId), null)
  const room = events.filter((e) => e.type === 'room')
  assert.ok(room.some((e) => e.type === 'room' && e.working.length === 3 && e.working.every((w) => w.kind === 'react')), 'the screen was told all three were listening')
  assert.equal(room[room.length - 1].type === 'room' && room[room.length - 1].working.length, 0)
  assert.equal(events[events.length - 1].type, 'done')
  const used = await pool.query(`SELECT count(*)::int AS n FROM usage_log WHERE user_id = $1 AND chat_id = $2`, [U, chatId])
  assert.equal(used.rows[0].n, 3, 'each reaction is counted as usage')
})

await test('a job: laid out by its lead, worked in parts out of sight, read by another, closed with one answer', async () => {
  const chatId = await tableChat()
  fresh((a) => {
    if (a.kind === 'react') return a.who === 'Ahmet' && a.told.includes('The user:') ? 'LEAD: ACME için kısa rapor' : 'PASS'
    if (a.kind === 'brief')
      return {
        call: {
          name: 'lay_out_job',
          args: {
            title: 'ACME raporu',
            why: 'Almaya değer mi, karar verecek',
            done: 'Gelir ve haberler kaynaklı; tek paragraf sonuç',
            limits: '',
            parts: [
              { title: 'Son haberler', owner: 'Bmele' },
              { title: 'Gelir tablosu', owner: 'Cmele' },
              { title: 'Sonuç paragrafı', owner: 'Ahmet', needs: [1, 2] },
            ],
            decides: 'the user',
            checker: 'Cmele',
            say: '@Bmele haberler, @Cmele gelir; sonucu ben yazarım.',
          },
        },
      }
    if (a.kind === 'work') {
      if (a.task.includes('YOUR PART — part 1')) return a.n === 1 ? { call: { name: 'tell_table', args: { text: '@Cmele şirket geçen ay bölünmüş: eski rakamlar karşılaştırılamaz.' } } } : 'Haberler: bölünme tamamlandı, yeni CFO atandı. Dosya: /mnt/user-data/outputs/haberler.md'
      if (a.task.includes('YOUR PART — part 2')) return 'Gelir: 12,4 mlr $ (yıllık). Dosya: /mnt/user-data/outputs/gelir.csv'
      if (a.task.includes('YOUR PART — part 3')) return assert.ok(a.task.includes('part 1 (Bmele) — Son haberler') && a.task.includes('Gelir: 12,4 mlr $'), 'the part that needs two others is handed their results'), 'Sonuç paragrafı hazır: alınabilir.'
      if (a.task.includes('every part of the job is in')) return 'SONUÇ: alınabilir. Dayanak: gelir 12,4 mlr $, bölünme tamam.'
    }
    if (a.kind === 'check') return assert.equal(a.who, 'Cmele'), assert.ok(a.told.includes('[The answer to read]\nSONUÇ: alınabilir.')), 'OK'
    if (a.kind === 'debrief') return 'Haberler ve gelir aynı anda yürüdü; iyi oldu.'
    return assert.fail(`unexpected ${a.kind} for ${a.who}: ${a.told.slice(0, 200)}`)
  })
  const { done } = send({ chatId, message: 'ACME’yi araştırın, Ahmet dağıtsın' })
  const events = await done
  const said = await lines(chatId)
  assert.equal(said[0], 'USER: ACME’yi araştırın, Ahmet dağıtsın')
  assert.equal(said[1], 'Ahmet: @Bmele haberler, @Cmele gelir; sonucu ben yazarım.')
  assert.ok(said.includes('Bmele: @Cmele şirket geçen ay bölünmüş: eski rakamlar karşılaştırılamaz.'), 'a line said with tell_table while working landed at the table')
  assert.ok(said.includes('Bmele[part 1]: Haberler: bölünme tamamlandı, yeni CFO atandı. Dosya: /mnt/user-data/outputs/haberler.md'))
  assert.ok(said.includes('Cmele[part 2]: Gelir: 12,4 mlr $ (yıllık). Dosya: /mnt/user-data/outputs/gelir.csv'))
  assert.ok(said.includes('Ahmet[part 3]: Sonuç paragrafı hazır: alınabilir.'))
  assert.equal(said[said.length - 1], 'Ahmet[close]: SONUÇ: alınabilir. Dayanak: gelir 12,4 mlr $, bölünme tamam.')
  const job = (await lastJob(chatId))!
  assert.equal(job.state, 'done')
  assert.equal(job.why, 'Almaya değer mi, karar verecek')
  assert.deepEqual(job.parts.map((p) => [p.n, p.state, p.files?.[0] ?? null]), [[1, 'done', '/mnt/user-data/outputs/haberler.md'], [2, 'done', '/mnt/user-data/outputs/gelir.csv'], [3, 'done', null]])
  // the screen
  const boards = events.filter((e) => e.type === 'board')
  assert.ok(boards.some((e) => e.type === 'board' && e.job?.state === 'briefing'))
  assert.ok(boards.some((e) => e.type === 'board' && e.job?.parts.length === 3 && e.job.parts[2].needs.join() === '1,2' && e.job.parts[0].state === 'working' && e.job.parts[1].state === 'working'), 'the two free parts were shown being worked at once')
  assert.ok(boards.some((e) => e.type === 'board' && e.job?.state === 'checking'))
  assert.equal(boards[boards.length - 1].type === 'board' && boards[boards.length - 1].job, null, 'a closed job leaves the board')
  assert.ok(!events.some((e) => e.type === 'text' || e.type === 'reasoning' || e.type === 'tool'), 'nothing of the work itself was shown: no text as it is written, no steps')
  // what the table keeps
  const row = await pool.query(`SELECT notes FROM agent_groups WHERE id = $1`, [group.id])
  assert.deepEqual(JSON.parse(row.rows[0].notes), ['Haberler ve gelir aynı anda yürüdü; iyi oldu.'])
  // Cmele was told the line said to it while it worked? It reacted or heard — either way it reached it:
  assert.ok(asked.some((a) => a.who === 'Cmele' && a.all.includes('eski rakamlar karşılaştırılamaz')), 'what was said to Cmele reached Cmele')
})

await test('the next job at the same table is told what the table learned, and its standing rules', async () => {
  const chatId = await tableChat()
  fresh((a) => {
    if (a.kind !== 'react') return assert.fail(`unexpected ${a.kind}`)
    return a.who === 'Ahmet' ? 'SAY: Yazdım.\nRULES: Cmele keeps quiet until called | Ahmet hands out the work' : 'PASS'
  })
  await send({ chatId, message: 'Bundan sonra Cmele çağrılmadıkça sussun, işi Ahmet dağıtsın' }).done
  assert.equal((await pool.query(`SELECT rules FROM agent_groups WHERE id = $1`, [group.id])).rows[0].rules, 'Cmele keeps quiet until called | Ahmet hands out the work')
  fresh(() => 'PASS')
  await send({ chatId, message: 'tamam' }).done
  assert.ok(asked[0].told.includes("Standing rules, in the user's words: Cmele keeps quiet until called | Ahmet hands out the work"))
  assert.ok(asked[0].told.includes('- Haberler ve gelir aynı anda yürüdü; iyi oldu.'))
  assert.ok(asked.find((x) => x.who === 'Bmele')!.told.includes('Ahmet: Yazdım.') && asked.find((x) => x.who === 'Ahmet')!.told.includes('You (Ahmet): Yazdım.'), 'and what was said lately — its own line marked as its own')
})

await test('the user writes while they work: the line is kept, those at work take it in at their next step, the free react', async () => {
  const chatId = await tableChat()
  const g = gate()
  fresh(async (a) => {
    if (a.kind === 'react') {
      if (a.told.includes('[Nothing is left on the board')) return 'PASS'
      if (a.told.includes('The user: çeyreklik')) return a.who === 'Ahmet' ? 'SAY: Not aldım.' : 'PASS'
      return a.who === 'Bmele' ? 'TAKE: ACME gelirine bakıyorum' : 'PASS'
    }
    if (a.kind === 'work') {
      if (a.n === 1) return await g.wait, { call: { name: 'calculate', args: { expression: '2+2' } } }
      return assert.ok(a.all.includes('[Said at the table while you work]\nThe user: çeyreklik bak, yıllık değil'), `it was told: ${a.all.slice(-600)}`), 'Çeyreklik gelir: 3,1 mlr $.'
    }
    return assert.fail(`unexpected ${a.kind}`)
  })
  const first = send({ chatId, message: 'Bmele ACME gelirine bak' })
  await until(() => asked.some((a) => a.kind === 'work'), 'Bmele is at work')
  assert.equal((await json('GET', `/chat/${chatId}/job`)).generating, true)
  const second = send({ chatId, message: 'çeyreklik bak, yıllık değil' })
  await until(async () => (await lines(chatId)).includes('Ahmet: Not aldım.'), 'a free agent reacted to the new line')
  assert.ok(second.events.some((e) => e.type === 'room'), 'whoever joins is told where the table stands')
  g.open()
  await Promise.all([first.done, second.done])
  assert.deepEqual(await lines(chatId), ['USER: Bmele ACME gelirine bak', 'USER: çeyreklik bak, yıllık değil', 'Ahmet: Not aldım.', 'Bmele: Çeyreklik gelir: 3,1 mlr $.'])
  assert.equal(getGeneration(chatId)?.finished, true)
})

await test('"Cmele dur" stops Cmele alone, at once; "devam" takes its part up again', async () => {
  const chatId = await tableChat()
  let stopped = false
  fresh(async (a) => {
    if (a.kind === 'react') {
      if (a.told.includes('[Nothing is left on the board')) return 'PASS'
      if (a.told.includes('[Just said — react to this]\nThe user: devam')) return a.who === 'Cmele' ? 'TAKE: devam ediyorum' : 'PASS'
      return a.who === 'Bmele' ? 'TAKE: haberler' : a.who === 'Cmele' ? 'TAKE: rakamlar' : 'PASS'
    }
    if (a.kind === 'work') {
      if (a.who === 'Cmele' && a.n === 1) return await new Promise<void>((r) => a.signal?.addEventListener('abort', () => ((stopped = true), r()))), 'yarım'
      if (a.who === 'Cmele') return assert.ok(a.task.includes('It was stopped; you are asked to go on with it.')), 'Rakamlar tamam.'
      return 'Haberler tamam.'
    }
    return assert.fail(`unexpected ${a.kind}`)
  })
  const first = send({ chatId, message: 'Bmele haberlere, Cmele rakamlara baksın' })
  await until(() => asked.filter((a) => a.kind === 'work').length === 2, 'both at work')
  const reacts = asked.filter((a) => a.kind === 'react').length
  const stop = send({ chatId, message: 'Cmele dur' })
  await Promise.all([first.done, stop.done])
  assert.equal(stopped, true)
  assert.equal(asked.filter((a) => a.kind === 'react').length, reacts, 'no agent was asked what "dur" means')
  let job = (await lastJob(chatId))!
  assert.equal(job.state, 'stopped')
  assert.deepEqual(Object.fromEntries(job.parts.map((p) => [p.owner, p.state])), { [bmele.id]: 'done', [cmele.id]: 'stopped' })
  assert.ok(!(await lines(chatId)).some((l) => l.includes('yarım')))
  assert.equal((await json('GET', `/chat/${chatId}/job`)).job.state, 'stopped')
  await send({ chatId, message: 'devam' }).done
  job = (await lastJob(chatId))!
  assert.equal(job.state, 'done')
  assert.ok((await lines(chatId)).some((l) => /^Cmele\[part \d\]: Rakamlar tamam\.$/.test(l)))
})

await test('one agent of a working table can be stopped from the screen; a stopped job can be put away', async () => {
  const chatId = await tableChat()
  fresh(async (a) => {
    if (a.kind === 'react') return a.who === 'Bmele' ? 'TAKE: uzun iş' : 'PASS'
    return await new Promise<void>((r) => a.signal?.addEventListener('abort', () => r())), 'yarım'
  })
  const first = send({ chatId, message: 'Bmele uzun bir işe başla' })
  await until(() => asked.some((a) => a.kind === 'work'), 'at work')
  assert.deepEqual(await json('POST', `/chat/${chatId}/stop`, { agentId: cmele.id }), { stopped: true }) // (nothing of Cmele's is running: Bmele goes on)
  assert.equal(getGeneration(chatId)?.finished, false)
  assert.deepEqual(await json('POST', `/chat/${chatId}/stop`, { agentId: 'someone-else' }), { stopped: false })
  assert.deepEqual(await json('POST', `/chat/${chatId}/stop`, { agentId: bmele.id }), { stopped: true })
  await first.done
  assert.equal((await lastJob(chatId))!.state, 'stopped')
  assert.deepEqual(await json('POST', `/chat/${chatId}/job/dismiss`), { ok: true })
  assert.equal((await json('GET', `/chat/${chatId}/job`)).job, null)
})

await test('each agent at a table has its own cache lane and its own loaded tools: one never throws the other’s prompt cache away', async () => {
  const chatId = await tableChat()
  const g = gate()
  fresh(async (a) => {
    if (a.kind === 'react') return a.told.includes('[Nothing is left on the board') ? 'PASS' : a.who === 'Bmele' ? 'TAKE: takvime bakıyorum' : a.who === 'Cmele' ? 'TAKE: rakamlara bakıyorum' : 'PASS'
    if (a.kind === 'work' && a.who === 'Bmele') return a.n === 1 ? { call: { name: 'load_tools', args: { tools: ['portfolio'] } } } : (g.open(), 'Takvim tamam.')
    if (a.kind === 'work' && a.who === 'Cmele') return a.n === 1 ? (await g.wait, { call: { name: 'calculate', args: { expression: '1+1' } } }) : 'Rakamlar tamam.'
    return assert.fail(`unexpected ${a.kind} for ${a.who}`)
  })
  await send({ chatId, message: 'Bmele takvime, Cmele rakamlara baksın' }).done
  const work = (who: string) => asked.filter((a) => a.kind === 'work' && a.who === who)
  assert.deepEqual([...new Set(work('Bmele').map((a) => a.key))], [`${chatId}:${bmele.id}`])
  assert.deepEqual([...new Set(work('Cmele').map((a) => a.key))], [`${chatId}:${cmele.id}`])
  assert.ok(asked.filter((a) => a.kind === 'react').every((a) => a.key.startsWith(`${chatId}:react:`)), 'the quick reactions travel in lanes of their own too')
  // (a group still loaded on demand: the scheduling tools are at hand from the start since 2026-10-08)
  assert.ok(work('Bmele')[1].tools.includes('portfolio_buy'), 'the agent that loaded a tool group has it at its next step')
  assert.ok(work('Cmele').every((a) => !a.tools.includes('portfolio_buy')), 'and the other agent’s tool list did not change under it')
  assert.deepEqual(work('Cmele')[0].tools, work('Cmele')[1].tools)
})

await test('a discussion over the real route: what is looked up is talked over, each gives its position, and no answer is written', async () => {
  const chatId = await tableChat()
  fresh((a) => {
    if (a.kind === 'react') {
      if (a.told.includes('[The talk has run its course')) return a.who === 'Cmele' ? 'SAY: Tut — marj tek seferlik.' : 'SAY: Küçük artır.'
      if (a.told.includes('[The table is talking this through — round 1'))
        return (
          assert.ok(a.told.includes('Gelir +%86'), 'the finding that was brought is in front of everyone'),
          assert.ok(a.told.includes('[The talk on this so far — everything said, in order]\nThe user: AVGO’yu artıralım mı, konuşalım\n'), 'and so is everything said since it was asked'),
          assert.equal(a.effort, 'high', 'a round is thought through, not shot from the hip'),
          a.who === 'Cmele' ? 'SAY: Katılmıyorum: marjın yarısı tek seferlik gelir.' : 'PASS'
        )
      if (a.told.includes('[The table is talking this through — round 2')) return a.who === 'Ahmet' ? 'SAY: Cmele haklı olabilir; yine de küçük artırırım.' : 'PASS'
      if (a.told.includes('[The table is talking this through')) return 'PASS'
      return assert.equal(a.effort, 'low', 'a line is reacted to at once and lightly'), a.who === 'Ahmet' && a.told.includes('[Just said — react to this]\nThe user:') ? 'LEAD: AVGO artırılsın mı' : 'PASS'
    }
    if (a.kind === 'brief') return assert.ok(a.ins.includes('NEVER ask the user for something you or anyone at the table could look up')), { call: { name: 'lay_out_job', args: { title: 'AVGO artırılsın mı', why: 'karar', done: 'artır / tut / azalt', parts: [{ title: 'Son çeyrek', owner: 'Bmele' }], ends: 'discussion', say: 'Bmele rakamları getirsin, sonra konuşalım.' } } }
    if (a.kind === 'work') return assert.ok(a.task.includes('bring IT, whole and word for word') && a.task.includes('the table talks it over')), assert.equal(a.effort, 'high', 'work at a table is real work whatever the line looked like'), 'Gelir +%86, faaliyet marjı %54.'
    return assert.fail(`unexpected ${a.kind} for ${a.who}`)
  })
  const events = await send({ chatId, message: 'AVGO’yu artıralım mı, konuşalım' }).done
  const said = await lines(chatId)
  assert.deepEqual(said.slice(0, 5), ['USER: AVGO’yu artıralım mı, konuşalım', 'Ahmet: Bmele rakamları getirsin, sonra konuşalım.', 'Bmele: Gelir +%86, faaliyet marjı %54.', 'Cmele: Katılmıyorum: marjın yarısı tek seferlik gelir.', 'Ahmet: Cmele haklı olabilir; yine de küçük artırırım.'])
  assert.deepEqual(said.slice(5).sort(), ['Ahmet: Küçük artır.', 'Bmele: Küçük artır.', 'Cmele: Tut — marj tek seferlik.'])
  assert.ok(!asked.some((a) => a.kind === 'check' || a.kind === 'debrief' || a.task.includes('every part of the job is in')), 'nobody wrote it up, nobody read a write-up')
  assert.ok(events.some((e) => e.type === 'board' && e.job?.state === 'talking' && e.job.ends === 'discussion'))
  assert.equal((await lastJob(chatId))?.state, 'done')
})

await test('"özeti Cmele yazsın": the one the user named writes the answer once, and the lead reads it before it goes out', async () => {
  const chatId = await tableChat()
  fresh((a) => {
    if (a.kind === 'react') return a.who === 'Ahmet' && a.told.includes('[Just said — react to this]\nThe user:') ? 'LEAD: ACME özeti' : 'PASS'
    if (a.kind === 'brief') return { call: { name: 'lay_out_job', args: { title: 'ACME özeti', why: 'bilgi', done: 'iki satır', parts: [{ title: 'Haberler', owner: 'Bmele' }, { title: 'Rakamlar', owner: 'Ahmet' }], ends: 'answer', writer: 'Cmele', say: 'Bmele haberler, ben rakamlar; özeti Cmele yazar.' } } }
    if (a.kind === 'work') {
      if (a.task.includes('YOUR PART — part 1')) return 'Haber: yeni CFO.'
      if (a.task.includes('YOUR PART — part 2')) return 'Gelir 12,4 mlr $.'
      if (a.task.includes('The user asked that YOU write the answer')) return assert.equal(a.who, 'Cmele'), assert.ok(!a.tools.includes('return_part') && !a.tools.includes('add_part'), 'the writer does not change the plan'), assert.ok(a.task.includes('Ahmet leads the job and reads what you write')), 'ÖZET: yeni CFO; gelir 12,4 mlr $.'
    }
    if (a.kind === 'check') return assert.equal(a.who, 'Ahmet', 'the lead reads what someone else wrote'), 'OK'
    if (a.kind === 'debrief') return '-'
    return assert.fail(`unexpected ${a.kind} for ${a.who}: ${a.task.slice(0, 160)}`)
  })
  await send({ chatId, message: 'ACME’ye bakın, Ahmet dağıtsın, özeti Cmele yazsın' }).done
  const said = await lines(chatId)
  assert.equal(said[said.length - 1], 'Cmele[close]: ÖZET: yeni CFO; gelir 12,4 mlr $.')
  assert.equal(said.filter((l) => l.includes('[close]')).length, 1, 'one answer, written once')
  assert.equal(asked.filter((a) => a.kind === 'work').length, 3, 'two parts and one write-up: nobody wrote it a second time')
  assert.equal((await lastJob(chatId))?.state, 'done')
})

await test('a job is followed to its end over the real route: its part is in, the lead is asked what is next, lays the next step out, and the table goes on by itself', async () => {
  const chatId = await tableChat()
  let follow = 0
  fresh((a) => {
    if (a.kind === 'react') {
      if (a.told.includes('[Nothing is left on the board')) {
        assert.equal(a.who, 'Ahmet', 'whoever leads the table follows the job')
        assert.equal(a.effort, 'high', 'and thinks about it')
        assert.ok(a.told.includes('[The talk on this so far — everything said, in order]\nThe user: Bir şarkı yazın\n') && a.told.includes('Grup: Trabzonlu alternatif rock.'), 'with everything said and brought in front of it')
        return ++follow === 1 ? 'LEAD: Kıta ve nakarat yazılacak' : 'PASS'
      }
      return a.who === 'Ahmet' && a.told.includes('[Just said — react to this]\nThe user:') ? 'TAKE: Önce grubu araştırıp masaya anlatacağım' : 'PASS'
    }
    if (a.kind === 'brief')
      return (
        assert.ok(a.told.includes('[This job is under way — lay out its NEXT step]') && a.told.includes('What you said comes next: Kıta ve nakarat yazılacak') && a.told.includes('1. [done]'), `the lead lays out further, with the board in hand: ${a.told.slice(-400)}`),
        { call: { name: 'lay_out_job', args: { title: '', parts: [{ title: 'Kıta 1', owner: 'Bmele' }, { title: 'Nakarat', owner: 'Cmele' }], ends: 'answer', talks: false, say: 'Bmele kıta 1, Cmele nakarat.' } } }
      )
    if (a.kind === 'work') {
      if (a.task.includes('YOUR PART — part 1')) return 'Grup: Trabzonlu alternatif rock.'
      if (a.task.includes('YOUR PART — part 2')) return 'Kıta 1: dört satır.'
      if (a.task.includes('YOUR PART — part 3')) return 'Nakarat: dört satır.'
      if (a.task.includes('every part of the job is in')) return assert.ok(a.task.includes('is ALL of what the user asked for on the board?')), 'ŞARKI: kıta 1 + nakarat.'
    }
    if (a.kind === 'check') return 'OK'
    if (a.kind === 'debrief') return '-'
    return assert.fail(`unexpected ${a.kind} for ${a.who}: ${a.told.slice(0, 200)}`)
  })
  await send({ chatId, message: 'Bir şarkı yazın' }).done
  const said = await lines(chatId)
  assert.deepEqual(said.slice(0, 3), ['USER: Bir şarkı yazın', 'Ahmet: Grup: Trabzonlu alternatif rock.', 'Ahmet: Bmele kıta 1, Cmele nakarat.'])
  assert.equal(said[said.length - 1], 'Ahmet[close]: ŞARKI: kıta 1 + nakarat.')
  assert.equal(said.filter((l) => l.startsWith('USER:')).length, 1, 'the user wrote once')
  const job = (await lastJob(chatId))!
  assert.deepEqual(job.parts.map((p) => [p.n, p.state]), [[1, 'done'], [2, 'done'], [3, 'done']])
  assert.equal(job.state, 'done')
})

await test('layered: every agent is sent the SAME instructions and the same tools in front; what is its own — date, memory, who it is, its table — opens the conversation; nothing is lost', async () => {
  const script = (a: Asked): Reply => {
    if (a.kind === 'react') return a.told.includes('[Nothing is left on the board') ? 'PASS' : a.who === 'Ahmet' && a.told.includes('[Just said — react to this]\nThe user:') ? 'LEAD: iki parça' : 'PASS'
    if (a.kind === 'brief') return { call: { name: 'lay_out_job', args: { title: 'İki parça', parts: [{ title: 'Haber', owner: 'Bmele' }, { title: 'Rakam', owner: 'Cmele' }], ends: 'answer' } } }
    if (a.kind === 'work') return a.task.includes('every part of the job is in') ? 'SONUÇ.' : 'Bulgu.'
    return a.kind === 'check' ? 'OK' : '-'
  }
  // as it is sent today
  fresh(script)
  await send({ chatId: await tableChat(), message: 'iki parçalı işi yapın, Ahmet dağıtsın' }).done
  const classic = asked.find((a) => a.kind === 'work' && a.who === 'Bmele')!
  assert.ok(classic.ins.includes('You are **Bmele**') && classic.opens.role === 'user')
  // in two layers
  await db.saveSettings(U, { promptLayout: 'layered' })
  try {
    fresh(script)
    await send({ chatId: await tableChat(), message: 'iki parçalı işi yapın, Ahmet dağıtsın' }).done
    const work = (who: string) => asked.find((a) => a.kind === 'work' && a.who === who)!
    const [b, c, lead] = [work('Bmele'), work('Cmele'), work('Ahmet')]
    assert.equal(b.ins, c.ins, 'two agents: the very same instructions')
    assert.equal(b.ins, lead.ins, 'and the lead’s too')
    for (const gone of ['You are **', 'Today is 20', '# Account memory', '## You are at a table']) assert.ok(!b.ins.includes(gone), `still in the shared part: ${gone}`)
    assert.ok(b.ins.includes('given in the FIRST message of the conversation'))
    assert.equal(b.opens.role, 'system')
    assert.ok(b.opens.text.startsWith('[Your standing context') && b.opens.text.includes('# Today\nToday is 20') && b.opens.text.includes('# Account memory') && b.opens.text.includes('You are **Bmele**') && b.opens.text.includes('## You are at a table'))
    assert.ok(c.opens.text.includes('You are **Cmele**') && !c.opens.text.includes('You are **Bmele**'))
    assert.deepEqual(b.tools, c.tools, 'the same tools, in the same order')
    assert.deepEqual(lead.tools.slice(0, b.tools.length), b.tools, 'what only the lead has comes after what all share')
    assert.ok(lead.tools.length > b.tools.length && lead.tools.includes('add_part') && !b.tools.includes('add_part'))
    // nothing was lost on the way: every paragraph that was sent before is sent now, in one layer or the other
    const now = `${b.ins}\n\n${b.opens.text}`
    const lost = classic.ins.split('\n\n').filter((p) => p.trim() && !p.includes('Today is 20') && !now.includes(p))
    assert.deepEqual(lost, [], `paragraphs missing: ${lost.map((p) => p.slice(0, 80)).join(' | ')}`)
  } finally {
    await db.saveSettings(U, { promptLayout: 'classic' })
  }
})

console.log('\n── any conversation with several agents is a table ──')

await test('a temporary chat with two agents in it works the same way — and keeps no rules and no notes', async () => {
  fresh((a) => {
    if (a.ins.includes('2-5 word title')) return 'Temp Table'
    if (a.kind === 'react') {
      assert.ok(a.ins.includes('a temporary chat the user brought several of their agents into'), 'it is told what kind of table this is')
      assert.ok(!a.ins.includes("You keep this table's standing rules"), 'nobody keeps rules for a chat that is gone tomorrow')
      if (a.told.includes('[Just said — react to this]\nThe user: selam')) return `SAY: Selam, ${a.who}.`
      return a.who === 'Ahmet' && a.told.includes('[Just said — react to this]\nThe user:') ? 'LEAD: kısa rapor\nRULES: this must not be kept' : 'PASS'
    }
    if (a.kind === 'brief') return { call: { name: 'lay_out_job', args: { title: 'Kısa rapor', why: 'bakmak için', done: 'iki satır', parts: [{ title: 'Rakam', owner: 'Cmele' }, { title: 'Yorum', owner: 'Ahmet', needs: [1] }], say: '@Cmele rakam sende.' } } }
    if (a.kind === 'work') {
      assert.ok(a.ins.includes('## This is a temporary chat') && a.ins.includes('## You are at a table: this temporary chat'), 'the turn of work knows it is temporary, and a table')
      return a.task.includes('every part of the job is in') ? 'SONUÇ: tamam.' : `${a.who} bitti`
    }
    if (a.kind === 'check') return 'OK'
    return assert.fail(`unexpected ${a.kind} for ${a.who}`)
  })
  const hi = await send({ temp: true, tempWith: [ahmet.id, cmele.id], workspaceId: ws.id, message: 'selam' }).done
  const first = hi.find((e) => e.type === 'room')
  const chatId = first?.type === 'room' ? first.chatId : ''
  assert.ok(chatId)
  assert.deepEqual((await chatPlace(chatId)).tempWith, [ahmet.id, cmele.id])
  assert.deepEqual((await lines(chatId)).sort(), ['Ahmet: Selam, Ahmet.', 'Cmele: Selam, Cmele.', 'USER: selam'])
  await send({ chatId, message: 'ikiniz kısa bir rapor çıkarın' }).done
  assert.deepEqual((await lines(chatId)).slice(3), ['USER: ikiniz kısa bir rapor çıkarın', 'Ahmet: @Cmele rakam sende.', 'Cmele[part 1]: Cmele bitti', 'Ahmet[part 2]: Ahmet bitti', 'Ahmet[close]: SONUÇ: tamam.'])
  assert.equal((await lastJob(chatId))?.state, 'done')
  assert.ok(!asked.some((a) => a.kind === 'debrief'), 'nothing is noted for next time: there is no next time')
  assert.notEqual((await pool.query(`SELECT rules FROM agent_groups WHERE id = $1`, [group.id])).rows[0].rules, 'this must not be kept')
})

await test('a temporary chat with one agent in it is that agent answering, as before', async () => {
  fresh((a) => (a.ins.includes('2-5 word title') ? 'Solo Temp' : (assert.equal(a.kind, 'answer'), 'Buradayım.')))
  const events = await send({ temp: true, tempWith: [bmele.id], workspaceId: ws.id, message: 'orada mısın' }).done
  assert.ok(events.some((e) => e.type === 'start' && e.agent?.name === 'Bmele'))
  assert.ok(!events.some((e) => e.type === 'room' || e.type === 'board'))
})

console.log('\n── after a restart ──')

await test('a job in the middle of being worked is taken up from its board when the server starts', async () => {
  const chatId = await tableChat()
  const t = Date.now()
  await db.addMessage({ id: `m-${t}`, chatId, role: 'user', content: 'ACME raporu', createdAt: t })
  const part = (n: number, owner: string, state: 'done' | 'working' | 'open', needs: string[] = []) => ({ id: `p${n}`, n, title: `Parça ${n}`, owner, needs, state, ...(state === 'done' ? { result: 'Parça 1 bitmişti.' } : {}), returns: 0, runs: 0, fails: 0, updatedAt: t })
  await saveJob(chatId, U, { id: `job-${t}`, state: 'working', title: 'ACME raporu', why: '', done: '', limits: '', lead: ahmet.id, decides: 'the user', checker: null, briefed: true, parts: [part(1, bmele.id, 'done'), part(2, cmele.id, 'working'), part(3, ahmet.id, 'open', ['p1', 'p2'])], checks: 0, stuck: 0, replans: 0, fails: 0, talk: 0, asked: ['ACME raporu'], createdAt: t, updatedAt: t })
  fresh((a) => {
    if (a.kind === 'work') return a.task.includes('every part of the job is in') ? 'SONUÇ' : `${a.who} bitirdi`
    if (a.kind === 'check') return 'OK'
    if (a.kind === 'debrief') return '—'
    return assert.fail(`unexpected ${a.kind}`)
  })
  assert.equal(await resumeTables(), 1)
  await until(async () => (await lastJob(chatId))?.state === 'done', 'the job was finished')
  await getGeneration(chatId)?.done
  assert.deepEqual((await lines(chatId)).slice(1), ['Cmele[part 2]: Cmele bitirdi', 'Ahmet[part 3]: Ahmet bitirdi', 'Ahmet[close]: SONUÇ'])
  assert.ok(!asked.some((a) => a.who === 'Bmele' && a.kind === 'work'), 'what was done was not done again')
  assert.equal(await resumeTables(), 0, 'nothing is left in the middle')
})

console.log('\n── one agent, and the composer that never locks ──')

await test('a line written while one agent is answering is taken into that answer at its next step', async () => {
  const c = await db.createChat('Solo test', null, ahmet.id, U)
  const g = gate()
  fresh(async (a) => {
    assert.equal(a.kind, 'answer')
    if (a.n === 1) return await g.wait, { call: { name: 'calculate', args: { expression: '6*7' } } }
    return assert.ok(a.all.includes('[The user added this while you were working — take it into account from here on]\nsonucu ikiyle çarp'), `it was told: ${a.all.slice(-400)}`), '84'
  })
  const first = send({ chatId: c.id, message: '6 çarpı 7 kaç' })
  await until(() => asked.length === 1, 'the agent is answering')
  const second = send({ chatId: c.id, message: 'sonucu ikiyle çarp' })
  await until(async () => (await db.listMessages(c.id)).length === 2, 'the line was kept at once')
  g.open()
  await Promise.all([first.done, second.done])
  assert.deepEqual(await lines(c.id), ['USER: 6 çarpı 7 kaç', 'USER: sonucu ikiyle çarp', 'Ahmet: 84'])
  assert.equal(asked.length, 2, 'one answer, with the new line in it — not two')
  assert.ok(second.events.some((e) => e.type === 'message'), 'the second sender saw the answer arrive')
})

await test('a line that comes too late for the answer being written is answered next, by itself', async () => {
  const c = await db.createChat('Solo test 2', null, ahmet.id, U)
  const g = gate()
  // (an answer of an answer's length: a real job answered in one short sentence and no tool is taken for the "on it" line — run.ts)
  const FIRST = 'İlk cevap. ' + 'Gerekçesi şu, rakamlarıyla birlikte. '.repeat(9).trim()
  fresh(async (a) => {
    if (a.n === 1) return await g.wait, FIRST
    return assert.ok(a.all.trimEnd().includes('İlk cevap.') && a.all.indexOf('İlk cevap.') < a.all.lastIndexOf('bir şey daha'), 'the late line comes after its own first answer'), assert.equal(a.all.split('bir şey daha').length - 1 <= 2, true, 'and is not told twice'), 'İkinci cevap.'
  })
  const first = send({ chatId: c.id, message: 'ilk soru' })
  await until(() => asked.length === 1, 'answering')
  const second = send({ chatId: c.id, message: 'bir şey daha' })
  await until(async () => (await db.listMessages(c.id)).length === 2, 'kept')
  g.open()
  await Promise.all([first.done, second.done])
  assert.deepEqual(await lines(c.id), ['USER: ilk soru', 'USER: bir şey daha', `Ahmet: ${FIRST}`, 'Ahmet: İkinci cevap.'])
})

await test('two agents have one talk for a conversation: what is written later continues what was written before', async () => {
  const c = await db.createChat('Wire test', null, ahmet.id, U)
  fresh((a) => {
    if (a.kind === 'nested') return a.n === 1 ? 'Selam Ahmet.' : (assert.ok(a.all.includes('selam de') && a.all.includes('Selam Ahmet.'), 'the one written to has what the two said before'), 'İyiyim.')
    if (a.told.includes('selam')) return a.n === 1 ? { call: { name: 'message_agent', args: { agent: 'Bmele', message: 'Ahmet selam de diyor' } } } : 'Bmele selam söyledi.'
    return asked.filter((x) => x.kind === 'answer' && x.told.includes('ne haber')).length === 1 ? { call: { name: 'message_agent', args: { agent: 'Bmele', message: 'ne haber' } } } : 'Bmele iyiymiş.'
  })
  await send({ chatId: c.id, message: 'Bmele’ye selam de' }).done
  await send({ chatId: c.id, message: 'ne haber de' }).done
  const wires = await pool.query(`SELECT id, wire FROM chats WHERE user_id = $1 AND wire IS NOT NULL AND project_id = $2`, [U, bmele.id])
  const mine = wires.rows.filter((r) => JSON.parse(r.wire).origin === c.id)
  assert.equal(mine.length, 1, 'one talk, not one for every message')
  assert.deepEqual((await chatPlace(mine[0].id)).wire, { from: ahmet.id, to: bmele.id, origin: c.id })
  assert.deepEqual((await db.listMessages(mine[0].id)).map((m: ChatMessage) => m.content), ['Ahmet selam de diyor', 'Selam Ahmet.', 'ne haber', 'İyiyim.'])
})

await test('a conversation with the main agent is untouched by any of this', async () => {
  const c = await db.createChat('Main test', null, main.id, U)
  fresh((a) => (assert.equal(a.kind, 'answer'), 'Buradayım.'))
  const events = await send({ chatId: c.id, message: 'orada mısın' }).done
  assert.ok(events.some((e) => e.type === 'text' && e.delta === 'Buradayım.'), 'a single agent’s answer is still written out as it comes')
  assert.deepEqual((await lines(c.id)).map((l) => l.replace(/^[^:]+: /, '')), ['orada mısın', 'Buradayım.'])
})

await test('a conversation keeps its level of thinking: small talk after real work does not drop it (that would read the whole conversation again, twice)', async () => {
  const c = await db.createChat('Effort test', null, main.id, U)
  // (the real question gets an answer of an answer's length: one short sentence and no tool would be taken for the "on it" line)
  fresh((a) => (a.told.includes('AAPL') ? 'AAPL: gelir arttı, marj daraldı. ' + 'Kalem kalem karşılaştırma ve gerekçe burada. '.repeat(8) : 'Tamam.'))
  await send({ chatId: c.id, message: 'selam' }).done
  await send({ chatId: c.id, message: 'AAPL son çeyrek gelirini bilanço kalemleriyle karşılaştır ve marjdaki değişimi açıkla' }).done
  await send({ chatId: c.id, message: 'teşekkürler' }).done
  await send({ chatId: c.id, message: 'tamam' }).done
  const sent = asked.filter((a) => a.kind === 'answer')
  assert.equal(sent.length, 4)
  assert.notEqual(sent[0].effort, 'high', 'a greeting that opens a conversation is answered lightly')
  assert.deepEqual(sent.slice(1).map((a) => a.effort), ['high', 'high', 'high'])
  assert.deepEqual(sent.slice(1).map((a) => a.tools.join()), [sent[1].tools.join(), sent[1].tools.join(), sent[1].tools.join()], 'and with the level, the tool list stays as it was')
  assert.equal(sent[2].ins, sent[1].ins, 'the instructions too: nothing in front of the conversation changed')
})

await wipe()
__setGrokScript(null)
console.log(`\n✓ ${passed} passed\n`)
await pool.end()
process.exit(0)
