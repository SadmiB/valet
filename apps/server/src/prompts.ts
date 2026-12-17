import { existsSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const WORKFLOWS = path.join(REPO_ROOT, '.claude/workflows')
const DEFAULT_CWD = path.join(homedir(), 'Workspace')

export type RunKind = 'review' | 'ship' | 'task'
export type Tracker = 'linear' | 'jira' | 'github' | 'gitlab'
export type Host = 'gitlab' | 'github'

// A ticketing system always comes paired with a git host.
export const PAIRS: { id: string; tracker: Tracker; host: Host; label: string }[] = [
  { id: 'linear+gitlab', tracker: 'linear', host: 'gitlab', label: 'Linear + GitLab' },
  { id: 'linear+github', tracker: 'linear', host: 'github', label: 'Linear + GitHub' },
  { id: 'github+github', tracker: 'github', host: 'github', label: 'GitHub Issues + GitHub' },
  { id: 'gitlab+gitlab', tracker: 'gitlab', host: 'gitlab', label: 'GitLab Issues + GitLab' },
  { id: 'jira+gitlab', tracker: 'jira', host: 'gitlab', label: 'Jira + GitLab' },
  { id: 'jira+github', tracker: 'jira', host: 'github', label: 'Jira + GitHub' },
]

export const TICKET_HINT: Record<Tracker, string> = {
  linear: 'IN-1234',
  jira: 'PROJ-123',
  github: '#42, owner/repo#42 or issue URL',
  gitlab: '#42, group/project#42 or issue URL',
}

const TICKET_RES: Record<Tracker, RegExp> = {
  linear: /^[A-Z][A-Z0-9]{1,9}-\d+$/,
  jira: /^[A-Z][A-Z0-9]{1,9}-\d+$/,
  github: /^#?\d+$|^[\w.-]+\/[\w.-]+#\d+$|^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+$/,
  gitlab: /^#?\d+$|^([\w.-]+\/)+[\w.-]+#\d+$|^https:\/\/gitlab\.com\/.+\/-\/(issues|work_items)\/\d+$/,
}

const SETTINGS_FILE = path.join(REPO_ROOT, 'data/settings.json')

export interface Settings {
  pair: string
}

export function getSettings(): Settings {
  try {
    const s = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8')) as Settings
    if (PAIRS.some((p) => p.id === s.pair)) return s
  } catch {
    /* no settings yet */
  }
  return { pair: PAIRS[0].id }
}

export function saveSettings(s: Settings): Settings {
  if (!PAIRS.some((p) => p.id === s.pair)) throw new Error(`Unknown platform pair: ${s.pair}`)
  mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true })
  writeFileSync(SETTINGS_FILE, JSON.stringify({ pair: s.pair }, null, 2))
  return { pair: s.pair }
}

export interface RunInput {
  kind: RunKind
  mr?: string
  profiles?: string
  post?: boolean
  ticket?: string
  pair?: string
  dryRun?: boolean
  repo?: string
  task?: string
}

export interface PreparedRun {
  title: string
  cwd: string
  prompt: string
}

// peter-park/<group>/<repo>!123 or a full GitLab MR URL
const MR_RE = /^([\w.-]+\/)+[\w.-]+!\d+$|^https:\/\/gitlab\.com\/.+\/-\/merge_requests\/\d+/

function checkRepo(repo: string | undefined, required: boolean): string | undefined {
  if (!repo) {
    if (required) throw new Error('A repo path is required.')
    return undefined
  }
  if (!path.isAbsolute(repo)) throw new Error('Repo must be an absolute path.')
  if (!existsSync(repo) || !statSync(repo).isDirectory()) throw new Error(`Repo not found: ${repo}`)
  return repo
}

function workflowPrompt(name: string, args: Record<string, unknown>, finish: string): string {
  return [
    `I explicitly ask you to run the ${name} workflow now.`,
    `Call the Workflow tool with scriptPath "${path.join(WORKFLOWS, `${name}.js`)}" and args ${JSON.stringify(args)}.`,
    'Wait for the workflow to finish before replying; do not end the turn while it is running.',
    finish,
  ].join('\n')
}

export function prepare(input: RunInput): PreparedRun {
  switch (input.kind) {
    case 'review': {
      const mr = input.mr?.trim()
      if (!mr || !MR_RE.test(mr)) throw new Error('MR must look like group/repo!123 or a GitLab MR URL.')
      const repo = checkRepo(input.repo?.trim(), false)
      const args: Record<string, unknown> = { mr }
      if (repo) args.repo = repo
      if (input.profiles?.trim()) {
        const p = input.profiles.trim()
        args.profiles = p === 'all' ? 'all' : p.split(/[\s,]+/).filter(Boolean)
      }
      if (input.post) args.post = true
      return {
        title: `Review ${mr}`,
        cwd: repo ?? DEFAULT_CWD,
        prompt: workflowPrompt('review-mr', args, 'Then reply with the verdict and a short list of the findings.'),
      }
    }
    case 'ship': {
      const pair = PAIRS.find((p) => p.id === (input.pair || getSettings().pair))
      if (!pair) throw new Error(`Unknown platform pair: ${input.pair}`)
      let ticket = input.ticket?.trim() ?? ''
      if (pair.tracker === 'linear' || pair.tracker === 'jira') ticket = ticket.toUpperCase()
      if (!ticket || !TICKET_RES[pair.tracker].test(ticket)) {
        throw new Error(`For ${pair.label}, the ticket must look like ${TICKET_HINT[pair.tracker]}.`)
      }
      const repo = checkRepo(input.repo?.trim(), true)!
      const args: Record<string, unknown> = { ticket, repo, tracker: pair.tracker, host: pair.host }
      if (input.dryRun) args.dryRun = true
      return {
        title: `Ship ${ticket} · ${pair.label}${input.dryRun ? ' (dry run)' : ''}`,
        cwd: repo,
        prompt: workflowPrompt('ship-ticket', args, `Then reply with the draft ${pair.host === 'github' ? 'PR' : 'MR'} link (if any) and what is still open.`),
      }
    }
    case 'task': {
      const task = input.task?.trim()
      if (!task) throw new Error('Describe the task.')
      const repo = checkRepo(input.repo?.trim(), true)!
      return {
        title: task.length > 60 ? `${task.slice(0, 57)}...` : task,
        cwd: repo,
        prompt: `${task}\n\nKeep the change small. Do not push, merge or post anything; finish with a short summary of what changed.`,
      }
    }
    default:
      throw new Error('Unknown run kind.')
  }
}
