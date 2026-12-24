// Inbox text: a clear title and a one-line status per session. Claude's own session names are
// short keyword strings set once ("crowdSec", "rotation-review-in-3330-falcon-credenti…") and
// go stale when a session moves on, so a small model writes them from what the session said,
// once per new turn (the session's sig), in the background.
//
// Fixed rules around the model: it only gets the session's own text; a title or status that
// names a ticket or MR not found in that text is dropped; markdown is stripped; lengths are
// capped. Without a model result, the raw name gets rule-based cleanup. Your renames always win.
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { REPO_ROOT } from './settings.ts'

const FILE = path.join(REPO_ROOT, 'data/titles.json')
const MODEL = process.env.VALET_TITLE_MODEL ?? 'haiku'
const RETRY_MS = 5 * 60_000
const BATCH = 15

interface Written {
  /** The session sig this was written for: a new turn makes it stale. */
  sig: string
  title: string
  status: string
}

interface Store {
  auto: Record<string, Written>
  /** Your titles; they win and are never touched by the model. */
  manual: Record<string, string>
}

export interface TitleInput {
  key: string
  sig: string
  title: string
  intent?: string
  detail: string
  /** The session's last message, if valet can read it. */
  latest?: string
  working: boolean
}

function load(): Store {
  try {
    const s = JSON.parse(readFileSync(FILE, 'utf8'))
    return { auto: s.auto ?? {}, manual: s.manual ?? {} }
  } catch {
    return { auto: {}, manual: {} }
  }
}

function save(s: Store) {
  mkdirSync(path.dirname(FILE), { recursive: true })
  writeFileSync(FILE, JSON.stringify(s, null, 2))
}

const oneLine = (s: string | undefined) => (s ?? '').replace(/\s+/g, ' ').trim()

/** Markdown and code marks out, for a one-line status. */
export function plain(s: string): string {
  return oneLine(
    s
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/`([^`]*)`/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/^#+\s*/gm, '')
      .replace(/\s+—\s+/g, ', '),
  )
}

/** Rule-based cleanup of Claude's raw session name, used until (or without) a written title. */
export function tidyTitle(raw: string): string {
  let t = oneLine(raw).replace(/…$/, '')
  // "Review https://host/group/repo/-/merge_requests/12" -> "Review repo !12"
  t = t.replace(/https?:\/\/\S+?\/([^/\s]+)\/-\/merge_requests\/(\d+)\S*/g, '$1 !$2')
  t = t.replace(/https?:\/\/linear\.app\/\S+?\/issue\/([a-z]+-\d+)\S*/gi, (_, id: string) => id.toUpperCase())
  // A slug ("rotation-review-in-3330-falcon") reads as words.
  if (!t.includes(' ') && t.split('-').length > 2) t = t.replace(/-(?![0-9])/g, ' ')
  // Ticket ids in capitals: in-3286 -> IN-3286.
  t = t.replace(/\b([a-z]{2,6})-(\d+)\b/g, (_, a: string, n: string) => `${a.toUpperCase()}-${n}`)
  return t ? t[0].toUpperCase() + t.slice(1) : raw
}

// Ticket ids and MR numbers: the model may only use ones the session itself mentions.
const REFS = /\b[A-Z][A-Z0-9]{1,9}-\d+\b|!\d+/g
const refsOk = (text: string, source: string) => (text.match(REFS) ?? []).every((r) => source.includes(r) || source.toLowerCase().includes(r.toLowerCase()) || (r.startsWith('!') && source.includes(`merge_requests/${r.slice(1)}`)))

export interface ShownText {
  title: string
  /** One line for the list; undefined means use the session's own status. */
  status?: string
  titleSource: 'manual' | 'auto' | 'raw'
}

export function textOf(i: { key: string; sig: string; title: string; working: boolean }): ShownText {
  const s = load()
  const w = s.auto[i.key]
  const manual = s.manual[i.key]
  // A title stays until the next one is written; the status only fits the turn it was written for,
  // and while the session works its own live status is the truth.
  const status = w && w.sig === i.sig && !i.working ? w.status : undefined
  if (manual) return { title: manual, status, titleSource: 'manual' }
  if (w?.title) return { title: w.title, status, titleSource: 'auto' }
  return { title: tidyTitle(i.title), titleSource: 'raw' }
}

export function setTitle(key: string, title: string) {
  const s = load()
  const t = oneLine(title).slice(0, 90)
  if (t) s.manual[key] = t
  else delete s.manual[key]
  save(s)
}

// --- Writing titles ---------------------------------------------------------

const SCHEMA = JSON.stringify({
  type: 'object',
  properties: {
    sessions: {
      type: 'array',
      items: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' }, status: { type: 'string' } }, required: ['id', 'title', 'status'] },
    },
  },
  required: ['sessions'],
})

function prompt(items: TitleInput[]): string {
  const sessions = items.map((i, n) => ({
    id: String(n),
    name: oneLine(i.title).slice(0, 140),
    firstRequest: oneLine(i.intent).slice(0, 600),
    status: oneLine(i.detail).slice(0, 400),
    latestUpdate: (i.latest ?? '').slice(0, 1500),
  }))
  return [
    'You write the inbox text for Claude Code sessions, so a busy engineer sees at a glance what each session is about and what it needs. For each session, from its first request, its latest update and its current name, write:',
    '',
    '- title: the topic or goal of the session, not its latest event (events go in status), so it stays stable as the session goes on. If the work clearly moved on to a different topic, name the current topic. 3 to 7 words, sentence case, plain words. Start with the ticket or MR it is about when there is one, written as in the input (IN-3414, platform-infra !2388), followed by a colon. No URLs, no backticks, no workflow names (ship-ticket, review-mr), no trailing punctuation.',
    '- status: one sentence, at most 110 characters: where it stands and, if it needs something from the engineer, exactly what. Plain words, no markdown, no backticks, no em dashes. Never say something was posted, approved, merged or pushed unless the text says so: a finished review is "done", not "posted".',
    '- Only use ticket ids and MR numbers that appear in that session\'s input. Never invent one.',
    '- If the session has no real task (e.g. a greeting), title it "No task given".',
    '',
    `Sessions: ${JSON.stringify(sessions)}`,
    '',
    'Return one entry per session id.',
  ].join('\n')
}

function runClaude(text: string): Promise<{ sessions: { id: string; title: string; status: string }[] }> {
  return new Promise((resolve, reject) => {
    // No tools: a pure writing call. Runs from home so no project settings apply.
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
        resolve(typeof res.structured_output === 'object' && res.structured_output ? res.structured_output : JSON.parse(res.result))
      } catch (e) {
        reject(new Error(`Writing titles failed (exit ${code}): ${oneLine(err || (e as Error).message).slice(0, 200)}`))
      }
    })
  })
}

let inflight: Promise<void> | null = null
let lastFail = 0
export let titleError: string | null = null

/**
 * Writes text for sessions that are new or have a new turn, in the background, one call at a
 * time. Working sessions wait until their turn ends: their text would be stale at once.
 */
export function writePending(items: TitleInput[], latestOf: (key: string) => string | undefined, onDone: () => void): void {
  if (inflight || Date.now() - lastFail < RETRY_MS) return
  const s = load()
  const pending = items.filter((i) => !i.working && s.auto[i.key]?.sig !== i.sig).slice(0, BATCH)
  if (!pending.length) return
  const batch = pending.map((i) => ({ ...i, latest: latestOf(i.key) }))
  inflight = runClaude(prompt(batch))
    .then((res) => {
      const fresh = load()
      let written = 0
      for (const r of res.sessions ?? []) {
        const item = batch[Number(r.id)]
        if (!item) continue
        const source = `${item.title} ${item.intent ?? ''} ${item.detail} ${item.latest ?? ''}`
        let title = plain(r.title).replace(/[.。]$/, '').slice(0, 90)
        let status = plain(r.status).slice(0, 160)
        // A ticket or MR the session never mentioned is made up: drop that text.
        if (!refsOk(title, source)) title = ''
        if (!refsOk(status, source)) status = ''
        fresh.auto[item.key] = { sig: item.sig, title: title || fresh.auto[item.key]?.title || '', status }
        written++
      }
      save(fresh)
      titleError = null
      if (!written) lastFail = Date.now()
    })
    .catch((e) => {
      lastFail = Date.now()
      titleError = (e as Error).message
    })
    .finally(() => {
      inflight = null
      onDone()
    })
}
