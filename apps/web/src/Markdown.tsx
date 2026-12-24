// Renders the markdown Claude writes (bold, lists, code, tables, links) and turns plain
// references into links: MR refs like "platform-infra!2355" and ticket ids like "IN-3288".
// Raw HTML in the text is not rendered (react-markdown's default), so session text can't inject markup.
import { createContext, useContext, useMemo } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { colorNotes } from './notes.ts'

/** What references can be resolved to: built from links seen in your sessions and MRs. */
export interface LinkContext {
  /** GitLab host, e.g. https://gitlab.com */
  gitlabHost: string
  /** Short repo name -> project URL, e.g. platform-infra -> https://gitlab.com/peter-park/platform-infra */
  repos: Map<string, string>
  /** Linear workspace slug, when one was seen in a Linear URL. */
  linearSlug?: string
  /** Ticket prefixes seen in Linear URLs (e.g. IN): only these are linked, so "SHA-256" stays text. */
  ticketPrefixes: Set<string>
  /** MR number -> URL, only when one known MR has that number, so a bare "!2355" can be linked. */
  mrByNumber: Map<string, string | null>
}

const EMPTY: LinkContext = { gitlabHost: 'https://gitlab.com', repos: new Map(), ticketPrefixes: new Set(), mrByNumber: new Map() }
export const LinkCtx = createContext<LinkContext>(EMPTY)

const MR_URL = /^(https:\/\/[^/]+)\/(.+?)\/-\/merge_requests\/\d+/
const LINEAR_URL = /https:\/\/linear\.app\/([\w-]+)\/issue\/([A-Z][A-Z0-9]{1,9})-\d+/g

/** Builds the link context from any URLs and text at hand. */
export function buildLinkContext(urls: string[], texts: string[]): LinkContext {
  const ctx: LinkContext = { gitlabHost: 'https://gitlab.com', repos: new Map(), ticketPrefixes: new Set(), mrByNumber: new Map() }
  for (const u of urls) {
    const m = u.match(MR_URL)
    if (!m) continue
    ctx.gitlabHost = m[1]
    ctx.repos.set(m[2].split('/').pop()!, `${m[1]}/${m[2]}`)
    const num = u.match(/merge_requests\/(\d+)/)![1]
    const url = `${m[1]}/${m[2]}/-/merge_requests/${num}`
    ctx.mrByNumber.set(num, ctx.mrByNumber.has(num) && ctx.mrByNumber.get(num) !== url ? null : url)
  }
  for (const t of [...texts, ...urls]) {
    for (const m of t.matchAll(LINEAR_URL)) {
      ctx.linearSlug ??= m[1]
      ctx.ticketPrefixes.add(m[2])
    }
  }
  return ctx
}

// --- remark plugin: plain references -> link nodes ----------------------------

// "group/sub/repo!123", "repo!123", a bare "!123", or a ticket id.
const REF = /((?:[\w.-]+\/)*[\w.-]+)!(\d+)|\b([A-Z][A-Z0-9]{1,9})-(\d+)\b|(?<![\w/!])!(\d+)\b/g

function refUrl(ctx: LinkContext, m: RegExpMatchArray): string | null {
  if (m[1]) {
    const path = m[1]
    if (path.includes('/')) return `${ctx.gitlabHost}/${path}/-/merge_requests/${m[2]}`
    const base = ctx.repos.get(path)
    return base ? `${base}/-/merge_requests/${m[2]}` : null
  }
  if (m[5]) return ctx.mrByNumber.get(m[5]) ?? null
  if (m[3] && ctx.linearSlug && ctx.ticketPrefixes.has(m[3])) return `https://linear.app/${ctx.linearSlug}/issue/${m[3]}-${m[4]}`
  return null
}

function linkRefs(ctx: LinkContext) {
  const walk = (node: any) => {
    if (!node.children) return
    const out: any[] = []
    for (const child of node.children) {
      // Leave existing links and code alone.
      if (child.type === 'link' || child.type === 'linkReference' || child.type === 'inlineCode' || child.type === 'code') {
        out.push(child)
        continue
      }
      if (child.type !== 'text') {
        walk(child)
        out.push(child)
        continue
      }
      const text: string = child.value
      let last = 0
      for (const m of text.matchAll(REF)) {
        const url = refUrl(ctx, m)
        if (!url) continue
        if (m.index! > last) out.push({ type: 'text', value: text.slice(last, m.index) })
        out.push({ type: 'link', url, children: [{ type: 'text', value: m[0] }] })
        last = m.index! + m[0].length
      }
      if (last < text.length) out.push(last === 0 ? child : { type: 'text', value: text.slice(last) })
    }
    node.children = out
  }
  return () => (tree: any) => walk(tree)
}

function prettyUrl(href: string): string {
  const mr = href.match(/^https:\/\/[^/]+\/(.+?)\/-\/merge_requests\/(\d+)/)
  if (mr) return `${mr[1].split('/').pop()}!${mr[2]}`
  const issue = href.match(/^https:\/\/linear\.app\/[\w-]+\/issue\/([A-Z][A-Z0-9]{1,9}-\d+)/)
  if (issue) return issue[1]
  const pipeline = href.match(/^https:\/\/[^/]+\/(.+?)\/-\/pipelines\/(\d+)/)
  if (pipeline) return `${pipeline[1].split('/').pop()} pipeline ${pipeline[2]}`
  return href.length > 60 ? `${href.replace(/^https?:\/\//, '').slice(0, 57)}…` : href.replace(/^https?:\/\//, '')
}

/** `notes` colours the parts that matter in what Claude wrote (see notes.ts). */
export function Markdown({ text, className = '', notes }: { text: string; className?: string; notes?: { lead?: boolean; question?: boolean } }) {
  const ctx = useContext(LinkCtx)
  const on = !!notes
  const lead = !!notes?.lead
  const question = !!notes?.question
  const plugins = useMemo(() => [remarkGfm, ...(on ? [colorNotes({ lead, question })] : []), linkRefs(ctx)], [ctx, on, lead, question])
  return (
    <div className={`md ${className}`}>
      <ReactMarkdown
        remarkPlugins={plugins}
        components={{
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noreferrer" title={href}>
              {/* A bare URL reads better as "repo!123" or "IN-123". */}
              {typeof children === 'string' && children === href ? prettyUrl(href) : children}
            </a>
          ),
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  )
}

// --- What needs a decision ------------------------------------------------------

// Lines that introduce something for a human: "Decide:", "Both MRs still need a human:", "Next steps", ...
const ASK_HEAD = /(still )?needs? (a )?(human|you|your)|\bdecide\b|\bdecision\b|action items?|next steps?|\bblock(ed|er|ers)\b|open questions?|\byour call\b|waiting (on|for) you|\btodo\b/i
const BULLET = /^\s*([-*+]|\d+[.)])\s+/

/**
 * Pulls the parts of a message that ask something of you: a line matching ASK_HEAD plus the
 * bullets right under it, and a closing question. Fixed rules: it can miss things, so the
 * full message is always shown below it.
 */
export function extractAsks(text: string): string[] {
  const lines = text.split('\n')
  const asks: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim() || !ASK_HEAD.test(line) || /^\s*```/.test(line)) continue
    const block = [line]
    let j = i + 1
    while (j < lines.length && (BULLET.test(lines[j]) || (lines[j].startsWith('  ') && lines[j].trim()))) block.push(lines[j++])
    asks.push(block.join('\n'))
    i = j - 1
  }
  if (!asks.length) {
    // No explicit ask: a closing question is one.
    const paras = text.trim().split(/\n\s*\n/)
    const lastPara = paras[paras.length - 1] ?? ''
    if (/\?\s*$/.test(lastPara.trim())) asks.push(lastPara.trim())
  }
  return asks.slice(0, 6)
}
