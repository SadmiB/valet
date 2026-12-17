# valet

Hand over a ticket, get back a finished MR. Personal tooling for shipping and reviewing code with Claude.

## Layout

| Path | What |
|---|---|
| `.claude/workflows/ship-ticket.js` | Linear ticket -> design, implement, review, test, fix loop, verify -> draft MR. Never merges. |
| `.claude/workflows/review-mr.js` | Multi-profile GitLab MR review (developer, typescript, terraform, aws, cloud, devops, security, tester, critical) with skeptic verification; optional GitLab draft notes. |
| `hooks/ship-ticket-session-title.py` | UserPromptSubmit hook that names the session after the ticket when a prompt launches ship-ticket. |
| `apps/server` | Local API (Hono): starts `claude -p` runs, streams their events, keeps history in `data/runs/`. |
| `apps/web` | Browser UI (React + Vite): start a review, ship or quick task; watch it live. |

## App

```sh
pnpm install
pnpm start        # builds the UI, serves everything on http://127.0.0.1:4317
pnpm dev          # dev mode: UI on http://127.0.0.1:5173 with hot reload, API on 4317
```

- **Platforms**: the ticketing system and git host come as a pair: Linear + GitLab (default), Linear + GitHub, GitHub Issues + GitHub, GitLab Issues + GitLab, Jira + GitLab, Jira + GitHub. Set the default under ⚙ Platforms (saved in `data/settings.json`); the Ship form can switch per run. Review MR is GitLab only for now.
- Three run types: **Review MR** (review-mr workflow), **Ship ticket** (ship-ticket workflow, dry run by default), **Quick task** (free prompt in a repo; told not to push or post).
- Each run is a headless Claude Code session (`claude -p --output-format stream-json`). The page shows the `claude --resume <id>` command to continue it in a terminal.
- Permission mode defaults to `auto` (same rules as your interactive sessions); anything that would prompt is denied. Override with `VALET_PERMISSION_MODE`. Port: `VALET_PORT`.
- Security: binds to 127.0.0.1 only and rejects non-local Host and Origin headers, because it runs Claude with your access. Do not expose it.
- Workflow runs end one turn early ("still running") and resume when the workflow finishes; the last result is the real one.

## Workflows

Inside this repo the workflows show up as `/ship-ticket` and `/review-mr`.
From anywhere else, launch by absolute path:

```js
Workflow({ scriptPath: "~/Workspace/valet/.claude/workflows/ship-ticket.js",
           args: { ticket: "IN-1234", repo: "/abs/path/to/target-repo" } })

Workflow({ scriptPath: "~/Workspace/valet/.claude/workflows/review-mr.js",
           args: { mr: "peter-park/<repo>!<iid>", profiles: "all", post: false } })
```

(Use the expanded absolute path; `~` is shown here for brevity.)

ship-ticket platform args: `tracker` (linear|jira|github|gitlab) and `host` (gitlab|github), default linear + gitlab. GitHub/GitLab issues must use the same host. Ticket formats: `IN-123` / `PROJ-123` for Linear and Jira, `#42`, `owner/repo#42` or the issue URL for GitHub/GitLab issues.

```js
Workflow({ scriptPath: ".../ship-ticket.js", args: { ticket: "#42", tracker: "github", host: "github", repo: "/abs/repo" } })
```

### Gotchas

- ship-ticket: run `git remote set-head origin -a` in the target repo first if its default branch changed (stale `origin/HEAD`).
- Workflow scripts must not use `new Date()` / `Date.now()` (breaks resume).
- `dryRun: true` on ship-ticket stops after Verify without touching Linear or GitLab.
- review-mr uses `glab`, not the GitLab MCP. Drafts only, never bulk-published.

### Hook install

Registered in `~/.claude/settings.json` under `UserPromptSubmit`:

```json
{ "type": "command", "command": "python3 ~/Workspace/valet/hooks/ship-ticket-session-title.py" }
```
