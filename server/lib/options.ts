/**
 * The installation's general options, kept in the database and changed in Settings by whoever runs the
 * server — not in the environment file (which holds only what the process needs to start: the database,
 * the port, the address). A value given in the environment is what an option starts from.
 */
import { env } from '../env'
import * as cdb from './copy/db'

export const options = {
  /** Offer the Brave-backed search_web tool beside Grok's own web search. */
  searchWeb: env.SEARCH_WEB_ENABLED,
  /** Let X search read the images in posts (costs extra tokens). */
  xImage: process.env.X_IMAGE_UNDERSTANDING === '1',
  /** Let X search watch the videos in posts (costs extra tokens). */
  xVideo: process.env.X_VIDEO_UNDERSTANDING === '1',
  /** A conversation's working files not touched for this many days are cleared (0 = kept for ever). The agents' own folders and every deliverable are always kept. */
  scratchDays: 90,
}
export type OptionName = keyof typeof options
const NAMES = Object.keys(options) as OptionName[]
const hooks: (() => void)[] = []
/** Called whenever an option changed (what was built from the old value is rebuilt). */
export const onOptions = (f: () => void) => void hooks.push(f)

export async function loadOptions(): Promise<void> {
  await cdb.initCopyDb()
  for (const k of NAMES) {
    const v = await cdb.getFlag(`opt.${k}`).catch(() => null)
    if (v == null) continue
    if (typeof options[k] === 'number') (options as Record<string, unknown>)[k] = Math.max(0, Math.min(3650, Number(v) || 0))
    else (options as Record<string, unknown>)[k] = v === '1'
  }
  for (const f of hooks) f()
}
export async function setOptions(patch: Partial<Record<OptionName, unknown>>): Promise<typeof options> {
  await cdb.initCopyDb()
  for (const k of NAMES) {
    if (typeof options[k] === 'number') {
      if (typeof patch[k] !== 'number' || !Number.isFinite(patch[k])) continue
      ;(options as Record<string, unknown>)[k] = Math.max(0, Math.min(3650, Math.round(patch[k] as number)))
      await cdb.setFlag(`opt.${k}`, String(options[k]))
      continue
    }
    if (typeof patch[k] !== 'boolean') continue
    ;(options as Record<string, unknown>)[k] = patch[k]
    await cdb.setFlag(`opt.${k}`, options[k] ? '1' : '0')
  }
  for (const f of hooks) f()
  return options
}
