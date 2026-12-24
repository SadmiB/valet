// The merge requests that belong to a ticket, from two places: the ones Linear has linked (also by
// colleagues), and your own GitLab MRs with the ticket number in the title or branch, which finds
// what Linear missed and knows the current status. An MR that only mentions the ticket in its
// description is left out: that is usually a cross-reference.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

export interface TicketMr {
  /** "platform-infra!2346" */
  ref: string
  title: string
  url: string
  status: 'draft' | 'open' | 'approved' | 'merged' | 'closed'
}

interface Mine extends TicketMr {
  branch: string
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
    return JSON.parse((await run('glab', ['api', q], { timeout: 45_000, maxBuffer: 64 * 1024 * 1024 })).stdout)
  }
  const rows = (await Promise.all(Array.from({ length: since ? 1 : PAGES }, (_, n) => page(n + 1)))).flat()
  for (const m of rows) {
    const status = m.state === 'merged' ? 'merged' : m.state === 'closed' ? 'closed' : m.draft ? 'draft' : 'open'
    mine.set(m.web_url, { ref: refOf(m.web_url), title: m.title, url: m.web_url, status, branch: m.source_branch ?? '' })
  }
  since = started
}

const LINEAR: Record<string, TicketMr['status']> = { draft: 'draft', open: 'open', inReview: 'open', approved: 'approved', merged: 'merged', closed: 'closed' }
const ORDER: TicketMr['status'][] = ['approved', 'open', 'draft', 'merged', 'closed']

/** `linked` is Linear's pullRequests list. Open ones first. */
export function mrsOf(identifier: string, linked: any[]): TicketMr[] {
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
  return [...out.values()].sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || a.ref.localeCompare(b.ref))
}
