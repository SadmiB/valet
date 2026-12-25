import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { checkModelEffort, prepare, REPO_ROOT, WORKSPACE, type RunInput } from './prompts.ts'
import { untilExit } from './cli.ts'
import { conversation } from './transcript.ts'

export type RunStatus = 'queued' | 'running' | 'done' | 'failed' | 'stopped'

export interface RunEvent {
  at: string
  type: 'status' | 'user' | 'text' | 'tool' | 'tool_result' | 'result' | 'stderr'
  text: string
}

export interface Run {
  id: string
  title: string
  input: RunInput
  cwd: string
  status: RunStatus
  startedAt: string
  endedAt?: string
  sessionId?: string
  costUsd?: number
  result?: string
  events: RunEvent[]
  /** The prompt to send when a queued run starts. */
  prompt?: string
  /** Added to Claude's system prompt. */
  system?: string
  /** Set when the run is a Claude background session: it outlives valet and shows in the inbox. */
  background?: { id: string; sessionId?: string }
  /** Part of a bulk start: at most VALET_MAX_PARALLEL of these run at once. */
  batch?: boolean
}

// "background" (default): runs are `claude --bg` sessions, managed by Claude Code itself, so they
// survive valet restarts and you reply to them in the inbox. "headless": `claude -p` child
// processes of valet, streamed live on the run page; they stop when valet stops.
const RUN_MODE = process.env.VALET_RUN_MODE === 'headless' ? 'headless' : 'background'

const DATA_DIR = path.join(REPO_ROOT, 'data/runs')
mkdirSync(DATA_DIR, { recursive: true })

// Review sessions may never approve or merge: a hook refuses it before the call runs, so it does
// not depend on Claude following its instructions.
const GUARD = JSON.stringify({
  hooks: { PreToolUse: [{ matcher: 'Bash|Write|Edit|NotebookEdit|mcp__.*', hooks: [{ type: 'command', command: `"${process.execPath}" "${path.join(REPO_ROOT, 'apps/server/src/reviewGuard.mjs')}"`, timeout: 10 }] }] },
})
const guardOf = (run: Run) => (run.input.origin === 'reviews' || run.input.kind === 'review' ? ['--settings', GUARD] : [])

const PERMISSION_MODE = process.env.VALET_PERMISSION_MODE ?? 'auto'
const MAX_EVENT_TEXT = 4000
// Parallel Claude sessions; the rest wait in a queue. Each run is a full session, so this caps cost and load.
const MAX_PARALLEL = Math.max(1, Number(process.env.VALET_MAX_PARALLEL ?? 3))
const queue: string[] = []

const runs = new Map<string, Run>()
const procs = new Map<string, ChildProcess>()
export const bus = new EventEmitter()
bus.setMaxListeners(100)

// Load history; a headless run still "running" died with the previous server.
for (const f of readdirSync(DATA_DIR).filter((f) => f.endsWith('.json'))) {
  try {
    const run = JSON.parse(readFileSync(path.join(DATA_DIR, f), 'utf8')) as Run
    // Background runs live on in Claude Code: syncBackground() updates them from the session list.
    // A bulk run still waiting for its turn keeps its place.
    const waiting = run.batch && run.status === 'queued' && RUN_MODE === 'background'
    if (!run.background && !waiting && (run.status === 'running' || run.status === 'queued')) run.status = 'stopped'
    runs.set(run.id, run)
  } catch {
    /* skip unreadable file */
  }
}

function save(run: Run) {
  writeFileSync(path.join(DATA_DIR, `${run.id}.json`), JSON.stringify(run, null, 2))
}

function push(run: Run, type: RunEvent['type'], text: string) {
  const ev: RunEvent = {
    at: new Date().toISOString(),
    type,
    text: text.length > MAX_EVENT_TEXT ? `${text.slice(0, MAX_EVENT_TEXT)}\n[...cut]` : text,
  }
  run.events.push(ev)
  bus.emit(run.id, ev)
}

function summarizeTool(name: string, input: Record<string, unknown>): string {
  const pick = input.command ?? input.file_path ?? input.pattern ?? input.scriptPath ?? input.description ?? input.query
  return pick ? `${name}: ${String(pick)}` : name
}

// Map one stream-json line from `claude -p` onto run events.
function handleLine(run: Run, line: string) {
  let msg: any
  try {
    msg = JSON.parse(line)
  } catch {
    push(run, 'text', line)
    return
  }
  if (msg.type === 'system' && msg.subtype === 'init') {
    const resumed = run.sessionId !== undefined
    run.sessionId = msg.session_id
    if (!resumed) push(run, 'status', `Session ${msg.session_id} started in ${run.cwd}`)
  } else if (msg.type === 'assistant') {
    for (const block of msg.message?.content ?? []) {
      if (block.type === 'text' && block.text?.trim()) push(run, 'text', block.text)
      else if (block.type === 'tool_use') push(run, 'tool', summarizeTool(block.name, block.input ?? {}))
    }
  } else if (msg.type === 'user') {
    for (const block of msg.message?.content ?? []) {
      if (block.type !== 'tool_result') continue
      const content = Array.isArray(block.content)
        ? block.content.map((c: any) => c.text ?? '').join('\n')
        : String(block.content ?? '')
      if (content.trim()) push(run, 'tool_result', content)
    }
  } else if (msg.type === 'result') {
    run.result = msg.result
    run.costUsd = msg.total_cost_usd
    if (msg.is_error) run.status = 'failed'
    push(run, 'result', msg.result ?? '(no result text)')
  }
}

export function listRuns(): Omit<Run, 'events'>[] {
  return [...runs.values()]
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .map(({ events: _events, ...rest }) => rest)
}

export function getRun(id: string): Run | undefined {
  return runs.get(id)
}

export function startRun(input: RunInput, opts: { queue?: boolean } = {}): Run {
  checkModelEffort(input)
  const prepared = prepare(input)
  const run: Run = {
    id: randomUUID(),
    title: prepared.title,
    input,
    cwd: prepared.cwd,
    status: 'queued',
    startedAt: new Date().toISOString(),
    events: [],
    prompt: prepared.prompt,
    system: prepared.system,
  }
  runs.set(run.id, run)
  if (RUN_MODE === 'background' && opts.queue) {
    run.batch = true
    push(run, 'status', 'Queued')
    save(run)
    void pumpBatch()
    return run
  }
  if (RUN_MODE === 'background') {
    run.status = 'running'
    push(run, 'status', 'Starting a Claude background session')
    save(run)
    void startBackground(run)
    return run
  }
  queue.push(run.id)
  push(run, 'status', 'Queued')
  save(run)
  pump()
  return run
}

/**
 * Starts the run as `claude --bg`. A folder you have not trusted yet is refused by Claude Code,
 * so then it starts from the workspace (trusted) with the folder added. If --bg fails for any
 * other reason, the run falls back to a headless run so it still happens.
 */
async function startBackground(run: Run): Promise<void> {
  const name = run.title.length > 140 ? `${run.title.slice(0, 137)}...` : run.title
  const choice = [...(run.input.model ? ['--model', run.input.model] : []), ...(run.input.effort ? ['--effort', run.input.effort] : [])]
  const prompt = run.prompt ?? ''
  const base = ['--bg', '--name', name, ...choice, ...(run.system ? ['--append-system-prompt', run.system] : []), '--permission-mode', PERMISSION_MODE, ...guardOf(run)]
  try {
    let out = await untilExit([...base, prompt.startsWith('-') ? ` ${prompt}` : prompt], run.cwd, 60_000)
    if (/not trusted/i.test(out) && run.cwd !== WORKSPACE) {
      push(run, 'status', `${run.cwd} is not a trusted folder yet: starting from ${WORKSPACE} with access to it`)
      out = await untilExit([...base, '--add-dir', run.cwd, `Work in ${run.cwd}: cd into it before any file or git command.\n\n${prompt}`], WORKSPACE, 60_000)
    }
    const id = out.match(/backgrounded\s*·\s*([\w-]+)/i)?.[1]
    if (!id) throw new Error(out.trim().split('\n')[0] || 'no output')
    run.background = { id }
    // The full session id comes from the session list, a moment after start.
    for (let i = 0; i < 10 && !run.background.sessionId; i++) {
      await new Promise((r) => setTimeout(r, 1000))
      const rows = await sessionRows()
      run.background.sessionId = rows.find((r) => r.id === id)?.sessionId
    }
    run.sessionId = run.background.sessionId
    push(run, 'status', `Background session ${id} started`)
    save(run)
  } catch (err) {
    push(run, 'status', `Could not start a background session (${(err as Error).message}); running it here instead`)
    run.status = 'queued'
    queue.push(run.id)
    save(run)
    pump()
  }
}

async function sessionRows(): Promise<{ id?: string; sessionId?: string; status?: string; state?: string }[]> {
  try {
    const out = await untilExit(['agents', '--json', '--all'], WORKSPACE, 15_000)
    const rows = JSON.parse(out)
    return Array.isArray(rows) ? rows : []
  } catch {
    return []
  }
}

// A session you closed or removed is no longer in the list. It has to be missing for a minute:
// a reply stops and resumes a session, and a new one takes a moment to show up.
const GONE_MS = 60_000
const missing = new Map<string, number>()
let known: Set<string> | null = null

/** Whether a finished run's session was closed or removed, so there is nothing left to open. */
export function sessionGone(run: Pick<Run, 'background'>): boolean {
  const b = run.background
  return !!b && !!known && !known.has(b.id) && !(b.sessionId && known.has(b.sessionId))
}

/** How a run ended whose session is gone: done when Claude had given its answer, else stopped. */
function endOf(run: Run): RunStatus {
  const sid = run.background?.sessionId ?? run.sessionId
  const last = sid ? conversation(sid, 1).turns.at(-1) : undefined
  return last?.role === 'claude' && last.answer !== undefined ? 'done' : 'stopped'
}

/** Keeps background runs' status in step with the session list (called with each inbox refresh). */
export function syncBackground(rows: { id?: string; sessionId?: string; status?: string; state?: string }[]): void {
  // An empty list means it could not be read, not that every session is gone.
  if (!rows.length) return
  known = new Set(rows.flatMap((r) => [r.id, r.sessionId]).filter((x): x is string => !!x))
  for (const run of runs.values()) {
    if (!run.background || (run.status !== 'running' && run.status !== 'done')) continue
    const { id, sessionId } = run.background
    const row = rows.find((r) => r.id === id) ?? (sessionId ? rows.find((r) => r.sessionId === sessionId) : undefined)
    if (row) missing.delete(run.id)
    else {
      if (run.status !== 'running') continue
      if (!missing.has(run.id)) missing.set(run.id, Date.now())
      if (Date.now() - missing.get(run.id)! < GONE_MS) continue
      missing.delete(run.id)
    }
    const next: RunStatus = !row ? endOf(run) : row.status === 'busy' || row.state === 'working' ? 'running' : row.state === 'failed' ? 'failed' : 'done'
    if (next !== run.status) {
      run.status = next
      run.endedAt = next === 'running' ? undefined : new Date().toISOString()
      save(run)
    }
  }
}

// --- Bulk starts in background mode ---------------------------------------------
// Claude Code runs as many background sessions as it is given, so valet spaces a bulk start out.

const waiting = () => [...runs.values()].filter((r) => r.batch && r.status === 'queued' && !queue.includes(r.id)).sort((a, b) => a.startedAt.localeCompare(b.startedAt))
/** When each run was launched: for its first minute the session list may not show it as busy yet. */
const launched = new Map<string, number>()
let pumping = false

async function pumpBatch(): Promise<void> {
  if (pumping || !waiting().length) return
  pumping = true
  try {
    const rows = await sessionRows()
    const going = () =>
      [...runs.values()].filter((r) => r.batch && (Date.now() - (launched.get(r.id) ?? 0) < 60_000 || (r.status === 'running' && (!r.background || !rows.length || rows.some((x) => x.id === r.background!.id))))).length
    if (rows.length) syncBackground(rows)
    // Read the queue again each time: you may have cancelled some meanwhile.
    for (let next = waiting()[0]; next && going() < MAX_PARALLEL; next = waiting()[0]) {
      next.status = 'running'
      next.startedAt = new Date().toISOString()
      launched.set(next.id, Date.now())
      push(next, 'status', 'Starting a Claude background session')
      save(next)
      void startBackground(next)
    }
  } finally {
    pumping = false
  }
}
setInterval(() => void pumpBatch(), 15_000).unref()

const active = () => [...runs.values()].filter((r) => r.status === 'running').length

/** Start queued runs while there is room. */
function pump() {
  while (queue.length && active() < MAX_PARALLEL) {
    const run = runs.get(queue.shift()!)
    if (!run || run.status !== 'queued') continue
    spawnClaude(run, ['-p', run.prompt ?? ''])
  }
}

/** Send a follow-up message to a finished run: resumes its Claude session. */
export function continueRun(id: string, message: string): Run {
  const run = runs.get(id)
  if (!run) throw new Error('Run not found.')
  if (run.status === 'running' || run.status === 'queued') throw new Error('Wait for the run to finish before replying.')
  if (!run.sessionId) throw new Error('This run has no Claude session to continue.')
  if (!message.trim()) throw new Error('Write a message.')
  push(run, 'user', message.trim())
  run.endedAt = undefined
  spawnClaude(run, ['-p', message.trim(), '--resume', run.sessionId])
  return run
}

function spawnClaude(run: Run, promptArgs: string[]) {
  run.status = 'running'
  // Model and effort stay the same for follow-ups, so a reply continues the run as it started.
  const choice = [...(run.input.model ? ['--model', run.input.model] : []), ...(run.input.effort ? ['--effort', run.input.effort] : [])]
  const child = spawn(
    'claude',
    [...promptArgs, ...choice, ...(run.system ? ['--append-system-prompt', run.system] : []), '--output-format', 'stream-json', '--verbose', '--permission-mode', PERMISSION_MODE, '--permission-prompts', 'none', ...guardOf(run)],
    { cwd: run.cwd, stdio: ['ignore', 'pipe', 'pipe'], env: process.env },
  )
  procs.set(run.id, child)
  const how = [run.input.model && `model ${run.input.model}`, run.input.effort && `effort ${run.input.effort}`, `permission mode ${PERMISSION_MODE}`].filter(Boolean).join(', ')
  push(run, 'status', `Started (${how})`)
  bus.emit(`${run.id}:start`)

  createInterface({ input: child.stdout! }).on('line', (l) => l.trim() && handleLine(run, l))
  createInterface({ input: child.stderr! }).on('line', (l) => l.trim() && push(run, 'stderr', l))

  child.on('error', (err) => {
    run.status = 'failed'
    push(run, 'status', `Could not start claude: ${err.message}`)
  })
  child.on('close', (code) => {
    procs.delete(run.id)
    if (run.status === 'running') run.status = code === 0 ? 'done' : 'failed'
    run.endedAt = new Date().toISOString()
    push(run, 'status', `Finished: ${run.status} (exit ${code ?? 'signal'})`)
    save(run)
    bus.emit(`${run.id}:end`)
    pump()
  })
  save(run)
}

export function stopRun(id: string): boolean {
  const run = runs.get(id)
  if (!run) return false
  if (run.status === 'queued') {
    run.status = 'stopped'
    run.endedAt = new Date().toISOString()
    push(run, 'status', 'Removed from the queue')
    save(run)
    bus.emit(`${run.id}:end`)
    return true
  }
  const child = procs.get(id)
  if (!child) return false
  run.status = 'stopped'
  child.kill('SIGTERM')
  return true
}
