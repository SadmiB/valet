import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { api, needsSetup, type SetupData } from './api.ts'
import { SetupView } from './Setup.tsx'
import { ChatView } from './Chat.tsx'
import { InboxView, useInbox } from './Inbox.tsx'
import { ReviewsView, useReviews } from './Reviews.tsx'
import { TodoView, useTodo } from './Todo.tsx'
import { ThemeToggle } from './Theme.tsx'
import { buildLinkContext, LinkCtx, Markdown } from './Markdown.tsx'

type Kind = 'review' | 'ship' | 'task'
type Status = 'queued' | 'running' | 'done' | 'failed' | 'stopped'

interface RunEvent {
  at: string
  type: 'status' | 'user' | 'text' | 'tool' | 'tool_result' | 'result' | 'stderr'
  text: string
}

interface RunSummary {
  id: string
  title: string
  status: Status
  startedAt: string
  endedAt?: string
  sessionId?: string
  costUsd?: number
  cwd: string
  input: { kind: Kind }
  /** Set when the run is a Claude background session; it then lives in the inbox. */
  background?: { id: string; sessionId?: string }
}

const AUTO_REPO = 'auto: Claude finds it'

function time(iso: string) {
  return new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

export function App() {
  const [runs, setRuns] = useState<RunSummary[]>([])
  // 'inbox' (home), null (chat), 'form', 'setup', or a run id.
  const [selected, setSelected] = useState<string | null>('inbox')
  // The inbox item to show when a background run hands over to its Claude session.
  const [focusKey, setFocusKey] = useState<{ key: string; at: number } | null>(null)
  const openSession = useCallback((sessionId: string) => {
    setFocusKey({ key: `claude:${sessionId}`, at: Date.now() })
    setSelected('inbox')
  }, [])
  const inbox = useInbox()
  const reviews = useReviews()
  const todo = useTodo()
  // Tickets you could pick up now: in progress or to do (not backlog).
  const todoCount = todo.data?.items.filter((i) => i.state.type === 'started' || i.state.type === 'unstarted').length ?? 0
  const wide = selected === 'inbox' || selected === 'reviews' || selected === 'todo'
  // MR and ticket refs in any rendered text resolve against every URL valet has seen.
  const reviewUrls = useMemo(() => reviews.data?.items.map((m) => m.url) ?? [], [reviews.data])
  const linkCtx = useMemo(
    () =>
      buildLinkContext(
        // Your Linear tickets come first, so their workspace wins for ticket links.
        [...(todo.data?.items.map((t) => t.url) ?? []), ...(inbox.data?.items.flatMap((i) => i.links.map((l) => l.href)) ?? []), ...reviewUrls],
        inbox.data?.items.flatMap((i) => [i.intent ?? '', i.detail]) ?? [],
      ),
    [inbox.data, reviewUrls, todo.data],
  )
  const [setup, setSetup] = useState<SetupData | null>(null)

  const refresh = useCallback(() => api<RunSummary[]>('/api/runs').then(setRuns).catch(() => {}), [])
  const loadSetup = useCallback(() => api<SetupData>('/api/setup').then((d) => (setSetup(d), d)), [])
  useEffect(() => {
    // First launch, or something needed is missing: open Setup before anything else.
    loadSetup().then((d) => needsSetup(d) && setSelected('setup')).catch(() => {})
  }, [loadSetup])
  const setupWarn = setup && needsSetup(setup)

  // Poll faster while something is queued or running, so chat chips stay current.
  const live = runs.some((r) => r.status === 'running' || r.status === 'queued')
  useEffect(() => {
    refresh()
    const t = setInterval(refresh, live ? 2000 : 5000)
    return () => clearInterval(t)
  }, [refresh, live])

  return (
    <div className={`layout ${wide ? 'slim' : ''}`}>
      <aside>
        <h1>
          <img className="logo" src="/logo-mark.png" alt="" width="32" height="32" />
          valet <span>hand over a ticket, get back an MR</span>
        </h1>
        <button className={`new ${selected === 'inbox' ? 'on' : ''}`} onClick={() => setSelected('inbox')}>
          Inbox{inbox.data?.needsYou ? <span className="badge">{inbox.data.needsYou}</span> : null}
        </button>
        <button className={`new ${selected === 'todo' ? 'on' : ''}`} onClick={() => setSelected('todo')}>
          My Todo{todoCount ? <span className="badge quiet">{todoCount}</span> : null}
        </button>
        <button className={`new ${selected === 'reviews' ? 'on' : ''}`} onClick={() => setSelected('reviews')}>
          Reviews{reviews.data?.needsYou ? <span className="badge">{reviews.data.needsYou}</span> : null}
        </button>
        <button className={`new ${selected === null ? 'on' : ''}`} onClick={() => setSelected(null)}>
          New task
        </button>
        <ThemeToggle />
        <button className={`settings-link ${selected === 'setup' ? 'on' : ''} ${setupWarn ? 'warn' : ''}`} onClick={() => setSelected('setup')}>
          ⚙ Setup{setupWarn ? ': needs attention' : ''}
        </button>
        {/* On the two-pane screens the sidebar shrinks to give the panes room (runs are in the inbox). */}
        {!wide && <ul className="runs">
          {runs.map((r) => (
            <li key={r.id} className={r.id === selected ? 'active' : ''} onClick={() => setSelected(r.id)}>
              <span className={`dot ${r.status}`} />
              <div>
                <div className="title">{r.title}</div>
                <div className="meta">
                  {r.input.kind} · {time(r.startedAt)}
                </div>
              </div>
            </li>
          ))}
          {runs.length === 0 && <li className="empty">No runs yet</li>}
        </ul>}
      </aside>
      <main>
        <LinkCtx.Provider value={linkCtx}>
        {selected === 'setup' ? (
          setup && <SetupView data={setup} onChange={loadSetup} />
        ) : selected === 'todo' ? (
          <TodoView data={todo.data} onData={todo.set} onOpenRun={setSelected} />
        ) : selected === 'reviews' ? (
          <ReviewsView data={reviews.data} onData={reviews.set} onOpenRun={setSelected} />
        ) : selected === 'inbox' ? (
          <InboxView data={inbox.data} onData={inbox.set} onOpenRun={setSelected} renderRun={(id) => <RunView key={id} id={id} onChange={refresh} onOpenSession={openSession} />} extraUrls={reviewUrls} focusKey={focusKey} />
        ) : selected === 'form' ? (
          <NewRun
            setup={setup}
            onStarted={(id) => {
              refresh()
              setSelected(id)
            }}
          />
        ) : selected ? (
          <RunView key={selected} id={selected} onChange={refresh} onOpenSession={openSession} />
        ) : (
          <ChatView setup={setup} runs={runs} onOpenRun={setSelected} onOpenForm={() => setSelected('form')} onRunsChanged={refresh} />
        )}
        </LinkCtx.Provider>
      </main>
    </div>
  )
}

function NewRun({ setup, onStarted }: { setup: SetupData | null; onStarted: (id: string) => void }) {
  const [kind, setKind] = useState<Kind>('review')
  const [form, setForm] = useState<Record<string, string | boolean>>({ repo: '', dryRun: true })
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const set = (k: string) => (e: { target: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement }) =>
    setForm((f) => ({ ...f, [k]: e.target.type === 'checkbox' ? (e.target as HTMLInputElement).checked : e.target.value }))

  async function submit(e: FormEvent) {
    e.preventDefault()
    setError(null)
    setBusy(true)
    try {
      const { id } = await api<{ id: string }>('/api/runs', { method: 'POST', body: JSON.stringify({ kind, ...form }) })
      onStarted(id)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="new-run" onSubmit={submit}>
      <div className="tabs">
        {(['review', 'ship', 'task'] as Kind[]).map((k) => (
          <button type="button" key={k} className={k === kind ? 'on' : ''} onClick={() => setKind(k)}>
            {k === 'review' ? 'Review MR' : k === 'ship' ? 'Ship ticket' : 'Quick task'}
          </button>
        ))}
      </div>

      {kind === 'review' && (
        <>
          <div className="hint">Review MR supports GitLab merge requests for now.</div>
          <label>
            Merge request
            <input required placeholder="peter-park/group/repo!123 or MR URL" value={String(form.mr ?? '')} onChange={set('mr')} />
          </label>
          <label>
            Profiles <small>optional: all, or e.g. security, terraform</small>
            <input placeholder="auto-picked" value={String(form.profiles ?? '')} onChange={set('profiles')} />
          </label>
          <label>
            Local clone <small>optional</small>
            <input placeholder={AUTO_REPO} value={String(form.repo ?? '')} onChange={set('repo')} />
          </label>
          <label className="check">
            <input type="checkbox" checked={!!form.post} onChange={set('post')} /> Stage findings as GitLab draft notes
          </label>
        </>
      )}

      {kind === 'ship' && (
        <>
          <label>
            Ticket <small>Linear, Jira, GitHub or GitLab issue: Claude finds where it lives</small>
            <input required placeholder={setup?.ticketHint ?? 'IN-123'} value={String(form.ticket ?? '')} onChange={set('ticket')} />
          </label>
          <label>
            Repo <small>optional</small>
            <input placeholder={AUTO_REPO} value={String(form.repo ?? '')} onChange={set('repo')} />
          </label>
          <label className="check">
            <input type="checkbox" checked={!!form.dryRun} onChange={set('dryRun')} /> Dry run (stop before touching the tracker or git host)
          </label>
        </>
      )}

      {kind === 'task' && (
        <>
          <label>
            Task
            <textarea required rows={5} placeholder="Fix the lint errors in apps/foo of the valet repo" value={String(form.task ?? '')} onChange={set('task')} />
          </label>
          <label>
            Repo <small>optional</small>
            <input placeholder={AUTO_REPO} value={String(form.repo ?? '')} onChange={set('repo')} />
          </label>
        </>
      )}

      {error && <div className="error">{error}</div>}
      <button className="go" disabled={busy}>
        {busy ? 'Starting...' : 'Start'}
      </button>
    </form>
  )
}

export function RunView({ id, onChange, onOpenSession }: { id: string; onChange: () => void; onOpenSession?: (sessionId: string) => void }) {
  const [run, setRun] = useState<RunSummary & { result?: string } | null>(null)
  const [events, setEvents] = useState<RunEvent[]>([])
  const [showTools, setShowTools] = useState(false)
  // Bumped after a reply, to reconnect the event stream (it closes when a turn ends).
  const [conn, setConn] = useState(0)
  const [reply, setReply] = useState('')
  const [replyError, setReplyError] = useState<string | null>(null)
  const bottom = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const load = () => api<RunSummary & { result?: string }>(`/api/runs/${id}`).then(setRun).catch(() => {})
    load()
    setEvents([])
    const es = new EventSource(`/api/runs/${id}/events`)
    es.addEventListener('run', (e) => {
      const ev = JSON.parse((e as MessageEvent).data) as RunEvent
      setEvents((evs) => [...evs, ev])
      if (ev.type === 'status') load() // queued -> running, session id, finish
    })
    es.addEventListener('end', () => {
      es.close()
      load()
      onChange()
    })
    return () => es.close()
  }, [id, onChange, conn])

  // A background run lives in the inbox as its Claude session: go there once it has started.
  const bgSession = run?.background?.sessionId
  useEffect(() => {
    if (bgSession && onOpenSession) onOpenSession(bgSession)
  }, [bgSession, onOpenSession])

  // Braces matter: newer browsers return a Promise from scrollIntoView, and React would call it as a cleanup.
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' })
  }, [events.length])

  if (!run) return <div className="loading">Loading...</div>
  if (run.background && onOpenSession) {
    return (
      <div className="loading">
        <p>Starting "{run.title}" as a Claude background session...</p>
        <p className="muted small">It opens in the inbox in a few seconds; reply to it there.</p>
        <ul className="muted small">
          {events.filter((e) => e.type === 'status').map((e, n) => (
            <li key={n}>{e.text}</li>
          ))}
        </ul>
      </div>
    )
  }

  async function stop() {
    await api(`/api/runs/${id}/stop`, { method: 'POST' }).catch(() => {})
    onChange()
  }

  async function sendReply(e: FormEvent) {
    e.preventDefault()
    setReplyError(null)
    try {
      await api(`/api/runs/${id}/continue`, { method: 'POST', body: JSON.stringify({ message: reply }) })
      setReply('')
      setConn((n) => n + 1)
      onChange()
    } catch (err) {
      setReplyError((err as Error).message)
    }
  }

  const visible = showTools ? events : events.filter((e) => e.type !== 'tool_result' && e.type !== 'stderr')
  // A workflow turn can end early ("still running") and resume when it finishes. A result is
  // final when no other result follows it before the next user reply.
  const finalResults = new Set<number>()
  visible.forEach((e, i) => {
    if (e.type !== 'result') return
    const next = visible.slice(i + 1).find((x) => x.type === 'result' || x.type === 'user')
    if (!next || next.type === 'user') finalResults.add(i)
  })
  const busy = run.status === 'running' || run.status === 'queued'

  return (
    <div className="run">
      <header>
        <div>
          <h2>{run.title}</h2>
          <div className="meta">
            <span className={`badge ${run.status}`}>{run.status}</span> {run.cwd}
            {run.costUsd != null && <> · ${run.costUsd.toFixed(2)}</>}
          </div>
        </div>
        <div className="actions">
          <label className="check">
            <input type="checkbox" checked={showTools} onChange={(e) => setShowTools(e.target.checked)} /> tool output
          </label>
          {busy && <button onClick={stop}>{run.status === 'queued' ? 'Remove from queue' : 'Stop'}</button>}
        </div>
      </header>
      {run.sessionId && (
        <div className="resume">
          Continue in a terminal: <code>cd {run.cwd} && claude --resume {run.sessionId}</code>
        </div>
      )}
      <div className="events">
        {run.status === 'queued' && <div className="ev status"><pre>Waiting for a free slot (runs start as others finish).</pre></div>}
        {visible.map((e, i) => (
          <div key={i} className={`ev ${e.type === 'result' && !finalResults.has(i) ? 'text' : e.type}`}>
            {/* Claude's words and your replies are markdown; tool calls, output and status stay monospace. */}
            {e.type === 'text' || e.type === 'result' || e.type === 'user' ? <Markdown text={e.text} /> : <pre>{e.text}</pre>}
          </div>
        ))}
        <div ref={bottom} />
      </div>
      {run.sessionId && !busy && (
        <form className="reply" onSubmit={sendReply}>
          <input placeholder="Reply to Claude in this run (continues the same session)" value={reply} onChange={(e) => setReply(e.target.value)} />
          <button className="go" disabled={!reply.trim()}>
            Send
          </button>
          {replyError && <div className="error small">{replyError}</div>}
        </form>
      )}
    </div>
  )
}
