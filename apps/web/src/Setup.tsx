import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { api, type AccessData, type AccessStatus, type SetupData, type ToolStatus } from './api.ts'

type Tab = 'tools' | 'access'

export function SetupView({ data, onChange }: { data: SetupData; onChange: () => Promise<unknown> }) {
  const missingNeeded = data.tools.filter((t) => t.needed && !t.installed).length
  const [tab, setTab] = useState<Tab>(missingNeeded ? 'tools' : 'access')

  return (
    <div className="setup">
      <h2>Setup</h2>
      <p className="muted">
        Nothing to configure per project: Claude works out the tracker, repo and git host from each ticket. This page only makes sure the tools are
        installed and Claude can reach your platforms.
      </p>
      <div className="tabs">
        <button type="button" className={tab === 'tools' ? 'on' : ''} onClick={() => setTab('tools')}>
          Tools {missingNeeded ? <span className="count bad">{missingNeeded} missing</span> : <span className="count ok">✓</span>}
        </button>
        <button type="button" className={tab === 'access' ? 'on' : ''} onClick={() => setTab('access')}>
          Access
        </button>
      </div>
      {tab === 'tools' ? <ToolsTab data={data} onChange={onChange} /> : <AccessTab />}
    </div>
  )
}

// --- Tools ------------------------------------------------------------------

function ToolsTab({ data, onChange }: { data: SetupData; onChange: () => Promise<unknown> }) {
  const [checking, setChecking] = useState(false)
  return (
    <div className="section">
      <div className="row between">
        <span className="muted">
          Package manager: <code>{data.packageManager}</code>. Git and Claude Code are required; the GitLab and GitHub CLIs are recommended for the
          hosts you use.
        </span>
        <button
          className="ghost"
          disabled={checking}
          onClick={async () => {
            setChecking(true)
            await onChange()
            setChecking(false)
          }}
        >
          {checking ? 'Checking...' : 'Check again'}
        </button>
      </div>
      <div className="tools">
        {data.tools.map((t) => (
          <ToolRow key={t.id} tool={t} onInstalled={onChange} />
        ))}
      </div>
      <p className="muted small">
        Installs that need your sudo password can't run from the browser. Run them in a terminal, or restart valet with{' '}
        <code>pnpm start</code>, which offers to install everything missing and can ask for your password.
      </p>
    </div>
  )
}

function ToolRow({ tool, onInstalled }: { tool: ToolStatus; onInstalled: () => Promise<unknown> }) {
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ ok: boolean; output: string; terminalCommand?: string } | null>(null)

  async function install() {
    setBusy(true)
    setResult(null)
    try {
      const r = await api<{ ok: boolean; output: string; terminalCommand?: string }>(`/api/tools/${tool.id}/install`, { method: 'POST' })
      setResult(r)
      if (r.ok) await onInstalled()
    } catch (err) {
      setResult({ ok: false, output: (err as Error).message })
    } finally {
      setBusy(false)
    }
  }

  const state = tool.installed ? 'ok' : tool.needed ? 'bad' : 'off'
  return (
    <div className={`tool ${state}`}>
      <span className="mark">{tool.installed ? '✓' : tool.needed ? '✗' : '–'}</span>
      <div className="grow">
        <div className="title">
          {tool.name} {!tool.installed && !tool.needed && <span className="tag">recommended</span>}
        </div>
        <div className="meta">{tool.installed ? tool.version : tool.why}</div>
        {result && (
          <div className={`result ${result.ok ? 'ok' : 'bad'}`}>
            {result.terminalCommand ? (
              <>
                Needs your password. Run this in a terminal, then press Check again:
                <CopyCode text={result.terminalCommand} />
              </>
            ) : (
              <pre>{result.ok ? 'Installed.' : result.output}</pre>
            )}
          </div>
        )}
      </div>
      {!tool.installed &&
        (tool.installCommand ? (
          <button className="ghost" disabled={busy} onClick={install} title={tool.installCommand}>
            {busy ? 'Installing...' : tool.needsSudo ? 'Install (sudo)' : 'Install'}
          </button>
        ) : (
          <span className="meta">Install manually</span>
        ))}
    </div>
  )
}

function CopyCode({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="copy">
      <code>{text}</code>
      <button
        className="ghost"
        onClick={() => {
          navigator.clipboard?.writeText(text)
          setCopied(true)
        }}
      >
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  )
}

// --- Access -----------------------------------------------------------------
// Read-only: shows which platforms Claude can reach. You only need the ones you use.

const HOSTS = {
  gitlab: { name: 'GitLab', cli: 'glab', url: 'https://gitlab.com', tokenPath: '/-/user_settings/personal_access_tokens', scopes: 'api, write_repository' },
  github: { name: 'GitHub', cli: 'gh', url: 'https://github.com', tokenPath: '/settings/tokens', scopes: 'repo, read:org, workflow' },
} as const

function AccessTab() {
  const [access, setAccess] = useState<AccessData | null>(null)
  const [checking, setChecking] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function check(fresh = false) {
    setChecking(true)
    setError(null)
    try {
      setAccess(await api<AccessData>(`/api/access${fresh ? '?fresh=1' : ''}`))
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setChecking(false)
    }
  }
  useEffect(() => {
    check()
  }, [])

  const connectorHelp = (name: string) => (
    <div className="help">
      {name} is reached through a Claude connector. Connect it at claude.ai, Settings, Connectors (or run <code>claude</code> and type{' '}
      <code>/mcp</code> to sign in), then press Check again.
    </div>
  )

  return (
    <div className="section">
      <div className="row between">
        <span className="muted">You only need the platforms you use. Issues on GitLab and GitHub use the same login as the code.</span>
        <button className="ghost" disabled={checking} onClick={() => check(true)}>
          {checking ? 'Checking...' : 'Check again'}
        </button>
      </div>
      {error && <div className="error">{error}</div>}
      <div className="profile">
        <div className="title">Git hosts</div>
        <div className="access-grid">
          {(['gitlab', 'github'] as const).map((h) => (
            <AccessRow key={h} label={`${HOSTS[h].name} (code, merge requests, issues)`} status={access?.[h]} checking={checking}>
              {access &&
                !access[h].ok &&
                (/not installed/.test(access[h].detail) ? (
                  <div className="help">Install the {HOSTS[h].cli} CLI under Tools first, then log in here.</div>
                ) : (
                  <TokenLogin host={h} onLoggedIn={() => check()} />
                ))}
            </AccessRow>
          ))}
        </div>
      </div>
      <div className="profile">
        <div className="title">Ticket trackers</div>
        <div className="access-grid">
          <AccessRow label="Linear" status={access?.linear} checking={checking}>
            {access && !access.linear.ok && connectorHelp('Linear')}
          </AccessRow>
          <AccessRow label="Jira" status={access?.jira} checking={checking}>
            {access && !access.jira.ok && (
              <>
                {connectorHelp('Jira')}
                <div className="help">An authenticated jira CLI also works.</div>
              </>
            )}
          </AccessRow>
        </div>
      </div>
      <p className="muted small">
        Self-hosted GitLab or GitHub Enterprise: log in once in a terminal with <code>glab auth login --hostname your.host</code> or{' '}
        <code>gh auth login --hostname your.host</code>. Claude picks the right host from each repo's remote.
      </p>
    </div>
  )
}

function AccessRow({ label, status, checking, children }: { label: string; status?: AccessStatus; checking: boolean; children?: ReactNode }) {
  return (
    <div className="access-row">
      <span className={`mark ${status ? (status.ok ? 'ok' : 'bad') : ''}`}>{!status || checking ? '…' : status.ok ? '✓' : '✗'}</span>
      <div className="grow">
        <div>{label}</div>
        <div className="meta">{status ? status.detail : 'Checking...'}</div>
        {children}
      </div>
    </div>
  )
}

function TokenLogin({ host, onLoggedIn }: { host: keyof typeof HOSTS; onLoggedIn: () => void }) {
  const [token, setToken] = useState('')
  const [msg, setMsg] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const h = HOSTS[host]

  async function login(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    setMsg(null)
    try {
      const r = await api<AccessStatus>(`/api/access/${host}/login`, { method: 'POST', body: JSON.stringify({ token }) })
      setToken('')
      if (r.ok) onLoggedIn()
      else setMsg(r.detail)
    } catch (err) {
      setMsg((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="token" onSubmit={login}>
      <div className="help">
        Log {h.cli} in with a personal access token (scopes: {h.scopes}).{' '}
        <a href={h.url + h.tokenPath} target="_blank" rel="noreferrer">
          Create one
        </a>
        . It goes straight to {h.cli}'s own login store; valet doesn't keep it. Or run <code>{h.cli} auth login</code> in a terminal.
      </div>
      <div className="row">
        <input type="password" autoComplete="off" placeholder="Paste token" value={token} onChange={(e) => setToken(e.target.value)} />
        <button className="ghost" disabled={busy || !token.trim()}>
          {busy ? 'Logging in...' : 'Log in'}
        </button>
      </div>
      {msg && <div className="error small">{msg}</div>}
    </form>
  )
}
