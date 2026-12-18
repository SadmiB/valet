import { useEffect, useRef, useState } from 'react'
import { api } from './api.ts'
import { Markdown } from './Markdown.tsx'

type ReviewStatus = 'rereview' | 'pending' | 'waiting' | 'approved' | 'draft'

interface Thread {
  author: string
  mine: boolean
  resolved: boolean
  body: string
  createdAt: string
  replies: number
  lastAuthor: string
  lastAt: string
  lastBody: string
}

interface ReviewMr {
  key: string
  ref: string
  title: string
  url: string
  project: string
  author: string
  authorName: string
  draft: boolean
  sourceBranch: string
  targetBranch: string
  updatedAt: string
  conflicts: boolean
  mergeStatus: string
  pipeline: string | null
  approved: boolean
  approvalsRequired: number
  approvalsLeft: number
  approvedBy: string[]
  approvedByMe: boolean
  lastPushAt: string
  myLastAt: string | null
  threads: Thread[]
  counts: { mineOpen: number; mineResolved: number; othersOpen: number; othersResolved: number }
  status: ReviewStatus
  reason: string
  needsYou: boolean
  headSha: string
  mergeable: boolean
  autoMerge: boolean
  squash: boolean
  removeBranch: boolean
  can: { approve: boolean; merge: boolean }
}

export interface ReviewsData {
  me: string | null
  items: ReviewMr[]
  needsYou: number
  fetchedAt: string | null
  refreshing: boolean
  error: string | null
}

const GROUPS: { status: ReviewStatus; label: string }[] = [
  { status: 'rereview', label: 'Re-review' },
  { status: 'pending', label: 'Needs your review' },
  { status: 'waiting', label: 'Waiting on author' },
  { status: 'approved', label: 'Approved by you' },
  { status: 'draft', label: 'Draft' },
]
const LABEL = Object.fromEntries(GROUPS.map((g) => [g.status, g.label])) as Record<ReviewStatus, string>

function ago(iso: string | null) {
  if (!iso) return ''
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000))
  if (m < 1) return 'just now'
  if (m < 60) return `${m} min ago`
  if (m < 60 * 24) return `${Math.round(m / 60)} h ago`
  return `${Math.round(m / 1440)} d ago`
}

/** Polls the review list (the server caches it and refreshes from GitLab every few minutes). */
export function useReviews(): { data: ReviewsData | null; set: (d: ReviewsData) => void } {
  const [data, setData] = useState<ReviewsData | null>(null)
  useEffect(() => {
    let stop = false
    let timer: ReturnType<typeof setTimeout>
    const load = () =>
      api<ReviewsData>('/api/reviews')
        .then((d) => {
          if (stop) return
          setData(d)
          // Poll quickly while the first fetch from GitLab is running, then once a minute.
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

export function ReviewsView({ data, onData, onOpenRun }: { data: ReviewsData | null; onData: (d: ReviewsData) => void; onOpenRun: (id: string) => void }) {
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [hidden, setHidden] = useState<Set<ReviewStatus>>(new Set(['draft']))
  const [query, setQuery] = useState('')
  const [notice, setNotice] = useState<string | null>(null)

  const q = query.trim().toLowerCase()
  const match = (m: ReviewMr) => !q || `${m.ref} ${m.title} ${m.author} ${m.authorName}`.toLowerCase().includes(q)
  const groups = GROUPS.map((g) => ({ ...g, items: (data?.items ?? []).filter((m) => m.status === g.status && match(m)) }))
  const visible = groups.flatMap((g) => (hidden.has(g.status) ? [] : g.items))
  const selected = data?.items.find((m) => m.key === selectedKey) ?? visible[0] ?? null

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test((e.target as HTMLElement).tagName)) return
      const at = selected ? visible.findIndex((m) => m.key === selected.key) : -1
      if (e.key === 'j' && visible.length) setSelectedKey(visible[Math.min(at + 1, visible.length - 1)].key)
      else if (e.key === 'k' && visible.length) setSelectedKey(visible[Math.max(at - 1, 0)].key)
      else if (e.key === 'g' && selected) window.open(selected.url, '_blank', 'noreferrer')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  const toggle = (s: ReviewStatus) =>
    setHidden((h) => {
      const n = new Set(h)
      n.has(s) ? n.delete(s) : n.add(s)
      return n
    })

  return (
    <div className="inbox">
      <header className="chat-head">
        <div>
          <h2>{data ? (data.needsYou ? `${data.needsYou} MR${data.needsYou === 1 ? '' : 's'} need your review` : 'No MR needs your review') : 'Reviews'}</h2>
          <p className="muted small">
            Open GitLab MRs where you are a reviewer{data?.me ? ` (@${data.me})` : ''}.{' '}
            {data?.fetchedAt ? `Updated ${ago(data.fetchedAt)}.` : ''} Keys: <kbd>j</kbd> <kbd>k</kbd> move, <kbd>g</kbd> open in GitLab.
          </p>
          {notice && (
            <p className="notice small" onClick={() => setNotice(null)}>
              ✓ {notice}
            </p>
          )}
        </div>
        <div className="row">
          <input className="review-search" placeholder="Filter: repo, title, author" value={query} onChange={(e) => setQuery(e.target.value)} />
          <button
            className="ghost"
            disabled={data?.refreshing}
            onClick={() => api<ReviewsData>('/api/reviews/refresh', { method: 'POST' }).then(onData)}
          >
            {data?.refreshing ? 'Refreshing...' : 'Refresh'}
          </button>
        </div>
      </header>

      {data?.error && <div className="error review-error">{data.error}</div>}

      <div className="inbox-split">
        <div className="inbox-list">
          {!data || (!data.fetchedAt && data.refreshing) ? (
            <p className="muted small">Loading MRs from GitLab (about 25 seconds the first time)...</p>
          ) : (
            groups.map(
              (g) =>
                g.items.length > 0 && (
                  <div key={g.status} className="review-group">
                    <button className="inbox-sep review-sep" onClick={() => toggle(g.status)}>
                      {hidden.has(g.status) ? '▸' : '▾'} {g.label} ({g.items.length})
                    </button>
                    {!hidden.has(g.status) &&
                      g.items.map((m) => <Row key={m.key} mr={m} selected={m.key === selected?.key} onSelect={() => setSelectedKey(m.key)} />)}
                  </div>
                ),
            )
          )}
          {data?.fetchedAt && !data.items.length && <p className="muted small">No open MRs where you are a reviewer.</p>}
        </div>
        <div className="inbox-detail-pane">
          {selected ? <Detail key={selected.key} mr={selected} me={data?.me ?? ''} onOpenRun={onOpenRun} onData={onData} onNotice={setNotice} /> : <div className="muted inbox-empty">Pick an MR on the left.</div>}
        </div>
      </div>
    </div>
  )
}

function Row({ mr: m, selected, onSelect }: { mr: ReviewMr; selected: boolean; onSelect: () => void }) {
  const ref = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView({ block: 'nearest' })
  }, [selected])
  const open = m.counts.mineOpen + m.counts.othersOpen
  return (
    <button ref={ref} className={`inbox-row review-row ${m.status} ${selected ? 'selected' : ''} ${m.needsYou ? 'unread' : ''}`} onClick={onSelect}>
      <div className="inbox-row-top">
        <span className="meta">{m.ref.replace(/^peter-park\//, '')}</span>
        <span className="meta">{ago(m.updatedAt)}</span>
      </div>
      <div className="title">{m.title}</div>
      <div className="review-badges">
        <span className="meta">@{m.author}</span>
        {open > 0 && <span className="pill warn">{open} open</span>}
        {m.counts.mineResolved + m.counts.othersResolved > 0 && <span className="pill">{m.counts.mineResolved + m.counts.othersResolved} resolved</span>}
        {m.pipeline === 'failed' && <span className="pill bad">pipeline failed</span>}
        {m.conflicts && <span className="pill bad">conflicts</span>}
        {m.approved && <span className="pill ok" title="The MR has all the approvals it needs">MR approved</span>}
      </div>
    </button>
  )
}

// Pipelines still going: merging then sets auto-merge instead of merging now.
const RUNNING = new Set(['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'scheduled'])

// Why GitLab won't merge yet, in plain words (detailed_merge_status values).
const BLOCKED: Record<string, string> = {
  not_approved: 'it still needs approvals',
  discussions_not_resolved: 'threads are still open',
  draft_status: 'it is a draft',
  conflict: 'it has conflicts',
  need_rebase: 'it needs a rebase',
  ci_must_pass: 'the pipeline must pass first',
  ci_still_running: 'the pipeline is still running',
  checking: 'GitLab is still checking it',
  blocked_status: 'another MR blocks it',
  requested_changes: 'a reviewer requested changes',
  jira_association_missing: 'it needs a Jira issue',
  security_policy_violations: 'a security policy blocks it',
}

function Detail({
  mr: m,
  me,
  onOpenRun,
  onData,
  onNotice,
}: {
  mr: ReviewMr
  me: string
  onOpenRun: (id: string) => void
  onData: (d: ReviewsData) => void
  onNotice: (text: string) => void
}) {
  const [busy, setBusy] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [showResolved, setShowResolved] = useState(false)

  // Approve, revoke or merge on GitLab after a confirm that says exactly what changes.
  async function act(action: 'approve' | 'unapprove' | 'merge', question: string, notice: (done: string) => string) {
    if (!confirm(question)) return
    setBusy(action)
    setError(null)
    try {
      const res = await api<ReviewsData & { done: string }>(`/api/reviews/${action}`, { method: 'POST', body: JSON.stringify({ key: m.key }) })
      onNotice(notice(res.done))
      onData(res)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy('')
    }
  }

  const pipelineRunning = !!m.pipeline && RUNNING.has(m.pipeline)
  // GitLab decides in the end; this only hides a button that would surely be refused.
  const blockedBy = m.mergeable ? null : pipelineRunning && m.mergeStatus === 'ci_still_running' ? null : (BLOCKED[m.mergeStatus] ?? m.mergeStatus.replace(/_/g, ' '))
  // GitLab may allow a merge that still deserves a second look: say so in the confirm.
  const openThreads = m.counts.mineOpen + m.counts.othersOpen
  const mergeWarnings = [
    m.pipeline === 'failed' ? 'Its pipeline FAILED.' : !m.pipeline ? 'It has no pipeline.' : null,
    !m.approved ? 'It is not approved yet.' : null,
    openThreads ? `${openThreads} thread${openThreads > 1 ? 's are' : ' is'} still open.` : null,
  ]
    .filter(Boolean)
    .map((w) => `\n⚠ ${w}`)
    .join('')
  const mergeHow = [m.squash ? 'squashed' : null, m.removeBranch ? `deletes ${m.sourceBranch}` : null].filter(Boolean).join(', ')

  async function start(name: string, body: unknown) {
    setBusy(name)
    setError(null)
    try {
      const { id } = await api<{ id: string }>('/api/runs', { method: 'POST', body: JSON.stringify(body) })
      onOpenRun(id)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy('')
    }
  }

  const open = m.threads.filter((t) => !t.resolved)
  const resolved = m.threads.filter((t) => t.resolved)
  const checkThreads = [
    `Check my review threads on ${m.url} (I am @${me}).`,
    `Use glab to read the MR, its discussions and the commits pushed after each of my threads.`,
    `For each thread I started, say whether the latest code addresses it (addressed, partly, not addressed) with the file and line as evidence, and whether the author's reply holds up.`,
    `End with a recommendation: approve, or which threads still block.`,
    `Do not post, reply, resolve or approve anything on GitLab: this is read-only.`,
  ].join('\n')

  return (
    <div className="detail">
      <div className="detail-bar">
        <div className="detail-title">
          <span className={`state ${m.status}`}>{LABEL[m.status]}</span>
          <h3>{m.title}</h3>
        </div>
        <div className="meta">
          {m.ref} · by {m.authorName || m.author} (@{m.author}) · {m.sourceBranch} → {m.targetBranch} · updated {ago(m.updatedAt)}
        </div>
        <div className="review-why">{m.reason}</div>
        <div className="review-facts">
          <Fact label="Approvals" value={`${m.approvalsRequired - m.approvalsLeft > 0 ? m.approvedBy.join(', ') : 'none'}${m.approvalsRequired ? ` · ${m.approvalsLeft} more needed` : ''}`} tone={m.approved ? 'ok' : undefined} />
          <Fact label="Pipeline" value={m.pipeline ?? 'none'} tone={m.pipeline === 'success' ? 'ok' : m.pipeline === 'failed' ? 'bad' : undefined} />
          <Fact label="Your threads" value={`${m.counts.mineOpen} open · ${m.counts.mineResolved} resolved`} tone={m.counts.mineOpen ? 'warn' : undefined} />
          <Fact label="Others' threads" value={`${m.counts.othersOpen} open · ${m.counts.othersResolved} resolved`} />
          <Fact label="Last push" value={ago(m.lastPushAt)} />
          <Fact label="Your last comment" value={m.myLastAt ? ago(m.myLastAt) : 'never'} />
          {m.conflicts && <Fact label="Merge" value="has conflicts" tone="bad" />}
          <Fact label="Merge status" value={m.mergeStatus.replace(/_/g, ' ')} />
        </div>
        <div className="row inbox-actions">
          {m.can.approve && !m.approvedByMe && (
            <button
              className="approve"
              disabled={!!busy}
              title={`Approves commit ${m.headSha.slice(0, 8)}. If the author pushed since, GitLab refuses.`}
              onClick={() =>
                act(
                  'approve',
                  `Approve ${m.ref} on GitLab as @${me}?\n\n"${m.title}"\nCommit ${m.headSha.slice(0, 8)}${m.counts.mineOpen ? `\n\nYou still have ${m.counts.mineOpen} open thread${m.counts.mineOpen > 1 ? 's' : ''} on it.` : ''}`,
                  () => `Approved ${m.ref}.`,
                )
              }
            >
              {busy === 'approve' ? 'Approving...' : 'Approve'}
            </button>
          )}
          {m.approvedByMe && (
            <button
              className="ghost"
              disabled={!!busy}
              onClick={() => act('unapprove', `Revoke your approval of ${m.ref} on GitLab?`, () => `Revoked your approval of ${m.ref}.`)}
            >
              {busy === 'unapprove' ? 'Revoking...' : 'Revoke approval'}
            </button>
          )}
          {m.can.merge && !m.draft && !m.autoMerge && (
            <button
              className="merge"
              disabled={!!busy || !!blockedBy}
              title={blockedBy ? `GitLab won't merge it yet: ${blockedBy}.` : `Merges commit ${m.headSha.slice(0, 8)} into ${m.targetBranch}${mergeHow ? ` (${mergeHow})` : ''}.`}
              onClick={() =>
                act(
                  'merge',
                  pipelineRunning
                    ? `Set ${m.ref} to merge into ${m.targetBranch} when its pipeline passes?\n\n"${m.title}"\nCommit ${m.headSha.slice(0, 8)}${mergeHow ? `, ${mergeHow}` : ''}.`
                    : `Merge ${m.ref} into ${m.targetBranch} now?\n\n"${m.title}"\nCommit ${m.headSha.slice(0, 8)}${mergeHow ? `, ${mergeHow}` : ''}.${mergeWarnings}\n\nThis can't be undone from valet.`,
                  (done) => (done === 'auto' ? `${m.ref} will merge when its pipeline passes.` : `Merged ${m.ref} into ${m.targetBranch}.`),
                )
              }
            >
              {busy === 'merge' ? 'Merging...' : pipelineRunning ? 'Merge when pipeline passes' : 'Merge'}
            </button>
          )}
          {m.autoMerge && <span className="pill ok">Merges when the pipeline passes</span>}
          {m.can.merge && !m.draft && !m.autoMerge && blockedBy && <span className="muted small">Can't merge yet: {blockedBy}.</span>}
          <a className="chip-link" href={m.url} target="_blank" rel="noreferrer">
            Open in GitLab
          </a>
          <button className="ghost primary" disabled={!!busy} onClick={() => start('review', { kind: 'review', mr: m.url })}>
            {busy === 'review' ? 'Starting...' : 'Review with valet'}
          </button>
          {m.counts.mineOpen + m.counts.mineResolved > 0 && (
            <button className="ghost" disabled={!!busy} onClick={() => start('check', { kind: 'task', task: checkThreads })} title="Read-only: checks whether the latest commits address your threads">
              {busy === 'check' ? 'Starting...' : 'Check my threads'}
            </button>
          )}
        </div>
        {error && <div className="error small">{error}</div>}
      </div>

      <div className="detail-body">
        {!m.threads.length && <p className="muted small">No review threads yet.</p>}
        {open.length > 0 && <h4 className="thread-head">Open threads ({open.length})</h4>}
        {open.map((t, n) => (
          <ThreadCard key={`o${n}`} t={t} me={me} />
        ))}
        {resolved.length > 0 && (
          <button className="link" onClick={() => setShowResolved((s) => !s)}>
            {showResolved ? 'Hide' : 'Show'} {resolved.length} resolved thread{resolved.length > 1 ? 's' : ''}
          </button>
        )}
        {showResolved && resolved.map((t, n) => <ThreadCard key={`r${n}`} t={t} me={me} />)}
      </div>
    </div>
  )
}

function Fact({ label, value, tone }: { label: string; value: string; tone?: 'ok' | 'bad' | 'warn' }) {
  return (
    <div className="fact">
      <div className="meta">{label}</div>
      <div className={tone ? `tone-${tone}` : ''}>{value}</div>
    </div>
  )
}

function ThreadCard({ t, me }: { t: Thread; me: string }) {
  const answered = t.replies > 0 && t.lastAuthor !== t.author
  return (
    <div className={`thread ${t.resolved ? 'resolved' : ''} ${t.mine ? 'mine' : ''}`}>
      <div className="meta">
        {t.mine ? 'You' : `@${t.author}`} · {ago(t.createdAt)} · {t.resolved ? 'resolved' : 'open'}
        {t.replies > 0 && ` · ${t.replies} repl${t.replies > 1 ? 'ies' : 'y'}`}
      </div>
      <Markdown text={t.body} className="thread-body" />
      {t.replies > 0 && (
        <div className={`thread-last ${answered ? 'answered' : ''}`}>
          <div className="meta">
            Last reply by {t.lastAuthor === me ? 'you' : `@${t.lastAuthor}`} · {ago(t.lastAt)}
          </div>
          <Markdown text={t.lastBody} />
        </div>
      )}
    </div>
  )
}
