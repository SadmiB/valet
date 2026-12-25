// The findings of a finished review session, and posting the ones you pick as comments on the MR.
//
// review-mr saves its findings as data next to the session's transcript; the thread and approval
// checks write them as COMMENT lines. Comments are placed on the exact MR version that was
// reviewed, worked out from GitLab's own diff, so a later push cannot move them to a wrong line.
import { execFile, spawn } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { mrRef, VERDICTS, type RunInput, type Verdict } from './prompts.ts'
import { listRuns } from './runs.ts'
import { REPO_ROOT } from './settings.ts'
import { conversation, findFile } from './transcript.ts'

const run = promisify(execFile)
const POSTED_FILE = path.join(REPO_ROOT, 'data/posted-findings.json')

export interface Finding {
  /** Unique across reviews: run id, MR and the finding's own id. */
  id: string
  label: string
  file: string | null
  line: number | null
  side: 'new' | 'old'
  severity: string
  title: string
  comment: string
  verified: boolean
  /** Where a post would land: on the line, or as a general comment when the line is not in the diff. */
  place: 'line' | 'general'
  /** `similar`: not posted from valet, but you have a comment on GitLab at the same place. */
  posted?: { url: string; at: string; similar?: boolean }
}

/** What a review session has on GitLab: how many of its findings are posted. */
export interface PostStatus {
  posted: number
  total: number
}

export interface Review {
  /** When it had its result (ms): its place in the conversation. */
  end: number
  mr: string
  url: string
  verdict?: Verdict
  headline?: string
  sha: string | null
  findings: Finding[]
  notes: string[]
  /** The MR moved on since this review. */
  outdated: boolean
  /** GitLab dropped the diff of the reviewed version (it does after a merge), so no line can be placed. */
  diffGone: boolean
  /** Set when GitLab could not be read: nothing can be posted then. */
  error?: string
}

interface Raw {
  /** When the review started (ms): older comments cannot come from it. */
  at: number
  /** When it had its result (ms): its place in the conversation. */
  end: number
  mr: string
  url: string
  sha: string | null
  verdict?: Verdict
  headline?: string
  findings: Omit<Finding, 'place' | 'posted'>[]
  notes: string[]
}

// --- Reading findings ------------------------------------------------------------------

const readJson = (f: string): any => {
  try {
    return JSON.parse(readFileSync(f, 'utf8'))
  } catch {
    return undefined
  }
}
const asObject = (v: unknown): any => {
  if (typeof v !== 'string') return v
  try {
    return JSON.parse(v)
  } catch {
    return undefined
  }
}

/** The commit a review-mr run looked at, from what its scope step reported. */
function reviewedSha(session: string, runId: string): string | null {
  try {
    for (const line of readFileSync(path.join(session, 'subagents/workflows', runId, 'journal.jsonl'), 'utf8').split('\n')) {
      if (!line.includes('headSha')) continue
      const res = asObject(asObject(line)?.result)
      if (res?.headSha) return String(res.headSha)
    }
  } catch {
    /* an old run without a journal */
  }
  return null
}

function fromWorkflows(session: string): Raw[] {
  let files: string[]
  try {
    files = readdirSync(path.join(session, 'workflows')).filter((f) => f.endsWith('.json'))
  } catch {
    return []
  }
  const out: Raw[] = []
  for (const f of files) {
    const saved = readJson(path.join(session, 'workflows', f))
    const r = asObject(saved?.result)
    if (!r?.mr || !Array.isArray(r.findings) || !/!\d+$/.test(mrRef(String(r.mr)))) continue
    const runId = f.replace(/\.json$/, '')
    out.push({
      at: Number(saved.startTime) || 0,
      end: (Number(saved.startTime) || 0) + (Number(saved.durationMs) || 0),
      mr: mrRef(String(r.mr)),
      url: String(r.mr),
      sha: reviewedSha(session, runId),
      verdict: VERDICTS.includes(r.verdict) ? r.verdict : undefined,
      headline: r.headline,
      notes: (r.mrWideNotes ?? []).map(String),
      findings: r.findings.map((x: any, n: number) => ({
        id: `${runId}:${x.id ?? n + 1}`,
        label: String(x.id ?? `F${n + 1}`),
        file: x.file || null,
        line: Number.isInteger(x.line) && x.line > 0 ? x.line : null,
        side: x.side === 'old' ? 'old' : 'new',
        severity: String(x.severity ?? 'minor'),
        title: String(x.title ?? ''),
        comment: String(x.comment ?? [x.failureScenario, x.suggestedFix].filter(Boolean).join('\n\n')),
        verified: x.verified === true,
      })),
    })
  }
  return out.sort((a, b) => b.at - a.at)
}

// "COMMENT group/repo!12 src/a.ts:34 major: text", as asked for in reviewRuns.ts.
const COMMENT = /^[\s>*`-]*COMMENT[*`]*\s+(\S+?!\d+)\s+`?([^\s`]+?)(?::(\d+))?`?\s+(blocker|major|minor|nit)\s*:\s*(.+)$/gim

function fromChecks(sessionId: string, input: RunInput | undefined, since: number): Raw[] {
  if (!input?.mrs?.length || input.kind !== 'check') return []
  // The last answer that has any: asking the session to look again replaces the list.
  const said = conversation(sessionId, 1000).turns.filter((t) => t.role === 'claude')
  const answer = said.reverse().find((t) => new RegExp(COMMENT.source, 'im').test(t.text))
  const text = answer?.text ?? ''
  const all = [...text.matchAll(COMMENT)]
  return input.mrs
    .map(({ ref, sha }): Raw => ({
      at: since,
      end: Date.parse(answer?.at ?? '') || since,
      mr: ref,
      url: `https://gitlab.com/${ref.replace('!', '/-/merge_requests/')}`,
      sha,
      notes: [],
      findings: all
        .filter((m) => m[1] === ref)
        .map((m, n) => ({
          id: `${sessionId}:${ref}:${m[2]}:${m[3] ?? ''}:${n + 1}`,
          label: `F${n + 1}`,
          file: m[2] === '-' ? null : m[2],
          line: m[3] ? Number(m[3]) : null,
          side: 'new' as const,
          severity: m[4].toLowerCase(),
          title: '',
          comment: m[5].trim(),
          verified: false,
        })),
    }))
    .filter((r) => r.findings.length)
}

function rawReviews(sessionId: string): Raw[] {
  const file = findFile(sessionId)
  if (!file) return []
  const started = listRuns().find((r) => r.background?.sessionId === sessionId || r.sessionId === sessionId)
  return [...fromWorkflows(file.replace(/\.jsonl$/, '')), ...fromChecks(sessionId, started?.input, Date.parse(started?.startedAt ?? '') || 0)]
}

// --- Where a comment goes ----------------------------------------------------------------

interface Version {
  base: string
  start: string
  head: string
  newest: boolean
  diffs: { old_path: string; new_path: string; diff: string }[]
}

async function glab(args: string[], body?: unknown): Promise<any> {
  try {
    if (body === undefined) return JSON.parse((await run('glab', ['api', ...args], { timeout: 45_000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024 })).stdout)
    return await new Promise((resolve, reject) => {
      const child = spawn('glab', ['api', ...args, '-H', 'Content-Type: application/json', '--input', '-'], { stdio: ['pipe', 'pipe', 'pipe'], timeout: 45_000, killSignal: 'SIGKILL' })
      let out = ''
      let err = ''
      child.stdout.on('data', (d) => (out += d))
      child.stderr.on('data', (d) => (err += d))
      child.on('error', reject)
      child.on('close', (code) => {
        if (code !== 0) return reject(Object.assign(new Error(err), { stdout: out, stderr: err }))
        try {
          resolve(JSON.parse(out))
        } catch {
          reject(new Error('GitLab sent an answer valet could not read. Check the MR before trying again.'))
        }
      })
      child.stdin.end(JSON.stringify(body))
    })
  } catch (err) {
    const e = err as Error & { stderr?: string; stdout?: string }
    throw new Error(`GitLab: ${(`${e.stdout ?? ''} ${e.stderr ?? ''}`.trim() || e.message).replace(/\s+/g, ' ').slice(0, 300)}`)
  }
}

const apiPath = (ref: string) => {
  const [project, iid] = ref.split('!')
  return `projects/${encodeURIComponent(project)}/merge_requests/${iid}`
}

// A version never changes, but which one is the newest does.
const versions = new Map<string, { at: number; v: Promise<Version> }>()

function versionOf(ref: string, sha: string | null): Promise<Version> {
  const key = `${ref}@${sha}`
  const hit = versions.get(key)
  if (hit && Date.now() - hit.at < 60_000) return hit.v
  const v = (async () => {
    const list: any[] = await glab([`${apiPath(ref)}/versions?per_page=100`])
    if (!list.length) throw new Error('GitLab: this MR has no diff.')
    const pick = sha ? list.find((x) => x.head_commit_sha === sha) : list[0]
    if (!pick) throw new Error(`GitLab no longer has the reviewed commit ${sha!.slice(0, 8)}, so its lines cannot be placed. Run a new review.`)
    const full = await glab([`${apiPath(ref)}/versions/${pick.id}`])
    return { base: pick.base_commit_sha, start: pick.start_commit_sha, head: pick.head_commit_sha, newest: pick.id === list[0].id, diffs: full.diffs ?? [] }
  })()
  versions.set(key, { at: Date.now(), v })
  v.catch(() => versions.delete(key))
  return v
}

/**
 * Old and new line numbers for a line, as GitLab wants them: only the new one for an added line,
 * only the old one for a removed line, both for an unchanged line (also between the hunks).
 */
export function lineNumbers(diff: string, line: number, side: 'new' | 'old'): { old_line?: number; new_line?: number } {
  let o = 1
  let n = 1
  // New minus old for unchanged lines at this point of the file.
  let shift = 0
  for (const row of diff.split('\n')) {
    const h = row.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/)
    if (h) {
      // A hunk with no lines on one side names the line before it.
      const nextO = Number(h[1]) + (h[2] === '0' ? 1 : 0)
      const nextN = Number(h[3]) + (h[4] === '0' ? 1 : 0)
      if (side === 'new' ? line < nextN : line < nextO) break
      o = nextO
      n = nextN
      continue
    }
    if (row.startsWith('+')) {
      if (side === 'new' && n === line) return { new_line: n }
      n++
    } else if (row.startsWith('-')) {
      if (side === 'old' && o === line) return { old_line: o }
      o++
    } else if (row.startsWith(' ')) {
      if (side === 'new' ? n === line : o === line) return { old_line: o, new_line: n }
      o++
      n++
    }
    shift = n - o
  }
  return side === 'new' ? { old_line: line - shift, new_line: line } : { old_line: line, new_line: line + shift }
}

function positionOf(f: Pick<Finding, 'file' | 'line' | 'side'>, v: Version): Record<string, unknown> | null {
  if (!f.file || !f.line) return null
  const d = v.diffs.find((x) => x.new_path === f.file) ?? v.diffs.find((x) => x.old_path === f.file)
  // Without the diff text (too large) the line cannot be placed for sure.
  if (!d?.diff) return null
  return { position_type: 'text', base_sha: v.base, start_sha: v.start, head_sha: v.head, old_path: d.old_path, new_path: d.new_path, ...lineNumbers(d.diff, f.line, f.side) }
}

// --- The list and posting -----------------------------------------------------------------

type Posted = Record<string, { url: string; at: string }>
const readPosted = (): Posted => readJson(POSTED_FILE) ?? {}

function markPosted(id: string, url: string) {
  mkdirSync(path.dirname(POSTED_FILE), { recursive: true })
  writeFileSync(POSTED_FILE, JSON.stringify({ ...readPosted(), [id]: { url, at: new Date().toISOString() } }, null, 2))
}

const sessionOf = (key: string) => {
  if (key.startsWith('claude:')) return key.slice('claude:'.length)
  return listRuns().find((r) => `valet:${r.id}` === key)?.sessionId ?? ''
}

// --- What is on GitLab already ---------------------------------------------------------------

interface Note {
  id: number
  body: string
  created_at: string
  system: boolean
  author: { username: string }
  position?: { new_path?: string; old_path?: string; new_line?: number | null; old_line?: number | null }
}

let me: Promise<string> | undefined
function myName(): Promise<string> {
  me ??= glab(['user']).then((u) => String(u.username))
  me.catch(() => (me = undefined))
  return me
}

/** Your own comments on an MR, newest 100 comments of the MR looked at. */
async function myNotes(ref: string): Promise<Note[]> {
  const [name, notes] = await Promise.all([myName(), glab([`${apiPath(ref)}/notes?per_page=100&order_by=created_at&sort=desc`])])
  return (notes as Note[]).filter((n) => !n.system && n.author?.username === name)
}

const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')

/**
 * Which findings are on GitLab: posted from valet, or found among your comments made since the
 * review. A comment posted elsewhere may be reworded, so one at the same place (same file, within
 * 3 lines) counts too, marked as similar. Each comment stands for one finding only.
 */
export function postedOf(r: Pick<Raw, 'at' | 'url' | 'findings'>, local: Posted, notes: Note[]): Record<string, NonNullable<Finding['posted']>> {
  const out: Record<string, NonNullable<Finding['posted']>> = {}
  const base = r.url.replace(/[#?].*$/, '')
  for (const f of r.findings) if (local[f.id]) out[f.id] = local[f.id]
  const known = new Set(Object.values(local).map((p) => p.url))
  let free = notes.filter((n) => Date.parse(n.created_at) >= r.at && !known.has(`${base}#note_${n.id}`))
  const take = (f: Raw['findings'][number], n: Note | undefined, similar?: boolean) => {
    if (!n) return
    out[f.id] = { url: `${base}#note_${n.id}`, at: n.created_at, ...(similar && { similar }) }
    free = free.filter((x) => x !== n)
  }
  const left = () => r.findings.filter((f) => !out[f.id])
  for (const f of left()) {
    const start = plain(f.comment).slice(0, 80)
    if (start.length >= 20) take(f, free.find((n) => plain(n.body).includes(start)))
  }
  // Exact lines first, so a near miss cannot take the comment of the finding that is right there.
  for (const reach of [0, 1, 2, 3]) {
    for (const f of left()) {
      if (!f.file || !f.line) continue
      take(f, free.find((n) => {
        const p = n.position
        const line = f.side === 'old' ? p?.old_line : p?.new_line
        return (p?.new_path === f.file || p?.old_path === f.file) && line != null && Math.abs(line - f.line!) === reach
      }), true)
    }
  }
  for (const f of left()) if (f.file && !f.line) take(f, free.find((n) => n.position?.new_path === f.file), true)
  return out
}

// The inbox asks on every refresh, so it gets the last known answer at once and GitLab is read
// in the background: when the session changed, or every 3 minutes.
const STATUS_MS = 180_000
const statuses = new Map<string, { at: number; sig: string; busy: boolean; value?: PostStatus }>()

export function postStatus(key: string, sig: string): PostStatus | undefined {
  const s = statuses.get(key) ?? { at: 0, sig: '', busy: false }
  statuses.set(key, s)
  if (!s.busy && (s.sig !== sig || Date.now() - s.at > STATUS_MS)) {
    s.busy = true
    refreshStatus(key)
      .then((v) => (s.value = v))
      // GitLab not reachable: keep what was known.
      .catch(() => {})
      .finally(() => Object.assign(s, { at: Date.now(), sig, busy: false }))
  }
  return s.value
}

async function refreshStatus(key: string): Promise<PostStatus | undefined> {
  const raws = rawReviews(sessionOf(key))
  if (!raws.length) return undefined
  const local = readPosted()
  let posted = 0
  for (const r of raws) if (r.findings.length) posted += Object.keys(postedOf(r, local, await myNotes(r.mr))).length
  return { posted, total: raws.reduce((n, r) => n + r.findings.length, 0) }
}

function remember(key: string, reviews: Review[]) {
  const s = statuses.get(key)
  if (!s || !reviews.length || reviews.some((r) => r.error)) return
  const all = reviews.flatMap((r) => r.findings)
  s.value = { posted: all.filter((f) => f.posted).length, total: all.length }
}

export async function reviewsOf(key: string): Promise<Review[]> {
  const posted = readPosted()
  const reviews = await Promise.all(
    rawReviews(sessionOf(key)).map(async (r): Promise<Review> => {
      let v: Version | undefined
      let error: string | undefined
      let done = postedOf(r, posted, [])
      if (r.findings.length) {
        try {
          const [version, notes] = await Promise.all([versionOf(r.mr, r.sha), myNotes(r.mr)])
          v = version
          done = postedOf(r, posted, notes)
        } catch (err) {
          error = (err as Error).message
        }
      }
      return {
        ...r,
        outdated: !!v && !v.newest,
        diffGone: !!v && !v.diffs.length,
        error,
        findings: r.findings.map((f) => ({ ...f, place: v && positionOf(f, v) ? 'line' : 'general', posted: done[f.id] })),
      }
    }),
  )
  remember(key, reviews)
  return reviews
}

const posting = new Set<string>()

/** Posts the picked findings as comment threads, in your name. Each can be posted once. */
export async function postFindings(key: string, picks: { id: string; comment: string }[]): Promise<{ posted: number; errors: Record<string, string> }> {
  const reviews = rawReviews(sessionOf(key))
  const errors: Record<string, string> = {}
  let count = 0
  for (const { id, comment } of picks) {
    const review = reviews.find((r) => r.findings.some((f) => f.id === id))
    const f = review?.findings.find((x) => x.id === id)
    if (!review || !f) errors[id] = 'This finding is no longer in the review.'
    else if (!comment.trim()) errors[id] = 'The comment is empty.'
    else if (readPosted()[id] || posting.has(id)) errors[id] = 'Already posted.'
    if (!review || !f || errors[id]) continue
    posting.add(id)
    try {
      const position = positionOf(f, await versionOf(review.mr, review.sha))
      // A general comment has to say itself what it is about.
      const where = f.file ? `\`${f.file}${f.line ? `:${f.line}` : ''}\`\n\n` : ''
      const d = await glab(['-X', 'POST', `${apiPath(review.mr)}/discussions`], position ? { body: comment.trim(), position } : { body: `${where}${comment.trim()}` })
      const note = d.notes?.[0]
      markPosted(id, `${review.url.replace(/[#?].*$/, '')}#note_${note?.id ?? ''}`)
      count++
      if (position && !note?.position) errors[id] = 'Posted, but GitLab did not attach it to the line.'
    } catch (err) {
      errors[id] = (err as Error).message
    } finally {
      posting.delete(id)
    }
  }
  return { posted: count, errors }
}
