// Review inbox: open GitLab MRs where you are a reviewer, each with a status worked out from
// your threads, approvals and the author's pushes. Fixed rules, no model call.
//
// GitLab's own per-reviewer state is not used: it stays "unreviewed" when comments are posted
// without submitting a review (e.g. published draft notes), so it misses most real reviews.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)
const REFRESH_MS = Number(process.env.VALET_REVIEWS_REFRESH_MS ?? 3 * 60_000)

export type ReviewStatus = 'rereview' | 'pending' | 'waiting' | 'approved' | 'draft'

export interface Thread {
  author: string
  mine: boolean
  resolved: boolean
  body: string
  createdAt: string
  replies: number
  lastAuthor: string
  lastAt: string
  lastBody: string
}

export interface ReviewMr {
  key: string
  ref: string
  title: string
  url: string
  project: string
  author: string
  authorName: string
  draft: boolean
  sourceBranch: string
  targetBranch: string
  createdAt: string
  updatedAt: string
  conflicts: boolean
  mergeStatus: string
  pipeline: string | null
  approved: boolean
  approvalsRequired: number
  approvalsLeft: number
  approvedBy: string[]
  approvedByMe: boolean
  lastPushAt: string
  myLastAt: string | null
  threads: Thread[]
  counts: { mineOpen: number; mineResolved: number; othersOpen: number; othersResolved: number }
  /** Head commit the actions are pinned to, so only what you saw gets approved or merged. */
  headSha: string
  /** True when GitLab would merge it right now. */
  mergeable: boolean
  autoMerge: boolean
  squash: boolean
  removeBranch: boolean
  can: { approve: boolean; merge: boolean }
  status: ReviewStatus
  /** One line on why it has this status. */
  reason: string
  needsYou: boolean
  /** Nothing stands in the way of your approval except your own look at it. */
  candidate: boolean
}

export interface ReviewsData {
  me: string | null
  items: ReviewMr[]
  needsYou: number
  fetchedAt: string | null
  refreshing: boolean
  error: string | null
}

// One MR's fields: used by the list query and to re-read a single MR after an action.
export const MR_FIELDS = `
  iid title webUrl draft state createdAt updatedAt sourceBranch targetBranch conflicts detailedMergeStatus
  diffHeadSha mergeable autoMergeEnabled squashOnMerge forceRemoveSourceBranch
  userPermissions { canMerge canApprove }
  project { fullPath }
  author { username name }
  approved approvalsRequired approvalsLeft
  approvedBy { nodes { username } }
  headPipeline { status }
  discussions(first: 100) {
    nodes {
      resolvable resolved
      notes(first: 50) { nodes { author { username } body createdAt system } }
    }
  }`

const QUERY = `query($after: String) {
  currentUser {
    username
    reviewRequestedMergeRequests(state: opened, first: 20, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes { ${MR_FIELDS} }
    }
  }
}`

const ONE_QUERY = `query($path: ID!, $iid: String!) {
  project(fullPath: $path) { mergeRequest(iid: $iid) { ${MR_FIELDS} } }
}`

interface GqlNote {
  author: { username: string } | null
  body: string
  createdAt: string
  system: boolean
}

async function graphql(after: string | null): Promise<any> {
  const args = ['api', 'graphql', '-f', `query=${QUERY}`]
  if (after) args.push('-f', `after=${after}`)
  const { stdout } = await run('glab', args, { timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024 })
  const res = JSON.parse(stdout)
  if (res.errors?.length) throw new Error(res.errors.map((e: any) => e.message).join('; '))
  return res.data.currentUser
}

const PUSH_NOTE = /^added \d+ (?:new )?commits?/i
const latest = (a: string | null, b: string | null) => (!a ? b : !b ? a : a > b ? a : b)
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

export function classify(node: any, me: string): ReviewMr {
  const threads: Thread[] = []
  let lastPushAt: string = node.createdAt
  let myLastAt: string | null = null
  for (const d of node.discussions?.nodes ?? []) {
    const notes: GqlNote[] = d.notes?.nodes ?? []
    for (const n of notes) {
      if (n.system && PUSH_NOTE.test(n.body)) lastPushAt = latest(lastPushAt, n.createdAt)!
      if (!n.system && n.author?.username === me) myLastAt = latest(myLastAt, n.createdAt)
    }
    if (!d.resolvable) continue
    const real = notes.filter((n) => !n.system)
    if (!real.length) continue
    const first = real[0]
    const last = real[real.length - 1]
    threads.push({
      author: first.author?.username ?? '?',
      mine: first.author?.username === me,
      resolved: !!d.resolved,
      body: clip(first.body, 1500),
      createdAt: first.createdAt,
      replies: real.length - 1,
      lastAuthor: last.author?.username ?? '?',
      lastAt: last.createdAt,
      lastBody: clip(last.body, 600),
    })
  }

  const mine = threads.filter((t) => t.mine)
  const mineOpen = mine.filter((t) => !t.resolved)
  const counts = {
    mineOpen: mineOpen.length,
    mineResolved: mine.length - mineOpen.length,
    othersOpen: threads.filter((t) => !t.mine && !t.resolved).length,
    othersResolved: threads.filter((t) => !t.mine && t.resolved).length,
  }
  const approvedBy: string[] = (node.approvedBy?.nodes ?? []).map((u: any) => u.username)
  const approvedByMe = approvedBy.includes(me)
  const pushedSinceMe = !!myLastAt && lastPushAt > myLastAt

  let status: ReviewStatus
  let reason: string
  if (approvedByMe) {
    status = 'approved'
    reason = pushedSinceMe ? 'You approved; the author pushed after your last comment.' : 'You approved.'
  } else if (mineOpen.length) {
    const answered = mineOpen.filter((t) => t.lastAuthor !== me).length
    if (answered || pushedSinceMe) {
      status = 'rereview'
      reason = [answered ? `${answered} of your ${mineOpen.length} open thread${mineOpen.length > 1 ? 's' : ''} got a reply` : '', pushedSinceMe ? 'new commits since your last comment' : '']
        .filter(Boolean)
        .join(', ')
      reason = reason[0].toUpperCase() + reason.slice(1) + '.'
    } else {
      status = 'waiting'
      reason = `${mineOpen.length} of your thread${mineOpen.length > 1 ? 's are' : ' is'} open, waiting on the author.`
    }
  } else if (mine.length) {
    status = 'rereview'
    reason = `All ${mine.length} of your thread${mine.length > 1 ? 's are' : ' is'} resolved: approve or comment again.`
  } else if (node.draft) {
    status = 'draft'
    reason = 'Draft: not ready for review yet.'
  } else {
    status = 'pending'
    reason = myLastAt ? 'You commented but left no threads to resolve: approve or review.' : 'Not reviewed by you yet.'
  }

  return {
    key: `${node.project.fullPath}!${node.iid}`,
    ref: `${node.project.fullPath}!${node.iid}`,
    title: node.title,
    url: node.webUrl,
    project: node.project.fullPath,
    author: node.author?.username ?? '?',
    authorName: node.author?.name ?? '',
    draft: !!node.draft,
    sourceBranch: node.sourceBranch,
    targetBranch: node.targetBranch,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
    conflicts: !!node.conflicts,
    mergeStatus: String(node.detailedMergeStatus ?? '').toLowerCase(),
    pipeline: node.headPipeline?.status?.toLowerCase() ?? null,
    approved: !!node.approved,
    approvalsRequired: node.approvalsRequired ?? 0,
    approvalsLeft: node.approvalsLeft ?? 0,
    approvedBy,
    approvedByMe,
    lastPushAt,
    myLastAt,
    // Open threads first, yours before others', then oldest first.
    threads: threads.sort((a, b) => Number(a.resolved) - Number(b.resolved) || Number(b.mine) - Number(a.mine) || a.createdAt.localeCompare(b.createdAt)),
    counts,
    headSha: node.diffHeadSha ?? '',
    mergeable: !!node.mergeable,
    autoMerge: !!node.autoMergeEnabled,
    squash: !!node.squashOnMerge,
    removeBranch: !!node.forceRemoveSourceBranch,
    can: { approve: !!node.userPermissions?.canApprove, merge: !!node.userPermissions?.canMerge },
    status,
    reason,
    needsYou: status === 'rereview' || status === 'pending',
    candidate:
      !node.draft &&
      !node.conflicts &&
      !approvedByMe &&
      !!node.userPermissions?.canApprove &&
      node.headPipeline?.status?.toLowerCase() === 'success' &&
      counts.mineOpen + counts.othersOpen === 0 &&
      String(node.detailedMergeStatus ?? '').toLowerCase() !== 'requested_changes',
  }
}

const ORDER: Record<ReviewStatus, number> = { rereview: 0, pending: 1, waiting: 2, approved: 3, draft: 4 }

const state: ReviewsData = { me: null, items: [], needsYou: 0, fetchedAt: null, refreshing: false, error: null }
let inflight: Promise<void> | null = null

export function refresh(): Promise<void> {
  if (inflight) return inflight
  state.refreshing = true
  inflight = (async () => {
    try {
      const nodes: any[] = []
      let after: string | null = null
      let me = ''
      // GitLab caps a page at 20 here; 10 pages is 200 MRs, far more than anyone reviews.
      for (let page = 0; page < 10; page++) {
        const user = await graphql(after)
        me = user.username
        const conn = user.reviewRequestedMergeRequests
        nodes.push(...conn.nodes)
        if (!conn.pageInfo.hasNextPage) break
        after = conn.pageInfo.endCursor
      }
      const items = nodes
        .map((n) => classify(n, me))
        .sort((a, b) => ORDER[a.status] - ORDER[b.status] || b.updatedAt.localeCompare(a.updatedAt))
      Object.assign(state, { me, items, needsYou: items.filter((i) => i.needsYou).length, fetchedAt: new Date().toISOString(), error: null })
    } catch (err) {
      const msg = (err as Error & { stderr?: string }).stderr || (err as Error).message
      state.error = /not found|ENOENT/.test(msg) ? 'glab is not installed: install it under Setup.' : `GitLab: ${clip(msg.trim(), 300)}`
    } finally {
      state.refreshing = false
      inflight = null
    }
  })()
  return inflight
}

export function getReviews(): ReviewsData {
  // Stale or never loaded: refresh in the background and answer with what we have.
  if (!state.fetchedAt || Date.now() - Date.parse(state.fetchedAt) > REFRESH_MS) void refresh()
  return state
}

// --- Actions -----------------------------------------------------------------------
// Each one is pinned to the head commit you saw: if the author pushed since, GitLab refuses
// and you look again. Merge uses the MR's own squash and delete-branch settings.

const RUNNING = new Set(['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'scheduled'])

function find(key: string): ReviewMr {
  const mr = state.items.find((i) => i.key === key)
  if (!mr) throw new Error('That MR is no longer in your review list. Refresh and try again.')
  return mr
}

async function rest(method: string, mr: ReviewMr, path: string, fields: Record<string, string>): Promise<void> {
  const args = ['api', '-X', method, `projects/${encodeURIComponent(mr.project)}/merge_requests/${mr.ref.split('!').pop()}/${path}`]
  for (const [k, v] of Object.entries(fields)) args.push('-f', `${k}=${v}`)
  try {
    await run('glab', args, { timeout: 60_000, killSignal: 'SIGKILL' })
  } catch (err) {
    const e = err as Error & { stderr?: string; stdout?: string }
    const raw = `${e.stdout ?? ''} ${e.stderr ?? ''}`.trim() || e.message
    const msg = raw.match(/"message"\s*:\s*("(?:[^"\\]|\\.)*"|\{[^}]*\}|\[[^\]]*\])/)?.[1] ?? raw
    throw new Error(`GitLab refused: ${clip(msg.replace(/^"|"$/g, ''), 300)}`)
  }
}

/** Re-reads one MR after an action. A merged or closed MR leaves the list. */
async function reload(mr: ReviewMr): Promise<void> {
  const [path, iid] = [mr.project, mr.ref.split('!').pop()!]
  const { stdout } = await run('glab', ['api', 'graphql', '-f', `query=${ONE_QUERY}`, '-f', `path=${path}`, '-f', `iid=${iid}`], { timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 })
  const node = JSON.parse(stdout).data?.project?.mergeRequest
  const at = state.items.findIndex((i) => i.key === mr.key)
  if (at < 0) return
  if (!node || node.state !== 'opened') state.items.splice(at, 1)
  else state.items[at] = classify(node, state.me ?? '')
  state.items.sort((a, b) => ORDER[a.status] - ORDER[b.status] || b.updatedAt.localeCompare(a.updatedAt))
  state.needsYou = state.items.filter((i) => i.needsYou).length
}

// `seen` is the commit on your screen: the list here may have been refreshed since.
export async function approve(key: string, seen?: string): Promise<void> {
  const mr = find(key)
  const sha = seen || mr.headSha
  await rest('POST', mr, 'approve', sha ? { sha } : {})
  await reload(mr)
}

export async function unapprove(key: string): Promise<void> {
  const mr = find(key)
  await rest('POST', mr, 'unapprove', {})
  await reload(mr)
}

/** Merges now, or sets auto-merge when the pipeline is still running. Returns which one happened. */
export async function merge(key: string, seen?: string): Promise<'merged' | 'auto'> {
  const mr = find(key)
  const auto = !!mr.pipeline && RUNNING.has(mr.pipeline)
  const sha = seen || mr.headSha
  await rest('PUT', mr, 'merge', { ...(sha ? { sha } : {}), ...(auto ? { auto_merge: 'true' } : {}) })
  await reload(mr)
  return auto ? 'auto' : 'merged'
}
