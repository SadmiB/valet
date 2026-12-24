import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import type { Host, Tracker } from './settings.ts'

const run = promisify(execFile)

export type PackageManager = 'brew' | 'dnf' | 'apt' | 'pacman' | 'none'
export type ToolId = 'git' | 'claude' | 'glab' | 'gh' | 'jq' | 'tmux'

interface ToolDef {
  id: ToolId
  name: string
  why: string
  versionArgs: string[]
  // Install command per package manager; "script" tools install without a package manager.
  install: Partial<Record<PackageManager, string[]>> & { script?: string }
}

export const TOOLS: ToolDef[] = [
  {
    id: 'git',
    name: 'git',
    why: 'Branches, worktrees and commits for every workflow',
    versionArgs: ['--version'],
    install: { brew: ['brew', 'install', 'git'], dnf: ['dnf', 'install', '-y', 'git'], apt: ['apt-get', 'install', '-y', 'git'], pacman: ['pacman', '-S', '--noconfirm', 'git'] },
  },
  {
    id: 'claude',
    name: 'Claude Code',
    why: 'Runs every workflow and quick task',
    versionArgs: ['--version'],
    install: { script: 'curl -fsSL https://claude.ai/install.sh | bash' },
  },
  {
    id: 'glab',
    name: 'GitLab CLI (glab)',
    why: 'Merge requests and issues on GitLab',
    versionArgs: ['--version'],
    install: { brew: ['brew', 'install', 'glab'], dnf: ['dnf', 'install', '-y', 'glab'], apt: ['apt-get', 'install', '-y', 'glab'], pacman: ['pacman', '-S', '--noconfirm', 'glab'] },
  },
  {
    id: 'gh',
    name: 'GitHub CLI (gh)',
    why: 'Pull requests and issues on GitHub',
    versionArgs: ['--version'],
    install: { brew: ['brew', 'install', 'gh'], dnf: ['dnf', 'install', '-y', 'gh'], apt: ['apt-get', 'install', '-y', 'gh'], pacman: ['pacman', '-S', '--noconfirm', 'github-cli'] },
  },
  {
    id: 'jq',
    name: 'jq',
    why: 'Builds JSON bodies when review-mr stages GitLab draft notes',
    versionArgs: ['--version'],
    install: { brew: ['brew', 'install', 'jq'], dnf: ['dnf', 'install', '-y', 'jq'], apt: ['apt-get', 'install', '-y', 'jq'], pacman: ['pacman', '-S', '--noconfirm', 'jq'] },
  },
  {
    id: 'tmux',
    name: 'tmux',
    why: 'Sends messages to a session while it works, without stopping it',
    versionArgs: ['-V'],
    install: { brew: ['brew', 'install', 'tmux'], dnf: ['dnf', 'install', '-y', 'tmux'], apt: ['apt-get', 'install', '-y', 'tmux'], pacman: ['pacman', '-S', '--noconfirm', 'tmux'] },
  },
]

async function has(cmd: string): Promise<boolean> {
  try {
    await run('sh', ['-c', `command -v ${cmd}`])
    return true
  } catch {
    return false
  }
}

let pmCache: PackageManager | undefined
export async function packageManager(): Promise<PackageManager> {
  if (pmCache) return pmCache
  for (const [cmd, pm] of [['brew', 'brew'], ['dnf', 'dnf'], ['apt-get', 'apt'], ['pacman', 'pacman']] as const) {
    if (await has(cmd)) return (pmCache = pm)
  }
  return (pmCache = 'none')
}

/**
 * git and Claude are required. The platform CLIs (glab, gh, jq) are recommended: which one a
 * run uses depends on the repo it lands in, and Claude can fall back to an MCP connector.
 */
export const REQUIRED_TOOLS = new Set<ToolId>(['git', 'claude'])

export interface ToolStatus {
  id: ToolId
  name: string
  why: string
  installed: boolean
  version?: string
  needed: boolean
  installCommand?: string
  needsSudo: boolean
}

export async function installCommand(def: ToolDef): Promise<{ argv?: string[]; shell?: string; needsSudo: boolean } | undefined> {
  if (def.install.script) return { shell: def.install.script, needsSudo: false }
  const pm = await packageManager()
  const argv = pm === 'none' ? undefined : def.install[pm]
  if (!argv) return undefined
  return { argv, needsSudo: pm !== 'brew' }
}

function display(cmd: { argv?: string[]; shell?: string; needsSudo: boolean }): string {
  return cmd.shell ?? `${cmd.needsSudo ? 'sudo ' : ''}${cmd.argv!.join(' ')}`
}

export async function toolStatus(): Promise<ToolStatus[]> {
  const need = REQUIRED_TOOLS
  return Promise.all(
    TOOLS.map(async (def) => {
      let version: string | undefined
      try {
        const { stdout } = await run(def.id, def.versionArgs, { timeout: 10_000 })
        version = stdout.trim().split('\n')[0]
      } catch {
        /* not installed */
      }
      const cmd = await installCommand(def)
      return {
        id: def.id,
        name: def.name,
        why: def.why,
        installed: version !== undefined,
        version,
        needed: need.has(def.id),
        installCommand: cmd ? display(cmd) : undefined,
        needsSudo: cmd?.needsSudo ?? false,
      }
    }),
  )
}

export interface InstallResult {
  ok: boolean
  output: string
  /** Set when the install needs a password: run this in a terminal instead. */
  terminalCommand?: string
}

/** Install one tool without a terminal. Uses sudo only when it needs no password. */
export async function installTool(id: string): Promise<InstallResult> {
  const def = TOOLS.find((t) => t.id === id)
  if (!def) return { ok: false, output: `Unknown tool: ${id}` }
  const cmd = await installCommand(def)
  if (!cmd) return { ok: false, output: 'No supported package manager found (brew, dnf, apt, pacman). Install it manually.' }

  let argv: string[]
  if (cmd.shell) argv = ['sh', '-c', cmd.shell]
  else if (cmd.needsSudo) {
    try {
      await run('sudo', ['-n', 'true'], { timeout: 5_000 })
    } catch {
      return { ok: false, output: 'This install needs your sudo password.', terminalCommand: display(cmd) }
    }
    argv = ['sudo', '-n', ...cmd.argv!]
  } else argv = cmd.argv!

  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.on('data', (d) => (output += d))
    child.stderr.on('data', (d) => (output += d))
    const timer = setTimeout(() => child.kill('SIGTERM'), 10 * 60_000)
    child.on('error', (err) => resolve({ ok: false, output: err.message }))
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ ok: code === 0, output: output.slice(-4000) })
    })
  })
}

// ---------------------------------------------------------------------------
// Platform access: CLI logins for git hosts, Claude connectors for trackers.
// ---------------------------------------------------------------------------

export interface AccessStatus {
  ok: boolean
  detail: string
}

const hostOf = (url: string) => url.replace(/^https?:\/\//, '').replace(/\/.*$/, '')

export async function hostAuth(host: Host, url: string): Promise<AccessStatus> {
  const cli = host === 'gitlab' ? 'glab' : 'gh'
  if (!(await has(cli))) return { ok: false, detail: `${cli} is not installed` }
  try {
    const { stdout, stderr } = await run(cli, ['auth', 'status', '--hostname', hostOf(url)], { timeout: 15_000 })
    const line = `${stdout}\n${stderr}`.split('\n').find((l) => /logged in/i.test(l))
    return { ok: true, detail: line?.replace(/^[\s✓]+/, '').trim() ?? 'Logged in' }
  } catch (err: any) {
    const text = `${err.stdout ?? ''}\n${err.stderr ?? ''}`.trim()
    return { ok: false, detail: text.split('\n').find(Boolean)?.trim() || 'Not logged in' }
  }
}

/** Log a CLI in with a personal access token, passed on stdin; valet never stores it. */
export async function hostLogin(host: Host, url: string, token: string): Promise<AccessStatus> {
  const cli = host === 'gitlab' ? 'glab' : 'gh'
  const args = host === 'gitlab'
    ? ['auth', 'login', '--hostname', hostOf(url), '--stdin']
    : ['auth', 'login', '--hostname', hostOf(url), '--with-token']
  return new Promise((resolve) => {
    const child = spawn(cli, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.on('data', (d) => (output += d))
    child.stderr.on('data', (d) => (output += d))
    child.on('error', (err) => resolve({ ok: false, detail: err.message }))
    child.on('close', async (code) => {
      if (code !== 0) return resolve({ ok: false, detail: output.trim().split('\n').pop() || `${cli} exited ${code}` })
      resolve(await hostAuth(host, url))
    })
    child.stdin.end(`${token.trim()}\n`)
  })
}

export interface Connector {
  name: string
  status: string
  connected: boolean
}

let connectorCache: { at: number; list: Connector[] } | undefined

/** Claude Code's MCP servers and claude.ai connectors, via `claude mcp list` (slow: health-checks each). */
export async function connectors(fresh = false): Promise<Connector[]> {
  if (!fresh && connectorCache && Date.now() - connectorCache.at < 5 * 60_000) return connectorCache.list
  const { stdout } = await run('claude', ['mcp', 'list'], { timeout: 90_000, maxBuffer: 4 * 1024 * 1024 })
  const list = stdout
    .split('\n')
    .map((l) => l.match(/^(.+?):\s.*\s-\s(.+)$/))
    .filter((m): m is RegExpMatchArray => !!m)
    .map((m) => ({ name: m[1].trim(), status: m[2].replace(/^[^\w]+/, '').trim(), connected: /connected/i.test(m[2]) && !/not|fail/i.test(m[2]) }))
  connectorCache = { at: Date.now(), list }
  return list
}

const TRACKER_CONNECTOR: Partial<Record<Tracker, RegExp>> = { linear: /linear/i, jira: /jira|atlassian/i }

export async function trackerAccess(tracker: Tracker, hostAccess: AccessStatus, fresh = false): Promise<AccessStatus> {
  // GitHub and GitLab issues go through the same CLI as the git host.
  if (tracker === 'github' || tracker === 'gitlab') return hostAccess
  const re = TRACKER_CONNECTOR[tracker]!
  let list: Connector[]
  try {
    list = await connectors(fresh)
  } catch (err) {
    return { ok: false, detail: `Could not list Claude connectors: ${(err as Error).message}` }
  }
  const match = list.filter((c) => re.test(c.name))
  if (!match.length) return { ok: false, detail: `No ${tracker} connector in Claude Code` }
  const good = match.find((c) => c.connected)
  return good ? { ok: true, detail: `${good.name}: ${good.status}` } : { ok: false, detail: `${match[0].name}: ${match[0].status}` }
}
