// The open merge requests you wrote, sorted by whose turn it is, plus what was merged in the last
// week. Read from GitLab through glab and cached, like the review list.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { type MrRun, withWork } from './reviewRuns.ts'
import { classify, MR_FIELDS, type ReviewMr } from './reviews.ts'

const run = promisify(execFile)
const REFRESH_MS = Number(process.env.VALET_REVIEWS_REFRESH_MS ?? 3 * 60_000)
const MERGED_DAYS = 7

export type MyStatus = 'action' | 'ready' | 'review' | 'draft' | 'merged'

export interface Reviewer {
  username: string
  /** What they did last, as GitLab knows it. */
  state: 'approved' | 'changes' | 'commented' | 'started' | 'none'
}

export interface MyMr extends Omit<ReviewMr, 'status'> {
  status: MyStatus
  reviewers: Reviewer[]
  /** Open threads where somebody else had the last word. */
  toAnswer: number
  openThreads: number
  tickets: string[]
  mergedAt?: string
  valet?: MrRun
}

export interface MyMrsData {
  me: string | null
  items: MyMr[]
  needsYou: number
  fetchedAt: string | null
  refreshing: boolean
  error: string | null
}

const FIELDS = `${MR_FIELDS} mergedAt reviewers { nodes { username mergeRequestInteraction { reviewState } } }`
const OPEN = `query($after: String) { currentUser { username authoredMergeRequests(state: opened, first: 20, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${FIELDS} } } } }`
const MERGED = `query($since: Time, $after: String) { currentUser { username authoredMergeRequests(state: merged, mergedAfter: $since, first: 20, after: $after, sort: MERGED_AT_DESC) { pageInfo { hasNextPage endCursor } nodes { ${FIELDS} } } } }`

const REVIEW_STATE: Record<string, Reviewer['state']> = { APPROVED: 'approved', REQUESTED_CHANGES: 'changes', REVIEWED: 'commented', REVIEW_STARTED: 'started' }
const many = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

function mine(node: any, me: string): MyMr {
  const base = classify(node, me)
  const open = base.threads.filter((t) => !t.resolved)
  const toAnswer = open.filter((t) => t.lastAuthor !== me).length
  // Threads you started yourself, e.g. findings of a self review, are yours to close.
  const own = open.filter((t) => t.mine && t.lastAuthor === me).length
  const answered = open.length - toAnswer - own
  const reviewers: Reviewer[] = (node.reviewers?.nodes ?? []).map((r: any) => ({ username: r.username, state: REVIEW_STATE[r.mergeRequestInteraction?.reviewState] ?? 'none' }))
  // Somebody can approve without being a reviewer.
  for (const u of base.approvedBy) if (!reviewers.some((r) => r.username === u)) reviewers.push({ username: u, state: 'approved' })
  const changes = reviewers.filter((r) => r.state === 'changes').map((r) => `@${r.username}`)
  const tickets = [...new Set(`${node.title} ${node.sourceBranch}`.toUpperCase().match(/\b[A-Z][A-Z0-9]{1,9}-\d+\b/g) ?? [])]

  // What is yours to do, most important first.
  const todo = [
    toAnswer ? `${many(toAnswer, 'thread')} ${toAnswer === 1 ? 'waits' : 'wait'} for your answer` : '',
    own ? `${many(own, 'thread')} you opened yourself ${own === 1 ? 'is' : 'are'} still open` : '',
    base.conflicts ? 'it has conflicts' : '',
    base.pipeline === 'failed' ? 'the pipeline failed' : '',
    changes.length && !open.length ? `${changes.join(' and ')} asked for changes` : '',
  ].filter(Boolean)

  let status: MyStatus
  let reason: string
  if (node.state === 'merged') [status, reason] = ['merged', 'Merged.']
  // A draft may be red or conflicting while you work on it; only a thread makes it your turn.
  else if (toAnswer || own || (todo.length && !base.draft)) [status, reason] = ['action', `${todo.join(', ')}.`]
  else if (base.draft) [status, reason] = ['draft', 'Draft: not in review yet.']
  else if (base.approvedBy.length && base.approvalsLeft === 0 && !open.length && !changes.length) [status, reason] = ['ready', 'Approved, no open threads.']
  else {
    status = 'review'
    const left = base.approvalsLeft ? `${many(base.approvalsLeft, 'approval')} missing` : ''
    const threads = answered ? `you answered in ${many(answered, 'open thread')}, the reviewer has to close ${answered === 1 ? 'it' : 'them'}` : ''
    reason = `${[left, threads, changes.length ? `${changes.join(' and ')} asked for changes and has to look again` : ''].filter(Boolean).join(', ') || 'Waiting for a review'}.`
  }
  return { ...base, status, reason: reason[0].toUpperCase() + reason.slice(1), needsYou: status === 'action' || status === 'ready', reviewers, toAnswer, openThreads: open.length, tickets, mergedAt: node.mergedAt ?? undefined }
}

const ORDER: Record<MyStatus, number> = { action: 0, ready: 1, review: 2, draft: 3, merged: 4 }
const state: MyMrsData = { me: null, items: [], needsYou: 0, fetchedAt: null, refreshing: false, error: null }
let inflight: Promise<void> | null = null

async function ask(query: string, vars: Record<string, string>): Promise<any> {
  const args = ['api', 'graphql', '-f', `query=${query}`, ...Object.entries(vars).flatMap(([k, v]) => ['-f', `${k}=${v}`])]
  const { stdout } = await run('glab', args, { timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024 })
  const res = JSON.parse(stdout)
  if (res.errors?.length) throw new Error(res.errors.map((e: any) => e.message).join('; '))
  return res.data.currentUser
}

/** All pages, at most 100 MRs. */
async function every(query: string, vars: Record<string, string> = {}): Promise<any[]> {
  const nodes: any[] = []
  for (let page = 0, after = ''; page < 5; page++) {
    const user = await ask(query, after ? { ...vars, after } : vars)
    state.me = user.username
    nodes.push(...user.authoredMergeRequests.nodes)
    if (!user.authoredMergeRequests.pageInfo.hasNextPage) break
    after = user.authoredMergeRequests.pageInfo.endCursor
  }
  return nodes
}

export function refreshMyMrs(): Promise<void> {
  if (inflight) return inflight
  state.refreshing = true
  inflight = (async () => {
    try {
      const since = new Date(Date.now() - MERGED_DAYS * 86_400_000).toISOString()
      const [open, merged] = await Promise.all([every(OPEN), every(MERGED, { since })])
      const me = state.me ?? ''
      const items = [...open, ...merged]
        .map((n) => mine(n, me))
        .sort((a, b) => ORDER[a.status] - ORDER[b.status] || (b.mergedAt ?? b.updatedAt).localeCompare(a.mergedAt ?? a.updatedAt))
      Object.assign(state, { items, needsYou: items.filter((i) => i.needsYou).length, fetchedAt: new Date().toISOString(), error: null })
    } catch (err) {
      const msg = ((err as Error & { stderr?: string }).stderr || (err as Error).message).replace(/\s+/g, ' ').trim()
      state.error = `GitLab: ${msg.slice(0, 300)}`
    } finally {
      state.refreshing = false
      inflight = null
    }
  })()
  return inflight
}

export function getMyMrs(): MyMrsData {
  if (!state.fetchedAt || Date.now() - Date.parse(state.fetchedAt) > REFRESH_MS) void refreshMyMrs()
  return { ...state, items: withWork(state.items) }
}
