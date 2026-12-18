// Progress of a workflow a session runs (review-mr, ship-ticket): a bar, the phases as steps,
// and what each agent of the current phase is doing. Data from /api/inbox/history.
import { useState } from 'react'

export type StepState = 'pending' | 'running' | 'done' | 'failed' | 'skipped'
export interface WorkflowRun {
  runId: string
  name: string
  status: 'running' | 'completed' | 'failed' | 'stopped'
  startedAt: number
  durationMs?: number
  phases: { title: string; detail?: string; state: StepState; agents: { label: string; state: StepState; doing?: string; ms?: number }[] }[]
  done: number
  total: number
  headline?: string
}

const secs = (ms?: number) => (!ms ? '' : ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`)
const ICON: Record<StepState, string> = { pending: '○', running: '◐', done: '✓', failed: '✕', skipped: '–' }
const STATUS: Record<WorkflowRun['status'], string> = { running: 'Running', completed: 'Done', failed: 'Failed', stopped: 'Stopped' }

export function WorkflowProgress({ run, open: startOpen }: { run: WorkflowRun; open: boolean }) {
  const [open, setOpen] = useState(startOpen)
  // Progress by phase: finished phases count whole, the running one by its agents.
  const counted = run.phases.filter((p) => p.state !== 'skipped' || run.status !== 'running')
  const pct =
    run.status === 'completed'
      ? 100
      : Math.round(
          (100 *
            counted.reduce((n, p) => n + (p.state === 'done' || p.state === 'skipped' ? 1 : p.state === 'running' && p.agents.length ? p.agents.filter((a) => a.state === 'done').length / p.agents.length : 0), 0)) /
            Math.max(1, counted.length),
        )
  const current = run.phases.find((p) => p.state === 'running')
  const elapsed = run.durationMs ?? (run.status === 'running' ? Date.now() - run.startedAt : undefined)
  return (
    <div className={`card workflow ${run.status}`}>
      <button className="wf-head" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="card-label">
          /{run.name} · {STATUS[run.status]}
          {current ? ` · ${current.title}` : ''} · {run.done}/{run.total} agents{elapsed ? ` · ${secs(elapsed)}` : ''}
        </span>
        <span className="wf-toggle">{open ? '▾' : '▸'}</span>
      </button>
      <div className="wf-bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
        <span style={{ width: `${pct}%` }} />
      </div>
      <ol className="wf-steps">
        {run.phases.map((p) => (
          <li key={p.title} className={p.state} title={p.detail}>
            <span className="wf-icon">{ICON[p.state]}</span> {p.title}
            {p.agents.length > 1 ? <span className="wf-count"> {p.agents.filter((a) => a.state === 'done').length}/{p.agents.length}</span> : null}
          </li>
        ))}
      </ol>
      {run.headline && run.status !== 'running' && <p className="wf-headline">{run.headline}</p>}
      {open && (
        <div className="wf-agents">
          {run.phases
            .filter((p) => p.agents.length)
            .map((p) => (
              <div key={p.title}>
                <div className="wf-phase">{p.title}</div>
                {p.agents.map((a, n) => (
                  <div key={n} className={`wf-agent ${a.state}`}>
                    <span className="wf-icon">{ICON[a.state]}</span>
                    <span className="wf-label">{a.label}</span>
                    <span className="wf-doing">{a.state === 'running' ? a.doing ?? 'starting' : secs(a.ms)}</span>
                  </div>
                ))}
              </div>
            ))}
        </div>
      )}
    </div>
  )
}
