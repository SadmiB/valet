// Turn one chat message into a plan: a list of runs (review, ship, task) for the user to confirm.
// Fixed rules, not a model call: references like IN-123 or group/repo!45 are patterns, and a plan
// the user confirms is cheaper and more predictable than a classifier guessing.
import path from 'node:path'
import { repoNamedIn } from './repos.ts'

export type ItemKind = 'review' | 'ship' | 'task'

export interface PlanItem {
  kind: ItemKind
  /** review */
  mr?: string
  profiles?: string
  post?: boolean
  /** ship */
  ticket?: string
  dryRun?: boolean
  /** Optional: only when the message names one. Otherwise Claude finds the repo. */
  repo?: string
  /** task */
  task?: string
}

export interface Plan {
  items: PlanItem[]
  /** Plain-language notes on how the message was read. */
  notes: string[]
}

const REVIEW_PROFILES = ['developer', 'typescript', 'terraform', 'aws', 'cloud', 'devops', 'security', 'tester', 'critical']

const MR_URL = /https:\/\/[\w.-]+\/[\w./-]+\/-\/merge_requests\/\d+/g
const MR_REF = /(?<![\w/])(?:[\w.-]+\/)+[\w.-]+!\d+\b/g
const ISSUE_URL = /https:\/\/[\w.-]+\/[\w./-]+?\/(?:-\/)?(?:issues|work_items)\/\d+/g
const KEY_TICKET = /\b[A-Z][A-Z0-9]{1,9}-\d+\b/g
const REPO_ISSUE = /(?<![\w/])[\w.-]+\/[\w.-]+(?:\/[\w.-]+)*#\d+\b/g
const BARE_ISSUE = /(?<![\w/&])#\d+\b/g
const ABS_PATH = /(?<![\w.])(?:~|\/home|\/Users|\/srv|\/opt|\/workspace|\/tmp)\/[\w./-]+/g

const SHIP_WORDS = /\b(ship|implement|build|work on|do|tackle|pick up|deliver|start on|fix tickets?)\b/i
const REVIEW_WORDS = /\b(review|check (?:the |this )?(?:mr|pr|merge request)|look at (?:the |this )?(?:mr|pr))\b/i
const FOR_REAL = /\b(for real|no dry[- ]?run|not a dry[- ]?run|open (?:the )?(?:mr|pr)s?|push it)\b/i
const POST_NOTES = /\b(post|draft notes?|stage (?:the )?comments?|leave comments?)\b/i
const ALL_PROFILES = /\ball (?:review )?profiles\b/i

function uniq(xs: string[]): string[] {
  return [...new Set(xs)]
}

export function classify(text: string): Plan {
  const notes: string[] = []
  const items: PlanItem[] = []

  // Repo: a full path in the message, else a known repo named in it ("ship IN-12 in valet").
  const pathInText = (text.match(ABS_PATH) ?? [])[0]?.replace(/[.,;:]+$/, '')
  const namedRepo = pathInText ? undefined : repoNamedIn(text)
  const repoInText = pathInText ?? namedRepo
  if (namedRepo) notes.push(`Repo: ${path.basename(namedRepo)} (${namedRepo}).`)

  // --- Reviews: one per merge request reference ------------------------------
  const mrs = uniq([...(text.match(MR_URL) ?? []), ...(text.match(MR_REF) ?? [])])
  if (mrs.length) {
    let prose = text
    for (const mr of mrs) prose = prose.split(mr).join(' ')
    const named = REVIEW_PROFILES.filter((p) => new RegExp(`\\b${p}\\b`, 'i').test(prose))
    const profilesArg = ALL_PROFILES.test(text) ? 'all' : named.join(', ')
    const post = POST_NOTES.test(text)
    for (const mr of mrs) items.push({ kind: 'review', mr, profiles: profilesArg || undefined, post, repo: repoInText })
    notes.push(mrs.length > 1 ? `${mrs.length} merge requests: one review run each, in parallel.` : '1 merge request to review.')
    if (post) notes.push('Findings will be staged as GitLab draft notes (unpublished).')
  }

  // --- Ships: one per ticket -------------------------------------------------
  // Strip MR refs first so "group/repo!45" never reads as a ticket.
  let rest = text
  for (const mr of mrs) rest = rest.split(mr).join(' ')
  if (pathInText) rest = rest.split(pathInText).join(' ')
  const keyTickets = uniq(rest.match(KEY_TICKET) ?? [])
  const issueTickets = uniq([...(rest.match(ISSUE_URL) ?? []), ...(rest.match(REPO_ISSUE) ?? []), ...(rest.match(BARE_ISSUE) ?? [])])
  const tickets = [...keyTickets, ...issueTickets].sort((a, b) => rest.indexOf(a) - rest.indexOf(b))

  // A ticket mentioned inside a longer instruction ("fix the null check from IN-12 in foo.ts")
  // reads as a quick task unless the message asks to ship it or is mostly ticket ids.
  const words = rest.replace(KEY_TICKET, '').replace(ISSUE_URL, '').replace(REPO_ISSUE, '').replace(BARE_ISSUE, '').trim().split(/\s+/).filter(Boolean)
  const mostlyTickets = words.length <= 4 + tickets.length
  const shipIntent = tickets.length > 0 && (SHIP_WORDS.test(rest) || mostlyTickets) && !(REVIEW_WORDS.test(rest) && !mrs.length && !SHIP_WORDS.test(rest))

  if (shipIntent) {
    const dryRun = !FOR_REAL.test(text)
    for (const ticket of tickets) items.push({ kind: 'ship', ticket, dryRun, repo: repoInText })
    notes.push(`${tickets.length} ticket${tickets.length > 1 ? 's' : ''} to ship${tickets.length > 1 ? ', each in its own run and worktree' : ''}.`)
    notes.push(dryRun ? 'Dry run: stops before touching the tracker or git host. Say "for real" to open draft MRs/PRs.' : 'For real: pushes branches and opens draft MRs/PRs (never merges).')
  }

  // --- Otherwise a quick task with the whole message ---------------------------
  if (!items.length) {
    items.push({ kind: 'task', task: text.trim(), repo: repoInText })
    notes.push(tickets.length ? 'Mentions a ticket but reads as an instruction: running it as one quick task. Switch it to Ship if you meant that.' : 'No ticket or merge request found: running it as one quick task.')
  }

  if (items.some((i) => i.kind === 'ship' && !i.repo)) {
    notes.push('Claude finds the tracker, repo and git host from each ticket, and says which it used.')
  } else if (items.some((i) => i.kind === 'task' && !i.repo)) {
    notes.push('Claude finds the repo from the task, and asks if it is unclear.')
  }
  return { items, notes }
}
