/**
 * The explicit-command gate for chat orders: did the user's CURRENT message tell us to buy or
 * sell? Kept apart from the tool module so the worker and order tools can both use it.
 */
/** Inserted into the composer by the order card's Edit button. */
export const ORDER_EDIT_MARKER = /emir\s+taslağını\s+düzenle\s*\((o_[A-Za-z0-9_-]{6,})\)/i

// Whole words by Unicode letters: "al" must not match inside "alış", "alt", "satış", "satın".
const W = (w: string) => `(?<![\\p{L}\\p{N}_])(?:${w})(?![\\p{L}\\p{N}_])`
const BUY_TR = new RegExp(W('satın\\s+al|satin\\s+al|al|alalım|alalim|alın|alin|alır\\s+mısın|alir\\s+misin|alır\\s+mısınız|alir\\s+misiniz'), 'iu')
const SELL_TR = new RegExp(W('sat|satalım|satalim|satar\\s+mısın|satar\\s+misin|satar\\s+mısınız|satar\\s+misiniz'), 'iu')
const SHORT_TR = new RegExp(`açığa\\s+sat|aciga\\s+sat|${W('short(?:la|layalım|layalim)?|şort(?:la)?')}`, 'iu')
const BUY_EN = /(?:^|[.!,;:]\s*|\b(?:please|now|then|and|also|just)\s+)buy\b/i
const SELL_EN = /(?:^|[.!,;:]\s*|\b(?:please|now|then|and|also|just)\s+)(?:sell|short)\b/i
// Not an order: negations, "should I…?" questions, hypotheticals ("al dersem").
const NEGATION = new RegExp(W("alma|almayalım|almayalim|almayın|almayin|satma|satmayalım|satmayalim|satmayın|satmayin|sakın|sakin|don'?t|do\\s+not|never"), 'iu')
const B = '(?<![\\p{L}\\p{N}_])'
const QUESTION = new RegExp(
  [
    `${B}(?:al|sat)(?:malı|mali|sam|sak|ayım|ayim|alım|alim)\\s*m[ıiuü]`, // almalı mı(yım), alsam mı, alayım mı
    `${B}(?:al|sat)abilir\\s*m[ıi]y[ıi][mz]`, // alabilir miyim / miyiz
    `${B}(?:alın|alin|satıl|satil)[ıi]r\\s*m[ıi]`, // alınır mı, satılır mı
    `${B}(?:almak|satmak)\\s+(?:mantıklı|mantikli|doğru|dogru|iyi)`,
    `\\b(?:should|would|when|how|is\\s+it|what\\s+if)\\b[^.?!]*\\b(?:buy|sell|short)\\b`,
  ].join('|'),
  'iu',
)
const HYPOTHETICAL = new RegExp(W('dersem|desem|dediğimde|dedigimde|diyince|dersen|olsaydı|olsaydi|mesela|örneğin|ornegin'), 'iu')

/** Did the user's current message explicitly order a buy or a sell? */
export function orderCommand(text: string | undefined): { create: boolean; side: 'BUY' | 'SELL' | null; short: boolean; editOf: string | null } {
  const t = (text ?? '').trim()
  const edit = ORDER_EDIT_MARKER.exec(t)
  if (edit) return { create: true, side: null, short: SHORT_TR.test(t), editOf: edit[1] }
  if (!t || NEGATION.test(t) || QUESTION.test(t) || HYPOTHETICAL.test(t)) return { create: false, side: null, short: false, editOf: null }
  const short = SHORT_TR.test(t) || /\bshort\b/i.test(t)
  const buy = BUY_TR.test(t) || (BUY_EN.test(t) && !/\?\s*$/.test(t))
  const sell = short || SELL_TR.test(t) || (SELL_EN.test(t) && !/\?\s*$/.test(t))
  if (!buy && !sell) return { create: false, side: null, short: false, editOf: null }
  return { create: true, side: buy && sell ? null : buy ? 'BUY' : 'SELL', short, editOf: null }
}
