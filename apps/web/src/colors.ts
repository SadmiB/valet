// A fixed colour per domain, from its name, so a domain keeps its colour across reloads.
// Mid-tone hues that read on both the dark and the light theme.
const PALETTE = ['#5b8def', '#14a39a', '#3fa34d', '#d08a1f', '#e0663a', '#d6456f', '#8b5cf6', '#1a9fd0', '#b07a3c', '#c04fc0']

export function domainColor(name: string): string {
  let h = 0
  for (const ch of name.toLowerCase()) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return PALETTE[h % PALETTE.length]
}
