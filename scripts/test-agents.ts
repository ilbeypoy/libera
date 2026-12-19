/**
 * The agents structure on the real database: workspaces, agents (project rows), folders, group chats,
 * where a conversation belongs, paged loading, search, temporary chats, routines, the persona an agent
 * is given, and the HTTP routes. No model is called. Run: npx tsx scripts/test-agents.ts
 */
import assert from 'node:assert/strict'
import { Hono } from 'hono'
import { nanoid } from 'nanoid'
import * as db from '../server/db'
import { pool } from '../server/lib/pg'
import {
  TEMP_TTL_MS,
  chatPlace,
  createAgent,
  createFolder,
  createGroup,
  createWorkspace,
  getAgent,
  initAgentsDb,
  listAgentChats,
  listAgents,
  listFolders,
  listGroups,
  listTempChats,
  listWorkspaces,
  mainAgent,
  messagesPage,
  patchAgent,
  purgeTempChats,
  removeAgent,
  removeFolder,
  removeGroup,
  removeWorkspace,
  resolveWorkspace,
  searchAgentChats,
  setChatPlace,
  setUnread,
  taskAgent,
} from '../server/lib/agents/db'
import { personaForChat, personaInstructions, personaOf } from '../server/lib/agents/persona'
import { renderMemory } from '../server/ai/system-prompt'
import { plainText } from '../shared/plain'
import { executeLocalTool } from '../server/ai/tools'
import { agents as agentsRoute } from '../server/routes/agents'
import { chats as chatsRoute } from '../server/routes/chats'
import { memory as memoryRoute } from '../server/routes/memory'

const U = 'ag-test-user'
const V = 'ag-test-other'
const R = 'ag-test-race'
let passed = 0
const test = async (name: string, fn: () => Promise<void> | void) => {
  try {
    await fn()
    passed++
    console.log(`  ✓ ${name}`)
  } catch (e) {
    console.error(`  ✗ ${name}`)
    throw e
  }
}

async function wipe() {
  for (const u of [U, V, R]) {
    const chats = await pool.query(`SELECT id FROM chats WHERE user_id = $1`, [u])
    for (const c of chats.rows) await pool.query(`DELETE FROM messages WHERE chat_id = $1`, [c.id])
    for (const t of ['chats', 'projects', 'memory', 'workspaces', 'agent_folders', 'agent_groups', 'tasks']) await pool.query(`DELETE FROM ${t} WHERE user_id = $1`, [u])
  }
}

const say = (chatId: string, role: 'user' | 'assistant', content: string, at: number, meta?: Record<string, unknown>) => db.addMessage({ id: nanoid(), chatId, role, content, meta: meta as never, createdAt: at })

async function main() {
  await db.initDb()
  await initAgentsDb()
  await initAgentsDb() // twice: every statement is "if not exists"
  await wipe()

  let wsId = ''
  let mainId = ''
  await test('the first look makes the default workspace and its main agent, once', async () => {
    const ws = await listWorkspaces(U)
    assert.equal(ws.length, 1)
    assert.equal(ws[0].brokers, true)
    wsId = ws[0].id
    const a = await listAgents(U)
    assert.equal(a.length, 1)
    assert.equal(a[0].main, true)
    mainId = a[0].id
    assert.equal((await listAgents(U)).length, 1)
    assert.equal((await listWorkspaces(U)).length, 1)
    assert.equal((await mainAgent(U))?.id, mainId)
  })

  let ahmet = ''
  let reser = ''
  await test('an agent is a project row with a face, a label and a description', async () => {
    const a = await createAgent(U, wsId, { name: 'Ahmet', label: 'Ana çalışan', description: 'Karar verir.', palette: 'aether' })
    ahmet = a.id
    assert.equal(a.palette, 'aether')
    assert.equal(a.description, 'Karar verir.')
    assert.equal(a.workspaceId, wsId)
    const p = await db.getProject(a.id)
    assert.equal(p?.name, 'Ahmet')
    assert.equal(p?.instructions, 'Karar verir.')
    reser = (await createAgent(U, wsId, { name: 'ReSerCer', label: 'Araştırma', description: 'Kaynak okur.', palette: 'nonsense' })).id
    assert.equal((await getAgent(U, reser))?.palette, 'rune') // an unknown face falls back
    assert.equal(await getAgent(V, ahmet), null) // never another user's
  })

  await test('patching: name, label, description, pin, hide', async () => {
    const a = await patchAgent(U, ahmet, { label: 'Lider', pinned: true, hidden: false, description: 'Karar verir, işi dağıtır.' })
    assert.equal(a?.label, 'Lider')
    assert.equal(a?.pinned, true)
    assert.equal(a?.description, 'Karar verir, işi dağıtır.')
    assert.equal(await patchAgent(V, ahmet, { name: 'x' }), null)
  })

  await test('a folder only tidies: agents go in, and come back out when it is disbanded', async () => {
    const f = await createFolder(U, wsId, 'Ameleler', [reser])
    let folders = await listFolders(U)
    assert.deepEqual(folders.map((x) => [x.name, x.members]), [['Ameleler', [reser]]])
    assert.equal((await getAgent(U, reser))?.folderId, f)
    await removeFolder(U, f)
    folders = await listFolders(U)
    assert.equal(folders.length, 0)
    assert.equal((await getAgent(U, reser))?.folderId, null)
    assert.ok(await getAgent(U, reser)) // the agent itself is untouched
  })

  let gid = ''
  await test('a group chat holds members; a removed agent leaves it', async () => {
    const g = await createGroup(U, wsId, 'Çete', [ahmet, reser])
    gid = g.id
    assert.deepEqual((await listGroups(U))[0].members, [ahmet, reser])
    const temp = await createAgent(U, wsId, { name: 'Geçici' })
    await createGroup(U, wsId, 'İkili', [ahmet, temp.id])
    assert.equal(await removeAgent(U, temp.id), true)
    assert.deepEqual((await listGroups(U)).find((x) => x.name === 'İkili')?.members, [ahmet])
    assert.equal(await getAgent(U, temp.id), null)
    assert.ok(await db.getProject(temp.id)) // put away, not destroyed
    assert.equal(await removeAgent(U, mainId), false) // the main agent stays
  })

  let old = ''
  let mine = ''
  await test('conversations: the main agent owns the ones from before agents; each agent owns its own', async () => {
    old = (await db.createChat('Eski sohbet', null, null, U)).id
    mine = (await db.createChat('Ahmet ile', null, ahmet, U)).id
    const grp = (await db.createChat('Grup sohbeti', null, null, U)).id
    await setChatPlace(grp, { groupId: gid })
    const tmp = (await db.createChat('Geçici', null, null, U)).id
    await setChatPlace(tmp, { temp: true, tempWith: [ahmet] })
    const main = (await mainAgent(U))!
    assert.deepEqual((await listAgentChats(U, main)).map((c) => c.id), [old])
    assert.deepEqual((await listAgentChats(U, (await getAgent(U, ahmet))!)).map((c) => c.id), [mine])
    assert.deepEqual((await listTempChats(U, wsId, true)).map((c) => c.id), [tmp])
    assert.deepEqual((await chatPlace(tmp)).tempWith, [ahmet])
    assert.equal((await db.getChat(grp))?.groupId, gid)
  })

  await test('who answers: the agent of the conversation, the main agent for an old one, nobody for a room', async () => {
    const a = await personaForChat(U, mine)
    assert.equal(a.persona?.name, 'Ahmet')
    assert.deepEqual(a.persona?.team.map((t) => t.name).sort(), ['Libera', 'ReSerCer'])
    assert.equal((await personaForChat(U, old)).persona?.id, mainId)
    const tmp = (await listTempChats(U, wsId, true))[0]
    assert.equal((await personaForChat(U, tmp.id)).persona, null)
  })

  await test('what an agent is told: who it is, its own memory, its team — and less when nobody is watching', async () => {
    const p = await personaOf(U, (await getAgent(U, ahmet))!)
    const full = personaInstructions(p, '- kural: stop başa baş')
    assert.match(full, /You are \*\*Ahmet\*\* \(Lider\)/)
    assert.match(full, /Karar verir, işi dağıtır\./)
    assert.match(full, /stop başa baş/)
    assert.match(full, /message_agent/)
    assert.match(full, /ONE short sentence/)
    const auto = personaInstructions(p, '', { auto: true })
    assert.doesNotMatch(auto, /ONE short sentence/)
    const temp = personaInstructions(p, '', { temp: true })
    assert.match(temp, /temporary chat/)
    assert.doesNotMatch(temp, /message_agent/)
    const room = personaInstructions(await personaOf(U, (await getAgent(U, ahmet))!, { name: 'Çete', members: ['ReSerCer'] }), '')
    assert.match(room, /group chat "Çete"/)
    assert.match(room, /Work is done out of sight and its result is said/)
    assert.match(room, /Only the one who leads a job changes its plan/)
    assert.doesNotMatch(room, /ONE short sentence/, 'at a table nobody announces that it is starting')
    assert.doesNotMatch(personaInstructions(p, '', { nested: true }), /hand|message_agent`/)
  })

  await test('a long conversation comes in pieces, newest first', async () => {
    const t0 = Date.now() - 100_000
    for (let i = 0; i < 95; i++) await say(mine, i % 2 ? 'assistant' : 'user', `mesaj ${i}`, t0 + i * 10)
    const first = await messagesPage(mine, null, 40)
    assert.equal(first.messages.length, 40)
    assert.equal(first.more, true)
    assert.equal(first.messages[39].content, 'mesaj 94')
    const second = await messagesPage(mine, first.messages[0].createdAt, 40)
    assert.equal(second.messages[39].content, 'mesaj 54')
    const third = await messagesPage(mine, second.messages[0].createdAt, 40)
    assert.equal(third.messages.length, 15)
    assert.equal(third.more, false)
    assert.equal(third.messages[0].content, 'mesaj 0')
  })

  await test('search finds words said, and titles, in that agent only', async () => {
    await say(old, 'assistant', 'Temettü takvimi: KO ayın 15’inde ödüyor.', Date.now())
    const main = (await mainAgent(U))!
    assert.equal((await searchAgentChats(U, main, 'temettü')).length, 1)
    assert.match((await searchAgentChats(U, main, 'temettü'))[0].snippet, /Temettü takvimi/)
    assert.equal((await searchAgentChats(U, (await getAgent(U, ahmet))!, 'temettü')).length, 0)
    assert.equal((await searchAgentChats(U, (await getAgent(U, ahmet))!, 'ahmet ile'))[0].chatId, mine)
  })

  await test('an unopened answer marks its agent', async () => {
    await setUnread(mine, true)
    const list = await listAgents(U)
    assert.equal(list.find((a) => a.id === ahmet)?.unread, true)
    assert.equal(list.find((a) => a.id === reser)?.unread, false)
    await setUnread(mine, false)
    assert.equal((await listAgents(U)).find((a) => a.id === ahmet)?.unread, false)
  })

  await test('temporary chats are gone after a day; nothing else is', async () => {
    const tmp = (await listTempChats(U, wsId, true))[0].id
    await pool.query(`UPDATE chats SET updated_at = $1 WHERE id = $2`, [Date.now() - TEMP_TTL_MS - 1000, tmp])
    await pool.query(`UPDATE chats SET updated_at = $1 WHERE id = $2`, [Date.now() - TEMP_TTL_MS * 5, old])
    assert.equal((await listTempChats(U, wsId, true)).length, 0)
    assert.ok((await purgeTempChats()) >= 1)
    assert.equal(await db.getChat(tmp), null)
    assert.ok(await db.getChat(old))
  })

  await test('a temporary chat keeps nothing: memory and routines are refused', async () => {
    const out = await executeLocalTool('remember', JSON.stringify({ label: 'preference:x', value: 'y' }), { userId: U, temp: true })
    assert.equal((out.output as { ok: boolean }).ok, false)
    assert.equal(out.event.status, 'error')
    assert.equal((await db.listMemory(U, 'global')).length, 0)
    assert.equal((await executeLocalTool('schedule_create', '{}', { userId: U, temp: true })).event.status, 'error')
  })

  await test('agent tools: no team, no stranger, no passing on, no leaving a temporary chat', async () => {
    const p = await personaOf(U, (await getAgent(U, ahmet))!)
    const err = async (ctx: Record<string, unknown>, agent = 'ReSerCer') => ((await executeLocalTool('message_agent', JSON.stringify({ agent, message: 'bak' }), { userId: U, ...ctx })).output as { error: string }).error
    assert.match(await err({}), /only an agent/)
    assert.match(await err({ agent: p, nested: true }), /do not pass the work on/)
    assert.match(await err({ agent: p, temp: true }), /temporary chat/)
    assert.match(await err({ agent: p }, 'Yabancı'), /no agent called/)
  })

  await test('shared memory: a topic rides along by name only; one put aside is left out', async () => {
    await db.rememberMemory(U, 'global', null, 'preference', 'preference:language', 'Türkçe ve kısa')
    const long = `Bir strateji: haftanın en düşüğü önceki 12 haftanın altındaysa dip oluşur.\n${'Ayrıntı. '.repeat(80)}`
    const topic = await db.rememberMemory(U, 'global', null, 'topic', 'NDX dip takibi', long)
    await db.rememberMemory(U, 'global', null, 'topic', 'Temettü', 'Temettüler nakitte birikir.')
    let text = renderMemory(await db.listMemory(U, 'global'))
    assert.match(text, /preference:language: Türkçe ve kısa/)
    assert.match(text, /NDX dip takibi: Bir strateji.*recall_topic/)
    assert.doesNotMatch(text, /Ayrıntı\. Ayrıntı\./)
    assert.match(text, /Temettü: Temettüler nakitte birikir\./) // a short one is shown whole
    const read = await executeLocalTool('recall_topic', JSON.stringify({ name: 'ndx dip' }), { userId: U })
    assert.match((read.output as { text: string }).text, /Ayrıntı\. Ayrıntı\./)
    await db.patchMemory(U, topic.id, { off: true })
    text = renderMemory(await db.listMemory(U, 'global'))
    assert.doesNotMatch(text, /NDX dip takibi/)
    assert.equal((await executeLocalTool('recall_topic', JSON.stringify({ name: 'ndx dip' }), { userId: U })).event.status, 'error')
    assert.equal(await db.patchMemory(V, topic.id, { off: false }), null)
  })

  await test('workspaces: a second one starts empty, keeps its own agents, and can be put away', async () => {
    const w = await createWorkspace(U, 'Aile bütçesi', 'linear-gradient(red, blue)', false)
    assert.equal((await resolveWorkspace(U, w.id)).brokers, false)
    assert.equal((await listAgents(U, w.id)).length, 0) // no main agent is forced into it
    const kasa = await createAgent(U, w.id, { name: 'Kasa' })
    assert.deepEqual((await listAgents(U, w.id)).map((a) => a.name), ['Kasa'])
    assert.ok(!(await listAgents(U)).some((a) => a.name === 'Kasa'))
    assert.equal((await resolveWorkspace(U, 'someone-elses')).id, wsId) // an unknown id falls back to one's own
    assert.equal(await removeWorkspace(U, wsId), false) // the first one stays
    assert.equal(await removeWorkspace(U, w.id), true)
    assert.equal((await listWorkspaces(U)).length, 1)
    assert.equal(await getAgent(U, kasa.id), null)
    assert.ok(await db.getProject(kasa.id)) // kept in the database
  })

  // The routes, as a signed-in user.
  const as = (userId: string) => {
    const app = new Hono()
    app.use('*', async (c, next) => {
      c.set('user' as never, { id: userId, username: userId, name: userId, role: 'user', maxFiles: 10 } as never)
      await next()
    })
    app.route('/agents', agentsRoute)
    app.route('/chats', chatsRoute)
    app.route('/memory', memoryRoute)
    return app
  }
  const call = async (app: Hono, method: string, path: string, body?: unknown) => {
    const res = await app.request(path, { method, headers: body ? { 'content-type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined })
    return { status: res.status, json: (await res.json()) as any } // eslint-disable-line @typescript-eslint/no-explicit-any
  }

  await test('routes: the overview, making and changing, and never another user’s', async () => {
    const me = as(U)
    const other = as(V)
    const o = await call(me, 'GET', '/agents')
    assert.equal(o.status, 200)
    assert.deepEqual(o.json.agents.map((a: { name: string }) => a.name).sort(), ['Ahmet', 'Libera', 'ReSerCer'])
    assert.equal(o.json.groups.length, 2)
    assert.equal((await call(me, 'POST', '/agents', { name: 'Ahmet' })).status, 409) // one name once
    assert.equal((await call(me, 'POST', '/agents', { name: '  ' })).status, 400)
    const made = await call(me, 'POST', '/agents', { name: 'Asistan', label: 'Takvim', description: 'Rutinleri tutar.', palette: 'theo' })
    assert.equal(made.json.palette, 'theo')
    assert.equal((await call(other, 'PATCH', `/agents/${made.json.id}`, { name: 'Çalındı' })).status, 404)
    assert.equal((await call(other, 'GET', `/agents/${made.json.id}/chats`)).status, 404)
    assert.equal((await call(other, 'DELETE', `/agents/${made.json.id}`)).status, 409)
    assert.equal((await getAgent(U, made.json.id))?.name, 'Asistan')
    const f = await call(me, 'POST', '/agents/folders', { name: 'Yardımcılar', members: [made.json.id, 'not-mine'] })
    assert.deepEqual((await call(me, 'GET', '/agents')).json.folders.find((x: { id: string }) => x.id === f.json.id).members, [made.json.id])
    const g = await call(me, 'POST', '/agents/groups', { name: 'Üçlü', members: [ahmet, reser, 'not-mine'] })
    assert.deepEqual(g.json.members, [ahmet, reser])
    assert.deepEqual((await call(me, 'PATCH', `/agents/groups/${g.json.id}`, { members: [ahmet] })).json.members, [ahmet])
    assert.equal((await call(other, 'PATCH', `/agents/groups/${g.json.id}`, { name: 'x' })).status, 404)
    assert.equal((await call(me, 'DELETE', `/agents/${mainId}`)).status, 409)
    assert.equal((await call(me, 'DELETE', `/agents/${made.json.id}`)).status, 200)
    // the other user's own overview is their own, with their own main agent
    const theirs = await call(other, 'GET', '/agents')
    assert.deepEqual(theirs.json.agents.map((a: { name: string }) => a.name), ['Libera'])
  })

  await test('routes: a conversation in pieces, opening it clears its mark; memory by hand', async () => {
    const me = as(U)
    await setUnread(mine, true)
    const page = await call(me, 'GET', `/chats/${mine}?limit=40`)
    assert.equal(page.json.messages.length, 40)
    assert.equal(page.json.more, true)
    assert.equal((await db.getChat(mine))?.unread, false)
    const whole = await call(me, 'GET', `/chats/${mine}`) // the screens from before agents still get all of it
    assert.equal(whole.json.messages.length, 95)
    assert.equal((await call(as(V), 'GET', `/chats/${mine}?limit=40`)).status, 404)
    const chats = await call(me, 'GET', `/agents/${ahmet}/chats`)
    assert.equal(chats.json[0].id, mine)
    assert.equal(chats.json[0].preview, 'mesaj 93')
    const t = await call(me, 'POST', '/memory', { scope: 'global', kind: 'topic', label: 'Dolar alım planı', value: 'Maaşın yüzde 22’si.' })
    assert.equal(t.json.kind, 'topic')
    const e = await call(me, 'PATCH', `/memory/${t.json.id}`, { value: 'Maaşın yüzde 25’i.', off: true })
    assert.equal(e.json.off, true)
    assert.equal(e.json.value, 'Maaşın yüzde 25’i.')
    assert.equal((await call(as(V), 'PATCH', `/memory/${t.json.id}`, { off: false })).status, 404)
  })

  await test('routines are the tasks that wake an agent in its conversation', async () => {
    await db.createTask({ userId: U, title: 'Her sabah bilanço takvimi', instructions: 'Takvime bak.', schedule: { kind: 'daily', times: ['08:06'], tz: 'Europe/Istanbul' } as never, action: 'ai', runIn: 'chat', chatId: mine, notify: 'auto', createdBy: 'ai', nextRunAt: Date.now() + 3600_000 } as never)
    await db.createTask({ userId: U, title: 'Eski hatırlatma', instructions: 'Hatırlat.', schedule: { kind: 'daily', times: ['09:00'], tz: 'Europe/Istanbul' } as never, action: 'ai', runIn: 'chat', chatId: old, notify: 'auto', createdBy: 'user', nextRunAt: Date.now() + 3600_000 } as never)
    const r = (await call(as(U), 'GET', '/agents/routines')).json as { name: string; agentId: string; when: string }[]
    assert.equal(r.find((x) => x.name === 'Her sabah bilanço takvimi')?.agentId, ahmet)
    assert.equal(r.find((x) => x.name === 'Eski hatırlatma')?.agentId, mainId)
    assert.ok(r[0].when.length > 0)
  })

  await test('an agent sets the team up when asked: re-labels, re-describes, makes a new one', async () => {
    const me = (await getAgent(U, ahmet))!
    const ctx = { userId: U, agent: await personaOf(U, me) }
    type Out = { ok: boolean; error?: string; agentId?: string; changed?: string[] }
    const run = async (name: string, args: Record<string, unknown>, c: Record<string, unknown> = ctx) => (await executeLocalTool(name, JSON.stringify(args), c as never)).output as Out
    const other = (await listAgents(U)).find((a) => a.id !== ahmet && !a.main)!
    const r = await run('update_agent', { agent: other.name, label: 'Kurye', description: 'Emir kartlarını hazırlar.' })
    assert.equal(r.ok, true)
    assert.deepEqual(r.changed?.sort(), ['description', 'label'])
    const now = (await getAgent(U, other.id))!
    assert.equal(now.label, 'Kurye')
    assert.equal(now.description, 'Emir kartlarını hazırlar.')
    // itself, by "me"
    assert.equal((await run('update_agent', { agent: 'me', label: 'Şef' })).ok, true)
    assert.equal((await getAgent(U, ahmet))!.label, 'Şef')
    // nothing to change, an agent that is not there, a name already taken
    assert.match((await run('update_agent', { agent: 'me', label: 'Şef' })).error!, /nothing to change/)
    assert.match((await run('update_agent', { agent: 'Yok', label: 'x' })).error!, /no agent called/)
    assert.match((await run('update_agent', { agent: other.name, name: me.name })).error!, /already an agent/)
    // a new one
    const made = await run('create_agent', { name: 'Muhasip', label: 'Muhasebe', description: 'Giderleri toplar.' })
    assert.equal(made.ok, true)
    assert.equal((await getAgent(U, made.agentId!))!.description, 'Giderleri toplar.')
    assert.match((await run('create_agent', { name: 'Muhasip', description: 'x' })).error!, /already an agent/)
    // never on another agent's word, never in a temporary chat
    assert.match((await run('update_agent', { agent: 'me', label: 'x' }, { ...ctx, nested: true })).error!, /only when the user asks/)
    assert.match((await run('create_agent', { name: 'Gizli', description: 'x' }, { ...ctx, temp: true })).error!, /temporary chat/)
    await removeAgent(U, made.agentId!)
  })

  await test('an agent is told what to call the user', () => {
    const p = { id: 'x', name: 'Ahmet', label: '', description: '', lang: null, team: [], owner: 'Patron' }
    assert.match(personaInstructions(p, ''), /called \*\*Patron\*\*/)
    assert.doesNotMatch(personaInstructions({ ...p, owner: null }, ''), /wants to be called/)
  })

  await test('the line under a conversation’s title is plain words', () => {
    assert.equal(plainText('**GOOGL** `x` [kaynak](https://a.b/c_(d))'), 'GOOGL x kaynak')
    assert.equal(plainText('Kâr \\( \\frac{a+b}{c} \\times 2 \\)'), 'Kâr (a+b)/c × 2')
    assert.equal(plainText('$12 ile $15 arasında'), '$12 ile $15 arasında')
    assert.equal(plainText('| A | B |\n|---|---|\n| 1 | 2 |'), 'A · B · 1 · 2')
    assert.ok(plainText('x '.repeat(200)).endsWith('…'))
  })

  await test('a first visit asks for everything at once: one workspace and one main agent come of it', async () => {
    const [a, b, w, c] = await Promise.all([listAgents(R), listAgents(R), listWorkspaces(R), listAgents(R)])
    assert.equal((await listWorkspaces(R)).length, 1)
    assert.equal(w.length, 1)
    for (const list of [a, b, c, await listAgents(R)]) assert.equal(list.filter((x) => x.main).length, 1)
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM projects WHERE user_id = $1`, [R])).rows[0].n, 1)
  })

  await test('doubles left from before are healed: the first stays, the other becomes an ordinary agent', async () => {
    const [first] = await listAgents(R)
    const ws = (await listWorkspaces(R))[0]
    // what a doubled first visit left behind: a second default workspace and a second main agent
    await pool.query(`INSERT INTO workspaces (id, user_id, name, tint, brokers, is_default, created_at, updated_at) VALUES ($1,$2,'Libera','',1,1,$3,$3)`, ['ws_race_double', R, ws.createdAt + 1])
    const twin = await createAgent(R, ws.id, { name: 'Asistan', main: true, sort: 0 })
    const spaces = await listWorkspaces(R)
    assert.equal(spaces[0].id, ws.id)
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM workspaces WHERE user_id = $1 AND is_default = 1`, [R])).rows[0].n, 1)
    const agents = await listAgents(R)
    assert.deepEqual(agents.filter((x) => x.main).map((x) => x.id), [first.id])
    assert.equal(agents.find((x) => x.id === twin.id)?.main, false)
    assert.equal((await mainAgent(R))?.id, first.id)
    assert.equal(await removeAgent(R, twin.id), true) // (an ordinary agent can be deleted; the main one cannot)
  })

  await test('another agent asks for a routine: it is the asked agent’s own, in a conversation of its own', async () => {
    const lead = (await getAgent(U, ahmet))!
    const mate = (await listAgents(U)).find((a) => a.id !== ahmet && !a.main)!
    // the talk between the two (as message_agent opens it)
    const wire = await db.createChat('Rutin kur', null, mate.id, U)
    await setChatPlace(wire.id, { wire: { from: lead.id, to: mate.id }, workspaceId: mate.workspaceId })
    const ctx = { userId: U, chatId: wire.id, agent: await personaOf(U, mate), nested: true }
    const out = (await executeLocalTool('schedule_create', JSON.stringify({ title: 'Haftalık bilanço takvimi', instructions: 'Pazartesi sabahı haftanın bilançolarına bak. Sezon bitince rutini sil.', schedule: { kind: 'weekly', weekdays: [1], times: ['08:06'], tz: 'Europe/Istanbul' } }), ctx as never)).output as { ok: boolean; task?: { id: string }; error?: string; errors?: string[] }
    assert.equal(out.ok, true, out.error ?? out.errors?.join(' · '))
    const t = (await db.getTask(out.task!.id))!
    assert.notEqual(t.chatId, wire.id)
    const home = (await db.getChat(t.chatId!))!
    assert.equal(home.projectId, mate.id)
    assert.equal((await chatPlace(home.id)).wire, null)
    const said = await db.listMessages(home.id)
    assert.equal(said.length, 2)
    assert.equal(said[0].meta?.trigger?.id, lead.id)
    assert.match(said[0].content, /Sezon bitince rutini sil/)
    const mine = ((await call(as(U), 'GET', '/agents/routines')).json as { id: string; agentId: string }[]).find((x) => x.id === t.id)
    assert.equal(mine?.agentId, mate.id)
    // once its job is over, the routine ends itself from its own wake-up — and only its own conversation's routines
    const gate = { chatId: home.id, source: 'task', sourceId: t.id, aiMade: true, aiNotifies: false, state: { quiet: null, telegramSent: 0 } }
    const other = ((await call(as(U), 'GET', '/agents/routines')).json as { id: string }[]).find((x) => x.id !== t.id)!
    assert.match(((await executeLocalTool('schedule_delete', JSON.stringify({ id: other.id }), { userId: U, chatId: home.id, wake: gate } as never)).output as { error: string }).error, /only this chat/)
    assert.equal(((await executeLocalTool('schedule_delete', JSON.stringify({ id: t.id }), { userId: U, chatId: home.id, wake: gate } as never)).output as { ok: boolean }).ok, true)
    assert.equal(await db.getTask(t.id), null)
  })

  await test('a report belongs to the agent that made it, and may end itself — nothing else', async () => {
    const mate = (await listAgents(U)).find((a) => a.id !== ahmet && !a.main)!
    const chat = await db.createChat('Rapor iste', null, mate.id, U)
    const made = (await executeLocalTool('schedule_create', JSON.stringify({ title: 'Aylık özet', instructions: 'Ayın ilk günü geçen ayı özetle. Yıl sonunda bitir.', where: 'new_chat', schedule: { kind: 'monthly', monthDays: [1], times: ['09:00'] } }), { userId: U, chatId: chat.id, agent: await personaOf(U, mate) } as never)).output as { ok: boolean; task?: { id: string }; error?: string; errors?: string[] }
    assert.equal(made.ok, true, made.error ?? made.errors?.join(' · '))
    const id = made.task!.id
    assert.equal((await taskAgent(U, id))?.id, mate.id)
    assert.equal(((await call(as(U), 'GET', '/agents/routines')).json as { id: string; agentId: string }[]).find((x) => x.id === id)?.agentId, mate.id)
    // a run of it: its own conversation, hidden from the list, written by that agent
    const run = await db.createChat('Aylık özet · run', null, mate.id, U, id)
    assert.equal((await personaForChat(U, run.id)).persona?.id, mate.id)
    const inRun = { userId: U, chatId: run.id, taskRun: true }
    assert.match(((await executeLocalTool('schedule_create', JSON.stringify({ title: 'x', instructions: 'y', schedule: { kind: 'once', in: '5m' } }), inRun as never)).output as { error: string }).error, /does its work/)
    const other = ((await call(as(U), 'GET', '/agents/routines')).json as { id: string }[]).find((x) => x.id !== id)!
    assert.match(((await executeLocalTool('schedule_delete', JSON.stringify({ id: other.id }), inRun as never)).output as { error: string }).error, /end itself/)
    assert.equal(((await executeLocalTool('schedule_delete', JSON.stringify({ id }), inRun as never)).output as { ok: boolean }).ok, true)
    assert.equal(await db.getTask(id), null)
  })

  await test('files between agents: copied out of one sandbox into the other’s uploads, and what is written back returns', async () => {
    const { handOver, handBack } = await import('../server/ai/agent-tools')
    const sb = await import('../server/lib/sandbox')
    const fs = await import('node:fs/promises')
    const path = await import('node:path')
    const from = `t-${nanoid(8)}`
    const to = `t-${nanoid(8)}`
    try {
      await sb.ensureWorkspace(from)
      await fs.writeFile(path.join(sb.outputsDir(from), 'prices.csv'), 'date,close\n2026-10-01,233.95\n')
      await fs.writeFile(path.join(sb.workingDir(from), 'notes final.md'), '# notes')
      await fs.mkdir(path.join(sb.workingDir(from), 'folder'))
      // what is named goes over, under names a sandbox can use, readable there
      const sent = await handOver(from, to, ['/mnt/user-data/outputs/prices.csv', 'notes final.md', '/mnt/user-data/outputs/prices.csv'], '')
      assert.deepEqual(sent.map((f) => f.path), ['/mnt/user-data/uploads/prices.csv', '/mnt/user-data/uploads/notes_final.md'])
      assert.equal(await fs.readFile(path.join(sb.uploadsDir(to), 'prices.csv'), 'utf8'), 'date,close\n2026-10-01,233.95\n')
      assert.equal((await fs.stat(path.join(sb.uploadsDir(to), 'prices.csv'))).mode & 0o444, 0o444)
      // a second hand-over never overwrites the first
      assert.deepEqual((await handOver(from, to, ['/mnt/user-data/outputs/prices.csv'], '')).map((f) => f.name), ['_prices.csv'])
      // nothing outside the sender's own sandbox, no file that is not there, no folder as it is
      await assert.rejects(handOver(from, to, ['/etc/passwd'], ''), /not a path in your sandbox/)
      await assert.rejects(handOver(from, to, ['../../.env'], ''), /not a path in your sandbox/)
      await assert.rejects(handOver(from, to, [`/mnt/user-data/outputs/../../${to}/uploads/prices.csv`], ''), /not a path in your sandbox/)
      await assert.rejects(handOver(from, to, ['missing.csv'], ''), /no file at/)
      await assert.rejects(handOver(from, to, ['folder'], ''), /zip it first/)
      await assert.rejects(handOver(from, to, Array.from({ length: 21 }, (_, i) => `f${i}.csv`), ''), /at most 20 files/)
      assert.deepEqual(await handOver(undefined, to, [], ''), [])
      // the way back: only what the answering agent wrote to its outputs during this answer
      await sb.ensureWorkspace(to)
      await fs.writeFile(path.join(sb.outputsDir(to), 'old.txt'), 'from before')
      await fs.utimes(path.join(sb.outputsDir(to), 'old.txt'), new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000))
      const since = Date.now()
      await fs.writeFile(path.join(sb.outputsDir(to), 'summary.xlsx'), 'x')
      const back = await handBack(to, from, since, 'Ahmet Bey')
      assert.deepEqual(back.map((f) => f.path), ['/mnt/user-data/uploads/Ahmet_Bey-summary.xlsx'])
      assert.equal(await fs.readFile(path.join(sb.uploadsDir(from), 'Ahmet_Bey-summary.xlsx'), 'utf8'), 'x')
    } finally {
      await sb.clearWorkspace(from)
      await sb.clearWorkspace(to)
    }
  })

  await test('an agent’s sandbox: a folder of its own that stays, its earlier conversations’ files read-only, nothing of anyone else', async () => {
    const sb = await import('../server/lib/sandbox')
    const fs = await import('node:fs/promises')
    const path = await import('node:path')
    const agent = `t-agent-${nanoid(6)}`
    const [now, before, other] = [`t-${nanoid(8)}`, `t-${nanoid(8)}`, `t-${nanoid(8)}`]
    try {
      for (const c of [now, before, other]) await sb.ensureWorkspace(c)
      await fs.writeFile(path.join(sb.outputsDir(before), 'report.csv'), 'a,b\n1,2\n')
      await fs.writeFile(path.join(sb.workingDir(before), 'prices.csv'), 'x\n')
      await fs.writeFile(path.join(sb.outputsDir(other), 'secret.txt'), 'someone else')
      // a conversation that is not an agent's has neither
      assert.throws(() => sb.resolveInWorkspace(now, '/mnt/agent/notes.md'), /no agent folder/)
      await sb.bindAgentSandbox(now, agent, [{ id: before, title: 'Earlier talk', at: Date.now() - 86_400_000 }])
      assert.deepEqual(sb.agentBindingOf(now), { agentId: agent, chats: [before] })
      // paths: the agent's folder and that one earlier conversation — nothing else
      assert.equal(sb.resolveInWorkspace(now, '/mnt/agent/notes.md'), path.join(sb.agentFilesDir(agent), 'notes.md'))
      assert.equal(sb.resolveInWorkspace(now, `/mnt/chats/${before}/outputs/report.csv`), path.join(sb.outputsDir(before), 'report.csv'))
      assert.throws(() => sb.resolveInWorkspace(now, `/mnt/chats/${other}/outputs/secret.txt`), /not one of this agent/)
      assert.throws(() => sb.resolveInWorkspace(now, `/mnt/chats/${before}/uploads/x`), /not one of this agent/)
      assert.throws(() => sb.resolveInWorkspace(now, '/mnt/agent/../../../etc/passwd'), /escapes/)
      assert.throws(() => sb.resolveInWorkspace(now, `/mnt/chats/${before}/outputs/../../${other}/outputs/secret.txt`), /escapes/)
      // the index the agent reads
      const index = await fs.readFile(path.join(sb.agentFilesDir(agent), '_chats.md'), 'utf8')
      assert.match(index, new RegExp(`/mnt/chats/${before}/outputs/report.csv`))
      assert.match(index, /Earlier talk/)
      // inside the real container (skipped where Docker is not there)
      if (await sb.sandboxImageReady()) {
        const run = await sb.runScript(now, 'bash', [
          'set -u',
          'echo kept > /mnt/agent/kept.txt && echo "agent-folder: writable"',
          `cat /mnt/chats/${before}/outputs/report.csv | head -1`,
          `ls /mnt/chats/${before}/home`,
          `(echo x > /mnt/chats/${before}/outputs/new.txt) 2>/dev/null && echo "earlier: WRITABLE" || echo "earlier: read-only"`,
          `ls /mnt/chats | wc -l`,
          `ls /mnt/chats/${other} 2>/dev/null && echo "other: VISIBLE" || echo "other: not there"`,
        ].join('\n'), { egress: false, timeoutMs: 60_000 })
        assert.ok(run.ok, `${run.error ?? ''} ${run.stderr}`)
        assert.match(run.stdout, /agent-folder: writable/)
        assert.match(run.stdout, /^a,b$/m)
        assert.match(run.stdout, /prices\.csv/)
        assert.match(run.stdout, /earlier: read-only/)
        assert.match(run.stdout, /other: not there/)
        assert.equal(await fs.readFile(path.join(sb.agentFilesDir(agent), 'kept.txt'), 'utf8'), 'kept\n')
        // …and it is there again in the agent's next conversation
        const next = `t-${nanoid(8)}`
        try {
          await sb.bindAgentSandbox(next, agent, [{ id: now, title: 'Now', at: Date.now() }, { id: before, title: 'Earlier talk', at: Date.now() - 86_400_000 }])
          const again = await sb.runScript(next, 'bash', 'cat /mnt/agent/kept.txt', { egress: false, timeoutMs: 60_000 })
          assert.match(again.stdout, /^kept$/m)
        } finally {
          await sb.clearWorkspace(next)
        }
      } else console.log('    (the sandbox image is not built here — pnpm sandbox:build — so the container part was skipped)')
      // old working files go; deliverables and the agent's folder stay
      const old = new Date(Date.now() - 100 * 86_400_000)
      await fs.utimes(path.join(sb.workingDir(before), 'prices.csv'), old, old)
      await fs.utimes(path.join(sb.outputsDir(before), 'report.csv'), old, old)
      await sb.recordManifest(before, { path: '/home/libera/prices.csv', label: 'prices', ts: Date.now() })
      assert.deepEqual(await sb.sweepWorkingFiles(0), { files: 0, bytes: 0 }) // (0 = kept for ever)
      const swept = await sb.sweepWorkingFiles(90)
      assert.ok(swept.files >= 1)
      await assert.rejects(fs.stat(path.join(sb.workingDir(before), 'prices.csv')))
      assert.ok(await fs.stat(path.join(sb.outputsDir(before), 'report.csv')))
      assert.deepEqual(await sb.readManifest(before), [])
    } finally {
      for (const c of [now, before, other]) await sb.clearWorkspace(c)
      await fs.rm(path.dirname(sb.agentFilesDir(agent)), { recursive: true, force: true })
    }
  })

  await removeGroup(U, gid)
  await wipe()
  console.log(`\n${passed} tests passed`)
  await pool.end()
}

main().catch(async (e) => {
  console.error(e)
  await wipe().catch(() => {})
  await pool.end().catch(() => {})
  process.exit(1)
})
