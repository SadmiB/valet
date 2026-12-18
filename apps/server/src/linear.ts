// My Todo: your open Linear issues, fetched with your personal API key, plus a suggested way to
// tackle each one (mode, model, effort). The suggestion is fixed rules over the ticket's fields,
// so it is instant, free and explainable; you can always change it before starting.
//
// The key is never written to valet's files: it comes from LINEAR_API_KEY or the system keyring
// (secret-tool, the freedesktop Secret Service), where valet stores it when you paste it in.
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { listRuns } from './runs.ts'

const run = promisify(execFile)
// VALET_LINEAR_API points at a stand-in server for tests.
const API = process.env.VALET_LINEAR_API ?? 'https://api.linear.app/graphql'
const REFRESH_MS = Number(process.env.VALET_TODO_REFRESH_MS ?? 2 * 60_000)
const KEYRING = ['service', 'valet', 'account', 'linear-api-key']

// --- Key -------------------------------------------------------------------------------

let keyCache: string | null | undefined

async function getKey(): Promise<string | null> {
  if (process.env.LINEAR_API_KEY) return process.env.LINEAR_API_KEY
  if (keyCache !== undefined) return keyCache
  try {
    const { stdout } = await run('secret-tool', ['lookup', ...KEYRING], { timeout: 10_000 })
    keyCache = stdout.trim() || null
  } catch {
    keyCache = null
  }
  return keyCache
}

export function keySource(): 'env' | 'keyring' | null {
  return process.env.LINEAR_API_KEY ? 'env' : keyCache ? 'keyring' : null
}

/** Checks the key against Linear, then keeps it in the system keyring. */
export async function setKey(key: string): Promise<{ name: string }> {
  const k = key.trim()
  if (!/^lin_api_\w{20,}$/.test(k)) throw new Error('That does not look like a Linear personal API key (it starts with lin_api_).')
  const me = await gql<{ viewer: { name: string } }>(k, 'query { viewer { name } }')
  await new Promise<void>((resolve, reject) => {
    const child = spawn('secret-tool', ['store', '--label=valet: Linear API key', ...KEYRING], { stdio: ['pipe', 'ignore', 'pipe'] })
    let err = ''
    child.stderr.on('data', (d) => (err += d))
    child.on('error', (e) => reject(new Error(`Could not reach the system keyring (${e.message}). Set LINEAR_API_KEY instead.`)))
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`The system keyring refused: ${err.trim() || `exit ${code}`}. Set LINEAR_API_KEY instead.`))))
    child.stdin.end(k)
  })
  keyCache = k
  state.fetchedAt = null
  void refresh()
  return { name: me.viewer.name }
}

export async function clearKey(): Promise<void> {
  await run('secret-tool', ['clear', ...KEYRING], { timeout: 10_000 }).catch(() => {})
  keyCache = null
  Object.assign(state, { items: [], me: null, fetchedAt: null, error: null })
}

async function gql<T>(key: string, query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(API, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: key },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(30_000),
  })
  const body = (await res.json().catch(() => ({}))) as { data?: T; errors?: { message: string }[] }
  if (res.status === 401 || res.status === 403) throw new Error('Linear rejected the API key: create a new one and paste it again.')
  if (body.errors?.length) throw new Error(`Linear: ${body.errors.map((e) => e.message).join('; ')}`)
  if (!res.ok || !body.data) throw new Error(`Linear answered ${res.status}.`)
  return body.data
}

// --- Issues --------------------------------------------------------------------------

const ISSUE_FIELDS = `
  id identifier title url description priority priorityLabel estimate dueDate createdAt updatedAt startedAt
  state { name type color position }
  team { key name }
  project { name url }
  cycle { number name startsAt endsAt }
  labels { nodes { name color } }
  parent { identifier title url }
  children { nodes { identifier title state { type } } }`

const LIST = `query($after: String) {
  viewer {
    name
    assignedIssues(first: 50, after: $after, orderBy: updatedAt, filter: { state: { type: { nin: ["completed", "canceled"] } } }) {
      pageInfo { hasNextPage endCursor }
      nodes { ${ISSUE_FIELDS} }
    }
  }
}`

const COMMENTS = `query($id: String!) {
  issue(id: $id) {
    comments(first: 30) { nodes { body createdAt user { name } botActor { name } } }
    relations(first: 20) { nodes { type relatedIssue { identifier title url state { name } } } }
  }
}`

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
  state: { name: string; type: string; color: string; position: number }
  team: string
  project: { name: string; url: string } | null
  cycle: { number: number; name: string | null; endsAt: string } | null
  labels: { name: string; color: string }[]
  parent: { identifier: string; title: string; url: string } | null
  subIssues: { identifier: string; title: string; done: boolean }[]
  acceptance: { total: number; done: number }
  suggestion: Suggestion
  /** Valet runs already started for this ticket, newest first. */
  runs: { id: string; status: string; title: string; startedAt: string }[]
}

export interface TodoData {
  configured: boolean
  keySource: 'env' | 'keyring' | null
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

function toItem(n: any): TodoItem {
  const base = {
    id: n.id,
    identifier: n.identifier,
    title: n.title,
    url: n.url,
    description: n.description ?? '',
    priority: n.priority ?? 0,
    priorityLabel: n.priorityLabel ?? 'No priority',
    estimate: n.estimate ?? null,
    dueDate: n.dueDate ?? null,
    createdAt: n.createdAt,
    updatedAt: n.updatedAt,
    state: n.state,
    team: n.team?.key ?? '',
    project: n.project ? { name: n.project.name, url: n.project.url } : null,
    cycle: n.cycle ? { number: n.cycle.number, name: n.cycle.name, endsAt: n.cycle.endsAt } : null,
    labels: n.labels?.nodes ?? [],
    parent: n.parent ?? null,
    subIssues: (n.children?.nodes ?? []).map((c: any) => ({ identifier: c.identifier, title: c.title, done: ['completed', 'canceled'].includes(c.state?.type) })),
    acceptance: acceptance(n.description ?? ''),
  }
  return { ...base, suggestion: suggest(base), runs: [] }
}

// In progress first, then todo, triage, backlog; inside, urgent first (0 = no priority goes last), then due date.
const STATE_ORDER: Record<string, number> = { started: 0, unstarted: 1, triage: 2, backlog: 3 }
const prio = (p: number) => (p === 0 ? 9 : p)

const state: TodoData = { configured: false, keySource: null, me: null, items: [], fetchedAt: null, refreshing: false, error: null }
let inflight: Promise<void> | null = null

export function refresh(): Promise<void> {
  if (inflight) return inflight
  state.refreshing = true
  inflight = (async () => {
    try {
      const key = await getKey()
      state.configured = !!key
      state.keySource = keySource()
      if (!key) return
      const nodes: any[] = []
      let after: string | null = null
      let me = ''
      for (let page = 0; page < 6; page++) {
        const data: any = await gql(key, LIST, { after })
        me = data.viewer.name
        nodes.push(...data.viewer.assignedIssues.nodes)
        if (!data.viewer.assignedIssues.pageInfo.hasNextPage) break
        after = data.viewer.assignedIssues.pageInfo.endCursor
      }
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
  const items = state.items.map((i) => ({
    ...i,
    runs: all
      .filter((r) => r.input.ticket?.toUpperCase() === i.identifier || (r.input.kind === 'task' && r.title.includes(i.identifier)))
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .map((r) => ({ id: r.id, status: r.status, title: r.title, startedAt: r.startedAt })),
  }))
  return { ...state, items }
}

export interface TicketDetail {
  comments: { author: string; body: string; createdAt: string }[]
  relations: { type: string; identifier: string; title: string; url: string; state: string }[]
}

export async function ticketDetail(id: string): Promise<TicketDetail> {
  const key = await getKey()
  if (!key) throw new Error('Linear is not connected.')
  const data: any = await gql(key, COMMENTS, { id })
  return {
    comments: (data.issue?.comments?.nodes ?? [])
      .map((c: any) => ({ author: c.user?.name ?? c.botActor?.name ?? 'someone', body: c.body ?? '', createdAt: c.createdAt }))
      .sort((a: any, b: any) => a.createdAt.localeCompare(b.createdAt)),
    relations: (data.issue?.relations?.nodes ?? []).map((r: any) => ({
      type: r.type,
      identifier: r.relatedIssue.identifier,
      title: r.relatedIssue.title,
      url: r.relatedIssue.url,
      state: r.relatedIssue.state?.name ?? '',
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
      i.project ? `Project: ${i.project.name}` : '',
      i.cycle ? `Cycle: ${i.cycle.name ?? i.cycle.number}` : '',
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
    d?.relations.length ? `\n## Related\n${d.relations.map((r) => `- ${r.type}: ${r.identifier} ${r.title} (${r.state})`).join('\n')}` : null,
    d?.comments.length ? `\n## Comments\n${d.comments.map((c) => `**${c.author}** (${c.createdAt.slice(0, 10)}):\n${c.body}`).join('\n\n')}` : null,
  ]
    .filter((s) => s !== null)
    .join('\n')
}
