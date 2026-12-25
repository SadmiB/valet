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
import { type Ask, askLine, askOf } from './asks.ts'
import { approvalsOf, forgetApprovals, type MrState } from './approvals.ts'
import { answerId, type Choices, choicesOf } from './choices.ts'
import { canDeliver, deliver, NotSent } from './deliver.ts'
import { draftMrPrompt, feedbackPrompt, type RunInput, selfReviewPrompt } from './prompts.ts'
import { type PostStatus, postStatus } from './findings.ts'
import { isReviewRun, reviewedMrs, type ReviewedMr } from './reviewRuns.ts'
import { continueRun, getRun, listRuns, stopRun, syncBackground } from './runs.ts'
import { REPO_ROOT } from './settings.ts'
import { allDomains, domainOf, lastError, sorting, sortPending } from './domains.ts'
import { conversation } from './transcript.ts'
import { lastResult, type WorkflowRun, workflowRuns } from './workflows.ts'
import { plain, setTitle, textOf, titleError, writePending } from './titles.ts'
import { untilExit } from './cli.ts'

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
  /** Its MRs on GitLab, the ones it opened and the ones it reviewed, as far as known. */
  mrStates?: (MrState & { url: string; ref: string })[]
  updatedAt: string
  /** Changes when the session has something new to say; a dismissal is tied to it. */
  sig: string
  needsYou: boolean
  /** Command that opens the session in a terminal. */
  open?: string
  /** valet run id, to open the run page. */
  runId?: string
  /** Repo the session is about, when it can be told: from its folder, else from the MRs it made. */
  project?: string
  /** Initiative the session belongs to: suggested by a model, or set by you. */
  domain?: string
  domainSource?: 'manual' | 'auto' | 'rule'
  /** Claude's own name for the session; `title` is the written or your title (see titles.ts). */
  rawTitle?: string
  titleSource?: 'manual' | 'auto' | 'raw'
  /** One plain line for the list: the written status, else the session's own, without markdown. */
  summary?: string
  /** For a finished review: how many of its findings are posted on GitLab. */
  review?: PostStatus
  /** For a review session: the MRs it looked at, so you can approve them from here. */
  mrs?: ReviewedMr[]
  /** The valet run that started this background session, if any. */
  fromRun?: string
  /** Its Claude process is still loaded: "Done with it" closes it. */
  loaded?: boolean
  /** Background tasks (a server, a monitor). Commands can outlive the session when it is closed. */
  tasks?: number
  /** Stopped before it finished. */
  stopped?: boolean
  /** What Claude is asking you right now. */
  ask?: Ask
  /** What valet can do to this session from the card. */
  can: { reply: boolean; stop: boolean }
  /** The branch a finished dry run left, while there is no MR for it yet. */
  draftBranch?: string
  /** Why reply is off, when it is. */
  replyNote?: string
}

// Lower sorts first.
const RANK: Record<InboxState, number> = { working: 0, queued: 1, blocked: 2, failed: 3, done: 4, idle: 5 }
const LIVE = new Set<InboxState>(['working', 'queued'])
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
  /** With status "waiting": "input needed" or "permission prompt". */
  waitingFor?: string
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
    const ask = askOf(row, {})
    if (busy) lastBusy.set(key, new Date().toISOString())
    const since = lastBusy.get(key) ?? iso(row.startedAt)
    return {
      key,
      source: 'interactive',
      title: row.name || path.basename(row.cwd ?? '') || 'Terminal session',
      state: ask ? 'blocked' : busy ? 'working' : 'idle',
      ask,
      detail: ask ? askLine(ask) : busy ? 'Working in a terminal.' : 'Open in a terminal, waiting for your input.',
      cwd: row.cwd ?? '',
      links: [],
      updatedAt: since,
      sig: ask ? `ask|${ask.kind}|${ask.text}` : busy ? 'busy' : `idle@${since}`,
      needsYou: false,
      open: `claude --resume ${row.sessionId}`,
      can: { reply: false, stop: false },
      replyNote: 'This session is open in a terminal: answer it there.',
    }
  }
  const job = jobState(row.id)
  // The live list says "busy" both while Claude works and while a finished turn left background
  // tasks running (a server, a monitor). The job file tells them apart: done with tasks in flight
  // is finished. Otherwise busy wins, since the job file can lag when new work starts.
  const tasks = Number(job.inFlight?.tasks ?? 0)
  const finishedWithTasks = row.status === 'busy' && job.state === 'done' && tasks > 0
  const state = row.status === 'busy' && !finishedWithTasks ? 'working' : toState(job.state === 'blocked' ? 'blocked' : finishedWithTasks ? 'done' : (row.state ?? job.state))
  const ask = state === 'blocked' ? askOf(row, job) : undefined
  const detail = short(job.detail, 400) + (finishedWithTasks ? ` (${tasks} background task${tasks > 1 ? 's' : ''} still running)` : '')
  const links = (Array.isArray(job.children) ? job.children : [])
    .filter((c: any) => typeof c?.href === 'string' && /^https:\/\//.test(c.href))
    .map((c: any) => ({ label: c.kind === 'pr' ? `MR !${c.id}` : String(c.id ?? 'link'), href: c.href as string }))
  return {
    key,
    source: 'background',
    title: job.name || row.name || row.id || 'Background session',
    state,
    ask,
    detail,
    intent: job.intent ? short(job.intent, 800) : undefined,
    cwd: job.worktreePath ?? row.cwd ?? job.cwd ?? '',
    links,
    updatedAt: iso(job.lastTerminalAt ?? job.updatedAt ?? row.startedAt),
    // A new question is news, also when the session's status text stayed the same.
    sig: `${state}|${detail}${row.status === 'waiting' && ask ? `|${ask.kind}|${ask.text}` : ''}`,
    needsYou: false,
    loaded: !!row.id && !!row.pid,
    tasks: (row.pid && tasks) || undefined,
    stopped: (row.state ?? job.state) === 'stopped' || undefined,
    open: row.id ? `claude attach ${row.id}` : `claude --resume ${row.sessionId}`,
    ...backgroundCan(row, job, state),
  }
}

// A loaded session takes a message as it is, also while it works. Without tmux, replying restarts
// the session with your message, so it is only offered when nothing is in flight.
function backgroundCan(row: AgentRow, job: Record<string, any>, state: InboxState): Pick<InboxItem, 'can' | 'replyNote'> {
  if (canDeliver && row.id && row.pid && row.status !== 'waiting') return { can: { reply: true, stop: true } }
  const inFlight = Number(job.inFlight?.tasks ?? 0) + Number(job.inFlight?.queued ?? 0)
  const replyNote = !row.id
    ? 'No background id for this session.'
    : state === 'working'
      ? 'It is working: reply when it stops.'
      : inFlight > 0
        ? `It finished, but still runs ${inFlight} background task${inFlight > 1 ? 's' : ''} (${(job.inFlight?.kinds ?? []).join(', ') || 'e.g. a server or a monitor'}). Replying restarts the session, which would stop them, so reply is off until they end.`
        : undefined
  return { can: { reply: !replyNote, stop: !!row.id && !!row.pid }, replyNote }
}

// --- valet runs --------------------------------------------------------------

function valetItems(): InboxItem[] {
  return listRuns()
    // Background runs show as their Claude session instead.
    .filter((r) => r.status !== 'stopped' && !r.background)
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
        },
        draftBranch: state === 'done' ? dryRunOf(r, r.sessionId)?.branch : undefined,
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
export async function history(key: string, limit = 25): Promise<{ entries: HistoryEntry[]; conversation?: ReturnType<typeof conversation>; workflows?: WorkflowRun[]; choices?: Choices }> {
  const { item, row } = await findItem(key)
  // The whole conversation (your messages, Claude's answers and tool calls) from the transcript.
  const convo = row?.sessionId ? conversation(row.sessionId, 100) : undefined
  // What was still waiting when a session closed is not waiting any more.
  if (convo && !row?.pid) convo.queued = []
  // Live progress of the workflows it runs (review-mr, ship-ticket), phase by phase.
  const workflows = row?.sessionId ? workflowRuns(row.sessionId) : undefined
  const choices = row?.sessionId && item.can.reply && !LIVE.has(item.state) ? choicesOf(row.sessionId) : undefined
  if (!row?.id || !/^[\w-]+$/.test(row.id)) return { entries: [], conversation: convo, workflows, choices }
  return { ...timeline(row.id, limit), conversation: convo, workflows, choices }
}

function timeline(id: string, limit: number): { entries: HistoryEntry[] } {
  const row = { id }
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


/**
 * Continues a session with your message. A loaded session gets it added to what it is doing;
 * a closed one is started again. With interrupt, a working background session is stopped first
 * (its conversation is kept), the same way the stop-then-resume below works. `asked` is the
 * answer a button belongs to: a "yes" must never land on a question that came after it.
 */
export async function reply(key: string, message: string, interrupt = false, asked?: string): Promise<void> {
  const text = message.trim()
  if (!text) throw new Error('Write a message.')
  const { item, row } = await findItem(key)
  const canInterrupt = interrupt && item.source === 'background' && item.state === 'working' && !!row?.id
  if (!item.can.reply && !canInterrupt) throw new Error(item.replyNote ?? 'This session cannot take a reply from here.')
  if (asked && (!row?.sessionId || answerId(row.sessionId) !== asked)) throw new Error('Not sent: this session has moved on since you saw the question. Look at the latest message first.')
  if (item.runId) {
    continueRun(item.runId, text)
    return invalidate()
  }
  if (!row?.id || !row.sessionId) throw new Error('This session cannot take a reply from here.')
  // Claude waiting for an answer has no message box: that goes through stop and resume below.
  if (canDeliver && row.pid && row.status !== 'waiting' && !interrupt) {
    try {
      await deliver(row.id, row.sessionId, text)
      return invalidate()
    } catch (err) {
      // Only an idle session may be restarted instead: nothing is lost there.
      if (!(err instanceof NotSent) || row.status === 'busy' || item.tasks) throw err
    }
  }
  const job = jobState(row.id)
  const cwd = [job.originCwd, job.cwd, row.cwd].find((d) => typeof d === 'string' && existsSync(d)) ?? homedir()
  // A background session that is still loaded would fork into a copy on resume. Stopping it
  // first (its conversation is kept) makes the resume continue the same session under the same id.
  if (row.pid) await stopAndWait(row.id, cwd, row.pid)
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


/** Asks the session that opened this MR to run review-mr on it, in the same conversation. */
export async function selfReview(key: string, mr: string): Promise<void> {
  const { item } = await findItem(key)
  if (!item.links.some((l) => l.href === mr)) throw new Error('This session did not open that MR.')
  await reply(key, selfReviewPrompt(mr))
}

/** Asks the session that opened this MR to work through its open review threads. */
export async function addressFeedback(key: string, mr: string): Promise<void> {
  const { item } = await findItem(key)
  if (!item.links.some((l) => l.href === mr)) throw new Error('This session did not open that MR.')
  await reply(key, feedbackPrompt(mr))
  // The threads change while it works: do not show the old number for long.
  forgetApprovals()
}

/**
 * Stops a background session and waits until its process has exited. `claude stop` returns,
 * and the session list says "stopped", before the process is gone; resuming in that window
 * makes Claude start a copy ("already running in the background"). Tested: the process exits
 * about 1 s after the stop, and a resume after that continues the same session.
 */
async function stopAndWait(id: string, cwd: string, pid?: number): Promise<void> {
  await untilExit(['stop', id], cwd, 30_000)
  if (!pid) return
  const alive = () => {
    try {
      process.kill(pid, 0)
      return true
    } catch {
      return false
    }
  }
  for (let i = 0; i < 60 && alive(); i++) await new Promise((r) => setTimeout(r, 500))
  if (alive()) throw new Error('The session did not stop within 30 s. Try again in a moment.')
}

/**
 * "Done with it": clears the items and closes their Claude sessions, like `claude stop`. The
 * conversation is kept, so you can still put one back or reply to it. A session that has started
 * working again since you looked, or said something new, is left alone. Terminal sessions are
 * yours to close. Returns what could not be closed.
 */
export async function finish(entries: { key: string; sig: string }[]): Promise<string[]> {
  const asked = entries.filter((e) => typeof e?.key === 'string' && typeof e?.sig === 'string')
  dismiss(asked)
  invalidate()
  const [{ items }, rows] = await Promise.all([listInbox(), agentRows()])
  const errors: string[] = []
  const closed = new Set<string>()
  const close = asked.flatMap((e) => {
    const item = items.find((i) => i.key === e.key)
    const row = rows.find((r) => `claude:${r.sessionId}` === e.key)
    if (item?.source !== 'background' || item.sig !== e.sig || LIVE.has(item.state) || !row?.id || !row.pid) return []
    // Busy with a finished turn means only its background tasks still run; any other busy is new work.
    if (row.status === 'busy' && !item.tasks) return []
    return [{ item, row }]
  })
  // A few at a time: "Clear all" can cover dozens.
  const next = async (): Promise<void> => {
    const c = close.shift()
    if (!c) return
    try {
      await stopAndWait(c.row.id!, homedir(), c.row.pid)
      closed.add(c.item.key)
    } catch (err) {
      errors.push(`"${c.item.title}" is cleared, but Claude did not close it: ${(err as Error).message}`)
    }
    return next()
  }
  await Promise.all([next(), next(), next(), next()])
  invalidate()
  // Closing can change a session's text (it no longer counts its background tasks): that is not news.
  if (closed.size) dismiss((await listInbox()).items.filter((i) => closed.has(i.key) && !LIVE.has(i.state)))
  return errors
}

/** `claude rm`: takes a finished background session off the list (its conversation is kept). */
export async function remove(key: string): Promise<void> {
  const { item, row } = await findItem(key)
  if (item.source !== 'background' || !row?.id) throw new Error('Only background sessions can be removed.')
  if (item.state === 'working') throw new Error('It is working: stop it first.')
  if (row.pid) await stopAndWait(row.id, homedir(), row.pid)
  const out = await untilExit(['rm', row.id], homedir(), 30_000)
  invalidate()
  if (!/removed/i.test(out)) throw new Error(`Claude did not remove it: ${short(out, 300) || 'no output'}`)
}

export async function stop(key: string): Promise<void> {
  const { item, row } = await findItem(key)
  if (!item.can.stop) throw new Error('Nothing to stop.')
  if (item.runId) stopRun(item.runId)
  else if (row?.id) await untilExit(['stop', row.id], homedir(), 30_000)
  invalidate()
}

type DryRun = { branch: string; worktree: string }

/** What a dry run of ship-ticket left behind, or undefined when it stopped before writing code. */
function dryRunOf(run: { input: RunInput }, sessionId: string | undefined): DryRun | undefined {
  if (run.input.kind !== 'ship' || !run.input.dryRun || !sessionId) return undefined
  const r = lastResult(sessionId, 'ship-ticket')
  return r?.shipped === false && r.branch && r.worktree && existsSync(r.worktree) ? { branch: String(r.branch), worktree: String(r.worktree) } : undefined
}

/** Asks the session of a finished dry run to push its branch and open the draft MR. */
export async function draftMr(key: string): Promise<void> {
  const { item, row } = await findItem(key)
  const run = getRun(item.runId ?? item.fromRun ?? '')
  const left = run && item.draftBranch ? dryRunOf(run, row?.sessionId ?? run.sessionId) : undefined
  if (!run || !left) throw new Error('This session has no finished dry run without an MR.')
  await reply(key, draftMrPrompt(run.input.ticket ?? 'this ticket', left.branch, left.worktree))
}

// --- Projects ----------------------------------------------------------------

const topCache = new Map<string, string | null>()

/** The git repo folder containing dir (a .git dir or worktree file), or null. Stops at home. */
function gitTop(dir: string): string | null {
  if (topCache.has(dir)) return topCache.get(dir)!
  let d = path.resolve(dir)
  let found: string | null = null
  const home = homedir()
  while (d.startsWith(home) && d !== home) {
    if (existsSync(path.join(d, '.git'))) {
      found = d
      break
    }
    d = path.dirname(d)
  }
  topCache.set(dir, found)
  return found
}

/** Short repo name for a folder: worktrees count as their main repo. */
function repoName(dir: string): string | null {
  // Claude Code worktrees: <repo>/.claude/worktrees/<name>
  const wt = dir.match(/^(.*)\/\.claude\/worktrees\//)
  if (wt) return path.basename(wt[1])
  const top = gitTop(dir)
  if (!top) return null
  const base = path.basename(top)
  // Sibling worktree folders named "<repo>.<branch>", next to the main clone.
  const dot = base.indexOf('.')
  if (dot > 0 && existsSync(path.join(path.dirname(top), base.slice(0, dot)))) return base.slice(0, dot)
  return base
}

const MR_PROJECT = /^https:\/\/[^/]+\/(.+?)\/-\/merge_requests\//

function projectOf(item: InboxItem): string | undefined {
  const fromFolder = item.cwd ? repoName(item.cwd) : null
  if (fromFolder) return fromFolder
  // Most frequent MR repo; on a tie the first one the session produced.
  const counts = new Map<string, number>()
  for (const l of item.links) {
    const m = l.href.match(MR_PROJECT)
    if (m) counts.set(path.basename(m[1]), (counts.get(path.basename(m[1])) ?? 0) + 1)
  }
  let best: string | undefined
  for (const [name, n] of counts) if (!best || n > counts.get(best)!) best = name
  return best
}

// --- The list ----------------------------------------------------------------

let cache: { at: number; items: InboxItem[] } | undefined

export interface InboxList {
  items: InboxItem[]
  needsYou: number
  domains: string[]
  /** True while the model is naming domains for new sessions. */
  sortingDomains: boolean
  domainError: string | null
  titleError: string | null
}

/** The last thing Claude wrote in a session, from its transcript, to write its title from. */
function latestOf(key: string): string | undefined {
  const sid = key.startsWith('claude:') ? key.slice('claude:'.length) : undefined
  if (!sid) return undefined
  const turns = conversation(sid, 6).turns
  return [...turns].reverse().find((t) => t.role === 'claude' && t.text)?.text
}

/** Sets your own title for a session; an empty title goes back to the written one. */
export function renameItem(key: string, title: string) {
  setTitle(key, title)
  invalidate()
}

export async function listInbox(): Promise<InboxList> {
  if (!cache || Date.now() - cache.at > 2500) {
    const valet = valetItems()
    const rows = await agentRows()
    syncBackground(rows)
    const all = listRuns()
    // A headless valet run is also a Claude session: show it once, as the valet run.
    const valetSessions = new Set(all.filter((r) => !r.background).map((r) => r.sessionId).filter(Boolean))
    // A background run shows as its Claude session; it remembers the run it came from.
    const bgRuns = new Map(all.filter((r) => r.background?.sessionId).map((r) => [r.background!.sessionId!, r]))
    const claude = rows
      .filter((r) => !valetSessions.has(r.sessionId))
      .map((r) => {
        const item = claudeItem(r)
        const origin = r.sessionId ? bgRuns.get(r.sessionId) : undefined
        if (!item || !origin) return item
        const hasMr = item.links.some((l) => /\/(merge_requests|pull)\/\d+/.test(l.href))
        return { ...item, fromRun: origin.id, draftBranch: item.state === 'done' && !hasMr ? dryRunOf(origin, r.sessionId)?.branch : undefined }
      })
      .filter((x): x is InboxItem => !!x)
    cache = { at: Date.now(), items: [...claude, ...valet].map((i) => ({ ...i, project: projectOf(i) })) }
  }
  const dismissed = readDismissed()
  const urlsOf = (i: InboxItem) => [...new Set([...i.links.map((l) => l.href), ...(i.mrs ?? []).map((m) => `https://gitlab.com/${m.ref.replace('!', '/-/merge_requests/')}`)])].filter((u) => /\/merge_requests\/\d+/.test(u))
  const listed = cache.items
    .map((i) => {
      const from = getRun(i.runId ?? i.fromRun ?? '')
      const isReview = !!from && isReviewRun(from.input)
      const d = domainOf(i.key, isReview)
      const t = textOf({ key: i.key, sig: i.sig, title: i.title, working: LIVE.has(i.state) })
      const review = isReview && !LIVE.has(i.state) ? postStatus(i.key, i.sig) : undefined
      // The written line comes from a model: when it claims a post that GitLab does not have, use the session's own words.
      const wrong = review?.posted === 0 && /\bposted\b/i.test(t.status ?? '') && !/\b(not|nothing|none|never|no)\b[^.]*\bposted\b/i.test(t.status ?? '')
      return {
        ...i,
        title: t.title,
        rawTitle: i.title,
        titleSource: t.titleSource,
        summary: i.ask ? askLine(i.ask) : (wrong ? undefined : t.status) ?? plain(i.detail),
        needsYou: ATTENTION.includes(i.state) && dismissed[i.key] !== i.sig && !(i.stopped && dismissed[i.key]),
        review,
        mrs: isReview && !LIVE.has(i.state) ? reviewedMrs(from) : undefined,
        domain: d.domain,
        domainSource: d.source,
      }
    })
    // Working sessions on top, then what needs you, then the rest; newest first inside each.
    .sort((a, b) => Number(LIVE.has(b.state)) - Number(LIVE.has(a.state)) || Number(b.needsYou) - Number(a.needsYou) || RANK[a.state] - RANK[b.state] || b.updatedAt.localeCompare(a.updatedAt))
  const approvals = approvalsOf(listed.flatMap(urlsOf))
  const items = listed.map((i) => ({
    ...i,
    mrStates: urlsOf(i).flatMap((url) => {
      const s = approvals.get(url)
      return s ? [{ ...s, url, ref: url.replace(/^https:\/\/[^/]+\/(?:.+\/)?([^/]+)\/-\/merge_requests\/(\d+).*$/, '$1!$2') }] : []
    }),
  }))
  // Have the answer buttons ready before you open a session that waits for you.
  for (const i of items) if (i.needsYou && !i.ask?.questions && i.can.reply && i.key.startsWith('claude:') && Date.now() - Date.parse(i.updatedAt) < 24 * 3600_000) choicesOf(i.key.slice('claude:'.length))
  // Name domains for new sessions in the background; the list refreshes when it is done.
  sortPending(items.filter((i) => i.domainSource !== 'rule'), invalidate)
  // Write titles and status lines for new sessions and new turns, also in the background.
  writePending(
    cache.items.map((i) => ({ key: i.key, sig: i.sig, title: i.title, intent: i.intent, detail: i.detail, working: LIVE.has(i.state) })),
    latestOf,
    invalidate,
  )
  return { items, needsYou: items.filter((i) => i.needsYou).length, domains: allDomains(), sortingDomains: sorting(), domainError: lastError, titleError }
}
