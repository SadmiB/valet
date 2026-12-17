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
pnpm start        # checks tools (offers to install missing ones), builds the UI, serves http://127.0.0.1:4317
pnpm run setup    # just the tool check and install
pnpm dev          # dev mode: UI on http://127.0.0.1:5173 with hot reload, API on 4317
```

- **Setup** (opens automatically on first launch, or when a needed tool is missing):
  - **Tools**: git and Claude Code (required), glab, gh, jq (recommended), with what each is for and an Install button. Installs that need a sudo password show the command to run in a terminal; `pnpm start` runs them interactively instead.
  - **Access**: a read-only check of what Claude can reach: the GitLab and GitHub logins (with a token login that hands the token straight to the CLI; valet never stores it) and the Linear and Jira Claude connectors (via `claude mcp list`). There is nothing to configure: no platform pairs, no default repo.
  - Review MR is GitLab only for now.
- **No repo or platform needed up front.** Give a ticket and Claude works out the rest: the tracker from the id (key-style ids try Linear, then Jira; `#12`, `owner/repo#12` and issue URLs are GitHub/GitLab issues), the repo from the ticket (a local clone under `~/Workspace`, set with `VALET_WORKSPACE`, else it clones it), and the git host from the repo's remote. The Design step logs which repo it picked and why, and stops instead of guessing when it is unsure. A repo is still an optional override: a path or a known repo name in the message ("ship IN-12 in valet"), or the repo field on a plan item.
- **Inbox** (home screen): every Claude session on this machine (background and terminal sessions, from `claude agents --json`) plus every valet run, in one list sorted by who needs you: waiting on you, failed, finished, terminal waiting, then working. Each card shows what the session last reported, the MR links it produced and the command that opens it. "Done with it" (or `e`) clears a card until that session has something new; `j`/`k` move. The tab title shows the count, and with notifications turned on a desktop notification fires when a session newly needs you. The valet tab must stay open for that; in a hidden tab the browser can delay it by up to a minute. Details come from `~/.claude/jobs/<id>/state.json`, which is Claude Code's own bookkeeping and not a documented format: if it changes, sessions still list but with less detail. Dismissals are saved in `data/inbox.json`.
  - Two panes: the list on the left, the selected item on the right. A background session shows what you asked and its last 25 messages (from `~/.claude/jobs/<id>/timeline.jsonl`); a valet run shows its full run page; a terminal session only shows its state, since it reports nothing else.
  - Actions from the right pane: **Reply** (`r`, Ctrl+Enter sends) continues the session with your message. For a background session valet runs `claude stop <id>` and then `claude --bg --resume <session> "<message>"`, with no other flags: any flag makes Claude start a copy instead, and stopping first stops the same. Reply is off while a session is working or still has background tasks, so it never cuts work short. **Stop** ends a background session or valet run (conversation kept). **Run for real** repeats a finished dry-run ship with dry run off, after a confirm. Terminal sessions can only be opened, not answered, from valet.
- **Chat** ("New task" in the sidebar): type what you want, e.g. `ship IN-101, IN-102 and IN-103`, `review group/repo!45 with security, post comments`, or a plain task. valet turns it into a **plan** you can edit (type per item, ticket or MR, optional repo, dry run, draft notes) and nothing runs until you press Start.
  - Classification is fixed rules in `apps/server/src/classify.ts`, not a model call: MR refs and URLs become reviews (one each), ticket ids become ships (one each) when the message asks to ship them or is mostly ids, anything else is one quick task. "for real" turns off dry run; "post"/"draft notes" stages review comments; named review profiles and "all profiles" are picked up; an absolute path or a known repo name sets the repo.
  - Starting is all-or-nothing: if any item is invalid (bad ticket, a repo path that does not exist), none start and the bad items are marked.
  - Several items run in parallel, at most 3 at a time (`VALET_MAX_PARALLEL`); the rest wait as **queued** and start when a slot frees up.
  - Each run page has a reply box that continues the same Claude session (`claude -p --resume`).
  - "Use a form" opens the older per-type form.
- Three run types: **Review MR** (review-mr workflow), **Ship ticket** (ship-ticket workflow, dry run by default), **Quick task** (free prompt in a repo; told not to push or post).
- Each run is a headless Claude Code session (`claude -p --output-format stream-json`). The page shows the `claude --resume <id>` command to continue it in a terminal. Every run costs at least about $0.25-0.40, because each one starts a fresh session.
- Permission mode defaults to `auto` (same rules as your interactive sessions); anything that would prompt is denied. Override with `VALET_PERMISSION_MODE`. Port: `VALET_PORT`.
- Security: binds to 127.0.0.1 only and rejects non-local Host and Origin headers, because it runs Claude with your access. Do not expose it.
- Workflow runs end one turn early ("still running") and resume when the workflow finishes; the last result is the real one.

## Workflows

Inside this repo the workflows show up as `/ship-ticket` and `/review-mr`.
From anywhere else, launch by absolute path:

```js
Workflow({ scriptPath: "~/Workspace/valet/.claude/workflows/ship-ticket.js",
           args: { ticket: "IN-1234" } })

Workflow({ scriptPath: "~/Workspace/valet/.claude/workflows/review-mr.js",
           args: { mr: "peter-park/<repo>!<iid>", profiles: "all", post: false } })
```

(Use the expanded absolute path; `~` is shown here for brevity.)

ship-ticket needs only `ticket`: `IN-123` / `PROJ-123` (Linear or Jira), `#42`, `owner/repo#42` or an issue URL (GitHub or GitLab issues). The Design agent finds the tracker, the repo and the git host and returns them (`repoPath`, `repoReason`, `tracker`, `host`); later stages use what it found. Optional overrides, all of which win over detection: `repo` (absolute path), `tracker` (linear|jira|github|gitlab), `host` (gitlab|github), `workspace` (where local clones live, default `~/Workspace`), `dryRun`.

```js
Workflow({ scriptPath: ".../ship-ticket.js", args: { ticket: "#42", repo: "/abs/repo", dryRun: true } })
```

### Gotchas

- ship-ticket: Design runs `git remote set-head origin -a` itself, so a changed default branch (stale `origin/HEAD`) no longer trips it.
- Workflow scripts must not use `new Date()` / `Date.now()` (breaks resume).
- `dryRun: true` on ship-ticket stops after Verify without touching Linear or GitLab.
- review-mr uses `glab`, not the GitLab MCP. Drafts only, never bulk-published.

### Hook install

Registered in `~/.claude/settings.json` under `UserPromptSubmit`:

```json
{ "type": "command", "command": "python3 ~/Workspace/valet/hooks/ship-ticket-session-title.py" }
```
