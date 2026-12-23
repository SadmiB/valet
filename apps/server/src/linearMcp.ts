// Valet's own connection to Linear's MCP server: sign in once in the browser, then valet calls
// the tools directly. No model sits in between, so ticket data arrives exactly as Linear sent it.
//
// Sign-in is OAuth with PKCE, asking for read access only. The tokens live in the system keyring
// (secret-tool), never in valet's files.
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { auth, UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js'

const run = promisify(execFile)
// VALET_LINEAR_MCP and VALET_LINEAR_KEYRING point tests at a stand-in server and a separate entry.
const SERVER = process.env.VALET_LINEAR_MCP ?? 'https://mcp.linear.app/mcp'
const KEYRING = ['service', 'valet', 'account', process.env.VALET_LINEAR_KEYRING ?? 'linear-mcp']
const REDIRECT = `http://127.0.0.1:${process.env.VALET_PORT ?? 4317}/api/todo/callback`

// --- Saved sign-in ----------------------------------------------------------------

interface Saved {
  redirect: string
  client?: OAuthClientInformationMixed
  tokens?: OAuthTokens
}

let saved: Saved | undefined

async function load(): Promise<Saved> {
  if (saved) return saved
  try {
    const { stdout } = await run('secret-tool', ['lookup', ...KEYRING], { timeout: 10_000 })
    const s = JSON.parse(stdout) as Saved
    // Linear only redirects to the address valet registered with: another port signs in again.
    if (s.redirect === REDIRECT) saved = s
  } catch {
    /* nothing saved yet */
  }
  return (saved ??= { redirect: REDIRECT })
}

async function store(change: Partial<Saved>): Promise<void> {
  saved = { ...(await load()), ...change }
  await new Promise<void>((resolve, reject) => {
    const child = spawn('secret-tool', ['store', '--label=valet: Linear sign-in', ...KEYRING], { stdio: ['pipe', 'ignore', 'pipe'] })
    let err = ''
    child.stderr.on('data', (d) => (err += d))
    child.on('error', (e) => reject(new Error(`Could not reach the system keyring (${e.message}).`)))
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`The system keyring refused: ${err.trim() || `exit ${code}`}.`))))
    child.stdin.end(JSON.stringify(saved))
  })
}

export async function isConnected(): Promise<boolean> {
  return !!(await load()).tokens
}

export async function disconnect(): Promise<void> {
  await closeClient()
  await run('secret-tool', ['clear', ...KEYRING], { timeout: 10_000 }).catch(() => {})
  saved = { redirect: REDIRECT }
}

// --- Sign-in ----------------------------------------------------------------------

interface Login {
  state: string
  verifier: string
  url?: string
}

/** The sign-in in progress; a new click on Connect replaces it. */
let login: Login | null = null

function provider(current: Login | null): OAuthClientProvider {
  return {
    redirectUrl: REDIRECT,
    clientMetadata: {
      client_name: 'valet',
      redirect_uris: [REDIRECT],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: 'read',
    },
    state: () => current?.state ?? '',
    clientInformation: async () => (await load()).client,
    saveClientInformation: (client) => store({ client }),
    tokens: async () => (await load()).tokens,
    saveTokens: (tokens) => store({ tokens }),
    // Without a sign-in in progress (an expired session), nothing opens: the call just fails.
    redirectToAuthorization: (url) => {
      url.searchParams.set('scope', 'read')
      if (current) current.url = url.href
    },
    saveCodeVerifier: (v) => {
      if (current) current.verifier = v
    },
    codeVerifier: () => current?.verifier ?? '',
    invalidateCredentials: async (what) => {
      if (what === 'all' || what === 'client') await store({ client: undefined, tokens: undefined })
      else if (what === 'tokens') await store({ tokens: undefined })
    },
  }
}

/** Starts a sign-in and returns the Linear page to open. */
export async function startLogin(): Promise<string> {
  await disconnect()
  const current: Login = { state: randomUUID(), verifier: '' }
  login = current
  await auth(provider(current), { serverUrl: SERVER })
  if (!current.url) throw new Error('Linear did not offer a sign-in page.')
  return current.url
}

/** Finishes the sign-in Linear redirected back from. */
export async function finishLogin(params: { code?: string; state?: string; error?: string }): Promise<void> {
  const current = login
  // The state proves this answer belongs to the sign-in started here, not one from another site.
  if (!current || !params.state || params.state !== current.state) throw new Error('This sign-in is not the one valet started. Click Connect again.')
  login = null
  if (params.error || !params.code) throw new Error(params.error === 'access_denied' ? 'You declined the access in Linear.' : `Linear answered: ${params.error ?? 'no code'}`)
  await auth(provider(current), { serverUrl: SERVER, authorizationCode: params.code })
}

// --- Calls ------------------------------------------------------------------------

let client: Promise<Client> | null = null

async function closeClient() {
  const c = client
  client = null
  await c?.then((x) => x.close()).catch(() => {})
}

function connect(): Promise<Client> {
  if (client) return client
  const next = (async () => {
    const c = new Client({ name: 'valet', version: '1.0.0' })
    await c.connect(new StreamableHTTPClientTransport(new URL(SERVER), { authProvider: provider(null) }))
    return c
  })()
  client = next
  next.catch(() => client === next && (client = null))
  return next
}

/** Calls a Linear tool and returns its JSON answer. */
export async function call<T>(name: string, args: Record<string, unknown>): Promise<T> {
  // One retry on a fresh connection: the server may have dropped the old session.
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await (await connect()).callTool({ name, arguments: args }, undefined, { timeout: 45_000 })
      const text = ((res.content ?? []) as { type: string; text?: string }[]).map((c) => (c.type === 'text' ? (c.text ?? '') : '')).join('')
      if (res.isError) throw new ToolError(`Linear (${name}): ${text.slice(0, 300) || 'error'}`)
      // Linear puts the JSON here; its text is a plain outline meant for a model to read.
      if (res.structuredContent) return res.structuredContent as T
      try {
        return JSON.parse(text) as T
      } catch {
        throw new ToolError(`Linear (${name}) answered something valet does not understand: ${text.slice(0, 120)}`)
      }
    } catch (err) {
      if (err instanceof ToolError) throw err
      await closeClient()
      if (err instanceof UnauthorizedError) {
        await store({ tokens: undefined })
        throw new Error('Your Linear sign-in has expired. Connect again.')
      }
      if (attempt) throw new Error(`Could not reach Linear: ${(err as Error).message}`)
    }
  }
}

class ToolError extends Error {}
