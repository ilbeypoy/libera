/**
 * An answer as one line of plain words: what a list shows under a conversation's title. The answer
 * itself is written in Markdown with formulas; a preview that shows the marks reads as noise.
 */
const SYMBOL: Record<string, string> = { times: '×', cdot: '·', approx: '≈', le: '≤', leq: '≤', ge: '≥', geq: '≥', neq: '≠', pm: '±', to: '→', rightarrow: '→', Rightarrow: '⇒', infty: '∞', Delta: 'Δ', sigma: 'σ', mu: 'μ', alpha: 'α', beta: 'β', percent: '%' }

/** A formula's source as it would be read aloud: fractions as a/b, symbols as themselves, no commands. */
function formula(tex: string): string {
  let s = tex
  const part = (x: string) => (/[\s+\-*/]/.test(x.trim()) ? `(${x.trim()})` : x.trim())
  for (let i = 0; i < 4; i++) s = s.replace(/\\[dt]?frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, (_, a: string, b: string) => `${part(a)}/${part(b)}`)
  return s
    .replace(/\\(?:text|mathrm|mathbf|mathit|operatorname|textbf)\s*\{([^{}]*)\}/g, '$1')
    .replace(/\\([%$#&_])/g, '$1')
    .replace(/\\([A-Za-z]+)/g, (_, name: string) => SYMBOL[name] ?? '')
    .replace(/\\[,;:! ]/g, ' ')
    .replace(/[{}]/g, '')
}

export function plainText(markdown: string, max = 160): string {
  const s = markdown
    .replace(/```[\s\S]*?(?:```|$)/g, ' ') // code blocks say nothing in one line
    .replace(/\$\$([\s\S]+?)\$\$/g, (_, f: string) => formula(f))
    .replace(/\\\[([\s\S]+?)\\\]/g, (_, f: string) => formula(f))
    .replace(/\\\(([\s\S]+?)\\\)/g, (_, f: string) => formula(f))
    .replace(/(^|[^\\$\w])\$(?!\s)([^$\n]*?\\[A-Za-z]+[^$\n]*?)\$(?![\w$])/g, (_, pre: string, f: string) => pre + formula(f)) // $…$ only when it holds a command: "$12" is money
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\((?:[^()]|\([^)]*\))*\)/g, '$1')
    .replace(/<[^>\n]+>/g, ' ')
    .replace(/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/gm, ' ') // the rule under a table's head
    .replace(/\|/g, ' · ')
    .replace(/^\s{0,3}(?:#{1,6}|>+|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/(^|[\s(])[*_]([^*_\n]+)[*_](?=[\s).,;:!?]|$)/g, '$1$2')
    .replace(/^\s*[-*_]{3,}\s*$/gm, ' ')
    .replace(/\s+/g, ' ')
    .replace(/(?:\s*·\s*)+/g, ' · ')
    .replace(/^ · | · $/g, '')
    .trim()
  return s.length > max ? `${s.slice(0, max).replace(/\s+\S*$/, '')}…` : s
}
