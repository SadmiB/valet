import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { prepare, REPO_ROOT, type RunInput } from './prompts.ts'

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
}

const DATA_DIR = path.join(REPO_ROOT, 'data/runs')
mkdirSync(DATA_DIR, { recursive: true })

const PERMISSION_MODE = process.env.VALET_PERMISSION_MODE ?? 'auto'
const MAX_EVENT_TEXT = 4000
// Parallel Claude sessions; the rest wait in a queue. Each run is a full session, so this caps cost and load.
const MAX_PARALLEL = Math.max(1, Number(process.env.VALET_MAX_PARALLEL ?? 3))
const queue: string[] = []

const runs = new Map<string, Run>()
const procs = new Map<string, ChildProcess>()
export const bus = new EventEmitter()
bus.setMaxListeners(100)

// Load history; anything still "running" died with the previous server.
for (const f of readdirSync(DATA_DIR).filter((f) => f.endsWith('.json'))) {
  try {
    const run = JSON.parse(readFileSync(path.join(DATA_DIR, f), 'utf8')) as Run
    if (run.status === 'running' || run.status === 'queued') run.status = 'stopped'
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

export function startRun(input: RunInput): Run {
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
  }
  runs.set(run.id, run)
  queue.push(run.id)
  push(run, 'status', 'Queued')
  save(run)
  pump()
  return run
}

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
  const child = spawn(
    'claude',
    [...promptArgs, '--output-format', 'stream-json', '--verbose', '--permission-mode', PERMISSION_MODE, '--permission-prompts', 'none'],
    { cwd: run.cwd, stdio: ['ignore', 'pipe', 'pipe'], env: process.env },
  )
  procs.set(run.id, child)
  push(run, 'status', `Started (permission mode: ${PERMISSION_MODE})`)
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
