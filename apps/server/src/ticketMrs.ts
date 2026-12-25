// The merge requests that belong to a ticket, from two places: the ones Linear has linked (also by
// colleagues), and your own GitLab MRs with the ticket number in the title or branch, which finds
// what Linear missed and knows the current status. MRs that are only mentioned (linked in the
// ticket's text or comments, or naming the ticket in their own description) come after those, marked.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

export interface TicketMr {
  /** "platform-infra!2346" */
  ref: string
  title: string
  url: string
  /** Missing when GitLab could not be asked. */
  status?: 'draft' | 'open' | 'approved' | 'merged' | 'closed'
  /** Only a cross-reference, not an MR for this ticket. */
  mentioned?: boolean
}

type Status = NonNullable<TicketMr['status']>

interface Mine extends TicketMr {
  branch: string
  description: string
}

const mine = new Map<string, Mine>()
let since: string | null = null
const PAGES = 6

const refOf = (url: string) => url.replace(/^https:\/\/[^/]+\/(?:.+\/)?([^/]+)\/-\/merge_requests\/(\d+).*$/, '$1!$2')

/** Reads your MRs: the last 600 the first time, then only what changed. Without glab, nothing. */
export async function refreshMine(): Promise<void> {
  const started = new Date(Date.now() - 60_000).toISOString()
  const page = async (n: number): Promise<any[]> => {
    const q = `merge_requests?scope=created_by_me&state=all&order_by=updated_at&per_page=100&page=${n}${since ? `&updated_after=${encodeURIComponent(since)}` : ''}`
    return JSON.parse((await run('glab', ['api', q], { timeout: 45_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024 })).stdout)
  }
  const rows = (await Promise.all(Array.from({ length: since ? 1 : PAGES }, (_, n) => page(n + 1)))).flat()
  for (const m of rows) {
    mine.set(m.web_url, { ref: refOf(m.web_url), title: m.title, url: m.web_url, status: statusOf(m), branch: m.source_branch ?? '', description: m.description ?? '' })
  }
  since = started
}

const statusOf = (m: any): Status => (m.state === 'merged' ? 'merged' : m.state === 'closed' ? 'closed' : m.draft ? 'draft' : 'open')

// Other people's MRs that a ticket links to: looked up one by one, and again after a while.
const others = new Map<string, { at: number; mr: TicketMr }>()
const KEEP_MS = 10 * 60_000
const LINK = /https:\/\/gitlab\.com\/([^\s)>\]"']+?)\/-\/merge_requests\/(\d+)/g
const linksIn = (text: string) => [...new Set([...text.matchAll(LINK)].map((m) => m[0]))]

/** Looks up the MRs these texts link to, so their title and status can be shown. */
export async function refreshLinked(texts: string[]): Promise<void> {
  const todo = [...new Set(texts.flatMap(linksIn))].filter((u) => !mine.has(u) && Date.now() - (others.get(u)?.at ?? 0) > KEEP_MS).slice(0, 60)
  const worker = async () => {
    for (let url = todo.shift(); url; url = todo.shift()) {
      const [, project, iid] = [...url.matchAll(LINK)][0]
      try {
        const m = JSON.parse((await run('glab', ['api', `projects/${encodeURIComponent(project)}/merge_requests/${iid}`], { timeout: 20_000, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024 })).stdout)
        others.set(url, { at: Date.now(), mr: { ref: refOf(url), title: m.title ?? '', url, status: statusOf(m) } })
      } catch {
        // No access or gone: the link itself still helps.
        others.set(url, { at: Date.now(), mr: { ref: refOf(url), title: '', url } })
      }
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()])
}

const LINEAR: Record<string, Status> = { draft: 'draft', open: 'open', inReview: 'open', approved: 'approved', merged: 'merged', closed: 'closed' }
const ORDER: (Status | undefined)[] = ['approved', 'open', 'draft', 'merged', 'closed', undefined]

/** `linked` is Linear's pullRequests list, `text` the ticket's description and comments. Open ones first, mentions last. */
export function mrsOf(identifier: string, linked: any[], text: string): TicketMr[] {
  const out = new Map<string, TicketMr>()
  for (const p of linked) if (/^https:\/\//.test(p?.url ?? '')) out.set(p.url, { ref: refOf(p.url), title: p.title ?? '', url: p.url, status: LINEAR[p.status] ?? 'open' })
  // IN-34 must not match IN-3434.
  const named = new RegExp(`(?<![a-z0-9])${identifier}(?!\\d)`, 'i')
  for (const m of mine.values()) {
    const known = out.get(m.url)
    if (!known && !named.test(m.title) && !named.test(m.branch)) continue
    // GitLab's status is the current one; only Linear knows about the approval.
    out.set(m.url, { ref: m.ref, title: m.title, url: m.url, status: m.status === 'open' && known?.status === 'approved' ? 'approved' : m.status })
  }
  for (const url of linksIn(text)) {
    if (out.has(url)) continue
    const m = mine.get(url) ?? others.get(url)?.mr
    out.set(url, { ref: refOf(url), title: m?.title ?? '', url, status: m?.status, mentioned: true })
  }
  for (const m of mine.values()) if (!out.has(m.url) && named.test(m.description)) out.set(m.url, { ref: m.ref, title: m.title, url: m.url, status: m.status, mentioned: true })
  return [...out.values()].sort((a, b) => Number(!!a.mentioned) - Number(!!b.mentioned) || ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || a.ref.localeCompare(b.ref))
}
