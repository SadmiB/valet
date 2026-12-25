// Auto review: when it is on, valet reviews each MR that newly asks for your review, by itself, and
// checks your threads again when the author pushed or replied. It is off until you turn it on,
// leaves what was already waiting alone, looks at the same news once, stops at a daily limit, and
// is as read-only as any review started by hand.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { REPO_ROOT } from './settings.ts'
import { type AutoRun, autoRuns, reviewsView, startReviews } from './reviewRuns.ts'
import { refresh } from './reviews.ts'

const FILE = path.join(REPO_ROOT, 'data/auto-review.json')
const CHECK_MS = Number(process.env.VALET_REVIEWS_REFRESH_MS ?? 3 * 60_000)
const MAX_PER_DAY = 50
// Authors push and reply several times in a row: wait until it is quiet, then check once.
const QUIET_MS = 10 * 60_000

interface Store {
  enabled: boolean
  perDay: number
  since: string | null
  /** What it must not pick up (see markOf): waiting before it was turned on, or already handled. */
  seen: string[]
  /** What it started, newest last. */
  started: { key: string; at: string }[]
}

export interface AutoStatus {
  enabled: boolean
  perDay: number
  since: string | null
  today: number
  /** New MRs held back by today's limit. */
  held: number
  error: string | null
  /** What it reviewed, newest first. */
  runs: AutoRun[]
}

let error: string | null = null

function load(): Store {
  const none: Store = { enabled: false, perDay: 10, since: null, seen: [], started: [] }
  try {
    return { ...none, ...JSON.parse(readFileSync(FILE, 'utf8')) }
  } catch {
    return none
  }
}

function save(s: Store) {
  mkdirSync(path.dirname(FILE), { recursive: true })
  writeFileSync(FILE, JSON.stringify(s, null, 2))
}

const day = (at: string | number) => new Date(at).toDateString()
const today = (s: Store) => s.started.filter((x) => day(x.at) === day(Date.now())).length

type Mr = ReturnType<typeof reviewsView>['items'][number]

/** When something last happened that you have not answered: a push or a reply in one of your threads. */
function newsAt(m: Mr, me: string | null): string {
  const replies = m.threads.filter((t) => t.mine && !t.resolved && t.lastAuthor !== me).map((t) => t.lastAt)
  return [...replies, ...(!m.myLastAt || m.lastPushAt > m.myLastAt ? [m.lastPushAt] : [])].sort().at(-1) ?? ''
}

/** A first review happens once per MR, a check of your threads once per push or reply. */
const markOf = (m: Mr, me: string | null) => (m.status === 'pending' ? m.key : `${m.key}@${newsAt(m, me)}`)

/** Whether valet's last look at this MR already covers it. */
function covered(m: Mr, me: string | null): boolean {
  if (!m.valet) return false
  if (m.status === 'pending' || m.valet.status === 'running' || m.valet.status === 'queued') return true
  return newsAt(m, me) <= m.valet.startedAt
}

/** Waiting for you and not handled yet: a first review, or a re-review. A draft counts once it is ready. */
function fresh(s: Store): Mr[] {
  const { items, me } = reviewsView()
  return items.filter((m) => (m.status === 'pending' || (m.status === 'rereview' && !m.draft && Date.now() - (Date.parse(newsAt(m, me)) || 0) > QUIET_MS)) && !s.seen.includes(markOf(m, me)))
}

export function autoStatus(): AutoStatus {
  const s = load()
  const count = today(s)
  const held = s.enabled && count >= s.perDay ? fresh(s).filter((m) => !covered(m, reviewsView().me)).length : 0
  return { enabled: s.enabled, perDay: s.perDay, since: s.since, today: count, held, error: s.enabled ? error : null, runs: autoRuns() }
}

export async function setAuto(change: { enabled?: boolean; perDay?: number }): Promise<void> {
  const { perDay } = change
  if (perDay !== undefined && !(Number.isInteger(perDay) && perDay >= 1 && perDay <= MAX_PER_DAY)) throw new Error(`The daily limit must be 1 to ${MAX_PER_DAY}.`)
  if (change.enabled && !load().enabled) {
    // Without a current list, everything already waiting would look new.
    await refresh()
    const now = reviewsView()
    if (now.error || !now.fetchedAt) throw new Error(`Not turned on, because the MR list could not be read. ${now.error ?? ''}`.trim())
    error = null
    const s = load()
    save({ ...s, enabled: true, perDay: perDay ?? s.perDay, since: new Date().toISOString(), seen: now.items.filter((m) => m.needsYou).map((m) => markOf(m, now.me)) })
    return
  }
  const s = load()
  save({ ...s, enabled: change.enabled ?? s.enabled, perDay: perDay ?? s.perDay })
}

let checking = false

async function check(): Promise<void> {
  if (checking || !load().enabled) return
  checking = true
  try {
    await refresh()
    if (reviewsView().error) return // the page shows it already; try again next time
    // Read again: it may have been turned off during the refresh.
    const s = load()
    if (!s.enabled) return
    const { me } = reviewsView()
    for (const m of fresh(s)) {
      // You (or a bulk start) already had valet look at it. A run in progress is looked at again later.
      const done = covered(m, me)
      if (done && m.status !== 'pending') continue
      if (!done && today(s) >= s.perDay) continue
      // Remember it before starting, so a failure can never start the same review over and over.
      s.seen = [...s.seen, markOf(m, me)].slice(-1000)
      if (!done) s.started = [...s.started, { key: m.key, at: new Date().toISOString() }].slice(-200)
      save(s)
      if (done) continue
      try {
        startReviews([m.key], m.status === 'pending' ? 'review' : 'auto', { queue: true, auto: true })
        error = null
      } catch (err) {
        error = `Could not review ${m.ref}: ${(err as Error).message}`
      }
    }
  } finally {
    checking = false
  }
}

setInterval(() => void check().catch((err) => (error = (err as Error).message)), CHECK_MS).unref()
