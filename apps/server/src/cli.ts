// Shared helper for driving the claude CLI.
import { spawn } from 'node:child_process'

/**
 * Runs a claude command and resolves with its output when the process exits. Not when its
 * output pipes close: `claude --bg` can leave a daemon holding them open long after it returns.
 */
export function untilExit(args: string[], cwd: string, timeoutMs: number): Promise<string> {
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
