import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { REPO_ROOT, type RunInput } from './prompts.ts'
import { DEFAULT_HOST_URL, TICKET_HINT } from './settings.ts'
import { hostAuth, hostLogin, installTool, packageManager, toolStatus, trackerAccess } from './tools.ts'
import { postFindings, reviewsOf } from './findings.ts'
import { autoStatus, setAuto } from './autoReview.ts'
import { cancelQueued, reviewsView, startReviews, type ReviewMode } from './reviewRuns.ts'
import { bus, continueRun, getRun, listRuns, startRun, stopRun, type RunEvent } from './runs.ts'
import { listRepos } from './repos.ts'
import { getMyMrs, refreshMyMrs } from './myMrs.ts'
import { forgetApprovals } from './approvals.ts'
import { addressFeedback, finish, draftMr, history, listInbox, remove, renameItem, reply, restore, selfReview, stop } from './inbox.ts'
import { approve, merge, refresh, unapprove } from './reviews.ts'
import { renameDomain, resetAuto, setDomain } from './domains.ts'
import { disconnectLinear, getTodo, refresh as refreshTodo, ticketDetail, ticketText, type Mode } from './linear.ts'
import { finishLogin, startLogin } from './linearMcp.ts'

const PORT = Number(process.env.VALET_PORT ?? 4317)
const LOCAL_HOST = /^(localhost|127\.0\.0\.1)(:\d+)?$/

const app = new Hono()

// This server can run Claude with your permissions: accept only local callers.
// The Host check blocks DNS rebinding; the Origin check blocks other sites posting here.
app.use('/api/*', async (c, next) => {
  const host = c.req.header('host') ?? ''
  if (!LOCAL_HOST.test(host)) return c.text('Forbidden host', 403)
  const origin = c.req.header('origin')
  if (origin && !LOCAL_HOST.test(new URL(origin).host)) return c.text('Forbidden origin', 403)
  await next()
})

app.get('/api/runs', (c) => c.json(listRuns()))

// --- Setup: tools and access ----------------------------------------------
// No platform configuration: Claude picks the tracker, repo and git host per ticket.
// Setup only shows whether each platform is reachable, so a missing login shows up before a run.

const fail = (c: any, err: unknown, code = 400) => c.json({ error: (err as Error).message }, code)

app.get('/api/setup', async (c) =>
  c.json({ ticketHint: TICKET_HINT, packageManager: await packageManager(), tools: await toolStatus() }),
)

app.post('/api/tools/:id/install', async (c) => c.json(await installTool(c.req.param('id'))))

app.get('/api/access', async (c) => {
  const fresh = c.req.query('fresh') === '1'
  const [gitlab, github] = await Promise.all([hostAuth('gitlab', DEFAULT_HOST_URL.gitlab), hostAuth('github', DEFAULT_HOST_URL.github)])
  const [linear, jira] = await Promise.all([trackerAccess('linear', gitlab, fresh), trackerAccess('jira', gitlab, fresh)])
  return c.json({ gitlab, github, linear, jira })
})

// The token goes straight to the CLI's own credential store on stdin; valet never saves or logs it.
app.post('/api/access/:host/login', async (c) => {
  const host = c.req.param('host')
  if (host !== 'gitlab' && host !== 'github') return c.json({ error: 'Unknown host' }, 404)
  const { token } = (await c.req.json().catch(() => ({}))) as { token?: string }
  if (!token?.trim()) return c.json({ error: 'Paste a personal access token.' }, 400)
  return c.json(await hostLogin(host, DEFAULT_HOST_URL[host], token))
})

// --- Inbox: every Claude session and valet run, sorted by who needs you ------

app.get('/api/inbox', async (c) => c.json(await listInbox()))

app.post('/api/inbox/dismiss', async (c) => {
  const { entries } = (await c.req.json().catch(() => ({}))) as { entries?: { key: string; sig: string }[] }
  if (!Array.isArray(entries)) return c.json({ error: 'entries is required' }, 400)
  try {
    const errors = await finish(entries)
    return c.json({ ...(await listInbox()), closeErrors: errors })
  } catch (err) {
    return fail(c, err)
  }
})

app.get('/api/inbox/history', async (c) => {
  try {
    return c.json(await history(c.req.query('key') ?? ''))
  } catch (err) {
    return fail(c, err, 404)
  }
})

// What a review session found, and posting the findings you picked on the MR.
app.get('/api/inbox/findings', async (c) => {
  try {
    return c.json({ reviews: await reviewsOf(c.req.query('key') ?? '') })
  } catch (err) {
    return fail(c, err)
  }
})

app.post('/api/inbox/findings/post', async (c) => {
  try {
    const { key, items } = (await c.req.json()) as { key?: string; items?: { id: string; comment: string }[] }
    if (!key || !Array.isArray(items) || !items.length) return c.json({ error: 'Pick at least one finding.' }, 400)
    if (items.some((i) => typeof i?.id !== 'string' || typeof i?.comment !== 'string')) return c.json({ error: 'Each finding needs its id and comment.' }, 400)
    const res = await postFindings(key, items)
    return c.json({ ...res, reviews: await reviewsOf(key) })
  } catch (err) {
    return fail(c, err)
  }
})

// Actions on a session. Each one is something you clicked: valet never acts on a session by itself.
app.post('/api/inbox/reply', async (c) => {
  try {
    const { key, message, interrupt, asked } = (await c.req.json()) as { key?: string; message?: string; interrupt?: boolean; asked?: string }
    await reply(key ?? '', message ?? '', interrupt === true, asked)
    return c.json(await listInbox())
  } catch (err) {
    return fail(c, err)
  }
})

app.post('/api/inbox/remove', async (c) => {
  try {
    const { key } = (await c.req.json()) as { key?: string }
    await remove(key ?? '')
    return c.json(await listInbox())
  } catch (err) {
    return fail(c, err)
  }
})

app.post('/api/inbox/self-review', async (c) => {
  try {
    const { key, mr } = (await c.req.json()) as { key?: string; mr?: string }
    await selfReview(key ?? '', mr ?? '')
    return c.json(await listInbox())
  } catch (err) {
    return fail(c, err)
  }
})

app.post('/api/inbox/stop', async (c) => {
  try {
    const { key } = (await c.req.json()) as { key?: string }
    await stop(key ?? '')
    return c.json(await listInbox())
  } catch (err) {
    return fail(c, err)
  }
})

app.post('/api/inbox/feedback', async (c) => {
  try {
    const { key, mr } = (await c.req.json()) as { key?: string; mr?: string }
    await addressFeedback(key ?? '', mr ?? '')
    return c.json(await listInbox())
  } catch (err) {
    return fail(c, err)
  }
})

app.post('/api/inbox/draft-mr', async (c) => {
  try {
    const { key } = (await c.req.json()) as { key?: string }
    await draftMr(key ?? '')
    return c.json(await listInbox())
  } catch (err) {
    return fail(c, err)
  }
})

// --- Reviews: open MRs where you are a reviewer -----------------------------

const reviewsPage = () => ({ ...reviewsView(), auto: autoStatus() })

app.get('/api/reviews', (c) => c.json(reviewsPage()))

// The MRs you wrote.
app.get('/api/my-mrs', (c) => c.json(getMyMrs()))
app.post('/api/my-mrs/refresh', async (c) => {
  await refreshMyMrs()
  return c.json(getMyMrs())
})

app.post('/api/reviews/refresh', async (c) => {
  await refresh()
  return c.json(reviewsPage())
})

/** Starts read-only review work on one MR or many: a review, a check of your threads, or an approval check. */
app.post('/api/reviews/start', async (c) => {
  try {
    const { keys, mode } = (await c.req.json()) as { keys?: string[]; mode?: ReviewMode }
    if (!Array.isArray(keys) || !keys.length) return c.json({ error: 'Pick at least one MR.' }, 400)
    if (!['review', 'threads', 'auto', 'approval'].includes(mode ?? '')) return c.json({ error: 'Unknown mode' }, 400)
    const started = startReviews(keys, mode!)
    return c.json({ ...reviewsPage(), ...started }, 201)
  } catch (err) {
    return fail(c, err)
  }
})

/** Turns auto review on or off, or changes its daily limit. */
app.post('/api/reviews/auto', async (c) => {
  try {
    const { enabled, perDay } = (await c.req.json()) as { enabled?: boolean; perDay?: number }
    await setAuto({ enabled: typeof enabled === 'boolean' ? enabled : undefined, perDay })
    return c.json(reviewsPage())
  } catch (err) {
    return fail(c, err)
  }
})

app.post('/api/reviews/cancel-queued', (c) => c.json({ cancelled: cancelQueued(), ...reviewsPage() }))

// --- My Todo: Linear issues assigned to you ------------------------------------------

app.get('/api/todo', async (c) => c.json(await getTodo()))

app.post('/api/todo/refresh', async (c) => {
  await refreshTodo()
  return c.json(await getTodo())
})

app.get('/api/todo/:id/detail', async (c) => {
  try {
    return c.json(await ticketDetail(c.req.param('id')))
  } catch (err) {
    return fail(c, err)
  }
})

// Sign in to Linear: the browser opens the returned page, and Linear sends it back to /callback.
app.post('/api/todo/connect', async (c) => {
  try {
    return c.json({ url: await startLogin() })
  } catch (err) {
    return fail(c, err)
  }
})

app.get('/api/todo/callback', async (c) => {
  try {
    await finishLogin({ code: c.req.query('code'), state: c.req.query('state'), error: c.req.query('error') })
    void refreshTodo()
    return c.redirect('/?view=todo')
  } catch (err) {
    return c.redirect(`/?view=todo&error=${encodeURIComponent((err as Error).message)}`)
  }
})

app.post('/api/todo/disconnect', async (c) => {
  await disconnectLinear()
  return c.json(await getTodo())
})

/** Starts work on a ticket: ship (draft MR), plan (ship dry run) or investigate (read-only). */
app.post('/api/todo/start', async (c) => {
  try {
    const { identifier, mode, model, effort, repo } = (await c.req.json()) as { identifier?: string; mode?: Mode; model?: string; effort?: string; repo?: string }
    if (!identifier) return c.json({ error: 'identifier is required' }, 400)
    const context = await ticketText(identifier)
    const common = { model: model || undefined, effort: effort || undefined, repo: repo || undefined, context }
    const input: RunInput =
      mode === 'investigate'
        ? {
            ...common,
            kind: 'task',
            task: [
              `Investigate ${identifier}: ${context.split('\n')[0].replace(/^# [^:]+: /, '')}`,
              'Read the ticket below, find the repo(s) and code it concerns, and report: what is asked, where it lives in the code, options with trade-offs, a recommended plan with an estimate, and open questions for the ticket owner.',
              'This is read-only: do not change files, push, or post anything to Linear or GitLab.',
            ].join('\n'),
          }
        : { ...common, kind: 'ship', ticket: identifier, dryRun: mode === 'plan' }
    const run = startRun(input)
    return c.json({ id: run.id }, 201)
  } catch (err) {
    return fail(c, err)
  }
})

// Approve, revoke or merge on GitLab. The UI confirms first; each is pinned to the commit you saw.
app.post('/api/reviews/:action{approve|unapprove|merge}', async (c) => {
  try {
    const { key, sha } = (await c.req.json()) as { key?: string; sha?: string }
    if (!key) return c.json({ error: 'key is required' }, 400)
    if (sha !== undefined && !/^[0-9a-f]{40}$/.test(sha)) return c.json({ error: 'sha is not a commit id' }, 400)
    const action = c.req.param('action')
    const done = action === 'approve' ? await approve(key, sha) : action === 'unapprove' ? await unapprove(key) : await merge(key, sha)
    forgetApprovals()
    return c.json({ ...reviewsPage(), done: done ?? action })
  } catch (err) {
    return fail(c, err)
  }
})

// Domains: move a session, rename a domain, or let the model sort everything again.
// Your own title for a session; an empty one goes back to the written title.
app.post('/api/inbox/title', async (c) => {
  try {
    const { key, title } = (await c.req.json()) as { key?: string; title?: string }
    if (!key) return c.json({ error: 'key is required' }, 400)
    renameItem(key, title ?? '')
    return c.json(await listInbox())
  } catch (err) {
    return fail(c, err)
  }
})

app.post('/api/inbox/domain', async (c) => {
  try {
    const { key, domain } = (await c.req.json()) as { key?: string; domain?: string }
    if (!key) return c.json({ error: 'key is required' }, 400)
    setDomain(key, domain ?? '')
    return c.json(await listInbox())
  } catch (err) {
    return fail(c, err)
  }
})

app.post('/api/inbox/domains/rename', async (c) => {
  try {
    const { from, to } = (await c.req.json()) as { from?: string; to?: string }
    if (!from) return c.json({ error: 'from is required' }, 400)
    renameDomain(from, to ?? '')
    return c.json(await listInbox())
  } catch (err) {
    return fail(c, err)
  }
})

app.post('/api/inbox/domains/resort', async (c) => {
  resetAuto()
  return c.json(await listInbox())
})

app.post('/api/inbox/restore', async (c) => {
  const { key } = (await c.req.json().catch(() => ({}))) as { key?: string }
  if (typeof key !== 'string') return c.json({ error: 'key is required' }, 400)
  restore(key)
  return c.json(await listInbox())
})

app.get('/api/runs/:id', (c) => {
  const run = getRun(c.req.param('id'))
  return run ? c.json(run) : c.json({ error: 'Not found' }, 404)
})

app.post('/api/runs', async (c) => {
  try {
    const input = (await c.req.json()) as RunInput
    const run = startRun(input)
    return c.json({ id: run.id }, 201)
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400)
  }
})

app.get('/api/repos', (c) => c.json(listRepos()))

app.post('/api/runs/:id/continue', async (c) => {
  try {
    const { message } = (await c.req.json()) as { message?: string }
    const run = continueRun(c.req.param('id'), message ?? '')
    return c.json({ id: run.id })
  } catch (err) {
    return fail(c, err)
  }
})

app.post('/api/runs/:id/stop', (c) =>
  stopRun(c.req.param('id')) ? c.json({ ok: true }) : c.json({ error: 'Not running' }, 409),
)

// Live events: replays what happened so far, then streams new events until the run ends.
app.get('/api/runs/:id/events', (c) => {
  const id = c.req.param('id')
  const run = getRun(id)
  if (!run) return c.json({ error: 'Not found' }, 404)
  return streamSSE(c, async (stream) => {
    for (const ev of run.events) await stream.writeSSE({ event: 'run', data: JSON.stringify(ev) })
    if (run.status !== 'running' && run.status !== 'queued') {
      await stream.writeSSE({ event: 'end', data: run.status })
      return
    }
    await new Promise<void>((resolve) => {
      const onEvent = (ev: RunEvent) => void stream.writeSSE({ event: 'run', data: JSON.stringify(ev) })
      const onEnd = () => {
        void stream.writeSSE({ event: 'end', data: run.status }).finally(cleanup)
      }
      const cleanup = () => {
        bus.off(id, onEvent)
        bus.off(`${id}:end`, onEnd)
        resolve()
      }
      bus.on(id, onEvent)
      bus.once(`${id}:end`, onEnd)
      stream.onAbort(cleanup)
    })
  })
})

// Built web UI (pnpm start). In dev, Vite serves the UI and proxies /api here.
const WEB_DIST = path.join(REPO_ROOT, 'apps/web/dist')
if (existsSync(WEB_DIST)) {
  const root = path.relative(process.cwd(), WEB_DIST)
  // Each build renames its assets and deletes the old ones. A cached index.html would then load
  // scripts that no longer exist (a blank page), so the page is never cached; the hashed assets
  // are immutable and can be cached for good.
  app.use('/*', async (c, next) => {
    await next()
    if (c.req.path.startsWith('/api/')) return
    c.header('Cache-Control', c.req.path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache, no-store, must-revalidate')
  })
  app.use('/*', serveStatic({ root }))
  // A missing asset must 404, not fall through to index.html: the browser would get HTML where it
  // expects a script and silently refuse it.
  app.get('/assets/*', (c) => c.text('Not found', 404))
  app.get('*', serveStatic({ path: path.join(root, 'index.html') }))
}

serve({ fetch: app.fetch, port: PORT, hostname: '127.0.0.1' }, () => {
  console.log(`valet listening on http://127.0.0.1:${PORT}`)
})
