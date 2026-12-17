import { randomUUID } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { classify, type PlanItem } from './classify.ts'
import { prepare, type RunInput } from './prompts.ts'
import { startRun } from './runs.ts'
import { REPO_ROOT } from './settings.ts'

export type PlanStatus = 'pending' | 'started' | 'cancelled'

export interface ChatMessage {
  id: string
  at: string
  role: 'user' | 'plan'
  text?: string
  items?: PlanItem[]
  notes?: string[]
  status?: PlanStatus
  runIds?: string[]
}

const CHAT_FILE = path.join(REPO_ROOT, 'data/chat.json')
let messages: ChatMessage[] = []
try {
  messages = JSON.parse(readFileSync(CHAT_FILE, 'utf8'))
} catch {
  /* new chat */
}
const save = () => writeFileSync(CHAT_FILE, JSON.stringify(messages, null, 2))

export const listChat = () => messages

/** Read a message into a plan; nothing runs until the plan is started. */
export function postMessage(text: string): ChatMessage[] {
  if (!text.trim()) throw new Error('Write a message.')
  const at = new Date().toISOString()
  const user: ChatMessage = { id: randomUUID(), at, role: 'user', text: text.trim() }
  const { items, notes } = classify(text)
  const plan: ChatMessage = { id: randomUUID(), at, role: 'plan', items, notes, status: 'pending', runIds: [] }
  messages.push(user, plan)
  save()
  return [user, plan]
}

export class PlanError extends Error {
  constructor(public errors: Record<number, string>) {
    super('Some items need fixing before they can start.')
  }
}

/** Start every item of a plan (as edited by the user). All-or-nothing: one invalid item starts none. */
export function startPlan(id: string, items: PlanItem[]): ChatMessage {
  const plan = messages.find((m) => m.id === id && m.role === 'plan')
  if (!plan) throw new Error('Plan not found.')
  if (plan.status !== 'pending') throw new Error(`This plan was already ${plan.status}.`)
  if (!items.length) throw new Error('The plan has no items.')

  const errors: Record<number, string> = {}
  items.forEach((item, i) => {
    try {
      prepare(item as RunInput)
    } catch (err) {
      errors[i] = (err as Error).message
    }
  })
  if (Object.keys(errors).length) throw new PlanError(errors)

  plan.items = items
  plan.runIds = items.map((item) => startRun(item as RunInput).id)
  plan.status = 'started'
  save()
  return plan
}

export function cancelPlan(id: string): ChatMessage {
  const plan = messages.find((m) => m.id === id && m.role === 'plan')
  if (!plan) throw new Error('Plan not found.')
  if (plan.status === 'pending') plan.status = 'cancelled'
  save()
  return plan
}

export function clearChat() {
  messages = []
  save()
}
