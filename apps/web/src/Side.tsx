// The sidebar's lower part: each page puts its own list there, below the tabs, so the whole right
// side is free for what you picked.
import { createContext, type ReactNode, useContext } from 'react'
import { createPortal } from 'react-dom'

export const SideSlot = createContext<HTMLElement | null>(null)

export function SideList({ children }: { children: ReactNode }) {
  const slot = useContext(SideSlot)
  return slot && createPortal(<div className="inbox-list">{children}</div>, slot)
}
