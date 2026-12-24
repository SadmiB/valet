// What a finished review found: one card per finding, with its comment ready to edit and to post
// on the MR's line. Nothing is posted before you confirm.
import { useEffect, useState } from 'react'
import { api } from './api.ts'
import { Markdown } from './Markdown.tsx'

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

interface Review {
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

export function Findings({ itemKey, sig }: { itemKey: string; sig: string }) {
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
  if (error) return <div className="error small">{error}</div>
  return (
    <>
      {reviews.map((r, n) => (
        <ReviewCard key={r.findings[0]?.id ?? `${r.mr}${n}`} review={r} itemKey={itemKey} onReviews={setReviews} />
      ))}
    </>
  )
}

function ReviewCard({ review: r, itemKey, onReviews }: { review: Review; itemKey: string; onReviews: (r: Review[]) => void }) {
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
    const general = list.filter((f) => f.place === 'general').length
    const lines = list.map((f) => `- ${f.label} ${f.file ? `${f.file.split('/').pop()}${f.line ? `:${f.line}` : ''}` : ''} ${f.title || textOf(f).slice(0, 70)}${f.place === 'general' ? ' (general comment)' : ''}`)
    const question = [
      `Post ${plural(list.length, 'comment')} on ${r.mr} in GitLab, in your name? The author is notified.`,
      lines.join('\n'),
      general ? `${general} of them cannot go on a line, because ${r.diffGone ? 'GitLab no longer has the reviewed diff' : "the line is not in the MR's diff"}.` : '',
      r.outdated ? 'The author pushed since this review. The comments go on the reviewed version, so check they still apply.' : '',
    ]
    if (!confirm(question.filter(Boolean).join('\n\n'))) return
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
            <button className="primary" disabled={busy || !chosen.length} onClick={() => post(chosen)}>
              {busy ? 'Posting...' : chosen.length ? `Post ${plural(chosen.length, 'comment')}` : 'Post selected'}
            </button>
          </div>
        )}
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
                  <button className="ghost" disabled={busy || !textOf(f).trim()} onClick={() => post([f])}>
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
