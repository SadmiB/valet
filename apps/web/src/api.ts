export type Tracker = 'linear' | 'jira' | 'github' | 'gitlab'
export type Host = 'gitlab' | 'github'

export interface Pair {
  id: string
  tracker: Tracker
  host: Host
  label: string
}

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

export interface ToolStatus {
  id: string
  name: string
  why: string
  installed: boolean
  version?: string
  needed: boolean
  installCommand?: string
  needsSudo: boolean
}

export interface SetupData {
  pairs: Pair[]
  ticketHint: Record<Tracker, string>
  defaultHostUrl: Record<Host, string>
  settings: Settings
  packageManager: string
  tools: ToolStatus[]
}

export interface AccessStatus {
  ok: boolean
  detail: string
}

export async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...init })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`)
  return body as T
}

export const pairLabel = (data: SetupData, p: Pick<Profile, 'tracker' | 'host'>) =>
  data.pairs.find((x) => x.tracker === p.tracker && x.host === p.host)?.label ?? `${p.tracker} + ${p.host}`

/** True when the app should open Setup first: no pairs yet, or a needed tool is missing. */
export const needsSetup = (data: SetupData) =>
  data.settings.profiles.length === 0 || data.tools.some((t) => t.needed && !t.installed)
