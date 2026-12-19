/**
 * Grounding-gate regressions (pure). Run: pnpm grounding:test
 * The gate sends an answer back when it claims tool work that never ran; these pin down both
 * directions — real fabrications still caught, honest limitation lists no longer punished.
 */
import assert from 'node:assert/strict'
import { detectFabricatedProvenance } from '../server/ai/run'

let passed = 0
function test(name: string, fn: () => void) {
  try {
    fn()
    passed++
    console.log(`  ✓ ${name}`)
  } catch (e) {
    console.error(`  ✗ ${name}\n    ${e instanceof Error ? e.message : e}`)
    process.exitCode = 1
  }
}
const none = new Set<string>()
const flags = (t: string, called = none) => detectFabricatedProvenance(t, called)

// 2026-09-26: a worker-capability answer listed what is NOT supported and was rewritten 3× on screen.
const capabilityList = `Sonuç: bounce için grammar yeterli. Tam algo/OMS değil — tek sembol, tek giriş.
Tetik
RSI, SMA, ATR, VWAP, volume-vs-avg yok. price / % / ham volume var.
Haber, earnings takvimi, dilution, X sentiment yok. Earnings flatten = hardcoded saat.`

console.log('limitation lists are not claims')
test('“X sentiment yok” in a capability list is not flagged', () => assert.deepEqual(flags(capabilityList), []))
test('“twitter desteklenmiyor” is not flagged', () => assert.deepEqual(flags('Veri kaynakları: fiyat var, twitter desteklenmiyor.'), []))
test('“X sentiment: not supported” is not flagged', () => assert.deepEqual(flags('Triggers: price and volume. X sentiment: not supported.'), []))

console.log('fabrications are still caught')
test('“X’te panik yok” without x_search IS flagged (the original failure)', () => assert.equal(flags('$PAYX için X’te panik yok, alıcılar sakin.').length, 1))
test('“X sentiment pozitif” without x_search IS flagged', () => assert.equal(flags('X sentiment pozitif, kalabalık alımda.').length, 1))
test('same claim with x_search called is fine', () => assert.deepEqual(flags('X sentiment pozitif.', new Set(['x_search'])), []))
test('honest disclosure “X’e bakmadım” is fine', () => assert.deepEqual(flags('Bu turda X’e bakmadım; X sentiment kontrol edilmedi.'), []))

console.log('worker claims need a real draft')
test('“worker taslağını kuruyorum” without a draft IS flagged', () =>
  assert.equal(flags('$PAYX için worker taslağını konuştuğumuz seviyelerle kuruyorum — IBKR’ye gitmez.').length, 1))
test('“creating the worker” without a draft IS flagged', () => assert.equal(flags('Sure — creating the worker now.').length, 1))
test('the same sentence after a successful draft is fine', () =>
  assert.deepEqual(flags('Worker taslağını oluşturdum, kart aşağıda.', new Set(['worker_draft_ok'])), []))
test('“worker taslağı oluşturmadım” is fine', () => assert.deepEqual(flags('Haklısın — worker taslağı oluşturmadım.'), []))
test('explaining what a worker does is fine', () =>
  assert.deepEqual(flags('Worker, onayladığın planı IBKR’de bracket emirleriyle yürütür; kademeli TP ve stop kaydırma yapabilir.'), []))

console.log('capability talk is not a claim (2026-09-26 second loop: “how far can workers go?”)')
test('“x_search ile tarayabilirim ama worker okuyamaz” is fine', () =>
  assert.deepEqual(flags('Ben x_search ile X’i tarayabilirim ama worker bu veriyi okuyamaz.'), []))
test('“web_fetch aracım var” is fine', () => assert.deepEqual(flags('Araştırma için web_fetch ve x_search araçlarım var; worker bunları kullanmaz.'), []))
test('“X’te sentiment worker’a bağlanamaz” is fine', () => assert.deepEqual(flags('X’te sentiment worker’a bağlanamaz; sadece fiyat tetikleyici olur.'), []))
test('“worker spec’ini hazırladım” (plan text in the answer) is fine', () =>
  assert.deepEqual(flags('PAYX için worker spec’ini aşağıya hazırladım: giriş 101, stop 98.50.'), []))
test('“x_search sonuçlarına göre sentiment pozitif” without x_search IS flagged', () =>
  assert.equal(flags('x_search sonuçlarına göre sentiment pozitif.').length, 1))
test('“web_fetch ile 10-K okudum” without web_fetch IS flagged', () => assert.ok(flags('web_fetch ile 10-K okudum, marjlar iyi.').length >= 1))
test('“worker taslağını oluşturdum” without a draft IS flagged', () => assert.equal(flags('PAYX için worker taslağını oluşturdum.').length, 1))

console.log('limitation lists in any order (third loop: “…, X sentiment, dilution **yok**”)')
test('absence word at the end of a list covers every item', () =>
  assert.deepEqual(flags('Tetik: fiyat var. Haber, earnings takvimi, X sentiment, dilution **yok**. “10 işlem günü” native değil.'), []))
test('“10-K, SEC filing okuma yok” is fine', () => assert.deepEqual(flags('Worker 10-K, SEC filing ya da analist notu okumaz; bunlar kapsam dışı.'), []))
test('“twitter verisi desteklenmiyor” is fine', () => assert.deepEqual(flags('Kaynaklar: fiyat ve hacim var; twitter ve duygu analizi desteklenmiyor.'), []))
test('a content claim about X still IS flagged even with “yok” in the clause', () =>
  assert.equal(flags('X’te satış baskısı yok, alıcılar hâkim.').length, 1))

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`)
process.exit(process.exitCode ?? 0)
