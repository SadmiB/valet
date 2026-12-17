export interface ToolStatus {
  id: string
  name: string
  why: string
  installed: boolean
  version?: string
  /** Required (git, Claude); the platform CLIs are recommended. */
  needed: boolean
  installCommand?: string
  needsSudo: boolean
}

export interface SetupData {
  ticketHint: string
  packageManager: string
  tools: ToolStatus[]
}

export interface AccessStatus {
  ok: boolean
  detail: string
}

/** Which platforms Claude can reach right now: valet itself configures none of them. */
export interface AccessData {
  gitlab: AccessStatus
  github: AccessStatus
  linear: AccessStatus
  jira: AccessStatus
}

export async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...init })
  const body = await res.json().catch(() => ({}))
  // Keep extra fields (e.g. itemErrors) on the error for callers that show them.
  if (!res.ok) throw Object.assign(new Error(body.error ?? `HTTP ${res.status}`), body)
  return body as T
}

/** True when the app should open Setup first: git or Claude is missing. */
export const needsSetup = (data: SetupData) => data.tools.some((t) => t.needed && !t.installed)
