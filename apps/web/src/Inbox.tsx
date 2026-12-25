import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { SideList } from './Side.tsx'
import { api } from './api.ts'
import { kept, useKeep } from './keep.ts'
import { askText, confirmed, keyTaken, More, Pick } from './ui.tsx'
import { buildLinkContext, extractAsks, LinkCtx, Markdown } from './Markdown.tsx'
import { type WorkflowRun, WorkflowProgress } from './Workflow.tsx'
import { domainColor } from './colors.ts'
import { type ReviewedMr, type ReviewsData } from './Reviews.tsx'
import { type Ask, AskCard } from './Ask.tsx'
import { ChoiceButtons, type Choices } from './Choices.tsx'
import { MrIcons, type MrState } from './MrIcons.tsx'
import { Findings, PostPill, type Review, useFindings } from './Findings.tsx'

export type InboxState = 'blocked' | 'failed' | 'done' | 'idle' | 'working' | 'queued'

export interface InboxItem {
  key: string
  source: 'background' | 'interactive' | 'valet'
  title: string
  rawTitle?: string
  titleSource?: 'manual' | 'auto' | 'raw'
  summary?: string
  state: InboxState
  detail: string
  intent?: string
  cwd: string
  links: { label: string; href: string }[]
  /** Its MRs on GitLab, as far as known. */
  mrStates?: MrState[]
  updatedAt: string
  sig: string
  needsYou: boolean
  open?: string
  runId?: string
  can: { reply: boolean; stop: boolean }
  /** The branch a finished dry run left, while there is no MR for it yet. */
  draftBranch?: string
  replyNote?: string
  project?: string
  domain?: string
  domainSource?: 'manual' | 'auto' | 'rule'
  fromRun?: string
  review?: { posted: number; total: number }
  mrs?: ReviewedMr[]
  ask?: Ask
  loaded?: boolean
  tasks?: number
}

export interface InboxData {
  items: InboxItem[]
  needsYou: number
  domains?: string[]
  sortingDomains?: boolean
  domainError?: string | null
}

type GroupBy = 'domain' | 'project' | 'status'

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

// GitLab MR links get a Review button (review-mr supports GitLab only for now).
const MR_LINK = /\/-\/merge_requests\/\d+/

const GROUP_KEY = 'valet.inboxGroup'
const NO_PROJECT = '\u0000none'

/**
 * Groups items by project, keeping their priority order inside each group. Projects with the
 * the busiest come first, then the most waiting on you, then the most recent; "No project" is last.
 */
function groupItems(items: InboxItem[], by: (i: InboxItem) => string | undefined): { name: string; items: InboxItem[] }[] {
  const map = new Map<string, InboxItem[]>()
  for (const i of items) {
    const k = by(i) ?? NO_PROJECT
    map.set(k, [...(map.get(k) ?? []), i])
  }
  // Groups with working sessions first, then the most waiting on you, then the most recent.
  const score = (xs: InboxItem[]) => [
    xs.filter((i) => i.state === 'working' || i.state === 'queued').length,
    xs.filter((i) => i.needsYou).length,
    xs.reduce((m, i) => (i.updatedAt > m ? i.updatedAt : m), ''),
  ] as const
  return [...map.entries()]
    .map(([name, xs]) => ({ name, items: xs, s: score(xs) }))
    .sort((a, b) =>
      a.name === NO_PROJECT ? 1 : b.name === NO_PROJECT ? -1 : b.s[0] - a.s[0] || b.s[1] - a.s[1] || b.s[2].localeCompare(a.s[2]),
    )
    .map(({ name, items }) => ({ name, items }))
}

let usedFocus = 0

export function InboxView({
  data,
  onData,
  onOpenRun,
  renderRun,
  extraUrls = [],
  focusKey,
  reviews,
  onReviews,
}: {
  data: InboxData | null
  onData: (d: InboxData) => void
  onOpenRun: (id: string) => void
  /** Renders a valet run's page inside the detail pane. */
  renderRun: RenderRun
  /** More known MR URLs (e.g. from Reviews), so more "repo!123" refs can be linked. */
  extraUrls?: string[]
  /** Select this item (e.g. a session a run just started); "at" makes the same key selectable again. */
  focusKey?: { key: string; at: number } | null
  reviews: ReviewsData | null
  onReviews: (d: ReviewsData) => void
}) {
  // Links in the detail pane resolve against every URL seen across sessions and reviews.
  const linkCtx = useMemo(
    () =>
      buildLinkContext(
        [...(data?.items.flatMap((i) => i.links.map((l) => l.href)) ?? []), ...extraUrls],
        data?.items.flatMap((i) => [i.intent ?? '', i.detail]) ?? [],
      ),
    [data, extraUrls],
  )
  const [perm, setPerm] = useState<string>('Notification' in window ? Notification.permission : 'unsupported')
  const [showRest, setShowRest] = useState(false)
  // Selection is by key, so it survives the list re-sorting on every refresh.
  const [selectedKey, setSelectedKey] = useState<string | null>(() => (focusKey && focusKey.at !== usedFocus ? focusKey.key : kept('inbox')))
  useEffect(() => {
    // Once per request: coming back to this tab later keeps what you had selected.
    if (!focusKey || focusKey.at === usedFocus) return
    usedFocus = focusKey.at
    setSelectedKey(focusKey.key)
  }, [focusKey])
  const [replyTick, setReplyTick] = useState(0)

  const [groupBy, setGroupBy] = useState<GroupBy>(() => {
    const saved = localStorage.getItem(GROUP_KEY)
    return saved === 'status' || saved === 'project' ? saved : 'domain'
  })
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())

  // Needs you: blocked or failed, it is waiting on an answer. Finished: done and not dealt with yet.
  const need = data?.items.filter((i) => i.needsYou && (i.state === 'blocked' || i.state === 'failed')) ?? []
  const finished = data?.items.filter((i) => i.needsYou && i.state !== 'blocked' && i.state !== 'failed') ?? []
  const working = data?.items.filter((i) => !i.needsYou && (i.state === 'working' || i.state === 'queued')) ?? []
  const rest = data?.items.filter((i) => !i.needsYou && i.state !== 'working' && i.state !== 'queued') ?? []
  // Working first, then what needs you: grouped views keep this order inside each group.
  const shown = [...working, ...need, ...finished, ...(showRest ? rest : [])]
  // Valet runs titled "Review <MR URL>" that are still going, so the button opens them instead of starting another.
  const reviewing = useMemo(() => {
    const map: Record<string, string> = {}
    for (const r of data?.items ?? []) {
      const run = r.runId ?? r.fromRun
      if (run && (r.state === 'working' || r.state === 'queued') && r.title.startsWith('Review ')) map[r.title.slice(7)] = run
    }
    return map
  }, [data])
  const projects = groupBy === 'status' ? [] : groupItems(shown, (i) => (groupBy === 'domain' ? i.domain : i.project))
  // Keyboard order follows what is on screen.
  const visible = groupBy !== 'status' ? projects.flatMap((g) => (collapsed.has(g.name) ? [] : g.items)) : shown
  const selected = data?.items.find((i) => i.key === selectedKey) ?? visible[0] ?? null
  useKeep('inbox', selected?.key)

  const post = (url: string, body: unknown) => api<InboxData>(url, { method: 'POST', body: JSON.stringify(body) }).then(onData).catch((err) => setCloseErrors([(err as Error).message]))
  const [closeErrors, setCloseErrors] = useState<string[]>([])
  // Clears the items and closes their Claude sessions; the conversations are kept.
  const dismiss = async (items: InboxItem[]) => {
    const tasks = items.filter((i) => i.tasks)
    if (
      tasks.length &&
      !(await confirmed({
        title: tasks.length === 1 ? 'Close it with background tasks running?' : `Close ${tasks.length} sessions with background tasks running?`,
        text: `${tasks.length === 1 ? `"${tasks[0].title}" still runs` : 'They still run'} background tasks, for example a server or a monitor. Claude stops following them, but a command it started can keep running on this computer.`,
        action: 'Close anyway',
        danger: true,
      }))
    )
      return
    setCloseErrors([])
    // Move to the next item that needs you, so clearing the list is one key per item.
    if (selected && items.some((i) => i.key === selected.key)) {
      const at = visible.findIndex((i) => i.key === selected.key)
      const next = visible.slice(at + 1).find((i) => !items.includes(i)) ?? visible.slice(0, at).reverse().find((i) => !items.includes(i))
      setSelectedKey(next?.key ?? null)
    }
    return api<InboxData & { closeErrors?: string[] }>('/api/inbox/dismiss', { method: 'POST', body: JSON.stringify({ entries: items.map((i) => ({ key: i.key, sig: i.sig })) }) })
      .then((d) => (onData(d), setCloseErrors(d.closeErrors ?? [])))
      .catch((err) => setCloseErrors([(err as Error).message]))
  }

  // j/k move, r replies, e is done with it, o opens a valet run full page. Ignored while typing.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (keyTaken(e)) return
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

  const row = (i: InboxItem) => (
    <Row
      key={i.key}
      item={i}
      tag={groupBy === 'status' ? (i.domain ?? i.project) : groupBy === 'project' ? i.domain : i.project}
      // The tag is the domain outside the domain view: give it the domain's colour.
      tagColor={groupBy !== 'domain' && i.domain ? domainColor(i.domain) : undefined}
      selected={i.key === selected?.key} onSelect={() => setSelectedKey(i.key)} />
  )
  const renameGroup = async (name: string) => {
    const to = await askText({ title: 'Rename domain', input: name, label: 'New name', action: 'Rename' })
    if (to && to.trim() && to.trim() !== name) post('/api/inbox/domains/rename', { from: name, to })
  }
  const pickGroup = (g: GroupBy) => {
    setGroupBy(g)
    localStorage.setItem(GROUP_KEY, g)
  }
  const toggleProject = (name: string) =>
    setCollapsed((c) => {
      const n = new Set(c)
      n.has(name) ? n.delete(name) : n.add(name)
      return n
    })

  return (
    <div className="inbox">
      <header className="chat-head">
        <div>
          <h2>{[need.length ? `${need.length} need${need.length === 1 ? 's' : ''} you` : '', finished.length ? `${finished.length} finished` : '', working.length ? `${working.length} working` : ''].filter(Boolean).join(' · ') || 'All caught up'}</h2>
          <p className="muted small">
            Every Claude session on this machine. Keys: <kbd>j</kbd> <kbd>k</kbd> move, <kbd>r</kbd> reply, <kbd>e</kbd> done with it,{' '}
            <kbd>o</kbd> open run.
          </p>
        </div>
        <div className="row">
          {perm === 'default' && (
            <button className="ghost" onClick={() => Notification.requestPermission().then(setPerm)}>
              Turn on notifications
            </button>
          )}
          {perm === 'denied' && <span className="muted small">Notifications are blocked in your browser</span>}
          {need.length > 1 && (
            <button className="ghost" onClick={async () => (await confirmed({ title: `Mark all ${need.length} as dealt with?`, text: 'Their Claude sessions are closed. The conversations are kept, and you can put them back.', action: 'Clear all' })) && dismiss(need)}>
              Clear all
            </button>
          )}
        </div>
      </header>
      {closeErrors.map((e) => (
        <div key={e} className="error small">{e}</div>
      ))}

      <LinkCtx.Provider value={linkCtx}>
      <div className="inbox-split">
        <SideList>
          <div className="group-toggle" role="group" aria-label="Group by">
            {(['domain', 'project', 'status'] as GroupBy[]).map((g) => (
              <button key={g} className={groupBy === g ? 'on' : ''} onClick={() => pickGroup(g)}>
                {g}
              </button>
            ))}
            {groupBy === 'domain' && (
              <button
                className="resort"
                title="Let the model sort every session again. Sessions you moved by hand stay where you put them."
                disabled={data.sortingDomains}
                onClick={async () => (await confirmed({ title: 'Sort all sessions again?', text: 'The model puts every session into a domain again. Sessions you moved by hand stay put.', action: 'Sort again' })) && post('/api/inbox/domains/resort', {})}
              >
                {data.sortingDomains ? 'sorting...' : 're-sort'}
              </button>
            )}
          </div>
          {groupBy === 'domain' && data.domainError && <div className="error small">{data.domainError}</div>}
          {groupBy !== 'status' ? (
            projects.map((g) => {
              const n = g.items.filter((i) => i.needsYou).length
              const w = g.items.filter((i) => i.state === 'working' || i.state === 'queued').length
              const label = g.name !== NO_PROJECT ? g.name : groupBy === 'domain' ? (data.sortingDomains ? 'Sorting into domains...' : 'Not sorted yet') : 'No project'
              return (
                <div key={g.name} className={`project-group ${groupBy === 'domain' && g.name !== NO_PROJECT ? 'colored' : ''}`} style={groupBy === 'domain' && g.name !== NO_PROJECT ? ({ '--g': domainColor(g.name) } as React.CSSProperties) : undefined}>
                  <div className="project-head">
                    <button className="project-name" aria-expanded={!collapsed.has(g.name)} title={`${label}: ${g.items.length} session${g.items.length === 1 ? '' : 's'}, ${n} need${n === 1 ? 's' : ''} you`} onClick={() => toggleProject(g.name)}>
                      <span className="caret">{collapsed.has(g.name) ? '▸' : '▾'}</span> <span className="label">{label}</span>
                      <span className="count">{g.items.length}</span>
                    </button>
                    {groupBy === 'domain' && g.name !== NO_PROJECT && (
                      <button className="rename" title="Rename this domain" onClick={() => renameGroup(g.name)}>
                        ✎
                      </button>
                    )}
                    <span className="meta">{w ? `${w} working` : ''}</span>
                  </div>
                  {!collapsed.has(g.name) && g.items.map(row)}
                </div>
              )
            })
          ) : (
            <>
              {working.length > 0 && <h3 className="inbox-sep">Working ({working.length})</h3>}
              {working.map(row)}
              {need.length > 0 && <h3 className="inbox-sep">Needs you ({need.length})</h3>}
              {need.map(row)}
              {finished.length > 0 && <h3 className="inbox-sep">Finished ({finished.length})</h3>}
              {finished.map(row)}
              {showRest && rest.length > 0 && <h3 className="inbox-sep">Dealt with ({rest.length})</h3>}
              {showRest && rest.map(row)}
            </>
          )}
          {rest.length > 0 && (
            <button className="link inbox-sep" onClick={() => setShowRest((s) => !s)}>
              {showRest ? 'Hide' : 'Show'} {rest.length} dealt with
            </button>
          )}
          {!data.items.length && <p className="muted small">No sessions yet.</p>}
        </SideList>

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
              domains={data.domains ?? []}
              reviewing={reviewing}
              reviews={reviews}
              onReviews={onReviews}
              onMove={(domain) => post('/api/inbox/domain', { key: selected.key, domain })}
              onRename={(title) => post('/api/inbox/title', { key: selected.key, title })}
            />
          ) : (
            <div className="muted inbox-empty">Pick an item on the left.</div>
          )}
        </div>
      </div>
      </LinkCtx.Provider>
    </div>
  )
}

function Row({ item: i, selected, tag, tagColor, onSelect }: { item: InboxItem; selected: boolean; tag?: string; tagColor?: string; onSelect: () => void }) {
  const ref = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView({ block: 'nearest' })
  }, [selected])
  return (
    <button ref={ref} className={`inbox-row ${i.state} ${selected ? 'selected' : ''} ${i.needsYou ? 'unread' : ''}`} onClick={onSelect}>
      <div className="inbox-row-top">
        <span className="inbox-row-state">
          <span className={`state ${i.state}`}>{STATE_LABEL[i.state]}</span>
          <PostPill status={i.review} />
          <Approved mrs={i.mrStates} />
        </span>
        <span className="meta">
          {tag ? (
            <>
              <span className={tagColor ? 'domain-tag' : ''} style={tagColor ? ({ '--g': tagColor } as React.CSSProperties) : undefined}>
                {tag}
              </span>
              {' · '}
            </>
          ) : null}
          {ago(i.updatedAt)}
        </span>
      </div>
      <div className="title">{i.title}</div>
      {(i.summary ?? i.detail) && <div className="inbox-row-detail">{i.summary ?? i.detail}</div>}
    </button>
  )
}

/** A check mark when the session's MR is approved on GitLab; with several, how many are. Closed ones do not count. */
function Approved({ mrs }: { mrs: InboxItem['mrStates'] }) {
  const all = (mrs ?? []).filter((m) => m.state !== 'closed')
  const yes = all.filter((m) => m.approved)
  if (!yes.length) return null
  const lines = all.map((m) => `${m.ref}: ${m.approved ? `approved by ${m.by.map((u) => `@${u}`).join(', ')}` : 'not approved'}${m.state === 'merged' ? ', merged' : ''}`)
  return (
    <span className="approved" title={lines.join('\n')}>
      ✓ {yes.length < all.length ? `${yes.length} of ${all.length} approved` : 'Approved'}
    </span>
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
  domains,
  onMove,
  onRename,
  reviewing,
  reviews,
  onReviews,
}: {
  item: InboxItem
  replyTick: number
  onData: (d: InboxData) => void
  onOpenRun: (id: string) => void
  renderRun: RenderRun
  onDismiss: () => void
  onRestore: () => void
  domains: string[]
  onMove: (domain: string) => void
  onRename: (title: string) => void
  /** MR URL -> run id of a review of it that is still going. */
  reviewing: Record<string, string>
  reviews: ReviewsData | null
  onReviews: (d: ReviewsData) => void
}) {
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
  const NEW = '\u0000new'
  const domainPicker = (
    <span className="domain-pick" title={i.domainSource === 'manual' ? 'You put it here' : i.domainSource === 'rule' ? 'Started from Review tasks' : i.domain ? 'Suggested by the model: change it if it is wrong' : ''}>
      <Pick
        label="Domain"
        placeholder="Not sorted yet"
        value={i.domain ?? ''}
        options={[...domains, { value: NEW, label: 'New domain...' }]}
        onChange={async (v) => {
          const name = v === NEW ? await askText({ title: 'New domain', text: 'This session moves into it.', input: '', label: 'Name', action: 'Create' }) : v
          if (name?.trim()) onMove(name)
        }}
      />
    </span>
  )
  // Open threads of an MR that can still change.
  const threadsOf = (url: string) => {
    const m = i.mrStates?.find((x) => x.url === url)
    return m?.state === 'opened' ? m.threads : 0
  }
  const bar = (
    <div className={`detail-bar ${isRun ? 'slim' : ''}`}>
      {!isRun && (
        <>
          <div className="detail-title">
            <span className={`state ${i.state}`}>{STATE_LABEL[i.state]}</span>
            <PostPill status={i.review} />
            <Approved mrs={i.mrStates} />
            <h3 title={i.rawTitle && i.rawTitle !== i.title ? `Claude calls it: ${i.rawTitle}` : undefined}>{i.title}</h3>
          </div>
          <div className="meta">
            {SOURCE_LABEL[i.source]} · {ago(i.updatedAt)}
            {i.cwd && <> · {i.cwd}</>}
          </div>
        </>
      )}
      <div className="row inbox-actions">
        {domainPicker}
        {i.links.map((l) =>
          MR_LINK.test(l.href) ? (
            // An MR this session opened: open it, or review it with the review-mr workflow.
            <span key={l.href} className="mr-chip">
              <a href={l.href} target="_blank" rel="noreferrer">
                <MrIcons mr={i.mrStates?.find((m) => m.url === l.href)}>{l.label}</MrIcons>
              </a>
              {i.source === 'background' && i.can.reply && !!threadsOf(l.href) && (
                <button
                  className="feedback"
                  disabled={!!busy}
                  title="Asks this session to work through the open review threads"
                  onClick={async () => {
                    const m = i.mrStates?.find((x) => x.url === l.href)
                    const n = threadsOf(l.href)
                    const ok = await confirmed({
                      title: `Address ${n} open thread${n === 1 ? '' : 's'} on ${m?.ref}?`,
                      text: `This session fixes what it agrees with, runs the tests, pushes to the MR's branch and replies in those threads in your name. Where it disagrees or is unsure, it asks you first. It resolves nothing and never merges.${m?.approved ? ' The MR is approved: a push can reset that.' : ''}`,
                      action: 'Address feedback',
                    })
                    if (ok) act(`feedback:${l.href}`, '/api/inbox/feedback', { key: i.key, mr: l.href })
                  }}
                >
                  {busy === `feedback:${l.href}` ? 'Asking...' : 'Address feedback'}
                </button>
              )}
              {i.source === 'background' && i.can.reply && (
                <button
                  disabled={!!busy}
                  title="Asks this session to run review-mr on its own MR, in the same conversation. Nothing is changed or posted: you decide what it fixes."
                  onClick={() => act(`self:${l.href}`, '/api/inbox/self-review', { key: i.key, mr: l.href })}
                >
                  {busy === `self:${l.href}` ? 'Asking...' : 'Self review'}
                </button>
              )}
              {reviewing[l.href] ? (
                <button title="A review of this MR is running: open it" onClick={() => onOpenRun(reviewing[l.href])}>
                  Reviewing...
                </button>
              ) : (
                <button
                  disabled={!!busy}
                  title="Runs review-mr on this MR in a separate, new session that did not write the code. Findings stay in valet: nothing is posted to GitLab."
                  onClick={async () => {
                    const res = await act(`review:${l.href}`, '/api/runs', { kind: 'review', mr: l.href })
                    if (res?.id) onOpenRun(res.id)
                  }}
                >
                  {busy === `review:${l.href}` ? 'Starting...' : 'New session review'}
                </button>
              )}
            </span>
          ) : (
            <a key={l.href} className="chip-link" href={l.href} target="_blank" rel="noreferrer">
              {l.label}
            </a>
          ),
        )}
        {i.draftBranch && i.can.reply && (
          <button
            className="ghost primary"
            disabled={!!busy}
            title="Asks this session to push the code it already has and open a draft MR"
            onClick={async () =>
              (await confirmed({ title: 'Open the draft MR?', text: `This session pushes ${i.draftBranch}, opens a draft MR and comments on the ticket with the link. Nothing is merged or marked ready.`, action: 'Open draft MR' })) &&
              act('draft', '/api/inbox/draft-mr', { key: i.key })
            }
          >
            {busy === 'draft' ? 'Asking...' : 'Open draft MR'}
          </button>
        )}
        {i.can.stop && i.source !== 'valet' && (
          <button
            className="ghost danger"
            disabled={!!busy}
            onClick={async () => (await confirmed({ title: 'Stop this session?', text: `"${i.title}" stops what it is doing. Its conversation is kept.`, action: 'Stop', danger: true })) && act('stop', '/api/inbox/stop', { key: i.key })}
          >
            {busy === 'stop' ? 'Stopping...' : 'Stop'}
          </button>
        )}
        <span className="grow" />
        {i.needsYou ? (
          <button className="ghost" title={i.source === 'interactive' ? 'Clears it here. It is open in a terminal, so close it there.' : 'Clears it and closes the Claude session. The conversation is kept.'} onClick={onDismiss}>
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
        {!isRun && (
          <More
            items={[
              {
                label: 'Rename...',
                onSelect: async () => {
                  const t = await askText({ title: 'Rename session', text: 'Only in valet. Leave it empty to go back to the written title.', input: i.titleSource === 'manual' ? i.title : '', label: 'Title', action: 'Rename' })
                  if (t !== null) onRename(t)
                },
              },
              ...(i.source === 'background' && i.state !== 'working'
                ? [
                    {
                      label: busy === 'remove' ? 'Removing...' : 'Remove...',
                      danger: true,
                      disabled: !!busy,
                      onSelect: async () =>
                        (await confirmed({
                          title: 'Remove this session?',
                          text: `Claude takes "${i.title}" off its session list and deletes its worktree if that is safe (no unpushed work). The conversation itself is kept.`,
                          action: 'Remove',
                          danger: true,
                        })) && act('remove', '/api/inbox/remove', { key: i.key }),
                    },
                  ]
                : []),
            ]}
          />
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
      <SessionHistory key={i.key} item={i} approving={{ mrs: i.mrs ?? [], data: reviews, onData: onReviews }} replyTick={replyTick} busy={busy} onReply={(message, interrupt, asked) => act('reply', '/api/inbox/reply', { key: i.key, message, interrupt, asked })} onSend={async (message) => onData(await api<InboxData>('/api/inbox/reply', { method: 'POST', body: JSON.stringify({ key: i.key, message }) }))} />
    </div>
  )
}

function SessionHistory({
  item: i,
  approving,
  replyTick,
  busy,
  onReply,
  onSend,
}: {
  item: InboxItem
  approving: { mrs: ReviewedMr[]; data: ReviewsData | null; onData: (d: ReviewsData) => void }
  replyTick: number
  busy: string
  onReply: (message: string, interrupt?: boolean, asked?: string) => Promise<any>
  /** Adds a message without blocking the rest of the pane; throws when it was not sent. */
  onSend: (message: string) => Promise<void>
}) {
  const [entries, setEntries] = useState<HistoryEntry[] | null>(null)
  const [convo, setConvo] = useState<Conversation | null>(null)
  const [runs, setRuns] = useState<WorkflowRun[]>([])
  const [choices, setChoices] = useState<Choices | undefined>()
  const [text, setText] = useState('')
  const [sent, setSent] = useState<Sent[]>([])
  const [tick, setTick] = useState(0)
  const line = useRef<Promise<void>>(Promise.resolve())
  const [showAll, setShowAll] = useState(false)
  const box = useRef<HTMLTextAreaElement>(null)

  // A workflow runs in the background, so the session can look idle while it goes: poll on that too.
  const wfRunning = runs.some((r) => r.status === 'running')
  // Reload whenever the session has something new (its sig changes); every 4 s while a workflow
  // runs, so its progress bar moves, and every 10 s while the session works.
  useEffect(() => {
    let stop = false
    const load = () =>
      api<{ entries: HistoryEntry[]; conversation?: Conversation; workflows?: WorkflowRun[]; choices?: Choices }>(`/api/inbox/history?key=${encodeURIComponent(i.key)}`)
        .then((h) => {
          if (stop) return
          setEntries(h.entries)
          setConvo(h.conversation ?? null)
          setRuns(h.workflows ?? [])
          setChoices(h.choices)
        })
        .catch(() => !stop && setEntries([]))
    load()
    const timer = choices?.pending ? setInterval(load, 2_000) : wfRunning ? setInterval(load, 4_000) : i.state === 'working' ? setInterval(load, 10_000) : undefined
    return () => {
      stop = true
      clearInterval(timer)
    }
  }, [i.key, i.sig, i.state, wfRunning, choices?.pending, tick])
  // A new session in the pane starts without the previous one's runs.
  useEffect(() => setRuns([]), [i.key])
  useEffect(() => {
    if (replyTick) box.current?.focus()
  }, [replyTick])

  const { reviews, setReviews, error: reviewsError } = useFindings(i.key, i.state === 'working' || i.state === 'queued' ? 'working' : i.sig)

  const turns = convo?.turns ?? []
  const lastClaude = [...turns].reverse().find((t) => t.role === 'claude' && t.text)
  // The session's own end-of-turn message, else the last thing Claude wrote.
  const latest = entries?.length ? entries[entries.length - 1] : lastClaude ? { at: lastClaude.at, state: '', text: lastClaude.text } : null
  const asks = useMemo(() => (latest && i.state !== 'working' ? extractAsks(latest.text) : []), [latest, i.state])
  // The last 30 turns when you open it. New ones are added below; what you already see stays.
  const SHOWN = 30
  const total = turns.length + (convo?.earlier ?? 0)
  const start = useRef<number | null>(null)
  if (start.current === null && convo) start.current = Math.max(0, total - SHOWN)
  const visibleTurns = showAll ? turns : turns.slice(Math.max(0, (start.current ?? 0) - (convo?.earlier ?? 0)))
  const hidden = total - visibleTurns.length
  // Where something that happened at `ms` belongs: after the last turn that began before it.
  const placeOf = (ms: number) => turns.filter((t) => Date.parse(t.from) <= ms).length - 1
  // A workflow is part of the conversation: its card follows the turn that started it. Older ones fold away with their turns,
  // but one that is still running always shows.
  const firstShown = turns.length - visibleTurns.length
  const runsAfter = new Map<number, WorkflowRun[]>()
  for (const r of [...runs].sort((a, b) => a.startedAt - b.startedAt)) {
    let at = placeOf(r.startedAt)
    if (at < firstShown && (r.status === 'running' || showAll)) at = firstShown
    if (at >= firstShown) runsAfter.set(at, [...(runsAfter.get(at) ?? []), r])
  }
  // A finished review belongs where it finished, so newer messages come below it. One that is
  // older than what is shown stays at the top, so its findings can still be posted.
  const reviewsAfter = new Map<number, Review[]>()
  for (const r of [...reviews].sort((a, b) => a.end - b.end)) {
    const at = Math.max(firstShown - 1, placeOf(r.end))
    reviewsAfter.set(at, [...(reviewsAfter.get(at) ?? []), r])
  }
  const reviewCards = (at: number) => reviewsAfter.has(at) && <Findings itemKey={i.key} reviews={reviews} show={reviewsAfter.get(at)!} onReviews={setReviews} approving={approving} />
  const workflowCards = (at: number) => runsAfter.get(at)?.map((r) => <WorkflowProgress key={r.runId} run={r} open={r.status === 'running'} />)
  // While it works, a reply has to interrupt it: stop, then continue with your message.
  const interrupting = !i.can.reply && i.can.stop && i.state === 'working' && i.source === 'background'

  // It takes messages while it works: they are added, nothing is stopped.
  const adding = i.can.reply && i.state === 'working' && i.source === 'background'
  const queued = convo?.queued ?? []
  // Yours that the transcript does not show yet.
  const squeeze = (s: string) => s.replace(/\s+/g, ' ').trim()
  const open = sent.filter((s) => {
    if (s.state !== 'sent') return true
    const mine = squeeze(s.text)
    const later = turns.slice(Math.max(0, turns.length - (total - s.after)))
    return !queued.some((q) => squeeze(q) === mine) && !later.some((t) => t.role === 'you' && squeeze(t.text) === mine)
  })

  // Opens at the newest, at the bottom, and follows what is added, unless you scrolled up to read.
  const body = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const lastText = turns.at(-1)?.text
  useEffect(() => {
    const el = body.current
    if (!el || !convo) return
    if (follow.current) el.scrollTop = el.scrollHeight
  }, [convo, total, lastText, sent, i.ask, reviews.length, runs.length, choices])

  async function answer(message: string, asked?: string) {
    if (!busy && (await onReply(message, false, asked))) note(message, 'sent')
  }

  function note(message: string, state: Sent['state']): number {
    const id = Date.now() + Math.random()
    follow.current = true
    setSent((all) => [...all, { id, text: message, state, after: turns.length + (convo?.earlier ?? 0) }])
    return id
  }

  // The box is free at once: messages go out one after the other, in the order you wrote them.
  function add(message: string) {
    const id = note(message, 'sending')
    const set = (s: Partial<Sent>) => setSent((all) => all.map((x) => (x.id === id ? { ...x, ...s } : x)))
    line.current = line.current.then(() =>
      onSend(message)
        .then(() => (set({ state: 'sent' }), setTick((t) => t + 1)))
        .catch((err) => set({ state: 'failed', error: (err as Error).message })),
    )
  }

  async function send(stopFirst = interrupting) {
    const message = text.trim()
    if (!message) return
    if (!stopFirst) {
      setText('')
      return add(message)
    }
    if (busy) return
    if (!(await confirmed({ title: 'Stop it and send?', text: 'It is still working. It stops now and continues with your message. What it was doing is kept in the conversation.', action: 'Stop and send', danger: true }))) return
    const res = await onReply(message, true)
    if (res) {
      note(message, 'sent')
      setText('')
    }
  }

  // Gone as soon as you answered, or while it works on something newer.
  const buttons = choices && i.can.reply && i.state !== 'working' && !queued.length && !open.length && (
    <ChoiceButtons key={`${choices.id}${choices.questions.length}`} choices={choices} busy={!!busy} onAnswer={(m) => answer(m, choices.id)} />
  )

  return (
    <>
      <div
        className="detail-body reading"
        ref={body}
        onScroll={(e) => {
          const el = e.currentTarget
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
        }}
      >
        {entries === null && <p className="muted small">Loading the conversation...</p>}

        {/* Without a transcript, show what was asked and what the session last said. */}
        {entries !== null && !turns.length && (
          <div className="convo">
            {i.intent && <TurnView turn={{ role: 'you', from: '', at: '', text: i.intent, tools: [] }} />}
            {latest ? <TurnView turn={{ role: 'claude', from: latest.at, at: latest.at, text: latest.text, tools: [] }} /> : <p className="muted small">No messages recorded for this session yet.</p>}
          </div>
        )}

        {/* One chat, oldest at the top: yours on the right, Claude's on the left. */}
        {turns.length > 0 && (
          <div className="convo">
            {(hidden > 0 || showAll) && (
              <div className="convo-head">
                {turns.length > visibleTurns.length && (
                  <button className="link" onClick={() => setShowAll(true)}>
                    Show {turns.length - visibleTurns.length} earlier
                  </button>
                )}
                {turns.length === visibleTurns.length && (convo?.earlier ?? 0) > 0 && <span className="muted small">{convo!.earlier} older turns are not shown.</span>}
              </div>
            )}
            {reviewCards(firstShown - 1)}
            {visibleTurns.map((t, n) => (
              <Fragment key={(convo?.earlier ?? 0) + firstShown + n}>
                <TurnView turn={t} asked={firstShown + n === turns.length - 1 && (asks.length > 0 || !!i.ask)} />
                {workflowCards(firstShown + n)}
                {reviewCards(firstShown + n)}
              </Fragment>
            ))}
          </div>
        )}

        {reviewsError && <div className="error small">{reviewsError}</div>}
        {/* Without a transcript there is no place for them in the chat, so they go here. */}
        {entries !== null && i.state !== 'working' && i.state !== 'queued' && <Findings itemKey={i.key} reviews={reviews} show={turns.length ? [] : reviews} rest onReviews={setReviews} approving={approving} />}

        {/* What Claude's last answer asks of you, right under it. */}
        {turns.at(-1)?.role === 'claude' && asks.length > 0 && !i.ask && (
          <div className="card decide">
            <div className="card-label">Needs your decision</div>
            {asks.map((a, k) => (
              <Markdown key={k} text={a} />
            ))}
            {buttons}
          </div>
        )}
        {turns.at(-1)?.role === 'claude' && !asks.length && !i.ask && buttons && <div className="card decide">{buttons}</div>}

        {i.ask && <AskCard key={i.sig} ask={i.ask} canAnswer={i.can.reply} note={i.replyNote} open={i.open} terminal={i.source === 'interactive'} busy={!!busy} onAnswer={answer}>{i.ask.kind === 'decision' && buttons}</AskCard>}

        {/* Yours that Claude has not picked up yet. */}
        {(queued.length > 0 || open.length > 0) && (
          <div className="convo">
            {queued.map((q, n) => (
              <TurnView key={`q${n}`} turn={{ role: 'you', from: '', at: '', text: q, tools: [] }} note="Waiting: Claude picks it up at its next step" />
            ))}
            {open.map((x) => (
              <TurnView
                key={x.id}
                turn={{ role: 'you', from: '', at: '', text: x.text, tools: [] }}
                failed={x.state === 'failed'}
                note={x.state === 'failed' ? `Not sent: ${x.error}` : x.state === 'sending' ? 'Sending...' : 'Sent'}
                onEdit={
                  x.state === 'failed'
                    ? () => {
                        setText((t) => (t.trim() ? `${t}\n${x.text}` : x.text))
                        setSent((all) => all.filter((y) => y.id !== x.id))
                        box.current?.focus()
                      }
                    : undefined
                }
              />
            ))}
          </div>
        )}

        {/* Where it stands, in the session's own words. */}
        <div className={`status-line ${i.state}`}>
          <span className={`state ${i.state}`}>{STATE_LABEL[i.state]}</span>
          <Markdown text={i.detail || 'No status reported.'} className="inline" />
        </div>
      </div>
      <div className="detail-reply">
        {i.can.reply || interrupting ? (
          <>
            <textarea
              ref={box}
              rows={3}
              placeholder={interrupting ? 'It is working. Write to stop it and continue with your message. Enter sends, Shift+Enter for a new line.' : adding ? 'It is working. Write to add a message without stopping it. Enter sends, Shift+Enter for a new line.' : 'Reply to this session. Enter sends, Shift+Enter for a new line.'}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                // Enter sends, Shift+Enter adds a line; not while an input method is composing (e.g. accents).
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  send()
                }
                else if (e.key === 'Escape') box.current?.blur()
              }}
            />
            <div className="row">
              <button className="go" disabled={!text.trim() || (interrupting && !!busy)} onClick={() => send()}>
                {busy === 'reply' ? 'Sending...' : interrupting ? 'Stop and send' : adding ? 'Add message' : 'Send reply'}
              </button>
              {adding && (
                <button className="ghost" disabled={!!busy || !text.trim()} onClick={() => send(true)}>
                  Stop and send
                </button>
              )}
              <span className="meta">{interrupting ? 'Stops what it is doing, then continues the same session with your message.' : adding ? 'It keeps working and picks your message up at its next step. You can send several.' : 'Continues this session in the background with your message.'}</span>
            </div>
          </>
        ) : (
          <span className="meta">{i.replyNote ?? 'This session cannot take a reply from here.'}</span>
        )}
      </div>
    </>
  )
}

interface Sent {
  id: number
  text: string
  state: 'sending' | 'sent' | 'failed'
  error?: string
  /** How many turns the conversation had when you sent it. */
  after: number
}

interface HistoryEntry {
  at: string
  state: string
  text: string
}

interface Turn {
  role: 'you' | 'claude'
  /** When it began; `at` is its last message. */
  from: string
  at: string
  text: string
  /** Where Claude's answer starts in `text`, after its last action. */
  answer?: number
  tools: { name: string; summary: string }[]
}

interface Conversation {
  turns: Turn[]
  earlier: number
  found: boolean
  /** Sent while it works, not picked up yet. */
  queued?: string[]
}

/** One turn: your message, or what Claude said with the actions it took folded away. */
function TurnView({ turn: t, note, failed, asked, onEdit }: { turn: Turn; asked?: boolean; note?: string; failed?: boolean; onEdit?: () => void }) {
  return (
    <div className={`turn ${t.role} ${note ? 'pending' : ''} ${failed ? 'failed' : ''}`}>
      <div className="turn-label">
        {t.role === 'you' ? 'You' : 'Claude'}
        {(note || t.at) && ` · ${note ?? ago(t.at)}`}
        {onEdit && (
          <button className="link" onClick={onEdit}>
            Edit
          </button>
        )}
      </div>
      {t.role === 'you' && t.text && <Markdown text={t.text} />}
      {/* What it said along the way, then its answer. A question shown in the card below is not coloured twice. */}
      {t.role === 'claude' && t.text.slice(0, t.answer ?? t.text.length).trim() && <Markdown text={t.text.slice(0, t.answer ?? t.text.length)} notes={{}} />}
      {t.role === 'claude' && t.answer !== undefined && <Markdown text={t.text.slice(t.answer)} notes={{ lead: true, question: !asked }} />}
      {t.tools.length > 0 && (
        <details className="turn-tools">
          <summary>
            {t.tools.length} action{t.tools.length > 1 ? 's' : ''}: {[...new Set(t.tools.map((x) => x.name.replace(/^mcp__(claude_ai_)?/, '').split('__')[0]))].slice(0, 5).join(', ')}
          </summary>
          <ul>
            {t.tools.map((x, n) => (
              <li key={n}>{x.summary}</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}
