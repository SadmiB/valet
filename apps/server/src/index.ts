import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { streamSSE } from 'hono/streaming'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { getSettings, PAIRS, REPO_ROOT, saveSettings, TICKET_HINT, type RunInput, type Settings } from './prompts.ts'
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

app.get('/api/platforms', (c) => c.json({ pairs: PAIRS, ticketHint: TICKET_HINT, settings: getSettings() }))

app.put('/api/settings', async (c) => {
  try {
    return c.json(saveSettings((await c.req.json()) as Settings))
  } catch (err) {
    return c.json({ error: (err as Error).message }, 400)
  }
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
