/**
 * The table, run with scripted agents (no model, no database): talk, a job taken by one, a job laid
 * out in parts, the user speaking and stopping in the middle, parts that wait, fail or come back,
 * the answer read before it goes out — and that nothing ever cuts a job short.
 *   pnpm exec tsx scripts/test-table.ts
 */
import assert from 'node:assert/strict'
import { DISCUSS_ROUNDS, Table, addressed, alike, isSilence, situationText, stopOrder, boardText, type Brief, type Job, type Reacted, type Seat, type Situation, type TableDeps, type TableView, type Task, type Trigger, type Turn, type WorkResult } from '../server/ai/table'
import { parseBrief, parseCheck, parseReaction } from '../server/ai/table-voices'
import { executeTableTool, tableTools } from '../server/ai/table-tools'

let n = 0
const test = async (name: string, fn: () => Promise<void> | void) => {
  await fn()
  n++
  console.log(`  ✓ ${name}`)
}
const seat = (name: string): Seat => ({ id: name.toLowerCase(), name })
const [ahmet, asistan, amele, bmele, cmele] = ['Ahmet', 'Asistan', 'Amele', 'Bmele', 'Cmele'].map(seat)
const five = [ahmet, asistan, amele, bmele, cmele]
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms))
/** Something an agent waits at until the test lets it go on. */
const gate = () => {
  let open!: () => void
  const wait = new Promise<void>((r) => (open = r))
  return { wait, open }
}
const until = async (ok: () => boolean, what: string, ms = 800) => {
  for (let i = 0; i < ms / 2; i++) {
    if (ok()) return
    await tick(2)
  }
  assert.fail(`never happened: ${what}`)
}

type Kept = string
interface Script {
  react?: (who: Seat, trig: Trigger, sit: Situation<Seat>) => Reacted | null | Promise<Reacted | null>
  brief?: (lead: Seat, offers: { who: Seat; what: string }[], sit: Situation<Seat>) => Brief | null | Promise<Brief | null>
  work?: (who: Seat, task: Task, turn: Turn, sit: Situation<Seat>) => WorkResult<Kept> | null | Promise<WorkResult<Kept> | null>
  check?: (who: Seat, draft: string, sit: Situation<Seat>) => { ok: boolean; points?: string } | Promise<{ ok: boolean; points?: string }>
  debrief?: (lead: Seat) => string | null
}
function setup(script: Script, seats: Seat[] = five, kept: { job?: Job | null; rules?: string; notes?: string[] } = {}) {
  const said: string[] = []
  const views: TableView[] = []
  const reacts: { who: string; trig: Trigger }[] = []
  const works: { who: string; task: Task; sit: Situation<Seat> }[] = []
  const mem = { job: kept.job ?? null, rules: kept.rules ?? '', notes: kept.notes ?? [], saves: 0 }
  let id = 0
  const deps: TableDeps<Seat, Kept> = {
    seats,
    store: {
      job: async () => (mem.job ? structuredClone(mem.job) : null),
      save: async (j) => void ((mem.job = j), mem.saves++),
      rules: async () => mem.rules,
      setRules: async (t) => void (mem.rules = t),
      notes: async () => mem.notes,
      addNote: async (t) => void mem.notes.push(t),
    },
    react: async (who, sit, trig) => {
      reacts.push({ who: who.name, trig })
      return (await script.react?.(who, trig, sit)) ?? { do: 'pass' }
    },
    brief: async (lead, sit, offers) => (await script.brief?.(lead, offers, sit)) ?? null,
    work: async (who, task, sit, turn) => {
      works.push({ who: who.name, task, sit })
      return (await script.work?.(who, task, turn, sit)) ?? null
    },
    check: async (who, sit, draft) => (await script.check?.(who, draft, sit)) ?? { ok: true },
    ...(script.debrief ? { debrief: async (lead: Seat) => script.debrief!(lead) } : {}),
    say: async (who, text, _kept, as) => void said.push(`${who.name}${as === 'line' ? '' : `[${as}]`}: ${text}`),
    show: (v) => void views.push(v),
    id: () => `x${++id}`,
    graceMs: 40,
    log: (l) => {
      throw new Error(l)
    },
  }
  const ctl = new AbortController()
  const t = new Table(deps, ctl.signal)
  return { t, said, views, reacts, works, mem, ctl, last: () => views[views.length - 1] }
}
const line = (trig: Trigger) => (trig.kind === 'line' ? trig.text : `<${trig.kind}>`)
const part = (task: Task) => (task.kind === 'part' ? task.part : null)

console.log('\n── what is said ──')

await test('silence is nothing or a single dash; @Name speaks to that seat, @everyone to the others', () => {
  for (const s of ['', ' ', '—', '-', '–', ' — ']) assert.ok(isSilence(s), JSON.stringify(s))
  for (const s of ['Tamam.', '— tamam', 'a-b']) assert.ok(!isSilence(s), s)
  assert.deepEqual(addressed('@Bmele makroya bak, @Cmele pozisyonlara.', five, ahmet).map((s) => s.name), ['Bmele', 'Cmele'])
  assert.deepEqual(addressed('@everyone hazırım', five, amele).map((s) => s.name), ['Ahmet', 'Asistan', 'Bmele', 'Cmele'])
  assert.deepEqual(addressed('@Ahmet ben bitirdim', five, ahmet), [])
  assert.deepEqual(addressed('Bmele iyi iş (no @)', five, ahmet), [], 'a name without @ wakes nobody')
  assert.deepEqual(addressed("@Amele'nin dediği doğru", five, bmele).map((s) => s.name), ['Amele'])
})

await test('an order to stop is told from a sentence that merely has the word in it', () => {
  const who = (t: string) => {
    const o = stopOrder(t, five)
    return o === 'all' ? 'all' : o ? o.map((s) => s.name).join('+') : null
  }
  assert.equal(who('dur'), 'all')
  assert.equal(who('Durun!'), 'all')
  assert.equal(who('Herkes dursun.'), 'all')
  assert.equal(who('stop'), 'all')
  assert.equal(who('lütfen bir durun'), 'all')
  assert.equal(who('Ahmet dur'), 'Ahmet')
  assert.equal(who("Ahmet'i durdur"), 'Ahmet')
  assert.equal(who('Amele, Bmele durun'), 'Amele+Bmele')
  assert.equal(who('@Cmele stop'), 'Cmele')
  assert.equal(who('Ahmet hepiniz durun'), 'all', 'everyone named beside a name means everyone')
  assert.equal(who('dur, onun yerine Apple’a bak'), null, 'it says more than stop: the agents read it')
  assert.equal(who('durum nedir'), null)
  assert.equal(who('stop loss nerede olmalı'), null)
  assert.equal(who('Ahmet'), null)
  assert.equal(who(''), null)
})

console.log('\n── talk ──')

await test('a greeting: everyone hears at the same moment, answers at the same time, and it ends there', async () => {
  let inside = 0
  let most = 0
  const h = setup({
    react: async (who) => {
      inside++
      most = Math.max(most, inside)
      await tick()
      inside--
      return { do: 'say', text: `Selam, ${who.name} burada.` }
    },
  })
  await h.t.open()
  h.t.hear('selam beyler')
  await h.t.run()
  assert.equal(most, 5, 'all five were reacting at once')
  assert.equal(h.said.length, 5)
  assert.equal(h.works.length, 0, 'nobody went to work')
  assert.equal(h.mem.job, null, 'nothing was put on the board')
  assert.equal(h.last().working.length, 0)
  assert.equal(h.t.hear('bir şey daha'), false, 'the table has fallen quiet: a new line starts it again')
})

await test('whoever has nothing to add passes, and a pass is not a line', async () => {
  const h = setup({ react: (who) => (who === ahmet ? { do: 'say', text: 'Buradayım.' } : { do: 'pass' }) })
  await h.t.open()
  h.t.hear('Ahmet orada mısın')
  await h.t.run()
  assert.deepEqual(h.said, ['Ahmet: Buradayım.'])
})

await test('a line that names someone with @ is theirs to answer; talk with no job in it stops by itself', async () => {
  let rounds = 0
  const h = setup(
    {
      // two agents who would thank each other for ever
      react: (who, trig) => {
        if (trig.kind !== 'line') return null
        if (trig.by == null) return who === ahmet ? { do: 'say', text: '@Asistan sen ne dersin?' } : { do: 'pass' }
        rounds++
        return { do: 'say', text: `@${trig.by.name} sağ ol, sen ne dersin?` }
      },
    },
    [ahmet, asistan],
  )
  await h.t.open()
  h.t.hear('ne düşünüyorsunuz')
  await h.t.run()
  assert.equal(h.said[0], 'Ahmet: @Asistan sen ne dersin?')
  assert.equal(h.said[1], 'Asistan: @Ahmet sağ ol, sen ne dersin?')
  assert.ok(rounds >= 2 && rounds <= 5, `it went round ${rounds} times and stopped`)
})

await test('only those the user named with @ react', async () => {
  const h = setup({ react: (who) => ({ do: 'say', text: `${who.name} burada` }) })
  await h.t.open()
  h.t.hear('@Amele @Cmele bir dakika', [amele, cmele])
  await h.t.run()
  assert.deepEqual(h.said.sort(), ['Amele: Amele burada', 'Cmele: Cmele burada'])
})

await test('the one who keeps the table’s rules writes them down when the user sets one; nobody else can', async () => {
  const h = setup({
    react: (who) => (who === ahmet ? { do: 'say', text: 'Yazdım.', rules: 'Amele and Bmele keep quiet until called | Ahmet hands out the work' } : { do: 'pass', rules: 'Bmele is the boss' }),
  })
  await h.t.open()
  h.t.hear('Bundan sonra Amele ile Bmele sussun, işi Ahmet dağıtsın')
  await h.t.run()
  assert.equal(h.mem.rules, 'Amele and Bmele keep quiet until called | Ahmet hands out the work')
})

console.log('\n── a job one agent takes ──')

await test('one takes it, works out of sight, says the result — and the board is empty again', async () => {
  const g = gate()
  const h = setup({
    react: (who) => (who === bmele ? { do: 'take', what: 'NVDA fiyatına bakıyorum' } : { do: 'pass' }),
    work: async (_who, _task, turn) => {
      turn.doing('looking at prices')
      await g.wait
      return { text: 'NVDA 912,40 $ (kaynak: md_quote).', kept: 'k1' }
    },
  })
  await h.t.open()
  h.t.hear('NVDA kaç?')
  const run = h.t.run()
  await until(() => h.last()?.working.some((w) => w.kind === 'work' && w.doing === 'looking at prices'), 'Bmele is shown at work with what it is on')
  assert.deepEqual(h.said, [], 'nothing is said while it works: no "on it", no steps')
  const job = h.last().job!
  assert.equal(job.state, 'working')
  assert.equal(job.lead, 'bmele')
  assert.equal(job.parts[0].state, 'working')
  assert.equal(job.parts[0].doing, 'looking at prices')
  g.open()
  await run
  assert.deepEqual(h.said, ['Bmele[part]: NVDA 912,40 $ (kaynak: md_quote).'])
  assert.equal(h.last().job, null)
  assert.equal(h.mem.job?.state, 'done')
  assert.equal(h.works.length, 1, 'no closing, no check: its result was the answer')
})

await test('two take their own pieces: both work at once; whoever leads the table is asked whether that was all', async () => {
  let inside = 0
  let most = 0
  const h = setup({
    react: (who, trig) => {
      if (trig.kind === 'next') return { do: 'pass' }
      if (who === amele) return { do: 'take', what: 'NVDA' }
      if (who === bmele) return { do: 'take', what: 'AMD' }
      return { do: 'pass' }
    },
    work: async (who) => {
      inside++
      most = Math.max(most, inside)
      await tick()
      inside--
      return { text: `${who.name} bitti` }
    },
  })
  await h.t.open()
  h.t.hear('Amele NVDA’ya, Bmele AMD’ye baksın')
  await h.t.run()
  assert.equal(most, 2)
  assert.deepEqual(h.said.sort(), ['Amele[part]: Amele bitti', 'Bmele[part]: Bmele bitti'])
  assert.ok(h.reacts.some((r) => r.trig.kind === 'next' && r.who === 'Ahmet'), 'whoever leads at this table was asked whether that was all of it')
  assert.equal(h.works.length, 2, 'it passed: no closing answer was written')
  assert.equal(h.mem.job?.state, 'done')
})

console.log('\n── a job laid out in parts ──')

const research = (over: Script = {}): Script => ({
  react: (who, trig) => (trig.kind === 'line' && trig.by == null && who === ahmet ? { do: 'take', what: 'Şirketi araştırıp rapor çıkarmak', lead: true } : who === amele && trig.kind === 'line' && trig.by == null ? { do: 'take', what: 'bilançoya bakarım' } : { do: 'pass' }),
  brief: () => ({
    title: 'Şirket raporu',
    why: 'Almaya değer mi, karar verecek',
    done: 'Gelir, borç ve son haberler kaynaklı; tek sayfa özet',
    limits: 'Yalnız resmi kaynaklar',
    parts: [
      { title: 'Bilanço: gelir ve borç', owner: 'Amele' },
      { title: 'Son üç ayın haberleri', owner: 'Bmele' },
      { title: 'Özet rapor', owner: 'Ahmet', needs: [1, 2] },
    ],
    decides: 'Ahmet',
    checker: 'Asistan',
    say: '@Amele bilanço, @Bmele haberler; özet bende.',
  }),
  work: async (who, task) => {
    await tick()
    if (task.kind === 'part') return { text: `${task.part.title} hazır (${who.name})`, files: task.part.n === 1 ? ['/mnt/user-data/outputs/bilanco.csv'] : undefined }
    if (task.kind === 'close') return { text: 'SONUÇ: alınabilir. Dayanak: bilanço ve haberler.', kept: 'closing' }
    return null
  },
  ...over,
})

await test('the lead lays it out; free parts are worked at once, a part waits for what it needs; one answer closes it', async () => {
  const order: string[] = []
  const h = setup(
    research({
      work: async (who, task) => {
        if (task.kind === 'part') {
          order.push(`start ${task.part.n}`)
          await tick(task.part.n === 1 ? 12 : 4)
          order.push(`end ${task.part.n}`)
          return { text: `${task.part.title} hazır (${who.name})` }
        }
        order.push('close')
        return { text: 'SONUÇ: alınabilir.' }
      },
      debrief: () => 'Haberler ile bilanço aynı anda yürüdü; iyi oldu.',
    }),
  )
  await h.t.open()
  h.t.hear('Şu şirketi araştırın, Ahmet dağıtsın')
  await h.t.run()
  assert.deepEqual(order, ['start 1', 'start 2', 'end 2', 'end 1', 'start 3', 'end 3', 'close'])
  assert.equal(h.said[0], 'Ahmet: @Amele bilanço, @Bmele haberler; özet bende.')
  assert.equal(h.said[h.said.length - 1], 'Ahmet[close]: SONUÇ: alınabilir.')
  assert.equal(h.said.filter((s) => s.includes('[part]')).length, 3)
  const three = h.works.find((w) => part(w.task)?.n === 3)!
  assert.deepEqual((three.task as Extract<Task, { kind: 'part' }>).inputs.map((p) => p.result), ['Bilanço: gelir ve borç hazır (Amele)', 'Son üç ayın haberleri hazır (Bmele)'], 'the part that needed two others is handed their results')
  assert.ok(!h.reacts.some((r) => r.trig.kind === 'line' && r.trig.by?.name === 'Ahmet'), 'the hand-out line does not make its owners react again: the board is the assignment')
  assert.equal(h.mem.job?.state, 'done')
  assert.equal(h.mem.job?.why, 'Almaya değer mi, karar verecek')
  assert.deepEqual(h.mem.notes, ['Haberler ile bilanço aynı anda yürüdü; iyi oldu.'], 'what the table learned is kept')
  assert.equal(h.last().job, null)
})

await test('the brief hears what the others offered, and a part is only ever one agent’s', async () => {
  let offered: string[] = []
  const h = setup(research({ brief: (_l, offers) => ((offered = offers.map((o) => `${o.who.name}: ${o.what}`)), { parts: [{ title: 'Hepsi', owner: 'Nobody' }] }) }))
  await h.t.open()
  h.t.hear('Şu şirketi araştırın')
  await h.t.run()
  assert.deepEqual(offered, ['Amele: bilançoya bakarım'])
  assert.equal(h.mem.job?.parts[0].owner, 'ahmet', 'a part given to a name that is not at the table is the lead’s')
})

await test('when no layout comes back the job is still done: everyone takes what they offered, and the lead closes it', async () => {
  const h = setup(
    research({
      brief: () => null,
      react: (who, trig) => (trig.kind !== 'line' || trig.by ? { do: 'pass' } : who === ahmet ? { do: 'take', what: 'rapor', lead: true } : who === amele ? { do: 'take', what: 'bilançoya bakarım' } : who === bmele ? { do: 'take', what: 'haberlere bakarım' } : { do: 'pass' }),
    }),
  )
  await h.t.open()
  h.t.hear('Şu şirketi araştırın')
  await h.t.run()
  assert.deepEqual(h.mem.job?.parts.map((p) => `${p.owner}:${p.title}:${p.state}`), ['amele:bilançoya bakarım:done', 'bmele:haberlere bakarım:done'])
  assert.ok(h.said[h.said.length - 1].startsWith('Ahmet[close]'))
})

await test('a job of one part needs no closing: its result was the answer', async () => {
  const h = setup(research({ brief: () => ({ parts: [{ title: 'Fiyat', owner: 'Cmele' }] }), check: () => assert.fail('there is nothing to read against anything') }))
  await h.t.open()
  h.t.hear('fiyata bakın')
  await h.t.run()
  assert.deepEqual(h.said, ['Cmele[part]: Fiyat hazır (Cmele)'])
  assert.equal(h.works.length, 1)
  assert.equal(h.mem.job?.state, 'done')
})

await test('parts that wait for each other in a circle are untangled, not left to wait for ever', async () => {
  const h = setup(research({ brief: () => ({ parts: [{ title: 'A', owner: 'Amele', needs: [2] }, { title: 'B', owner: 'Bmele', needs: [1] }] }) }))
  await h.t.open()
  h.t.hear('yapın')
  await h.t.run()
  assert.deepEqual(h.mem.job?.parts.map((p) => p.state), ['done', 'done'])
})

await test('the lead asks one thing first when it must: the job waits, and goes on with the user’s answer', async () => {
  let asked = false
  const h = setup(
    research({
      brief: () => (asked ? { parts: [{ title: 'Yıllık bilanço', owner: 'Amele' }] } : ((asked = true), { parts: [], question: 'Yıllık mı çeyreklik mi?' })),
    }),
  )
  await h.t.open()
  h.t.hear('Şirketi araştırın')
  await h.t.run()
  assert.deepEqual(h.said, ['Ahmet: Yıllık mı çeyreklik mi?'])
  assert.equal(h.mem.job?.state, 'briefing')
  assert.equal(h.mem.job?.question, 'Yıllık mı çeyreklik mi?')
  // the answer arrives later: a new run of the same table
  const again = setup(
    research({
      react: (who, trig) => (who === ahmet && trig.kind === 'line' ? { do: 'take', what: 'yıllık ile devam', lead: true } : { do: 'pass' }),
      brief: () => ({ parts: [{ title: 'Yıllık bilanço', owner: 'Amele' }] }),
    }),
    five,
    { job: h.mem.job },
  )
  await again.t.open()
  again.t.hear('yıllık')
  await again.t.run()
  assert.equal(again.mem.job?.state, 'done')
  assert.equal(again.mem.job?.question, undefined)
  assert.deepEqual(again.mem.job?.asked, ['Şirketi araştırın', 'yıllık'])
})

console.log('\n── the answer is read before it goes out ──')

await test('someone who did not write it reads it against "done"; a fault sends it back to be rewritten', async () => {
  const drafts: (string | undefined)[] = []
  let reads = 0
  const h = setup(
    research({
      work: async (who, task) => {
        if (task.kind === 'part') return { text: `${task.part.title} hazır (${who.name})` }
        if (task.kind === 'close') return drafts.push(task.points), { text: task.points ? 'SONUÇ (düzeltilmiş)' : 'SONUÇ (ilk)' }
        return null
      },
      check: (who, draft) => (reads++, assert.equal(who.name, 'Asistan'), draft.includes('ilk') ? { ok: false, points: 'Borç rakamı parçadakiyle uyuşmuyor' } : { ok: true }),
    }),
  )
  await h.t.open()
  h.t.hear('Şirketi araştırın')
  await h.t.run()
  assert.equal(reads, 2)
  assert.deepEqual(drafts, [undefined, 'Borç rakamı parçadakiyle uyuşmuyor'])
  assert.deepEqual(h.said.filter((s) => s.includes('[close]')), ['Ahmet[close]: SONUÇ (düzeltilmiş)'], 'the user sees one answer: the first draft never reached the table')
})

await test('it is read twice at most: after that it goes out, and the lead was told it is the last time', async () => {
  const lasts: (boolean | undefined)[] = []
  const h = setup(
    research({
      work: async (who, task) => (task.kind === 'part' ? { text: `${who.name} bitti` } : task.kind === 'close' ? (lasts.push(task.last), { text: `taslak ${lasts.length}` }) : null),
      check: () => ({ ok: false, points: 'hâlâ eksik' }),
    }),
  )
  await h.t.open()
  h.t.hear('Şirketi araştırın')
  await h.t.run()
  assert.deepEqual(lasts, [false, false, true])
  assert.equal(h.said[h.said.length - 1], 'Ahmet[close]: taslak 3')
  assert.equal(h.mem.job?.state, 'done')
})

await test('with nobody named to read it, it is read by someone who worked a part — never by its writer', async () => {
  let reader = ''
  const h = setup(research({ brief: () => ({ parts: [{ title: 'A', owner: 'Cmele' }, { title: 'B', owner: 'Ahmet', needs: [1] }] }), check: (who) => ((reader = who.name), { ok: true }) }))
  await h.t.open()
  h.t.hear('Şirketi araştırın')
  await h.t.run()
  assert.equal(reader, 'Cmele')
})

await test('the lead can send a part back while closing; it is redone and the closing is written after', async () => {
  let closes = 0
  const backs: (string | undefined)[] = []
  const h = setup(
    research({
      work: async (who, task, turn) => {
        if (task.kind === 'part') return backs.push(task.part.back), { text: `${task.part.title} (${task.part.back ? 'düzeltildi' : 'ilk'})` }
        if (task.kind === 'close') {
          closes++
          if (closes === 1) {
            assert.equal(turn.returnPart(2, 'Kaynak yok'), 'Part 2 went back to Bmele.')
            assert.match(turn.returnPart(9, 'x'), /no part 9/)
            return { text: '—' }
          }
          return { text: 'SONUÇ' }
        }
        return null
      },
    }),
  )
  await h.t.open()
  h.t.hear('Şirketi araştırın')
  await h.t.run()
  assert.equal(closes, 2)
  assert.ok(backs.includes('It was sent back to you: Kaynak yok'))
  assert.ok(h.said.includes('Bmele[part]: Son üç ayın haberleri (düzeltildi)'))
  assert.equal(h.said[h.said.length - 1], 'Ahmet[close]: SONUÇ')
  assert.equal(h.mem.job?.parts[1].returns, 1)
})

await test('a part goes back twice at most; and only the lead changes the plan', async () => {
  const answers: string[] = []
  let closes = 0
  const h = setup(
    research({
      check: () => ({ ok: true }),
      work: async (who, task, turn) => {
        if (task.kind === 'part') {
          if (who === bmele && task.part.n === 2 && !task.part.back) answers.push(turn.addPart('fazladan', 'Cmele'), turn.returnPart(1, 'x'))
          return { text: 'tamam' }
        }
        if (task.kind === 'close') {
          closes++
          if (closes <= 3) return answers.push(turn.returnPart(2, `geri ${closes}`)), { text: '-' }
          return { text: 'SONUÇ' }
        }
        return null
      },
    }),
  )
  await h.t.open()
  h.t.hear('Şirketi araştırın')
  await h.t.run()
  assert.match(answers[0], /Only the lead/)
  assert.match(answers[1], /Only the lead/)
  assert.equal(answers[2], 'Part 2 went back to Bmele.')
  assert.equal(answers[3], 'Part 2 went back to Bmele.')
  assert.match(answers[4], /sent back twice already/)
  assert.equal(h.mem.job?.state, 'done')
})

console.log('\n── the user speaks while they work ──')

await test('a line said in the middle reaches those at work at their next step; the free ones react to it', async () => {
  const g = gate()
  let heard: string[] = []
  const h = setup({
    react: (who, trig) => {
      if (trig.kind !== 'line') return null
      if (trig.text === 'NVDA’yı araştır' && who === bmele) return { do: 'take', what: 'NVDA araştırması' }
      if (trig.text.startsWith('çeyreklik') && who === asistan) return { do: 'say', text: 'Not aldım.' }
      return { do: 'pass' }
    },
    work: async (_who, _task, turn) => {
      await g.wait
      heard = turn.heard()
      return { text: `çeyreklik veriyle bitti` }
    },
  })
  await h.t.open()
  h.t.hear('NVDA’yı araştır')
  const run = h.t.run()
  await until(() => h.works.length === 1, 'Bmele is at work')
  assert.equal(h.t.hear('çeyreklik bak, yıllık değil'), true, 'the table takes a line at any moment')
  await until(() => h.said.includes('Asistan: Not aldım.'), 'a free agent reacted')
  assert.ok(!h.reacts.some((r) => r.who === 'Bmele' && line(r.trig).startsWith('çeyreklik')), 'the one at work is not pulled out to react')
  g.open()
  await run
  assert.deepEqual(heard, ['The user: çeyreklik bak, yıllık değil', 'Asistan: Not aldım.'])
  assert.deepEqual(h.mem.job?.asked, ['NVDA’yı araştır', 'çeyreklik bak, yıllık değil'])
})

await test('"dur" stops everyone at once, without asking anyone; what was done stays; "devam" takes it up again', async () => {
  const g = gate()
  let aborted = 0
  let resumed: (string | undefined)[] = []
  const script = research({
    react: (who, trig) => {
      if (trig.kind !== 'line' || trig.by) return { do: 'pass' }
      if (trig.text === 'devam') return who === bmele ? { do: 'take', what: 'devam ediyorum' } : { do: 'pass' }
      return who === ahmet ? { do: 'take', what: 'rapor', lead: true } : { do: 'pass' }
    },
    work: async (who, task, turn) => {
      if (task.kind === 'part' && task.part.n === 2 && !task.part.back) {
        await Promise.race([g.wait, new Promise<void>((r) => turn.signal.addEventListener('abort', () => (aborted++, r())))])
        return { text: 'yarım' }
      }
      if (task.kind === 'part') return resumed.push(task.part.back), { text: `${task.part.title} hazır (${who.name})` }
      return { text: 'SONUÇ' }
    },
  })
  const h = setup(script)
  await h.t.open()
  h.t.hear('Şirketi araştırın')
  const run = h.t.run()
  await until(() => h.said.some((s) => s.startsWith('Amele[part]')), 'part 1 is done, part 2 is being worked')
  const before = h.reacts.length
  h.t.hear('Durun!')
  await run
  assert.equal(aborted, 1)
  assert.equal(h.reacts.length, before, 'no agent was asked what "durun" means')
  assert.equal(h.mem.job?.state, 'stopped')
  assert.deepEqual(h.mem.job?.parts.map((p) => p.state), ['done', 'stopped', 'stopped'])
  assert.ok(!h.said.some((s) => s.includes('yarım')), 'a stopped agent’s half answer is not said')
  // later
  resumed = []
  const again = setup(script, five, { job: h.mem.job })
  await again.t.open()
  again.t.hear('devam')
  await again.t.run()
  assert.equal(again.mem.job?.state, 'stopped', 'only what its owner took up again goes on: the lead’s own part is still stopped')
  assert.deepEqual(again.mem.job?.parts.map((p) => p.state), ['done', 'done', 'stopped'])
  assert.deepEqual(resumed, ['It was stopped; you are asked to go on with it.'])
})

await test('"Bmele dur" stops Bmele alone: the others go on', async () => {
  const g = gate()
  const h = setup(
    research({
      work: async (who, task, turn) => {
        if (task.kind === 'part' && who === bmele) return await new Promise<void>((r) => turn.signal.addEventListener('abort', () => r())), { text: 'yarım' }
        if (task.kind === 'part' && who === amele) return await g.wait, { text: 'bilanço tamam' }
        return { text: 'SONUÇ' }
      },
    }),
  )
  await h.t.open()
  h.t.hear('Şirketi araştırın')
  const run = h.t.run()
  await until(() => h.works.length === 2, 'both are at work')
  h.t.hear('Bmele dur')
  await until(() => h.last().job?.parts[1].state === 'stopped', 'Bmele’s part is stopped')
  assert.equal(h.last().job?.parts[0].state, 'working', 'Amele is still at it')
  g.open()
  await run
  assert.deepEqual(h.mem.job?.parts.map((p) => p.state), ['done', 'stopped', 'open'])
  assert.equal(h.mem.job?.state, 'stopped', 'the job waits where it was stopped; nothing was thrown away')
})

await test('a stopped job nobody goes back to is put away when something new is asked', async () => {
  const stopped = setup(research({ work: async (_w, _t, turn) => (await new Promise<void>((r) => turn.signal.addEventListener('abort', () => r())), null) }))
  await stopped.t.open()
  stopped.t.hear('Şirketi araştırın')
  const run = stopped.t.run()
  await until(() => stopped.works.length === 2, 'at work')
  stopped.t.hear('stop')
  await run
  const h = setup({ react: (who) => (who === cmele ? { do: 'take', what: 'altın fiyatı' } : { do: 'pass' }), work: () => ({ text: 'Altın 4.120 $' }) }, five, { job: stopped.mem.job })
  await h.t.open()
  h.t.hear('altın kaç')
  await h.t.run()
  assert.deepEqual(h.said, ['Cmele[part]: Altın 4.120 $'])
  assert.equal(h.mem.job?.title, 'altın fiyatı')
  assert.equal(h.mem.job?.state, 'done')
})

await test('stopping the whole conversation stops the table', async () => {
  const h = setup(research({ work: async (_w, _t, turn) => (await new Promise<void>((r) => turn.signal.addEventListener('abort', () => r())), null) }))
  await h.t.open()
  h.t.hear('Şirketi araştırın')
  const run = h.t.run()
  await until(() => h.works.length === 2, 'at work')
  h.ctl.abort()
  await run
  assert.equal(h.mem.job?.state, 'stopped')
})

console.log('\n── a part that cannot go on ──')

await test('a part that needs the user’s word asks once and waits; the rest goes on; the answer takes it up again', async () => {
  const script = research({
    react: (who, trig) => {
      if (trig.kind !== 'line' || trig.by) return { do: 'pass' }
      if (trig.text === 'dolar bazlı') return who === bmele ? { do: 'take', what: 'dolar bazlı devam' } : { do: 'pass' }
      return who === ahmet ? { do: 'take', what: 'rapor', lead: true } : { do: 'pass' }
    },
    work: async (who, task, turn) => {
      if (task.kind === 'part' && who === bmele && !task.part.back) {
        assert.match(turn.blocked('para birimi belli değil', 'Zeynep'), /nobody called "Zeynep"/)
        assert.match(turn.blocked('para birimi belli değil', 'user'), /^Noted/)
        return { text: 'Dolar bazlı mı TL bazlı mı bakayım?' }
      }
      if (task.kind === 'part') return { text: `${task.part.title} hazır (${who.name})` }
      return { text: 'SONUÇ' }
    },
  })
  const h = setup(script)
  await h.t.open()
  h.t.hear('Şirketi araştırın')
  await h.t.run()
  assert.ok(h.said.includes('Bmele: Dolar bazlı mı TL bazlı mı bakayım?'))
  assert.ok(h.said.includes('Amele[part]: Bilanço: gelir ve borç hazır (Amele)'), 'the part that could go on did')
  assert.equal(h.mem.job?.state, 'waiting')
  assert.deepEqual(h.mem.job?.parts.map((p) => p.state), ['done', 'blocked', 'open'])
  assert.deepEqual(h.mem.job?.parts[1].waits, { why: 'para birimi belli değil', on: 'user' })
  const again = setup(script, five, { job: h.mem.job })
  await again.t.open()
  again.t.hear('dolar bazlı')
  await again.t.run()
  assert.equal(again.mem.job?.state, 'done')
  assert.equal(again.said[again.said.length - 1], 'Ahmet[close]: SONUÇ')
})

await test('a part that waits for another agent: that agent is asked at once, and its line frees the part', async () => {
  const backs: (string | undefined)[] = []
  const h = setup(
    research({
      react: (who, trig) => {
        if (trig.kind !== 'line') return { do: 'pass' }
        if (trig.by?.name === 'Bmele' && who === cmele) return { do: 'say', text: 'Konsolide rakamları kullan.' }
        if (trig.by) return { do: 'pass' }
        return who === ahmet ? { do: 'take', what: 'rapor', lead: true } : { do: 'pass' }
      },
      work: async (who, task, turn) => {
        if (task.kind === 'part' && who === bmele) {
          backs.push(task.part.back)
          if (!task.part.back) return turn.blocked('hangi rakamlar', 'Cmele'), { text: '@Cmele konsolide mi solo mu?' }
        }
        if (task.kind === 'part') return { text: `${who.name} bitti` }
        return { text: 'SONUÇ' }
      },
    }),
  )
  await h.t.open()
  h.t.hear('Şirketi araştırın')
  await h.t.run()
  assert.ok(h.said.indexOf('Bmele: @Cmele konsolide mi solo mu?') < h.said.indexOf('Cmele: Konsolide rakamları kullan.'))
  assert.deepEqual(backs, [undefined, 'Cmele answered what you asked: "Konsolide rakamları kullan."'])
  assert.equal(h.mem.job?.state, 'done')
})

await test('when the agent asked needs to work for the answer, that work becomes a part the waiting one needs', async () => {
  const h = setup(
    research({
      react: (who, trig) => {
        if (trig.kind !== 'line') return { do: 'pass' }
        if (trig.by?.name === 'Bmele' && who === cmele) return { do: 'take', what: 'kur tablosunu çıkarıyorum' }
        if (trig.by) return { do: 'pass' }
        return who === ahmet ? { do: 'take', what: 'rapor', lead: true } : { do: 'pass' }
      },
      work: async (who, task, turn) => {
        if (task.kind === 'part' && who === bmele && !task.part.back) return turn.blocked('kur lazım', 'Cmele'), { text: '@Cmele kur tablosu lazım' }
        if (task.kind === 'part') return { text: `${who.name}: ${task.part.title} (girdi: ${task.inputs.map((i) => i.n).join(',') || 'yok'})` }
        return { text: 'SONUÇ' }
      },
    }),
  )
  await h.t.open()
  h.t.hear('Şirketi araştırın')
  await h.t.run()
  assert.ok(h.said.includes('Cmele[part]: Cmele: kur tablosunu çıkarıyorum (girdi: yok)'))
  assert.ok(h.said.includes('Bmele[part]: Bmele: Son üç ayın haberleri (girdi: 4)'), 'the part that asked got the answer as an input')
  assert.equal(h.mem.job?.state, 'done')
})

await test('a part that fails is tried again; failing twice it goes to the lead, who gives it to someone else', async () => {
  const tried: string[] = []
  const h = setup(
    research({
      work: async (who, task, turn) => {
        if (task.kind === 'part' && task.part.n === 2) {
          tried.push(who.name)
          if (who === bmele) throw new Error('boom')
          return { text: 'Cmele haberleri çıkardı' }
        }
        if (task.kind === 'part') return { text: `${who.name} bitti` }
        if (task.kind === 'replan') return assert.match(task.reason, /part 2 \(Bmele\) is blocked: it failed twice: boom/), assert.equal(turn.reassign(2, 'Cmele'), "Part 2 is Cmele's now."), { text: 'Haberleri Cmele’ye verdim.' }
        return { text: 'SONUÇ' }
      },
    }),
  )
  h.t['d'].log = () => undefined
  await h.t.open()
  h.t.hear('Şirketi araştırın')
  await h.t.run()
  assert.deepEqual(tried, ['Bmele', 'Bmele', 'Cmele'])
  assert.ok(h.said.includes('Ahmet: Haberleri Cmele’ye verdim.'))
  assert.equal(h.mem.job?.state, 'done')
})

await test('running out of steps is not the end of a part: it goes on from where it stood, as often as it takes', async () => {
  const seen: (string | undefined)[] = []
  let turns = 0
  const h = setup({
    react: (who) => (who === bmele ? { do: 'take', what: 'uzun iş' } : { do: 'pass' }),
    work: async (_who, task) => {
      if (task.kind !== 'part') return null
      seen.push(task.part.soFar)
      turns++
      return turns < 3 ? { text: `buraya kadar ${turns}`, exhausted: true } : { text: 'bitti' }
    },
  })
  await h.t.open()
  h.t.hear('uzun bir iş')
  await h.t.run()
  assert.deepEqual(seen, [undefined, 'buraya kadar 1', 'buraya kadar 2'])
  assert.deepEqual(h.said, ['Bmele[part]: bitti'], 'what was reached half-way is not said as a result')
})

await test('a job that cannot move is re-planned by its lead; if nothing changes it is closed as it stands, said plainly', async () => {
  const kinds: string[] = []
  const h = setup(
    research({
      check: () => assert.fail('an answer that says what could not be done is not sent back for it'),
      work: async (who, task) => {
        kinds.push(task.kind === 'close' ? `close${task.asIs ? ':asIs' : ''}` : task.kind)
        if (task.kind === 'part' && who === bmele) return { text: 'devam', exhausted: true }
        if (task.kind === 'part') return { text: 'bitti' }
        if (task.kind === 'replan') return { text: '-' }
        return { text: 'Bilanço tamam; haberler çıkarılamadı (parça üç kez yarıda kaldı).' }
      },
    }),
  )
  await h.t.open()
  h.t.hear('Şirketi araştırın')
  await h.t.run()
  assert.deepEqual(kinds, ['part', 'part', 'part', 'part', 'replan', 'replan', 'close:asIs'])
  assert.equal(h.said[h.said.length - 1], 'Ahmet[close]: Bilanço tamam; haberler çıkarılamadı (parça üç kez yarıda kaldı).')
  assert.equal(h.mem.job?.state, 'done')
})

console.log('\n── talking it through ──')

await test('a discussion is a job: positions given blind and at once, replies once all are in, then the decision', async () => {
  const sawOthers: Record<string, number> = {}
  let inside = 0
  let most = 0
  const h = setup(
    {
      react: (who, trig) => (trig.kind === 'line' && !trig.by && who === ahmet ? { do: 'take', what: 'tartışma', lead: true } : { do: 'pass' }),
      brief: () => ({
        title: 'Faiz kararı öncesi pozisyon',
        parts: [
          { title: 'Görüş', owner: 'Amele' },
          { title: 'Görüş', owner: 'Bmele' },
          { title: 'Cevap', owner: 'Amele', needs: [1, 2] },
          { title: 'Cevap', owner: 'Bmele', needs: [1, 2] },
        ],
        decides: 'Ahmet',
      }),
      work: async (who, task, _turn, sit) => {
        if (task.kind === 'part') {
          if (task.part.title === 'Görüş') {
            inside++
            most = Math.max(most, inside)
            sawOthers[who.name] = sit.job!.parts.filter((p) => p.result).length
            await tick()
            inside--
            return { text: `${who.name} görüşü` }
          }
          return { text: `${who.name}: ${task.inputs.length} görüşe cevap` }
        }
        return { text: 'KARAR: azalt. Amele katılmıyor.' }
      },
    },
    [ahmet, amele, bmele],
  )
  await h.t.open()
  h.t.hear('Faiz kararı öncesi ne yapalım, tartışın')
  await h.t.run()
  assert.equal(most, 2, 'both positions were being written at once')
  assert.deepEqual(sawOthers, { Amele: 0, Bmele: 0 }, 'neither saw the other’s position while writing its own')
  assert.ok(h.said.includes('Amele[part]: Amele: 2 görüşe cevap'))
  assert.equal(h.said[h.said.length - 1], 'Ahmet[close]: KARAR: azalt. Amele katılmıyor.')
})

await test('a line said to the table by a working agent is heard by the others at work, and wakes whoever it names', async () => {
  const g = gate()
  let heard: string[] = []
  const h = setup(
    research({
      react: (who, trig) => {
        if (trig.kind !== 'line') return { do: 'pass' }
        if (trig.by?.name === 'Amele' && who === cmele) return { do: 'say', text: 'Gördüm, not ettim.' }
        if (trig.by) return { do: 'pass' }
        return who === ahmet ? { do: 'take', what: 'rapor', lead: true } : { do: 'pass' }
      },
      work: async (who, task, turn) => {
        if (task.kind === 'part' && who === amele) return assert.equal(turn.tell('@Cmele şirket geçen ay bölünmüş: eski rakamlar karşılaştırılamaz.'), 'Said at the table.'), { text: 'bilanço tamam' }
        if (task.kind === 'part' && who === bmele) return await g.wait, (heard = turn.heard()), { text: 'haberler tamam' }
        return { text: 'SONUÇ' }
      },
    }),
  )
  await h.t.open()
  h.t.hear('Şirketi araştırın')
  const run = h.t.run()
  await until(() => h.said.includes('Cmele: Gördüm, not ettim.'), 'Cmele reacted to being named')
  g.open()
  await run
  assert.ok(heard.includes('Amele: @Cmele şirket geçen ay bölünmüş: eski rakamlar karşılaştırılamaz.'))
  assert.ok(heard.some((l) => l.startsWith('Amele finished part 1')))
})

console.log('\n── after a restart ──')

await test('a job that was being worked when the server went down is taken up from its board', async () => {
  const first = setup(research({ work: async (who, task) => (task.kind === 'part' && who === amele ? { text: 'bilanço tamam' } : await new Promise(() => undefined)) }))
  await first.t.open()
  first.t.hear('Şirketi araştırın')
  void first.t.run()
  await until(() => first.mem.job?.parts[0].state === 'done' && first.mem.job?.parts[1].state === 'working', 'one part done, one in the middle')
  // the process dies here; a new one reads the board
  const worked: string[] = []
  const h = setup(research({ work: async (who, task) => (worked.push(task.kind === 'part' ? `part ${task.part.n}` : task.kind), { text: `${who.name} bitti` }) }), five, { job: first.mem.job })
  assert.ok(await h.t.open())
  h.t.resume()
  await h.t.run()
  assert.deepEqual(worked, ['part 2', 'part 3', 'close'], 'what was done is not done again')
  assert.equal(h.mem.job?.state, 'done')
})

console.log('\n── the table in words ──')

await test('every agent is told the same table: who sits at it, the rules, the job, the parts and their results', () => {
  const job: Job = {
    id: 'j', state: 'working', title: 'Şirket raporu', why: 'Karar verecek', done: 'Tek sayfa', limits: '', lead: 'ahmet', decides: 'the user', checker: null, briefed: true, checks: 0, stuck: 0, replans: 0, fails: 0, talk: 0, asked: ['Şirketi araştırın'], createdAt: 0, updatedAt: 0,
    parts: [
      { id: 'a', n: 1, title: 'Bilanço', owner: 'amele', needs: [], state: 'done', result: 'Gelir 12 mlr $', files: ['/mnt/user-data/outputs/b.csv'], returns: 0, runs: 0, fails: 0, updatedAt: 0 },
      { id: 'b', n: 2, title: 'Haberler', owner: 'bmele', needs: [], state: 'blocked', waits: { why: 'hangi dönem', on: 'user' }, returns: 0, runs: 0, fails: 0, updatedAt: 0 },
      { id: 'c', n: 3, title: 'Özet', owner: 'ahmet', needs: ['a', 'b'], state: 'open', returns: 0, runs: 0, fails: 0, updatedAt: 0 },
    ],
  }
  const text = situationText({ seats: five, me: bmele, lead: ahmet, rules: 'Cmele keeps quiet until called', notes: ['Split news by quarter'], job, lately: [{ by: null, text: 'Şirketi araştırın' }, { by: 'Bmele', text: 'Hangi dönem?' }], talk: [] }, { lately: true })
  for (const want of ['- Bmele (you)', 'Who leads when the user has not said: Ahmet.', 'Cmele keeps quiet until called', '- Split news by quarter', '[On the board — working]', 'Done means: Tek sayfa', '1. [done] Bilanço — Amele', 'result: Gelir 12 mlr $', 'files: /mnt/user-data/outputs/b.csv', '2. [waiting] Haberler — you (Bmele)', 'waits for the user: hangi dönem', '3. [not started] Özet — Ahmet (after 1, 2)', 'The user: Şirketi araştırın', 'You (Bmele): Hangi dönem?'])
    assert.ok(text.includes(want), `missing: ${want}\n${text}`)
  assert.ok(boardText(job, five, ahmet).includes('led by you (Ahmet)'))
  assert.ok(situationText({ seats: five, me: ahmet, lead: ahmet, rules: '', notes: [], job: null, lately: [], talk: [] }).includes('Nothing: no job is open.'))
})

console.log('\n── the board is the only assignment ──')

await test('the lead hands out by hand and says so with @names: nobody reacts with "I will", and nobody gets the same work twice', async () => {
  let handed = false
  const h = setup(
    research({
      brief: () => null, // no lay-out came back: the lead does it in a turn of work
      react: (who, trig) => (trig.kind !== 'line' ? { do: 'pass' } : trig.by ? { do: 'take', what: `${who.name}: yapacağım` } : who === ahmet ? { do: 'take', what: 'rapor', lead: true } : { do: 'pass' }),
      work: async (who, task, turn) => {
        if (task.kind === 'part' && who === ahmet && !handed) {
          handed = true
          turn.tell('@Amele tarihler sende, @Bmele çeyrekler sende.')
          turn.addPart('Tarihler', 'Amele')
          turn.addPart('Çeyrekler', 'Bmele')
          return { text: 'Dağıttım.' }
        }
        if (task.kind === 'part') return { text: `${task.part.title} hazır (${who.name})` }
        return { text: 'SONUÇ' }
      },
    }),
  )
  await h.t.open()
  h.t.hear('Şirketi araştırın')
  await h.t.run()
  assert.ok(!h.reacts.some((r) => r.trig.kind === 'line' && r.trig.by?.name === 'Ahmet'), 'what the lead says while handing out calls nobody to react')
  assert.deepEqual(h.mem.job?.parts.map((p) => `${p.owner}:${p.title}`), ['ahmet:rapor', 'amele:Tarihler', 'bmele:Çeyrekler'])
  assert.equal(h.said.filter((x) => x.startsWith('Amele[part]')).length, 1, 'each result is said once')
})

await test('saying "I will" does not put a second part on the board for someone who still has one', async () => {
  const g = gate()
  const h = setup(
    research({
      react: (who, trig) => (trig.kind !== 'line' || trig.by ? { do: 'pass' } : trig.text.startsWith('ayrıca') ? (who === cmele ? { do: 'take', what: 'ona da bakarım' } : { do: 'pass' }) : who === ahmet ? { do: 'take', what: 'rapor', lead: true } : { do: 'pass' }),
      brief: () => ({ ends: 'answer', parts: [{ title: 'Bilanço', owner: 'Amele' }, { title: 'Haberler', owner: 'Bmele' }, { title: 'Kur', owner: 'Cmele', needs: [1] }] }),
      work: async (who, task) => (task.kind === 'part' && who === amele ? (await g.wait, { text: 'bilanço' }) : { text: `${who.name} bitti` }),
    }),
  )
  await h.t.open()
  h.t.hear('Şirketi araştırın')
  const run = h.t.run()
  await until(() => h.works.some((w) => w.who === 'Bmele'), 'work has begun')
  h.t.hear('ayrıca kur riskine de bakın') // Cmele is free (its part waits for part 1) and answers "I will"
  await until(() => h.reacts.some((r) => r.who === 'Cmele' && line(r.trig).startsWith('ayrıca')), 'Cmele reacted')
  g.open()
  await run
  assert.equal(h.mem.job?.parts.filter((p) => p.owner === 'cmele').length, 1)
})

await test('a line that only informs calls nobody whose own part is still waiting; a question does', async () => {
  const g = gate()
  const h = setup(
    research({
      brief: () => ({ ends: 'answer', parts: [{ title: 'Bilanço', owner: 'Amele' }, { title: 'Özet tablo', owner: 'Cmele', needs: [1] }] }),
      react: (who, trig) => (trig.kind !== 'line' ? { do: 'pass' } : trig.by ? { do: 'say', text: trig.text.includes('?') ? 'Konsolide.' : 'Not aldım.' } : who === ahmet ? { do: 'take', what: 'rapor', lead: true } : { do: 'pass' }),
      work: async (who, task, turn) => {
        if (task.kind === 'part' && who === amele) {
          turn.tell('@Cmele EPS rakamı GAAP değil, düzeltilmiş.')
          turn.tell('@Asistan EPS rakamı GAAP değil.')
          turn.tell('@Cmele konsolide mi solo mu kullanacaksın?')
          await g.wait
          return { text: 'bilanço' }
        }
        return { text: `${who.name} bitti` }
      },
    }),
  )
  await h.t.open()
  h.t.hear('Şirketi araştırın')
  const run = h.t.run()
  await until(() => h.said.includes('Cmele: Konsolide.'), 'the question was answered')
  g.open()
  await run
  const toCmele = h.reacts.filter((r) => r.who === 'Cmele' && r.trig.kind === 'line' && r.trig.by).map((r) => line(r.trig))
  assert.deepEqual(toCmele, ['@Cmele konsolide mi solo mu kullanacaksın?'], 'Cmele has a part waiting: it reads the information when it starts, and was called only for the question')
  assert.ok(h.reacts.some((r) => r.who === 'Asistan' && line(r.trig) === '@Asistan EPS rakamı GAAP değil.'), 'someone with no part of its own is told')
})

await test('someone who has just spoken is not called again by a line said at the same moment', async () => {
  const h = setup({
    react: (who, trig) => {
      if (trig.kind !== 'line') return null
      if (trig.by) return { do: 'say', text: 'Tamam, bir daha geç kalmam.' }
      return who === ahmet ? { do: 'say', text: '@Asistan geç kaldın, haddini bil.' } : who === asistan ? { do: 'say', text: 'Geç kaldım Patron, haklısın.' } : { do: 'pass' }
    },
  })
  await h.t.open()
  h.t.hear('asistan geç cevap verdi')
  await h.t.run()
  assert.deepEqual(h.said.sort(), ['Ahmet: @Asistan geç kaldın, haddini bil.', 'Asistan: Geç kaldım Patron, haklısın.'])
})

await test('work starts when whoever takes it has reacted: a slow reaction elsewhere is not waited for', async () => {
  const slow = gate()
  let laidOutAt = 0
  const t0 = Date.now()
  const h = setup(
    research({
      react: async (who, trig) => {
        if (trig.kind !== 'line' || trig.by) return { do: 'pass' }
        if (who === cmele) return await slow.wait, { do: 'take', what: 'geç kalan teklif' }
        return who === ahmet ? { do: 'take', what: 'rapor', lead: true } : { do: 'pass' }
      },
      brief: () => ((laidOutAt = Date.now() - t0), { ends: 'answer', parts: [{ title: 'Bilanço', owner: 'Amele' }, { title: 'Haberler', owner: 'Bmele' }] }),
    }),
  )
  await h.t.open()
  h.t.hear('Şirketi araştırın')
  const run = h.t.run()
  await until(() => h.mem.job?.state === 'done', 'the job ran to its end while one agent had still not reacted', 4000)
  assert.ok(laidOutAt > 0 && laidOutAt < 1500, `the lay-out began after the short wait (${laidOutAt} ms)`)
  slow.open()
  await run
  assert.deepEqual(h.mem.job?.parts.map((p) => p.owner), ['amele', 'bmele'], 'an offer that comes after the board was laid out changes nothing')
})

await test('when the user names someone else to write the answer, that one writes it once and the lead only reads it', async () => {
  const wrote: string[] = []
  let read = ''
  const h = setup(
    research({
      brief: () => ({ ends: 'answer', writer: 'Asistan', parts: [{ title: 'Bilanço', owner: 'Amele' }, { title: 'Haberler', owner: 'Bmele' }] }),
      work: async (who, task) => (task.kind === 'close' ? (wrote.push(who.name), { text: 'ÖZET' }) : { text: `${who.name} bitti` }),
      check: (who) => ((read = who.name), { ok: true }),
    }),
  )
  await h.t.open()
  h.t.hear('Şirketi araştırın, özeti Asistan yazsın')
  await h.t.run()
  assert.deepEqual(wrote, ['Asistan'])
  assert.equal(read, 'Ahmet')
  assert.equal(h.said[h.said.length - 1], 'Asistan[close]: ÖZET')
  assert.equal(h.said.filter((x) => x.includes('[close]')).length, 1, 'written once: no second and third version')
})

console.log('\n── a job is followed to its end ──')

await test('a job someone simply took is not left standing when its part is done: the lead says what is next, lays it out, and it goes on — the user writes nothing', async () => {
  const briefs: { next?: string; parts: number; talk: string[] }[] = []
  let asks = 0
  const h = setup({
    react: (who, trig) => {
      if (trig.kind === 'line') return !trig.by && who === ahmet ? { do: 'take', what: 'Grubu araştırıp masaya anlatacağım' } : { do: 'pass' }
      if (trig.kind === 'next') return who !== ahmet ? assert.fail('only the one who follows the job is asked') : ++asks === 1 ? { do: 'take', what: 'Kıtalar ve nakarat yazılacak', lead: true } : { do: 'pass' }
      return { do: 'pass' }
    },
    brief: (lead, _offers, sit) => {
      briefs.push({ next: sit.job?.next, parts: sit.job?.parts.length ?? 0, talk: sit.talk.map((l) => `${l.by ?? 'USER'}: ${l.text}`) })
      return { ends: 'answer', parts: [{ title: 'Kıta 1', owner: 'Amele' }, { title: 'Nakarat', owner: 'Bmele' }], say: 'Amele kıta 1, Bmele nakarat.' }
    },
    work: async (who, task) => (task.kind === 'part' ? { text: `${task.part.title} hazır (${who.name})` } : task.kind === 'close' ? { text: 'ŞARKI: kıta 1 + nakarat.' } : null),
    check: () => ({ ok: true }),
  })
  await h.t.open()
  h.t.hear('Dedublüman tarzında bir şarkı yazın')
  await h.t.run()
  assert.deepEqual(briefs.map((b) => [b.next, b.parts]), [['Kıtalar ve nakarat yazılacak', 1]], 'the next step is laid out with what is done still on the board')
  assert.deepEqual(briefs[0].talk.slice(0, 2), ['USER: Dedublüman tarzında bir şarkı yazın', 'Ahmet: Grubu araştırıp masaya anlatacağım hazır (Ahmet)'], 'and with the whole talk in front of the lead')
  const at = (x: string) => h.said.findIndex((l) => l.startsWith(x))
  assert.ok(at('Ahmet: Amele kıta 1') > 0 && at('Amele[part]: Kıta 1') > at('Ahmet: Amele kıta 1') && at('Bmele[part]: Nakarat') > at('Ahmet: Amele kıta 1'))
  assert.equal(h.said[h.said.length - 1], 'Ahmet[close]: ŞARKI: kıta 1 + nakarat.')
  assert.deepEqual(h.mem.job?.parts.map((p) => [p.n, p.state]), [[1, 'done'], [2, 'done'], [3, 'done']])
  assert.equal(h.mem.job?.state, 'done')
})

await test('when that was all the user asked for, the one who follows it passes and nothing more is said or done', async () => {
  const h = setup({
    react: (who, trig) => (trig.kind === 'line' ? (!trig.by && who === bmele ? { do: 'take', what: 'ACME gelirine bakıyorum' } : { do: 'pass' }) : { do: 'pass' }),
    brief: () => assert.fail('nothing is laid out'),
    work: async () => ({ text: 'Gelir 12,4 mlr $.' }),
  })
  await h.t.open()
  h.t.hear('Bmele ACME gelirine bak')
  await h.t.run()
  assert.deepEqual(h.said, ['Bmele[part]: Gelir 12,4 mlr $.'])
  assert.deepEqual(h.reacts.filter((r) => r.trig.kind === 'next').map((r) => r.who), ['Ahmet'])
  assert.equal(h.mem.job?.state, 'done')
})

await test('a lead that laid out only the first step is asked again when it is in — a one-part step too — and carries the job through every step', async () => {
  let asked = 0
  const h = setup({
    react: (who, trig) => {
      if (trig.kind === 'line') return !trig.by && who === ahmet ? { do: 'take', what: 'Üç adımlı iş', lead: true } : { do: 'pass' }
      if (trig.kind === 'next') return ++asked === 1 ? { do: 'take', what: 'İkinci adım', lead: true } : { do: 'pass' }
      return { do: 'pass' }
    },
    brief: (_l, _o, sit) => (sit.job?.parts.length ? { ends: 'answer', parts: [{ title: 'Adım 2', owner: 'Cmele' }] } : { ends: 'answer', title: 'Üç adım', done: 'üç adım da bitti', parts: [{ title: 'Adım 1', owner: 'Bmele' }] }),
    work: async (who, task, turn) => {
      if (task.kind === 'part') return { text: `${task.part.title} bitti` }
      // (the lead reads the parts: the third step is still owed, so it puts it on the board itself)
      if (task.kind === 'close' && !h.mem.job?.parts.some((p) => p.title === 'Adım 3')) return turn.addPart('Adım 3', 'Amele'), { text: '-' }
      return { text: 'ÜÇ ADIM: hepsi tamam.' }
    },
    check: () => ({ ok: true }),
  })
  await h.t.open()
  h.t.hear('üç adımlı işi yapın, Ahmet yürütsün')
  await h.t.run()
  assert.deepEqual(h.said.filter((l) => l.includes('[part]') || l.includes('[close]')), ['Bmele[part]: Adım 1 bitti', 'Cmele[part]: Adım 2 bitti', 'Amele[part]: Adım 3 bitti', 'Ahmet[close]: ÜÇ ADIM: hepsi tamam.'])
  assert.equal(h.mem.job?.done, 'üç adım da bitti', 'what the job was for is kept when a later step is laid out')
  assert.equal(h.mem.job?.state, 'done')
})

await test('work that is talked over: each time parts come in everyone has their say, the lead reads it and puts the next step on the board, and at the end the answer is written once', async () => {
  const seen: string[] = []
  let closes = 0
  const h = setup({
    react: (who, trig) => {
      if (trig.kind === 'line') return !trig.by && who === ahmet ? { do: 'take', what: 'Şarkı', lead: true } : { do: 'pass' }
      if (trig.kind === 'round') {
        const brought = h.said.filter((l) => l.includes('[part]')).length
        if (who === cmele) seen.push(`round ${trig.n} after ${brought} parts`)
        return trig.n === 1 && who === cmele && brought === 2 ? { do: 'say', text: 'Kıta 1 düz kalmış; nakarat iyi.' } : { do: 'pass' }
      }
      return assert.fail(`unexpected ${trig.kind}`)
    },
    brief: () => ({ ends: 'answer', talks: true, title: 'Şarkı', parts: [{ title: 'Kıta 1', owner: 'Amele' }, { title: 'Nakarat', owner: 'Bmele' }] }),
    work: async (who, task, turn) => {
      if (task.kind === 'part') return { text: `${task.part.title} (${who.name})` }
      if (task.kind === 'close') return ++closes === 1 ? (turn.addPart('Kıta 1 yeniden: düz kalmış', 'Amele'), { text: '-' }) : { text: 'ŞARKI: tamamı.' }
      return null
    },
    check: () => ({ ok: true }),
  })
  await h.t.open()
  h.t.hear('Bir şarkı yazın, birlikte çalışın')
  await h.t.run()
  assert.deepEqual(seen, ['round 1 after 2 parts', 'round 2 after 2 parts', 'round 1 after 3 parts'], 'what came in was talked over — and so was the piece that was done again')
  const at = (x: string) => h.said.findIndex((l) => l.startsWith(x))
  assert.ok(at('Cmele: Kıta 1 düz kalmış') > at('Bmele[part]: Nakarat') && at('Amele[part]: Kıta 1 yeniden') > at('Cmele: Kıta 1 düz kalmış'))
  assert.equal(h.said.filter((l) => l.includes('[close]')).length, 1)
  assert.equal(h.said[h.said.length - 1], 'Ahmet[close]: ŞARKI: tamamı.')
  assert.equal(h.mem.job?.state, 'done')
})

await test('work that is talked over is criticised, not argued out for ever: after three rounds its lead reads what was said and decides', async () => {
  const rounds: number[] = []
  const h = setup({
    react: (who, trig) => {
      if (trig.kind === 'line') return !trig.by && who === ahmet ? { do: 'take', what: 'Şarkı', lead: true } : { do: 'pass' }
      if (trig.kind === 'round') return who === amele ? (rounds.push(trig.n), { do: 'say', text: `Bir itiraz daha (${trig.n}).` }) : { do: 'pass' }
      return assert.fail(`unexpected ${trig.kind}`)
    },
    brief: () => ({ ends: 'answer', talks: true, title: 'Şarkı', parts: [{ title: 'Kıta', owner: 'Bmele' }, { title: 'Nakarat', owner: 'Cmele' }] }),
    work: async (who, task) => (task.kind === 'part' ? { text: `${task.part.title} (${who.name})` } : { text: 'ŞARKI: karar verdim, bu hali kalıyor.' }),
    check: () => ({ ok: true }),
  })
  await h.t.open()
  h.t.hear('Bir şarkı yazın, birlikte çalışın')
  await h.t.run()
  assert.deepEqual(rounds, [1, 2, 3])
  assert.equal(h.said[h.said.length - 1], 'Ahmet[close]: ŞARKI: karar verdim, bu hali kalıyor.')
  assert.equal(h.mem.job?.state, 'done')
})

await test('a first step of one part in a job that is talked over: when the talk is quiet the lead is ASKED what is next — it is not handed a turn in which "I will set up the parts" could end the job', async () => {
  let asks = 0
  const h = setup({
    react: (who, trig) => {
      if (trig.kind === 'line') return !trig.by && who === ahmet ? { do: 'take', what: 'Şarkı', lead: true } : { do: 'pass' }
      if (trig.kind === 'next') return ++asks === 1 ? { do: 'take', what: 'Kıta ve nakarat yazılacak', lead: true } : { do: 'pass' }
      return { do: 'pass' }
    },
    brief: (_l, _o, sit) => (sit.job?.parts.length ? { ends: 'answer', talks: true, parts: [{ title: 'Kıta', owner: 'Amele' }, { title: 'Nakarat', owner: 'Bmele' }] } : { ends: 'answer', talks: true, title: 'Şarkı', parts: [{ title: 'Üslup notu', owner: 'Asistan' }] }),
    work: async (who, task) => (task.kind === 'part' ? { text: `${task.part.title} (${who.name})` } : { text: 'ŞARKI: tamamı.' }),
    check: () => ({ ok: true }),
  })
  await h.t.open()
  h.t.hear('Şarkı yazın: önce üsluba bakın, sonra yazın, tartışın')
  await h.t.run()
  assert.deepEqual(h.said.filter((l) => l.includes('[part]') || l.includes('[close]')), ['Asistan[part]: Üslup notu (Asistan)', 'Amele[part]: Kıta (Amele)', 'Bmele[part]: Nakarat (Bmele)', 'Ahmet[close]: ŞARKI: tamamı.'])
  assert.equal(h.works.filter((w) => w.task.kind === 'close').length, 1, 'the closing turn came once, to write the answer')
  assert.equal(asks, 2)
})

await test('the lead says the answer is to be written now and lays out nothing more: then it IS written — a job of one part is not closed with nothing said', async () => {
  const h = setup({
    react: (who, trig) => (trig.kind === 'line' ? (!trig.by && who === ahmet ? { do: 'take', what: 'Şarkı', lead: true } : { do: 'pass' }) : trig.kind === 'next' ? { do: 'take', what: 'Şimdi sözü yazıyorum', lead: true } : { do: 'pass' }),
    brief: (_l, _o, sit) => (sit.job?.parts.length ? { ends: 'answer', parts: [] } : { ends: 'answer', title: 'Şarkı', parts: [{ title: 'Üslup notu', owner: 'Asistan' }] }),
    work: async (who, task) => (task.kind === 'part' ? { text: 'Üslup: kısa dize, itiraf.' } : { text: 'ŞARKI: sekiz dize.' }),
    check: () => ({ ok: true }),
  })
  await h.t.open()
  h.t.hear('Şarkı yazın')
  await h.t.run()
  assert.deepEqual(h.said, ['Asistan[part]: Üslup: kısa dize, itiraf.', 'Ahmet[close]: ŞARKI: sekiz dize.'])
  assert.equal(h.mem.job?.state, 'done')
})

await test('the same check offered by three in one round is put on the board once; a different check is not held back', async () => {
  let asked = 0
  const h = setup({
    react: (who, trig) => {
      if (trig.kind === 'line') return !trig.by && who === ahmet ? { do: 'take', what: 'Tarama', lead: true } : { do: 'pass' }
      if (trig.kind === 'round' && trig.n === 1 && h.mem.job?.parts.length === 1) {
        if (who === amele) return { do: 'take', what: '$WDAY +%17,7 büyümesinin payda kesintisi olup olmadığını kontrol edeceğim' }
        if (who === bmele) return { do: 'take', what: '$WDAY +%17,7 büyümesi payda kesintisinden mi, kontrol edeceğim' }
        if (who === cmele) return { do: 'take', what: '$WDAY +%17,7 payda kesintisi mi, vergi kalemiyle birlikte kontrol' }
        if (who === asistan) return { do: 'take', what: '$BKNG borç ve 52 haftalık düşüşüne bakacağım' }
      }
      return trig.kind === 'next' ? (++asked, { do: 'pass' }) : { do: 'pass' }
    },
    brief: () => ({ ends: 'answer', talks: true, title: 'Tarama', criteria: 'İleri EPS ≥ %15 (şirketin kendi mali yılı, _estimates); net borç/FAVÖK ≤ 2,5; tepeden düşüş ≤ %35', parts: [{ title: 'Tarama', owner: 'Ahmet' }] }),
    work: async (who, task) => (task.kind === 'part' ? { text: `${task.part.title} bitti` } : { text: 'SIRALAMA.' }),
    check: () => ({ ok: true }),
  })
  await h.t.open()
  h.t.hear('Tarayın, en iyi 3’ü sıralayın')
  await h.t.run()
  const titles = h.mem.job!.parts.map((p) => `${p.n}:${p.title}`)
  assert.equal(titles.filter((t) => t.includes('$WDAY')).length, 1, titles.join(' | '))
  assert.equal(titles.filter((t) => t.includes('$BKNG')).length, 1)
  assert.ok(alike('$WDAY +%17,7 büyümesinin payda kesintisi olup olmadığını kontrol edeceğim', '$WDAY +%17,7 büyümesi payda kesintisinden mi, kontrol edeceğim'))
  assert.ok(!alike('$WDAY +%17,7 payda kesintisi', '$BKNG borç ve 52 haftalık düşüş'))
  // the rules set before the work stand on the board for everyone
  const sit = h.works.find((w) => w.task.kind === 'part')!.sit
  assert.ok(boardText(sit.job!, five, ahmet).includes('Judged by (set before the work; a rule not here is someone\'s own assumption and is said to be one): İleri EPS ≥ %15'))
})

await test('in the talk the lead says "now the report": that is laid out like any next step — no part for it, the answer is written once at the close', async () => {
  let briefs = 0
  const h = setup({
    react: (who, trig) => {
      if (trig.kind === 'line') return !trig.by && who === ahmet ? { do: 'take', what: 'Üç hisse', lead: true } : { do: 'pass' }
      if (trig.kind === 'round') return who === ahmet && trig.n === 1 ? { do: 'take', what: 'Raporu yazıyorum: üç isim, tutar, bant', lead: true } : { do: 'pass' }
      return { do: 'pass' }
    },
    brief: (_l, _o, sit) => (++briefs, sit.job?.parts.length ? { ends: 'answer', parts: [] } : { ends: 'answer', talks: true, title: 'Üç hisse', parts: [{ title: 'Yazılım', owner: 'Amele' }, { title: 'Sağlık', owner: 'Bmele' }] }),
    work: async (who, task) => (task.kind === 'part' ? { text: `${task.part.title} listesi` } : task.kind === 'close' ? { text: 'RAPOR: WDAY 350, ABBV 350, UNH 300.' } : assert.fail(`no ${task.kind} turn here`)),
    check: () => ({ ok: true }),
  })
  await h.t.open()
  h.t.hear('Üç hisse bulun, tek rapor')
  await h.t.run()
  assert.equal(briefs, 2, 'the step was laid out, not re-planned')
  assert.equal(h.mem.job?.parts.length, 2, 'no part was made for the report')
  assert.equal(h.said[h.said.length - 1], 'Ahmet[close]: RAPOR: WDAY 350, ABBV 350, UNH 300.')
  assert.equal(h.mem.job?.state, 'done')
})

console.log('\n── thinking it through together ──')

const committee = (over: Script = {}): Script => ({
  react: (who, trig) => (trig.kind === 'line' && !trig.by && who === ahmet ? { do: 'take', what: 'AVGO’yu artıralım mı?', lead: true } : { do: 'pass' }),
  brief: () => ({ ends: 'discussion', title: 'AVGO’yu artıralım mı?', done: 'Artır / tut / azalt', parts: [{ title: 'Son çeyrek rakamları', owner: 'Bmele' }, { title: 'Son haberler', owner: 'Cmele' }], say: 'Bmele rakamlar, Cmele haberler; sonra konuşuruz.' }),
  work: async (who, task) => (task.kind === 'part' ? { text: `${task.part.title}: bulgu (${who.name})` } : assert.fail(`nobody writes a discussion up (${task.kind})`)),
  check: () => assert.fail('there is no answer to read'),
  ...over,
})

await test('what is brought to the table is talked over by everyone; it goes round while something new is said; then each gives its position — and nobody sums it up', async () => {
  const rounds: number[] = []
  const h = setup(
    committee({
      react: (who, trig) => {
        if (trig.kind === 'line') return !trig.by && who === ahmet ? { do: 'take', what: 'AVGO’yu artıralım mı?', lead: true } : { do: 'pass' }
        if (trig.kind === 'round') {
          if (who === ahmet) rounds.push(trig.n)
          if (trig.n === 1) return who === amele ? { do: 'say', text: 'Katılmıyorum: marj tek seferlik gelirle şişmiş.' } : who === ahmet ? { do: 'say', text: 'Bence artıralım: büyüme hızlanıyor.' } : { do: 'pass' }
          if (trig.n === 2) return who === bmele ? { do: 'say', text: 'Amele haklı: düzeltilmiş marj %48, %54 değil.' } : { do: 'pass' }
          return { do: 'pass' }
        }
        if (trig.kind === 'stance') return { do: 'say', text: who === amele ? 'Katılmıyorum — marj düzelene kadar tut.' : 'Katılıyorum, ama küçük artır.' }
        return null
      },
    }),
  )
  await h.t.open()
  h.t.hear('AVGO’yu artıralım mı, tartışın')
  await h.t.run()
  assert.deepEqual(rounds, [1, 2, 3], 'two rounds brought something new; the third brought nothing and ended the talk')
  const at = (x: string) => h.said.findIndex((l) => l.startsWith(x))
  assert.ok(at('Bmele[part]') >= 0 && at('Cmele[part]') >= 0 && at('Amele: Katılmıyorum: marj') > Math.max(at('Bmele[part]'), at('Cmele[part]')), 'the talk began once what was looked up was on the table')
  assert.ok(at('Bmele: Amele haklı') > at('Amele: Katılmıyorum: marj'))
  assert.deepEqual(h.said.slice(-5).sort(), ['Ahmet: Katılıyorum, ama küçük artır.', 'Amele: Katılmıyorum — marj düzelene kadar tut.', 'Asistan: Katılıyorum, ama küçük artır.', 'Bmele: Katılıyorum, ama küçük artır.', 'Cmele: Katılıyorum, ama küçük artır.'], 'each one’s own position, the dissent beside the majority')
  assert.ok(!h.said.some((l) => l.includes('[close]')))
  assert.equal(h.mem.job?.state, 'done')
  assert.equal(h.mem.job?.ends, 'discussion')
})

await test('in a round each one has the WHOLE talk in front of it — the request, every finding in full, every line said — however long it has run', async () => {
  const long = `Rakamlar: ${'gelir +%86, marj %54, nakit akışı güçlü; '.repeat(40)}son satır: düzeltilmiş marj %48.`
  let seen: Situation<Seat> | null = null
  let stance: Situation<Seat> | null = null
  const filler = (n: number) => `Yeni bir nokta ${n}: ${'ayrıntı '.repeat(120)}bitti ${n}.`
  const h = setup(
    committee({
      work: async (who, task) => (task.kind === 'part' ? { text: who === bmele ? long : 'Haberler: yeni sözleşme.' } : assert.fail('nobody writes a discussion up')),
      react: (who, trig, sit) => {
        if (trig.kind === 'line') return !trig.by && who === ahmet ? { do: 'take', what: 'AVGO’yu artıralım mı?', lead: true } : { do: 'pass' }
        if (trig.kind === 'round') {
          if (trig.n === 6 && who === cmele) seen = sit
          return trig.n <= 5 && who === amele ? { do: 'say', text: filler(trig.n) } : { do: 'pass' }
        }
        if (trig.kind === 'stance') return who === cmele ? ((stance = sit), { do: 'say', text: 'Katılıyorum.' }) : { do: 'say', text: 'Katılıyorum.' }
        return null
      },
    }),
  )
  await h.t.open()
  h.t.hear('AVGO’yu artıralım mı, tartışın')
  await h.t.run()
  assert.ok(seen && stance)
  const talk = seen!.talk.map((l) => `${l.by ?? 'USER'}: ${l.text}`)
  assert.equal(talk[0], 'USER: AVGO’yu artıralım mı, tartışın', 'it begins with what the user asked')
  assert.ok(talk.includes(`Bmele: ${long}`), 'a finding is there to its last word, not cut short')
  for (let n = 1; n <= 5; n++) assert.ok(talk.includes(`Amele: ${filler(n)}`), `round ${n}’s line is still in front of everyone in round 6`)
  const text = situationText(seen!, { full: true, talk: true })
  assert.ok(text.includes('[The talk on this so far — everything said, in order]') && text.includes('son satır: düzeltilmiş marj %48.') && text.includes('bitti 1.'))
  assert.ok(stance!.talk.length >= talk.length, 'and so it is when each gives its position')
  assert.equal(h.mem.job?.state, 'done')
})

await test('the talk a round shows belongs to the job on the board: what was said before it was asked for is not carried in', async () => {
  let seen: Situation<Seat> | null = null
  const h = setup(
    committee({
      brief: () => ({ ends: 'discussion', title: 'Nakit', parts: [], say: 'Görüşler?' }),
      react: (who, trig, sit) => {
        if (trig.kind === 'line') return !trig.by && who === ahmet ? { do: 'take', what: 'Nakit', lead: true } : { do: 'pass' }
        if (trig.kind === 'round') return (seen ??= sit), { do: 'pass' }
        return { do: 'say', text: 'Katılıyorum.' }
      },
    }),
  )
  await h.t.open([{ by: null, text: 'selam', at: 1 }, { by: 'Bmele', text: 'Selam.', at: 2 }])
  h.t.hear('Nakitte mi kalalım, tartışın')
  await h.t.run()
  assert.deepEqual(seen!.talk.map((l) => `${l.by ?? 'USER'}: ${l.text}`), ['USER: Nakitte mi kalalım, tartışın', 'Ahmet: Görüşler?'])
})

await test('a job taken up again from its board — after a restart, or when the user comes back to it — has its whole talk again, from the line that asked for it', async () => {
  let seen: Situation<Seat> | null = null
  const job: Job = {
    id: 'j', state: 'talking', ends: 'discussion', rounds: 1, title: 'AVGO', why: '', done: '', limits: '', lead: 'ahmet', decides: 'the user', checker: null, briefed: true, checks: 0, stuck: 0, replans: 0, fails: 0, talk: 0, asked: ['AVGO’yu artıralım mı'], createdAt: 100, updatedAt: 100,
    parts: [{ id: 'a', n: 1, title: 'Rakamlar', owner: 'bmele', needs: [], state: 'done', result: 'Gelir +%86', returns: 0, runs: 0, fails: 0, updatedAt: 0 }],
  }
  const long = `Katılmıyorum: ${'marj tek seferlik gelirle şişmiş; '.repeat(60)}bitti.`
  const h = setup(committee({ react: (who, trig, sit) => (trig.kind === 'round' ? ((seen ??= sit), { do: 'pass' }) : trig.kind === 'stance' ? { do: 'say', text: 'Katılıyorum.' } : { do: 'pass' }) }), five, { job })
  await h.t.open([
    { by: null, text: 'dünkü konu kapandı', at: 10 },
    { by: 'Ahmet', text: 'Tamam.', at: 11 },
    { by: null, text: 'AVGO’yu artıralım mı, tartışın', at: 99 },
    { by: 'Cmele', text: 'Önce rakamları görelim.', at: 99 },
    { by: 'Ahmet', text: 'Bmele rakamlar; sonra konuşuruz.', at: 101 },
    { by: 'Bmele', text: 'Gelir +%86', at: 150 },
    { by: 'Amele', text: long, at: 160 },
  ])
  h.t.resume()
  await h.t.run()
  assert.deepEqual(seen!.talk.map((l) => `${l.by ?? 'USER'}: ${l.text}`), ['USER: AVGO’yu artıralım mı, tartışın', 'Cmele: Önce rakamları görelim.', 'Ahmet: Bmele rakamlar; sonra konuşuruz.', 'Bmele: Gelir +%86', `Amele: ${long}`])
})

await test('a discussion in steps: when the talk falls quiet the one who follows it says there is more to look up, lays it out, and the table talks again over what comes back — then each gives its position', async () => {
  let follow = 0
  const order: string[] = []
  const h = setup(
    committee({
      brief: (_l, _o, sit) => (sit.job?.parts.length ? { ends: 'discussion', parts: [{ title: 'Düzeltilmiş marj', owner: 'Cmele' }], say: 'Cmele düzeltilmiş marjı çıkarsın.' } : { ends: 'discussion', title: 'AVGO', parts: [{ title: 'Rakamlar', owner: 'Bmele' }] }),
      work: async (who, task) => (task.kind === 'part' ? { text: `${task.part.title}: bulgu` } : assert.fail('nobody writes a discussion up')),
      react: (who, trig) => {
        if (trig.kind === 'line') return !trig.by && who === ahmet ? { do: 'take', what: 'AVGO', lead: true } : { do: 'pass' }
        if (trig.kind === 'round') {
          const brought = h.said.filter((l) => l.includes('[part]')).length
          if (who === ahmet) order.push(`round ${trig.n}/${brought}`)
          return trig.n === 1 && who === amele && brought === 1 ? { do: 'say', text: 'Marj tek seferlik gelirle şişmiş olabilir.' } : { do: 'pass' }
        }
        if (trig.kind === 'next') return order.push('next'), ++follow === 1 ? { do: 'take', what: 'Düzeltilmiş marj çıkarılsın', lead: true } : { do: 'pass' }
        if (trig.kind === 'stance') return order.push(`stance ${who.name}`), { do: 'say', text: 'Katılıyorum.' }
        return null
      },
    }),
  )
  await h.t.open()
  h.t.hear('AVGO’yu artıralım mı, tartışın')
  await h.t.run()
  assert.deepEqual(order.filter((o) => !o.startsWith('stance')), ['round 1/1', 'round 2/1', 'next', 'round 1/2', 'next'])
  assert.equal(order.filter((o) => o.startsWith('stance')).length, 5)
  const at = (x: string) => h.said.findIndex((l) => l.startsWith(x))
  assert.ok(at('Cmele[part]: Düzeltilmiş marj') > at('Ahmet: Cmele düzeltilmiş marjı çıkarsın.') && at('Ahmet: Cmele düzeltilmiş marjı çıkarsın.') > at('Amele: Marj tek seferlik'))
  assert.ok(!h.said.some((l) => l.includes('[close]')))
  assert.equal(h.mem.job?.state, 'done')
})

await test('a table that agrees at once still says so: findings were brought, nobody had anything to add, and each gives its position', async () => {
  const h = setup(committee({ react: (who, trig) => (trig.kind === 'line' ? (!trig.by && who === ahmet ? { do: 'take', what: 'AVGO', lead: true } : { do: 'pass' }) : trig.kind === 'stance' ? { do: 'say', text: `Katılıyorum (${who.name}).` } : { do: 'pass' }) }))
  await h.t.open()
  h.t.hear('AVGO’yu artıralım mı, tartışın')
  await h.t.run()
  assert.equal(h.said.filter((l) => l.includes('Katılıyorum')).length, 5)
  assert.equal(h.mem.job?.state, 'done')
})

await test('a discussion with nothing to look up starts talking at once; one that brings nothing new ends without ceremony', async () => {
  const h = setup(
    committee({
      brief: () => ({ ends: 'discussion', title: 'Nakitte mi kalalım?', parts: [], say: 'Görüşlerinizi söyleyin.' }),
      react: (who, trig) => (trig.kind === 'line' ? (!trig.by && who === ahmet ? { do: 'take', what: 'nakit', lead: true } : { do: 'pass' }) : trig.kind === 'round' && trig.n === 1 && who === cmele ? { do: 'say', text: 'Kalalım: faiz kararı perşembe.' } : { do: 'pass' }),
    }),
  )
  await h.t.open()
  h.t.hear('Nakitte mi kalalım?')
  await h.t.run()
  assert.deepEqual(h.said, ['Ahmet: Görüşlerinizi söyleyin.', 'Cmele: Kalalım: faiz kararı perşembe.'], 'one view, nobody had anything against it: no round of positions is forced on it')
  assert.equal(h.works.length, 0)
  assert.equal(h.mem.job?.state, 'done')
})

await test('in the middle of the talk someone goes and checks something: it is brought back and the talk goes on from it', async () => {
  const seen: string[] = []
  const h = setup(
    committee({
      brief: () => ({ ends: 'discussion', title: 'AVGO', parts: [] }),
      react: (who, trig) => {
        if (trig.kind === 'line') return !trig.by && who === ahmet ? { do: 'take', what: 'AVGO', lead: true } : { do: 'pass' }
        if (trig.kind === 'round') {
          seen.push(`${who.name}:${trig.n}`)
          if (trig.n === 1) return who === bmele ? { do: 'take', what: 'borç vadesine bakıyorum' } : who === amele ? { do: 'say', text: 'Borç vadesi belirsiz.' } : { do: 'pass' }
          if (trig.n === 2) return who === amele ? { do: 'say', text: 'Vade 2031 ise sorun yok: katılıyorum.' } : { do: 'pass' }
          return { do: 'pass' }
        }
        return { do: 'say', text: 'Katılıyorum.' }
      },
      work: async (who, task) => (task.kind === 'part' ? { text: 'Borcun %70’i 2031 sonrası vadeli.' } : assert.fail('no write-up')),
    }),
    [ahmet, amele, bmele],
  )
  await h.t.open()
  h.t.hear('AVGO’yu konuşalım')
  await h.t.run()
  const at = (x: string) => h.said.findIndex((l) => l.startsWith(x))
  assert.ok(at('Amele: Borç vadesi belirsiz.') < at('Bmele[part]: Borcun') && at('Bmele[part]: Borcun') < at('Amele: Vade 2031'))
  assert.equal(h.mem.job?.parts.length, 1)
  assert.equal(h.mem.job?.state, 'done')
})

await test('a talk that would never end by itself is brought to a close: each gives its position', async () => {
  let rounds = 0
  const h = setup(
    committee({
      brief: () => ({ ends: 'discussion', title: 'Sonsuz', parts: [] }),
      react: (who, trig) => (trig.kind === 'line' ? (!trig.by && who === ahmet ? { do: 'take', what: 'x', lead: true } : { do: 'pass' }) : trig.kind === 'round' ? (who === ahmet && rounds++, { do: 'say', text: `${who.name} yine bir şey dedi (${trig.n})` }) : { do: 'say', text: 'Katılıyorum.' }),
    }),
    [ahmet, amele],
  )
  await h.t.open()
  h.t.hear('konuşun')
  await h.t.run()
  assert.equal(rounds, DISCUSS_ROUNDS)
  assert.deepEqual(h.said.slice(-2).sort(), ['Ahmet: Katılıyorum.', 'Amele: Katılıyorum.'])
  assert.equal(h.mem.job?.state, 'done')
})

await test('the user is part of the talk: what they say is answered, and the rounds count from there again', async () => {
  const g = gate()
  const ns: number[] = []
  const h = setup(
    committee({
      brief: () => ({ ends: 'discussion', title: 'AVGO', parts: [] }),
      react: async (who, trig) => {
        if (trig.kind === 'line') return !trig.by ? (trig.text.startsWith('peki') ? (who === amele ? { do: 'say', text: 'Risk: müşteri yoğunlaşması.' } : { do: 'pass' }) : who === ahmet ? { do: 'take', what: 'AVGO', lead: true } : { do: 'pass' }) : { do: 'pass' }
        if (trig.kind === 'round') {
          if (who === ahmet) ns.push(trig.n)
          if (trig.n === 1 && who === ahmet && ns.length === 1) return await g.wait, { do: 'say', text: 'Artıralım.' }
          return { do: 'pass' }
        }
        return { do: 'say', text: 'Katılıyorum.' }
      },
    }),
    [ahmet, amele],
  )
  await h.t.open()
  h.t.hear('AVGO’yu konuşalım')
  const run = h.t.run()
  await until(() => ns.length === 1, 'the first round is on')
  h.t.hear('peki en büyük risk ne?')
  g.open()
  await run
  assert.ok(h.said.includes('Amele: Risk: müşteri yoğunlaşması.'))
  assert.equal(ns[ns.length - 1] <= 3, true, `the count of rounds started again when the user spoke (${ns.join(',')})`)
  assert.equal(h.mem.job?.state, 'done')
})

console.log('\n── what the agents write back, read ──')

await test('a reaction is read from its keyword; anything else that was written is a line said', () => {
  assert.deepEqual(parseReaction('PASS'), { do: 'pass' })
  assert.deepEqual(parseReaction('  pass.  '), { do: 'pass' })
  assert.deepEqual(parseReaction('—'), { do: 'pass' })
  assert.deepEqual(parseReaction('SAY: Selam, buradayım.'), { do: 'say', text: 'Selam, buradayım.' })
  assert.deepEqual(parseReaction('**SAY:** İki satır\nikincisi'), { do: 'say', text: 'İki satır\nikincisi' })
  assert.deepEqual(parseReaction('SAY: —'), { do: 'pass' }, 'saying nothing is passing')
  assert.deepEqual(parseReaction('TAKE: NVDA fiyatına bakıyorum'), { do: 'take', what: 'NVDA fiyatına bakıyorum' })
  assert.deepEqual(parseReaction('LEAD: Şirketi araştırıp rapor çıkarmak\n(üç parça olur)'), { do: 'take', what: 'Şirketi araştırıp rapor çıkarmak', lead: true })
  assert.deepEqual(parseReaction('TAKE AS LEAD: rapor'), { do: 'take', what: 'rapor', lead: true })
  assert.deepEqual(parseReaction('Selam Patron, buradayım.'), { do: 'say', text: 'Selam Patron, buradayım.' }, 'no keyword: it said something')
  assert.deepEqual(parseReaction('SAY: Yazdım.\nRULES: Amele keeps quiet | Ahmet leads'), { do: 'say', text: 'Yazdım.', rules: 'Amele keeps quiet | Ahmet leads' })
  assert.deepEqual(parseReaction('PASS\nRULES: Ahmet leads'), { do: 'pass', rules: 'Ahmet leads' })
  assert.deepEqual(parseReaction('Paslaşalım mı?'), { do: 'say', text: 'Paslaşalım mı?' }, 'a word that merely begins like a keyword is not one')
})

await test('a lay-out is read from the call; one that says nothing usable is no lay-out', () => {
  assert.equal(parseBrief(null), null)
  assert.equal(parseBrief({ title: 'x', parts: [] }), null)
  assert.deepEqual(parseBrief({ title: 'x', parts: [], question: 'Yıllık mı?' })?.question, 'Yıllık mı?')
  const b = parseBrief({ title: ' Rapor ', why: 'karar', done: 'tek sayfa', parts: [{ title: 'A', owner: 'Amele', needs: [] }, { title: '', owner: 'x' }, { title: 'B', owner: 'Bmele', needs: [1, '1', 0, 'x', 2.5] }], checker: 'Asistan' })!
  assert.equal(b.title, 'Rapor')
  assert.deepEqual(b.parts, [{ title: 'A', owner: 'Amele', needs: [] }, { title: 'B', owner: 'Bmele', needs: [1, 1] }])
  assert.equal(b.checker, 'Asistan')
})

await test('the reading of an answer holds it back only for a fault that was named', () => {
  assert.deepEqual(parseCheck('OK'), { ok: true })
  assert.deepEqual(parseCheck('ok.'), { ok: true })
  assert.deepEqual(parseCheck('RETURN: Borç rakamı parçadakiyle uyuşmuyor\nKaynak yok'), { ok: false, points: 'Borç rakamı parçadakiyle uyuşmuyor\nKaynak yok' })
  assert.deepEqual(parseCheck('RETURN:'), { ok: true })
  assert.deepEqual(parseCheck('Bence güzel olmuş.'), { ok: true }, 'what cannot be read as a fault does not hold the answer back')
})

await test('the table’s tools hand the table’s own sentence to the agent, and a refusal is shown as one', () => {
  const said: string[] = []
  const turn = { tell: (t: string) => (said.push(t), 'Said at the table.'), blocked: () => 'There is nobody called "Zeynep" at the table. Name one of: Ahmet — or "user".', returnPart: (n: number) => (n === 2 ? 'Part 2 went back to Bmele.' : `There is no part ${n}.`), addPart: () => 'Only the lead of this job (Ahmet) changes its plan. Say what you see with tell_table instead.' } as unknown as Turn
  const ev = { id: 'e', name: '', status: 'running' as const }
  const run = (name: string, args: Record<string, unknown>) => executeTableTool(name, args, { table: turn }, { ...ev, name })
  assert.deepEqual(run('tell_table', { text: '@Cmele dikkat' }).output, { ok: true, note: 'Said at the table.' })
  assert.deepEqual(said, ['@Cmele dikkat'])
  assert.equal(run('return_part', { part: 2, why: 'kaynak yok' }).event.status, 'done')
  assert.equal(run('return_part', { part: 9, why: 'x' }).event.status, 'error')
  assert.equal(run('part_blocked', { who: 'Zeynep', why: 'x' }).event.status, 'error')
  assert.equal(run('add_part', { title: 'x', owner: 'Cmele' }).event.status, 'error')
  assert.equal(executeTableTool('tell_table', { text: 'x' }, {}, { ...ev, name: 'tell_table' }).event.status, 'error', 'outside a table there is nothing to say it to')
  assert.deepEqual(tableTools(false).map((t) => (t as { name: string }).name), ['tell_table', 'part_blocked'])
  assert.ok(tableTools(true).some((t) => (t as { name: string }).name === 'return_part'), 'only the lead is handed the tools that change the plan')
})

console.log(`\n✓ ${n} passed\n`)
