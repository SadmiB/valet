// Auto review: when it is on, valet reviews each MR that newly asks for your review, by itself.
// It is off until you turn it on, leaves the MRs that were already waiting alone, reviews an MR
// once, stops at a daily limit, and is as read-only as any review started by hand.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { REPO_ROOT } from './settings.ts'
import { reviewsView, startReviews } from './reviewRuns.ts'
import { refresh } from './reviews.ts'

const FILE = path.join(REPO_ROOT, 'data/auto-review.json')
const CHECK_MS = Number(process.env.VALET_REVIEWS_REFRESH_MS ?? 3 * 60_000)
const MAX_PER_DAY = 50

interface Store {
  enabled: boolean
  perDay: number
  since: string | null
  /** MRs it must not pick up: waiting before it was turned on, or already handled. */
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

/** Ready for a first review by you, and not known yet. A draft counts as new once it is ready. */
const fresh = (s: Store) => reviewsView().items.filter((m) => m.status === 'pending' && !s.seen.includes(m.key))

export function autoStatus(): AutoStatus {
  const s = load()
  const count = today(s)
  const held = s.enabled && count >= s.perDay ? fresh(s).filter((m) => !m.valet).length : 0
  return { enabled: s.enabled, perDay: s.perDay, since: s.since, today: count, held, error: s.enabled ? error : null }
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
    save({ ...s, enabled: true, perDay: perDay ?? s.perDay, since: new Date().toISOString(), seen: now.items.filter((m) => m.status === 'pending').map((m) => m.key) })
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
    for (const m of fresh(s)) {
      // You (or a bulk start) already had valet look at it.
      const covered = !!m.valet
      if (!covered && today(s) >= s.perDay) continue
      // Remember it before starting, so a failure can never start the same review over and over.
      s.seen.push(m.key)
      if (!covered) s.started = [...s.started, { key: m.key, at: new Date().toISOString() }].slice(-200)
      save(s)
      if (covered) continue
      try {
        startReviews([m.key], 'review', { queue: true, auto: true })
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
