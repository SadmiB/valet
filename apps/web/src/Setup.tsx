import { useEffect, useState, type FormEvent } from 'react'
import { api, pairLabel, type AccessStatus, type Profile, type SetupData, type ToolStatus } from './api.ts'

type Tab = 'tools' | 'platforms'

export function SetupView({ data, onChange }: { data: SetupData; onChange: () => Promise<unknown> }) {
  const missingNeeded = data.tools.filter((t) => t.needed && !t.installed).length
  const [tab, setTab] = useState<Tab>(missingNeeded ? 'tools' : 'platforms')

  return (
    <div className="setup">
      <h2>Setup</h2>
      <p className="muted">Install the tools valet uses, then add the ticketing + git platform pairs you work with.</p>
      <div className="tabs">
        <button type="button" className={tab === 'tools' ? 'on' : ''} onClick={() => setTab('tools')}>
          1. Tools {missingNeeded ? <span className="count bad">{missingNeeded} missing</span> : <span className="count ok">✓</span>}
        </button>
        <button type="button" className={tab === 'platforms' ? 'on' : ''} onClick={() => setTab('platforms')}>
          2. Platforms{' '}
          {data.settings.profiles.length ? <span className="count ok">{data.settings.profiles.length}</span> : <span className="count bad">none</span>}
        </button>
      </div>
      {tab === 'tools' ? <ToolsTab data={data} onChange={onChange} /> : <PlatformsTab data={data} onChange={onChange} />}
    </div>
  )
}

// --- Tools ------------------------------------------------------------------

function ToolsTab({ data, onChange }: { data: SetupData; onChange: () => Promise<unknown> }) {
  const [checking, setChecking] = useState(false)
  const noPairs = data.settings.profiles.length === 0
  return (
    <div className="section">
      <div className="row between">
        <span className="muted">
          Package manager: <code>{data.packageManager}</code>.{' '}
          {noPairs ? 'Git and Claude Code are always needed; add a platform pair to see which CLIs it needs.' : 'Needed is based on your platform pairs.'}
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
          <ToolRow key={t.id} tool={t} needed={t.needed} onInstalled={onChange} />
        ))}
      </div>
      <p className="muted small">
        Installs that need your sudo password can't run from the browser. Run them in a terminal, or restart valet with{' '}
        <code>pnpm start</code>, which offers to install everything missing and can ask for your password.
      </p>
    </div>
  )
}

function ToolRow({ tool, needed, onInstalled }: { tool: ToolStatus; needed: boolean; onInstalled: () => Promise<unknown> }) {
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

  const state = tool.installed ? 'ok' : needed ? 'bad' : 'off'
  return (
    <div className={`tool ${state}`}>
      <span className="mark">{tool.installed ? '✓' : needed ? '✗' : '–'}</span>
      <div className="grow">
        <div className="title">
          {tool.name} {!tool.installed && !needed && <span className="tag">not needed yet</span>}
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

// --- Platforms --------------------------------------------------------------

function PlatformsTab({ data, onChange }: { data: SetupData; onChange: () => Promise<unknown> }) {
  const [editing, setEditing] = useState<Profile | 'new' | null>(data.settings.profiles.length ? null : 'new')
  const { profiles, defaultProfile } = data.settings

  return (
    <div className="section">
      {profiles.map((p) =>
        editing !== 'new' && editing?.id === p.id ? (
          <ProfileForm key={p.id} data={data} initial={p} onDone={async (saved) => (saved && (await onChange()), setEditing(null))} />
        ) : (
          <ProfileCard key={p.id} data={data} profile={p} isDefault={p.id === defaultProfile} onEdit={() => setEditing(p)} onChange={onChange} />
        ),
      )}
      {editing === 'new' ? (
        <ProfileForm data={data} onDone={async (saved) => (saved && (await onChange()), setEditing(null))} canCancel={profiles.length > 0} />
      ) : (
        <button className="new add" onClick={() => setEditing('new')}>
          + Add a platform pair
        </button>
      )}
    </div>
  )
}

function ProfileCard({
  data,
  profile: p,
  isDefault,
  onEdit,
  onChange,
}: {
  data: SetupData
  profile: Profile
  isDefault: boolean
  onEdit: () => void
  onChange: () => Promise<unknown>
}) {
  const [access, setAccess] = useState<{ host: AccessStatus; tracker: AccessStatus } | null>(null)
  const [checking, setChecking] = useState(false)

  async function check(fresh = false) {
    setChecking(true)
    try {
      setAccess(await api(`/api/profiles/${p.id}/access${fresh ? '?fresh=1' : ''}`))
    } catch (err) {
      const fail = { ok: false, detail: (err as Error).message }
      setAccess({ host: fail, tracker: fail })
    } finally {
      setChecking(false)
    }
  }
  useEffect(() => {
    check()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.id, p.hostUrl, p.tracker, p.host])

  const sameCli = p.tracker === p.host
  return (
    <div className={`profile ${isDefault ? 'default' : ''}`}>
      <div className="row between">
        <div>
          <div className="title">
            {p.name} {isDefault && <span className="tag accent">default</span>}
          </div>
          <div className="meta">
            {pairLabel(data, p)} · {p.hostUrl}
            {p.trackerUrl && <> · {p.trackerUrl}</>}
            {p.repoRoot && <> · default repo {p.repoRoot}</>}
          </div>
        </div>
        <div className="row">
          {!isDefault && (
            <button className="ghost" onClick={() => api(`/api/profiles/${p.id}/default`, { method: 'PUT' }).then(onChange)}>
              Make default
            </button>
          )}
          <button className="ghost" onClick={onEdit}>
            Edit
          </button>
          <button
            className="ghost danger"
            onClick={() => confirm(`Delete the pair "${p.name}"? Logins stay in the CLIs.`) && api(`/api/profiles/${p.id}`, { method: 'DELETE' }).then(onChange)}
          >
            Delete
          </button>
        </div>
      </div>

      <div className="access-grid">
        <AccessRow
          label={sameCli ? `${pairLabel(data, p).split(' + ')[1]} (code and issues)` : `Git host: ${p.host === 'gitlab' ? 'GitLab' : 'GitHub'}`}
          status={access?.host}
          checking={checking}
        >
          {access && !access.host.ok &&
            (/not installed/.test(access.host.detail) ? (
              <div className="help">Install the {p.host === 'gitlab' ? 'glab' : 'gh'} CLI under Tools first, then log in here.</div>
            ) : (
              <TokenLogin profile={p} onLoggedIn={() => check()} />
            ))}
        </AccessRow>
        {!sameCli && (
          <AccessRow label={`Tickets: ${p.tracker === 'linear' ? 'Linear' : 'Jira'}`} status={access?.tracker} checking={checking}>
            {access && !access.tracker.ok && (
              <div className="help">
                {p.tracker === 'linear' ? 'Linear' : 'Jira'} is reached through a Claude connector. Connect it at claude.ai, Settings, Connectors (or run{' '}
                <code>claude</code> and type <code>/mcp</code> to sign in), then press Check again.
                {p.tracker === 'jira' && ' An authenticated jira CLI also works.'}
              </div>
            )}
          </AccessRow>
        )}
      </div>
      <button className="link" disabled={checking} onClick={() => check(true)}>
        {checking ? 'Checking access...' : 'Check again'}
      </button>
    </div>
  )
}

function AccessRow({ label, status, checking, children }: { label: string; status?: AccessStatus; checking: boolean; children?: React.ReactNode }) {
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

function TokenLogin({ profile: p, onLoggedIn }: { profile: Profile; onLoggedIn: () => void }) {
  const [token, setToken] = useState('')
  const [msg, setMsg] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const tokenUrl = p.host === 'gitlab' ? `${p.hostUrl}/-/user_settings/personal_access_tokens` : `${p.hostUrl}/settings/tokens`
  const scopes = p.host === 'gitlab' ? 'api, write_repository' : 'repo, read:org, workflow'
  const cli = p.host === 'gitlab' ? 'glab' : 'gh'

  async function login(e: FormEvent) {
    e.preventDefault()
    setBusy(true)
    setMsg(null)
    try {
      const r = await api<AccessStatus>(`/api/profiles/${p.id}/login`, { method: 'POST', body: JSON.stringify({ token }) })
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
        Log {cli} in with a personal access token (scopes: {scopes}).{' '}
        <a href={tokenUrl} target="_blank" rel="noreferrer">
          Create one
        </a>
        . It goes straight to {cli}'s own login store; valet doesn't keep it. Or run <code>{cli} auth login</code> in a terminal.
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

function ProfileForm({
  data,
  initial,
  onDone,
  canCancel = true,
}: {
  data: SetupData
  initial?: Profile
  onDone: (saved: boolean) => void
  canCancel?: boolean
}) {
  const [f, setF] = useState({
    name: initial?.name ?? '',
    pair: initial ? `${initial.tracker}+${initial.host}` : data.pairs[0].id,
    hostUrl: initial?.hostUrl ?? data.defaultHostUrl[data.pairs[0].host],
    trackerUrl: initial?.trackerUrl ?? '',
    repoRoot: initial?.repoRoot ?? '',
  })
  const [error, setError] = useState<string | null>(null)
  const pair = data.pairs.find((p) => p.id === f.pair)!

  function pickPair(id: string) {
    const next = data.pairs.find((p) => p.id === id)!
    setF((s) => ({
      ...s,
      pair: id,
      // Swap the host URL along with the host, unless it was customized.
      hostUrl: Object.values(data.defaultHostUrl).includes(s.hostUrl) ? data.defaultHostUrl[next.host] : s.hostUrl,
      name: !s.name || data.pairs.some((p) => p.label === s.name) ? next.label : s.name,
    }))
  }

  async function save(e: FormEvent) {
    e.preventDefault()
    setError(null)
    const body = { name: f.name || pair.label, tracker: pair.tracker, host: pair.host, hostUrl: f.hostUrl, trackerUrl: f.trackerUrl, repoRoot: f.repoRoot }
    try {
      await api(initial ? `/api/profiles/${initial.id}` : '/api/profiles', { method: initial ? 'PUT' : 'POST', body: JSON.stringify(body) })
      onDone(true)
    } catch (err) {
      setError((err as Error).message)
    }
  }

  return (
    <form className="profile editing" onSubmit={save}>
      <div className="title">{initial ? `Edit ${initial.name}` : 'New platform pair'}</div>
      <div className="pairs">
        {data.pairs.map((p) => (
          <label key={p.id} className={`pair ${p.id === f.pair ? 'on' : ''}`}>
            <input type="radio" name="pair" checked={p.id === f.pair} onChange={() => pickPair(p.id)} />
            <div>
              <div className="title">{p.label}</div>
              <div className="meta">Tickets like {data.ticketHint[p.tracker]}</div>
            </div>
          </label>
        ))}
      </div>
      <div className="grid2">
        <label>
          Name
          <input placeholder={pair.label} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
        </label>
        <label>
          {pair.host === 'gitlab' ? 'GitLab' : 'GitHub'} URL <small>change for self-hosted</small>
          <input required value={f.hostUrl} onChange={(e) => setF({ ...f, hostUrl: e.target.value })} />
        </label>
        {pair.tracker === 'jira' && (
          <label>
            Jira site URL
            <input required placeholder="https://yourcompany.atlassian.net" value={f.trackerUrl} onChange={(e) => setF({ ...f, trackerUrl: e.target.value })} />
          </label>
        )}
        <label>
          Default repo <small>optional, used when Repo is left empty</small>
          <input placeholder="/home/you/Workspace/project-repo" value={f.repoRoot} onChange={(e) => setF({ ...f, repoRoot: e.target.value })} />
        </label>
      </div>
      {error && <div className="error">{error}</div>}
      <div className="row">
        <button className="go">{initial ? 'Save' : 'Add pair'}</button>
        {canCancel && (
          <button type="button" className="ghost" onClick={() => onDone(false)}>
            Cancel
          </button>
        )}
      </div>
    </form>
  )
}
