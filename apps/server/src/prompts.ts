import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { getProfile, pairLabel, REPO_ROOT, TICKET_HINT, TICKET_RES } from './settings.ts'

export { REPO_ROOT }
const WORKFLOWS = path.join(REPO_ROOT, '.claude/workflows')
const DEFAULT_CWD = path.join(homedir(), 'Workspace')

export type RunKind = 'review' | 'ship' | 'task'

export interface RunInput {
  kind: RunKind
  mr?: string
  profiles?: string
  post?: boolean
  ticket?: string
  profile?: string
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
const MR_RE = /^([\w.-]+\/)+[\w.-]+!\d+$|^https:\/\/[\w.-]+\/.+\/-\/merge_requests\/\d+/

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
      const profile = getProfile(input.profile)
      if (!profile) throw new Error('Set up a ticketing + git platform pair first (Setup > Platforms).')
      const label = pairLabel(profile)
      let ticket = input.ticket?.trim() ?? ''
      if (profile.tracker === 'linear' || profile.tracker === 'jira') ticket = ticket.toUpperCase()
      if (!ticket || !TICKET_RES[profile.tracker].test(ticket)) {
        throw new Error(`For ${label}, the ticket must look like ${TICKET_HINT[profile.tracker]}.`)
      }
      const repo = checkRepo(input.repo?.trim() || profile.repoRoot, true)!
      const args: Record<string, unknown> = { ticket, repo, tracker: profile.tracker, host: profile.host, hostUrl: profile.hostUrl }
      if (profile.trackerUrl) args.trackerUrl = profile.trackerUrl
      if (input.dryRun) args.dryRun = true
      return {
        title: `Ship ${ticket} · ${profile.name}${input.dryRun ? ' (dry run)' : ''}`,
        cwd: repo,
        prompt: workflowPrompt('ship-ticket', args, `Then reply with the draft ${profile.host === 'github' ? 'PR' : 'MR'} link (if any) and what is still open.`),
      }
    }
    case 'task': {
      const task = input.task?.trim()
      if (!task) throw new Error('Describe the task.')
      const repo = checkRepo(input.repo?.trim() || getProfile(input.profile)?.repoRoot, true)!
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
