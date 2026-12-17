import { useEffect, useRef, useState } from 'react'
import { api } from './api.ts'

export type InboxState = 'blocked' | 'failed' | 'done' | 'idle' | 'working' | 'queued'

export interface InboxItem {
  key: string
  source: 'background' | 'interactive' | 'valet'
  title: string
  state: InboxState
  detail: string
  intent?: string
  cwd: string
  links: { label: string; href: string }[]
  updatedAt: string
  sig: string
  needsYou: boolean
  open?: string
  runId?: string
  can: { reply: boolean; stop: boolean; forReal: boolean }
  replyNote?: string
}

export interface InboxData {
  items: InboxItem[]
  needsYou: number
}

const STATE_LABEL: Record<InboxState, string> = {
  blocked: 'Waiting on you',
  failed: 'Failed',
  done: 'Finished',
  idle: 'Terminal, waiting',
  working: 'Working',
  queued: 'Queued',
}
const SOURCE_LABEL = { background: 'background session', interactive: 'terminal session', valet: 'valet run' }

function ago(iso: string) {
  if (!iso) return ''
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000))
  if (m < 1) return 'just now'
  if (m < 60) return `${m} min ago`
  if (m < 60 * 24) return `${Math.round(m / 60)} h ago`
  return `${Math.round(m / 1440)} d ago`
}

/**
 * Polls the inbox, keeps the tab title count current and raises a desktop notification when a
 * session newly needs you. Lives in App so it keeps working on every screen.
 */
export function useInbox(): { data: InboxData | null; set: (d: InboxData) => void } {
  const [data, setData] = useState<InboxData | null>(null)
  const known = useRef<Set<string> | null>(null)

  useEffect(() => {
    let stop = false
    const load = () =>
      api<InboxData>('/api/inbox')
        .then((d) => !stop && setData(d))
        .catch(() => {})
    load()
    const t = setInterval(load, 5000)
    return () => {
      stop = true
      clearInterval(t)
    }
  }, [])

  useEffect(() => {
    if (!data) return
    document.title = data.needsYou ? `(${data.needsYou}) valet` : 'valet'
    const now = new Set(data.items.filter((i) => i.needsYou).map((i) => `${i.key}|${i.sig}`))
    // First load only records what is already waiting: no burst of notifications on open.
    if (known.current && 'Notification' in window && Notification.permission === 'granted') {
      for (const i of data.items) {
        if (!i.needsYou || known.current.has(`${i.key}|${i.sig}`)) continue
        const n = new Notification(`${STATE_LABEL[i.state]}: ${i.title}`, { body: i.detail.slice(0, 180), tag: i.key })
        n.onclick = () => {
          window.focus()
          n.close()
        }
      }
    }
    known.current = now
  }, [data])

  return { data, set: setData }
}

type RenderRun = (runId: string) => React.ReactNode

export function InboxView({
  data,
  onData,
  onOpenRun,
  renderRun,
}: {
  data: InboxData | null
  onData: (d: InboxData) => void
  onOpenRun: (id: string) => void
  /** Renders a valet run's page inside the detail pane. */
  renderRun: RenderRun
}) {
  const [perm, setPerm] = useState<string>('Notification' in window ? Notification.permission : 'unsupported')
  const [showRest, setShowRest] = useState(false)
  // Selection is by key, so it survives the list re-sorting on every refresh.
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [replyTick, setReplyTick] = useState(0)

  const need = data?.items.filter((i) => i.needsYou) ?? []
  const working = data?.items.filter((i) => !i.needsYou && (i.state === 'working' || i.state === 'queued')) ?? []
  const rest = data?.items.filter((i) => !i.needsYou && i.state !== 'working' && i.state !== 'queued') ?? []
  const visible = [...need, ...working, ...(showRest ? rest : [])]
  const selected = data?.items.find((i) => i.key === selectedKey) ?? visible[0] ?? null

  const post = (url: string, body: unknown) => api<InboxData>(url, { method: 'POST', body: JSON.stringify(body) }).then(onData)
  const dismiss = (items: InboxItem[]) => {
    // Move to the next item that needs you, so clearing the list is one key per item.
    if (selected && items.some((i) => i.key === selected.key)) {
      const at = visible.findIndex((i) => i.key === selected.key)
      const next = visible.slice(at + 1).find((i) => !items.includes(i)) ?? visible.slice(0, at).reverse().find((i) => !items.includes(i))
      setSelectedKey(next?.key ?? null)
    }
    return post('/api/inbox/dismiss', { entries: items.map((i) => ({ key: i.key, sig: i.sig })) })
  }

  // j/k move, r replies, e is done with it, o opens a valet run full page. Ignored while typing.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement).tagName)) return
      const at = selected ? visible.findIndex((i) => i.key === selected.key) : -1
      if (e.key === 'j' && visible.length) setSelectedKey(visible[Math.min(at + 1, visible.length - 1)].key)
      else if (e.key === 'k' && visible.length) setSelectedKey(visible[Math.max(at - 1, 0)].key)
      else if (e.key === 'e' && selected?.needsYou) dismiss([selected])
      else if (e.key === 'o' && selected?.runId) onOpenRun(selected.runId)
      else if (e.key === 'r' && selected?.can.reply) (e.preventDefault(), setReplyTick((t) => t + 1))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  if (!data) return <div className="inbox muted">Loading sessions...</div>

  const row = (i: InboxItem) => <Row key={i.key} item={i} selected={i.key === selected?.key} onSelect={() => setSelectedKey(i.key)} />

  return (
    <div className="inbox">
      <header className="chat-head">
        <div>
          <h2>{need.length ? `${need.length} need${need.length === 1 ? 's' : ''} you` : 'Nothing needs you'}</h2>
          <p className="muted small">
            Every Claude session on this machine and every valet run. Keys: <kbd>j</kbd> <kbd>k</kbd> move, <kbd>r</kbd> reply, <kbd>e</kbd> done with it,{' '}
            <kbd>o</kbd> open run.
          </p>
        </div>
        <div className="row">
          {perm === 'default' && (
            <button className="ghost" onClick={() => Notification.requestPermission().then(setPerm)}>
              Turn on notifications
            </button>
          )}
          {perm === 'denied' && <span className="muted small">Notifications are blocked for this site in your browser.</span>}
          {need.length > 1 && (
            <button className="ghost" onClick={() => confirm(`Mark all ${need.length} as dealt with? They come back when they have something new.`) && dismiss(need)}>
              Clear all
            </button>
          )}
        </div>
      </header>

      <div className="inbox-split">
        <div className="inbox-list">
          {need.length > 0 && <h3 className="inbox-sep">Needs you ({need.length})</h3>}
          {need.map(row)}
          {working.length > 0 && <h3 className="inbox-sep">Working ({working.length})</h3>}
          {working.map(row)}
          {rest.length > 0 && (
            <button className="link inbox-sep" onClick={() => setShowRest((s) => !s)}>
              {showRest ? 'Hide' : 'Show'} {rest.length} dealt with
            </button>
          )}
          {showRest && rest.map(row)}
          {!data.items.length && <p className="muted small">No sessions yet.</p>}
        </div>

        <div className="inbox-detail-pane">
          {selected ? (
            <Detail
              key={selected.key}
              item={selected}
              replyTick={replyTick}
              onData={onData}
              onOpenRun={onOpenRun}
              renderRun={renderRun}
              onDismiss={() => dismiss([selected])}
              onRestore={() => post('/api/inbox/restore', { key: selected.key })}
            />
          ) : (
            <div className="muted inbox-empty">Pick an item on the left.</div>
          )}
        </div>
      </div>
    </div>
  )
}

function Row({ item: i, selected, onSelect }: { item: InboxItem; selected: boolean; onSelect: () => void }) {
  const ref = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView({ block: 'nearest' })
  }, [selected])
  return (
    <button ref={ref} className={`inbox-row ${i.state} ${selected ? 'selected' : ''} ${i.needsYou ? 'unread' : ''}`} onClick={onSelect}>
      <div className="inbox-row-top">
        <span className={`state ${i.state}`}>{STATE_LABEL[i.state]}</span>
        <span className="meta">{ago(i.updatedAt)}</span>
      </div>
      <div className="title">{i.title}</div>
      {i.detail && <div className="inbox-row-detail">{i.detail}</div>}
    </button>
  )
}

function Detail({
  item: i,
  replyTick,
  onData,
  onOpenRun,
  renderRun,
  onDismiss,
  onRestore,
}: {
  item: InboxItem
  replyTick: number
  onData: (d: InboxData) => void
  onOpenRun: (id: string) => void
  renderRun: RenderRun
  onDismiss: () => void
  onRestore: () => void
}) {
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState<string | null>(null)

  // Runs one action, shows its error, and refreshes the list from the answer.
  async function act(name: string, url: string, body: unknown): Promise<any> {
    setBusy(name)
    setError(null)
    try {
      const res = await api<any>(url, { method: 'POST', body: JSON.stringify(body) })
      if (res?.items) onData(res)
      return res ?? {}
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy('')
    }
  }

  // A valet run's page has its own title, status and stop button: the bar then only adds inbox actions.
  const isRun = !!i.runId
  const bar = (
    <div className={`detail-bar ${isRun ? 'slim' : ''}`}>
      {!isRun && (
        <>
          <div className="detail-title">
            <span className={`state ${i.state}`}>{STATE_LABEL[i.state]}</span>
            <h3>{i.title}</h3>
          </div>
          <div className="meta">
            {SOURCE_LABEL[i.source]} · {ago(i.updatedAt)}
            {i.cwd && <> · {i.cwd}</>}
          </div>
        </>
      )}
      <div className="row inbox-actions">
        {i.links.map((l) => (
          <a key={l.href} className="chip-link" href={l.href} target="_blank" rel="noreferrer">
            {l.label}
          </a>
        ))}
        {i.can.forReal && (
          <button
            className="ghost primary"
            disabled={!!busy}
            onClick={async () => {
              if (!confirm(`Run "${i.title}" for real? It pushes a branch, opens a draft MR/PR and updates the ticket. It never merges.`)) return
              const res = await act('real', '/api/inbox/for-real', { key: i.key })
              if (res?.id) onOpenRun(res.id)
            }}
          >
            {busy === 'real' ? 'Starting...' : 'Run for real'}
          </button>
        )}
        {i.can.stop && i.source !== 'valet' && (
          <button
            className="ghost danger"
            disabled={!!busy}
            onClick={() => confirm(`Stop "${i.title}"? Its conversation is kept.`) && act('stop', '/api/inbox/stop', { key: i.key })}
          >
            {busy === 'stop' ? 'Stopping...' : 'Stop'}
          </button>
        )}
        {i.open && (
          <button
            className="ghost"
            title="Copy the command that opens this session in a terminal"
            onClick={() => {
              navigator.clipboard?.writeText(i.open!)
              setCopied(true)
            }}
          >
            {copied ? 'Copied' : <code>{i.open}</code>}
          </button>
        )}
        <span className="grow" />
        {i.needsYou ? (
          <button className="ghost" onClick={onDismiss}>
            Done with it
          </button>
        ) : (
          i.state !== 'working' &&
          i.state !== 'queued' && (
            <button className="ghost" onClick={onRestore}>
              Put back
            </button>
          )
        )}
      </div>
      {error && <div className="error small">{error}</div>}
    </div>
  )

  // A valet run shows its full run page: events, result and its own reply box.
  if (i.runId) {
    return (
      <div className="detail detail-run">
        {bar}
        <div className="detail-run-body">{renderRun(i.runId)}</div>
      </div>
    )
  }

  return (
    <div className="detail">
      {bar}
      {i.source === 'background' ? (
        <SessionHistory item={i} replyTick={replyTick} busy={busy} onReply={(message) => act('reply', '/api/inbox/reply', { key: i.key, message })} />
      ) : (
        <div className="detail-body">
          <p>{i.detail}</p>
          <p className="muted small">
            Terminal sessions only report whether they are busy, so valet can't show their messages or answer them. Open it with the command above.
          </p>
        </div>
      )}
    </div>
  )
}

function SessionHistory({
  item: i,
  replyTick,
  busy,
  onReply,
}: {
  item: InboxItem
  replyTick: number
  busy: string
  onReply: (message: string) => Promise<any>
}) {
  const [entries, setEntries] = useState<HistoryEntry[] | null>(null)
  const [text, setText] = useState('')
  const [sent, setSent] = useState<string | null>(null)
  const bottom = useRef<HTMLDivElement>(null)
  const box = useRef<HTMLTextAreaElement>(null)

  // Reload whenever the session has something new (its sig changes).
  useEffect(() => {
    api<{ entries: HistoryEntry[] }>(`/api/inbox/history?key=${encodeURIComponent(i.key)}`)
      .then((h) => setEntries(h.entries))
      .catch(() => setEntries([]))
  }, [i.key, i.sig])
  useEffect(() => {
    bottom.current?.scrollIntoView({ block: 'end' })
  }, [entries?.length, sent])
  useEffect(() => {
    if (replyTick) box.current?.focus()
  }, [replyTick])

  async function send() {
    const message = text.trim()
    if (!message) return
    const res = await onReply(message)
    if (res) {
      setSent(message)
      setText('')
    }
  }

  return (
    <>
      <div className="detail-body">
        {i.intent && (
          <div className="bubble user">
            <div className="meta">You asked</div>
            {i.intent}
          </div>
        )}
        {entries === null && <p className="muted small">Loading messages...</p>}
        {entries?.length === 0 && <p className="muted small">No messages recorded for this session yet. Last status: {i.detail || 'none'}</p>}
        {entries?.map((e, n) => (
          <div key={n} className="history-entry">
            <div className="meta">{ago(e.at)}</div>
            <div className="history-text">{e.text}</div>
          </div>
        ))}
        {i.state === 'working' && <p className="muted small">Working: {i.detail}</p>}
        {sent && (
          <div className="bubble user">
            <div className="meta">You replied</div>
            {sent}
          </div>
        )}
        <div ref={bottom} />
      </div>
      <div className="detail-reply">
        {i.can.reply ? (
          <>
            <textarea
              ref={box}
              rows={3}
              placeholder="Reply to this session. Ctrl+Enter sends."
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send()
                else if (e.key === 'Escape') box.current?.blur()
              }}
            />
            <div className="row">
              <button className="go" disabled={!!busy || !text.trim()} onClick={send}>
                {busy === 'reply' ? 'Sending...' : 'Send reply'}
              </button>
              <span className="meta">Continues this session in the background with your message.</span>
            </div>
          </>
        ) : (
          <span className="meta">{i.replyNote ?? 'This session cannot take a reply from here.'}</span>
        )}
      </div>
    </>
  )
}

interface HistoryEntry {
  at: string
  state: string
  text: string
}
