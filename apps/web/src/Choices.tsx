// Answer buttons under Claude's question: yes or no, one of several, or some of many. One click
// sends when there is one question; with several you pick first and send them together.
import { useState } from 'react'

export interface Choices {
  id: string
  questions: { question: string; kind: 'yesno' | 'one' | 'many'; options: { label: string; suggested?: boolean }[] }[]
  parts: string[]
  pending?: boolean
}

// A list that opens below the fold scrolls into view, once: the function stays the same between renders.
const showAll = (el: HTMLElement | null) => el?.scrollIntoView({ block: 'nearest' })

const YES_NO: { label: string; suggested?: boolean }[] = [{ label: 'Yes' }, { label: 'No' }]

export function ChoiceButtons({ choices: c, busy, onAnswer }: { choices: Choices; busy: boolean; onAnswer: (message: string) => void }) {
  // What Claude suggests is ticked already in a pick list; a single choice stays yours to click.
  const [picked, setPicked] = useState<Record<number, string[]>>(() => Object.fromEntries(c.questions.flatMap((q, n) => (q.kind === 'many' ? [[n, q.options.filter((o) => o.suggested).map((o) => o.label)]] : []))))
  const [some, setSome] = useState<string[] | null>(null)
  const single = c.questions.length === 1
  const flip = (list: string[], label: string) => (list.includes(label) ? list.filter((x) => x !== label) : [...list, label])
  const ready = c.questions.length > 0 && c.questions.every((_, n) => picked[n]?.length)

  function pick(n: number, label: string) {
    const many = c.questions[n].kind === 'many'
    if (single && !many) return onAnswer(label)
    setPicked({ ...picked, [n]: many ? flip(picked[n] ?? [], label) : [label] })
  }
  // In the order Claude listed them, not the order of your clicks.
  const chosen = (n: number) => {
    const q = c.questions[n]
    return (q.kind === 'yesno' ? YES_NO : q.options).map((o) => o.label).filter((l) => picked[n]?.includes(l))
  }
  const send = () => onAnswer(single ? chosen(0).join('\n') : c.questions.map((q, n) => `${n + 1}. ${q.question} ${chosen(n).join('; ')}`).join('\n'))
  const sendSome = () => {
    const yes = c.parts.filter((p) => some?.includes(p))
    const no = c.parts.filter((p) => !some?.includes(p))
    onAnswer(`Yes, but only this:\n${yes.map((p) => `- ${p}`).join('\n')}${no.length ? `\n\nNot this:\n${no.map((p) => `- ${p}`).join('\n')}` : ''}`)
  }

  return (
    <div className="choices">
      {c.questions.map((q, n) => (
        <div key={n} className="choice-q">
          {!single && <div>{q.question}</div>}
          <div className="choice-row">
            {(q.kind === 'yesno' ? YES_NO : q.options).map((o) => {
              const on = !!picked[n]?.includes(o.label)
              return (
                <button key={o.label} className={`choice ${on ? 'on' : ''} ${single && o.label === 'Yes' ? 'yes' : ''}`} aria-pressed={single && q.kind !== 'many' ? undefined : on} disabled={busy} onClick={() => pick(n, o.label)}>
                  {q.kind === 'many' && <span aria-hidden="true">{on ? '☑' : '☐'}</span>}
                  {o.label}
                  {o.suggested && <span className="meta">suggested</span>}
                </button>
              )
            })}
            {single && q.kind === 'yesno' && c.parts.length > 1 && (
              <button className="choice" disabled={busy} aria-expanded={!!some} onClick={() => setSome(some ? null : [])}>
                Only some of it...
              </button>
            )}
            {single && q.kind === 'many' && (
              <button className="choice" disabled={busy} onClick={() => setPicked({ [n]: picked[n]?.length === q.options.length ? [] : q.options.map((o) => o.label) })}>
                {picked[n]?.length === q.options.length ? 'Select none' : 'Select all'}
              </button>
            )}
          </div>
        </div>
      ))}
      {some && (
        <div className="choice-parts" ref={showAll}>
          {c.parts.map((p) => (
            <label key={p}>
              <input type="checkbox" checked={some.includes(p)} disabled={busy} onChange={() => setSome(flip(some, p))} /> {p}
            </label>
          ))}
          <button className="primary" disabled={busy || !some.length} onClick={sendSome}>
            Yes to {some.length || 'the'} selected
          </button>
        </div>
      )}
      {(!single || c.questions[0]?.kind === 'many') && c.questions.length > 0 && (
        <button className="primary" disabled={busy || !ready} onClick={send}>
          {busy ? 'Sending...' : single ? 'Send selected' : 'Send answers'}
        </button>
      )}
      <span className="meta">{c.pending && !c.questions.length ? 'Reading the choices...' : 'Or write your own answer below.'}</span>
    </div>
  )
}
