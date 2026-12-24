// What a finished review found: one card per finding, with its comment ready to edit and to post
// on the MR's line. Clicking Post sends it right away, so the button says how many go out.
import { type ReactNode, useEffect, useState } from 'react'
import { api } from './api.ts'
import { Markdown } from './Markdown.tsx'
import { ApproveRow, type ReviewedMr, type ReviewsData } from './Reviews.tsx'

interface Finding {
  id: string
  label: string
  file: string | null
  line: number | null
  side: 'new' | 'old'
  severity: string
  title: string
  comment: string
  verified: boolean
  place: 'line' | 'general'
  posted?: { url: string; at: string; similar?: boolean }
}

export interface Review {
  /** When it had its result (ms): its place in the conversation. */
  end: number
  mr: string
  url: string
  verdict?: string
  headline?: string
  sha: string | null
  findings: Finding[]
  notes: string[]
  outdated: boolean
  diffGone: boolean
  error?: string
}

const TONE: Record<string, string> = { blocker: 'bad', major: 'bad', minor: 'warn', nit: '' }
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`

/** Whether a finished review is on GitLab yet, for the inbox. */
export function PostPill({ status: s }: { status?: { posted: number; total: number } }) {
  if (!s) return null
  if (!s.total) return <span className="pill" title="The review found nothing to comment on.">No findings</span>
  if (!s.posted) return <span className="pill warn" title={`${plural(s.total, 'finding')}, none posted on GitLab yet.`}>Pending</span>
  return (
    <span className="pill ok" title={`${s.posted} of ${plural(s.total, 'finding')} posted on GitLab.`}>
      {s.posted < s.total ? `Posted ${s.posted} of ${s.total}` : 'Posted'}
    </span>
  )
}

/** What the Approve buttons need: the MRs of this session and your review list. */
interface Approving {
  mrs: ReviewedMr[]
  data: ReviewsData | null
  onData: (d: ReviewsData) => void
}

/** The finished reviews of a session, newest first. The chat puts each where it finished. */
export function useFindings(itemKey: string, sig: string) {
  const [reviews, setReviews] = useState<Review[]>([])
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let stop = false
    setError(null)
    api<{ reviews: Review[] }>(`/api/inbox/findings?key=${encodeURIComponent(itemKey)}`)
      .then((d) => !stop && setReviews(d.reviews))
      .catch((err) => !stop && setError(`Could not read the review's findings: ${(err as Error).message}`))
    return () => {
      stop = true
    }
  }, [itemKey, sig])
  return { reviews, setReviews, error }
}

/** The cards of `show`, and with `rest` the approve buttons of MRs that have no card. */
export function Findings({ itemKey, reviews, show, rest: withRest, onReviews, approving }: { itemKey: string; reviews: Review[]; show: Review[]; rest?: boolean; onReviews: (r: Review[]) => void; approving: Approving }) {
  const { mrs, data, onData } = approving
  const row = (seen: ReviewedMr, unposted: number, inCard: boolean) =>
    data?.fetchedAt ? <ApproveRow key={seen.ref} seen={seen} mr={data.items.find((m) => m.ref === seen.ref)} me={data.me ?? ''} unposted={unposted} onData={onData} inCard={inCard} /> : null
  // MRs without a findings card (e.g. an approval check that found nothing) still get their button.
  const rest = !withRest ? [] : mrs.filter((m) => !reviews.some((r) => r.mr === m.ref))
  // Reviewed twice in one session: only the newest card has the button.
  const approveIn = (r: Review, n: number) => {
    const seen = mrs.find((m) => m.ref === r.mr)
    return seen && reviews.findIndex((x) => x.mr === r.mr) === n ? row(seen, r.findings.filter((f) => !f.posted).length, true) : null
  }
  return (
    <>
      {rest.length > 0 && data?.fetchedAt && <div className="card approve-list">{rest.map((m) => row(m, 0, false))}</div>}
      {show.map((r) => (
        <ReviewCard key={r.findings[0]?.id ?? `${r.mr}${r.end}`} review={r} itemKey={itemKey} onReviews={onReviews} approve={approveIn(r, reviews.indexOf(r))} />
      ))}
    </>
  )
}

function ReviewCard({ review: r, itemKey, onReviews, approve }: { review: Review; itemKey: string; onReviews: (r: Review[]) => void; approve: ReactNode }) {
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [texts, setTexts] = useState<Record<string, string>>({})
  const [editing, setEditing] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [errors, setErrors] = useState<Record<string, string>>({})

  const textOf = (f: Finding) => texts[f.id] ?? f.comment
  const open = r.findings.filter((f) => !f.posted)
  const chosen = open.filter((f) => picked.has(f.id))
  const name = r.mr.split('/').pop()

  async function post(list: Finding[]) {
    setBusy(true)
    setError(null)
    setErrors({})
    try {
      const res = await api<{ reviews: Review[]; errors: Record<string, string> }>('/api/inbox/findings/post', {
        method: 'POST',
        body: JSON.stringify({ key: itemKey, items: list.map((f) => ({ id: f.id, comment: textOf(f) })) }),
      })
      setErrors(res.errors)
      setPicked(new Set())
      setEditing(null)
      onReviews(res.reviews)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  const toggle = (id: string) =>
    setPicked((p) => {
      const next = new Set(p)
      if (!next.delete(id)) next.add(id)
      return next
    })

  return (
    <div className="card findings">
      <div className="findings-head">
        <div className="card-label">
          Review of{' '}
          <a href={r.url} target="_blank" rel="noreferrer">
            {name}
          </a>{' '}
          · {r.findings.length ? plural(r.findings.length, 'finding') : 'no findings'}
          {r.findings.length > open.length ? ` · ${r.findings.length - open.length} posted` : ''}
        </div>
        {open.length > 0 && !r.error && (
          <div className="row">
            <button className="ghost" disabled={busy} onClick={() => setPicked(chosen.length ? new Set() : new Set(open.map((f) => f.id)))}>
              {chosen.length ? 'Select none' : 'Select all'}
            </button>
            <button className="primary" disabled={busy || !chosen.length} title="Posts right away on GitLab, in your name" onClick={() => post(chosen)}>
              {busy ? 'Posting...' : chosen.length ? `Post ${plural(chosen.length, 'comment')}` : 'Post selected'}
            </button>
          </div>
        )}
        {approve}
      </div>
      {r.headline && <Markdown text={r.headline} />}
      {r.outdated && <p className="tone-warn small">The author pushed since this review, so some findings may be fixed already.</p>}
      {r.diffGone && <p className="tone-warn small">GitLab no longer has the diff of the reviewed version, which happens after a merge. Comments would post as general comments that name the file and line.</p>}
      {r.error && <p className="tone-warn small">Posting is off: {r.error}</p>}
      {error && <div className="error small">{error}</div>}

      {r.findings.map((f) => (
        <div key={f.id} className={`finding ${f.posted ? 'posted' : ''}`}>
          <div className="finding-top">
            {!f.posted && !r.error && <input type="checkbox" aria-label={`Select ${f.label}`} checked={picked.has(f.id)} disabled={busy} onChange={() => toggle(f.id)} />}
            <span className={`pill ${TONE[f.severity] ?? ''}`}>{f.severity}</span>
            <b>
              {f.label}
              {f.title && ` ${f.title}`}
            </b>
          </div>
          <div className="meta">
            {f.file && (
              <code>
                {f.file}
                {f.line ? `:${f.line}` : ''}
              </code>
            )}{' '}
            {f.verified && '· double-checked '}
            {!r.error && !f.posted && f.place === 'general' && !r.diffGone && '· not on a diff line, posts as a general comment'}
          </div>
          {editing === f.id ? (
            <textarea rows={8} value={textOf(f)} autoFocus onChange={(e) => setTexts({ ...texts, [f.id]: e.target.value })} />
          ) : (
            <Markdown text={textOf(f)} />
          )}
          <div className="row finding-actions">
            {f.posted ? (
              <>
                <a className="tone-ok small" href={f.posted.url} target="_blank" rel="noreferrer">
                  {f.posted.similar ? '✓ You have a comment here, open in GitLab' : '✓ Posted, open in GitLab'}
                </a>
                {f.posted.similar && !r.error && (
                  <button className="link" disabled={busy} onClick={() => post([f])}>
                    Not the same? Post this one too
                  </button>
                )}
              </>
            ) : (
              <>
                {!r.error && (
                  <button className="ghost" disabled={busy || !textOf(f).trim()} title="Posts right away on GitLab, in your name" onClick={() => post([f])}>
                    {f.place === 'line' ? 'Post on the line' : 'Post as comment'}
                  </button>
                )}
                <button className="link" onClick={() => setEditing(editing === f.id ? null : f.id)}>
                  {editing === f.id ? 'Done editing' : 'Edit'}
                </button>
                {texts[f.id] !== undefined && texts[f.id] !== f.comment && (
                  <button className="link" onClick={() => setTexts(({ [f.id]: _, ...rest }) => rest)}>
                    Undo my edit
                  </button>
                )}
              </>
            )}
            {errors[f.id] && <span className="tone-bad small">{errors[f.id]}</span>}
          </div>
        </div>
      ))}

      {r.notes.length > 0 && (
        <details className="findings-notes">
          <summary>{plural(r.notes.length, 'note')} on the whole MR</summary>
          <Markdown text={r.notes.map((x) => `- ${x}`).join('\n')} />
        </details>
      )}
    </div>
  )
}
