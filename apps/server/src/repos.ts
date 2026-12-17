import { readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

export interface Repo {
  name: string
  path: string
  /** A linked worktree (its .git is a file), e.g. one ship-ticket created. Listed after main clones. */
  worktree: boolean
}

// Where to look for git clones, and how deep. VALET_REPO_ROOTS takes a colon-separated list.
const ROOTS = (process.env.VALET_REPO_ROOTS ?? path.join(homedir(), 'Workspace')).split(':').filter(Boolean)
const MAX_DEPTH = 3
const SKIP = new Set(['node_modules', '.git', '.claude', 'dist', 'build', 'vendor', '.venv', 'target', 'data'])

let cache: { at: number; repos: Repo[] } | undefined

/** 'clone' when .git is a folder, 'worktree' when it is a file, else undefined. */
function repoKind(dir: string): 'clone' | 'worktree' | undefined {
  try {
    return statSync(path.join(dir, '.git')).isDirectory() ? 'clone' : 'worktree'
  } catch {
    return undefined
  }
}

function scan(dir: string, depth: number, out: Repo[]) {
  const kind = repoKind(dir)
  if (kind) {
    out.push({ name: path.basename(dir), path: dir, worktree: kind === 'worktree' })
    return // don't descend into a repo: its subfolders are part of it
  }
  if (depth >= MAX_DEPTH) return
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  for (const e of entries) {
    if (e.startsWith('.') || SKIP.has(e)) continue
    const full = path.join(dir, e)
    try {
      if (statSync(full).isDirectory()) scan(full, depth + 1, out)
    } catch {
      /* unreadable */
    }
  }
}

/** Git clones under the repo roots, cached for a minute. */
export function listRepos(): Repo[] {
  if (cache && Date.now() - cache.at < 60_000) return cache.repos
  const out: Repo[] = []
  for (const root of ROOTS) scan(root, 0, out)
  out.sort((a, b) => Number(a.worktree) - Number(b.worktree) || a.name.localeCompare(b.name) || a.path.localeCompare(b.path))
  cache = { at: Date.now(), repos: out }
  return out
}

/** A repo named in free text ("ship IN-12 in platform-infra"), matched on whole words. Unique names only. */
export function repoNamedIn(text: string): string | undefined {
  const repos = listRepos().filter((r) => !r.worktree)
  const counts = new Map<string, number>()
  for (const r of repos) counts.set(r.name, (counts.get(r.name) ?? 0) + 1)
  const hits = repos.filter(
    (r) => counts.get(r.name) === 1 && r.name.length > 2 && new RegExp(`(^|[\\s,(])${r.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[\\s,.;:)!?])`, 'i').test(text),
  )
  // Prefer the longest name ("ai-monorepo" over "ai").
  return hits.sort((a, b) => b.name.length - a.name.length)[0]?.path
}
