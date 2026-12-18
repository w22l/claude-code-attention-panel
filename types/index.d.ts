// The answer an item asks for. The pane draws a control for it: two buttons, one
// button per option, a tick per option, or a field to type in.
export type AnswerType = 'confirm' | 'choice' | 'multi' | 'text'

export type AnswerSpec = {
  type: AnswerType
  // For choice and multi: two to eight labels, each different.
  options?: string[]
  // Labels from `options` that Claude would pick (one for choice).
  recommended?: string[]
}

export type ActionItem = {
  id: string
  // One of the four known kinds. A list written by hand may hold another word:
  // such an item is still shown, under "Other".
  kind: 'decision' | 'sign-off' | 'blocked' | 'review'
  title: string
  detail?: string
  path?: string
  since?: string
  done?: boolean
  recommendation?: string
  answer?: AnswerSpec
  // Written by the mod when the person answers in the pane. `answered` goes
  // with `selected` (the options picked) or `note` (what was typed).
  response?: 'accepted' | 'rejected' | 'answered'
  selected?: string[]
  note?: string
  respondedAt?: string
  // Written when a delegate or a standing rule answered: who, and why.
  answeredBy?: string
  reasoning?: string
}

export type Board = {
  items: ActionItem[]
  source?: string
  error?: 'missing' | 'invalid'
  readAt?: string
  // Entries of the file that are not items (no id or no title): counted, never dropped silently.
  skipped?: number
  // Ids that more than one item carries: a press can only mean the first of them.
  duplicates?: string[]
  // The file is not valid JSON right now and `items` is the last list that could be read.
  isStale?: boolean
  // An answer of Claude's asked the person for something and no item was added in that turn.
  // Stays until an item is added, the person asks Claude to list it, or dismisses it.
  isUncaptured?: boolean
}

// What the person has begun on an item and not sent: the options ticked on a
// multi, and whether the field for a typed reply is open. Kept for the session,
// never written to the list file.
export type Draft = {
  // Absent until a tick is changed: the recommended options then count as ticked.
  picked?: string[]
  isReplying?: boolean
}

// By item id.
export type Drafts = Record<string, Draft>

// What the person gave as an answer: a yes or a no, the options picked, or
// what they typed.
export type Reply = { response: 'accepted' | 'rejected' } | { selected: string[] } | { note: string }

export type Mode = 'off' | 'partial' | 'full'
export type Category = 'credentials' | 'irreversible' | 'publish' | 'spending' | 'outside-project' | 'security' | 'permission'
export type Persona = { name: string; model: string; description: string; instructions: string }
export type StandingRule = { title: string; detail?: string; type: AnswerType; options?: string[]; reply: Reply }
export type Settings = {
  mode: Mode
  persona: string
  budget: number
  timeLimitSec: number
  extraReserved: Category[]
  standingRules: StandingRule[]
  backlog: string[] // ids open when delegation turned on
  ownerOnly: string[] // ids overturned or escalated
}
export type Verdict = { route: 'owner' | 'delegate'; reason: string; hits: Category[]; label?: string }
export type LogEntry = {
  at: string
  id: string
  title: string
  route: 'owner' | 'delegate' | 'rule' | 'answered-by-owner' | 'opinion'
  reason?: string
  hits?: Category[]
  label?: string
  persona?: string
  model?: string
  answer?: Reply
  reasoning?: string
  durationMs?: number
  // `stopped`: the run never began, as another session took the lock; that session routes the item.
  outcome?: 'answered' | 'escalated' | 'invalid' | 'timeout' | 'failed' | 'stopped'
  // Why a run's outcome was not an answer written to the item.
  why?: string
  overturned?: boolean
  // When the owner overturned it (ISO time); entries from before 0.9.0 have none.
  overturnedAt?: string
}
// A persona's stored second opinion on an item: valid while `fp` (fingerprint) and `seen` (what the pane shows) still match.
export type Opinion = { fp: string; seen: string; persona: string; leaning: string; reasons: string; at: string }
export type OpinionView = { state: 'waiting' | 'thinking' | 'done'; persona: string; text?: string; at?: string; fp?: string; seen?: string }
export type DelegationView = {
  mode: Mode
  persona: string
  count: number
  budget: number
  pausedBy?: 'budget' | 'failures' | 'no-opencode'
  isElsewhere?: boolean // another session holds the lock
  running?: string // item id being answered
  reasons: Record<string, string> // item id -> "kept for you: publish"
  escalations?: Record<string, string> // item id -> the delegate's reasoning for escalating it, clipped
  opinions?: Record<string, OpinionView> // item id -> its second opinion's state
}
// The guided setup's step and what the owner has entered so far; null when setup is closed.
export type SetupView = { step: 1 | 2 | 3 | 4 | 5 | 6; draft: Record<string, string> } | null
// The all-projects view as drawn: names, paths and items already cleaned and clipped, never a
// raw root or file. Null while the view is closed.
export type AllProjectsView = {
  projects: Array<{
    name: string
    path: string
    isCurrent: boolean
    open: Array<{ kind: string; title: string; age?: string }>
    moreItems: number
    isUnreadable?: true
    // This project's own list, not made yet.
    isMissing?: true
  }>
  moreProjects: number
  // The first read of the registry failed: nothing to show yet, and the view says so.
  isUnread?: true
} | null
// The digest view as drawn: the header, and per project its cleaned name and path, a status
// (`quiet`, `list unreadable`) and the section lines, all cleaned and clipped. Null while closed.
export type DigestView = {
  header: string
  projects: Array<{ name: string; path: string; isCurrent: boolean; status?: 'quiet' | 'list unreadable'; lines: string[] }>
  moreProjects: number
  // The first read of the registry failed: nothing to show yet, and the view says so.
  isUnread?: true
} | null

declare module 'claude-code' {
  interface PluginState {
    'attention-panel': {
      board: Shaped<Board>
      drafts: Shaped<Drafts>
      delegation: Shaped<DelegationView>
      setup: Shaped<SetupView>
      // Whether the pane shows the decision log in place of the list.
      logView: Shaped<boolean>
      // The all-projects view, while it is open.
      allProjects: Shaped<AllProjectsView>
      // The digest view, while it is open.
      digest: Shaped<DigestView>
      // The item whose control holds the keyboard ring, if any.
      focused: Shaped<string | null>
    }
  }
}
