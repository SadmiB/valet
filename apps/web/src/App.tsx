import { SideSlot } from './Side.tsx'
import { kept, useKeep } from './keep.ts'
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { api, needsSetup, type SetupData } from './api.ts'
import { SetupView } from './Setup.tsx'
import { ChatView } from './Chat.tsx'
import { InboxView, useInbox } from './Inbox.tsx'
import { ReviewsView, useReviews } from './Reviews.tsx'
import { TodoView, useTodo } from './Todo.tsx'
import { MyMrsView, useMyMrs } from './MyMrs.tsx'
import { ThemeToggle } from './Theme.tsx'
import { CopyOnSelect, Dialogs } from './ui.tsx'
import { buildLinkContext, LinkCtx, Markdown } from './Markdown.tsx'

type Kind = 'review' | 'ship' | 'task' | 'chat' | 'check'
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

function time(iso: string) {
  return new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

// Linear's sign-in comes back to /?view=todo, with an error if it failed. Read it once, then tidy the address.
const landing = (() => {
  const q = new URLSearchParams(location.search)
  if (q.size) history.replaceState(null, '', location.pathname)
  const last = kept('tab')
  return { view: q.get('view') === 'todo' ? 'todo' : last === 'new' ? null : (last ?? 'inbox'), error: q.get('error') }
})()

export function App() {
  const [runs, setRuns] = useState<RunSummary[]>([])
  // 'inbox' (home), null (new chat), 'todo', 'reviews', 'setup', or a run id.
  const [selected, setSelected] = useState<string | null>(landing.view)
  useKeep('tab', selected === 'setup' ? undefined : (selected ?? 'new'))
  // The inbox item to show when a background run hands over to its Claude session.
  const [focusKey, setFocusKey] = useState<{ key: string; at: number } | null>(null)
  const openSession = useCallback((sessionId: string) => {
    setFocusKey({ key: `claude:${sessionId}`, at: Date.now() })
    setSelected('inbox')
  }, [])
  const inbox = useInbox()
  const reviews = useReviews()
  const todo = useTodo()
  const myMrs = useMyMrs()
  // Tickets you could pick up now: in progress or to do (not backlog).
  const todoCount = todo.data?.items.filter((i) => i.state.type === 'started' || i.state.type === 'unstarted').length ?? 0
  // These pages put their own list below the tabs; the others show the runs.
  const ownList = selected === 'my-mrs' || selected === 'inbox' || selected === 'reviews' || selected === 'todo'
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  // MR and ticket refs in any rendered text resolve against every URL valet has seen.
  const reviewUrls = useMemo(() => [...(myMrs.data?.items ?? []), ...(reviews.data?.items ?? [])].map((m) => m.url), [reviews.data, myMrs.data])
  const linkCtx = useMemo(
    () =>
      buildLinkContext(
        // Your Linear tickets come first, so their workspace wins for ticket links.
        [...(todo.data?.items.flatMap((t) => [t.url, ...t.mrs.map((m) => m.url)]) ?? []), ...(inbox.data?.items.flatMap((i) => i.links.map((l) => l.href)) ?? []), ...reviewUrls],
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
  useEffect(() => {
    // The run page you were on may be gone.
    const id = landing.view
    if (!id || ['inbox', 'todo', 'reviews', 'my-mrs'].includes(id)) return
    api<RunSummary[]>('/api/runs').then((rs) => !rs.some((r) => r.id === id) && setSelected((now) => (now === id ? 'inbox' : now))).catch(() => {})
  }, [])
  const setupWarn = setup && needsSetup(setup)

  // Poll faster while something is queued or running, so run statuses stay current.
  const live = runs.some((r) => r.status === 'running' || r.status === 'queued')
  useEffect(() => {
    refresh()
    const t = setInterval(refresh, live ? 2000 : 5000)
    return () => clearInterval(t)
  }, [refresh, live])

  return (
    <div className="layout">
      <Dialogs />
      <CopyOnSelect />
      <aside>
        <h1>
          <img className="logo" src="/logo-mark.png" alt="" width="32" height="32" />
          valet
        </h1>
        <button className={`new ${selected === 'inbox' ? 'on' : ''}`} onClick={() => setSelected('inbox')}>
          Inbox{inbox.data?.needsYou ? <span className="badge">{inbox.data.needsYou}</span> : null}
        </button>
        <button className={`new ${selected === 'todo' ? 'on' : ''}`} onClick={() => setSelected('todo')}>
          My Todo{todoCount ? <span className="badge quiet">{todoCount}</span> : null}
        </button>
        <button className={`new ${selected === 'my-mrs' ? 'on' : ''}`} onClick={() => setSelected('my-mrs')}>
          My MRs{myMrs.data?.needsYou ? <span className="badge">{myMrs.data.needsYou}</span> : null}
        </button>
        <button className={`new ${selected === 'reviews' ? 'on' : ''}`} onClick={() => setSelected('reviews')}>
          Review tasks{reviews.data?.needsYou ? <span className="badge">{reviews.data.needsYou}</span> : null}
        </button>
        <button className={`new ${selected === null ? 'on' : ''}`} onClick={() => setSelected(null)}>
          New task
        </button>
        {/* No Setup button: the screen opens by itself when a required tool is missing. */}
        <div className="side-list" ref={setSlot} hidden={!ownList} />
        {!ownList && <ul className="runs">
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
        <ThemeToggle />
      </aside>
      <main>
        <SideSlot.Provider value={slot}>
        <LinkCtx.Provider value={linkCtx}>
        {selected === 'setup' ? (
          setup && <SetupView data={setup} onChange={loadSetup} />
        ) : selected === 'todo' ? (
          <TodoView data={todo.data} onData={todo.set} onOpenRun={setSelected} loginError={landing.error} />
        ) : selected === 'my-mrs' ? (
          <MyMrsView data={myMrs.data} sessions={inbox.data?.items ?? []} onData={myMrs.set} onOpenRun={setSelected} onOpenSession={openSession} />
        ) : selected === 'reviews' ? (
          <ReviewsView data={reviews.data} sessions={inbox.data?.items ?? []} onData={reviews.set} onOpenRun={setSelected} onOpenSession={openSession} />
        ) : selected === 'inbox' ? (
          <InboxView data={inbox.data} onData={inbox.set} onOpenRun={setSelected} renderRun={(id) => <RunView key={id} id={id} onChange={refresh} onOpenSession={openSession} />} extraUrls={reviewUrls} focusKey={focusKey} reviews={reviews.data} onReviews={reviews.set} />
        ) : selected ? (
          <RunView key={selected} id={selected} onChange={refresh} onOpenSession={openSession} />
        ) : (
          <ChatView onStarted={(id) => (refresh(), setSelected(id))} />
        )}
        </LinkCtx.Provider>
        </SideSlot.Provider>
      </main>
    </div>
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
