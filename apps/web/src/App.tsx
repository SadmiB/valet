import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { api, needsSetup, pairLabel, type SetupData } from './api.ts'
import { SetupView } from './Setup.tsx'

type Kind = 'review' | 'ship' | 'task'
type Status = 'running' | 'done' | 'failed' | 'stopped'

interface RunEvent {
  at: string
  type: 'status' | 'text' | 'tool' | 'tool_result' | 'result' | 'stderr'
  text: string
}

interface RunSummary {
  id: string
  title: string
  status: Status
  startedAt: string
  endedAt?: string
  sessionId?: string
  costUsd?: number
  cwd: string
  input: { kind: Kind }
}

const REPO_KEY = 'valet.lastRepo'

function time(iso: string) {
  return new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

export function App() {
  const [runs, setRuns] = useState<RunSummary[]>([])
  const [selected, setSelected] = useState<string | null>(null)
  const [setup, setSetup] = useState<SetupData | null>(null)

  const refresh = useCallback(() => api<RunSummary[]>('/api/runs').then(setRuns).catch(() => {}), [])
  const loadSetup = useCallback(() => api<SetupData>('/api/setup').then((d) => (setSetup(d), d)), [])
  useEffect(() => {
    // First launch, or something needed is missing: open Setup before anything else.
    loadSetup().then((d) => needsSetup(d) && setSelected('setup')).catch(() => {})
  }, [loadSetup])
  const defaultProfile = setup?.settings.profiles.find((p) => p.id === setup.settings.defaultProfile)
  const setupWarn = setup && needsSetup(setup)

  useEffect(() => {
    refresh()
    const t = setInterval(refresh, 5000)
    return () => clearInterval(t)
  }, [refresh])

  return (
    <div className="layout">
      <aside>
        <h1>
          valet <span>hand over a ticket, get back an MR</span>
        </h1>
        <button className="new" onClick={() => setSelected(null)}>
          + New run
        </button>
        <button className={`settings-link ${selected === 'setup' ? 'on' : ''} ${setupWarn ? 'warn' : ''}`} onClick={() => setSelected('setup')}>
          ⚙ Setup{setupWarn ? ': needs attention' : defaultProfile ? `: ${defaultProfile.name}` : ''}
        </button>
        <ul className="runs">
          {runs.map((r) => (
            <li key={r.id} className={r.id === selected ? 'active' : ''} onClick={() => setSelected(r.id)}>
              <span className={`dot ${r.status}`} />
              <div>
                <div className="title">{r.title}</div>
                <div className="meta">
                  {r.input.kind} · {time(r.startedAt)}
                </div>
              </div>
            </li>
          ))}
          {runs.length === 0 && <li className="empty">No runs yet</li>}
        </ul>
      </aside>
      <main>
        {selected === 'setup' ? (
          setup && <SetupView data={setup} onChange={loadSetup} />
        ) : selected ? (
          <RunView key={selected} id={selected} onChange={refresh} />
        ) : (
          <NewRun
            setup={setup}
            onSetup={() => setSelected('setup')}
            onStarted={(id) => {
              refresh()
              setSelected(id)
            }}
          />
        )}
      </main>
    </div>
  )
}

function NewRun({ setup, onSetup, onStarted }: { setup: SetupData | null; onSetup: () => void; onStarted: (id: string) => void }) {
  const [kind, setKind] = useState<Kind>('review')
  const [form, setForm] = useState<Record<string, string | boolean>>({ repo: localStorage.getItem(REPO_KEY) ?? '', dryRun: true })
  const profiles = setup?.settings.profiles ?? []
  const profileId = String(form.profile || setup?.settings.defaultProfile || '')
  const profile = profiles.find((p) => p.id === profileId)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const set = (k: string) => (e: { target: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement }) =>
    setForm((f) => ({ ...f, [k]: e.target.type === 'checkbox' ? (e.target as HTMLInputElement).checked : e.target.value }))

  async function submit(e: FormEvent) {
    e.preventDefault()
    setError(null)
    setBusy(true)
    try {
      if (form.repo) localStorage.setItem(REPO_KEY, String(form.repo))
      const { id } = await api<{ id: string }>('/api/runs', { method: 'POST', body: JSON.stringify({ kind, ...form, profile: profileId || undefined }) })
      onStarted(id)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="new-run" onSubmit={submit}>
      <div className="tabs">
        {(['review', 'ship', 'task'] as Kind[]).map((k) => (
          <button type="button" key={k} className={k === kind ? 'on' : ''} onClick={() => setKind(k)}>
            {k === 'review' ? 'Review MR' : k === 'ship' ? 'Ship ticket' : 'Quick task'}
          </button>
        ))}
      </div>

      {kind === 'review' && (
        <>
          {profile?.host === 'github' && (
            <div className="hint">Review MR supports GitLab only for now; your default pair is {profile.name}.</div>
          )}
          <label>
            Merge request
            <input required placeholder="peter-park/group/repo!123 or MR URL" value={String(form.mr ?? '')} onChange={set('mr')} />
          </label>
          <label>
            Profiles <small>optional: all, or e.g. security, terraform</small>
            <input placeholder="auto-picked" value={String(form.profiles ?? '')} onChange={set('profiles')} />
          </label>
          <label>
            Local clone <small>optional</small>
            <input placeholder="/home/you/Workspace/peterpark/repo" value={String(form.repo ?? '')} onChange={set('repo')} />
          </label>
          <label className="check">
            <input type="checkbox" checked={!!form.post} onChange={set('post')} /> Stage findings as GitLab draft notes
          </label>
        </>
      )}

      {kind === 'ship' &&
        (profiles.length === 0 ? (
          <div className="hint">
            Add a ticketing + git platform pair first.{' '}
            <button type="button" className="link" onClick={onSetup}>
              Open Setup
            </button>
          </div>
        ) : (
          <>
            <label>
              Platform pair <small>ticketing system + git host</small>
              <select value={profileId} onChange={set('profile')}>
                {profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} ({pairLabel(setup!, p)}){p.id === setup!.settings.defaultProfile ? ' · default' : ''}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Ticket
              <input
                required
                placeholder={profile ? setup!.ticketHint[profile.tracker] : ''}
                value={String(form.ticket ?? '')}
                onChange={set('ticket')}
              />
            </label>
            <label>
              Repo {profile?.repoRoot && <small>empty uses {profile.repoRoot}</small>}
              <input
                required={!profile?.repoRoot}
                placeholder={profile?.repoRoot ?? '/home/you/Workspace/peterpark/repo'}
                value={String(form.repo ?? '')}
                onChange={set('repo')}
              />
            </label>
            <label className="check">
              <input type="checkbox" checked={!!form.dryRun} onChange={set('dryRun')} /> Dry run (stop before touching{' '}
              {profile ? pairLabel(setup!, profile).replace(' + ', ' or ') : 'the tracker or git host'})
            </label>
          </>
        ))}

      {kind === 'task' && (
        <>
          <label>
            Task
            <textarea required rows={5} placeholder="Fix the lint errors in apps/foo" value={String(form.task ?? '')} onChange={set('task')} />
          </label>
          <label>
            Repo
            <input required placeholder="/home/you/Workspace/peterpark/repo" value={String(form.repo ?? '')} onChange={set('repo')} />
          </label>
        </>
      )}

      {error && <div className="error">{error}</div>}
      <button className="go" disabled={busy}>
        {busy ? 'Starting...' : 'Start'}
      </button>
    </form>
  )
}

function RunView({ id, onChange }: { id: string; onChange: () => void }) {
  const [run, setRun] = useState<RunSummary & { result?: string } | null>(null)
  const [events, setEvents] = useState<RunEvent[]>([])
  const [showTools, setShowTools] = useState(false)
  const bottom = useRef<HTMLDivElement>(null)

  useEffect(() => {
    api<RunSummary & { result?: string }>(`/api/runs/${id}`).then(setRun)
    const es = new EventSource(`/api/runs/${id}/events`)
    es.addEventListener('run', (e) => setEvents((evs) => [...evs, JSON.parse((e as MessageEvent).data)]))
    es.addEventListener('end', () => {
      es.close()
      api<RunSummary & { result?: string }>(`/api/runs/${id}`).then(setRun)
      onChange()
    })
    return () => es.close()
  }, [id, onChange])

  useEffect(() => bottom.current?.scrollIntoView({ block: 'end' }), [events.length])

  if (!run) return <div className="loading">Loading...</div>

  async function stop() {
    await api(`/api/runs/${id}/stop`, { method: 'POST' }).catch(() => {})
    onChange()
  }

  const visible = showTools ? events : events.filter((e) => e.type !== 'tool_result' && e.type !== 'stderr')
  // A workflow run ends one turn early ("still running") and resumes when it finishes: only the last result is final.
  const lastResult = visible.map((e) => e.type).lastIndexOf('result')

  return (
    <div className="run">
      <header>
        <div>
          <h2>{run.title}</h2>
          <div className="meta">
            <span className={`badge ${run.status}`}>{run.status}</span> {run.cwd}
            {run.costUsd != null && <> · ${run.costUsd.toFixed(2)}</>}
          </div>
        </div>
        <div className="actions">
          <label className="check">
            <input type="checkbox" checked={showTools} onChange={(e) => setShowTools(e.target.checked)} /> tool output
          </label>
          {run.status === 'running' && <button onClick={stop}>Stop</button>}
        </div>
      </header>
      {run.sessionId && (
        <div className="resume">
          Continue in a terminal: <code>cd {run.cwd} && claude --resume {run.sessionId}</code>
        </div>
      )}
      <div className="events">
        {visible.map((e, i) => (
          <div key={i} className={`ev ${e.type === 'result' && i !== lastResult ? 'text' : e.type}`}>
            <pre>{e.text}</pre>
          </div>
        ))}
        <div ref={bottom} />
      </div>
    </div>
  )
}
