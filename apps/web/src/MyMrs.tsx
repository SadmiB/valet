// The merge requests you wrote: whose turn it is, who reviewed them, and what stands in the way.
import { useEffect, useState } from 'react'
import { api } from './api.ts'
import type { InboxItem } from './Inbox.tsx'
import { kept, useKeep, useShowSelected } from './keep.ts'
import { Markdown } from './Markdown.tsx'
import { agreeFeedback, MrIcons } from './MrIcons.tsx'
import { ago, BLOCKED, Fact, isLive, type MrRun, type Thread, ThreadCard, VERDICT } from './Reviews.tsx'
import { SideList } from './Side.tsx'
import { keyTaken } from './ui.tsx'

type MyStatus = 'action' | 'ready' | 'review' | 'draft' | 'merged'
type ReviewerState = 'approved' | 'changes' | 'commented' | 'started' | 'none'

interface MyMr {
  key: string
  ref: string
  title: string
  url: string
  sourceBranch: string
  targetBranch: string
  updatedAt: string
  mergedAt?: string
  lastPushAt: string
  draft: boolean
  conflicts: boolean
  mergeStatus: string
  pipeline: string | null
  approved: boolean
  approvalsRequired: number
  approvalsLeft: number
  approvedBy: string[]
  autoMerge: boolean
  threads: Thread[]
  status: MyStatus
  reason: string
  reviewers: { username: string; state: ReviewerState }[]
  toAnswer: number
  openThreads: number
  tickets: string[]
  valet?: MrRun
}

export interface MyMrsData {
  me: string | null
  items: MyMr[]
  needsYou: number
  fetchedAt: string | null
  refreshing: boolean
  error: string | null
}

const GROUPS: { status: MyStatus; label: string; state: string }[] = [
  { status: 'action', label: 'Your turn', state: 'blocked' },
  { status: 'ready', label: 'Ready to merge', state: 'done' },
  { status: 'review', label: 'Waiting for review', state: 'working' },
  { status: 'draft', label: 'Draft', state: '' },
  { status: 'merged', label: 'Merged in the last 7 days', state: 'done' },
]
const GROUP = Object.fromEntries(GROUPS.map((g) => [g.status, g])) as Record<MyStatus, (typeof GROUPS)[number]>
const REVIEWER: Record<ReviewerState, { label: string; tone: string }> = {
  approved: { label: 'approved', tone: 'ok' },
  changes: { label: 'asked for changes', tone: 'bad' },
  commented: { label: 'commented', tone: 'info' },
  started: { label: 'is reviewing', tone: 'info' },
  none: { label: 'no review yet', tone: '' },
}
const short = (ref: string) => ref.split('/').pop()!

export function useMyMrs(): { data: MyMrsData | null; set: (d: MyMrsData) => void } {
  const [data, setData] = useState<MyMrsData | null>(null)
  useEffect(() => {
    let stop = false
    let timer: ReturnType<typeof setTimeout>
    const load = () =>
      api<MyMrsData>('/api/my-mrs')
        .then((d) => {
          if (stop) return
          setData(d)
          timer = setTimeout(load, d.refreshing ? 3000 : 60_000)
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

export function MyMrsView({ data, sessions, onData, onOpenRun, onOpenSession }: { data: MyMrsData | null; sessions: InboxItem[]; onData: (d: MyMrsData) => void; onOpenRun: (id: string) => void; onOpenSession: (sessionId: string) => void }) {
  const [selectedKey, setSelectedKey] = useState<string | null>(() => kept('my-mrs'))
  const [hidden, setHidden] = useState<Set<MyStatus>>(new Set(['merged']))
  const [query, setQuery] = useState('')
  const q = query.trim().toLowerCase()
  const groups = GROUPS.map((g) => ({ ...g, items: (data?.items ?? []).filter((m) => m.status === g.status && (!q || `${m.ref} ${m.title} ${m.tickets.join(' ')} ${m.reviewers.map((r) => r.username).join(' ')}`.toLowerCase().includes(q))) }))
  const visible = groups.flatMap((g) => (hidden.has(g.status) ? [] : g.items))
  const selected = data?.items.find((m) => m.key === selectedKey) ?? visible[0] ?? null
  useKeep('my-mrs', selected?.key)

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (keyTaken(e)) return
      const at = selected ? visible.findIndex((m) => m.key === selected.key) : -1
      if (e.key === 'j' && visible.length) setSelectedKey(visible[Math.min(at + 1, visible.length - 1)].key)
      else if (e.key === 'k' && visible.length) setSelectedKey(visible[Math.max(at - 1, 0)].key)
      else if (e.key === 'g' && selected) window.open(selected.url, '_blank', 'noreferrer')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const toggle = (s: MyStatus) => setHidden((h) => (h.has(s) ? new Set([...h].filter((x) => x !== s)) : new Set([...h, s])))
  const open = (data?.items ?? []).filter((m) => m.status !== 'merged').length
  const count = (s: MyStatus) => (data?.items ?? []).filter((m) => m.status === s).length

  return (
    <div className="inbox">
      <header className="chat-head">
        <div>
          <h2>{data?.fetchedAt ? `${open} open · ${count('action')} your turn · ${count('ready')} ready to merge` : 'My MRs'}</h2>
          <p className="muted small">
            GitLab MRs you wrote{data?.me ? ` (@${data.me})` : ''}. {data?.fetchedAt ? `Updated ${ago(data.fetchedAt)}.` : ''} Keys: <kbd>j</kbd> <kbd>k</kbd> move, <kbd>g</kbd> open in GitLab.
          </p>
        </div>
        <div className="row review-tools">
          <button className="ghost" disabled={data?.refreshing} onClick={() => api<MyMrsData>('/api/my-mrs/refresh', { method: 'POST' }).then(onData)}>
            {data?.refreshing ? 'Refreshing...' : 'Refresh'}
          </button>
        </div>
      </header>
      {data?.error && <div className="error review-error">{data.error}</div>}
      <div className="inbox-split">
        <SideList>
          <input className="review-search" placeholder="Filter: repo, title, ticket, reviewer" value={query} onChange={(e) => setQuery(e.target.value)} />
          {!data || (!data.fetchedAt && data.refreshing) ? (
            <p className="muted small">Loading your MRs from GitLab...</p>
          ) : (
            groups.map(
              (g) =>
                g.items.length > 0 && (
                  <div key={g.status} className="review-group">
                    <button className="inbox-sep review-sep" aria-expanded={!hidden.has(g.status)} onClick={() => toggle(g.status)}>
                      {hidden.has(g.status) ? '▸' : '▾'} {g.label} ({g.items.length})
                    </button>
                    {!hidden.has(g.status) && g.items.map((m) => <Row key={m.key} mr={m} selected={m.key === selected?.key} onSelect={() => setSelectedKey(m.key)} />)}
                  </div>
                ),
            )
          )}
          {data?.fetchedAt && !data.items.length && !data.error && <p className="muted small">You have no open MRs.</p>}
        </SideList>
        <div className="inbox-detail-pane">
          {selected ? <Detail key={selected.key} mr={selected} me={data?.me ?? ''} sessions={sessions} onOpenRun={onOpenRun} onOpenSession={onOpenSession} /> : <div className="muted inbox-empty">Pick an MR on the left.</div>}
        </div>
      </div>
    </div>
  )
}

const iconsOf = (m: MyMr) => ({ url: m.url, ref: m.ref, approved: m.approvedBy.length > 0 && m.approvalsLeft === 0, by: m.approvedBy, state: m.status === 'merged' ? 'merged' : 'opened', draft: m.draft, threads: m.openThreads, pipeline: m.pipeline ?? undefined, conflicts: m.conflicts })

function Row({ mr: m, selected, onSelect }: { mr: MyMr; selected: boolean; onSelect: () => void }) {
  const ref = useShowSelected(selected)
  const open = (e: React.SyntheticEvent) => {
    e.stopPropagation()
    e.preventDefault()
    window.open(m.url, '_blank', 'noopener')
  }
  return (
    <button ref={ref} className={`inbox-row review-row ${selected ? 'selected' : ''} ${m.status === 'action' || m.status === 'ready' ? 'unread' : ''}`} onClick={onSelect}>
      <div className="inbox-row-top">
        {/* A button cannot hold a link, so this one opens by script. */}
        <span role="link" tabIndex={0} className="mr-ref" title="Open in GitLab" onClick={open} onKeyDown={(e) => e.key === 'Enter' && open(e)}>
          <MrIcons mr={iconsOf(m)}>{short(m.ref)}</MrIcons>
        </span>
        <span className="meta">{ago(m.mergedAt ?? m.updatedAt)}</span>
      </div>
      <div className="title">{m.title}</div>
      {m.status !== 'merged' && <div className="inbox-row-detail">{m.reason}</div>}
    </button>
  )
}

function Detail({ mr: m, me, sessions, onOpenRun, onOpenSession }: { mr: MyMr; me: string; sessions: InboxItem[]; onOpenRun: (id: string) => void; onOpenSession: (sessionId: string) => void }) {
  const [busy, setBusy] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [showResolved, setShowResolved] = useState(false)
  // The Claude session that opened this MR, when it is still in the inbox.
  const session = sessions.find((i) => i.key.startsWith('claude:') && i.links.some((l) => l.href === m.url))
  const sessionId = session?.key.slice('claude:'.length)
  const merged = m.status === 'merged'
  const open = m.threads.filter((t) => !t.resolved)
  const resolved = m.threads.filter((t) => t.resolved)
  const blocked = m.mergeStatus && m.mergeStatus !== 'mergeable' ? BLOCKED[m.mergeStatus] : undefined

  async function act(name: string, run: () => Promise<void>) {
    setBusy(name)
    setError(null)
    await run().catch((err) => setError((err as Error).message))
    setBusy('')
  }

  return (
    <div className="detail">
      <div className="detail-bar">
        <div className="detail-title">
          <span className={`state ${GROUP[m.status].state}`}>{merged ? 'Merged' : GROUP[m.status].label}</span>
          <h3>{m.title}</h3>
        </div>
        <div className="meta">
          <a href={m.url} target="_blank" rel="noreferrer">
            {m.ref}
          </a>{' '}
          · {m.sourceBranch} → {m.targetBranch} · {merged ? `merged ${ago(m.mergedAt ?? null)}` : `updated ${ago(m.updatedAt)}`}
        </div>
        {!merged && <div className="review-why">{m.reason}</div>}
        <div className="review-facts">
          <Fact label="Approvals" value={`${m.approvedBy.length ? m.approvedBy.map((u) => `@${u}`).join(', ') : 'none'}${m.approvalsLeft && !merged ? ` · ${m.approvalsLeft} more needed` : m.approvalsRequired === 0 ? ' · none required' : ''}`} tone={m.approvedBy.length && !m.approvalsLeft ? 'ok' : undefined} />
          <Fact label="Pipeline" value={m.pipeline ?? 'none'} tone={m.pipeline === 'success' ? 'ok' : m.pipeline === 'failed' ? 'bad' : undefined} />
          <Fact label="Open threads" value={open.length ? `${open.length}${m.toAnswer ? ` · ${m.toAnswer} for you to answer` : open.some((t) => t.mine) ? ` · ${open.filter((t) => t.mine).length} opened by you` : ' · all answered'}` : 'none'} tone={m.toAnswer ? 'warn' : undefined} />
          <Fact label="Last push" value={ago(m.lastPushAt)} />
          {m.conflicts && <Fact label="Conflicts" value="has conflicts" tone="bad" />}
          {!merged && blocked && <Fact label="Merge" value={`not yet: ${blocked}`} />}
          {m.autoMerge && !merged && <Fact label="Merge" value="when the pipeline passes" tone="ok" />}
          {m.tickets.length > 0 && (
            <div>
              <div className="meta">Ticket</div>
              <Markdown text={m.tickets.join(', ')} />
            </div>
          )}
        </div>
        <div className="row inbox-actions">
          <a className="chip-link" href={m.url} target="_blank" rel="noreferrer">
            Open in GitLab
          </a>
          {!merged && open.length > 0 && session?.can.reply && sessionId && (
            <button
              className="primary"
              disabled={!!busy}
              title="Asks the session that opened this MR to work through the open review threads"
              onClick={async () => {
                if (!(await agreeFeedback(short(m.ref), open.length, m.approvedBy.length > 0))) return
                await act('feedback', async () => {
                  await api('/api/inbox/feedback', { method: 'POST', body: JSON.stringify({ key: session.key, mr: m.url }) })
                  onOpenSession(sessionId)
                })
              }}
            >
              {busy === 'feedback' ? 'Asking...' : 'Address feedback'}
            </button>
          )}
          {!merged &&
            (isLive(m.valet) ? (
              <button className="ghost" onClick={() => onOpenRun(m.valet!.id)}>
                Reviewing...
              </button>
            ) : (
              <button
                className="ghost"
                disabled={!!busy}
                title="Runs review-mr in a new session that did not write the code. Findings stay in valet: nothing is posted to GitLab."
                onClick={() => act('review', async () => onOpenRun((await api<{ id: string }>('/api/runs', { method: 'POST', body: JSON.stringify({ kind: 'review', mr: m.url }) })).id))}
              >
                {busy === 'review' ? 'Starting...' : 'Review with valet'}
              </button>
            ))}
          {sessionId && (
            <button className="ghost" onClick={() => onOpenSession(sessionId)}>
              Open its session
            </button>
          )}
        </div>
        {error && <div className="error small">{error}</div>}
      </div>
      <div className="detail-body">
        <h4 className="thread-head">Reviewers</h4>
        {m.reviewers.length ? (
          <div className="reviewers">
            {m.reviewers.map((r) => (
              <div key={r.username}>
                <span>@{r.username}</span>
                <span className={`pill ${REVIEWER[r.state].tone}`}>{REVIEWER[r.state].label}</span>
              </div>
            ))}
          </div>
        ) : (
          <p className="muted small">Nobody is asked to review it.</p>
        )}
        {m.valet?.verdict && (
          <div className="card">
            <div className="card-label">Review by valet · {ago(m.valet.startedAt)}</div>
            <p className="verdict">
              <span className={`pill ${VERDICT[m.valet.verdict].tone}`}>{VERDICT[m.valet.verdict].label}</span> {m.valet.reason}
            </p>
            {m.valet.stale && <p className="tone-warn small">You pushed since, so this is about an older commit.</p>}
          </div>
        )}
        <h4 className="thread-head">Open threads ({open.length})</h4>
        {!open.length && <p className="muted small">None.</p>}
        {/* Waiting for you first. */}
        {[...open.filter((t) => t.lastAuthor !== me), ...open.filter((t) => t.lastAuthor === me)].map((t, n) => (
          <ThreadCard key={`o${n}`} t={t} me={me} />
        ))}
        {resolved.length > 0 && (
          <button className="link" onClick={() => setShowResolved(!showResolved)}>
            {showResolved ? 'Hide' : 'Show'} {resolved.length} resolved thread{resolved.length === 1 ? '' : 's'}
          </button>
        )}
        {showResolved && resolved.map((t, n) => <ThreadCard key={`r${n}`} t={t} me={me} />)}
      </div>
    </div>
  )
}
