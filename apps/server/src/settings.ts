import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')

export type Tracker = 'linear' | 'jira' | 'github' | 'gitlab'
export type Host = 'gitlab' | 'github'

/**
 * Ticket ids valet accepts. Which tracker and repo a ticket belongs to is not configured:
 * the ship-ticket workflow works it out from the id, the reachable connectors and the ticket.
 */
export const TICKET_RE =
  /^[A-Za-z][A-Za-z0-9]{1,9}-\d+$|^#?\d+$|^[\w.-]+\/[\w.-]+(?:\/[\w.-]+)*#\d+$|^https:\/\/[\w.-]+\/[\w./-]+?\/(?:-\/)?(?:issues|work_items)\/\d+$/

export const TICKET_HINT = 'IN-123, PROJ-45, #12, owner/repo#12 or an issue URL'

export const DEFAULT_HOST_URL: Record<Host, string> = { gitlab: 'https://gitlab.com', github: 'https://github.com' }
