// Adds a message to a Claude session that is still loaded, without stopping it: attaches to it
// (`claude attach`) in a private, invisible tmux, types the message, and detaches. Claude queues a
// message typed while it works, and picks it up at the next step or when the turn ends.
//
// Fixed rules, because typing into the wrong screen could answer a question for you:
//  - nothing is typed unless the screen shows Claude's empty message box (not a question, a
//    permission prompt, a menu or a half-written message);
//  - Enter is only pressed once the message is in that box;
//  - it only counts as sent when Claude has written it to the session's transcript.
import { execFile, spawn } from 'node:child_process'
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { findFile } from './transcript.ts'

const run = promisify(execFile)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

export const canDeliver = (process.env.PATH ?? '').split(':').some((d) => d && existsSync(path.join(d, 'tmux')))

/** Nothing was sent, so another way can be tried. */
export class NotSent extends Error {}

const RULE = /^─{10}/
const PROMPT = /^❯/

/** What is in Claude's message box; null when the screen shows something else. */
export function messageBox(screen: string): string | null {
  const lines = screen
    // A dim text in the box is a suggestion, not something typed.
    .replace(/\x1b\[2m[^\x1b]*/g, '')
    .replace(/\x1b\[[\d;:]*m/g, '')
    .split('\n')
  for (let end = lines.length - 1; end > 0; end--) {
    if (!RULE.test(lines[end])) continue
    let start = end - 1
    while (start >= 0 && !RULE.test(lines[start])) start--
    if (start < 0) return null
    const box = lines.slice(start + 1, end)
    if (!box.length || !PROMPT.test(box[0])) return null
    return box.join('\n').replace(PROMPT, '').replace(/\u00a0/g, ' ').trim()
  }
  return null
}

/** Whether the transcript, from this byte on, holds a new message typed by a person. */
function arrived(file: string, from: number): boolean {
  const size = statSync(file).size
  if (size <= from) return false
  const buf = Buffer.alloc(size - from)
  const fd = openSync(file, 'r')
  try {
    readSync(fd, buf, 0, buf.length, from)
  } finally {
    closeSync(fd)
  }
  return buf
    .toString('utf8')
    .split('\n')
    .some((line) => {
      try {
        const o = JSON.parse(line)
        if (o.type === 'queue-operation') return o.operation === 'enqueue' && !String(o.content ?? '').startsWith('<task-notification>')
        return o.type === 'user' && o.origin?.kind === 'human'
      } catch {
        return false
      }
    })
}

let count = 0

async function type(id: string, sessionId: string, message: string): Promise<void> {
  const file = findFile(sessionId)
  if (!file) throw new NotSent('This session has no transcript yet. Try again in a moment.')
  const socket = `valet-${process.pid}-${++count}`
  const tmux = (...args: string[]) => run('tmux', ['-L', socket, '-f', '/dev/null', ...args], { cwd: homedir(), timeout: 10_000 }).then((r) => r.stdout)
  const paste = (text: string) =>
    new Promise<void>((resolve, reject) => {
      const p = spawn('tmux', ['-L', socket, 'load-buffer', '-b', 'm', '-', ';', 'paste-buffer', '-d', '-p', '-b', 'm', '-t', 'a'], { stdio: ['pipe', 'ignore', 'ignore'] })
      p.on('error', reject)
      p.on('exit', (code) => (code ? reject(new Error('tmux did not take the text')) : resolve()))
      p.stdin.on('error', () => {})
      p.stdin.end(text)
    })
  const box = async () => messageBox(await tmux('capture-pane', '-e', '-p', '-t', 'a'))

  try {
    await tmux('new-session', '-d', '-s', 'a', '-x', '200', '-y', '60', 'claude', 'attach', id)
    let now: string | null = null
    let stable = 0
    // The box has to be there, and empty, twice in a row: the first drawing can still change.
    for (let i = 0; i < 32 && stable < 2; i++) {
      await sleep(250)
      now = await box()
      stable = now === '' ? stable + 1 : 0
    }
    if (stable < 2) {
      throw new NotSent(
        now ? 'There is a half-written message in this session (typed in a terminal). Send or clear it there first.' : 'Claude is showing something other than its message box, for example a question. Nothing was sent: look at the session again.',
      )
    }
    // In pieces, line by line: Claude folds a long paste into "pasted text" and trusts it less than your own words.
    // A leading ! would switch the box to shell commands: a space in front keeps it a message.
    // The space at the end closes the file suggestions a trailing @name would open.
    const lines = `${message.startsWith('!') ? ' ' : ''}${message} `.replace(/\r\n?/g, '\n').replace(/\t/g, '  ').replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '').split('\n')
    for (const [n, line] of lines.entries()) {
      if (n) await tmux('send-keys', '-t', 'a', 'C-j')
      const chars = [...line]
      for (let i = 0; i < chars.length; i += 400) await paste(chars.slice(i, i + 400).join(''))
    }
    let typed = false
    for (let i = 0; i < 20 && !typed; i++) {
      await sleep(150)
      typed = !!(await box())
    }
    if (!typed) {
      // Leave the box as it was found.
      for (let i = 0; i <= lines.length; i++) {
        await tmux('send-keys', '-t', 'a', 'C-u')
        await tmux('send-keys', '-t', 'a', 'BSpace')
      }
      throw new NotSent('The message did not reach the message box of the session. Nothing was sent.')
    }
    await sleep(200)
    const from = statSync(file).size
    await tmux('send-keys', '-t', 'a', 'Enter')
    for (let i = 0; i < 60; i++) {
      await sleep(200)
      if (arrived(file, from)) return
    }
    throw new Error('Claude did not confirm the message. Look at the conversation before you send it again.')
  } finally {
    // Closing the terminal only detaches: the session goes on.
    await tmux('kill-server').catch(() => {})
  }
}

// One at a time per session, in the order you sent them.
const lanes = new Map<string, Promise<unknown>>()

export function deliver(id: string, sessionId: string, message: string): Promise<void> {
  const mine = (lanes.get(id) ?? Promise.resolve()).catch(() => {}).then(() => type(id, sessionId, message))
  lanes.set(id, mine)
  mine.catch(() => {}).finally(() => lanes.get(id) === mine && lanes.delete(id))
  return mine
}
