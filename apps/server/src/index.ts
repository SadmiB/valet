import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { REPO_ROOT, type RunInput } from './prompts.ts'
import { DEFAULT_HOST_URL, deleteProfile, getProfile, getSettings, PAIRS, saveProfile, setDefaultProfile, TICKET_HINT, type Profile } from './settings.ts'
import { hostAuth, hostLogin, installTool, packageManager, toolStatus, trackerAccess } from './tools.ts'
import { bus, getRun, listRuns, startRun, stopRun, type RunEvent } from './runs.ts'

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

// --- Setup: tools and platform pairs -------------------------------------

const fail = (c: any, err: unknown, code = 400) => c.json({ error: (err as Error).message }, code)

app.get('/api/setup', async (c) => {
  const settings = getSettings()
  return c.json({
    pairs: PAIRS,
    ticketHint: TICKET_HINT,
    defaultHostUrl: DEFAULT_HOST_URL,
    settings,
    packageManager: await packageManager(),
    tools: await toolStatus(settings.profiles),
  })
})

app.post('/api/tools/:id/install', async (c) => c.json(await installTool(c.req.param('id'))))

app.post('/api/profiles', async (c) => {
  try {
    const body = (await c.req.json()) as Partial<Profile>
    return c.json(saveProfile({ ...body, id: undefined }), 201)
  } catch (err) {
    return fail(c, err)
  }
})

app.put('/api/profiles/:id', async (c) => {
  try {
    const body = (await c.req.json()) as Partial<Profile>
    return c.json(saveProfile({ ...body, id: c.req.param('id') }))
  } catch (err) {
    return fail(c, err)
  }
})

app.delete('/api/profiles/:id', (c) => c.json(deleteProfile(c.req.param('id'))))

app.put('/api/profiles/:id/default', (c) => {
  try {
    return c.json(setDefaultProfile(c.req.param('id')))
  } catch (err) {
    return fail(c, err)
  }
})

app.get('/api/profiles/:id/access', async (c) => {
  const p = getProfile(c.req.param('id'))
  if (!p || p.id !== c.req.param('id')) return c.json({ error: 'Not found' }, 404)
  const host = await hostAuth(p.host, p.hostUrl)
  const tracker = await trackerAccess(p.tracker, host, c.req.query('fresh') === '1')
  return c.json({ host, tracker })
})

// The token goes straight to the CLI's own credential store on stdin; valet never saves or logs it.
app.post('/api/profiles/:id/login', async (c) => {
  const p = getProfile(c.req.param('id'))
  if (!p || p.id !== c.req.param('id')) return c.json({ error: 'Not found' }, 404)
  const { token } = (await c.req.json().catch(() => ({}))) as { token?: string }
  if (!token?.trim()) return c.json({ error: 'Paste a personal access token.' }, 400)
  return c.json(await hostLogin(p.host, p.hostUrl, token))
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
    if (run.status !== 'running') {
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
  app.use('/*', serveStatic({ root }))
  app.get('*', serveStatic({ path: path.join(root, 'index.html') }))
}

serve({ fetch: app.fetch, port: PORT, hostname: '127.0.0.1' }, () => {
  console.log(`valet listening on http://127.0.0.1:${PORT}`)
})
