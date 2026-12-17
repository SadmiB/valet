import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const SETTINGS_FILE = path.join(REPO_ROOT, 'data/settings.json')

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

export const TICKET_RES: Record<Tracker, RegExp> = {
  linear: /^[A-Z][A-Z0-9]{1,9}-\d+$/,
  jira: /^[A-Z][A-Z0-9]{1,9}-\d+$/,
  github: /^#?\d+$|^[\w.-]+\/[\w.-]+#\d+$|^https:\/\/[\w.-]+\/[\w.-]+\/[\w.-]+\/issues\/\d+$/,
  gitlab: /^#?\d+$|^([\w.-]+\/)+[\w.-]+#\d+$|^https:\/\/[\w.-]+\/.+\/-\/(issues|work_items)\/\d+$/,
}

export const DEFAULT_HOST_URL: Record<Host, string> = { gitlab: 'https://gitlab.com', github: 'https://github.com' }

/** A named ticketing + git platform pair, e.g. "Peter Park: Linear + GitLab". */
export interface Profile {
  id: string
  name: string
  tracker: Tracker
  host: Host
  hostUrl: string
  trackerUrl?: string
  repoRoot?: string
}

export interface Settings {
  profiles: Profile[]
  defaultProfile?: string
}

export function pairLabel(p: Pick<Profile, 'tracker' | 'host'>): string {
  return PAIRS.find((x) => x.tracker === p.tracker && x.host === p.host)?.label ?? `${p.tracker} + ${p.host}`
}

export function getSettings(): Settings {
  let raw: any = {}
  try {
    raw = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8'))
  } catch {
    /* first run */
  }
  // Older settings held one {pair: "linear+gitlab"}: turn it into a profile.
  if (!raw.profiles && typeof raw.pair === 'string') {
    const pair = PAIRS.find((p) => p.id === raw.pair)
    if (pair) {
      const id = randomUUID()
      raw = { profiles: [{ id, name: pair.label, tracker: pair.tracker, host: pair.host, hostUrl: DEFAULT_HOST_URL[pair.host] }], defaultProfile: id }
      // Save the conversion once, so the new profile keeps a stable id across reads.
      write(raw as Settings)
    }
  }
  const profiles: Profile[] = Array.isArray(raw.profiles) ? raw.profiles : []
  const defaultProfile = profiles.some((p) => p.id === raw.defaultProfile) ? raw.defaultProfile : profiles[0]?.id
  return { profiles, defaultProfile }
}

function write(s: Settings): Settings {
  mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true })
  writeFileSync(SETTINGS_FILE, JSON.stringify(s, null, 2))
  return s
}

function cleanUrl(url: string | undefined, label: string): string | undefined {
  if (!url?.trim()) return undefined
  let u: URL
  try {
    u = new URL(url.trim())
  } catch {
    throw new Error(`${label} is not a valid URL.`)
  }
  if (u.protocol !== 'https:') throw new Error(`${label} must start with https://`)
  return `${u.protocol}//${u.host}`
}

/** Create (no id) or update a profile. */
export function saveProfile(input: Partial<Profile>): Settings {
  const s = getSettings()
  const name = input.name?.trim()
  if (!name) throw new Error('Give the pair a name.')
  const pair = PAIRS.find((p) => p.tracker === input.tracker && p.host === input.host)
  if (!pair) throw new Error('Pick one of the supported ticketing + git platform pairs.')
  const hostUrl = cleanUrl(input.hostUrl, 'Git host URL') ?? DEFAULT_HOST_URL[pair.host]
  const trackerUrl = pair.tracker === 'jira' ? cleanUrl(input.trackerUrl, 'Jira site URL') : undefined
  if (pair.tracker === 'jira' && !trackerUrl) throw new Error('Jira needs its site URL, e.g. https://yourcompany.atlassian.net')
  const repoRoot = input.repoRoot?.trim() || undefined
  if (repoRoot && (!path.isAbsolute(repoRoot) || !existsSync(repoRoot) || !statSync(repoRoot).isDirectory())) {
    throw new Error(`Default repo folder not found: ${repoRoot}`)
  }
  const profile: Profile = { id: input.id || randomUUID(), name, tracker: pair.tracker, host: pair.host, hostUrl, trackerUrl, repoRoot }
  const i = s.profiles.findIndex((p) => p.id === profile.id)
  if (input.id && i < 0) throw new Error('That pair no longer exists.')
  if (i >= 0) s.profiles[i] = profile
  else s.profiles.push(profile)
  s.defaultProfile ??= profile.id
  return write(s)
}

export function deleteProfile(id: string): Settings {
  const s = getSettings()
  s.profiles = s.profiles.filter((p) => p.id !== id)
  if (s.defaultProfile === id) s.defaultProfile = s.profiles[0]?.id
  return write(s)
}

export function setDefaultProfile(id: string): Settings {
  const s = getSettings()
  if (!s.profiles.some((p) => p.id === id)) throw new Error('Unknown pair.')
  s.defaultProfile = id
  return write(s)
}

export function getProfile(id: string | undefined): Profile | undefined {
  const s = getSettings()
  return s.profiles.find((p) => p.id === (id || s.defaultProfile))
}
