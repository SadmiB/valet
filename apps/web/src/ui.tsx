// The shared controls: dialogs, dropdowns and menus. Radix does the behaviour (focus, keyboard,
// screen readers); the look is in style.css. Buttons are plain <button>s with one of three
// classes: primary (the one main action), ghost (everything else), ghost danger.
import { AlertDialog, DropdownMenu, Select } from 'radix-ui'
import { type ReactNode, useEffect, useRef, useState } from 'react'

interface Question {
  title: string
  /** What exactly happens. Line breaks are kept. */
  text?: string
  /** The button that does it, e.g. "Stop session". */
  action: string
  danger?: boolean
  /** Ask for a line of text, starting with this one. */
  input?: string
  label?: string
}
interface Open extends Question {
  done: (answer: string | null) => void
}

let show: ((q: Open) => void) | null = null
const ask = (q: Question) => new Promise<string | null>((done) => (show ? show({ ...q, done }) : done(null)))

/** Asks before an action; true when you go ahead. */
export const confirmed = async (q: Omit<Question, 'input' | 'label'>): Promise<boolean> => (await ask(q)) !== null
/** Asks for a line of text; null when you cancel. */
export const askText = (q: Question & { input: string }): Promise<string | null> => ask(q)

/** Mounted once, in App. Questions asked while one is open wait their turn. */
export function Dialogs() {
  const [queue, setQueue] = useState<Open[]>([])
  const [text, setText] = useState('')
  const field = useRef<HTMLInputElement>(null)
  const go = useRef<HTMLButtonElement>(null)
  const q = queue[0]
  useEffect(() => {
    show = (n) => setQueue((all) => [...all, n])
    return () => void (show = null)
  }, [])
  useEffect(() => setText(q?.input ?? ''), [q])
  if (!q) return null
  const close = (answer: string | null) => {
    q.done(answer)
    setQueue((all) => all.slice(1))
  }
  return (
    <AlertDialog.Root open onOpenChange={(open) => !open && close(null)}>
      <AlertDialog.Portal>
        <AlertDialog.Overlay className="dialog-back" />
        <AlertDialog.Content
          className="dialog"
          {...(q.text ? {} : { 'aria-describedby': undefined })}
          onOpenAutoFocus={(e) => {
            // Enter goes ahead, as in a browser popup; for a risky action it cancels.
            if (q.danger) return
            e.preventDefault()
            if (field.current) field.current.select()
            else go.current?.focus()
          }}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault()
              close(text)
            }}
          >
            <AlertDialog.Title className="dialog-title">{q.title}</AlertDialog.Title>
            {q.text && <AlertDialog.Description className="dialog-text">{q.text}</AlertDialog.Description>}
            {q.input !== undefined && <input ref={field} aria-label={q.label ?? q.title} value={text} onChange={(e) => setText(e.target.value)} />}
            <div className="dialog-actions">
              <AlertDialog.Cancel className="ghost">Cancel</AlertDialog.Cancel>
              <button ref={go} type="submit" className={q.danger ? 'primary danger' : 'primary'}>
                {q.action}
              </button>
            </div>
          </form>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  )
}

/** A dropdown. An empty value is allowed ("Any repo"); Radix itself does not take one. */
const EMPTY = '\u0000empty'
export function Pick({ value, options, onChange, label, className = '', disabled, placeholder }: { value: string; options: (string | { value: string; label: ReactNode })[]; onChange: (v: string) => void; label: string; className?: string; disabled?: boolean; placeholder?: string }) {
  const all = options.map((o) => (typeof o === 'string' ? { value: o, label: o } : o))
  const known = all.some((o) => o.value === value)
  return (
    <Select.Root value={known ? value || EMPTY : ''} onValueChange={(v) => onChange(v === EMPTY ? '' : v)} disabled={disabled}>
      <Select.Trigger className={`pick ${className}`} aria-label={label}>
        <span className="pick-value">
          <Select.Value placeholder={placeholder ?? label} />
        </span>
        <Select.Icon className="pick-arrow">▾</Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Content className="menu" position="popper" sideOffset={4} collisionPadding={8}>
          <Select.Viewport>
            {all.map((o) => (
              <Select.Item key={o.value || EMPTY} value={o.value || EMPTY} className="menu-item">
                <Select.ItemText>{o.label}</Select.ItemText>
                <Select.ItemIndicator className="menu-check">✓</Select.ItemIndicator>
              </Select.Item>
            ))}
          </Select.Viewport>
        </Select.Content>
      </Select.Portal>
    </Select.Root>
  )
}

/** The "more" menu: actions you need less often. */
export function More({ items, label = 'More actions' }: { items: { label: string; danger?: boolean; disabled?: boolean; hint?: string; onSelect: () => void }[]; label?: string }) {
  if (!items.length) return null
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger className="ghost icon" aria-label={label} title={label}>
        ⋯
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content className="menu" align="end" sideOffset={4} collisionPadding={8}>
          {items.map((i) => (
            <DropdownMenu.Item key={i.label} className={`menu-item ${i.danger ? 'danger' : ''}`} disabled={i.disabled} title={i.hint} onSelect={i.onSelect}>
              {i.label}
            </DropdownMenu.Item>
          ))}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  )
}

/** True when a key press belongs to a field, dropdown, menu or dialog, so page shortcuts stay out. */
export function keyTaken(e: KeyboardEvent): boolean {
  const t = e.target as HTMLElement
  return e.metaKey || e.ctrlKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || !!t.closest?.('[role=combobox]') || !!document.querySelector('[role=alertdialog],[role=menu],[role=listbox]')
}

/** Text you select with the mouse is copied at once, like in a terminal. Not in text fields: there you select to replace. */
export function CopyOnSelect() {
  const [at, setAt] = useState<{ x: number; y: number; ok: boolean } | null>(null)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const up = (e: MouseEvent) => {
      if (e.button !== 0 || (e.target instanceof Element && e.target.closest('input, textarea, [contenteditable]'))) return
      // After the click is done: a plain click only then clears the old selection.
      setTimeout(async () => {
        const text = window.getSelection()?.toString() ?? ''
        if (!text.trim() || document.activeElement?.matches('input, textarea')) return
        const ok = await navigator.clipboard.writeText(text).then(
          () => true,
          () => false,
        )
        setAt({ x: Math.min(e.clientX + 12, window.innerWidth - 110), y: Math.max(e.clientY - 34, 8), ok })
        clearTimeout(timer)
        timer = setTimeout(() => setAt(null), 1200)
      })
    }
    document.addEventListener('mouseup', up)
    return () => {
      document.removeEventListener('mouseup', up)
      clearTimeout(timer)
    }
  }, [])
  return at ? (
    <div className="copied" role="status" style={{ left: at.x, top: at.y }}>
      {at.ok ? 'Copied' : 'Could not copy'}
    </div>
  ) : null
}
