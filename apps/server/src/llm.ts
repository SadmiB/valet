// One writing call to Claude: text in, JSON out. No tools, and it runs from home so no project
// settings apply.
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'

export function askClaude<T>(text: string, model: string, schema: object, what: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = spawn('claude', ['-p', '--model', model, '--tools', '', '--output-format', 'json', '--json-schema', JSON.stringify(schema)], { cwd: homedir(), stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    // The prompt goes in through stdin: a batch of tickets can be longer than an argument may be.
    child.stdin.on('error', () => {})
    child.stdin.end(text)
    const timer = setTimeout(() => child.kill('SIGTERM'), 180_000)
    child.on('error', (e) => (clearTimeout(timer), reject(e)))
    child.on('exit', (code) => {
      clearTimeout(timer)
      try {
        const res = JSON.parse(out)
        if (res.is_error) throw new Error(String(res.result ?? 'error'))
        resolve(typeof res.structured_output === 'object' && res.structured_output ? res.structured_output : JSON.parse(res.result))
      } catch (e) {
        reject(new Error(`${what} failed (exit ${code}): ${(err || (e as Error).message).replace(/\s+/g, ' ').trim().slice(0, 200)}`))
      }
    })
  })
}
