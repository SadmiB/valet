export const meta = {
  name: 'ship-ticket',
  description: 'Drive one ticket (Linear, Jira, GitHub or GitLab issues) from design to a reviewed, tested, draft MR/PR (GitLab or GitHub) using multiple agents. Stops before merge.',
  whenToUse:
    'Ship a single ticket end-to-end with multiple agents. Only the ticket is needed: Workflow({name:"ship-ticket", args:"IN-2675"}) or args:{ticket:"#42"}. The DESIGN agent finds the tracker (Linear, Jira, GitHub or GitLab issues) from the id and reachable connectors, the repo from the ticket (a local clone under ~/Workspace, else it clones it), and the git host from the repo remote. Optional overrides: repo:"/abs/path", tracker, host, workspace:"/dir/of/clones". Pass dryRun:true to stop after Verify without touching the tracker or git host.',
  phases: [
    { title: 'Design', detail: 'find the ticket, repo and git host; assemble context (ticket + PP Brain + repo) and produce a vetted plan' },
    { title: 'Implement', detail: 'one agent implements the plan in a dedicated worktree, commit per step' },
    { title: 'Review', detail: 'parallel reviewers: correctness, security, contracts, test-coverage' },
    { title: 'Test', detail: 'run the suite, lint and typecheck; collect failures (concurrent with Review)' },
    { title: 'Address', detail: 'fix loop: each round fixes the still-open findings and failures, commit per fix (up to 3 rounds)' },
    { title: 'Verify', detail: 'scoped re-test and adversarial per-finding check; loops back to Address until clean or capped' },
    { title: 'Ship', detail: 'draft MR/PR, link and update the ticket; never merges' },
  ],
}

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------
const input = typeof args === 'string' ? { ticket: args } : (args || {})
if (!input.ticket) {
  throw new Error('ship-ticket needs a ticket id, e.g. Workflow({name:"ship-ticket", args:{ticket:"IN-2675"}}).')
}
const DRY_RUN = input.dryRun === true

// ---------------------------------------------------------------------------
// Platforms and repo. All optional: by default the DESIGN agent works them out.
//   tracker: linear | jira | github | gitlab | auto (default)
//   host:    gitlab | github | auto (default: from the repo's origin remote)
//   repo:    absolute path; default: found from the ticket (local clone, else cloned)
// ---------------------------------------------------------------------------
const TRACKERS = ['linear', 'jira', 'github', 'gitlab']
const HOSTS = ['gitlab', 'github']
const askTracker = (input.tracker || 'auto').toLowerCase()
const askHost = (input.host || 'auto').toLowerCase()
if (askTracker !== 'auto' && !TRACKERS.includes(askTracker)) throw new Error(`Unknown tracker "${askTracker}". Use one of: ${TRACKERS.join(', ')}, auto.`)
if (askHost !== 'auto' && !HOSTS.includes(askHost)) throw new Error(`Unknown host "${askHost}". Use one of: ${HOSTS.join(', ')}, auto.`)

// Ticket id as given (IN-123, PROJ-45, #12, owner/repo#12, or an issue URL). Key-style ids
// (Linear, Jira) are upper-cased; the branch slug is "in-123" or "issue-12".
const RAW = String(input.ticket).trim()
const KEY_STYLE = /^[A-Za-z][A-Za-z0-9]{1,9}-\d+$/.test(RAW)
const TICKET = KEY_STYLE ? RAW.toUpperCase() : RAW
const ISSUE_NUM = (TICKET.match(/(\d+)\/?$/) || [])[1]
const TICKET_SLUG = KEY_STYLE ? TICKET.toLowerCase() : `issue-${ISSUE_NUM || 'x'}`
const TRAILER = `Refs: ${KEY_STYLE || TICKET.startsWith('http') || TICKET.includes('#') ? TICKET : '#' + TICKET}`

// Where local clones live; used to find (or clone) the repo when none is given.
const WORKSPACE = input.workspace || '~/Workspace'
const REPO_GIVEN = input.repo || ''

function hostInfo(host) {
  return {
    gitlab: {
      name: 'GitLab',
      cr: 'merge request',
      crShort: 'MR',
      cli: 'glab',
      createDraft: (branch) =>
        `glab mr create --draft --source-branch ${branch} --target-branch <default-branch> --title "<title>" --description "<description>" --yes (or the GitLab MCP via ToolSearch)`,
    },
    github: {
      name: 'GitHub',
      cr: 'pull request',
      crShort: 'PR',
      cli: 'gh',
      createDraft: (branch) =>
        `gh pr create --draft --head ${branch} --base <default-branch> --title "<title>" --body-file <file> (or the GitHub MCP via ToolSearch)`,
    },
  }[host]
}

function trackerInfo(tracker, cr) {
  return {
    linear: {
      name: 'Linear',
      fetch: `Fetch ${TICKET} with the Linear MCP (ToolSearch "linear issue", e.g. get_issue and list_comments). Read its description, acceptance criteria, parent and sibling issues, and comments.`,
      update: `In Linear (Linear MCP via ToolSearch): add a comment on ${TICKET} summarizing the work and linking the ${cr}, and tick acceptance-criteria checkboxes that are genuinely met. Leave the ticket "In Progress": it moves to review when a human marks the ${cr} ready.`,
    },
    jira: {
      name: 'Jira',
      fetch: `Fetch ${TICKET} from Jira: use a Jira/Atlassian MCP (ToolSearch "jira issue") or an authenticated jira CLI. Read its description, acceptance criteria, parent/epic, linked issues and comments.`,
      update: `In Jira: add a comment on ${TICKET} summarizing the work and linking the ${cr}. Do not change the issue status or fields: a human moves it when the ${cr} is ready.`,
    },
    github: {
      name: 'GitHub Issues',
      fetch: `Fetch the GitHub issue ${TICKET} with gh (gh issue view ${ISSUE_NUM} --comments, adding --repo <owner/repo> if the id names another repo; or the GitHub MCP). Read its body, task-list acceptance criteria, labels, linked issues and comments.`,
      update: `On the GitHub issue ${TICKET}: add a comment (gh issue comment) summarizing the work and linking the ${cr}. Tick task-list checkboxes in the issue body only for criteria that are genuinely met (gh issue edit --body-file). Do not close the issue and do not use closing keywords in the ${cr} that would close it on merge unless the issue says so.`,
    },
    gitlab: {
      name: 'GitLab Issues',
      fetch: `Fetch the GitLab issue ${TICKET} with glab (glab issue view ${ISSUE_NUM} --comments, adding -R <group/project> if the id names another project; or the GitLab MCP). Read its description, task-list acceptance criteria, labels, linked issues and comments.`,
      update: `On the GitLab issue ${TICKET}: add a note (glab issue note) summarizing the work and linking the ${cr}. Tick task-list checkboxes in the description only for criteria that are genuinely met. Do not close the issue or change its labels.`,
    },
  }[tracker]
}

// What DESIGN is told about the ticket source, the git host and the repo.
// Optional: the ticket as the caller (e.g. valet's My Todo) already fetched it, so DESIGN does
// not depend on a tracker connector being signed in. Comments may still be missing from it.
const TICKET_TEXT = typeof input.ticketText === 'string' ? input.ticketText.trim().slice(0, 20000) : ''
const trackerHowBase =
  askTracker !== 'auto'
    ? trackerInfo(askTracker, 'MR/PR').fetch
    : KEY_STYLE
      ? `${TICKET} is a key-style id, so it lives in Linear or Jira. Try the Linear MCP first (ToolSearch "linear issue", get_issue and list_comments); if Linear is not reachable or has no such issue, try Jira (a Jira/Atlassian MCP via ToolSearch "jira issue", or an authenticated jira CLI). Read its description, acceptance criteria, parent/related issues and comments. Report which tracker had it in "tracker".`
      : `${TICKET} is a GitHub or GitLab issue: a URL names its host and project; "owner/repo#N" names the project; a bare "#N" is an issue of the target repo. Fetch it with gh (gh issue view) or glab (glab issue view), or their MCPs. Read its body, task-list acceptance criteria, labels, linked issues and comments. Report "github" or "gitlab" in "tracker".`
const trackerHow = TICKET_TEXT
  ? `The ticket was fetched from ${askTracker !== 'auto' ? trackerInfo(askTracker, 'MR/PR').name : 'its tracker'} just before this run; its content is between the markers below. Use it as the ticket. If the tracker's MCP is reachable, also read the comments and related issues there; if it is not, go on with this text and do not block on access.\n<<<TICKET\n${TICKET_TEXT}\nTICKET>>>`
  : trackerHowBase
const hostHow =
  askHost !== 'auto'
    ? `The git host is ${hostInfo(askHost).name}; confirm "${hostInfo(askHost).cli} auth status" succeeds.`
    : `Work out the git host from the target repo's origin remote (git remote get-url origin): github.com or a GitHub Enterprise host means "github" (gh CLI), anything else "gitlab" (glab CLI). Confirm "gh auth status" or "glab auth status" succeeds for that host. Report it in "host".`
const repoHow = REPO_GIVEN
  ? `The target repo is ${REPO_GIVEN}. The session cwd may be elsewhere: cd into this exact path before ANY git or file command. Report it as repoPath.`
  : `No repo was given: find it. (1) From the ticket: repo or project names, links to files, MRs or PRs, the team/project/labels/components, and for a "owner/repo#N" or URL id the project in the id. (2) Find a local clone under ${WORKSPACE} (search up to 3 levels deep; match on the origin remote URL, then on the folder name; ignore worktree folders named "<repo>.<branch>"). (3) Only if there is no local clone and you are confident which repo it is, clone it next to the other clones of the same group (or into ${WORKSPACE}) with "glab repo clone" or "gh repo clone". If you cannot settle on one repo with confidence, set readyToImplement=false and list the candidates under blockers. If the ticket spans several repos, pick the main one and name the others under risks. Report the absolute path as repoPath, then cd into it before any git or file command.`

// First narrator line doubles as the run's title in /workflows and the task notification.
log(`ship-ticket ${TICKET}${REPO_GIVEN ? ' -> ' + REPO_GIVEN.replace(/\/+$/, '').split('/').pop() : ''}${DRY_RUN ? ' (dry run)' : ''}`)

// Fan-out widths: bump these for a more thorough run.
const REVIEW_DIMENSIONS = [
  { key: 'correctness', focus: 'logic bugs, edge cases, error handling, null/empty cases, data integrity, concurrency, race conditions' },
  { key: 'security', focus: 'committed secrets/keys, authn/authz, injection, PII/GDPR exposure to third parties, input validation, unsafe deserialization' },
  { key: 'contracts', focus: 'public API/type contracts, breaking changes, DB migrations and rollback, backward/forward compatibility, event/schema changes' },
  { key: 'tests', focus: 'behavior changed but not covered by a meaningful test, weak assertions, missing failure-path tests, flaky patterns' },
]
const MAX_VERIFY = 6 // cap on per-finding adversarial verifiers

// Shared org rules every coding agent must honor (named, not pasted from CLAUDE.md).
// The platform line is generic for DESIGN (which works the platforms out) and concrete afterwards.
const ppRules = (platformLine) => `Peter Park rules you MUST follow:
- Search PP Brain FIRST for anything non-trivial: mcp__pp-brain__search_knowledge with BOTH query (3-8 terms) and prompt (full context). Name the entry you used. Numbers come from queries/tools, never from memory.
- Conventional commits, one logical step per commit, with a "${TRAILER}" trailer. NEVER use --no-verify. Let pre-commit/CI hooks run.
- End each commit message with the Co-Authored-By: Claude trailer from your session attribution guidance.
- Plan and validate only. Never change an environment: no terraform/tofu apply, destroy or import, no helm install/upgrade/uninstall, no kubectl apply/create/delete/patch/edit/scale/rollout, no writes to staging or production AWS, databases or queues. Read-only commands and terraform plan/validate are fine.
- Branch off the default branch, worktree/branch named "${TICKET_SLUG}-<short-slug>".
- ${platformLine}
- No em-dashes in any human-facing text. Write finished output, not requests for input.
- Anything customer-facing or any parker data (name, plate, contact, payment) is out of scope for autonomous change; flag it for a human instead.`

const findMcp = `Workflow agents reach MCP tools on demand: call ToolSearch with keywords (e.g. "linear issue", "jira issue", "gitlab merge request", "github pull request") to load a tool's schema before using it.`

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------
const PLAN_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: 'One-line statement of what will be built' },
    repo: { type: 'string', description: 'Repository name/path on the git host, e.g. group/project' },
    repoPath: { type: 'string', description: 'Absolute path of the local clone the work happens in' },
    repoReason: { type: 'string', description: 'One line on how the repo was chosen (given, named in the ticket, matched a clone, cloned)' },
    tracker: { type: 'string', enum: ['linear', 'jira', 'github', 'gitlab'], description: 'Where the ticket was found' },
    host: { type: 'string', enum: ['gitlab', 'github'], description: "The repo's git host" },
    branch: { type: 'string', description: `Branch name, "${TICKET_SLUG}-<slug>"` },
    approach: { type: 'string', description: 'The chosen implementation approach and why, including rejected alternatives' },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          files: { type: 'array', items: { type: 'string' } },
          detail: { type: 'string' },
        },
        required: ['title', 'detail'],
      },
    },
    testStrategy: { type: 'string', description: 'How the change will be proven: commands + what to assert' },
    acceptanceCriteria: { type: 'array', items: { type: 'string' } },
    risks: { type: 'array', items: { type: 'string' } },
    brainEntriesUsed: { type: 'array', items: { type: 'string' } },
    readyToImplement: { type: 'boolean', description: 'false if the ticket is too ambiguous to implement safely' },
    blockers: { type: 'array', items: { type: 'string' }, description: 'Why not ready, if readyToImplement is false' },
  },
  required: ['summary', 'branch', 'approach', 'steps', 'testStrategy', 'acceptanceCriteria', 'readyToImplement', 'repoPath', 'tracker', 'host'],
}

const IMPL_SCHEMA = {
  type: 'object',
  properties: {
    worktreePath: { type: 'string', description: 'Absolute path of the worktree where the branch lives' },
    branch: { type: 'string' },
    commits: { type: 'array', items: { type: 'string' }, description: 'Commit subjects created' },
    filesChanged: { type: 'array', items: { type: 'string' } },
    selfReport: { type: 'string', description: 'Honest note on what was done, what was stubbed, what is incomplete' },
    buildsLocally: { type: 'boolean' },
  },
  required: ['worktreePath', 'branch', 'commits', 'filesChanged', 'selfReport'],
}

const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          dimension: { type: 'string' },
          file: { type: 'string' },
          line: { type: 'integer' },
          severity: { type: 'string', enum: ['blocker', 'major', 'minor'] },
          summary: { type: 'string' },
          failureScenario: { type: 'string', description: 'Concrete inputs/state -> wrong output/crash' },
          suggestedFix: { type: 'string' },
        },
        required: ['dimension', 'file', 'severity', 'summary', 'failureScenario'],
      },
    },
  },
  required: ['findings'],
}

const TEST_SCHEMA = {
  type: 'object',
  properties: {
    command: { type: 'string' },
    passed: { type: 'boolean' },
    failures: {
      type: 'array',
      items: {
        type: 'object',
        properties: { test: { type: 'string' }, message: { type: 'string' } },
        required: ['test', 'message'],
      },
    },
    lintClean: { type: 'boolean' },
    typecheckClean: { type: 'boolean' },
    notes: { type: 'string' },
  },
  required: ['command', 'passed', 'failures'],
}

const ADDRESS_SCHEMA = {
  type: 'object',
  properties: {
    fixes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          finding: { type: 'string' },
          file: { type: 'string' },
          commit: { type: 'string' },
          description: { type: 'string' },
        },
        required: ['finding', 'description'],
      },
    },
    unresolved: { type: 'array', items: { type: 'string' }, description: 'Findings deliberately not fixed, with reason' },
  },
  required: ['fixes', 'unresolved'],
}

const VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    resolved: { type: 'boolean', description: 'Is the finding genuinely fixed in the current branch?' },
    reasoning: { type: 'string' },
  },
  required: ['resolved', 'reasoning'],
}

const SHIP_SCHEMA = {
  type: 'object',
  properties: {
    mrUrl: { type: 'string', description: 'URL of the draft merge request or pull request' },
    mrState: { type: 'string', enum: ['draft', 'none'] },
    trackerState: { type: 'string', description: 'The state the ticket was moved to, or left at' },
    summary: { type: 'string' },
  },
  required: ['mrState', 'summary'],
}

// ---------------------------------------------------------------------------
// Pipeline
// ---------------------------------------------------------------------------

// 1. DESIGN -----------------------------------------------------------------
phase('Design')
const plan = await agent(
  `You are the DESIGN agent for ticket ${TICKET}. Work out where the ticket and code live, then produce a concrete, vetted implementation plan.

${findMcp}

Do, in this order:
1. Ticket: ${trackerHow} If you cannot read the ticket anywhere, set readyToImplement=false and name the missing access under blockers; do not guess its content.
2. Repo: ${repoHow}
3. Git host: ${hostHow} If access is missing, set readyToImplement=false and say which login is missing.
4. Search PP Brain (mcp__pp-brain__search_knowledge, query + prompt) for prior art, ADRs, runbooks, and any decision already made about this work. Do not contradict a prior commitment.
5. The local checkout may be on a stale or unrelated branch. In the repo run: git fetch origin, then resolve the default branch with "git remote set-head origin -a" and DEFAULT=$(git symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed 's@refs/remotes/origin/@@'); [ -z "$DEFAULT" ] && DEFAULT=main. Inspect files against origin/$DEFAULT (git show origin/$DEFAULT:<path>, git diff origin/$DEFAULT), not just the working tree. Find the files and patterns this change touches.

Then design the approach. Consider at least two options and state why you chose one. Keep the change small and single-purpose. Define the exact test commands and what they must assert. Propose a branch name "${TICKET_SLUG}-<short-slug>".

If the ticket is too ambiguous or under-specified to implement safely, set readyToImplement=false and list concrete blockers rather than guessing.

${ppRules('Ticketing system and git host: as you determined above. Say "merge request (MR)" on GitLab and "pull request (PR)" on GitHub.')}

Return the plan as structured output, including repoPath, repoReason, tracker and host.`,
  { schema: PLAN_SCHEMA, phase: 'Design', effort: 'high' }
)

log(`Design: ${plan.summary} | repo ${plan.repoPath || '?'} (${plan.repoReason || 'no reason given'}) | ${plan.tracker || '?'} + ${plan.host || '?'} | ${plan.steps.length} steps | ready=${plan.readyToImplement}`)
if (!plan.readyToImplement) {
  log('Ticket not ready to implement. Stopping before any code changes.')
  return { ticket: TICKET, stopped: 'not-ready', blockers: plan.blockers || [], repo: plan.repoPath || null, plan }
}

// Resolve platforms and repo: what the caller gave wins, else what DESIGN found.
const TRACKER = askTracker !== 'auto' ? askTracker : plan.tracker
const HOST = askHost !== 'auto' ? askHost : plan.host
const REPO = REPO_GIVEN || plan.repoPath
if (!TRACKERS.includes(TRACKER) || !HOSTS.includes(HOST) || !REPO) {
  log(`Design did not settle the platforms or repo (tracker=${TRACKER}, host=${HOST}, repo=${REPO}). Stopping.`)
  return { ticket: TICKET, stopped: 'unresolved', tracker: TRACKER || null, host: HOST || null, repo: REPO || null, plan }
}
const HOST_INFO = hostInfo(HOST)
const CR = HOST_INFO.crShort
const TRACKER_INFO = trackerInfo(TRACKER, CR)
const PP_RULES = ppRules(`Ticketing system: ${TRACKER_INFO.name}. Git host: ${HOST_INFO.name} (use the ${HOST_INFO.cli} CLI; call it a ${HOST_INFO.cr}, "${CR}").`)
// The session cwd is not guaranteed to be the repo, so cwd-dependent agents cd into it first.
const repoNote = `IMPORTANT: the target repo is at ${REPO}. The session cwd may be elsewhere, so cd into this exact path before ANY git or file command: cd ${REPO}`
log(`Platforms: ${TRACKER_INFO.name} + ${HOST_INFO.name}; repo ${REPO}`)

// 2. IMPLEMENT (solo mutating agent; owns the worktree) ---------------------
phase('Implement')
const impl = await agent(
  `You are the IMPLEMENT agent for ${TICKET}. Implement the plan below.

${repoNote}

PLAN:
${JSON.stringify(plan, null, 2)}

Steps:
1. Resolve the repo's default branch (do NOT assume master):
     DEFAULT=$(git symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed 's@refs/remotes/origin/@@'); [ -z "$DEFAULT" ] && DEFAULT=$(git rev-parse --abbrev-ref HEAD)
   Create a dedicated worktree off the fresh default branch so the user's checkout stays clean:
     git fetch origin && git worktree add -b ${plan.branch} ../${plan.branch} origin/$DEFAULT
   Work entirely inside that worktree. Report its absolute path.
2. Implement the plan step by step. Commit per logical step with a conventional message and a "${TRAILER}" trailer. NEVER use --no-verify.
3. Run the local build/typecheck for the changed area to confirm it compiles. Do NOT run the full test suite here (a later stage owns that).
4. Be honest in selfReport about anything stubbed, skipped, or incomplete.

${PP_RULES}
${findMcp}

Return structured output including the absolute worktreePath.`,
  { schema: IMPL_SCHEMA, phase: 'Implement', effort: 'high' }
)
if (!impl || !impl.worktreePath) {
  log('Implement stage produced no worktree. Stopping.')
  return { ticket: TICKET, stopped: 'implement-failed', plan, impl }
}
log(`Implement: ${impl.filesChanged.length} files, ${impl.commits.length} commits in ${impl.worktreePath}`)

const WT = impl.worktreePath

// 3+4. REVIEW (fan-out) + TEST, all read-only, run concurrently -----------
log('Reviewing across dimensions and running the test suite in parallel')
const reviewThunks = REVIEW_DIMENSIONS.map((d) => () =>
  agent(
    `You are the ${d.key.toUpperCase()} reviewer for ${TICKET}. Review ONLY the changes on branch ${plan.branch}.

Worktree: ${WT}
Inspect the diff against the repo's default branch (resolve it, do not assume master):
  B=$(git -C ${WT} symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed 's@refs/remotes/origin/@@'); git -C ${WT} diff origin/$B...HEAD

Focus strictly on: ${d.focus}

Report real, actionable findings only. For each, give a concrete failureScenario (inputs/state -> wrong result). Do not report style nits or anything outside your dimension. If the change is clean on your dimension, return an empty findings array.

${findMcp}`,
    { label: `review:${d.key}`, phase: 'Review', schema: REVIEW_SCHEMA, effort: 'high' }
  )
)

// Scope discipline, folded back from the IN-3013 run: a full-monorepo test pass in a fresh
// worktree drowns a small change in pre-existing env failures (missing .env, dropped
// testcontainers) and produces a false red. Test and re-test only what the branch changes.
const SCOPE_NOTE = `Scope discipline (important): run the project's own changed-scope gate, NOT the whole monorepo. In typescript-backends that gate is tools/get-changed-apps.sh (what pre-push uses); find the equivalent in other repos. Only run tests/lint/typecheck for packages this branch actually changes (git diff origin/<default-branch>...HEAD). Treat as PRE-EXISTING ENVIRONMENT NOISE, and put under notes rather than failures: errors in files byte-identical to the default branch, and failures caused by a missing .env, an unavailable testcontainer, or a dropped sandbox DB connection. The failures array must contain ONLY real regressions introduced by this branch.`

const testThunk = () =>
  agent(
    `You are the TEST agent for ${TICKET}. In the worktree ${WT}, run the project's test suite plus lint and typecheck for the changed scope.

Test strategy from the plan: ${plan.testStrategy}

${SCOPE_NOTE}

Discover the right commands from the repo (package.json scripts, Makefile, pnpm/turbo, go test, pytest, terraform fmt/validate, etc.). Report exactly which command you ran, whether it passed, and every real-regression failure with its message. Set lintClean/typecheckClean. Do not fix anything.`,
    { label: 'test:suite', phase: 'Test', schema: TEST_SCHEMA }
  )

const [testResult, ...reviewResults] = await parallel([testThunk, ...reviewThunks])

const findings = reviewResults
  .filter(Boolean)
  .flatMap((r) => r.findings || [])
  .filter((f) => f.severity === 'blocker' || f.severity === 'major') // minor findings are noise for the ship gate
const allFindingsCount = reviewResults.filter(Boolean).reduce((n, r) => n + (r.findings || []).length, 0)
// A test agent that returned nothing is a failure, never green.
const failuresOf = (r) =>
  !r ? [{ test: '(test agent returned no result)', message: 'No test evidence; treat as failed and re-run.' }]
  : r.passed === false ? r.failures || [] : []
const testFailures = failuresOf(testResult)

log(
  `Review: ${allFindingsCount} findings (${findings.length} blocker/major). ` +
    `Tests: ${testResult ? (testResult.passed ? 'green' : testFailures.length + ' failing') : 'no result (counted as failed)'}.`
)

// 5+6. ADDRESS <-> VERIFY loop ---------------------------------------------
// Iterate fix -> verify until the branch is clean or we hit the round cap, instead of a single
// pass (feedback from the IN-3013 run). Each round: one solo ADDRESS agent fixes the still-open
// findings and failures, then a scoped re-test plus one adversarial verifier per open finding
// re-checks and recomputes what is still open. Scoped tests keep env noise from spinning the loop.
const MAX_ADDRESS_ROUNDS = 3
let openFindings = findings.slice()
let openFailures = testFailures.slice()
let reTest = testResult
let round = 0
let greenAndClean = openFindings.length === 0 && openFailures.length === 0

if (greenAndClean) {
  log('Clean after review: no blocker/major findings and tests green. Running one confirming verify.')
}

while (true) {
  // ADDRESS: only when something is open; solo mutating agent so no parallel file conflicts.
  if (openFindings.length || openFailures.length) {
    round++
    phase('Address')
    const address = await agent(
      `You are the ADDRESS agent (round ${round} of up to ${MAX_ADDRESS_ROUNDS}) for ${TICKET}. Fix the still-open issues below in the worktree ${WT} on branch ${plan.branch}.

STILL-OPEN BLOCKER/MAJOR FINDINGS:
${JSON.stringify(openFindings, null, 2)}

STILL-FAILING TESTS (real regressions only):
${JSON.stringify(openFailures, null, 2)}

For each item: make the smallest correct fix, commit it (conventional message, "${TRAILER}" trailer, never --no-verify). Re-run the relevant scoped tests locally to confirm your fix. If you deliberately do NOT fix something (false positive, or genuinely pre-existing / out of scope), record it under unresolved with a clear reason rather than silently skipping it; a verifier re-checks whatever is left this round.

${PP_RULES}
${findMcp}`,
      { label: `address:round-${round}`, phase: 'Address', schema: ADDRESS_SCHEMA, effort: 'high' }
    )
    log(`Address round ${round}: ${address ? address.fixes.length : 0} fixes, ${address ? address.unresolved.length : 0} left unresolved`)
  }

  // VERIFY: scoped re-test + one adversarial verifier per still-open finding.
  phase('Verify')
  const toVerify = openFindings.slice(0, MAX_VERIFY)
  const notVerified = openFindings.slice(MAX_VERIFY)
  if (notVerified.length) {
    log(`Verifying ${MAX_VERIFY} of ${openFindings.length} open findings this round; the other ${notVerified.length} stay open and go first next round.`)
  }
  const verifyThunks = [
    () =>
      agent(
        `You are the re-TEST agent for ${TICKET}. In worktree ${WT}, re-run the changed-scope tests, lint and typecheck after the Address stage. Report the command, pass/fail, and remaining real-regression failures.

${SCOPE_NOTE}

Do not fix anything.`,
        { label: `verify:tests:round-${round}`, phase: 'Verify', schema: TEST_SCHEMA }
      ),
    ...toVerify.map((f) => () =>
      agent(
        `You are an adversarial VERIFIER for ${TICKET}. A reviewer raised this finding:

${JSON.stringify(f, null, 2)}

Inspect the CURRENT state of branch ${plan.branch} in worktree ${WT}: resolve the default branch (B=$(git -C ${WT} symbolic-ref refs/remotes/origin/HEAD | sed 's@refs/remotes/origin/@@')), run git -C ${WT} diff origin/$B...HEAD, and read the files. Decide whether the finding is genuinely resolved now. Try to prove it is NOT fixed: reconstruct the failureScenario against the current code. Set resolved=false if you can still trigger it or if you are unsure. Be skeptical.`,
        { label: `verify:${f.dimension}:round-${round}`, phase: 'Verify', schema: VERDICT_SCHEMA }
      )
    ),
  ]
  const vres = await parallel(verifyThunks)
  reTest = vres[0]
  const verdicts = vres.slice(1)
  openFailures = failuresOf(reTest)
  // A missing verdict is not a resolution; unverified findings stay open.
  openFindings = notVerified.concat(toVerify.filter((f, i) => !verdicts[i] || !verdicts[i].resolved))
  greenAndClean = openFailures.length === 0 && openFindings.length === 0
  log(
    `Verify round ${round}: tests ${reTest ? (reTest.passed ? 'green' : openFailures.length + ' failing') : 'no result (counted as failed)'}, ` +
      `${openFindings.length} findings still open. ${greenAndClean ? 'CLEAN' : round >= MAX_ADDRESS_ROUNDS ? 'stopping (round cap)' : 'looping'}.`
  )

  if (greenAndClean || round >= MAX_ADDRESS_ROUNDS) break
}

const unresolvedFindings = openFindings
const stillFailing = openFailures
if (!greenAndClean) {
  log(`Address loop stopped after ${round} round(s) with ${stillFailing.length} failing test(s) and ${unresolvedFindings.length} open finding(s); handing to a human.`)
}

// 7. SHIP: draft MR/PR + ticket update. Never merges. ------------------------
if (DRY_RUN) {
  log(`dryRun: stopping before touching ${HOST_INFO.name}/${TRACKER_INFO.name}.`)
  return {
    ticket: TICKET,
    tracker: TRACKER,
    host: HOST,
    branch: plan.branch,
    worktree: WT,
    findings: allFindingsCount,
    blockerMajor: findings.length,
    testsGreen: !!(reTest && reTest.passed),
    verifyClean: greenAndClean,
    addressRounds: round,
    unresolved: unresolvedFindings.map((f) => f.summary),
    shipped: false,
  }
}

phase('Ship')
const ship = await agent(
  `You are the SHIP agent for ${TICKET}. Open a DRAFT ${HOST_INFO.cr} on ${HOST_INFO.name} for branch ${plan.branch} from worktree ${WT}. DO NOT MERGE and DO NOT mark it ready: a human owns the review/merge gate.

1. Push the branch (git -C ${WT} push -u origin ${plan.branch}).
2. Create a DRAFT ${CR}: ${HOST_INFO.createDraft(plan.branch)}. Title from the ticket; description should cover what/why, the plan summary, review findings addressed, and link ${TRACKER_INFO.name} ticket ${TICKET}. Under "Testing", say exactly what ran (scoped tests, lint, type-check, terraform plan/validate) AND a "Not exercised" list: nothing was deployed, booted or applied, and name what a human still has to check (integration/e2e paths, staging behavior, migrations against real data, infra apply). End the MR description with:
   🤖 Generated with [Claude Code](https://claude.com/claude-code)
3. ${TRACKER_INFO.update} If the tracker cannot be reached, do not block: put the exact comment you would have posted in your report so a human can post it.
4. Verify gate result: tests ${reTest && reTest.passed ? 'GREEN' : 'NOT GREEN'}; ${unresolvedFindings.length} findings still open.
   - If NOT CLEAN, make the comment clearly flag what still needs a human: ${JSON.stringify([...stillFailing.map((f) => f.test), ...unresolvedFindings.map((f) => f.summary)])}.

${PP_RULES}
${findMcp}

Report the ${CR} url and the ${TRACKER_INFO.name} state you set or left.`,
  { schema: SHIP_SCHEMA, phase: 'Ship', effort: 'high' }
)

return {
  ticket: TICKET,
  tracker: TRACKER,
  host: HOST,
  branch: plan.branch,
  worktree: WT,
  mr: ship.mrUrl || null,
  mrState: ship.mrState,
  trackerState: ship.trackerState || null,
  findings: allFindingsCount,
  blockerMajor: findings.length,
  testsGreen: !!(reTest && reTest.passed),
  verifyClean: greenAndClean,
  addressRounds: round,
  unresolved: unresolvedFindings.map((f) => f.summary),
  summary: ship.summary,
}
