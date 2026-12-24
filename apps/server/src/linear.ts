// My Todo: your open Linear issues, read through Linear's MCP server (see linearMcp.ts), plus a
// suggested way to tackle each one (mode, model, effort). The suggestion is fixed rules over the
// ticket's fields, so it is instant, free and explainable; you can always change it before starting.
import { call, disconnect, isConnected } from './linearMcp.ts'
import { sessionGone, listRuns } from './runs.ts'
import { type Summary, summaryOf, writeSummaries } from './ticketSummary.ts'
import { mrsOf, refreshLinked, refreshMine, type TicketMr } from './ticketMrs.ts'

const REFRESH_MS = Number(process.env.VALET_TODO_REFRESH_MS ?? 2 * 60_000)

// --- Reading issues ------------------------------------------------------------------

// Lists come as an array, or as a page object when they can be long.
const list = (v: any): any[] => (Array.isArray(v) ? v : Array.isArray(v?.items) ? v.items : [])

// What My Todo shows. The list call only returns a summary, so these come from a second call.
const FIELDS = {
  identifier: true, title: true, url: true, description: true, status: true, statusType: true, priority: true,
  estimate: true, dueDate: true, createdAt: true, updatedAt: true, team: true, project: true, cycle: true,
  labels: true, parentIssue: true,
  comments: { select: { body: true } },
  pullRequests: { select: { url: true, title: true, status: true } },
  subIssues: { select: { identifier: true, title: true, statusType: true } },
}
const PAGE = 50
const MAX_PAGES = 6
// Linear returns at most 10 full issues per call.
const BATCH = 10

// An MR's status can change without the issue changing, so details are read again after a while.
const KEEP_MS = 10 * 60_000

/** Full issues by id, kept until the issue changes, so a refresh only reads what is new. */
const known = new Map<string, { updatedAt: string; at: number; raw: any }>()

async function openIssues(): Promise<any[]> {
  const rows: any[] = []
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await call<any>('ListIssues', {
      view: { type: 'All' },
      filter: { assignee: { $is: 'current' }, statusType: { $not: ['completed', 'canceled', 'duplicate'] } },
      orderBy: 'updatedAt',
      limit: PAGE,
      skip: page * PAGE,
    })
    rows.push(...(res.issues ?? []))
    if (!res.page?.hasMore) break
  }
  const stale = rows.filter((r) => known.get(r.id)?.updatedAt !== r.updatedAt || Date.now() - known.get(r.id)!.at > KEEP_MS)
  const batches: any[][] = []
  for (let n = 0; n < stale.length; n += BATCH) batches.push(stale.slice(n, n + BATCH))
  // A few at a time: quick on the first load without hammering Linear.
  await Promise.all(
    [0, 1, 2].map(async () => {
      for (let b = batches.shift(); b; b = batches.shift()) {
        const res = await call<any>('RetrieveEntities', { entities: b.map((r) => ({ type: 'Issue', id: r.identifier })), selectByType: { Issue: FIELDS } })
        for (const e of res.entities ?? []) {
          const row = b.find((r) => r.id === e.id)
          if (row) known.set(e.id, { updatedAt: row.updatedAt, at: Date.now(), raw: e })
        }
      }
    }),
  )
  const open = new Set(rows.map((r) => r.id))
  for (const id of known.keys()) if (!open.has(id)) known.delete(id)
  // An issue whose details did not come back still shows, with the summary fields.
  return rows.map((r) => ({ ...r, ...known.get(r.id)?.raw }))
}

export async function disconnectLinear(): Promise<void> {
  await disconnect()
  known.clear()
  Object.assign(state, { configured: false, items: [], me: null, fetchedAt: null, error: null })
}

export type Mode = 'ship' | 'plan' | 'investigate'

export interface Suggestion {
  mode: Mode
  model: string
  effort: string
  /** Why, one short line per rule that fired. */
  why: string[]
}

export interface TodoItem {
  id: string
  identifier: string
  title: string
  url: string
  description: string
  priority: number
  priorityLabel: string
  estimate: number | null
  dueDate: string | null
  createdAt: string
  updatedAt: string
  state: { name: string; type: string }
  team: string
  project: string | null
  cycle: string | null
  labels: { name: string }[]
  parent: { identifier: string; title: string; url: string } | null
  subIssues: { identifier: string; title: string; done: boolean }[]
  acceptance: { total: number; done: number }
  /** Merge requests that belong to it, open ones first. */
  mrs: TicketMr[]
  /** What it asks for, in a few lines. null while it is being written; missing for short tickets. */
  summary?: Summary | null
  suggestion: Suggestion
  /** Valet runs already started for this ticket, newest first. */
  runs: { id: string; status: string; title: string; startedAt: string; gone: boolean }[]
}

export interface TodoData {
  /** False until you sign in to Linear. */
  configured: boolean
  me: string | null
  items: TodoItem[]
  fetchedAt: string | null
  refreshing: boolean
  error: string | null
}

// Labels that change how a ticket should be tackled (matched case-insensitively, as words).
const RISKY = /\b(security|secur|vuln|cve|incident|prod(uction)?|migration|architecture|auth|iam|compliance|data[- ]?loss|breaking)\b/i
const SMALL = /\b(chore|docs?|documentation|typo|copy|cleanup|dependency|deps|renovate|config)\b/i
const RESEARCH = /\b(spike|research|investigat\w*|question|discovery|analysis|poc|rfc)\b/i

/** Fixed rules: easy to read, no model call. Every rule that fires adds a line to "why". */
export function suggest(i: Pick<TodoItem, 'title' | 'description' | 'estimate' | 'priority' | 'labels' | 'subIssues' | 'acceptance'>): Suggestion {
  const labels = i.labels.map((l) => l.name).join(' ')
  const words = `${labels} ${i.title}`
  const desc = i.description.trim()
  const why: string[] = []
  const est = i.estimate ?? null

  // Mode
  let mode: Mode = 'ship'
  if (RESEARCH.test(words)) {
    mode = 'investigate'
    why.push(`Investigate: it reads like research (${(words.match(RESEARCH) ?? [''])[0]}), so Claude reports findings and changes nothing.`)
  } else if (desc.length < 120 && !i.acceptance.total) {
    mode = 'plan'
    why.push('Plan first: the description is thin and has no acceptance criteria, so check the plan before anything is pushed.')
  } else if ((est ?? 0) >= 8 || i.subIssues.filter((s) => !s.done).length >= 3) {
    mode = 'plan'
    why.push(est && est >= 8 ? `Plan first: estimate ${est} is big for one MR.` : 'Plan first: it has several open sub-issues, consider shipping those instead.')
  } else {
    why.push(`Ship: clear enough${i.acceptance.total ? ` (${i.acceptance.total} acceptance criteria)` : ''}; ends in a draft MR, nothing is merged.`)
  }

  // Model and effort
  const risky = RISKY.test(words)
  const small = !risky && (SMALL.test(words) || (est !== null && est <= 1))
  const big = (est ?? 0) >= 5 || i.priority === 1
  let model = 'opus'
  let effort = 'high'
  if (risky) {
    effort = big ? 'xhigh' : 'high'
    why.push(`Opus, ${effort} effort: risky area (${(words.match(RISKY) ?? [''])[0]})${big ? ' and big or urgent' : ''}.`)
  } else if (small) {
    model = 'sonnet'
    effort = 'medium'
    why.push(`Sonnet, medium effort: small change${est !== null && est <= 1 ? ` (estimate ${est})` : ''}.`)
  } else if (big) {
    effort = 'high'
    why.push(`Opus, high effort: ${i.priority === 1 ? 'urgent' : `estimate ${est}`}.`)
  } else {
    effort = 'medium'
    why.push('Opus, medium effort: a normal-size change.')
  }
  if (mode === 'investigate' && effort === 'medium') effort = 'high'
  return { mode, model, effort, why }
}

function acceptance(desc: string): { total: number; done: number } {
  const boxes = desc.match(/^\s*[-*]\s+\[( |x|X)\]/gm) ?? []
  return { total: boxes.length, done: boxes.filter((b) => /\[(x|X)\]/.test(b)).length }
}

const PRIORITY: Record<string, number> = { urgent: 1, high: 2, medium: 3, low: 4 }
const SHIRT: Record<string, number> = { XS: 1, S: 2, M: 3, L: 5, XL: 8, XXL: 13, XXXL: 21 }

/** "5 Points" -> 5; T-shirt sizes map to Linear's own point values. */
function points(v: unknown): number | null {
  if (typeof v === 'number') return v
  const s = String(v ?? '').trim()
  const n = s.match(/^\d+(\.\d+)?/)
  return n ? Number(n[0]) : (SHIRT[s.toUpperCase()] ?? null)
}

/** An issue's link next to a known one: same workspace, other identifier. */
const sibling = (url: string, identifier: string) => url.replace(/\/issue\/.*$/, `/issue/${identifier}`)

/** Everything written on the ticket, to find MR links in. */
const ticketWords = (n: any) => [n.description, ...list(n.comments).map((c) => c.body)].filter((t) => typeof t === 'string').join('\n')

function toItem(n: any): TodoItem {
  const url = n.url ?? `https://linear.app/issue/${n.identifier}`
  const base = {
    id: n.id,
    identifier: n.identifier,
    title: n.title,
    url,
    description: typeof n.description === 'string' ? n.description : '',
    priority: PRIORITY[String(n.priority ?? '').toLowerCase()] ?? 0,
    priorityLabel: n.priority || 'No priority',
    estimate: points(n.estimate),
    dueDate: n.dueDate ? String(n.dueDate).slice(0, 10) : null,
    createdAt: n.createdAt ?? n.updatedAt,
    updatedAt: n.updatedAt,
    state: { name: n.status ?? 'Unknown', type: n.statusType ?? 'unstarted' },
    team: n.team?.key ?? '',
    project: n.project?.name ?? null,
    cycle: n.cycle?.name ?? null,
    labels: list(n.labels).map((l) => ({ name: l.name })),
    parent: n.parentIssue ? { identifier: n.parentIssue.identifier, title: n.parentIssue.title, url: sibling(url, n.parentIssue.identifier) } : null,
    subIssues: list(n.subIssues).map((c) => ({ identifier: c.identifier, title: c.title, done: ['completed', 'canceled', 'duplicate'].includes(c.statusType) })),
    acceptance: acceptance(typeof n.description === 'string' ? n.description : ''),
  }
  return { ...base, mrs: mrsOf(n.identifier, list(n.pullRequests), ticketWords(n)), suggestion: suggest(base), runs: [] }
}

// In progress first, then todo, triage, backlog; inside, urgent first (0 = no priority goes last), then due date.
const STATE_ORDER: Record<string, number> = { started: 0, unstarted: 1, triage: 2, backlog: 3 }
const prio = (p: number) => (p === 0 ? 9 : p)

const state: TodoData = { configured: false, me: null, items: [], fetchedAt: null, refreshing: false, error: null }
let inflight: Promise<void> | null = null

export function refresh(): Promise<void> {
  if (inflight) return inflight
  state.refreshing = true
  inflight = (async () => {
    try {
      state.configured = await isConnected()
      if (!state.configured) return
      // Without GitLab the tickets still load, with the MRs Linear knows.
      const [nodes, who] = await Promise.all([openIssues(), state.me ? null : call<any>('GetCurrentUser', {}), refreshMine().catch(() => {})])
      await refreshLinked(nodes.map(ticketWords))
      const me = who?.user?.name ?? state.me
      const items = nodes
        .map(toItem)
        .sort(
          (a, b) =>
            (STATE_ORDER[a.state.type] ?? 5) - (STATE_ORDER[b.state.type] ?? 5) ||
            prio(a.priority) - prio(b.priority) ||
            (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999') ||
            b.updatedAt.localeCompare(a.updatedAt),
        )
      Object.assign(state, { me, items, fetchedAt: new Date().toISOString(), error: null })
    } catch (err) {
      state.error = (err as Error).message
      // An expired sign-in shows the Connect screen again.
      state.configured = await isConnected()
    } finally {
      state.refreshing = false
      inflight = null
    }
  })()
  return inflight
}

export async function getTodo(): Promise<TodoData> {
  if (state.fetchedAt === null && !inflight) await refresh()
  else if (state.fetchedAt && Date.now() - Date.parse(state.fetchedAt) > REFRESH_MS) void refresh()
  // Runs change often: attach them on every read.
  const all = listRuns()
  writeSummaries(state.items)
  const items = state.items.map((i) => ({
    ...i,
    summary: summaryOf(i),
    runs: all
      .filter((r) => r.input.ticket?.toUpperCase() === i.identifier || (r.input.kind === 'task' && r.title.includes(i.identifier)))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .map((r) => ({ id: r.id, status: r.status, title: r.title, startedAt: r.startedAt, gone: sessionGone(r) })),
  }))
  return { ...state, items }
}

export interface TicketDetail {
  comments: { author: string; body: string; createdAt: string }[]
  relations: { type: string; identifier: string; title: string; url: string }[]
}

export async function ticketDetail(id: string): Promise<TicketDetail> {
  const item = state.items.find((t) => t.id === id)
  if (!item) throw new Error('That ticket is not in your list. Refresh and try again.')
  const res = await call<any>('RetrieveEntities', {
    entities: [{ type: 'Issue', id: item.identifier }],
    selectByType: { Issue: { comments: { select: { body: true, author: true, createdAt: true } }, relations: true } },
  })
  const issue = res.entities?.[0] ?? {}
  const withReplies = list(issue.comments).flatMap((c) => [c, ...list(c.replies)])
  return {
    comments: withReplies
      .filter((c) => c.body)
      .map((c) => ({ author: c.author?.name ?? 'someone', body: String(c.body), createdAt: c.createdAt ?? '' }))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    relations: list(issue.relations)
      .filter((r) => r.issue?.identifier)
      .map((r) => ({
        // "blockedBy" -> "blocked by"
        type: String(r.relationType ?? 'related').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase(),
        identifier: r.issue.identifier,
        title: r.issue.title ?? '',
        url: sibling(item.url, r.issue.identifier),
      })),
  }
}

/** The ticket as text for the run: Claude gets it even without a Linear connector. */
export async function ticketText(identifier: string): Promise<string> {
  const i = state.items.find((t) => t.identifier === identifier)
  if (!i) throw new Error(`${identifier} is not in your Linear todo list. Refresh and try again.`)
  const d = await ticketDetail(i.id).catch(() => null)
  return [
    `# ${i.identifier}: ${i.title}`,
    i.url,
    '',
    [
      `State: ${i.state.name}`,
      `Priority: ${i.priorityLabel}`,
      i.estimate !== null ? `Estimate: ${i.estimate}` : '',
      i.project ? `Project: ${i.project}` : '',
      i.cycle ? `Cycle: ${i.cycle}` : '',
      i.labels.length ? `Labels: ${i.labels.map((l) => l.name).join(', ')}` : '',
      i.parent ? `Parent: ${i.parent.identifier} ${i.parent.title}` : '',
      i.dueDate ? `Due: ${i.dueDate}` : '',
    ]
      .filter(Boolean)
      .join(' · '),
    '',
    '## Description',
    i.description || '(none)',
    i.subIssues.length ? `\n## Sub-issues\n${i.subIssues.map((s) => `- [${s.done ? 'x' : ' '}] ${s.identifier} ${s.title}`).join('\n')}` : null,
    i.mrs.length ? `\n## Merge requests\n${i.mrs.map((m) => `- ${m.url} (${[m.status, m.mentioned ? 'only mentioned' : ''].filter(Boolean).join(', ') || 'status unknown'}) ${m.title}`).join('\n')}` : null,
    d?.relations.length ? `\n## Related\n${d.relations.map((r) => `- ${r.type}: ${r.identifier} ${r.title}`).join('\n')}` : null,
    d?.comments.length ? `\n## Comments\n${d.comments.map((c) => `**${c.author}** (${c.createdAt.slice(0, 10)}):\n${c.body}`).join('\n\n')}` : null,
  ]
    .filter((s) => s !== null)
    .join('\n')
}
