import { useEffect, useMemo, useRef, useState } from 'react'
import { SideList } from './Side.tsx'
import { api } from './api.ts'
import { kept, useKeep } from './keep.ts'
import { confirmed, keyTaken, Pick } from './ui.tsx'
import type { InboxItem } from './Inbox.tsx'
import { Markdown } from './Markdown.tsx'

type ReviewStatus = 'rereview' | 'pending' | 'waiting' | 'approved' | 'draft'

export interface Thread {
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
  /** Green, no conflicts, no open threads: only your own look is missing. */
  candidate: boolean
  /** Valet's latest work on this MR. */
  valet?: MrRun
}

type Verdict = 'approve' | 'approve-with-comments' | 'request-changes'

interface AutoRun {
  id: string
  ref: string
  title: string
  url: string
  what: MrRun['what']
  status: string
  startedAt: string
  verdict?: Verdict
  reason?: string
  gone: boolean
}

export interface MrRun {
  id: string
  what: 'review' | 'threads' | 'approval'
  status: string
  startedAt: string
  auto: boolean
  verdict?: Verdict
  reason?: string
  stale: boolean
  /** Its session was closed, so there is nothing to open. */
  gone: boolean
}

type Mode = 'review' | 'threads' | 'auto' | 'approval'

const WHAT: Record<MrRun['what'], string> = { review: 'Review', threads: 'Thread check', approval: 'Approval check' }
export const VERDICT: Record<Verdict, { label: string; tone: string }> = {
  approve: { label: 'approve', tone: 'ok' },
  'approve-with-comments': { label: 'approve with comments', tone: 'ok' },
  'request-changes': { label: 'request changes', tone: 'warn' },
}
export const isLive = (r?: { status: string }) => r?.status === 'running' || r?.status === 'queued'

/** Work going on right now on an MR, and how to open it. */
interface Going {
  label: string
  open: () => void
}

export interface ReviewsData {
  me: string | null
  items: ReviewMr[]
  needsYou: number
  fetchedAt: string | null
  refreshing: boolean
  error: string | null
  work: { running: number; queued: number }
  auto: { enabled: boolean; perDay: number; since: string | null; today: number; held: number; error: string | null; runs: AutoRun[] }
}

const GROUPS: { status: ReviewStatus; label: string }[] = [
  { status: 'rereview', label: 'Re-review' },
  { status: 'pending', label: 'Needs your review' },
  { status: 'waiting', label: 'Waiting on author' },
  { status: 'approved', label: 'Approved by you' },
  { status: 'draft', label: 'Draft' },
]
const LABEL = Object.fromEntries(GROUPS.map((g) => [g.status, g.label])) as Record<ReviewStatus, string>

export function ago(iso: string | null) {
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
          timer = setTimeout(load, d.refreshing ? 3000 : d.work.running + d.work.queued ? 10_000 : 60_000)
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

export function ReviewsView({
  data,
  sessions,
  onData,
  onOpenRun,
  onOpenSession,
}: {
  data: ReviewsData | null
  /** Inbox items: a review started in the chat or a terminal shows on its MR too. */
  sessions: InboxItem[]
  onData: (d: ReviewsData) => void
  onOpenRun: (id: string) => void
  onOpenSession: (sessionId: string) => void
}) {
  const [bulk, setBulk] = useState<'auto' | 'approval' | null>(null)
  const [settings, setSettings] = useState(false)
  const [selectedKey, setSelectedKey] = useState<string | null>(() => kept('reviews'))
  const [hidden, setHidden] = useState<Set<ReviewStatus>>(new Set(['draft']))
  const [query, setQuery] = useState('')
  const [notice, setNotice] = useState<string | null>(null)

  const q = query.trim().toLowerCase()
  const match = (m: ReviewMr) => !q || `${m.ref} ${m.title} ${m.author} ${m.authorName}`.toLowerCase().includes(q)
  const groups = GROUPS.map((g) => ({ ...g, items: (data?.items ?? []).filter((m) => m.status === g.status && match(m)) }))
  const matching = (data?.items ?? []).filter(match)
  const toReview = matching.filter((m) => m.needsYou)
  const candidates = matching.filter((m) => m.candidate)

  const outside = useMemo(() => sessions.filter((i) => i.state === 'working' && i.key.startsWith('claude:') && /\breview/i.test(`${i.title} ${i.intent ?? ''}`)), [sessions])
  const goingOn = (m: ReviewMr): Going | null => {
    if (m.valet && isLive(m.valet)) return { label: `${WHAT[m.valet.what]} ${m.valet.status === 'queued' ? 'queued' : 'in progress'}`, open: () => onOpenRun(m.valet!.id) }
    const name = new RegExp(`(^|[^\\w-])${m.ref.split('/').pop()!.replace(/[.]/g, '\\.')}(?!\\d)`)
    // What you asked for, not every MR the session happens to mention.
    const s = outside.find((i) => name.test(i.intent ?? i.title) || new RegExp(`${m.url.replace(/[.]/g, '\\.')}(?!\\d)`).test(i.intent ?? ''))
    return s ? { label: 'Review in progress', open: () => onOpenSession(s.key.slice('claude:'.length)) } : null
  }
  const work = data?.work
  const visible = groups.flatMap((g) => (hidden.has(g.status) ? [] : g.items))
  const selected = data?.items.find((m) => m.key === selectedKey) ?? visible[0] ?? null
  useKeep('reviews', selected?.key)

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
          <h2>{data ? (data.needsYou ? `${data.needsYou} MR${data.needsYou === 1 ? '' : 's'} need your review` : 'No MR needs your review') : 'Review tasks'}</h2>
          <p className="muted small">
            Open GitLab MRs where you are a reviewer{data?.me ? ` (@${data.me})` : ''}.{' '}
            {data?.fetchedAt ? `Updated ${ago(data.fetchedAt)}.` : ''} Keys: <kbd>j</kbd> <kbd>k</kbd> move, <kbd>g</kbd> open in GitLab.
          </p>
          {data?.auto.enabled && (data.auto.held > 0 || data.auto.error) && (
            <p className="small tone-warn">
              {data.auto.error ?? `Auto review reached today's limit of ${data.auto.perDay}: ${data.auto.held} new MR${data.auto.held === 1 ? ' waits' : 's wait'} until tomorrow.`}
            </p>
          )}
          {work && work.running + work.queued > 0 && (
            <p className="small">
              Valet is working on your reviews: {work.running} running{work.queued ? `, ${work.queued} queued` : ''}.{' '}
              {work.queued > 0 && (
                <button className="link small" onClick={() => api<ReviewsData>('/api/reviews/cancel-queued', { method: 'POST' }).then(onData)}>
                  Cancel the queued ones
                </button>
              )}
            </p>
          )}
          {notice && (
            <p className="notice small" onClick={() => setNotice(null)}>
              ✓ {notice}
            </p>
          )}
        </div>
        <div className="row review-tools">
          <button className={`ghost ${bulk === 'auto' ? 'primary' : ''}`} disabled={!toReview.length} onClick={() => (setSettings(false), setBulk(bulk === 'auto' ? null : 'auto'))}>
            Review all ({toReview.length})
          </button>
          <button className={`ghost ${bulk === 'approval' ? 'primary' : ''}`} disabled={!candidates.length} onClick={() => (setSettings(false), setBulk(bulk === 'approval' ? null : 'approval'))}>
            Approval candidates ({candidates.length})
          </button>
          <button className={`ghost ${settings ? 'primary' : ''}`} disabled={!data} onClick={() => (setBulk(null), setSettings(!settings))}>
            <i className={`auto-dot ${data?.auto.enabled ? 'on' : ''}`} /> Auto review: {data?.auto.enabled ? 'on' : 'off'}
          </button>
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
        <SideList>
          <input className="review-search" placeholder="Filter: repo, title, author" value={query} onChange={(e) => setQuery(e.target.value)} />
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
                      g.items.map((m) => <Row key={m.key} mr={m} going={goingOn(m)} selected={!bulk && !settings && m.key === selected?.key} onSelect={() => (setBulk(null), setSettings(false), setSelectedKey(m.key))} />)}
                  </div>
                ),
            )
          )}
          {data?.fetchedAt && !data.items.length && <p className="muted small">No open MRs where you are a reviewer.</p>}
        </SideList>
        <div className="inbox-detail-pane">
          {settings && data ? (
            <AutoSettings auto={data.auto} onData={onData} onOpenRun={onOpenRun} onShow={(ref) => (data.items.some((m) => m.key === ref) ? () => (setSettings(false), setSelectedKey(ref)) : undefined)} onClose={() => setSettings(false)} />
          ) : bulk ? (
            <Bulk
              key={bulk}
              mode={bulk}
              mrs={bulk === 'auto' ? toReview : candidates}
              goingOn={goingOn}
              onClose={() => setBulk(null)}
              onStarted={(d, text) => {
                onData(d)
                setNotice(text)
                setBulk(null)
              }}
            />
          ) : selected ? <Detail key={selected.key} mr={selected} going={goingOn(selected)} me={data?.me ?? ''} onOpenRun={onOpenRun} onData={onData} onNotice={setNotice} /> : <div className="muted inbox-empty">Pick an MR on the left.</div>}
        </div>
      </div>
    </div>
  )
}

/** Auto review: what it does, its daily limit, and one button to turn it on or off. */
function AutoSettings({ auto, onData, onOpenRun, onShow, onClose }: { auto: ReviewsData['auto']; onData: (d: ReviewsData) => void; onOpenRun: (id: string) => void; /** Opens the MR in the list, when it is still there. */ onShow: (ref: string) => (() => void) | undefined; onClose: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  async function change(body: { enabled?: boolean; perDay?: number }) {
    setBusy(true)
    setError(null)
    try {
      onData(await api<ReviewsData>('/api/reviews/auto', { method: 'POST', body: JSON.stringify(body) }))
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="detail">
      <div className="detail-bar">
        <div className="detail-title">
          <span className={`state ${auto.enabled ? 'done' : ''}`}>{auto.enabled ? 'On' : 'Off'}</span>
          <h3>Auto review</h3>
        </div>
        <p className="muted small">
          {auto.enabled ? `On since ${ago(auto.since)}. ${auto.today} of ${auto.perDay} reviews used today.` : 'Valet reviews new MRs and re-checks your threads by itself, so the verdict is there when you open them.'}
        </p>
        <div className="row inbox-actions">
          <button className={auto.enabled ? 'ghost danger' : 'primary'} disabled={busy} onClick={() => change({ enabled: !auto.enabled })}>
            {busy ? 'Saving...' : auto.enabled ? 'Turn off' : 'Turn on'}
          </button>
          <span className="auto-limit">
            At most
            <Pick label="Reviews a day" value={String(auto.perDay)} disabled={busy} onChange={(v) => change({ perDay: Number(v) })} options={[...new Set([3, 5, 10, 20, auto.perDay])].sort((a, b) => a - b).map(String)} />
            a day
          </span>
          <button className="ghost" onClick={onClose}>
            Close
          </button>
        </div>
        {error && <div className="error small">{error}</div>}
      </div>
      <div className="detail-body">
        <h4 className="thread-head">Reviewed by itself ({auto.runs.length})</h4>
        {!auto.runs.length && <p className="muted small">Nothing yet. What it reviews is listed here with the verdict.</p>}
        <div className="auto-runs">
          {auto.runs.map((r) => {
            const show = onShow(r.ref)
            return (
              <div key={`${r.id}${r.ref}`} className="auto-run">
                <div className="auto-run-top">
                  {show ? (
                    <button className="link" title="Show it in the list" onClick={show}>
                      {r.title}
                    </button>
                  ) : (
                    <b>{r.title}</b>
                  )}
                  {isLive(r) ? (
                    <span className="pill info">{r.status === 'queued' ? 'Queued' : 'In progress'}</span>
                  ) : r.verdict ? (
                    <span className={`pill ${VERDICT[r.verdict].tone}`}>{VERDICT[r.verdict].label}</span>
                  ) : (
                    <span className="pill">{r.status === 'done' ? 'No verdict' : r.status}</span>
                  )}
                </div>
                {r.reason && <Markdown text={r.reason} />}
                <div className="meta">
                  {r.ref.split('/').pop()} · {WHAT[r.what]} · {ago(r.startedAt)} ·{' '}
                  <a href={r.url} target="_blank" rel="noreferrer">
                    Open MR ↗
                  </a>
                  {!r.gone && (
                    <>
                      {' · '}
                      <button className="link" onClick={() => onOpenRun(r.id)}>
                        Open the session
                      </button>
                    </>
                  )}
                  {!show && ' · no longer in your review list'}
                </div>
              </div>
            )
          })}
        </div>
        <h4 className="thread-head">How it works</h4>
        <ul className="plain">
          <li>New MRs: each one that newly asks for your review gets one full review with the expert panel. Drafts count once they are ready.</li>
          <li>Re-reviews: when the author pushes or replies in your threads, it checks whether your threads were addressed. It waits until nothing new came in for 10 minutes, then checks once.</li>
          <li>What is already waiting when you turn it on is left alone: use Review all for that.</li>
          <li>It looks every few minutes while valet runs, and at most 3 reviews run at once.</li>
          <li>It never approves or merges: valet blocks that in every review session, so approving stays with you. It is also told to post nothing on GitLab.</li>
          <li>Turning it off stops new pickups. Reviews already started or queued go on.</li>
        </ul>
      </div>
    </div>
  )
}

/** Pick MRs for one read-only pass over many: nothing starts before you press the button. */
function Bulk({
  mode,
  mrs,
  goingOn,
  onClose,
  onStarted,
}: {
  mode: 'auto' | 'approval'
  mrs: ReviewMr[]
  goingOn: (m: ReviewMr) => Going | null
  onClose: () => void
  onStarted: (d: ReviewsData, text: string) => void
}) {
  // Already covered: being worked on, or it has a verdict for the current commit.
  const covered = (m: ReviewMr) => (goingOn(m) ? 'in progress' : m.valet?.verdict && !m.valet.stale ? `verdict: ${VERDICT[m.valet.verdict].label}` : null)
  const [off, setOff] = useState<Set<string>>(() => new Set(mrs.filter(covered).map((m) => m.key)))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const picked = mrs.filter((m) => !off.has(m.key) && !goingOn(m))
  const plan = (m: ReviewMr) => (mode === 'approval' ? 'approval check' : m.counts.mineOpen + m.counts.mineResolved ? 'check of your threads' : 'full review')

  async function start() {
    setBusy(true)
    setError(null)
    try {
      const d = await api<ReviewsData>('/api/reviews/start', { method: 'POST', body: JSON.stringify({ keys: picked.map((m) => m.key), mode }) })
      onStarted(d, `Started on ${picked.length} MR${picked.length > 1 ? 's' : ''}. They are in the inbox under Reviews.`)
    } catch (err) {
      setError((err as Error).message)
      setBusy(false)
    }
  }

  return (
    <div className="detail">
      <div className="detail-bar">
        <div className="detail-title">
          <h3>{mode === 'approval' ? 'Check approval candidates' : 'Review all'}</h3>
        </div>
        <p className="muted small">
          {mode === 'approval'
            ? 'These MRs have a green pipeline, no conflicts and no open threads, and you can approve them. Claude reads each diff and says whether to approve.'
            : 'MRs that need you. Where you have threads, Claude checks whether they were addressed; the others get a full review with the expert panel, which takes longer and costs more.'}{' '}
          At most 3 sessions run at once, the rest wait. Read-only: nothing is posted or approved on GitLab, and each MR shows its verdict here when done.
        </p>
        <div className="row inbox-actions">
          <button className="primary" disabled={busy || !picked.length} onClick={start}>
            {busy ? 'Starting...' : `${mode === 'approval' ? 'Check' : 'Review'} ${picked.length} MR${picked.length === 1 ? '' : 's'}`}
          </button>
          <button className="ghost" onClick={() => setOff(picked.length ? new Set(mrs.map((m) => m.key)) : new Set())}>
            {picked.length ? 'Select none' : 'Select all'}
          </button>
          <button className="ghost" onClick={onClose}>
            Close
          </button>
        </div>
        {error && <div className="error small">{error}</div>}
      </div>
      <div className="detail-body">
        <div className="bulk-list">
          {mrs.map((m) => (
            <label key={m.key} className="bulk-row">
              <input
                type="checkbox"
                checked={!off.has(m.key) && !goingOn(m)}
                disabled={!!goingOn(m)}
                onChange={() => setOff((o) => (o.has(m.key) ? new Set([...o].filter((k) => k !== m.key)) : new Set([...o, m.key])))}
              />
              <span className="bulk-text">
                <span>{m.title}</span>
                <span className="meta">
                  {m.ref.replace(/^peter-park\//, '')} · @{m.author} · {covered(m) ?? plan(m)}
                </span>
              </span>
              {goingOn(m) && <GoingPill going={goingOn(m)!} />}
              <a className="bulk-open" href={m.url} target="_blank" rel="noreferrer" title={`Open ${m.ref} in GitLab`}>
                Open MR ↗
              </a>
            </label>
          ))}
        </div>
      </div>
    </div>
  )
}

/** A pill you can click inside a row, which is itself a button. */
function GoingPill({ going }: { going: Going }) {
  const open = (e: React.SyntheticEvent) => {
    e.stopPropagation()
    e.preventDefault()
    going.open()
  }
  return (
    <span role="link" tabIndex={0} className="pill going" title="Open it" onClick={open} onKeyDown={(e) => e.key === 'Enter' && open(e)}>
      {going.label} →
    </span>
  )
}

function Row({ mr: m, going, selected, onSelect }: { mr: ReviewMr; going: Going | null; selected: boolean; onSelect: () => void }) {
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
        {going && <GoingPill going={going} />}
        {!going && m.valet?.verdict && (
          <span className={`pill ${m.valet.stale ? '' : VERDICT[m.valet.verdict].tone}`} title={m.valet.reason}>
            valet: {VERDICT[m.valet.verdict].label}
            {m.valet.stale ? ' (older commit)' : ''}
          </span>
        )}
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
export const BLOCKED: Record<string, string> = {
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
  going,
  me,
  onOpenRun,
  onData,
  onNotice,
}: {
  mr: ReviewMr
  going: Going | null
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
    if (!(await agreed(action, question))) return
    setBusy(action)
    setError(null)
    try {
      const res = await api<ReviewsData & { done: string }>(`/api/reviews/${action}`, { method: 'POST', body: JSON.stringify({ key: m.key, sha: m.headSha || undefined }) })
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

  async function start(name: 'review' | 'threads') {
    setBusy(name)
    setError(null)
    try {
      const { ids } = await api<{ ids: string[] }>('/api/reviews/start', { method: 'POST', body: JSON.stringify({ keys: [m.key], mode: name }) })
      onOpenRun(ids[0])
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy('')
    }
  }

  const open = m.threads.filter((t) => !t.resolved)
  const resolved = m.threads.filter((t) => t.resolved)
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
          {going && (
            <button className="ghost primary" onClick={going.open}>
              {going.label}: open it
            </button>
          )}
          {!going && <button className="ghost primary" disabled={!!busy} onClick={() => start('review')}>
            {busy === 'review' ? 'Starting...' : 'Review with valet'}
          </button>}
          {!going && m.counts.mineOpen + m.counts.mineResolved > 0 && (
            <button className="ghost" disabled={!!busy} onClick={() => start('threads')} title="Read-only: checks whether the latest commits address your threads">
              {busy === 'threads' ? 'Starting...' : 'Check my threads'}
            </button>
          )}
        </div>
        {error && <div className="error small">{error}</div>}
      </div>

      <div className="detail-body">
        {m.valet && !isLive(m.valet) && (
          <div className="card">
            <div className="card-label">
              {m.valet.auto ? 'Auto review' : `${WHAT[m.valet.what]} by valet`} · {ago(m.valet.startedAt)}
            </div>
            {m.valet.verdict ? (
              <p className="verdict">
                <span className={`pill ${VERDICT[m.valet.verdict].tone}`}>{VERDICT[m.valet.verdict].label}</span> {m.valet.reason}
              </p>
            ) : (
              <p className="muted small">It ended without a verdict{m.valet.gone ? '' : ': open it to read the result'}.</p>
            )}
            {m.valet.stale && <p className="tone-warn small">The author pushed since, so this is about an older commit.</p>}
            {m.valet.gone ? (
              <span className="meta">Its session is closed.</span>
            ) : (
              <button className="link" onClick={() => onOpenRun(m.valet!.id)}>
                Open the session
              </button>
            )}
          </div>
        )}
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

export function Fact({ label, value, tone }: { label: string; value: string; tone?: 'ok' | 'bad' | 'warn' }) {
  return (
    <div className="fact">
      <div className="meta">{label}</div>
      <div className={tone ? `tone-${tone}` : ''}>{value}</div>
    </div>
  )
}

export function ThreadCard({ t, me }: { t: Thread; me: string }) {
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

const ACTION = { approve: 'Approve', unapprove: 'Revoke approval', merge: 'Merge' }

/** Asks before something changes on GitLab: the first line is the question, the rest the details. */
function agreed(action: keyof typeof ACTION, question: string): Promise<boolean> {
  const [title, ...rest] = question.split('\n')
  return confirmed({ title, text: rest.join('\n').trim() || undefined, action: ACTION[action], danger: action === 'unapprove' })
}

/** One MR a review session looked at, as the inbox knows it. */
export interface ReviewedMr {
  ref: string
  sha?: string
  verdict?: Verdict
}

/** In the inbox: approve an MR a finished review session looked at, next to what it found. */
export function ApproveRow({ seen, mr: m, me, unposted, onData, inCard }: { seen: ReviewedMr; mr?: ReviewMr; me: string; unposted: number; onData: (d: ReviewsData) => void; /** Its card names the MR already. */ inCard: boolean }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const name = seen.ref.split('/').pop()
  const url = m?.url ?? `https://gitlab.com/${seen.ref.replace('!', '/-/merge_requests/')}`
  const pushed = !!m && !!seen.sha && seen.sha !== m.headSha

  async function act(action: 'approve' | 'unapprove', question: string) {
    if (!m || !(await agreed(action, question))) return
    setBusy(true)
    setError(null)
    try {
      onData(await api<ReviewsData>(`/api/reviews/${action}`, { method: 'POST', body: JSON.stringify({ key: m.key, sha: m.headSha || undefined }) }))
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const warnings = m
    ? [
        seen.verdict === 'request-changes' && 'The review said request changes.',
        pushed && `The author pushed since this review: it looked at ${seen.sha!.slice(0, 8)}.`,
        m.counts.mineOpen > 0 && `You still have ${m.counts.mineOpen} open thread${m.counts.mineOpen > 1 ? 's' : ''} on it.`,
        unposted > 0 && `${unposted} finding${unposted > 1 ? 's are' : ' is'} not posted on GitLab.`,
        m.pipeline && m.pipeline !== 'success' && `Its pipeline is ${m.pipeline.replace(/_/g, ' ')}.`,
      ].filter(Boolean)
    : []

  return (
    <div className="approve-row">
      {!inCard && (
        <a href={url} target="_blank" rel="noreferrer">
          {name}
        </a>
      )}
      {seen.verdict && <span className={`pill ${VERDICT[seen.verdict].tone}`}>Verdict: {VERDICT[seen.verdict].label}</span>}
      {pushed && <span className="pill warn">New commits since</span>}
      <span className="grow" />
      {!m ? (
        <span className="muted small">Not in your open reviews: merged, closed or no longer assigned to you.</span>
      ) : m.approvedByMe ? (
        <>
          <span className="pill ok">✓ Approved by you</span>
          <button className="ghost" disabled={busy} onClick={() => act('unapprove', `Revoke your approval of ${m.ref} on GitLab?`)}>
            {busy ? 'Revoking...' : 'Revoke'}
          </button>
        </>
      ) : m.can.approve ? (
        <button
          className="approve"
          disabled={busy}
          onClick={() => act('approve', [`Approve ${m.ref} on GitLab as @${me}?`, `"${m.title}"\nCommit ${m.headSha.slice(0, 8)}`, warnings.join('\n')].filter(Boolean).join('\n\n'))}
        >
          {busy ? 'Approving...' : 'Approve'}
        </button>
      ) : (
        <span className="muted small">GitLab does not let you approve this one.</span>
      )}
      {error && <div className="error small">{error}</div>}
    </div>
  )
}
