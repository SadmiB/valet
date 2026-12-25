// Live progress of the workflows a Claude session runs (review-mr, ship-ticket, ...), read from
// what Claude Code writes next to the session's transcript:
//   <session>/subagents/workflows/<runId>/agent-*.meta.json + .jsonl   one per agent, while it runs
//   <session>/workflows/<runId>.json                                    the run summary, at the end
// The phases come from the summary, or while running from the script's `meta`. Best-effort:
// this format is internal to Claude Code, so anything not understood is skipped.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { WORKFLOWS } from './prompts.ts'
import { findFile, toolSummary } from './transcript.ts'

export type StepState = 'pending' | 'running' | 'done' | 'failed' | 'skipped'

export interface WorkflowAgent {
  label: string
  state: StepState
  /** What it is doing now, or what it last did. */
  doing?: string
  ms?: number
}

export interface WorkflowPhase {
  title: string
  detail?: string
  state: StepState
  agents: WorkflowAgent[]
}

export interface WorkflowRun {
  runId: string
  name: string
  status: 'running' | 'completed' | 'failed' | 'stopped'
  startedAt: number
  durationMs?: number
  phases: WorkflowPhase[]
  done: number
  total: number
  /** For a finished run: the first line of its result, if it has one. */
  headline?: string
}

const readJson = (f: string): any => {
  try {
    return JSON.parse(readFileSync(f, 'utf8'))
  } catch {
    return undefined
  }
}

/** Phase titles and details from a workflow script's `export const meta = { ... phases: [...] }`. */
function phasesFromScript(script: string): { name?: string; phases: { title: string; detail?: string }[] } {
  const name = script.match(/\bname:\s*['"`]([^'"`]+)['"`]/)?.[1]
  const block = script.match(/\bphases:\s*\[([\s\S]*?)\]\s*,?\s*\}/)?.[1] ?? ''
  const phases = [...block.matchAll(/\{\s*title:\s*['"`]([^'"`]+)['"`](?:\s*,\s*detail:\s*['"`]([^'"`]*)['"`])?/g)].map((m) => ({ title: m[1], detail: m[2] }))
  return { name, phases }
}

/** The script of the session's workflow call: inline, by path, or by name (saved workflows). */
function scriptOf(input: any, cwd: string): string {
  if (typeof input?.script === 'string') return input.script
  const tries: string[] = []
  if (typeof input?.scriptPath === 'string') tries.push(input.scriptPath)
  if (typeof input?.name === 'string' && /^[\w-]+$/.test(input.name)) {
    tries.push(path.join(cwd, '.claude/workflows', `${input.name}.js`), path.join(WORKFLOWS, `${input.name}.js`))
  }
  for (const f of tries) {
    try {
      return readFileSync(f, 'utf8')
    } catch {
      /* try the next */
    }
  }
  return ''
}

/** Workflow calls in the main transcript, newest last, with the run id their result names. */
function workflowCalls(file: string): { runId?: string; input: any; cwd: string }[] {
  const calls: { id: string; runId?: string; input: any; cwd: string }[] = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.includes('Workflow') && !line.includes('wf_')) continue
    let o: any
    try {
      o = JSON.parse(line)
    } catch {
      continue
    }
    if (o.isSidechain) continue
    const content = o.message?.content
    if (!Array.isArray(content)) continue
    for (const c of content) {
      if (o.type === 'assistant' && c.type === 'tool_use' && c.name === 'Workflow') calls.push({ id: c.id, input: c.input ?? {}, cwd: String(o.cwd ?? '') })
      if (o.type === 'user' && c.type === 'tool_result') {
        const call = calls.find((x) => x.id === c.tool_use_id)
        const text = JSON.stringify(c.content ?? '')
        const runId = text.match(/\/subagents\/workflows\/(wf_[\w-]+)/)?.[1]
        if (call && runId) call.runId = runId
      }
    }
  }
  return calls
}

/** One running agent: its label and phase from the meta file, its progress from its transcript. */
function liveAgent(dir: string, meta: string): (WorkflowAgent & { phase: string; startedAt: number }) | null {
  const m = readJson(path.join(dir, meta))
  if (!m) return null
  const jsonl = path.join(dir, meta.replace(/\.meta\.json$/, '.jsonl'))
  let state: StepState = 'running'
  let doing: string | undefined
  // The meta file is written once, when the agent starts. Its transcript begins with a copy of
  // the parent's context, stamped earlier, so its first timestamp is not the start.
  let first = 0
  let end = 0
  try {
    first = statSync(path.join(dir, meta)).mtimeMs
  } catch {
    /* gone */
  }
  try {
    for (const line of readFileSync(jsonl, 'utf8').split('\n')) {
      if (!line) continue
      let o: any
      try {
        o = JSON.parse(line)
      } catch {
        continue
      }
      if (o.type !== 'assistant' || !Array.isArray(o.message?.content)) continue
      for (const c of o.message.content) {
        if (c.type !== 'tool_use') continue
        // An agent with a schema finishes by calling StructuredOutput.
        if (c.name === 'StructuredOutput') {
          state = 'done'
          end = Date.parse(o.timestamp ?? '') || end
        }
        else doing = toolSummary(c.name, c.input ?? {})
      }
      if (o.message.stop_reason === 'end_turn') {
        state = 'done'
        end = Date.parse(o.timestamp ?? '') || end
      }
    }
  } catch {
    /* not started writing yet */
  }
  return {
    label: String(m.description ?? meta),
    phase: String(m.workflowPhase ?? ''),
    state,
    doing: state === 'done' ? undefined : doing,
    ms: first ? Math.max(0, (state === 'done' ? end || first : Date.now()) - first) : undefined,
    startedAt: first,
  }
}

function withStates(phases: { title: string; detail?: string }[], agents: (WorkflowAgent & { phase: string })[], finished: boolean): WorkflowPhase[] {
  const out: WorkflowPhase[] = phases.map((p) => ({ ...p, state: 'pending', agents: [] }))
  for (const a of agents) {
    let p = out.find((x) => x.title === a.phase)
    if (!p) out.push((p = { title: a.phase || 'Agents', state: 'pending', agents: [] }))
    p.agents.push({ label: a.label, state: a.state, doing: a.doing, ms: a.ms })
  }
  const lastActive = out.map((p) => p.agents.length > 0).lastIndexOf(true)
  out.forEach((p, i) => {
    if (p.agents.length === 0) p.state = i < lastActive || finished ? 'skipped' : 'pending'
    else if (p.agents.some((a) => a.state === 'failed')) p.state = 'failed'
    else if (p.agents.every((a) => a.state === 'done') && (i < lastActive || finished)) p.state = 'done'
    else p.state = 'running'
  })
  return out
}

function finishedRun(f: string): WorkflowRun | null {
  const d = readJson(f)
  if (!d?.runId) return null
  const agents = (d.workflowProgress ?? [])
    .filter((e: any) => e.type === 'workflow_agent')
    .map((e: any) => ({
      label: String(e.label ?? ''),
      phase: String(e.phaseTitle ?? ''),
      state: (e.state === 'done' ? 'done' : e.state === 'failed' || e.state === 'error' ? 'failed' : 'running') as StepState,
      doing: e.state === 'done' ? undefined : e.lastToolSummary,
      ms: Number(e.durationMs) || undefined,
    }))
  const status = d.status === 'completed' ? 'completed' : d.status === 'failed' || d.status === 'error' ? 'failed' : 'stopped'
  if (status !== 'completed') for (const a of agents) if (a.state === 'running') a.state = 'failed'
  const phases = withStates(d.phases ?? [], agents, true)
  const headline = typeof d.result?.headline === 'string' ? d.result.headline : typeof d.result?.markdown === 'string' ? d.result.markdown.split('\n')[0] : undefined
  return {
    runId: d.runId,
    name: String(d.workflowName ?? 'workflow'),
    status,
    startedAt: Number(d.startTime) || Date.parse(d.timestamp ?? '') || 0,
    durationMs: Number(d.durationMs) || undefined,
    phases,
    done: agents.filter((a: WorkflowAgent) => a.state === 'done').length,
    total: agents.length,
    headline: headline?.replace(/\*\*/g, '').slice(0, 300),
  }
}

/** The session's workflow runs, newest first (at most `limit`). */
export function workflowRuns(sessionId: string, limit = 10): WorkflowRun[] {
  const file = findFile(sessionId)
  if (!file) return []
  const base = file.replace(/\.jsonl$/, '')
  const liveRoot = path.join(base, 'subagents/workflows')
  const doneRoot = path.join(base, 'workflows')
  if (!existsSync(liveRoot) && !existsSync(doneRoot)) return []
  const runs = new Map<string, WorkflowRun>()
  try {
    for (const f of existsSync(doneRoot) ? readdirSync(doneRoot) : []) {
      if (!f.endsWith('.json')) continue
      const r = finishedRun(path.join(doneRoot, f))
      if (r) runs.set(r.runId, r)
    }
    const calls = existsSync(liveRoot) ? workflowCalls(file) : []
    for (const runId of existsSync(liveRoot) ? readdirSync(liveRoot) : []) {
      if (runs.has(runId)) continue
      const dir = path.join(liveRoot, runId)
      const agents = readdirSync(dir)
        .filter((f) => f.endsWith('.meta.json'))
        .map((f) => liveAgent(dir, f))
        .filter((a): a is NonNullable<typeof a> => !!a)
      const call = calls.find((c) => c.runId === runId) ?? calls.at(-1)
      const meta = phasesFromScript(scriptOf(call?.input, call?.cwd ?? ''))
      const phases = withStates(meta.phases, agents, false)
      runs.set(runId, {
        runId,
        name: meta.name ?? call?.input?.name ?? 'workflow',
        status: 'running',
        startedAt: Math.min(...agents.map((a) => a.startedAt).filter(Boolean), Date.now()),
        phases,
        done: agents.filter((a) => a.state === 'done').length,
        total: agents.length,
      })
    }
  } catch {
    /* half-written files: show what was read */
  }
  return [...runs.values()].sort((a, b) => b.startedAt - a.startedAt).slice(0, limit)
}

const results = new Map<string, { mtime: number; value: Record<string, any> | undefined }>()

/** What the session's newest finished run of this workflow returned. */
export function lastResult(sessionId: string, name: string): Record<string, any> | undefined {
  const dir = findFile(sessionId)?.replace(/\.jsonl$/, '/workflows')
  if (!dir || !existsSync(dir)) return undefined
  const key = `${dir}:${name}`
  const mtime = statSync(dir).mtimeMs
  const hit = results.get(key)
  if (hit?.mtime === mtime) return hit.value
  const newest = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => readJson(path.join(dir, f)))
    .filter((d) => d?.workflowName === name && d.status === 'completed')
    .sort((a, b) => (Number(b.startTime) || 0) - (Number(a.startTime) || 0))[0]
  let value = newest?.result
  try {
    if (typeof value === 'string') value = JSON.parse(value)
  } catch {
    value = undefined
  }
  results.set(key, { mtime, value: value && typeof value === 'object' ? value : undefined })
  return results.get(key)!.value
}
