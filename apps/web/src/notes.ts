// Colours the parts of Claude's replies that matter: what needs you, what is open or risky, what
// is done, and the answer itself. Fixed rules on the labels Claude writes ("Decide:", "Still open",
// "What I tested"), so a part without such a label simply stays plain text.

export type Note = 'decide' | 'open' | 'done' | 'answer'

// First match wins, so "Not tested" is open, not done.
const LABELS: [Note, RegExp][] = [
  ['decide', /^(decide|to decide|(your |needs? your |needs? a )?decisions?|your call|next for you|for you|needs? you|action needed|what (to do now|you need to do)|what i need from you|(your |my )?questions?( for you)?)$/],
  ['open', /^(still (open|missing|to do)|open( points| questions)?|not (yet )?(tested|checked|verified|done|covered|confirmed)|unverified|block(ed|ers?)|risks?|main risk|warning|careful|caution|important|(most )?urgent|corrections?|problems?|limits|limitations|(also )?watch( out)?|easy to miss|failed|failures?|errors?|one weak spot)$/],
  ['done', /^(results?|outcome|done|fixed|what i (tested|checked|verified|fixed|did)|tested|checked|checks|verified|what changed|what's done|what works)$/],
  ['answer', /^((my |the )?(recommendation|suggestion|advice)|recommended|i would|i'd|what i('d| would) (do|suggest)( next)?|(short )?answer|in short|summary|conclusion|bottom line|verdict)$/],
]

export function kindOf(label: string): Note | null {
  // "Still open, in this order" and "Decide (today)" count by their first part.
  const l = label.toLowerCase().replace(/’/g, "'").split(/[:,(]/)[0].trim().replace(/[.!?]+$/, '')
  return LABELS.find(([, re]) => re.test(l))?.[0] ?? null
}

const textOf = (n: any): string => (n.value ?? '') + (n.children ?? []).map(textOf).join('')

/** The label a paragraph starts with ("**Decide:** ..." or "Decide: ..."), and whether it is all there is. */
function labelOf(p: any): { label: string; alone: boolean } | null {
  const [first, second] = p.children ?? []
  if (first?.type === 'strong') {
    const label = textOf(first)
    // A whole bold sentence can carry the label: "**Decide: the fix is ready.**"
    const inside = /^([A-Z][\w' ]{2,28}):\s+\S/.exec(label)
    if (inside) return { label: inside[1], alone: false }
    const alone = p.children.length === 1 || (p.children.length === 2 && /^\s*:?\s*$/.test(textOf(second)))
    return alone || /:\s*$/.test(label) || /^\s*:/.test(textOf(second ?? {})) ? { label, alone } : null
  }
  const plain = first?.type === 'text' ? /^([A-Z][\w' ]{2,28}):(\s|$)/.exec(first.value) : null
  return plain ? { label: plain[1], alone: textOf(p).trim() === `${plain[1]}:` } : null
}

const mark = (n: any, cls: string) => (n.data = { ...n.data, hProperties: { ...n.data?.hProperties, className: cls } })
const box = (kind: Note, children: any[]) => ({ type: 'note', data: { hName: 'div', hProperties: { className: `note ${kind}` } }, children })

/** remark plugin. `lead`: the text opens with the answer. `question`: colour a closing question. */
export function colorNotes({ lead, question }: { lead: boolean; question: boolean }) {
  return () => (tree: any) => {
    const nodes: any[] = tree.children
    const out: any[] = []
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]
      const found = n.type === 'heading' ? { label: textOf(n), alone: true } : n.type === 'paragraph' ? labelOf(n) : null
      const kind = found && kindOf(found.label)
      if (kind) {
        // A label on its own line heads what follows it.
        const body = found!.alone && nodes[i + 1] && !['heading', 'thematicBreak'].includes(nodes[i + 1].type) ? [nodes[++i]] : []
        out.push(box(kind, [n, ...body]))
      } else if (lead && i === 0 && n.type === 'paragraph' && nodes.length > 2) out.push(box('answer', [n]))
      else if (question && i === nodes.length - 1 && i > 0 && n.type === 'paragraph' && /\?\s*$/.test(textOf(n))) out.push(box('decide', [n]))
      else {
        // In a list only the label is coloured, a box per bullet would be too much.
        if (n.type === 'list')
          for (const item of n.children) {
            const p = item.children?.[0]
            const l = p?.type === 'paragraph' ? labelOf(p) : null
            const k = l && p.children[0].type === 'strong' && kindOf(l.label)
            if (k) mark(p.children[0], `note-label ${k}`)
          }
        out.push(n)
      }
    }
    tree.children = out
  }
}
