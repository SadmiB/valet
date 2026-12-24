// Domains: the initiative a session belongs to ("CrowdSec", "Security remediation"), which is
// not the git repo and can't be read from folders or links. Naming topics is a judgement call,
// so a small model suggests it, once per session, and you can move any session by hand.
// Manual choices always win and are never touched by the model.
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { REPO_ROOT } from './settings.ts'

const FILE = path.join(REPO_ROOT, 'data/domains.json')
const MODEL = process.env.VALET_DOMAIN_MODEL ?? 'haiku'
// After a failed or empty call, wait before trying again, so a broken setup doesn't loop.
const RETRY_MS = 5 * 60_000

interface Store {
  /** Set by the model. */
  auto: Record<string, string>
  /** Set by you; wins over auto. */
  manual: Record<string, string>
  /** Name of the domain review work lands in; changes when you rename that domain. */
  reviews?: string
}

export interface DomainInput {
  key: string
  title: string
  intent?: string
  detail: string
  project?: string
  links: { href: string }[]
}

function load(): Store {
  try {
    const s = JSON.parse(readFileSync(FILE, 'utf8'))
    return { auto: s.auto ?? {}, manual: s.manual ?? {}, reviews: s.reviews }
  } catch {
    return { auto: {}, manual: {} }
  }
}

function save(s: Store) {
  mkdirSync(path.dirname(FILE), { recursive: true })
  writeFileSync(FILE, JSON.stringify(s, null, 2))
}

const reviewsName = (s: Store) => s.reviews ?? 'Reviews'

/** Review work has a fixed domain (no model involved); you can still move a session by hand. */
export function domainOf(key: string, isReview = false): { domain?: string; source?: 'manual' | 'auto' | 'rule' } {
  const s = load()
  if (s.manual[key]) return { domain: s.manual[key], source: 'manual' }
  if (isReview) return { domain: reviewsName(s), source: 'rule' }
  if (s.auto[key]) return { domain: s.auto[key], source: 'auto' }
  return {}
}

export function allDomains(): string[] {
  const s = load()
  return [...new Set([reviewsName(s), ...Object.values(s.manual), ...Object.values(s.auto)])].sort((a, b) => a.localeCompare(b))
}

export function setDomain(key: string, domain: string) {
  const name = domain.trim().replace(/\s+/g, ' ').slice(0, 60)
  if (!name) throw new Error('Name the domain.')
  const s = load()
  s.manual[key] = name
  save(s)
}

/** Renames a domain everywhere, keeping how each session got it. */
export function renameDomain(from: string, to: string) {
  const name = to.trim().replace(/\s+/g, ' ').slice(0, 60)
  if (!name) throw new Error('Name the domain.')
  const s = load()
  for (const map of [s.auto, s.manual]) for (const k of Object.keys(map)) if (map[k] === from) map[k] = name
  if (reviewsName(s) === from) s.reviews = name
  save(s)
}

/** Forgets the model's choices so the next pass sorts everything again. Your moves stay. */
export function resetAuto() {
  const s = load()
  s.auto = {}
  save(s)
  lastFail = 0
}

// --- Suggesting domains --------------------------------------------------------

const SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    assignments: {
      type: 'array',
      items: { type: 'object', properties: { id: { type: 'string' }, domain: { type: 'string' } }, required: ['id', 'domain'] },
    },
  },
  required: ['assignments'],
})

const TICKET = /\b[A-Z][A-Z0-9]{1,9}-\d+\b/g
const clip = (s: string | undefined, n: number) => (s ?? '').replace(/\s+/g, ' ').trim().slice(0, n)

function prompt(items: DomainInput[], existing: { name: string; examples: string[] }[]): string {
  const sessions = items.map((i, n) => ({
    id: String(n),
    title: clip(i.title, 120),
    asked: clip(i.intent, 240),
    status: clip(i.detail, 240),
    tickets: [...new Set(`${i.title} ${i.intent ?? ''} ${i.detail}`.match(TICKET) ?? [])],
    repos: [...new Set([i.project, ...i.links.map((l) => l.href.match(/\/([^/]+)\/-\/merge_requests\//)?.[1])].filter(Boolean))],
  }))
  return [
    'Sort these Claude Code work sessions into domains.',
    '',
    'A domain is the initiative or topic the work belongs to, named the way a team would name a project or epic, for example "CrowdSec", "Security remediation", "Auth0 MFA" or "Datadog monitoring".',
    '- Not a generic area like "Security", "Infrastructure" or "DevOps": two different initiatives in the same area are two domains.',
    '- Not a git repo name: one initiative often spans several repos, and one repo hosts many initiatives.',
    '- Sessions about the same initiative share one domain even when worded differently (e.g. "crowdSec" and "envoy gateway ip ban" for the CrowdSec rollout).',
    '- Reuse an existing domain whenever it fits; only create a new one for a clearly different initiative.',
    '- Names: 1 to 3 words, sentence case, product and tool names spelled as usual.',
    '- Throwaway tests and smoke runs go in "Testing"; anything with too little to go on goes in "Other".',
    '',
    `Existing domains with example sessions: ${existing.length ? JSON.stringify(existing) : 'none yet'}`,
    '',
    `Sessions: ${JSON.stringify(sessions)}`,
    '',
    'Return one assignment per session id.',
  ].join('\n')
}

function runClaude(text: string): Promise<{ assignments: { id: string; domain: string }[] }> {
  return new Promise((resolve, reject) => {
    // No tools: this is a pure naming call. Runs from home so no project settings apply.
    const child = spawn('claude', ['-p', text, '--model', MODEL, '--tools', '', '--output-format', 'json', '--json-schema', SCHEMA], {
      cwd: homedir(),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    const timer = setTimeout(() => child.kill('SIGTERM'), 120_000)
    child.on('error', (e) => (clearTimeout(timer), reject(e)))
    child.on('exit', (code) => {
      clearTimeout(timer)
      try {
        const res = JSON.parse(out)
        if (res.is_error) throw new Error(String(res.result ?? 'error'))
        const data = typeof res.structured_output === 'object' && res.structured_output ? res.structured_output : JSON.parse(res.result)
        resolve(data)
      } catch (e) {
        reject(new Error(`Domain sorting failed (exit ${code}): ${clip(err || (e as Error).message, 200)}`))
      }
    })
  })
}

let inflight: Promise<void> | null = null
let lastFail = 0
export let lastError: string | null = null

/** Sorts sessions that have no domain yet, in the background. One call at a time. */
export function sortPending(items: DomainInput[], onDone: () => void): void {
  if (inflight || Date.now() - lastFail < RETRY_MS) return
  const s = load()
  const pending = items.filter((i) => !s.manual[i.key] && !s.auto[i.key])
  if (!pending.length) return
  const byDomain = new Map<string, string[]>()
  for (const i of items) {
    const d = s.manual[i.key] ?? s.auto[i.key]
    if (d) byDomain.set(d, [...(byDomain.get(d) ?? []), clip(i.title, 60)])
  }
  const existing = [...byDomain.entries()].map(([name, titles]) => ({ name, examples: titles.slice(0, 3) }))
  // Bounded batch so one call stays small; the rest go in the next pass.
  const batch = pending.slice(0, 40)
  inflight = runClaude(prompt(batch, existing))
    .then((res) => {
      const fresh = load()
      let assigned = 0
      for (const a of res.assignments ?? []) {
        const item = batch[Number(a.id)]
        const name = clip(a.domain, 60)
        if (item && name && !fresh.manual[item.key]) {
          fresh.auto[item.key] = name
          assigned++
        }
      }
      save(fresh)
      lastError = null
      if (!assigned) lastFail = Date.now()
    })
    .catch((e) => {
      lastFail = Date.now()
      lastError = (e as Error).message
    })
    .finally(() => {
      inflight = null
      onDone()
    })
}

export const sorting = () => !!inflight
