// New task: an ordinary chat. Your first message starts a Claude session word for word; the
// conversation then goes on in the inbox, where you read the answers and reply.
import { useEffect, useRef, useState } from 'react'
import { api } from './api.ts'
import { Pick } from './ui.tsx'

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
          <Pick label="Model" value={model} onChange={setModel} options={[{ value: '', label: 'Default model' }, ...MODELS]} />
          <Pick label="Effort" value={effort} onChange={setEffort} options={[{ value: '', label: 'Default effort' }, ...EFFORTS]} />
          <Pick label="Repo" className="grow" value={repo} onChange={setRepo} options={[{ value: '', label: 'Any repo' }, ...repos.map((r) => ({ value: r.path, label: `${r.name}${r.worktree ? ' (worktree)' : ''}` }))]} />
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
