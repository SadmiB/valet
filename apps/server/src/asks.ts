// What Claude is asking you right now: a question with options, a plan to approve, a permission
// request, or a decision it stopped for. So it can be read, and where possible answered, in valet.
//
// Three sources, all best-effort since they are Claude Code's own bookkeeping: `claude agents
// --json` says a session is waiting and for what, the session's job file has the short text, and
// the end of its transcript has the full question or command (a tool call without a result yet).
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { findFile } from './transcript.ts'

export interface AskQuestion {
  question: string
  header?: string
  multi: boolean
  options: { label: string; description?: string }[]
}

export interface Ask {
  kind: 'question' | 'plan' | 'permission' | 'decision'
  /** One line, for the list. */
  text: string
  questions?: AskQuestion[]
  /** The plan, in markdown. */
  plan?: string
  /** What it wants to run. More than one when several calls are open and it is not clear which. */
  calls?: { tool: string; input: string }[]
}

interface OpenCall {
  id: string
  name: string
  input: Record<string, any>
}

const TAIL = 1024 * 1024
const read = new Map<string, { mtime: number; calls: OpenCall[] }>()

/** Tool calls of the main conversation that have no result yet. Only the end of the file matters. */
function openCalls(sessionId: string): OpenCall[] {
  const file = findFile(sessionId)
  if (!file) return []
  let fd: number | undefined
  try {
    fd = openSync(file, 'r')
    const { size, mtimeMs } = fstatSync(fd)
    const hit = read.get(file)
    if (hit?.mtime === mtimeMs) return hit.calls
    const buf = Buffer.alloc(Math.min(size, TAIL))
    readSync(fd, buf, 0, buf.length, size - buf.length)
    let open: OpenCall[] = []
    for (const line of buf.toString('utf8').split('\n')) {
      if (!line.includes('"tool_use"') && !line.includes('"tool_result"') && !line.includes('"human"')) continue
      let o: any
      try {
        o = JSON.parse(line)
      } catch {
        continue
      }
      if (o.isSidechain) continue
      // Your next message ends whatever was open before it.
      if (o.type === 'user' && o.origin?.kind === 'human') open = []
      if (!Array.isArray(o.message?.content)) continue
      for (const c of o.message.content) {
        if (o.type === 'assistant' && c.type === 'tool_use') open.push({ id: String(c.id), name: String(c.name), input: c.input ?? {} })
        else if (o.type === 'user' && c.type === 'tool_result') open = open.filter((x) => x.id !== c.tool_use_id)
      }
    }
    read.set(file, { mtime: mtimeMs, calls: open })
    if (read.size > 50) read.delete(read.keys().next().value!)
    return open
  } catch {
    return []
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

const line = (s: unknown, n = 300) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

function questionsOf(raw: unknown): AskQuestion[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((q) => typeof q?.question === 'string')
    .map((q) => ({
      question: q.question,
      header: typeof q.header === 'string' ? q.header : undefined,
      multi: q.multiSelect === true,
      options: (Array.isArray(q.options) ? q.options : [])
        .filter((o: any) => typeof o?.label === 'string')
        .map((o: any) => ({ label: o.label, description: typeof o.description === 'string' ? o.description : undefined })),
    }))
}

/** The command or path when that says it all, else every argument. */
function inputText(input: Record<string, any>): string {
  if (typeof input.command === 'string') return input.command
  return Object.entries(input)
    .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v, null, 2)}`)
    .join('\n')
    .slice(0, 6000)
}

const toolName = (n: string) => n.replace(/^mcp__(claude_ai_)?/, '').replace(/__/g, ' ')

export function askOf(row: { sessionId?: string; status?: string; waitingFor?: string }, job: Record<string, any>): Ask | undefined {
  const needs = line(job.needs)
  if (row.status !== 'waiting') return job.state === 'blocked' && needs ? { kind: 'decision', text: needs } : undefined
  const calls = row.sessionId ? openCalls(row.sessionId) : []
  const asked = calls.find((c) => c.name === 'AskUserQuestion')
  const questions = questionsOf(asked?.input.questions ?? job.block?.questions)
  if (questions.length) return { kind: 'question', text: questions.map((q) => q.question).join(' '), questions }
  const plan = calls.find((c) => c.name === 'ExitPlanMode')
  if (plan) return { kind: 'plan', text: 'Approve its plan?', plan: typeof plan.input.plan === 'string' ? plan.input.plan : undefined }
  if (/permission/i.test(row.waitingFor ?? '') || /^approve /i.test(needs)) {
    const shown = calls.map((c) => ({ tool: toolName(c.name), input: inputText(c.input) }))
    return { kind: 'permission', text: needs.replace(/^approve /i, '') || (shown.length === 1 ? line(`${shown[0].tool}: ${shown[0].input}`) : 'a tool it wants to use'), calls: shown }
  }
  return { kind: 'decision', text: needs || line(row.waitingFor) || 'It is waiting for your input.' }
}

/** The one line the inbox list shows for it. */
export const askLine = (a: Ask) => (a.kind === 'permission' ? `Asks permission for ${a.text}` : a.kind === 'question' ? `Asks: ${a.text}` : a.kind === 'plan' ? 'Asks you to approve its plan.' : `Needs you to ${a.text}`)
