// The conversation of a Claude session, read from its transcript in ~/.claude/projects, so the
// inbox can show what you asked and what Claude said and did without opening the session.
//
// The transcript format is internal to Claude Code: read best-effort, skip what is not understood.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

const PROJECTS = path.join(homedir(), '.claude/projects')

export interface ToolCall {
  name: string
  /** One line: the command, file or query it was called with. */
  summary: string
}

export interface Turn {
  role: 'you' | 'claude'
  /** When it began; `at` is its last message. */
  from: string
  at: string
  text: string
  /** Where Claude's answer starts in `text`: what it wrote after its last action. */
  answer?: number
  tools: ToolCall[]
}

const fileCache = new Map<string, string>()

/** Finds <sessionId>.jsonl under any project folder (the folder name depends on the session's cwd). */
export function findFile(sessionId: string): string | null {
  if (!/^[\w-]+$/.test(sessionId)) return null
  const hit = fileCache.get(sessionId)
  if (hit && existsSync(hit)) return hit
  try {
    for (const dir of readdirSync(PROJECTS)) {
      const f = path.join(PROJECTS, dir, `${sessionId}.jsonl`)
      if (existsSync(f)) {
        fileCache.set(sessionId, f)
        return f
      }
    }
  } catch {
    /* no projects folder */
  }
  return null
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

export function toolSummary(name: string, input: Record<string, any>): string {
  const pick = input.description ?? input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.query ?? input.url ?? input.prompt ?? input.subject ?? input.skill
  const short = name.replace(/^mcp__(claude_ai_)?/, '').replace(/__/g, ' ')
  return pick ? `${short}: ${clip(String(pick).replace(/\s+/g, ' ').trim(), 140)}` : short
}

/** A human message as you typed it: a slash command shows as "/name args"; system tags are dropped. */
function humanText(content: string): string {
  const cmd = content.match(/<command-name>([^<]+)<\/command-name>/)
  if (cmd) {
    const args = content.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1]?.trim() ?? ''
    return `${cmd[1].trim()}${args ? ` ${args}` : ''}`
  }
  return content
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<\/?pasted_content[^>]*>/g, '')
    .trim()
}

const parsed = new Map<string, { mtime: number; turns: Turn[]; queued: string[] }>()

const textIn = (content: unknown): string =>
  typeof content === 'string' ? humanText(content) : Array.isArray(content) ? content.filter((c: any) => c.type === 'text').map((c: any) => humanText(c.text)).join('\n') : ''

function parse(file: string): { turns: Turn[]; queued: string[] } {
  const mtime = statSync(file).mtimeMs
  const hit = parsed.get(file)
  if (hit && hit.mtime === mtime) return hit
  const turns: Turn[] = []
  // Messages sent while Claude was working that it has not picked up yet, oldest first.
  let waiting: string[] = []
  // A workflow (e.g. a review) reported back: what Claude says next is a new turn, so the
  // review has its place between what came before and after it.
  let reported = false
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue
    let o: any
    try {
      o = JSON.parse(line)
    } catch {
      continue
    }
    if (o.type === 'queue-operation') {
      if (o.operation === 'enqueue') waiting.push(String(o.content ?? ''))
      else if (o.operation === 'dequeue') waiting.shift()
      else if (o.operation === 'remove') waiting = waiting.filter((w, n) => n !== waiting.indexOf(String(o.content ?? '')))
      else waiting = []
      continue
    }
    // Subagent conversations are their own story; the main thread is what you talked to.
    if (o.isSidechain || o.isMeta) continue
    const content = o.message?.content
    const at = String(o.timestamp ?? '')
    const origin = o.origin ?? o.attachment?.origin
    if (origin?.kind === 'task-notification' && /<summary>[^<]*workflow/i.test(JSON.stringify(content ?? o.attachment?.prompt ?? ''))) reported = true
    // A message Claude picked up in the middle of a turn is stored as an attachment.
    if (o.type === 'attachment') {
      const text = o.attachment?.type === 'queued_command' && o.attachment.origin?.kind === 'human' ? textIn(o.attachment.prompt) : ''
      if (text) turns.push({ role: 'you', from: at, at, text, tools: [] })
    } else if (o.type === 'user' && o.origin?.kind === 'human') {
      const text = textIn(content)
      if (text) turns.push({ role: 'you', from: at, at, text, tools: [] })
    } else if (o.type === 'assistant' && Array.isArray(content)) {
      let last = turns.at(-1)
      // Consecutive assistant messages, with only tool results between them, are one turn.
      if (!last || last.role !== 'claude' || reported) {
        reported = false
        last = { role: 'claude', from: at, at, text: '', tools: [] }
        turns.push(last)
      }
      for (const c of content) {
        if (c.type === 'text' && c.text?.trim()) {
          last.text = last.text ? `${last.text}\n\n` : ''
          last.answer ??= last.text.length
          last.text += c.text.trim()
        } else if (c.type === 'tool_use') {
          last.answer = undefined
          last.tools.push({ name: c.name, summary: toolSummary(c.name, c.input ?? {}) })
        }
      }
      last.at = at || last.at
    }
  }
  const queued = waiting.filter((w) => !w.startsWith('<task-notification>')).map(humanText).filter(Boolean)
  parsed.set(file, { mtime, turns, queued })
  if (parsed.size > 50) parsed.delete(parsed.keys().next().value!)
  return { turns, queued }
}

/** The last `limit` turns of a session, oldest first, and how many earlier ones were left out. */
export function conversation(sessionId: string, limit = 40): { turns: Turn[]; earlier: number; found: boolean; queued?: string[] } {
  const file = findFile(sessionId)
  if (!file) return { turns: [], earlier: 0, found: false }
  try {
    const { turns, queued } = parse(file)
    const all = turns.filter((t) => t.text || t.tools.length)
    return { turns: all.slice(-limit), earlier: Math.max(0, all.length - limit), found: true, queued }
  } catch {
    return { turns: [], earlier: 0, found: false }
  }
}
