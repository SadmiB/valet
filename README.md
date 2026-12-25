<p align="center"><img src="docs/logo.webp" alt="valet logo" width="320"></p>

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

### Run it as a service

So valet keeps running on its own, not as a task of some terminal or Claude session (which would also block replying to that session):

```
mkdir -p ~/.config/systemd/user && cp deploy/valet.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now valet
```

Restart after changes with `systemctl --user restart valet`; logs with `journalctl --user -u valet -f`.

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
- **Inbox** (home screen): every Claude session on this machine (background and terminal sessions, from `claude agents --json`) plus every valet run, in one list sorted by who needs you: waiting on you, failed, finished, terminal waiting, then working. Each card shows what the session last reported, the MR links it produced and the command that opens it. "Done with it" (or `e`) clears a card and closes its Claude session (like `claude stop`: the conversation is kept, so you can put it back or reply later); a terminal session is only cleared; asks first when background tasks still run; `j`/`k` move. The tab title shows the count, and with notifications turned on a desktop notification fires when a session newly needs you. The valet tab must stay open for that; in a hidden tab the browser can delay it by up to a minute. Details come from `~/.claude/jobs/<id>/state.json`, which is Claude Code's own bookkeeping and not a documented format: if it changes, sessions still list but with less detail. Dismissals are saved in `data/inbox.json`.
  - Two panes: the list on the left, the selected item on the right. A background session shows what you asked and its last 25 messages (from `~/.claude/jobs/<id>/timeline.jsonl`); a valet run shows its full run page; a terminal session only shows its state, since it reports nothing else.
  - **Valet is the only place you need.** New tasks, ships, reviews and My Todo starts run as Claude **background sessions** (`claude --bg` with the model and effort you picked), so they survive valet restarts and show in the inbox like any other session; a folder you have not trusted yet starts from the workspace with access to it. `VALET_RUN_MODE=headless` brings back the old `claude -p` runs streamed on a run page. The right pane shows the **conversation** from the session's transcript (your messages, Claude's answers, its actions folded per turn, the last 8 turns with the rest one click away). **Reply** continues the same session; while it works, **Stop and send** interrupts it first (valet waits for its process to exit, or Claude would start a copy). **Remove** takes a finished session off Claude's list (`claude rm`, conversation kept). No terminal commands to copy.
  - A green check mark shows when a session's MR is approved on GitLab, or how many of them are (looked up in the background, at most every 2 minutes). The MR's button has icons for draft, open, merged or closed, approved, open threads, a failed or running pipeline and conflicts. With open threads it also has **Address feedback**: after a confirm, the same session fixes what it agrees with, pushes, and replies in those threads; the rest it brings to you.
  - **Answer buttons**: a plain yes/no question gets Yes and No at once (fixed rules). Alternatives, lists of findings and bundled actions are read out by a small model in the background (`VALET_CHOICES_MODEL`, default haiku); a result with an id or number that is not in Claude's text is dropped. A click only counts while the question is still Claude's last word.
  - Text you select with the mouse is copied at once (not in text fields).
  - Claude's replies are coloured by what matters: amber needs you, red is open or risky, green is done or tested, cyan is the answer or a recommendation. Fixed rules on Claude's own labels, in `apps/web/src/notes.ts`.
  - The right pane is one chat in the order things happened, oldest at the top, and opens at the newest. A workflow's progress sits where it started and a review's findings where it finished, also for a self review. Under Claude's last answer comes **Needs your decision** (lines in the latest message that ask for a human, like "still needs a human", "decide", "next steps", "blockers", or a closing question; fixed rules, so read the full message above it too), then the status in one line. Older messages are folded away at the top. All text renders as markdown, and references become links: `repo!123`, a bare `!123` when only one known MR has that number, and ticket ids like `IN-3288` for prefixes seen in your Linear links. Bare URLs show as `repo!123` or `IN-123`. Run pages and review threads render the same way.
  - Every GitLab MR a session opened shows as **MR !123 ↗ | Review**: Review runs the review-mr workflow on it (findings stay in valet, nothing is posted) and opens the run; while it runs, the button reads "Reviewing..." and opens that run instead of starting another.
  - Grouped by **domain** by default: the initiative a session belongs to ("CrowdSec", "Security remediation"), not its repo. Naming topics is a judgement call, so a small model (Haiku, `VALET_DOMAIN_MODEL`) suggests a domain once per new session from its title, what you asked, its last status, tickets and MR repos, reusing existing names; it runs with no tools, about $0.01-0.02 and 10-25 s per batch. Pick another domain (or a new one) in the right pane to move a session: your choice always wins and the model never changes it. Rename a domain with the pencil on its header; "sort again" lets the model re-sort everything except what you moved. Stored in `data/domains.json`. Group by **project** (the repo the session works in, else the repo of its MRs) or **status** is still one click away; the choice is remembered.
  - **Titles and status lines.** Claude's own session names are short keyword strings set once. Haiku writes a title (the topic, with its ticket or MR) and one plain status line per session, in the background, once per new turn; saved in `data/titles.json`. Rules check it: a ticket or MR the session never mentioned is dropped, markdown is stripped. Until then the raw name gets a rule-based cleanup. Rename any session with ✎ next to its title; your title wins.
  - **Workflow progress.** A session running a workflow (review-mr, ship-ticket) shows a progress card in the conversation, after the turn that started it: a bar, the phases as steps (done, running, skipped), and each agent with what it is doing now. Valet reads it live from the files Claude writes next to the session's transcript, refreshes every 4 s while it runs, and keeps the last 10 runs with their verdict.
  - Actions from the right pane: **Reply** (`r`, Enter sends, Shift+Enter for a new line) continues the session with your message. For a background session valet runs `claude stop <id>` and then `claude --bg --resume <session> "<message>"`, with no other flags: any flag makes Claude start a copy instead, and stopping first stops the same. While it works, the button becomes **Stop and send**, which interrupts it first. **Stop** ends a background session or valet run (conversation kept). **Open draft MR** shows after a finished dry-run ship that left a branch and has no MR yet: after a confirm, the same session pushes the code it already has, opens a draft MR and comments on the ticket. Terminal sessions can only be opened, not answered, from valet.
- **Several messages to one session**: write to a session while it works; nothing is stopped. valet attaches to it in an invisible tmux, types your message and detaches (`apps/server/src/deliver.ts`), and Claude picks it up at its next step. It only types into an empty message box, never at a question or permission prompt, and counts a message as sent once it is in the session's transcript. **Stop and send** still interrupts. Needs `tmux`; without it, a reply waits until the session stops.
- **Self review**: on a session's MR, asks that same session to run review-mr on it. It changes and posts nothing until you say which findings to fix. **New session review** starts a separate one.
- **Design**: quiet and flat, text first, colour only for status. Sizes, corners and spacing come from fixed scales at the top of `apps/web/src/style.css`. Dialogs, dropdowns and menus are in `apps/web/src/ui.tsx` (Radix): use `confirmed()`, `askText()`, `Pick` and `More` instead of browser popups and `<select>`.
- **My MRs**: the GitLab MRs you wrote, by whose turn it is: your turn (threads to answer, conflicts, failed pipeline), ready to merge, waiting for review, draft, and merged in the last 7 days. Each shows its reviewers and what they did, open threads, the ticket and the session that opened it. Read-only towards GitLab, except **Address feedback**, which asks first.
- **My Todo**: your open Linear issues (assigned to you, not done or cancelled), grouped by state, urgent first, backlog hidden by default. A long ticket starts with a short summary: the goal, up to 4 steps and what to know first, written once by a model (`VALET_SUMMARY_MODEL`, default sonnet) from the title, description and sub-issues, and again when those change; lines with a number or ticket id that is not in the ticket are dropped (`data/ticket-summaries.json`). Click a stage to fold it. Each ticket shows its merge requests with their status: the ones Linear has linked, plus your own GitLab MRs with the ticket number in the title or branch. MRs that are only mentioned (linked in the description or comments, or naming the ticket in their own description) come last and are marked (`apps/server/src/ticketMrs.ts`). Descriptions, sub-issues, related issues and comments render as markdown with links. Valet reads them through **Linear's MCP server** (`apps/server/src/linearMcp.ts`), calling its tools directly with no model in between. Click **Sign in with Linear** once on the My Todo screen: valet asks for read access only and keeps the sign-in in the system keyring (`secret-tool`), never in its files; **Disconnect** forgets it. Each ticket gets a suggested **mode** (Ship: draft MR and Linear comment; Plan first: ship dry run, no push; Investigate: read-only report), **model** and **effort**, from fixed rules over its labels, estimate, priority, description and sub-issues, with the reasons listed. Change any of it, pick a repo or leave it to Claude, and press Start; Ship asks to confirm. The run gets the ticket text, comments included, so it works without a Linear connector in Claude. Runs already started for a ticket are listed on it.

  - **What Claude asks** shows at the top of a session and in the list: a question with its options, a plan to approve, or the exact command it wants permission for, in background and terminal sessions. Pick options and **Send answer** (the session is stopped and continued with your answer). A permission or plan can be refused with a reply; Claude only takes a yes in its own window, so the card gives the `claude attach` command. Read from the job file and the end of the transcript (`apps/server/src/asks.ts`).
- **Review tasks**: open GitLab MRs where you are a reviewer, fetched with one GraphQL query per 20 MRs through glab, cached and refreshed every 3 minutes (`VALET_REVIEWS_REFRESH_MS`). Each MR gets a status from fixed rules: **Re-review** (an open thread of yours got a reply, the author pushed after your last comment, or all your threads are resolved), **Needs your review** (you left no threads and have not approved), **Waiting on author** (your threads are open and untouched), **Approved by you**, **Draft** (hidden by default). GitLab's own reviewer state is ignored: it stays "unreviewed" when comments are posted without submitting a review. The right pane shows approvals, pipeline, conflicts, last push, your last comment and every thread with its last reply. Actions: open in GitLab (`g`), **Review with valet** (starts a review-mr run), **Check my threads** (a read-only run that checks whether the latest commits address your threads). Nothing is posted or approved from this screen.
  - **Review all** and **Approval candidates** work on many MRs at once: tick the ones you want, then start. Review all checks your threads where you have some and runs review-mr on the rest. Candidates have a green pipeline, no conflicts, no open threads and you may approve them; Claude reads each diff and gives a verdict. At most `VALET_MAX_PARALLEL` (3) of these sessions run at once, the rest are queued (kept across a valet restart, cancellable). All of it is read-only on GitLab: approving stays your click.
  - A finished review shows its **findings** in the inbox: severity, file and line, and a comment you can edit. Post one, or tick several and post them together; each becomes a thread on its line, in your name, as soon as you click. Comments go on the MR version that was reviewed; a line outside the diff becomes a general comment, and the card says so first. Each finding posts once (`data/posted-findings.json`).
  - A finished review, thread check or approval check in the inbox has an **Approve** button per MR in its results, with the verdict beside it. The confirm names the commit and warns about a request-changes verdict, new commits, open threads, unposted findings or a pipeline that is not green. If the author pushed after you loaded the page, GitLab refuses.
  - Each finished review in the inbox is marked **Pending**, **Posted** or **Posted 4 of 7**. Comments you posted outside valet count too: valet looks for your own comments since the review with the same text, or on the same file within 3 lines.
  - **Auto review** (off by default) reviews each MR that newly asks for your review, or leaves draft, by itself: one full review per MR. It also checks your threads again when the author pushed or replied since valet last looked, once nothing new came in for 10 minutes. It looks every 3 minutes (`VALET_REVIEWS_REFRESH_MS`), up to a daily limit you set, through the same queue. MRs already waiting when you turn it on are left alone. Approving and merging stay with you: every review session valet starts runs with a hook (`apps/server/src/reviewGuard.mjs`) that refuses those calls, also in its workflows and after a reply. The Auto review page lists what it reviewed, with verdict and reason. Its state is in `data/auto-review.json`.
  - An MR being reviewed shows **in progress**: click it to open the session, also when the review was started in the chat or a terminal. When it ends, the MR shows its verdict, marked as older once the author pushes again.
  - Work started from Review tasks lands in its own **Reviews** domain in the inbox, by a fixed rule.
  - **Approve**, **Revoke approval** and **Merge** act on GitLab from the right pane, each after a confirm that names the MR, the commit and what will happen. Every action is pinned to the head commit you saw (`sha`), so if the author pushed since, GitLab refuses. Merge follows the MR's own squash and delete-branch settings; while the pipeline runs it becomes "Merge when pipeline passes" (auto-merge). It is greyed out with the reason when GitLab would refuse (not approved, open threads, conflicts...), and the confirm warns when GitLab would allow it anyway but the pipeline failed, approvals are missing or threads are open. Buttons only show when your GitLab permissions allow the action.
- **New task**: an ordinary chat. Your message goes to Claude word for word as a new background session, and the conversation opens in the inbox, where you keep replying. Model, effort and repo are optional. Valet tells the session where your clones are and how to run `ship-ticket` and `review-mr`, so "ship IN-101" or "review group/repo!45" works too. A ship asked for here pushes a branch and opens a draft MR; ask for a dry run if you want to stop before that.
- **Fonts**: Inter for text and JetBrains Mono for code, bundled with the app, nothing loads from outside.
- Runs started by a button (Review tasks, My Todo) use fixed prompts: **Review MR**, **Ship ticket** and **Quick task** (told not to push or post). `VALET_MAX_PARALLEL` (3) only limits headless runs.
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
