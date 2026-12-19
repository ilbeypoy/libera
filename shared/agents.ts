/**
 * The agents structure: a user's work is done by named agents, each with its own memory and its own
 * conversations. Agents sit in a workspace; a folder only tidies the tab row; a group chat is a
 * conversation with several agents at once.
 *
 * An agent is stored as a project row (its instructions = the agent's description, its project memory
 * = the agent's own memory, its chats = the agent's conversations), so everything made here is still
 * readable by the screens that came before.
 */

export const PALETTES = ['rune', 'aether', 'syntax', 'theo', 'clara', 'mint', 'amber', 'coral'] as const
export type AgentPalette = (typeof PALETTES)[number]

export interface AgentRecord {
  id: string
  name: string
  /** A word or two under the name ("Research", "Ana çalışan"). May be empty. */
  label: string
  /** What it is for, in the user's words — the agent reads it as who it is. */
  description: string
  palette: AgentPalette
  /** The language it answers in; null = the user's own. */
  lang: string | null
  notify: boolean
  pinned: boolean
  hidden: boolean
  folderId: string | null
  workspaceId: string
  /** The first agent of the first workspace: the conversations from before agents existed are its own. */
  main: boolean
  /** A conversation of this agent has an answer the user has not opened. */
  unread: boolean
  /** It is answering, or working in the background, right now. */
  busy: boolean
  createdAt: number
  updatedAt: number
}

export interface FolderRecord {
  id: string
  name: string
  workspaceId: string
  /** Ids of the agents inside, in the order of the tab row. */
  members: string[]
}

export interface GroupRecord {
  id: string
  name: string
  workspaceId: string
  members: string[]
  unread: boolean
  createdAt: number
  updatedAt: number
}

export interface WorkspaceRecord {
  id: string
  name: string
  /** The mark's colours (a CSS gradient); empty = the product's own mark. */
  tint: string
  /** false = this workspace is kept apart from the brokerage accounts: no portfolio, no workers. */
  brokers: boolean
  createdAt: number
}

/** Everything the agents screen needs for one workspace. */
export interface AgentsOverview {
  workspaces: WorkspaceRecord[]
  workspaceId: string
  agents: AgentRecord[]
  folders: FolderRecord[]
  groups: GroupRecord[]
}

/** Who an answer speaks as — handed to the run loop. */
export interface AgentPersona {
  id: string
  name: string
  label: string
  description: string
  lang: string | null
  /** The user's other agents it may write to. */
  team: { id: string; name: string; label: string; description: string }[]
  /**
   * Set when it sits at a table — any conversation with several agents in it: a group chat, or a temporary
   * chat several were brought into (`temp`). The table's name, who else is at it, and who leads when the user has not said.
   */
  group?: { name: string; members: string[]; lead?: string; temp?: boolean }
  /** What the user wants to be called (Settings → What agents call you). */
  owner?: string | null
}

/** A routine as the agent's page shows it: a task that wakes the agent in one of its conversations. */
export interface RoutineRecord {
  id: string
  agentId: string | null
  chatId: string | null
  name: string
  instruction: string
  /** The schedule in plain words. */
  when: string
  nextRunAt: number | null
  lastRunAt: number | null
  on: boolean
  createdBy: 'user' | 'ai'
}
