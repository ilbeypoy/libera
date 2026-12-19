/**
 * Worker GROUPS — several trade workers approved together on one card and run as one plan:
 *  - one-cancels-others: the first member whose entry fills cancels the others' unfilled entries,
 *  - pairs / hedges: a member can wait for another's fill ("@a" in its start), legs close together,
 *  - group rules: the combined P&L (realized + open at the last IBKR price) or a member's event
 *    closes / cancels members or notifies.
 * Every member is a normal worker (its own IBKR brackets and stops); the group only adds the links.
 */
import { z } from 'zod'
import { WorkerEventKindSchema, type WorkerDetail, type WorkerEventKind, type WorkerStatus } from './worker'

export const MemberKeySchema = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9_]{0,11}$/, 'a short lowercase key like "a", "b", "ko"')

export const GroupTriggerSchema = z.discriminatedUnion('on', [
  /** Combined P&L of all members in USD: realized + open shares at the last IBKR price (a stop: op "<=" and a negative value). */
  z.object({ on: z.literal('pnl'), op: z.enum(['>=', '<=']), value: z.number().finite().refine((v) => v !== 0, 'not 0') }),
  /** A member's lifecycle event. */
  z.object({ on: z.literal('member'), member: MemberKeySchema, event: WorkerEventKindSchema }),
])
export type GroupTrigger = z.infer<typeof GroupTriggerSchema>

export const GroupActionSchema = z.discriminatedUnion('do', [
  /** Stop every member: cancel what is working, flatten what is held (at market). */
  z.object({ do: z.literal('closeAll') }),
  z.object({ do: z.literal('close'), member: MemberKeySchema }),
  /** Cancel entries that have not filled (one member, or every member when omitted); held shares keep their exits. */
  z.object({ do: z.literal('cancelEntries'), member: MemberKeySchema.optional() }),
  z.object({ do: z.literal('notify'), message: z.string().trim().min(1).max(300) }),
])
export type GroupAction = z.infer<typeof GroupActionSchema>

export const GroupRuleSchema = z.object({
  id: z.string().trim().regex(/^[A-Za-z0-9_-]{1,24}$/),
  when: GroupTriggerSchema,
  then: z.array(GroupActionSchema).min(1).max(5),
})
export type GroupRule = z.infer<typeof GroupRuleSchema>

export const GroupSpecSchema = z.object({
  version: z.literal(1).default(1),
  name: z.string().trim().min(1).max(80),
  /** Each spec is a complete worker spec; "@<key>" as a workerId points at another member. */
  members: z.array(z.object({ key: MemberKeySchema, spec: z.unknown() })).min(2).max(6),
  oneCancelsOthers: z.boolean().default(false),
  rules: z.array(GroupRuleSchema).max(10).default([]),
  note: z.string().trim().max(1000).optional(),
})
export type GroupSpecInput = z.input<typeof GroupSpecSchema>

/** The approved group: members resolved to their worker ids. */
export interface GroupSpec {
  version: 1
  name: string
  members: { key: string; workerId: string }[]
  oneCancelsOthers: boolean
  rules: GroupRule[]
  note?: string
}

export interface GroupMemberSummary {
  key: string
  workerId: string
  name: string
  symbol: string
  side: 'long' | 'short'
  headline: string
  maxLoss: number
  bestCase: number | null
  /** e.g. "places its orders when a’s entry fills". */
  startText: string | null
}

/** Computed by the system from the members' compiled plans — never written by the AI. */
export interface GroupSummary {
  headline: string
  members: GroupMemberSummary[]
  /** Worst case after fees: the largest member for one-cancels-others, else the sum. */
  maxLoss: number
  maxLossText: string
  /** How the members act together, in plain language. */
  behaviour: string[]
  rulesText: { id: string; text: string }[]
  warnings: string[]
}

export type GroupStatus = 'draft' | 'rejected' | 'expired' | 'active' | 'done' | 'cancelled' | 'error'

export interface GroupEvent {
  at: number
  kind: string
  message: string
}

export interface GroupRuntime {
  firedRules: string[]
  /** One-cancels-others: the member whose entry filled first. */
  winner: string | null
  /** Combined P&L at the last evaluation (realized + open at the last IBKR price). */
  pnl: number | null
  pnlAt: number | null
  events: GroupEvent[]
}

export interface GroupRecord {
  id: string
  name: string
  status: GroupStatus
  spec: GroupSpec
  summary: GroupSummary
  planHash: string
  runtime: GroupRuntime | null
  chatId: string | null
  error: string | null
  createdAt: number
  updatedAt: number
  approvedAt: number | null
  endedAt: number | null
}

export interface GroupDetail extends GroupRecord {
  /** Members in spec order, as full worker details (orders, fills, events). */
  members: WorkerDetail[]
}

export const GROUP_EVENT_TEXT: Record<WorkerEventKind, string> = {
  activated: 'places its orders',
  entryFilled: 'fills its entry',
  tookProfit: 'takes its first profit',
  stoppedOut: 'is stopped out',
  closed: 'ends',
}

export const MEMBER_ACTIVE: WorkerStatus[] = ['waiting', 'working', 'open', 'closing', 'error']
