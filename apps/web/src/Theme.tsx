// Theme: follow the system, or force light or dark. Saved in localStorage; index.html applies
// it before the first paint, and this toggle changes it live.
import { useState } from 'react'

type Theme = 'auto' | 'light' | 'dark'
const KEY = 'valet.theme'

function apply(t: Theme) {
  if (t === 'auto') delete document.documentElement.dataset.theme
  else document.documentElement.dataset.theme = t
}

export function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>(() => {
    const t = localStorage.getItem(KEY)
    return t === 'light' || t === 'dark' ? t : 'auto'
  })
  const pick = (t: Theme) => {
    setTheme(t)
    apply(t)
    if (t === 'auto') localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, t)
  }
  return (
    <div className="theme-toggle" role="radiogroup" aria-label="Theme">
      {(
        [
          ['auto', '◐', 'Follow the system'],
          ['light', '☀', 'Light'],
          ['dark', '☾', 'Dark'],
        ] as const
      ).map(([t, icon, label]) => (
        <button key={t} role="radio" aria-checked={theme === t} className={theme === t ? 'on' : ''} title={label} onClick={() => pick(t)}>
          {icon} {t === 'auto' ? 'Auto' : label}
        </button>
      ))}
    </div>
  )
}
