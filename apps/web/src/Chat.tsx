// New task: an ordinary chat. Your first message starts a Claude session word for word; the
// conversation then goes on in the inbox, where you read the answers and reply.
import { useEffect, useRef, useState } from 'react'
import { api } from './api.ts'

const MODELS = ['fable', 'opus', 'sonnet', 'haiku']
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
const DRAFT = 'valet.draft'

export function ChatView({ onStarted }: { onStarted: (runId: string) => void }) {
  // The draft survives a look at the inbox or a reload.
  const [message, setMessage] = useState(() => localStorage.getItem(DRAFT) ?? '')
  const [model, setModel] = useState('')
  const [effort, setEffort] = useState('')
  const [repo, setRepo] = useState('')
  const [repos, setRepos] = useState<{ name: string; path: string; worktree: boolean }[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const box = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    box.current?.focus()
    api<typeof repos>('/api/repos').then(setRepos).catch(() => {})
  }, [])
  useEffect(() => localStorage.setItem(DRAFT, message), [message])

  async function send() {
    if (busy || !message.trim()) return
    setBusy(true)
    setError(null)
    try {
      const { id } = await api<{ id: string }>('/api/runs', { method: 'POST', body: JSON.stringify({ kind: 'chat', message, model, effort, repo }) })
      localStorage.removeItem(DRAFT)
      onStarted(id)
    } catch (err) {
      setError((err as Error).message)
      setBusy(false)
    }
  }

  return (
    <div className="new-chat">
      <div className="new-chat-box">
        <h2>What should Claude do?</h2>
        <p className="muted">Ask a question, describe a task, or name a ticket to ship or an MR to review.</p>
        <textarea
          ref={box}
          rows={5}
          placeholder="Message Claude"
          aria-label="Message to Claude"
          value={message}
          disabled={busy}
          onChange={(e) => setMessage(e.target.value)}
          onKeyDown={(e) => {
            // isComposing: Enter that only confirms an accent or a suggestion must not send.
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return
            e.preventDefault()
            void send()
          }}
        />
        <div className="new-chat-options">
          <select aria-label="Model" value={model} onChange={(e) => setModel(e.target.value)}>
            <option value="">Default model</option>
            {MODELS.map((m) => (
              <option key={m}>{m}</option>
            ))}
          </select>
          <select aria-label="Effort" value={effort} onChange={(e) => setEffort(e.target.value)}>
            <option value="">Default effort</option>
            {EFFORTS.map((x) => (
              <option key={x}>{x}</option>
            ))}
          </select>
          <select aria-label="Repo" className="grow" value={repo} onChange={(e) => setRepo(e.target.value)}>
            <option value="">Any repo</option>
            {repos.map((r) => (
              <option key={r.path} value={r.path}>
                {r.name}
                {r.worktree ? ' (worktree)' : ''}
              </option>
            ))}
          </select>
          <button className="primary" disabled={busy || !message.trim()} onClick={send}>
            {busy ? 'Starting...' : 'Send'}
          </button>
        </div>
        {error && <div className="error small">{error}</div>}
        <p className="muted small">
          <kbd>Enter</kbd> sends, <kbd>Shift</kbd> + <kbd>Enter</kbd> starts a new line.
        </p>
      </div>
    </div>
  )
}
