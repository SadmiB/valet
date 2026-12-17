// The inbox: every Claude session on this machine plus valet's own runs, in one list, sorted by
// whether it needs you. Fixed rules over session state, no model call.
//
// Sources:
//  - `claude agents --json --all`: the supported list of background and interactive sessions.
//  - ~/.claude/jobs/<id>/state.json: what a background session last reported (detail, links).
//    This file is Claude Code's own bookkeeping, not a documented interface, so it is read
//    best-effort: if it is missing or changes shape, the session still shows, with less detail.
//  - valet's runs.
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { continueRun, getRun, listRuns, startRun, stopRun } from './runs.ts'
import { REPO_ROOT } from './settings.ts'

const run = promisify(execFile)
const JOBS_DIR = path.join(homedir(), '.claude/jobs')
const DISMISSED_FILE = path.join(REPO_ROOT, 'data/inbox.json')

/** blocked: waiting on you. failed: ended badly. done: finished, result unread. idle: an open terminal session waiting for input. */
export type InboxState = 'blocked' | 'failed' | 'done' | 'idle' | 'working' | 'queued'

export interface InboxItem {
  /** Stable id: "claude:<sessionId>" or "valet:<runId>". */
  key: string
  source: 'background' | 'interactive' | 'valet'
  title: string
  state: InboxState
  /** What the session last said about itself. */
  detail: string
  /** What you first asked for, when known. */
  intent?: string
  cwd: string
  links: { label: string; href: string }[]
  updatedAt: string
  /** Changes when the session has something new to say; a dismissal is tied to it. */
  sig: string
  needsYou: boolean
  /** Command that opens the session in a terminal. */
  open?: string
  /** valet run id, to open the run page. */
  runId?: string
  /** What valet can do to this session from the card. */
  can: { reply: boolean; stop: boolean; forReal: boolean }
  /** Why reply is off, when it is. */
  replyNote?: string
}

// Lower sorts first.
const RANK: Record<InboxState, number> = { blocked: 0, failed: 1, done: 2, idle: 3, working: 4, queued: 5 }
const ATTENTION: InboxState[] = ['blocked', 'failed', 'done', 'idle']

// --- Dismissals: key -> the sig that was dismissed ---------------------------

function readDismissed(): Record<string, string> {
  try {
    return JSON.parse(readFileSync(DISMISSED_FILE, 'utf8'))
  } catch {
    return {}
  }
}

export function dismiss(entries: { key: string; sig: string }[]): void {
  const d = readDismissed()
  for (const e of entries) if (typeof e.key === 'string' && typeof e.sig === 'string') d[e.key] = e.sig
  mkdirSync(path.dirname(DISMISSED_FILE), { recursive: true })
  writeFileSync(DISMISSED_FILE, JSON.stringify(d, null, 2))
}

export function restore(key: string): void {
  const d = readDismissed()
  delete d[key]
  writeFileSync(DISMISSED_FILE, JSON.stringify(d, null, 2))
}

// --- Claude sessions ---------------------------------------------------------

interface AgentRow {
  id?: string
  pid?: number
  cwd?: string
  kind?: string
  name?: string
  sessionId?: string
  startedAt?: number
  status?: string
  state?: string
}

async function agentRows(): Promise<AgentRow[]> {
  try {
    const { stdout } = await run('claude', ['agents', '--json', '--all'], { timeout: 10_000, maxBuffer: 8 * 1024 * 1024 })
    const rows = JSON.parse(stdout)
    return Array.isArray(rows) ? rows : []
  } catch {
    return []
  }
}

function jobState(id: string | undefined): Record<string, any> {
  if (!id || !/^[\w-]+$/.test(id)) return {}
  const file = path.join(JOBS_DIR, id, 'state.json')
  if (!existsSync(file)) return {}
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return {}
  }
}

function toState(raw: string | undefined): InboxState {
  if (raw === 'working' || raw === 'running') return 'working'
  if (raw === 'done') return 'done'
  if (raw === 'failed' || raw === 'error') return 'failed'
  // "blocked" and anything unknown: better to show it than to hide it.
  return 'blocked'
}

const iso = (v: unknown): string => {
  const d = typeof v === 'number' || (typeof v === 'string' && /^\d+$/.test(v)) ? new Date(Number(v)) : new Date(String(v ?? ''))
  return Number.isNaN(d.getTime()) ? '' : d.toISOString()
}

const short = (s: unknown, n: number) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

// An interactive session only says idle or busy. To tell "idle again after new work" from
// "idle and already dismissed", remember when each one was last seen busy.
const lastBusy = new Map<string, string>()

function claudeItem(row: AgentRow): InboxItem | undefined {
  if (!row.sessionId) return undefined
  const key = `claude:${row.sessionId}`
  if (row.kind === 'interactive') {
    const busy = row.status === 'busy'
    if (busy) lastBusy.set(key, new Date().toISOString())
    const since = lastBusy.get(key) ?? iso(row.startedAt)
    return {
      key,
      source: 'interactive',
      title: row.name || path.basename(row.cwd ?? '') || 'Terminal session',
      state: busy ? 'working' : 'idle',
      detail: busy ? 'Working in a terminal.' : 'Open in a terminal, waiting for your input.',
      cwd: row.cwd ?? '',
      links: [],
      updatedAt: since,
      sig: busy ? 'busy' : `idle@${since}`,
      needsYou: false,
      open: `claude --resume ${row.sessionId}`,
      can: { reply: false, stop: false, forReal: false },
      replyNote: 'This session is open in a terminal: answer it there.',
    }
  }
  const job = jobState(row.id)
  // The live list wins over the job file, which can lag: a busy session is working, whatever it last wrote.
  const state = row.status === 'busy' ? 'working' : toState(job.state === 'blocked' ? 'blocked' : (row.state ?? job.state))
  const detail = short(job.detail, 400)
  const links = (Array.isArray(job.children) ? job.children : [])
    .filter((c: any) => typeof c?.href === 'string' && /^https:\/\//.test(c.href))
    .map((c: any) => ({ label: c.kind === 'pr' ? `MR !${c.id}` : String(c.id ?? 'link'), href: c.href as string }))
  return {
    key,
    source: 'background',
    title: job.name || row.name || row.id || 'Background session',
    state,
    detail,
    intent: job.intent ? short(job.intent, 200) : undefined,
    cwd: job.worktreePath ?? row.cwd ?? job.cwd ?? '',
    links,
    updatedAt: iso(job.lastTerminalAt ?? job.updatedAt ?? row.startedAt),
    sig: `${state}|${detail}`,
    needsYou: false,
    open: row.id ? `claude attach ${row.id}` : `claude --resume ${row.sessionId}`,
    ...backgroundCan(row, job, state),
  }
}

// Replying restarts the session with your message, so it is only offered when nothing is in flight.
function backgroundCan(row: AgentRow, job: Record<string, any>, state: InboxState): Pick<InboxItem, 'can' | 'replyNote'> {
  const inFlight = Number(job.inFlight?.tasks ?? 0) + Number(job.inFlight?.queued ?? 0)
  const replyNote = !row.id
    ? 'No background id for this session.'
    : state === 'working'
      ? 'It is working: reply when it stops.'
      : inFlight > 0
        ? 'It still has background work running: reply when that finishes.'
        : undefined
  return { can: { reply: !replyNote, stop: !!row.id && !!row.pid, forReal: false }, replyNote }
}

// --- valet runs --------------------------------------------------------------

function valetItems(): InboxItem[] {
  return listRuns()
    .filter((r) => r.status !== 'stopped')
    .map((r) => {
      const state: InboxState = r.status === 'running' ? 'working' : (r.status as InboxState)
      const live = state === 'working' || state === 'queued'
      return {
        key: `valet:${r.id}`,
        source: 'valet' as const,
        title: r.title,
        state,
        detail: short((r as { result?: string }).result, 400) || (state === 'queued' ? 'Waiting for a free slot.' : state === 'working' ? 'Running.' : ''),
        cwd: r.cwd,
        links: [],
        updatedAt: r.endedAt ?? r.startedAt,
        sig: `${state}|${r.endedAt ?? ''}`,
        needsYou: false,
        runId: r.id,
        can: {
          reply: !live && !!r.sessionId,
          stop: live,
          // A finished dry run can be repeated for real.
          forReal: state === 'done' && r.input.kind === 'ship' && r.input.dryRun === true,
        },
        replyNote: live ? 'It is working: reply when it stops.' : undefined,
      }
    })
}

// --- Actions -----------------------------------------------------------------

function invalidate() {
  cache = undefined
}

async function findItem(key: string): Promise<{ item: InboxItem; row?: AgentRow }> {
  const { items } = await listInbox()
  const item = items.find((i) => i.key === key)
  if (!item) throw new Error('That session is no longer listed.')
  const row = item.source === 'valet' ? undefined : (await agentRows()).find((r) => `claude:${r.sessionId}` === key)
  return { item, row }
}

/** The full last message of a session, for reading it without opening the session. */
export interface HistoryEntry {
  at: string
  state: string
  text: string
}

/**
 * What a background session has said, oldest first: the messages it wrote at the end of each
 * turn (from its timeline), so the detail pane reads like the conversation without opening it.
 */
export async function history(key: string, limit = 25): Promise<{ entries: HistoryEntry[] }> {
  const { row } = await findItem(key)
  if (!row?.id || !/^[\w-]+$/.test(row.id)) return { entries: [] }
  try {
    const entries: HistoryEntry[] = []
    for (const line of readFileSync(path.join(JOBS_DIR, row.id, 'timeline.jsonl'), 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const e = JSON.parse(line)
        // Status-only entries carry no text; consecutive repeats of the same text are one message.
        if (typeof e.text !== 'string' || !e.text.trim() || entries.at(-1)?.text === e.text) continue
        entries.push({ at: String(e.at ?? ''), state: String(e.state ?? ''), text: e.text })
      } catch {
        /* skip a bad line */
      }
    }
    return { entries: entries.slice(-limit) }
  } catch {
    return { entries: [] }
  }
}


export async function reply(key: string, message: string): Promise<void> {
  const text = message.trim()
  if (!text) throw new Error('Write a message.')
  const { item, row } = await findItem(key)
  if (!item.can.reply) throw new Error(item.replyNote ?? 'This session cannot take a reply from here.')
  if (item.runId) {
    continueRun(item.runId, text)
    return invalidate()
  }
  if (!row?.id || !row.sessionId) throw new Error('This session cannot take a reply from here.')
  const job = jobState(row.id)
  const cwd = [job.originCwd, job.cwd, row.cwd].find((d) => typeof d === 'string' && existsSync(d)) ?? homedir()
  // A background session that is still loaded would fork into a copy on resume. Stopping it
  // first (its conversation is kept) makes the resume continue the same session under the same id.
  if (row.pid) await untilExit(['stop', row.id], cwd, 30_000)
  // A leading dash would read as a flag.
  const prompt = text.startsWith('-') ? ` ${text}` : text
  // No flags on purpose: the session keeps its own saved model and permission mode, and any
  // flag here makes Claude start a copy instead of continuing it.
  const out = await untilExit(['--bg', '--resume', row.sessionId, prompt], cwd, 60_000)
  invalidate()
  if (/started a copy/i.test(out)) {
    throw new Error('Claude started a copy of the session instead of continuing it. The reply went to the copy: look for it in the inbox.')
  }
  if (!/backgrounded/i.test(out)) throw new Error(`Claude did not take the reply: ${short(out, 300) || 'no output'}`)
}

/**
 * Runs a claude command and resolves with its output when the process exits. Not when its
 * output pipes close: `claude --bg` can leave a daemon holding them open long after it returns.
 */
function untilExit(args: string[], cwd: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('claude', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (out += d))
    const timer = setTimeout(() => {
      child.kill('SIGTERM')
      reject(new Error(`claude ${args[0]} did not finish in ${timeoutMs / 1000}s.`))
    }, timeoutMs)
    child.on('error', (err) => (clearTimeout(timer), reject(err)))
    // Give the last output a moment to arrive, then stop listening so the pipes can't hold us.
    child.on('exit', () => {
      clearTimeout(timer)
      setTimeout(() => {
        child.stdout.destroy()
        child.stderr.destroy()
        resolve(out)
      }, 150)
    })
  })
}

export async function stop(key: string): Promise<void> {
  const { item, row } = await findItem(key)
  if (!item.can.stop) throw new Error('Nothing to stop.')
  if (item.runId) stopRun(item.runId)
  else if (row?.id) await untilExit(['stop', row.id], homedir(), 30_000)
  invalidate()
}

/** Repeat a finished dry run for real: same ticket and repo, opens the draft MR/PR. Returns the new run id. */
export async function forReal(key: string): Promise<string> {
  const { item } = await findItem(key)
  const old = item.runId ? getRun(item.runId) : undefined
  if (!old || !item.can.forReal) throw new Error('Only a finished dry run can be repeated for real.')
  const started = startRun({ ...old.input, dryRun: false })
  invalidate()
  return started.id
}

// --- The list ----------------------------------------------------------------

let cache: { at: number; items: InboxItem[] } | undefined

export async function listInbox(): Promise<{ items: InboxItem[]; needsYou: number }> {
  if (!cache || Date.now() - cache.at > 2500) {
    const valet = valetItems()
    // A valet run is also a Claude session: show it once, as the valet run.
    const valetSessions = new Set(listRuns().map((r) => r.sessionId).filter(Boolean))
    const claude = (await agentRows())
      .filter((r) => !valetSessions.has(r.sessionId))
      .map(claudeItem)
      .filter((x): x is InboxItem => !!x)
    cache = { at: Date.now(), items: [...claude, ...valet] }
  }
  const dismissed = readDismissed()
  const items = cache.items
    .map((i) => ({ ...i, needsYou: ATTENTION.includes(i.state) && dismissed[i.key] !== i.sig }))
    .sort((a, b) => Number(b.needsYou) - Number(a.needsYou) || RANK[a.state] - RANK[b.state] || b.updatedAt.localeCompare(a.updatedAt))
  return { items, needsYou: items.filter((i) => i.needsYou).length }
}
