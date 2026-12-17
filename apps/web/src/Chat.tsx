import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { api, type SetupData } from './api.ts'

type ItemKind = 'review' | 'ship' | 'task'

export interface PlanItem {
  kind: ItemKind
  mr?: string
  profiles?: string
  post?: boolean
  ticket?: string
  dryRun?: boolean
  /** Optional override: empty means Claude finds the repo. */
  repo?: string
  task?: string
}

interface ChatMessage {
  id: string
  at: string
  role: 'user' | 'plan'
  text?: string
  items?: PlanItem[]
  notes?: string[]
  status?: 'pending' | 'started' | 'cancelled'
  runIds?: string[]
}

interface Repo {
  name: string
  path: string
  worktree: boolean
}

export interface RunLite {
  id: string
  title: string
  status: 'queued' | 'running' | 'done' | 'failed' | 'stopped'
  costUsd?: number
}

const EXAMPLES = ['ship IN-101 and IN-102', 'review peter-park/group/repo!123 with security', 'fix the flaky retry test in valet']
const KIND_LABEL: Record<ItemKind, string> = { review: 'Review MR', ship: 'Ship ticket', task: 'Quick task' }
const AUTO_REPO = 'Repo: auto, Claude finds it (or pick one)'

export function ChatView({
  setup,
  runs,
  onOpenRun,
  onOpenForm,
  onRunsChanged,
}: {
  setup: SetupData | null
  runs: RunLite[]
  onOpenRun: (id: string) => void
  onOpenForm: () => void
  onRunsChanged: () => void
}) {
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [text, setText] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const bottom = useRef<HTMLDivElement>(null)

  const [repos, setRepos] = useState<Repo[]>([])

  useEffect(() => {
    api<ChatMessage[]>('/api/chat').then(setMessages).catch(() => {})
    api<Repo[]>('/api/repos').then(setRepos).catch(() => {})
  }, [])
  // Braces matter: newer browsers return a Promise from scrollIntoView, and React would call it as a cleanup.
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' })
  }, [messages.length])

  async function send(body = text) {
    if (!body.trim() || busy) return
    setBusy(true)
    setError(null)
    try {
      const added = await api<ChatMessage[]>('/api/chat', {
        method: 'POST',
        body: JSON.stringify({ text: body }),
      })
      setMessages((m) => [...m, ...added])
      setText('')
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  function onKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      send()
    }
  }

  const replace = (msg: ChatMessage) => setMessages((ms) => ms.map((m) => (m.id === msg.id ? msg : m)))

  return (
    <div className="chat">
      {/* Suggestions for every repo field: git clones found under ~/Workspace. */}
      <datalist id="valet-repos">
        {repos.map((r) => (
          <option key={r.path} value={r.path}>
            {r.worktree ? `${r.name} (worktree)` : r.name}
          </option>
        ))}
      </datalist>
      <header className="chat-head">
        <div>
          <h2>What should valet do?</h2>
          <p className="muted small">Paste tickets to ship, MRs to review, or describe a task. You confirm the plan before anything runs.</p>
        </div>
        <div className="row">
          <button className="ghost" onClick={onOpenForm}>
            Use a form
          </button>
          {messages.length > 0 && (
            <button className="ghost" onClick={() => confirm('Clear the chat? Runs and their history stay.') && api('/api/chat', { method: 'DELETE' }).then(() => setMessages([]))}>
              Clear
            </button>
          )}
        </div>
      </header>

      <div className="chat-log">
        {messages.length === 0 && (
          <div className="empty-chat">
            <p className="muted">Try one of these:</p>
            <div className="examples">
              {EXAMPLES.map((ex) => (
                <button key={ex} className="ghost" onClick={() => setText(ex)}>
                  {ex}
                </button>
              ))}
            </div>
          </div>
        )}
        {messages.map((m) =>
          m.role === 'user' ? (
            <div key={m.id} className="bubble user">
              {m.text}
            </div>
          ) : (
            <PlanCard key={m.id} msg={m} setup={setup} runs={runs} onChange={replace} onOpenRun={onOpenRun} onStarted={onRunsChanged} />
          ),
        )}
        <div ref={bottom} />
      </div>

      <div className="composer">
        <textarea
          rows={2}
          placeholder="e.g. ship IN-101, IN-102 and IN-103   ·   review group/repo!45   ·   rename FOO to BAR in valet"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKey}
        />
        <button className="go" disabled={busy || !text.trim()} onClick={() => send()}>
          {busy ? '...' : 'Send'}
        </button>
      </div>
      {error && <div className="error composer-error">{error}</div>}
    </div>
  )
}

function PlanCard({
  msg,
  setup,
  runs,
  onChange,
  onOpenRun,
  onStarted,
}: {
  msg: ChatMessage
  setup: SetupData | null
  runs: RunLite[]
  onChange: (m: ChatMessage) => void
  onOpenRun: (id: string) => void
  onStarted: () => void
}) {
  const [items, setItems] = useState<PlanItem[]>(msg.items ?? [])
  const [itemErrors, setItemErrors] = useState<Record<number, string>>({})
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const pending = msg.status === 'pending'

  const update = (i: number, patch: Partial<PlanItem>) => setItems((xs) => xs.map((x, j) => (j === i ? { ...x, ...patch } : x)))
  const remove = (i: number) => setItems((xs) => xs.filter((_, j) => j !== i))

  async function start() {
    setBusy(true)
    setError(null)
    setItemErrors({})
    try {
      // A ship item is a dry run unless explicitly unticked (also when switched to Ship from another kind).
      const send = items.map((x) => (x.kind === 'ship' ? { ...x, dryRun: x.dryRun !== false } : x))
      onChange(await api<ChatMessage>(`/api/chat/${msg.id}/start`, { method: 'POST', body: JSON.stringify({ items: send }) }))
      onStarted()
    } catch (err: any) {
      setError(err.message)
      if (err.itemErrors) setItemErrors(err.itemErrors)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={`plan ${msg.status}`}>
      <div className="plan-head">
        <span className="who">valet</span>
        {msg.status === 'started' && <span className="tag">started</span>}
        {msg.status === 'cancelled' && <span className="tag">cancelled</span>}
      </div>
      <ul className="notes">
        {msg.notes?.map((n, i) => (
          <li key={i}>{n}</li>
        ))}
      </ul>

      {pending ? (
        <>
          {items.filter((x) => x.kind !== 'review').length > 1 && (
            <label className="repo-all">
              Same repo for all
              <input
                list="valet-repos"
                placeholder="auto: Claude finds each one"
                onChange={(e) => {
                  const repo = e.target.value
                  setItems((xs) => xs.map((x) => (x.kind === 'review' ? x : { ...x, repo })))
                }}
              />
            </label>
          )}
          <div className="items">
            {items.map((item, i) => (
              <ItemEditor key={i} item={item} setup={setup} error={itemErrors[i]} onChange={(p) => update(i, p)} onRemove={items.length > 1 ? () => remove(i) : undefined} />
            ))}
          </div>
          {error && <div className="error small">{error}</div>}
          <div className="row">
            <button className="go" disabled={busy || !items.length} onClick={start}>
              {busy ? 'Starting...' : items.length > 1 ? `Start all ${items.length}` : 'Start'}
            </button>
            <button className="ghost" onClick={() => api<ChatMessage>(`/api/chat/${msg.id}/cancel`, { method: 'POST' }).then(onChange)}>
              Cancel
            </button>
          </div>
        </>
      ) : msg.status === 'started' ? (
        <div className="chips">
          {msg.runIds?.map((id, i) => {
            const run = runs.find((r) => r.id === id)
            return (
              <button key={id} className="chip" onClick={() => onOpenRun(id)}>
                <span className={`dot ${run?.status ?? 'queued'}`} />
                <span className="chip-title">{run?.title ?? KIND_LABEL[msg.items![i].kind]}</span>
                <span className="meta">
                  {run?.status ?? '...'}
                  {run?.costUsd != null && ` · $${run.costUsd.toFixed(2)}`}
                </span>
              </button>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}

function ItemEditor({
  item,
  setup,
  error,
  onChange,
  onRemove,
}: {
  item: PlanItem
  setup: SetupData | null
  error?: string
  onChange: (p: Partial<PlanItem>) => void
  onRemove?: () => void
}) {
  return (
    <div className={`item ${error ? 'has-error' : ''}`}>
      <div className="item-row">
        <select className="kind" value={item.kind} onChange={(e) => onChange({ kind: e.target.value as ItemKind })}>
          {(Object.keys(KIND_LABEL) as ItemKind[]).map((k) => (
            <option key={k} value={k}>
              {KIND_LABEL[k]}
            </option>
          ))}
        </select>

        {item.kind === 'review' && (
          <>
            <input className="wide" placeholder="group/repo!123 or MR URL" value={item.mr ?? ''} onChange={(e) => onChange({ mr: e.target.value })} />
            <input placeholder="profiles: auto" value={item.profiles ?? ''} onChange={(e) => onChange({ profiles: e.target.value })} />
          </>
        )}
        {item.kind === 'ship' && (
          <input className="wide" placeholder={setup?.ticketHint ?? 'ticket'} value={item.ticket ?? ''} onChange={(e) => onChange({ ticket: e.target.value })} />
        )}
        {item.kind === 'task' && (
          <input className="wide" placeholder="Describe the task" value={item.task ?? ''} onChange={(e) => onChange({ task: e.target.value })} />
        )}
        {onRemove && (
          <button className="ghost danger x" title="Remove" onClick={onRemove}>
            ×
          </button>
        )}
      </div>
      <div className="item-row sub">
        <input
          className="wide"
          list="valet-repos"
          placeholder={item.kind === 'review' ? 'Local clone (optional)' : AUTO_REPO}
          value={item.repo ?? ''}
          onChange={(e) => onChange({ repo: e.target.value })}
        />
        {item.kind === 'ship' && (
          <label className="check">
            <input type="checkbox" checked={item.dryRun !== false} onChange={(e) => onChange({ dryRun: e.target.checked })} /> dry run
          </label>
        )}
        {item.kind === 'review' && (
          <label className="check">
            <input type="checkbox" checked={!!item.post} onChange={(e) => onChange({ post: e.target.checked })} /> draft notes
          </label>
        )}
      </div>
      {error && <div className="error small">{error}</div>}
    </div>
  )
}
