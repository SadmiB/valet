// My Todo: your open Linear issues, grouped by state, with a one-click start.
// Valet suggests how to tackle each ticket (mode, model, effort) and says why; change any of it first.
import { useEffect, useMemo, useState } from 'react'
import { api } from './api.ts'
import { Markdown } from './Markdown.tsx'

type Mode = 'ship' | 'plan' | 'investigate'

interface Suggestion {
  mode: Mode
  model: string
  effort: string
  why: string[]
}

interface TodoItem {
  id: string
  identifier: string
  title: string
  url: string
  description: string
  priority: number
  priorityLabel: string
  estimate: number | null
  dueDate: string | null
  createdAt: string
  updatedAt: string
  state: { name: string; type: string; color: string; position: number }
  team: string
  project: { name: string; url: string } | null
  cycle: { number: number; name: string | null; endsAt: string } | null
  labels: { name: string; color: string }[]
  parent: { identifier: string; title: string; url: string } | null
  subIssues: { identifier: string; title: string; done: boolean }[]
  acceptance: { total: number; done: number }
  suggestion: Suggestion
  runs: { id: string; status: string; title: string; startedAt: string }[]
}

export interface TodoData {
  configured: boolean
  keySource: 'env' | 'keyring' | null
  me: string | null
  items: TodoItem[]
  fetchedAt: string | null
  refreshing: boolean
  error: string | null
}

interface TicketDetail {
  comments: { author: string; body: string; createdAt: string }[]
  relations: { type: string; identifier: string; title: string; url: string; state: string }[]
}

const MODES: { mode: Mode; label: string; what: string }[] = [
  { mode: 'ship', label: 'Ship', what: 'Plan, implement, review and test, then open a draft MR and comment on the ticket. Nothing is merged.' },
  { mode: 'plan', label: 'Plan first', what: 'Same work up to local tests, then stop: no push, no MR, no Linear comment. Run it for real from the inbox when the plan looks right.' },
  { mode: 'investigate', label: 'Investigate', what: 'Read-only: Claude reads the ticket and the code and reports options, a plan and open questions.' },
]
const MODELS = ['fable', 'opus', 'sonnet', 'haiku']
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
const PRIORITY_ICON: Record<number, string> = { 1: '‼', 2: '▲', 3: '■', 4: '▼', 0: '·' }

function ago(iso: string): string {
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m} min ago`
  const h = Math.round(m / 60)
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} d ago`
}

function due(date: string): { text: string; tone?: 'bad' | 'warn' } {
  const days = Math.round((Date.parse(`${date}T23:59:59`) - Date.now()) / 86_400_000)
  if (days < 0) return { text: `overdue ${-days} d`, tone: 'bad' }
  if (days === 0) return { text: 'due today', tone: 'warn' }
  if (days <= 3) return { text: `due in ${days} d`, tone: 'warn' }
  return { text: `due ${date}` }
}

export function useTodo(): { data: TodoData | null; set: (d: TodoData) => void } {
  const [data, setData] = useState<TodoData | null>(null)
  useEffect(() => {
    let stop = false
    let timer: ReturnType<typeof setTimeout>
    const load = () =>
      api<TodoData>('/api/todo')
        .then((d) => {
          if (stop) return
          setData(d)
          timer = setTimeout(load, d.refreshing ? 3000 : 30_000)
        })
        .catch(() => !stop && (timer = setTimeout(load, 60_000)))
    load()
    return () => {
      stop = true
      clearTimeout(timer)
    }
  }, [])
  return { data, set: setData }
}

export function TodoView({ data, onData, onOpenRun }: { data: TodoData | null; onData: (d: TodoData) => void; onOpenRun: (id: string) => void }) {
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [hideBacklog, setHideBacklog] = useState(() => localStorage.getItem('valet.todoBacklog') !== 'show')

  const q = query.trim().toLowerCase()
  const shown = (data?.items ?? []).filter(
    (i) =>
      (!hideBacklog || i.state.type !== 'backlog') &&
      (!q || `${i.identifier} ${i.title} ${i.project?.name ?? ''} ${i.labels.map((l) => l.name).join(' ')}`.toLowerCase().includes(q)),
  )
  const groups = useMemo(() => {
    const map = new Map<string, TodoItem[]>()
    for (const i of shown) map.set(i.state.name, [...(map.get(i.state.name) ?? []), i])
    return [...map.entries()].map(([name, items]) => ({ name, items, color: items[0].state.color }))
  }, [shown])
  const visible = groups.flatMap((g) => g.items)
  const selected = data?.items.find((i) => i.id === selectedId) ?? visible[0] ?? null
  const backlogCount = (data?.items ?? []).filter((i) => i.state.type === 'backlog').length

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input, textarea, select')) return
      const at = visible.findIndex((i) => i.id === selected?.id)
      if (e.key === 'j' || e.key === 'k') {
        const next = visible[Math.min(visible.length - 1, Math.max(0, at + (e.key === 'j' ? 1 : -1)))]
        if (next) setSelectedId(next.id)
      } else if (e.key === 'o' && selected) window.open(selected.url, '_blank')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  if (data && !data.configured) return <Connect onDone={() => api<TodoData>('/api/todo/refresh', { method: 'POST' }).then(onData)} />

  return (
    <div className="inbox">
      <header className="chat-head">
        <div>
          <h2>{data ? `${data.items.filter((i) => i.state.type === 'started').length} in progress · ${data.items.filter((i) => i.state.type === 'unstarted').length} to do` : 'My Todo'}</h2>
          <p className="muted small">
            Open Linear issues assigned to {data?.me ?? 'you'}. {data?.fetchedAt ? `Updated ${ago(data.fetchedAt)}.` : ''} Keys: <kbd>j</kbd> <kbd>k</kbd> move, <kbd>o</kbd> open in Linear.
          </p>
        </div>
        <div className="row">
          <input className="review-search" placeholder="Filter: id, title, project, label" value={query} onChange={(e) => setQuery(e.target.value)} />
          <button className="ghost" disabled={data?.refreshing} onClick={() => api<TodoData>('/api/todo/refresh', { method: 'POST' }).then(onData)}>
            {data?.refreshing ? 'Refreshing...' : 'Refresh'}
          </button>
        </div>
      </header>
      {data?.error && <div className="error small">{data.error}</div>}

      <div className="inbox-split">
        <div className="inbox-list">
          {!data && <p className="muted small">Loading your Linear issues...</p>}
          {data && !shown.length && <p className="muted small">{q ? 'Nothing matches the filter.' : 'Nothing assigned to you. Enjoy it.'}</p>}
          {groups.map((g) => (
            <div key={g.name} className="project-group">
              <div className="project-head">
                <span className="project-name">
                  <span className="state-dot" style={{ background: g.color }} /> {g.name}
                </span>
                <span className="meta">{g.items.length}</span>
              </div>
              {g.items.map((i) => (
                <Row key={i.id} item={i} selected={i.id === selected?.id} onSelect={() => setSelectedId(i.id)} />
              ))}
            </div>
          ))}
          {backlogCount > 0 && (
            <button
              className="link small"
              onClick={() => {
                setHideBacklog(!hideBacklog)
                localStorage.setItem('valet.todoBacklog', hideBacklog ? 'show' : 'hide')
              }}
            >
              {hideBacklog ? `Show backlog (${backlogCount})` : 'Hide backlog'}
            </button>
          )}
        </div>
        <div className="inbox-detail">
          {selected ? <Detail key={selected.id} item={selected} onOpenRun={onOpenRun} /> : <div className="muted inbox-empty">Pick a ticket on the left.</div>}
        </div>
      </div>
    </div>
  )
}

function Row({ item: i, selected, onSelect }: { item: TodoItem; selected: boolean; onSelect: () => void }) {
  const d = i.dueDate ? due(i.dueDate) : null
  const running = i.runs.find((r) => r.status === 'running' || r.status === 'queued')
  return (
    <button className={`inbox-row todo-row ${selected ? 'selected' : ''}`} onClick={onSelect}>
      <div className="inbox-row-top">
        <span className="todo-id">
          <span className={`prio p${i.priority}`} title={i.priorityLabel}>
            {PRIORITY_ICON[i.priority] ?? '·'}
          </span>
          {i.identifier}
        </span>
        <span className="meta">
          {[i.project?.name, i.estimate !== null ? `${i.estimate} pt` : null].filter(Boolean).join(' · ')}
        </span>
      </div>
      <div className="inbox-title">{i.title}</div>
      <div className="review-pills">
        {running && <span className="pill warn">working</span>}
        {!running && i.runs.length > 0 && <span className="pill">{i.runs.length} run{i.runs.length > 1 ? 's' : ''}</span>}
        {d && <span className={`pill ${d.tone ?? ''}`}>{d.text}</span>}
        {i.labels.slice(0, 3).map((l) => (
          <span key={l.name} className="pill label">
            <i className="dot" style={{ background: l.color }} />
            {l.name}
          </span>
        ))}
      </div>
    </button>
  )
}

function Detail({ item: i, onOpenRun }: { item: TodoItem; onOpenRun: (id: string) => void }) {
  const s = i.suggestion
  const [mode, setMode] = useState<Mode>(s.mode)
  const [model, setModel] = useState(s.model)
  const [effort, setEffort] = useState(s.effort)
  const [repo, setRepo] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [detail, setDetail] = useState<TicketDetail | null>(null)

  useEffect(() => {
    api<TicketDetail>(`/api/todo/${i.id}/detail`)
      .then(setDetail)
      .catch(() => setDetail({ comments: [], relations: [] }))
  }, [i.id])

  const changed = mode !== s.mode || model !== s.model || effort !== s.effort
  const d = i.dueDate ? due(i.dueDate) : null

  async function start() {
    if (mode === 'ship' && !confirm(`Ship ${i.identifier} with ${model}, ${effort} effort?\n\nClaude plans, implements, reviews and tests it, then pushes a branch, opens a DRAFT MR and comments on the Linear ticket. Nothing is merged.`)) return
    setBusy(true)
    setError(null)
    try {
      const { id } = await api<{ id: string }>('/api/todo/start', { method: 'POST', body: JSON.stringify({ identifier: i.identifier, mode, model, effort, repo: repo.trim() }) })
      onOpenRun(id)
    } catch (err) {
      setError((err as Error).message)
      setBusy(false)
    }
  }

  return (
    <div className="detail">
      <div className="detail-bar">
        <div className="detail-title">
          <span className="state todo-state">
            <i className="dot" style={{ background: i.state.color }} />
            {i.state.name}
          </span>
          <h3>
            <a href={i.url} target="_blank" rel="noreferrer" className="todo-link">
              {i.identifier}
            </a>{' '}
            {i.title}
          </h3>
        </div>
        <div className="review-facts">
          <Fact label="Priority" value={`${PRIORITY_ICON[i.priority] ?? ''} ${i.priorityLabel}`} tone={i.priority === 1 ? 'bad' : i.priority === 2 ? 'warn' : undefined} />
          <Fact label="Estimate" value={i.estimate !== null ? `${i.estimate} pt` : 'none'} />
          <Fact label="Project" value={i.project ? <a href={i.project.url} target="_blank" rel="noreferrer">{i.project.name}</a> : 'none'} />
          <Fact label="Cycle" value={i.cycle ? `${i.cycle.name ?? `Cycle ${i.cycle.number}`} · ends ${i.cycle.endsAt.slice(0, 10)}` : 'none'} />
          {d && <Fact label="Due" value={d.text} tone={d.tone} />}
          {i.acceptance.total > 0 && <Fact label="Acceptance criteria" value={`${i.acceptance.done} of ${i.acceptance.total} done`} tone={i.acceptance.done === i.acceptance.total ? 'ok' : undefined} />}
          {i.parent && (
            <Fact
              label="Parent"
              value={
                <a href={i.parent.url} target="_blank" rel="noreferrer">
                  {i.parent.identifier} {i.parent.title}
                </a>
              }
            />
          )}
          <Fact label="Updated" value={ago(i.updatedAt)} />
        </div>
        {i.labels.length > 0 && (
          <div className="review-pills">
            {i.labels.map((l) => (
              <span key={l.name} className="pill label">
            <i className="dot" style={{ background: l.color }} />
                {l.name}
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="detail-body reading">
        {/* The start panel: suggested settings, why, and one button. */}
        <div className="card start-card">
          <div className="card-label">Tackle it</div>
          <div className="mode-pick">
            {MODES.map((m) => (
              <button key={m.mode} className={mode === m.mode ? 'on' : ''} onClick={() => setMode(m.mode)}>
                {m.label}
                {s.mode === m.mode && <span className="sugg">suggested</span>}
              </button>
            ))}
          </div>
          <p className="muted small mode-what">{MODES.find((m) => m.mode === mode)!.what}</p>
          <div className="row start-row">
            <label>
              Model
              <select value={model} onChange={(e) => setModel(e.target.value)}>
                {MODELS.map((m) => (
                  <option key={m} value={m}>
                    {m}
                    {m === s.model ? ' (suggested)' : ''}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Effort
              <select value={effort} onChange={(e) => setEffort(e.target.value)}>
                {EFFORTS.map((x) => (
                  <option key={x} value={x}>
                    {x}
                    {x === s.effort ? ' (suggested)' : ''}
                  </option>
                ))}
              </select>
            </label>
            <label className="grow">
              Repo
              <input value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="auto: Claude finds it" />
            </label>
            <button className="primary start-btn" disabled={busy} onClick={start}>
              {busy ? 'Starting...' : `Start ${MODES.find((m) => m.mode === mode)!.label.toLowerCase()}`}
            </button>
          </div>
          <ul className="why">
            {s.why.map((w) => (
              <li key={w}>{w}</li>
            ))}
            {changed && (
              <li>
                You changed the suggestion.{' '}
                <button
                  className="link"
                  onClick={() => {
                    setMode(s.mode)
                    setModel(s.model)
                    setEffort(s.effort)
                  }}
                >
                  Reset
                </button>
              </li>
            )}
          </ul>
          {error && <div className="error small">{error}</div>}
          {i.runs.length > 0 && (
            <div className="todo-runs">
              {i.runs.map((r) => (
                <button key={r.id} className="link" onClick={() => onOpenRun(r.id)}>
                  {r.status === 'running' || r.status === 'queued' ? '● ' : ''}
                  {r.title} · {r.status} · {ago(r.startedAt)}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="card latest">
          <div className="card-label">Description</div>
          {i.description.trim() ? <Markdown text={i.description} /> : <p className="muted small">No description.</p>}
        </div>

        {i.subIssues.length > 0 && (
          <div className="card">
            <div className="card-label">
              Sub-issues · {i.subIssues.filter((x) => x.done).length} of {i.subIssues.length} done
            </div>
            <Markdown text={i.subIssues.map((x) => `- [${x.done ? 'x' : ' '}] ${x.identifier} ${x.title}`).join('\n')} />
          </div>
        )}

        {detail && detail.relations.length > 0 && (
          <div className="card">
            <div className="card-label">Related</div>
            <ul className="plain">
              {detail.relations.map((r) => (
                <li key={`${r.type}${r.identifier}`}>
                  <span className="muted small">{r.type.replace(/_/g, ' ')}</span>{' '}
                  <a href={r.url} target="_blank" rel="noreferrer">
                    {r.identifier}
                  </a>{' '}
                  {r.title} <span className="muted small">({r.state})</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {detail === null && <p className="muted small">Loading comments...</p>}
        {detail?.comments.map((c, n) => (
          <div key={n} className="card earlier">
            <div className="card-label">
              {c.author} · {ago(c.createdAt)}
            </div>
            <Markdown text={c.body} />
          </div>
        ))}
      </div>
    </div>
  )
}

function Fact({ label, value, tone }: { label: string; value: React.ReactNode; tone?: 'ok' | 'warn' | 'bad' }) {
  return (
    <div className="fact">
      <div className="meta">{label}</div>
      <div className={tone ? `tone-${tone}` : ''}>{value}</div>
    </div>
  )
}

function Connect({ onDone }: { onDone: () => void }) {
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  async function save() {
    setBusy(true)
    setError(null)
    try {
      await api('/api/todo/key', { method: 'POST', body: JSON.stringify({ key }) })
      setKey('')
      onDone()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="chat-head connect">
      <div>
        <h2>Connect Linear</h2>
        <ol className="small">
          <li>
            In Linear, open <b>Settings → Account → Security &amp; access → Personal API keys</b> and create a key. Read access is enough.
          </li>
          <li>Paste it here. Valet checks it with Linear, then keeps it in your system keyring, never in its own files.</li>
        </ol>
        <div className="row">
          <input type="password" className="grow" placeholder="lin_api_..." value={key} onChange={(e) => setKey(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && key && save()} />
          <button className="primary" disabled={!key || busy} onClick={save}>
            {busy ? 'Checking...' : 'Connect'}
          </button>
        </div>
        {error && <div className="error small">{error}</div>}
        <p className="muted small">Or start valet with LINEAR_API_KEY set.</p>
      </div>
    </div>
  )
}
