// Small icons that say how a merge request is doing: its state before the name, and what still
// stands in the way after it. Every icon has a tooltip and a text for screen readers.
import type { ReactNode } from 'react'

export interface MrState {
  url: string
  ref: string
  approved: boolean
  by: string[]
  state: string
  draft: boolean
  threads: number
  pipeline?: string
  conflicts: boolean
}

const PATHS = {
  check: 'M3 8.5 6.5 12 13 4.5',
  open: 'M4 5.5v5M4 5.5a1.75 1.75 0 1 0 0-3.5 1.75 1.75 0 0 0 0 3.5ZM4 14a1.75 1.75 0 1 0 0-3.5A1.75 1.75 0 0 0 4 14ZM12 14a1.75 1.75 0 1 0 0-3.5 1.75 1.75 0 0 0 0 3.5ZM12 10.5V6a2 2 0 0 0-2-2H8M9.5 2 7.5 4l2 2',
  merged: 'M4 5.5v5M4 5.5a1.75 1.75 0 1 0 0-3.5 1.75 1.75 0 0 0 0 3.5ZM4 14a1.75 1.75 0 1 0 0-3.5A1.75 1.75 0 0 0 4 14ZM12 9.75a1.75 1.75 0 1 0 0-3.5 1.75 1.75 0 0 0 0 3.5ZM4 5.5C4 7 6 8 10.25 8',
  draft: 'M10.8 2.6 13.4 5.2 5.6 13H3v-2.6z',
  closed: 'M4 4l8 8M12 4l-8 8',
  threads: 'M2.5 3h11v7.5H7L4 13.5v-3H2.5z',
  failed: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12ZM6 6l4 4M10 6l-4 4',
  running: 'M8 14A6 6 0 1 0 8 2a6 6 0 0 0 0 12ZM8 4.8V8l2.2 1.6',
  conflict: 'M8 2.5 14 13.5H2zM8 6.5v3.2M8 11.6v.1',
}

function Icon({ name, tone, label, children }: { name: keyof typeof PATHS; tone: string; label: string; children?: ReactNode }) {
  return (
    <span className={`mr-icon ${tone}`} title={label} role="img" aria-label={label}>
      <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
        <path d={PATHS[name]} />
      </svg>
      {children}
    </span>
  )
}

const RUNNING = ['created', 'waiting_for_resource', 'preparing', 'pending', 'running']

export function MrIcons({ mr: m, children }: { mr?: MrState; children: ReactNode }) {
  if (!m) return <>{children}</>
  const by = m.by.map((u) => `@${u}`).join(', ')
  const live = m.state === 'opened'
  return (
    <>
      {m.state === 'merged' ? (
        <Icon name="merged" tone="merged" label="Merged" />
      ) : m.state === 'closed' ? (
        <Icon name="closed" tone="bad" label="Closed without merging" />
      ) : m.draft ? (
        <Icon name="draft" tone="muted" label="Draft" />
      ) : (
        <Icon name="open" tone="info" label="Open" />
      )}
      {children}
      {m.approved && <Icon name="check" tone="ok" label={`Approved by ${by}`} />}
      {live && m.threads > 0 && (
        <Icon name="threads" tone="warn" label={`${m.threads} open thread${m.threads === 1 ? '' : 's'}`}>
          {m.threads}
        </Icon>
      )}
      {live && m.pipeline === 'failed' && <Icon name="failed" tone="bad" label="Pipeline failed" />}
      {live && RUNNING.includes(m.pipeline ?? '') && <Icon name="running" tone="info" label="Pipeline running" />}
      {live && m.conflicts && <Icon name="conflict" tone="bad" label="Merge conflicts" />}
    </>
  )
}
