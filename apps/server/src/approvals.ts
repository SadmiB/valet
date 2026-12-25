// How the merge requests an inbox session is about are doing (approved, open threads, pipeline,
// conflicts), asked from GitLab in the background, so the inbox never waits for it. Approved means: someone approved it and no more
// approvals are needed. (GitLab also says "approved" when a project needs none; that does not count.)
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

export interface MrState {
  approved: boolean
  by: string[]
  /** opened, merged, closed or locked. */
  state: string
  draft: boolean
  /** Threads that still have to be resolved. */
  threads: number
  /** Status of the newest pipeline, e.g. success, failed, running. */
  pipeline?: string
  conflicts: boolean
}

const LINK = /^https:\/\/gitlab\.com\/(.+?)\/-\/merge_requests\/(\d+)/
const known = new Map<string, { at: number; value?: MrState }>()
// An open MR can change any time; a merged or closed one hardly does.
const OPEN_MS = 2 * 60_000
const DONE_MS = 60 * 60_000
// GitLab limits how much one query may ask: 250 points, and an MR costs about 16.
const PER_REQUEST = 10
let busy = false

const keyOf = (url: string) => LINK.exec(url)?.[0]
const stale = (key: string) => {
  const hit = known.get(key)
  return !hit || Date.now() - hit.at > (hit.value && hit.value.state !== 'opened' ? DONE_MS : OPEN_MS)
}

async function ask(keys: string[]): Promise<void> {
  const parts = keys.map((k, n) => {
    const [, project, iid] = LINK.exec(k)!
    return `m${n}: project(fullPath: ${JSON.stringify(project)}) { mergeRequest(iid: "${iid}") { state draft approved conflicts approvedBy { nodes { username } } resolvableDiscussionsCount resolvedDiscussionsCount headPipeline { status } } }`
  })
  let data: any = {}
  try {
    const { stdout } = await run('glab', ['api', 'graphql', '-f', `query=query { ${parts.join(' ')} }`], { timeout: 30_000, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024 })
    data = JSON.parse(stdout).data ?? {}
  } catch (err) {
    // Keep what was known and try again later.
    console.error(`Approvals: ${(err as Error).message.replace(/\s+/g, ' ').slice(-300)}`)
  }
  keys.forEach((k, n) => {
    const mr = data[`m${n}`]?.mergeRequest
    const by: string[] = (mr?.approvedBy?.nodes ?? []).map((u: any) => u.username)
    const value = mr && {
      approved: !!mr.approved && by.length > 0,
      by,
      state: mr.state,
      draft: !!mr.draft,
      threads: Math.max(0, (mr.resolvableDiscussionsCount ?? 0) - (mr.resolvedDiscussionsCount ?? 0)),
      pipeline: mr.headPipeline?.status?.toLowerCase(),
      conflicts: !!mr.conflicts,
    }
    known.set(k, { at: Date.now(), value: value ?? known.get(k)?.value })
  })
}

/** What is known now about these MRs (by URL). Anything old or new is looked up in the background. */
export function approvalsOf(urls: string[]): Map<string, MrState> {
  const keys = [...new Set(urls.map(keyOf).filter((k): k is string => !!k))]
  const todo = keys.filter(stale)
  if (todo.length && !busy) {
    busy = true
    void (async () => {
      for (let n = 0; n < todo.length; n += PER_REQUEST) await ask(todo.slice(n, n + PER_REQUEST))
    })().finally(() => (busy = false))
  }
  return new Map(urls.flatMap((u) => (known.get(keyOf(u) ?? '')?.value ? [[u, known.get(keyOf(u)!)!.value!] as const] : [])))
}

/** After approving or merging in valet: ask again the next time the inbox loads. */
export function forgetApprovals(): void {
  for (const hit of known.values()) hit.at = 0
}
