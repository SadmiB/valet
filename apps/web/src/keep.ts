// Keeps your place (tab and selected item) over a page refresh, per browser tab.
import { useEffect, useRef } from 'react'

const key = (what: string) => `valet.at.${what}`

export const kept = (what: string): string | null => sessionStorage.getItem(key(what))

/** Remembers a selection whenever it changes; undefined (still loading) leaves the last one. */
export function useKeep(what: string, value: string | undefined) {
  useEffect(() => {
    if (value !== undefined) sessionStorage.setItem(key(what), value)
  }, [what, value])
}

/** Scrolls a list row into view when it becomes the selected one. */
export function useShowSelected(selected: boolean) {
  const ref = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView({ block: 'nearest' })
  }, [selected])
  return ref
}
