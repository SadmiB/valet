// What Claude is asking you right now, at the top of a session: the question with its options, the
// plan, or the exact command it wants to run.
import { type ReactNode, useState } from 'react'
import { Markdown } from './Markdown.tsx'

interface Question {
  question: string
  header?: string
  multi: boolean
  options: { label: string; description?: string }[]
}

export interface Ask {
  kind: 'question' | 'plan' | 'permission' | 'decision'
  text: string
  questions?: Question[]
  plan?: string
  calls?: { tool: string; input: string }[]
}

const TITLE: Record<Ask['kind'], string> = { question: 'Claude asks', plan: 'Claude wants you to approve its plan', permission: 'Claude asks for permission', decision: 'Claude needs you to' }

export function AskCard({
  ask: a,
  canAnswer,
  note,
  open,
  terminal,
  busy,
  onAnswer,
  children,
}: {
  ask: Ask
  canAnswer: boolean
  /** Why it cannot be answered from here. */
  note?: string
  /** The command that opens the session. */
  open?: string
  terminal: boolean
  busy: boolean
  onAnswer: (message: string) => void
  /** Answer buttons for a decision. */
  children?: ReactNode
}) {
  const [picked, setPicked] = useState<Record<number, string[]>>({})
  const [copied, setCopied] = useState(false)
  const questions = a.questions ?? []
  const complete = questions.length > 0 && questions.every((_, n) => picked[n]?.length)
  const answered = (p: Record<number, string[]>) => questions.map((q, n) => `My answer to your question "${q.question}": ${p[n].join(', ')}`).join('\n')

  function pick(n: number, label: string) {
    const q = questions[n]
    const now = picked[n] ?? []
    setPicked({ ...picked, [n]: q.multi ? (now.includes(label) ? now.filter((x) => x !== label) : [...now, label]) : [label] })
  }

  return (
    <div className="card decide ask">
      <div className="card-label">{TITLE[a.kind]}</div>
      {a.kind === 'decision' && <Markdown text={a.text} />}
      {children}
      {a.plan && <Markdown text={a.plan} />}
      {questions.map((q, n) => (
        <div key={n} className="ask-question">
          <Markdown text={q.question} />
          {q.multi && <p className="muted small">You can pick more than one.</p>}
          <div className="ask-options">
            {q.options.map((o) => (
              <button key={o.label} className={`ask-option ${picked[n]?.includes(o.label) ? 'on' : ''}`} aria-pressed={!!picked[n]?.includes(o.label)} disabled={!canAnswer || busy} onClick={() => pick(n, o.label)}>
                <b>{o.label}</b>
                {o.description && <span>{o.description}</span>}
              </button>
            ))}
          </div>
        </div>
      ))}
      {a.kind === 'permission' && (
        <>
          {(a.calls?.length ?? 0) > 1 && <p className="muted small">It has several steps open; the request is for one of these: {a.text}</p>}
          {a.calls?.length ? (
            a.calls.map((c, n) => (
              <div key={n}>
                <div className="meta">{c.tool}</div>
                <pre className="ask-call">{c.input}</pre>
              </div>
            ))
          ) : (
            <pre className="ask-call">{a.text}</pre>
          )}
        </>
      )}

      {questions.length > 0 && canAnswer && (
        <div className="row">
          <button className="go" disabled={!complete || busy} onClick={() => onAnswer(answered(picked))}>
            {busy ? 'Sending...' : 'Send answer'}
          </button>
          <span className="meta">Or write your own answer below.</span>
        </div>
      )}
      {(a.kind === 'permission' || a.kind === 'plan' || (questions.length > 0 && !canAnswer)) && (
        <div className="row">
          <span className="meta">
            {terminal
              ? 'Answer it in the terminal where this session is open.'
              : questions.length > 0
                ? `${note ?? 'It cannot be answered from here.'} Answer it in Claude instead:`
                : 'Claude only takes a yes in its own window. To say no, or ask for something else, reply below. To say yes, run:'}
          </span>
          {!terminal && open && (
            <>
              <code>{open}</code>
              <button className="link" onClick={() => navigator.clipboard.writeText(open).then(() => setCopied(true))}>
                {copied ? 'Copied' : 'Copy'}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  )
}
